/**
 * @module dispatch-fact-capture
 * 271 Phase 1 (H2): the pre-clear capture channel for the dispatch fact.
 *
 * Why this module exists: terminal observers run synchronously in registration
 * order, and the spawn-ledger observer clears `activeSpawns` BEFORE the
 * deferred-advance seam judges liveness (a contract, see `src/index.ts`). So
 * by the time the seam wants to attribute an orphan terminal entry, the
 * persisted fact is already gone. This observer is registered FIRST: it reads
 * the fact from `meta.activeSpawns` while the entry still exists and hands it
 * to the seam through a one-shot in-process snapshot.
 *
 * Boundaries (271 scope guard): no timers, no meta writes, no new meta field.
 * A missing reader or a missing fact is a silent no-op — attribution must never
 * be guessed, and observer errors must never break lifecycle registration.
 */

import type { SessionMeta } from "../types";
import { resolveDispatchFact, type DispatchFact } from "./executor-vanish";

/** Snapshot record: the fact plus the pipeline it was captured for. */
interface CapturedDispatchFact {
  fact: DispatchFact;
  pipelineId: string;
}

let _metaReader: (() => SessionMeta | undefined) | null = null;
const capturedFacts = new Map<string, CapturedDispatchFact>();

/**
 * Installs (or clears) the owner-scoped meta reader. Same shape as
 * `setOwnerMetaAccessor` / `setSpawnLedgerSession`: installed only from the
 * owner hook bridge, null on cold start (capture degrades to a no-op).
 */
export function setDispatchFactCaptureMetaReader(
  reader: (() => SessionMeta | undefined) | null,
): void {
  _metaReader = reader;
}

/**
 * Terminal-observer factory. MUST be registered before the spawn-ledger
 * observer — the ledger clears the very entry this observer reads.
 *
 * @returns Observer callback to subscribe via `registerTerminalObserver`
 */
export function createDispatchFactCaptureObserver(): (entry: { agentId?: string }) => void {
  return (entry: { agentId?: string }): void => {
    try {
      if (!entry.agentId) return;
      const meta = _metaReader?.();
      const fact = resolveDispatchFact(meta, entry.agentId);
      if (!fact) return;
      capturedFacts.set(fact.agentId, { fact, pipelineId: meta?.pipelineId ?? "" });
    } catch {
      // Fail-safe: capture must never break lifecycle registration.
    }
  };
}

/**
 * One-shot consumption of the captured fact for `agentId`: the record is
 * removed on read so the snapshot map stays bounded.
 */
export function takeCapturedDispatchFact(agentId: string): DispatchFact | null {
  if (!agentId) return null;
  const record = capturedFacts.get(agentId);
  if (!record) return null;
  capturedFacts.delete(agentId);
  return record.fact;
}

/**
 * Drops every snapshot captured for one pipeline. Called when the pipeline
 * lifecycle ends (`session_shutdown`), the same teardown point that clears the
 * spawn-stall watchdog records.
 */
export function clearDispatchFactCapture(pipelineId: string): void {
  if (!pipelineId) return;
  for (const [agentId, record] of capturedFacts) {
    if (record.pipelineId === pipelineId) capturedFacts.delete(agentId);
  }
}

/** Test-only: drop every snapshot and the installed reader. */
export function __resetDispatchFactCapture(): void {
  capturedFacts.clear();
  _metaReader = null;
}
