/**
 * @module auto-pipeline/job-liveness
 * 232 Phase 0: the SINGLE "is the auto job still alive?" predicate, extracted
 * verbatim from ask-reprompt's private `sidecarShowsRunningJob` (227 review fix
 * issues 1/2) so that every consumer judges liveness from the SAME four-way
 * match.
 *
 * Liveness is judged from the authoritative SIDECAR, not from the in-process
 * snapshot: an owner settle can begin after the lock was released (crash
 * recovery, another terminal, a resumed session), and `meta.autoJob` survives
 * `finalizeJob`/`handleDocFailure` until the next meta period. The sidecar must
 * exist, be `running`, name the SAME job, and the SAME document index must
 * still be `running`.
 */

import type { PipelineConfig, SessionMeta } from "../../types";
import { readStateForActiveLock } from "./config-overlay";
import type { AutoJobState } from "./job-state";

/**
 * Four-way liveness match (232 D3 / R4-Q3-A) — must stay STRICT, never widened:
 * - no sidecar at all ⇒ `false` (the session merely CARRIES an `autoJob`
 *   block — 220 INV-1: the human track stays byte-identical);
 * - a sidecar that exists but is not `running` ⇒ `false`;
 * - a different `jobId` ⇒ `false`;
 * - a different `docIndex` ⇒ `false`;
 * - the doc entry at `docIndex` is not `running` ⇒ `false`.
 */
export function isAutoDocLive(state: AutoJobState | null, meta: SessionMeta): boolean {
  if (!state || state.status !== "running") return false;
  const jobId = meta.autoJob?.jobId;
  if (!jobId || state.jobId !== jobId) return false;
  const docIndex = meta.autoJob?.docIndex;
  if (docIndex !== undefined && state.docIndex !== docIndex) return false;
  return state.docs[state.docIndex]?.status === "running";
}

/**
 * Convenience read: ONE sidecar read per call (`readStateForActiveLock` once),
 * then the shared {@link isAutoDocLive} predicate.
 */
export function readAutoDocLive(config: PipelineConfig, meta: SessionMeta): boolean {
  return isAutoDocLive(readStateForActiveLock(config.projectRoot), meta);
}
