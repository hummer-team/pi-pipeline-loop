/**
 * @module executor-vanish
 * 271 Phase 0: the two pure decisions H1 (vanish watchdog) and H2 (persisted
 * attribution) share.
 *
 * Criterion (271 ledger #3): flow continuity — a stage whose executor stops
 * without ever delivering a terminal lifecycle event must still be able to
 * continue. Both decisions therefore read the PERSISTED dispatch fact
 * (`meta.activeSpawns`), never the in-memory lifecycle registry: after a
 * reload the registry is empty while the ledger entry survives.
 *
 * Boundaries (271 scope guard): no timers, no meta writes, no new meta field,
 * no new constant — the wait window reuses `spawnWaitTimeoutMs`
 * (`DEFAULT_SPAWN_WAIT_TIMEOUT_MS`). Missing evidence never guesses: an absent
 * fact degrades to `null` so callers keep their original no-op semantics.
 */

import type { PipelineStage, SessionMeta } from "../types";
import { DEFAULT_SPAWN_WAIT_TIMEOUT_MS } from "../constants";

/**
 * The normalized shape of a persisted dispatch fact (`activeSpawns` entry with
 * a real `agentId`). `startedAt` is the ledger timestamp the vanish window is
 * measured from.
 */
export interface DispatchFact {
  stage: PipelineStage;
  agentName: string;
  agentId: string;
  startedAt: number;
}

/** Result of the three-state vanish judgement. */
export type VanishVerdict = "live" | "vanished";

/**
 * Resolves the persisted dispatch fact for `agentId` from `meta.activeSpawns`
 * — the ONLY truth source (271 ledger #12). A `reserved` placeholder carries
 * no `agentId` and therefore never matches; a missing meta / missing map /
 * empty id / unmatched id all return `null` (never a fallback to the
 * in-memory registry, never a guessed stage).
 */
export function resolveDispatchFact(
  meta: SessionMeta | undefined,
  agentId: string,
): DispatchFact | null {
  if (!meta || !agentId) return null;
  const ledger = meta.activeSpawns;
  if (!ledger) return null;
  for (const [stageKey, entry] of Object.entries(ledger)) {
    if (!entry || entry.agentId !== agentId) continue;
    return {
      stage: stageKey as PipelineStage,
      agentName: entry.agentName,
      agentId,
      startedAt: entry.startedAt,
    };
  }
  return null;
}

/**
 * Three-state vanish judgement, ordered (271 ledger #10):
 * `live` → the executor is still running; `settled` → it finished without a
 * terminal event reaching the seam, so it is gone; `unknown` (no manager
 * singleton / process restarted) → gone only once a full window has elapsed
 * since dispatch, live inside the window.
 */
export function classifyExecutorVanish(input: {
  fact: DispatchFact;
  probe: "live" | "settled" | "unknown";
  now: number;
  windowMs: number;
}): VanishVerdict {
  if (input.probe === "live") return "live";
  if (input.probe === "settled") return "vanished";
  return input.now - input.fact.startedAt >= input.windowMs ? "vanished" : "live";
}

/** The wait window: configured `spawnWaitTimeoutMs`, else the shared default. */
export function executorVanishWindowMs(config: { spawnWaitTimeoutMs?: number } | undefined): number {
  return config?.spawnWaitTimeoutMs ?? DEFAULT_SPAWN_WAIT_TIMEOUT_MS;
}
