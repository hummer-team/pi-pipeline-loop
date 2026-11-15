/**
 * @module resume/resumability
 * 233 Phase 0: the SINGLE resumability predicate (D7/D11).
 *
 * Facts:
 * - "Resumable" was previously written twice (`RESUMABLE_STAGES.includes(...)`
 *   in pipeline-start.ts and pipeline-resume-menu.ts) and "liveness" lived in
 *   the running-doc guard; the two were never combined. This module is the one
 *   place they meet.
 * - `completed` is NEVER resumable (D11); the refusal text is produced only by
 *   `describeNotResumable` — no second refusal copy may exist anywhere.
 * - Lock evidence (`autoLockHeldElsewhere`) is a PURE input: callers decide
 *   whether their track contributes it (auto pointer-resume does, the human
 *   `running` menu passes `false` — DR-2-3).
 */

import type { FlowState, PipelineStage, SessionMeta } from "../../types";
import { RESUMABLE_STAGES } from "../../constants";
import type { RunningDocEvidence, RunningDocHit } from "../auto-pipeline/running-doc-guard";
import * as runningDocGuard from "../auto-pipeline/running-doc-guard";

/** Everything `isResumableRun` needs beyond the meta itself. */
export interface ResumeEvidence {
  flowState: FlowState;
  stalledEvidence: RunningDocEvidence;
  /** TRUE when the job lock is held by a DIFFERENT job in this process. */
  autoLockHeldElsewhere?: boolean;
}

/** Why a run is not resumable (the only refusal-reason vocabulary). */
export type NotResumableReason =
  | "stage_not_resumable"
  | "run_active"
  | "run_not_interrupted";

/** Build the sidecar `hit` a meta-backed classification is measured against. */
function metaAsHit(meta: SessionMeta): RunningDocHit {
  return {
    index: 0,
    doc: meta.pipelineId ?? "",
    stage: meta.currentStage,
    pipelineId: meta.pipelineId,
  };
}

/**
 * Assemble `RunningDocEvidence` from a session meta (233 Phase 0 task 1).
 * Same shape as the inline evidence `pipeline-auto.ts` builds for
 * `findRunningDoc`, extracted so the human and auto read paths share ONE
 * construction (no second evidence assembly allowed).
 *
 * `opts.probeAgent` defaults to a non-probing "unknown" resolver so callers
 * without an introspection channel still degrade by TTL, never crash.
 */
export function buildRunningDocEvidence(
  meta: SessionMeta,
  opts?: {
    probeAgent?: (agentId: string) => "live" | "settled" | "unknown";
    now?: number;
  },
): RunningDocEvidence {
  const stage: PipelineStage | undefined = meta.currentStage;
  return {
    metaPipelineId: meta.pipelineId,
    metaStage: stage,
    activeSpawn: stage ? meta.activeSpawns?.[stage] : undefined,
    hasPendingSpawn: Boolean(stage && meta.pendingSpawns?.[stage]),
    probeAgent: opts?.probeAgent ?? (() => "unknown"),
    now: opts?.now ?? Date.now(),
  };
}

/**
 * The ONE resumability predicate (D7/D11):
 * - `currentStage` outside `RESUMABLE_STAGES` (notably `completed`) is never
 *   resumable — `stage_not_resumable`;
 * - a lock held by another auto job blocks resumption — `run_active`;
 * - `flowState = aborted` OR a stalled executor (no live/pending spawn)
 *   means the run WAS interrupted — resumable;
 * - a live executor is still working — `run_not_interrupted`.
 */
export function isResumableRun(
  meta: SessionMeta,
  ev: ResumeEvidence,
): { resumable: boolean; reason?: NotResumableReason } {
  if (!RESUMABLE_STAGES.includes(meta.currentStage)) {
    return { resumable: false, reason: "stage_not_resumable" };
  }
  if (ev.autoLockHeldElsewhere === true) {
    return { resumable: false, reason: "run_active" };
  }
  const interrupted =
    ev.flowState === "aborted" ||
    runningDocGuard.classifyRunningDoc(metaAsHit(meta), ev.stalledEvidence) === "stalled";
  if (!interrupted) {
    return { resumable: false, reason: "run_not_interrupted" };
  }
  return { resumable: true };
}

/**
 * The ONLY user-visible refusal copy for a non-resumable run. Every message
 * contains the literal `cannot be resumed`, the raw reason value, and an
 * actionable exit (`Restart job` + `/pipeline-start` for a dead stage,
 * `/pipeline-status` for an actively held lock).
 */
export function describeNotResumable(reason: string, meta: SessionMeta): string {
  const stage = meta.currentStage;
  if (reason === "run_active") {
    return (
      `Pipeline "${meta.pipelineId}" at stage "${stage}" cannot be resumed (${reason}) — ` +
      `another auto job is holding its run lock. Wait for it to finish or check /pipeline-status.`
    );
  }
  return (
    `Pipeline "${meta.pipelineId}" at "${stage}" cannot be resumed (${reason}) — ` +
    `use /pipeline-auto "Restart job" to rebuild the job, or start a new pipelineId with /pipeline-start.`
  );
}
