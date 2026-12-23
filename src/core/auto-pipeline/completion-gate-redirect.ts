/**
 * @module auto-pipeline/completion-gate-redirect
 * 262 Phase 1 (Q2-A): the shared completion-gate ④ redirect seam. When the
 * gate fails evidence ④ (`fix_commit_unproven`, fix-repairable), review → fix
 * is routed through `routeConfirmReject` (recheck barrier, live-executor
 * guard, loop budget and bound-exit refusal are all reused) and the redirect
 * is audited as `completion_gate_fix_redirect` with the requesting entry.
 *
 * Two redirect families exist (262 Q5=A):
 *  ① consumers that receive the outcome of `autoAdvanceAfterVerify`
 *    (settle, confirm_approve, deferred_advance) — they delegate to this
 *    helper;
 *  ② consumers that call `enforceCompletionGate` directly (stage_advance
 *    tool, decision menu, pipeline_handoff) — they keep their own inline
 *    identical sequence and stay untouched.
 * `pipeline_verify` is outside both families by contract: the verify tool only
 * reports `redirectStage` and never routes (the main thread owns stage_advance).
 */

import type { PipelineConfig, SessionMeta } from "../../types";
import { safeWriteAuditLog } from "../../utils/auditLog";
import { createPipelineUI, syncStageStatusBar } from "../pipeline-ui";

/** Minimal ctx surface shared by the settle/confirm/deferred callers. */
export type CompletionGateRedirectCtx = {
  session: {
    getMeta: () => SessionMeta | undefined;
    updateMeta: (patch: Partial<SessionMeta>) => SessionMeta | undefined;
  };
  ui?: { notify: (msg: string) => void; transition?: (ctx: unknown, from: string, to: string) => void };
  pi?: { sendUserMessage?: (msg: string, opts?: Record<string, unknown>) => void };
};

/** Minimal UI surface used for the settle-parity transition/status refresh. */
export interface CompletionGateRedirectUI {
  notify: (ctx: unknown, msg: string) => void;
  transition?: (ctx: unknown, from: string, to: string) => void;
}

/**
 * Routes a completion-gate ④ failure back from review to fix.
 *
 * @returns true when the route committed, false when a built-in guard refused it.
 */
export async function routeCompletionGateFixRedirect(
  config: PipelineConfig,
  ctx: CompletionGateRedirectCtx,
  meta: SessionMeta,
  opts: { entry: string; code: string; ui?: CompletionGateRedirectUI },
): Promise<boolean> {
  await safeWriteAuditLog("completion_gate_fix_redirect", {
    pipelineId: meta.pipelineId ?? "",
    stage: "review",
    entry: opts.entry,
    code: opts.code,
  }, "warn");

  // Dynamic import breaks the CJS cycle: stage-advancer statically imports the
  // verify-advance chain that eventually reaches this helper.
  const { routeConfirmReject } = await import("../stage-advancer");
  // Gate routing is NOT a human rejection: keep the current counter (no +1),
  // matching the other ④ consumers.
  const freshMeta = ctx.session.getMeta?.() ?? meta;
  const routed = await routeConfirmReject(
    config,
    ctx,
    freshMeta,
    "review",
    "fix",
    freshMeta.confirmRejections ?? 0,
    {
      reason: `completion gate: ${opts.code}`,
      auditEvent: "completion_gate_fix_redirect",
    },
  );
  if (routed) {
    // Settle UX parity with routeReviewFailAuto's post-routing behaviour.
    opts.ui?.transition?.(ctx, "review", "fix");
    syncStageStatusBar(createPipelineUI(config), ctx);
  }
  return routed;
}
