/**
 * @module executor-vanish-watchdog
 * 271 Phase 2 (H1): a ONE-shot delayed watchdog for an executor that vanishes
 * without ever delivering a terminal lifecycle event.
 *
 * Why: the deferred-advance seam is only entered by a terminal event. When the
 * executor silently disappears (no `subagents:completed/failed`) nothing fires.
 * This watchdog is armed on dispatch, re-reads the persisted ledger entry when
 * it expires and — only while that entry still names the same agentId — judges
 * liveness with the three-state rule (`classifyExecutorVanish`): still live ⇒
 * re-arm for a full window, gone ⇒ hand the fact to the seam's existing guard
 * chain (`reportVanished`).
 *
 * Same shape as `pending-spawn-stall`: module-level deps refreshed per owner
 * hook, `setTimeout` + `unref()`, one-shot PER ENTRY, no new constants, no meta
 * writes here and — deliberately — no user-facing channel at all: the watchdog
 * stays silent, and the seam's own wake path remains the only speaker.
 */

import type { PipelineConfig, SessionMeta } from "../types";
import { probeAgentState } from "../utils/subagents-introspect";
import {
  classifyExecutorVanish,
  executorVanishWindowMs,
  type DispatchFact,
} from "./executor-vanish";

export interface ExecutorVanishWatchdogDeps {
  getMeta: () => SessionMeta | undefined;
  getConfig: () => PipelineConfig;
  audit: (event: string, payload: Record<string, unknown>) => void;
  /** Probe injection point (defaults to the pi-subagents manager probe). */
  probe?: (agentId: string) => "live" | "settled" | "unknown";
  /** Hand a vanished executor to the continuation seam. */
  reportVanished: (fact: DispatchFact) => void;
}

/** Module-level deps, refreshed per hook invocation (same pattern as the stall watchdog). */
let deps: ExecutorVanishWatchdogDeps | null = null;
const activeWatchdogs = new Map<string, ReturnType<typeof setTimeout>>();
/**
 * Keys already reported: one-shot holds PER ENTRY, not per concurrent arm. A
 * repeated arm for the same `(pipelineId, stage, agentId)` must not re-report
 * the same vanished executor; records are dropped by `clearExecutorVanishWatchdog`
 * when the pipeline lifecycle ends.
 */
const reportedVanishes = new Set<string>();

/** Installs (or clears, with `null`) the vanish watchdog deps. */
export function setExecutorVanishWatchdogDeps(next: ExecutorVanishWatchdogDeps | null): void {
  deps = next;
}

function watchdogKey(pipelineId: string, fact: DispatchFact): string {
  return `${pipelineId}:${fact.stage}:${fact.agentId}`;
}

function schedule(key: string, fact: DispatchFact, delayMs: number): void {
  const timer = setTimeout(() => { fire(key, fact); }, delayMs);
  // The watchdog must never keep the host event loop alive (same rule as the
  // stall watchdog: a one-shot/CLI host has to be able to exit).
  (timer as unknown as { unref?: () => void }).unref?.();
  activeWatchdogs.set(key, timer);
}

/**
 * Arms ONE deadline per `(pipelineId, stage, agentId)`. `deps === null` (cold
 * start / non-owner session) arms nothing at all: an unowned timer would fire
 * against no meta. A key whose vanish was already reported stays a no-op.
 */
export function armExecutorVanishWatchdog(pipelineId: string, fact: DispatchFact): void {
  if (deps === null) return;
  const key = watchdogKey(pipelineId, fact);
  if (activeWatchdogs.has(key) || reportedVanishes.has(key)) return;
  const windowMs = executorVanishWindowMs(deps.getConfig());
  schedule(key, fact, Math.max(0, fact.startedAt + windowMs - Date.now()));
}

/**
 * Expiry handler: re-reads the ledger entry (the only evidence that the fact
 * still holds), judges liveness, then either re-arms or reports once.
 */
function fire(key: string, fact: DispatchFact): void {
  activeWatchdogs.delete(key);
  const current = deps; // re-read: deps refresh per hook
  if (current === null) return;
  const meta = current.getMeta();
  if (meta?.activeSpawns?.[fact.stage]?.agentId !== fact.agentId) {
    // Entry already cleared or replaced by another identity — a stale timer
    // must never report a vanished executor that is no longer owned here.
    current.audit("executor_vanish_watchdog_stale", {
      pipelineId: meta?.pipelineId ?? "",
      stage: fact.stage,
      agentId: fact.agentId,
    });
    return;
  }

  const windowMs = executorVanishWindowMs(current.getConfig());
  const probe = (current.probe ?? probeAgentState)(fact.agentId);
  const verdict = classifyExecutorVanish({ fact, probe, now: Date.now(), windowMs });
  if (verdict === "live") {
    // A full window, NOT `startedAt + window - now`: `startedAt` is already in
    // the past here, which would re-arm at 0ms and busy-loop.
    schedule(key, fact, windowMs);
    current.audit("executor_vanish_watchdog_rescheduled", {
      pipelineId: meta.pipelineId ?? "",
      stage: fact.stage,
      agentId: fact.agentId,
      probe,
    });
    return;
  }

  reportedVanishes.add(key);
  current.audit("executor_vanish_detected", {
    pipelineId: meta.pipelineId ?? "",
    stage: fact.stage,
    agentId: fact.agentId,
    ageMs: String(Date.now() - fact.startedAt),
    probe,
  });
  try {
    current.reportVanished(fact);
  } catch (err) {
    current.audit("executor_vanish_report_failed", {
      pipelineId: meta.pipelineId ?? "",
      stage: fact.stage,
      agentId: fact.agentId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Production cleanup point: drops every armed deadline and reported-vanish
 * record of ONE pipeline. Called from `session_shutdown` when the pipeline
 * lifecycle ends; a child panel close must not clear it.
 */
export function clearExecutorVanishWatchdog(pipelineId: string): void {
  if (!pipelineId) return;
  const prefix = `${pipelineId}:`;
  for (const [key, timer] of activeWatchdogs) {
    if (key.startsWith(prefix)) {
      clearTimeout(timer);
      activeWatchdogs.delete(key);
    }
  }
  for (const key of reportedVanishes) {
    if (key.startsWith(prefix)) reportedVanishes.delete(key);
  }
}

/** Test-only: clear all armed deadlines, records and deps. */
export function __resetExecutorVanishWatchdog(): void {
  for (const timer of activeWatchdogs.values()) clearTimeout(timer);
  activeWatchdogs.clear();
  reportedVanishes.clear();
  deps = null;
}
