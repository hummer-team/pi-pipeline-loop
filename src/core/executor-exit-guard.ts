/**
 * @module executor-exit-guard
 * 240 Phase 1 (Goal 2, R2-Q6=A): the ONE live-executor exit guard shared by
 * every stage-exit entry (`applyVerifyPass`, the `stage_advance` tool and the
 * confirm-reject routing seam).
 *
 * Why: a stage was advanced while its own executor was still running, which in
 * the 240 incident produced two overlapping executors and a "just dispatched,
 * now prove PASS" contradiction. The guard turns that into a DEFER: nothing is
 * counted (no verifyAttempts, no stageExitRefusal, no loop cycle, no visit) —
 * it is not a refusal, it is "wait for the executor you just dispatched".
 *
 * Evidence synthesis (same source as `isReviewExecutorLive`):
 * 1. `probe_live` / `reserved` — the shared `activeSpawns` scan for the stage's
 *    configured agent mention;
 * 2. `queued` — `pendingSpawns[stage]` without `dispatchConsumedAt` (240 Phase 0);
 * 3. `dispatch_marker` — REVIEW only: the same-turn `reviewDispatchedAt` marker.
 *    Other stages have no equivalent marker, so the mapping is stage-scoped.
 *
 * A stage with no configured executor (and not review) has nothing to wait for:
 * `live: false`.
 */

import type { PipelineConfig, PipelineStage, SessionMeta } from "../types";
import { resolveAgentMention } from "../utils/subagent-rpc";
import { hasQueuedExecutor, scanActiveSpawnEvidence } from "../utils/spawn-evidence";

/** Which evidence tier proved the executor is still live. */
export type ExecutorExitLivenessBasis =
  | "probe_live"
  | "reserved"
  | "queued"
  | "dispatch_marker";

/** Verdict of one exit-liveness check. `basis` is null exactly when `!live`. */
export interface ExecutorExitLiveness {
  live: boolean;
  basis: ExecutorExitLivenessBasis | null;
}

const NOT_LIVE: ExecutorExitLiveness = { live: false, basis: null };

/**
 * Judges whether the CURRENT executor of `stage` still owes work, i.e. whether
 * a stage exit must be deferred.
 *
 * `config` is optional because some in-process callers (`fix-executor`
 * completion) forward a ctx without it; the probe tier then simply has no agent
 * mention to scan, while the `queued` / `dispatch_marker` tiers still apply.
 *
 * @param config - The pipeline configuration (resolves the stage agent mention)
 * @param meta - The freshest readable session metadata
 * @param stage - The stage whose exit is being attempted
 * @returns The liveness verdict and the evidence tier that produced it
 */
export function checkExecutorExitLiveness(
  config: PipelineConfig | undefined,
  meta: SessionMeta,
  stage: PipelineStage,
): ExecutorExitLiveness {
  const expectedAgent = config ? resolveAgentMention(config, stage) : null;
  if (expectedAgent) {
    const hit = scanActiveSpawnEvidence(meta.activeSpawns, expectedAgent);
    if (hit) return { live: true, basis: hit.basis };
    // A queued dispatch is only evidence while the stage HAS a configured
    // executor — otherwise there is nobody to wait for and the entry is residue
    // the queue consumer will attempt (and fail) to deliver.
    if (hasQueuedExecutor(meta, stage)) return { live: true, basis: "queued" };
  }
  if (stage === "review" && meta.reviewDispatchedAt?.stageStartTime === meta.stageStartTime) {
    return { live: true, basis: "dispatch_marker" };
  }
  return NOT_LIVE;
}
