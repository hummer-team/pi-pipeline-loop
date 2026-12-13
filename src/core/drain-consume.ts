/**
 * @module drain-consume
 * 240 Phase 3 (Goal 6, R2-Q4=A + Goal 5(2)): consumes the drained stage.
 *
 * Reached ONLY from the frozen settle sub-path when a drain intent is active
 * (`isDrainActive`). The semantics are deliberately narrow:
 * 1. the stage's executor must be GONE — while it still runs the drain waits
 *    (throttled `drain_waiting_executor`, no menu, no dispatch);
 * 2. its work is then verified ONCE through the shared `runVerification`
 *    (PASS ⇒ `drain_stage_verified`; FAIL ⇒ `drain_stage_verify_failed` plus
 *    executable feedback on the existing `verifyFailures` channel). A
 *    CONFIG-ERROR skip is a THIRD, neutral state (`drain_stage_verify_skipped`,
 *    `verifyConfigError: true`, NO `verifyFailures` write) — same semantics the
 *    settle path applies to `vr.skipped`, so a broken rule file is never
 *    recorded as "the stage produced nothing";
 * 3. the intent is tombstoned (`completeDrain`), the pipeline STAYS frozen
 *    (`blockedReason: "drain_completed"`) and the decision menu is presented —
 *    with the SAME `onStageChanged` forwarding the frozen branch uses, so a
 *    `choose_stage` decision after a drain still dispatches the executor.
 *
 * Never transitions, never dispatches, never auto-resumes.
 *
 * REVIEW limitation (DR-1-5): for `currentStage === "review"` the drain only
 * performs RULE verification (`verifySource: "rule"` on both audits). It does
 * NOT claim a review conclusion — that judgement belongs exclusively to
 * `evaluateReviewExitGate` / `parseReviewConclusion`, which this module never
 * calls and never replaces.
 */

import type { PipelineConfig, SessionMeta } from "../types";
import { AUDIT_THROTTLE_WINDOW_MS } from "../constants";
import { safeWriteAuditLog } from "../utils/auditLog";
import { shouldEmitWithinWindow } from "../utils/audit-throttle";
import { extractAssistantMessages, extractToolCallRecords } from "./session-state";
import { runVerification, type VerificationRunResult } from "./auto-verifier";
import { checkExecutorExitLiveness } from "./executor-exit-guard";
import { completeDrain, isDrainActive } from "./auto-pipeline/drain-policy";
import { requestDecision, resolveDecisionReason, type RequestDecisionOpts } from "./flow-state";
import { buildOnStageChangedCallback } from "../commands/pipeline-start";

/** The runtime surface the drain consumer needs. */
export interface DrainConsumeCtx {
  session: {
    getMeta: () => SessionMeta | undefined;
    updateMeta: (patch: Partial<SessionMeta>) => SessionMeta | undefined;
  };
  ui: { notify: (msg: string) => void };
  _ctx?: unknown;
  pi?: unknown;
  hasUI?: boolean | (() => boolean);
  /**
   * Phase 0 (182) parity — the frozen branch forwards this into
   * `requestDecision`, so a `choose_stage` decision dispatches the target stage
   * executor automatically. The drain ending must forward it too; callers may
   * inject their own, otherwise {@link buildDrainDecisionOpts} builds the
   * shared one.
   */
  onStageChanged?: (freshMeta: SessionMeta) => Promise<void>;
}

/**
 * Builds the decision-menu options of the drain ending. `onStageChanged` is
 * ALWAYS present (caller-provided or the shared
 * {@link buildOnStageChangedCallback}) so the post-drain menu keeps the 182
 * "choose a stage ⇒ it is dispatched" behavior other menu paths have.
 *
 * @param ctx - The drain runtime context
 * @param config - The pipeline configuration
 * @returns The options handed to `requestDecision`
 */
export function buildDrainDecisionOpts(
  ctx: DrainConsumeCtx,
  config: PipelineConfig,
): RequestDecisionOpts {
  return {
    source: "settle",
    onStageChanged: ctx.onStageChanged ?? buildOnStageChangedCallback(ctx, config),
  };
}

/**
 * Renders the human-readable failure detail of a rule verification (flat
 * branches, so a future state never turns into a nested ternary — CR-1-6).
 *
 * @param vr - The verification run result
 * @returns One diagnostic line for the audit and the `verifyFailures` channel
 */
