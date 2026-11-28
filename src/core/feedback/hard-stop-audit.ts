/**
 * @module feedback/hard-stop-audit
 * 238 (I1/W13): the HARD-STOP feedback-gap OBSERVER — pure observability.
 *
 * Invariant I1: except for `wall_clock` / explicit `abort` / human aborts,
 * every hard stop must have been PRECEDED by attributable, executable
 * feedback in the SAME visit. The fact is read from `meta.lastFeedback`
 * (Phase 0's PERSISTED per-visit marker) — never from in-process state
 * (DR-2-7): the marker travels with meta across resumes/restarts, and the
 * visit identity is `stageStartTime` (a routed or resumed re-entry is a NEW
 * visit; a new visit with model-repairable hard stop and NO marker is a REAL
 * gap).
 *
 * This audit NEVER changes the stop path — it only warns (the callers keep
 * their own freeze/finalize semantics verbatim).
 */

import type { SessionMeta } from "../../types";
import { hasFeedbackForVisit } from "./envelope";
import { safeWriteAuditLog } from "../../utils/auditLog";

/**
 * Hard-stop reasons that are NOT model-repairable (the invariant's
 * exceptions): the wall-clock stop, an explicit job `abort`, and human
 * aborts. Any other reason observed at a stop point must be preceded by
 * feedback for the CURRENT visit.
 */
export const FEEDBACK_EXEMPT_STOP_REASONS: ReadonlySet<string> = new Set([
  "wall_clock",
  "abort",
  "aborted",
  "aborted_by_job",
  "human_abort",
]);

/**
 * Observe ONE hard stop: when the reason is model-repairable and the CURRENT
 * visit has NO persisted feedback marker, write `hard_stop_without_feedback`
 * (warn) with the visit facts. Observation ONLY — never throws, never
 * changes the stop path.
 */
export async function auditHardStopFeedbackGap(input: {
  meta: SessionMeta;
  reason: string;
}): Promise<void> {
  const reason = (input.reason ?? "").trim();
  if (FEEDBACK_EXEMPT_STOP_REASONS.has(reason)) return;
  if (hasFeedbackForVisit(input.meta)) return;
  await safeWriteAuditLog(
    "hard_stop_without_feedback",
    {
      pipelineId: input.meta.pipelineId ?? "",
      stage: input.meta.currentStage,
      reason,
      stageStartTime: String(input.meta.stageStartTime),
      lastFeedbackStageStartTime: String(input.meta.lastFeedback?.stageStartTime ?? "none"),
    },
    "warn",
    input.meta.pipelineId,
  );
}
