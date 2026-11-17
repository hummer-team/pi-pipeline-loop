/**
 * @module violation-tracker
 * Violation recording, prompt feedback, and overflow circuit-breaker.
 *
 * Design (Phase 7 - 195_Bug, reworked by 235 D6/D7):
 * - recordViolation: appends a ViolationItem to meta.violations and writes audit.
 *   Pure recording — no freeze or side effects.
 * - checkViolationBreaker: checks each bucket against DEFAULT_MAX_VIOLATIONS and
 *   asks `resolveBreakerAction` what to do:
 *     · "freeze" ⇒ freezeAndPrompt("violation_overflow") (pre-235 behaviour);
 *     · "notify" ⇒ one throttled `protect_breaker_notify` audit + one
 *       actionable hint, counting continues, the remaining buckets are still
 *       processed (no early return).
 *   Exception: bash_destructive bucket NEVER freezes (advisory-only).
 *
 * These two functions are independent: recording never freezes, and the breaker
 * is a separate gate called after each record.
 */

import type { PipelineConfig, SessionMeta, ViolationItem } from "../types";
import {
  DEFAULT_MAX_VIOLATIONS,
  DEFAULT_BASH_DESTRUCTIVE_PROMPT_MAX,
  AUDIT_THROTTLE_WINDOW_MS,
} from "../constants";
import { safeWriteAuditLog, encodeAuditValue } from "../utils/auditLog";
import { shouldEmitWithinWindow } from "../utils/audit-throttle";
import { freezeAndPrompt, detectHostRole, type FlowStateCtx } from "./flow-state";
// 235 D6: the notify line reuses the SAME refusal renderer the guards use
// (`refusal-copy.ts` is dependency-free and pure — no cycle).
import { formatWriteRefusal } from "./write-scope/refusal-copy";
// Phase 0 (182): dispatch stage executor after choose_stage from frozen menu
import { buildOnStageChangedCallback } from "../commands/pipeline-start";

/**
 * Phase 7 (195_Bug): Guard source type for bucket-based violation counting.
 */
export type GuardSource = "read_only_path" | "dynamic_write_scope" | "git_policy" | "bash_destructive" | "legacy";

/** 235 D6: what a full bucket does — freeze the pipeline or just notify. */
export type BreakerAction = "freeze" | "notify";

/**
 * 235 D6/D7: the write-domain buckets — the ONLY ones the configuration key
 * governs. `git_policy` / `legacy` keep the pre-235 brake, `bash_destructive`
 * keeps its "never freeze" rule.
 */
const WRITE_DOMAIN_GUARD_SOURCES: ReadonlySet<GuardSource> = new Set<GuardSource>([
  "dynamic_write_scope",
  "read_only_path",
]);

/**
 * 235 D6/D7: the ONE place that decides freeze-vs-notify. Pure.
 *
 * Rules (in order, first match wins):
 * 1. `guardSource` ∉ {`dynamic_write_scope`, `read_only_path`} ⇒ "freeze"
 *    (`git_policy` / `legacy` keep the pre-235 brake).
 * 2. `hostRole === "child"` ⇒ "notify" — the config CANNOT open a child freeze.
 * 3. otherwise `config.protect?.blockedWriteBreaker ?? "notify"`.
 */
export function resolveBreakerAction(input: {
  guardSource: GuardSource;
  hostRole: "owner" | "child";
  config: Pick<PipelineConfig, "protect">;
}): BreakerAction {
  if (!WRITE_DOMAIN_GUARD_SOURCES.has(input.guardSource)) return "freeze";
  if (input.hostRole === "child") return "notify";
  return input.config.protect?.blockedWriteBreaker ?? "notify";
}

/**
 * Phase 7 (195_Bug): Group violations by guardSource for bucket-based counting.
 * Items without guardSource are counted as "legacy" for backward compatibility.
 *
 * @param violations - Array of violation items
 * @returns Map of guardSource to count
 */
export function groupViolationsByGuardSource(
  violations: ViolationItem[]
): Record<GuardSource, number> {
  const buckets: Record<GuardSource, number> = {
    read_only_path: 0,
    dynamic_write_scope: 0,
    git_policy: 0,
    bash_destructive: 0,
    legacy: 0,
  };

  for (const item of violations) {
    const source = item.guardSource ?? "legacy";
    buckets[source]++;
  }

  return buckets;
}

/**
 * Records a violation item into SessionMeta.violations and writes an audit entry.
 * Pure recording — no freeze, no counting side effects.
 *
 * Phase 7 (195_Bug): Audit log now includes guardSource, bucketCount, and bucketLimit.
 *
 * @param ctx - Context with session access
 * @param meta - Current SessionMeta snapshot
 * @param item - The ViolationItem to record
 */