function describeDrainFailure(vr: VerificationRunResult): string {
  const structured = (vr.structuredResult?.failures ?? [])
    .map((failure) => `${failure.ruleType}: ${failure.detail}`)
    .join(" | ");
  if (structured) return structured;
  if (vr.ruleMissing.length > 0) return `missing deliverables: ${vr.ruleMissing.join(", ")}`;
  return "rule verification did not pass";
}

/**
 * Consumes the in-flight stage of an ACTIVE drain, then keeps the pipeline
 * frozen for the decision menu.
 *
 * @param ctx - The settle runtime context
 * @param config - The pipeline configuration
 * @param meta - Session metadata captured by the caller (re-read internally)
 */
export async function consumeDrainedStage(
  ctx: DrainConsumeCtx,
  config: PipelineConfig,
  meta: SessionMeta,
): Promise<void> {
  const fresh: SessionMeta = ctx.session.getMeta() ?? meta;
  if (!isDrainActive(fresh)) return;              // defensive: no intent, no effect

  const stage = fresh.currentStage;
  // 1. The executor must be gone — a drain never consumes a running stage.
  if (checkExecutorExitLiveness(config, fresh, stage).live) {
    if (shouldEmitWithinWindow(`drain_wait:${fresh.pipelineId}:${fresh.stageStartTime}`, AUDIT_THROTTLE_WINDOW_MS)) {
      await safeWriteAuditLog("drain_waiting_executor", {
        pipelineId: fresh.pipelineId,
        stage,
        reason: fresh.freezeDrain?.reason ?? "drain",
      }, "info");
    }
    return;
  }

  // 2. Verify the drained stage ONCE with the shared verification service.
  const assistantMessages = extractAssistantMessages(ctx._ctx as never);
  const toolCallRecords = extractToolCallRecords(ctx._ctx as never);
  const vr = await runVerification(config, fresh, assistantMessages, { toolCallRecords });

  // Three states, never two: a CONFIG-ERROR skip is NOT a stage failure (it
  // mirrors the settle path's `verify_config_skip` semantics — no
  // `verifyFailures` evidence, an explicit marker instead).
  let outcome: "verified" | "verify_failed" | "verify_skipped" = "verify_failed";

  if (vr.skipped === true) {
    outcome = "verify_skipped";
    const errorSummary = vr.configErrors?.join("; ") ?? "unknown config error";
    ctx.session.updateMeta({ verifyConfigError: true });
    await safeWriteAuditLog("drain_stage_verify_skipped", {
      pipelineId: fresh.pipelineId,
      stage,
      verdict: "skipped",
      verifySource: "rule",
      rulesSource: vr.rulesSource ?? "",
      detail: `verification config error: ${errorSummary}`,
    }, "warn");
  } else if (vr.rulePassed === true) {
    outcome = "verified";
    await safeWriteAuditLog("drain_stage_verified", {
      pipelineId: fresh.pipelineId,
      stage,
      verdict: "pass",
      verifySource: "rule",
      rulesSource: vr.rulesSource ?? "",
    }, "warn");
  } else {
    const detail = describeDrainFailure(vr);
    // Executable feedback through the EXISTING channel (same shape the settle
    // uses): the next owner turn sees exactly what the drain consumed.
    ctx.session.updateMeta({
      verifyFailures: [
        ...(ctx.session.getMeta()?.verifyFailures ?? []),
        {
          ruleType: vr.structuredResult?.failures?.[0]?.ruleType ?? "drainVerify",
          group: "drain-verify",
          detail,
          timestamp: Date.now(),
        },
      ],
    });
    await safeWriteAuditLog("drain_stage_verify_failed", {
      pipelineId: fresh.pipelineId,
      stage,
      verdict: "fail",
      verifySource: "rule",
      rulesSource: vr.rulesSource ?? "",
      detail,
    }, "warn");
  }

  // 3. Tombstone the intent and STAY frozen for the human decision.
  completeDrain(ctx.session, fresh, outcome);
  ctx.session.updateMeta({ blockedReason: "drain_completed" });
  const after = ctx.session.getMeta() ?? fresh;
  await requestDecision(
    {
      session: ctx.session,
      ui: ctx.ui,
      _ctx: ctx._ctx,
      hasUI: ctx.hasUI,
    } as Parameters<typeof requestDecision>[0],
    after,
    config,
    resolveDecisionReason(after),
    buildDrainDecisionOpts(ctx, config),
  );
}
