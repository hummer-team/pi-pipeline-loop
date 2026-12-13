/**
 * @module auto-pipeline/drain-policy
 * 240 Phase 3 (Goal 6, R2-Q4=A): the lifecycle of a DRAIN intent — the
 * strategy-layer freeze action that lets the in-flight stage finish while the
 * pipeline stays frozen.
 *
 * Boundaries:
 * - `drain` is NOT a frozen-default change: `isFrozen` / the frozen short-circuit
 *   are byte-identical. Drain only adds a policy branch reached from the freeze
 *   autopilot and a strategy sub-path inside the frozen settle.
 * - ONE intent per stage visit (`stage` + `stageStartTime`): a repeat
 *   `beginDrain` is a no-op, and a completed drain keeps its TOMBSTONE
 *   (`completedAt` / `outcome`) so the visit stays idempotent.
 * - The module only touches meta + audit (no dispatch, no transition, no
 *   verification) — the consumer is `core/drain-consume.ts`.
 */

import type { PipelineStage, SessionMeta } from "../../types";
import { safeWriteAuditLog } from "../../utils/auditLog";

/** Minimal session surface this module needs (write-only). */
type DrainSession = { updateMeta(patch: Partial<SessionMeta>): unknown } | undefined;

/** The stage visit the intent must match to be active. */
interface VisitIdentity {
  stage: PipelineStage;
  stageStartTime: number;
}

function sameVisit(meta: SessionMeta): boolean {
  const intent = meta.freezeDrain;
  return intent !== undefined
    && intent.stage === meta.currentStage
    && intent.stageStartTime === meta.stageStartTime;
}

/**
 * True when a DRAIN is active for the CURRENT visit: the intent matches the
 * visit and has not completed yet.
 *
 * @param meta - Current session metadata
 * @returns true when the frozen settle should take the drain sub-path
 */
export function isDrainActive(meta: SessionMeta): boolean {
  return sameVisit(meta) && meta.freezeDrain?.completedAt === undefined;
}

/**
 * Records the drain intent for the current visit (ONE-shot).
 *
 * @param session - Session write handle (undefined ⇒ meta is not persisted)
 * @param meta - Current session metadata
 * @param reason - The freeze reason that resolved to `drain`
 * @returns true when this call CREATED the intent, false when one already existed
 */
export function beginDrain(
  session: DrainSession,
  meta: SessionMeta,
  reason: string,
): boolean {
  // One intent per visit — INCLUDING a completed one (tombstone = idempotent).
  if (sameVisit(meta)) return false;

  const visit: VisitIdentity = { stage: meta.currentStage, stageStartTime: meta.stageStartTime };
  session?.updateMeta({
    freezeDrain: {
      reason,
      stage: visit.stage,
      stageStartTime: visit.stageStartTime,
      requestedAt: Date.now(),
    },
  });
  void safeWriteAuditLog("freeze_drain_started", {
    pipelineId: meta.pipelineId,
    stage: visit.stage,
    reason,
    stageStartTime: String(visit.stageStartTime),
  }, "warn");
  return true;
}

/**
 * Closes the drain intent of the current visit (tombstone, never a deletion).
 *
 * @param session - Session write handle
 * @param meta - Session metadata carrying the active intent
 * @param outcome - The verification outcome the drain consumed
 */
export function completeDrain(
  session: DrainSession,
  meta: SessionMeta,
  outcome: "verified" | "verify_failed" | "verify_skipped",
): void {
  const intent = meta.freezeDrain;
  if (!intent || intent.completedAt !== undefined) return;

  const completedAt = Date.now();
  session?.updateMeta({ freezeDrain: { ...intent, completedAt, outcome } });
  void safeWriteAuditLog("freeze_drain_completed", {
    pipelineId: meta.pipelineId,
    stage: intent.stage,
    outcome,
    reason: intent.reason,
    stageStartTime: String(intent.stageStartTime),
  }, "warn");
}
