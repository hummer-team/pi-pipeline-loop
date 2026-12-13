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
 *    executable feedback on the existing `verifyFailures` channel);
 * 3. the intent is tombstoned (`completeDrain`), the pipeline STAYS frozen
 *    (`blockedReason: "drain_completed"`) and the decision menu is presented.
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
import { runVerification } from "./auto-verifier";
import { checkExecutorExitLiveness } from "./executor-exit-guard";
import { completeDrain, isDrainActive } from "./auto-pipeline/drain-policy";
import { requestDecision, resolveDecisionReason } from "./flow-state";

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
  const passed = vr.rulePassed === true && vr.skipped !== true;

  if (passed) {
    await safeWriteAuditLog("drain_stage_verified", {
      pipelineId: fresh.pipelineId,
      stage,
      verdict: "pass",
      verifySource: "rule",
      rulesSource: vr.rulesSource ?? "",
    }, "warn");
  } else {
    const detail = vr.skipped === true
      ? `verification config error: ${vr.configErrors?.join("; ") ?? "unknown"}`
      : vr.ruleMissing.length > 0
        ? `missing deliverables: ${vr.ruleMissing.join(", ")}`
        : (vr.structuredResult?.failures ?? [])
            .map((f) => `${f.ruleType}: ${f.detail}`)
            .join(" | ") || "rule verification did not pass";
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
  completeDrain(ctx.session, fresh, passed ? "verified" : "verify_failed");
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
    { source: "settle" },
  );
}
