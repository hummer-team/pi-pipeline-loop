/**
 * @module spawn-evidence
 * Shared evidence scanner for `activeSpawns` entries (Phase 2 / 179, G3).
 *
 * Historically the duplicate-spawn guard read a single stage key
 * (`meta.activeSpawns[currentStage]`), which created a cross-stage blind spot:
 * after advancing to a new stage, a still-live same-agent child from the
 * previous stage became invisible to the guard, producing same-agent twins.
 *
 * This module centralizes the scan so tool-guard (3c suppression) and the
 * subagent-rpc wait-and-settle pre-check share one implementation.
 *
 * Evidence model (unchanged semantics):
 * - Primary: entry has an `agentId` AND `probeAgentState(agentId) === "live"`
 * - Secondary: entry is `reserved` and started less than RESERVED_SPAWN_EVIDENCE_MS ago
 *
 * Phase 4 (182) same-stage blind spot supplement → 218 P0 (T0.6):
 * The cross-stage scan (`excludeStage`) catches twins from prior stages; the
 * same-stage blind spot is closed by the EVENT LEDGER alone: manual and
 * Agent-tool dispatches enter `activeSpawns` via `subagents:started`
 * (`source:"event"`, see `src/utils/spawn-ledger.ts`). The old
 * `findLiveAgentByName` name-probe is RETIRED in 218 — the upstream manager
 * exposes no enumeration (`listRecords` never existed in 0.22.0), so the
 * probe was constant null. Same-stage evidence comes exclusively from the
 * ledger.
 */

import type { PipelineStage, SessionMeta } from "../types";
import { probeAgentState } from "./subagents-introspect";

/**
 * Reserved in-flight evidence window (ms). A `reserved` activeSpawns entry
 * (spawn ping in flight, no probeable id yet) counts as evidence only within
 * this window after `startedAt`.
 */
export const RESERVED_SPAWN_EVIDENCE_MS = 60_000;

/** A matched activeSpawns evidence entry. */
export interface SpawnEvidenceHit {
  /** Stage key under which the evidence entry is stored. */
  stage: PipelineStage;
  /** Agent id when present (probeable for `probe_live` hits). */
  agentId?: string;
  /** Which evidence tier matched. */
  basis: "probe_live" | "reserved";
}

/** Shape of a single activeSpawns entry (structural subset of SessionMeta). */
type ActiveSpawnEntry = NonNullable<SessionMeta["activeSpawns"]>[PipelineStage];

/**
 * Scans all `activeSpawns` entries for ANY live evidence, regardless of agent
 * name. Used as the degraded probe when `anyTopLevelRunning()` is unavailable
 * (e.g. confirm-gate deferral, Phase 4 / 179).
 *
 * @param activeSpawns - The meta.activeSpawns map (may be undefined)
 * @returns The first live/reserved hit, or null when no live evidence exists
 */
export function anyActiveSpawnEvidence(
  activeSpawns: SessionMeta["activeSpawns"],
): SpawnEvidenceHit | null {
  if (!activeSpawns) return null;

  for (const [stageKey, entry] of Object.entries(activeSpawns)) {
    const spawn = entry as ActiveSpawnEntry | undefined;
    if (!spawn) continue;

    if (spawn.agentId && probeAgentState(spawn.agentId) === "live") {
      return { stage: stageKey as PipelineStage, agentId: spawn.agentId, basis: "probe_live" };
    }
    if (spawn.reserved && (Date.now() - spawn.startedAt) < RESERVED_SPAWN_EVIDENCE_MS) {
      return { stage: stageKey as PipelineStage, agentId: spawn.agentId, basis: "reserved" };
    }
  }
  return null;
}

/**
 * 240 Phase 0 (Goal 1/2): true when the stage's executor is QUEUED but not yet
 * dispatched/consumed — the owner-side `pendingSpawns[stage]` entry.
 *
 * A queue entry is first-class defer evidence: the settle must not advance (or
 * re-verify) while an executor for the current stage is still owed a dispatch.
 * "In flight" therefore ends when:
 * - `dispatchConsumedAt` is set (a manual dispatch consumed the authorization,
 *   218 Q23-A);
 * - the entry belongs to ANOTHER pipeline (ownership residue the consumer
 *   discards);
 * - the stage was ALREADY dispatched for THIS visit
 *   (`spawnedStages[stage] === stageStartTime`) — the consumer's own
 *   duplicate-spawn guard clears that entry, so it is not a dispatch still
 *   owed (the 211 chain-A incident residue is exactly this shape).
 *
 * @param meta - Current session metadata
 * @param stage - Stage whose queue slot is judged
 * @returns true when a queued, not yet dispatched executor entry exists
 */
export function hasQueuedExecutor(meta: SessionMeta, stage: PipelineStage): boolean {
  const entry = meta.pendingSpawns?.[stage];
  if (entry === undefined || entry.dispatchConsumedAt !== undefined) return false;
  if (entry.pipelineId && meta.pipelineId && entry.pipelineId !== meta.pipelineId) return false;
  return meta.spawnedStages?.[stage] !== meta.stageStartTime;
}

/**
 * Scans all `activeSpawns` entries for evidence that `expectedAgent` is live.
 *
 * @param activeSpawns - The meta.activeSpawns map (may be undefined)
 * @param expectedAgent - Agent name to match (entries with other names are skipped)
 * @param opts.excludeStage - Optional stage key to ignore (used by the
 *   wait-and-settle pre-check to look for live children in *other* stages)
 * @returns The first matching hit, or null when no live evidence exists
 */
export function scanActiveSpawnEvidence(
  activeSpawns: SessionMeta["activeSpawns"],
  expectedAgent: string,
  opts?: { excludeStage?: PipelineStage },
): SpawnEvidenceHit | null {
  if (!activeSpawns) return null;
  const excludeStage = opts?.excludeStage;

  for (const [stageKey, entry] of Object.entries(activeSpawns)) {
    const spawn = entry as ActiveSpawnEntry | undefined;
    // Guard against legacy/historical entries without an agentName field.
    if (!spawn || spawn.agentName !== expectedAgent) continue;
    if (excludeStage && stageKey === excludeStage) continue;

    // Primary evidence: agentId + probe=live
    if (spawn.agentId && probeAgentState(spawn.agentId) === "live") {
      return { stage: stageKey as PipelineStage, agentId: spawn.agentId, basis: "probe_live" };
    }
    // Secondary evidence: reserved in-flight (< window)
    if (spawn.reserved && (Date.now() - spawn.startedAt) < RESERVED_SPAWN_EVIDENCE_MS) {
      return { stage: stageKey as PipelineStage, agentId: spawn.agentId, basis: "reserved" };
    }
  }
  return null;
}
