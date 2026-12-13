/**
 * @module spawn-dispatch-gate
 * 240 Phase 0 (Goal 1/2, D-B): the ONE dispatch-suppression predicate every
 * spawn entry consults before it dispatches.
 *
 * Incident (240): a settle that reached the frozen branch still consumed the
 * owner queue afterwards, so a stage executor was dispatched while the pipeline
 * was frozen/aborted — the "frozen pipeline keeps dispatching" defect.
 *
 * The gate is deliberately dependency-light (`./dormancy` + `../types` only, no
 * `flow-state`, no `subagent-rpc`) so leaf modules may load it without forming
 * a cycle; `subagent-rpc` imports it through a LAZY dynamic import (utils must
 * not import `../core` at load time).
 *
 * Drain (240 Phase 3) needs no extra predicate term: a draining pipeline keeps
 * `flowState: "blocked"` (frozen) until the decision menu is answered, so
 * `frozen` already covers it.
 */

import type { SessionMeta } from "../types";
import { isDormant, isFrozenMeta } from "./dormancy";

/** Why a dispatch was suppressed. */
export type DispatchSuppressionReason = "frozen" | "dormant";

/** Outcome of the dispatch gate. */
export type DispatchSuppression =
  | { suppressed: false }
  | { suppressed: true; reason: DispatchSuppressionReason };

/** Empty (not suppressed) result — single shared instance, never mutated. */
const NOT_SUPPRESSED: DispatchSuppression = { suppressed: false };

/**
 * Decides whether ANY stage-executor dispatch must be suppressed right now.
 *
 * Truth table:
 * - `flowState === "blocked"` / `"aborted"` / legacy `terminated` /
 *   `currentStage === "awaiting_human"` ⇒ `frozen`;
 * - otherwise `flowState === "aborted"` is already frozen, `completed` (and any
 *   meta without a pipelineId) ⇒ `dormant`;
 * - a running pipeline ⇒ not suppressed.
 *
 * @param meta - The session metadata to judge (callers pass the freshest read)
 * @returns The suppression verdict and its reason
 */
export function resolveDispatchSuppression(meta: SessionMeta | undefined): DispatchSuppression {
  if (!meta) return { suppressed: true, reason: "dormant" };
  if (isFrozenMeta(meta)) return { suppressed: true, reason: "frozen" };
  if (isDormant(meta)) return { suppressed: true, reason: "dormant" };
  return NOT_SUPPRESSED;
}