export async function recordViolation(
  ctx: FlowStateCtx,
  meta: SessionMeta,
  item: ViolationItem,
): Promise<void> {
  const violations = [...(meta.violations || []), item];
  ctx.session.updateMeta({ violations });

  // Phase 7 (195_Bug): compute bucket count and limit for audit
  const buckets = groupViolationsByGuardSource(violations);
  const guardSource = item.guardSource ?? "legacy";
  const bucketCount = buckets[guardSource];
  const bucketLimit = guardSource === "bash_destructive"
    ? DEFAULT_BASH_DESTRUCTIVE_PROMPT_MAX
    : DEFAULT_MAX_VIOLATIONS;

  await safeWriteAuditLog("pipeline_violation", {
    pipelineId: meta.pipelineId,
    stage: meta.currentStage,
    type: item.type,
    tool: item.tool ?? "",
    detail: encodeAuditValue(item.detail),
    count: String(violations.length),
    // Phase 7 (195_Bug): bucket-based fields
    guardSource,
    bucketCount: String(bucketCount),
    bucketLimit: String(bucketLimit),
  }, "warn");
}

/**
 * Checks each violation bucket against DEFAULT_MAX_VIOLATIONS and applies
 * `resolveBreakerAction`'s verdict.
 *
 * Phase 7 (195_Bug): Checks each bucket independently. bash_destructive bucket
 * NEVER triggers freeze (advisory-only, governed by DEFAULT_BASH_DESTRUCTIVE_PROMPT_MAX).
 *
 * 235 D6/D7: a write-domain bucket normally NOTIFIES instead of freezing —
 * the bucket keeps counting, one throttled `protect_breaker_notify` audit and
 * one actionable hint are emitted, and the remaining buckets are still
 * processed (no early return). Only a "freeze" verdict takes the pipeline down.
 *
 * Idempotent: freezeAndPrompt is itself idempotent (only transitions running → blocked);
 * the notify channel is throttled by AUDIT_THROTTLE_WINDOW_MS per stage+bucket.
 *
 * @param ctx - Context with session and optional UI
 * @param meta - Current SessionMeta snapshot (must include latest violations)
 * @param config - PipelineConfig for freezeAndPrompt and the breaker verdict
 */
export async function checkViolationBreaker(
  ctx: FlowStateCtx,
  meta: SessionMeta,
  config: PipelineConfig,
): Promise<void> {
  const violations = meta.violations || [];
  const buckets = groupViolationsByGuardSource(violations);

  // 235 D7: role is resolved ONCE per check — a child can never be frozen by a
  // write-domain bucket, whatever the configuration says.
  const hostRole = detectHostRole(ctx);

  // Phase 7 (195_Bug): check each bucket except bash_destructive
  // bash_destructive is advisory-only, never triggers freeze
  for (const [source, count] of Object.entries(buckets) as Array<[GuardSource, number]>) {
    if (source === "bash_destructive") continue;
    if (count < DEFAULT_MAX_VIOLATIONS) continue;

    const action = resolveBreakerAction({ guardSource: source, hostRole, config });

    if (action === "freeze") {
      // Phase 0 (182): inject onStageChanged so choose_stage dispatches the executor
      await freezeAndPrompt(ctx, meta, "violation_overflow", config, {
        onStageChanged: buildOnStageChangedCallback(ctx, config),
      });
      return; // Only freeze once
    }

    // 235 D6: notify path — audit keeps the counting facts, the model gets one
    // actionable line built from the SAME refusal copy the guards render.
    const throttleKey = `protect_breaker_notify:${meta.currentStage}:${source}`;
    if (shouldEmitWithinWindow(throttleKey, AUDIT_THROTTLE_WINDOW_MS)) {
      await safeWriteAuditLog("protect_breaker_notify", {
        pipelineId: meta.pipelineId,
        stage: meta.currentStage,
        guardSource: source,
        bucketCount: String(count),
        bucketLimit: String(DEFAULT_MAX_VIOLATIONS),
        hostRole,
      }, "warn");
      ctx.ui?.notify?.(
        formatWriteRefusal({
          summary: `NOTICE: the '${source}' bucket for stage '${meta.currentStage}' reached DEFAULT_MAX_VIOLATIONS (${DEFAULT_MAX_VIOLATIONS}); the pipeline stays RUNNING.`,
          priorRejections: count,
          nextStep:
            "change the refused target or route (see the refusal reason) instead of repeating the same write",
        }),
      );
    }
    // Deliberately NO return: every full bucket is reported in one pass.
  }
}
