/**
 * @module review-round
 * 225 Phase 2 (T2/Q3-A→D3): the persistent review ROUND ledger.
 *
 * Layer-neutral (utils): only touches meta shapes and the audit logger.
 * Rules, in priority order (the fix path of the original incident — "round 2
 * still patched `_1.md`" — comes from losing the round number between
 * dispatches):
 *
 * 1. No state / foreign pipeline → allocate round 1 for the CURRENT visit.
 * 2. `reviewRound.stageStartTime === meta.stageStartTime` → reuse the round
 *    verbatim. This covers retries AND the decision-menu / strategy-unfreeze
 *    resume: that path does NOT rebase `stageStartTime` (verified fact table),
 *    so an identical clock means the same visit.
 * 3. `meta.periodResumedAt` present AND the recorded round predates it → the
 *    `/pipeline-start` resume rebased `stageStartTime` to "now" — this is the
 *    SAME round continuing: keep `index` and `enteredAt` (freshness baseline),
 *    only re-point `stageStartTime` to the current visit clock.
 * 4. Anything else (a genuinely new review visit) → advance to `index + 1`
 *    with a fresh `enteredAt`.
 *
 * 227 review fix (issue 1): an EXPLICIT re-entry (`stage_advance({reenter:true})`)
 * is always a new visit: it forces rule 4 regardless of rules 2/3. Otherwise a
 * `/pipeline-start` resumed period (`periodResumedAt` + re-pointed clock, rule 3)
 * would keep both `index` and `enteredAt`, letting a PASS report written BEFORE
 * the re-entry still satisfy the freshness baseline (`mtime >= enteredAt`) and
 * pass completion-gate evidence ①.
 */

import type { ReviewRoundState, SessionMeta } from "../types";
import { safeWriteAuditLog } from "./auditLog";

/**
 * Why a round is being allocated:
 * - `dispatch` (default): a normal review dispatch — the resume/retry continuity
 *   rules 2/3 apply, so the same visit keeps its round and freshness baseline.
 * - `reenter`: an explicit same-stage re-entry — ALWAYS a new round, so every
 *   artifact written before the re-entry is stale by construction.
 */
export type ReviewRoundAllocationReason = "dispatch" | "reenter";

/**
 * Pure round allocation against the CURRENT meta. Never mutates anything.
 */
export function allocateReviewRound(
  meta: SessionMeta,
  now: number,
  reason: ReviewRoundAllocationReason = "dispatch",
): ReviewRoundState {
  const previous = meta.reviewRound;
  if (!previous || previous.pipelineId !== meta.pipelineId) {
    return { index: 1, stageStartTime: meta.stageStartTime, enteredAt: now, pipelineId: meta.pipelineId };
  }
  if (reason === "reenter") {
    // Explicit re-entry: skip the continuity rules (2/3) on purpose. The new
    // `enteredAt` is the re-entry clock, so any report written before it fails
    // the freshness check, and the advanced `index` points at a new file name.
    return {
      index: previous.index + 1,
      stageStartTime: meta.stageStartTime,
      enteredAt: now,
      pipelineId: meta.pipelineId,
    };
  }
  if (previous.stageStartTime === meta.stageStartTime) {
    return previous; // same visit identity: retry / non-rebase resume
  }
  if (
    meta.periodResumedAt !== undefined &&
    previous.stageStartTime <= meta.periodResumedAt
  ) {
    // /pipeline-start resume rebased stageStartTime AND stamped the marker:
    // same round continues, freshness baseline (enteredAt) preserved.
    return { ...previous, stageStartTime: meta.stageStartTime };
  }
  return {
    index: previous.index + 1,
    stageStartTime: meta.stageStartTime,
    enteredAt: now,
    pipelineId: meta.pipelineId,
  };
}

/**
 * 240 Phase 4 (DR-2-3): the ONE "did the round change?" predicate shared by
 * `ensureReviewRound` (dispatch side) and `allocateReviewRoundForCommit`
 * (commit side), so both emit the `review_round_allocated` audit on exactly the
 * same transitions — no drift between the two write points.
 */
function roundChanged(previous: ReviewRoundState | undefined, next: ReviewRoundState): boolean {
  return (
    !previous ||
    previous.index !== next.index ||
    previous.stageStartTime !== next.stageStartTime ||
    previous.enteredAt !== next.enteredAt ||
    previous.pipelineId !== next.pipelineId
  );
}

/**
 * Allocates (or reuses) the round and persists it ONLY when it changed
 * (`review_round_allocated` audit with index / isNew / stageStartTime).
 * `isNew` = "this allocation born a NEW round index" — true for the first
 * allocation AND for every index advance (rule 4); false for same-index
 * continuations (resume re-pointing, rule 3). Retries audit nothing.
 * Safe to call on every review dispatch.
 */
export function ensureReviewRound(
  meta: SessionMeta,
  session: { updateMeta(patch: Partial<SessionMeta>): unknown } | undefined,
  now: number,
  reason: ReviewRoundAllocationReason = "dispatch",
): ReviewRoundState {
  const next = allocateReviewRound(meta, now, reason);
  const previous = meta.reviewRound;
  if (roundChanged(previous, next)) {
    if (session) {
      session.updateMeta({ reviewRound: next });
    }
    void safeWriteAuditLog("review_round_allocated", reviewRoundAuditPayload(meta.pipelineId, next, previous));
  }
  return next;
}

/**
 * The `review_round_allocated` payload for one allocation — the SINGLE shape
 * both write points use, so 238/240 forensics and resume replay see identical
 * fields no matter where the round was allocated.
 */
function reviewRoundAuditPayload(
  pipelineId: string,
  next: ReviewRoundState,
  previous: ReviewRoundState | undefined,
): Record<string, string> {
  return {
    pipelineId,
    stage: "review",
    index: String(next.index),
    isNew: String(!previous || previous.index !== next.index),
    stageStartTime: String(next.stageStartTime),
  };
}

/**
 * 240 Phase 4 (Goal 5(3)): allocate the round at the review VISIT COMMIT.
 *
 * A round is bound to a visit, so it must be born where the visit is born: the
 * transition patch that enters `review`. The patch and the round are then
 * committed ATOMICALLY, and the dispatch side (`ensureReviewRound`) degrades to
 * rule 2 (same-visit reuse), which removes the cross-visit mis-numbering (D-C)
 * of a queued/deferred spawn.
 *
 * Pure: no meta write, no audit. The caller writes the audit AFTER the commit
 * persisted, using `auditPayload` (null ⇒ no change ⇒ no audit), so a refused
 * commit never produces a round audit.
 *
 * @param meta - The meta BEFORE the transition
 * @param nextStageStart - The `stageStartTime` the transition is about to write
 * @returns The allocated round and the audit payload ensureReviewRound would emit
 */
export function allocateReviewRoundForCommit(
  meta: SessionMeta,
  nextStageStart: number,
): { round: ReviewRoundState; auditPayload: Record<string, string> | null } {
  const round = allocateReviewRound({ ...meta, stageStartTime: nextStageStart }, nextStageStart);
  const previous = meta.reviewRound;
  return {
    round,
    auditPayload: roundChanged(previous, round)
      ? reviewRoundAuditPayload(meta.pipelineId, round, previous)
      : null,
  };
}
