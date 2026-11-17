/**
 * @module design-review/liveness-audit
 * 235 Phase 4 (D1/DR-1-2/DR-2-2/DR-3-4): the ONE emitter for the two
 * operation-liveness audit events.
 *
 * Why a shared module and not inline writes at each gate:
 * - A single settle touches the gate TWICE (the hook before verification, then
 *   the coordinator handler that consumes the outcome). Both must be guarded,
 *   but the operator must see ONE escape per operation — a duplicated
 *   `design_review_operation_liveness_escape` reads like two separate timeouts
 *   and hides the fact that the bound fired exactly once (DR-3-3 acceptance).
 * - The two channels (defer / escape) must stay byte-compatible wherever they
 *   are written, otherwise a hook-side line and a coordinator-side line cannot
 *   be read with the same query.
 *
 * Throttle semantics: the escape key is `operationId + basis + anchor`. An
 * operation is escaped AT MOST ONCE per window because `operation.updatedAt`
 * is only refreshed at dispatch / send_intent / terminal — while the fact
 * stays stale the verdict (and therefore the line) is identical, so a repeat
 * carries no new information. Keying on the ANCHOR rather than the clock keeps
 * "one escape per timeout" true for a fast test loop too, while a genuinely
 * new dispatch (new anchor) is always audible.
 * The deferral line is NOT throttled: it is the evidence that the gate is
 * doing its job, and it is bounded by the number of settles.
 */

import { AUDIT_THROTTLE_WINDOW_MS } from "../../constants";
import { shouldEmitWithinWindow } from "../../utils/audit-throttle";
import { safeWriteAuditLog } from "../../utils/auditLog";
import type { OperationLiveness } from "./operation-liveness";

/** Fields common to both events (all optional so each site sends what it has). */
export interface LivenessAuditContext {
  pipelineId?: string;
  stage?: string;
  round?: number | string;
  operationId?: string;
  /** Which entry produced the verdict (`settle` / `advance` / `consume_deferred` / …). */
  trigger?: string;
  /** Coordinator-side discriminator (`consume_deferred` / `consume_escaped`). */
  action?: string;
}

function baseFields(
  ctxIn: LivenessAuditContext,
  liveness: OperationLiveness,
): Record<string, string> {
  const fields: Record<string, string> = {
    operationId: ctxIn.operationId ?? "-",
    basis: liveness.basis,
  };
  if (ctxIn.pipelineId !== undefined) fields.pipelineId = ctxIn.pipelineId;
  if (ctxIn.stage !== undefined) fields.stage = ctxIn.stage;
  if (ctxIn.round !== undefined) fields.round = String(ctxIn.round);
  if (ctxIn.trigger !== undefined) fields.trigger = ctxIn.trigger;
  if (ctxIn.action !== undefined) fields.action = ctxIn.action;
  if (liveness.runId !== undefined) fields.runId = liveness.runId;
  if (liveness.agentId !== undefined) fields.agentId = liveness.agentId;
  return fields;
}

/**
 * Record that a live bound operation deferred this consumption. Never
 * throttled: each deferral is a distinct "we waited" fact.
 */
export async function auditOperationLiveDefer(
  ctx: LivenessAuditContext,
  liveness: OperationLiveness,
): Promise<void> {
  await safeWriteAuditLog("design_review_settle_deferred_operation_live", baseFields(ctx, liveness));
}

/**
 * Record that a persisted liveness fact went stale past its bound and the
 * deferral was released. NEVER silent (that is the whole point of DR-1-2):
 * the first escape for an operation always lands, later duplicates inside the
 * same window are suppressed because they describe the identical verdict.
 */
export async function auditOperationLivenessEscape(
  ctx: LivenessAuditContext,
  liveness: OperationLiveness,
): Promise<void> {
  const key = `operation_liveness_escape:${ctx.pipelineId ?? ""}:${ctx.operationId ?? "-"}:${liveness.basis}:${String(liveness.anchorAt ?? 0)}`;
  if (!shouldEmitWithinWindow(key, AUDIT_THROTTLE_WINDOW_MS)) return;
  await safeWriteAuditLog("design_review_operation_liveness_escape", {
    ...baseFields(ctx, liveness),
    elapsedMs: String(liveness.elapsedMs ?? 0),
    timeoutMs: String(liveness.timeoutMs ?? 0),
  }, "warn");
}