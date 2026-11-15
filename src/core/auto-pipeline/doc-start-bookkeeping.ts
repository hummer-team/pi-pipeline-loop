/**
 * @module auto-pipeline/doc-start-bookkeeping
 * 233 Phase 4: the ONE "doc started" sidecar transaction (R3's other half).
 *
 * Facts:
 * - Both the NEW-start path and the POINTER-RESUME path must record the same
 *   three facts (`pipelineId`, `status="running"`, `docIndex`) plus the stage
 *   visit stamp — a second divergent copy is exactly the "job does not know
 *   the doc is running" defect `findRunningDoc` then mishandles.
 * - NO disk write here: `writeJobState` stays with the caller (same order as
 *   the pre-233 inline block — bookkeeping first, one write after).
 * - The pointer-resume path passes `evidence` ONLY when the doc has no
 *   `startStageBasis` yet: how a doc FIRST started is a historical fact a
 *   resume must never rewrite.
 */

import type { AutoJobState } from "./job-state";
import { noteDocStage, clearPendingContinuation } from "./job-state";
import type { PipelineStage } from "../../types";

/** How this doc came to run (mirrors the start-stage evidence facts). */
export interface DocStartEvidence {
  basis: string;
  derivation: "explicit" | "auto";
}

/**
 * Mark `docs[index]` as RUNNING under `pipelineId`, advance `docIndex`, stamp
 * the stage visit, and clear any outstanding continuation hop. Pure state
 * mutation — the caller owns the `writeJobState` that follows.
 */
export function markDocStarted(
  state: AutoJobState,
  input: {
    index: number;
    pipelineId: string;
    stage: PipelineStage;
    now: number;
    /** Written ONLY when the doc has no `startStageBasis` yet (first start). */
    evidence?: DocStartEvidence;
  },
): void {
  const progress = state.docs[input.index];
  if (!progress) return;
  progress.pipelineId = input.pipelineId;
  progress.status = "running";
  progress.updatedAt = input.now;
  if (input.evidence && !progress.startStageBasis) {
    progress.startStageBasis = input.evidence.basis as never;
    progress.startStageDerivation = input.evidence.derivation;
  }
  // M3: `docIndex` = the doc CURRENTLY executing — advanced only here.
  state.docIndex = input.index;
  // H4: the startup stage is the ONLY other `lastStage` write besides settle.
  noteDocStage(state, input.index, input.stage, input.now);
  // Review round 2 (issue 3): the outstanding continuation hop is ANSWERED —
  // the reconcile must never fire for a doc that really started.
  clearPendingContinuation(state);
}
