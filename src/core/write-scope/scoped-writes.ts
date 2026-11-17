/**
 * @module write-scope/scoped-writes
 * 235 D10 (ii-a): the guard's GRANTED-write ledger for the CURRENT
 * design-review operation.
 *
 * Storage: `meta.designReviewScopedWrites` — ONE record for the CURRENT
 * operation. Same self-invalidation discipline as `write-scope/denials.ts`:
 * a record whose `operationId`/`pipelineId` does not match the operation
 * being judged reads as `present: false` (no evidence), never as "no writes".
 *
 * Three distinguishable states, which is the whole point of (ii-a):
 * - `present: false`            → the recorder never ran for this operation;
 * - `present: true`, `paths: []`→ the recorder ran and granted ZERO writes;
 * - `present: true`, non-empty  → exactly those paths were granted.
 *
 * Write discipline (DR-1-5): `session.updateMeta` returns `undefined` when the
 * shared meta lock is busy and writes NOTHING (`core/session-state.ts`). A
 * record attempt therefore re-reads the latest meta on EVERY attempt (never
 * overwrites a concurrent writer with a stale whole-object merge) and gives up
 * after a bounded number of attempts with a throttled audit — losing a ledger
 * entry must be observable, never a silent "recorded" success.
 */

import type { SessionMeta } from "../../types";
import { safeWriteAuditLog } from "../../utils/auditLog";
import { shouldEmitWithinWindow } from "../../utils/audit-throttle";
import { AUDIT_THROTTLE_WINDOW_MS } from "../../constants";

/** Upper bound on remembered granted paths per operation. */
export const SCOPED_WRITE_CAP = 200;

/** 235 DR-1-5: bounded retries when the shared meta lock is busy. */
export const SCOPED_WRITE_RECORD_ATTEMPTS = 3;

/** Outcome of one record attempt sequence. */
export type ScopedWriteRecordResult = "recorded" | "dropped";

/**
 * Minimal shared-meta session surface (same shape as `write-scope/denials.ts`).
 * `updateMeta` returning `undefined` means "lock busy, nothing written".
 */
export interface ScopedWriteSession {
  getMeta: () => SessionMeta | undefined;
  updateMeta: (patch: Partial<SessionMeta>) => SessionMeta | undefined;
}

/**
 * (ii-a) snapshot handed to the verifier.
 * `present=false` ⇒ the recorder never ran for this operation (no evidence).
 */
export interface ScopedWritesSnapshot {
  present: boolean;
  paths: string[];
  truncated: boolean;
}

/** True when the stored record belongs to the operation being judged. */
function matchesScope(
  stored: NonNullable<SessionMeta["designReviewScopedWrites"]>,
  operationId: string,
  pipelineId: string | undefined,
): boolean {
  if (stored.operationId !== operationId) return false;
  // A record without a stamp belongs to whichever period wrote it; comparing
  // only when BOTH sides carry an id keeps legacy records usable for the same
  // operation while still invalidating a different pipeline period.
  if (stored.pipelineId !== undefined && pipelineId !== undefined) {
    return stored.pipelineId === pipelineId;
  }
  return true;
}

/**
 * Read the granted-write snapshot for `operationId`.
 * A mismatching (or absent) record is `present: false` — "no evidence", which
 * callers must never treat as "the code directories are clean".
 */
export function readScopedWrites(
  meta: SessionMeta,
  operationId: string,
  pipelineId?: string,
): ScopedWritesSnapshot {
  const stored = meta.designReviewScopedWrites;
  if (!stored || !matchesScope(stored, operationId, pipelineId)) {
    return { present: false, paths: [], truncated: false };
  }
  // `paths: []` is a legal, meaningful value: the recorder ran, zero writes
  // were granted. Never collapse it into "absent".
  return { present: true, paths: [...stored.paths], truncated: stored.truncated === true };
}

/**
 * The dispatch-time RESET patch: an EMPTY ledger stamped with `recordedAt`,
 * so every operation starts from a provable "zero granted writes" baseline
 * instead of inheriting the previous operation's entries. Callers merge this
 * into their existing strict commit — no extra commit point.
 */
export function resetScopedWrites(
  operationId: string,
  pipelineId?: string,
): Partial<SessionMeta> {
  const now = Date.now();
  return {
    designReviewScopedWrites: {
      operationId,
      ...(pipelineId !== undefined ? { pipelineId } : {}),
      paths: [],
      recordedAt: now,
      updatedAt: now,
    },
  };
}

/**
 * Append granted (in-root) paths to the CURRENT operation's ledger.
 *
 * - De-duplicates against the freshly re-read record on every attempt.
 * - Stops appending at `SCOPED_WRITE_CAP` and marks `truncated`; truncation is
 *   audited (throttled per operation) because it silently weakens (ii-a).
 * - Lock-busy (`updateMeta` → `undefined`) retries up to
 *   `SCOPED_WRITE_RECORD_ATTEMPTS` times, re-reading and re-merging each time.
 * - Final failure ⇒ throttled `scoped_write_record_dropped` audit +
 *   `"dropped"`. A dropped record is never reported as `"recorded"`.
 *
 * @returns `"recorded"` when the latest state was persisted, else `"dropped"`.
 */
export async function recordScopedWrites(
  session: ScopedWriteSession,
  operationId: string,
  relPaths: readonly string[],
): Promise<ScopedWriteRecordResult> {
  const fresh = relPaths.filter((p) => typeof p === "string" && p.length > 0);
  if (fresh.length === 0) return "recorded"; // nothing to add, nothing to lose

  let attempts = 0;
  let candidatePaths = [...fresh];
  for (attempts = 1; attempts <= SCOPED_WRITE_RECORD_ATTEMPTS; attempts += 1) {
    // Re-read on EVERY attempt: the merge base must be the authoritative
    // snapshot, never the one this caller read before the lock contention.
    const current = session.getMeta();
    if (!current) return drop(operationId, candidatePaths, attempts);

    const stored = current.designReviewScopedWrites;
    const sameScope = stored !== undefined && stored.operationId === operationId;
    const existing = sameScope ? stored.paths : [];
    // A record from ANOTHER operation is replaced (this operation owns the
    // slot); the reset at dispatch normally did that already.
    const merged = [...existing];
    const seen = new Set(existing);
    const wasTruncated = sameScope && stored.truncated === true;
    let overflowed = false;

    for (const relPath of fresh) {
      if (seen.has(relPath)) continue;
      if (merged.length >= SCOPED_WRITE_CAP) {
        overflowed = true;
        break;
      }
      seen.add(relPath);
      merged.push(relPath);
    }
    const truncated = wasTruncated || overflowed;
    candidatePaths = merged;

    // Nothing new to persist (same operation, all paths already recorded, no
    // new truncation): skip the write so an idempotent re-record never burns
    // a lock attempt. A record from ANOTHER operation is never skipped — this
    // operation claims the slot.
    if (sameScope && !overflowed && merged.length === existing.length) return "recorded";

    if (overflowed && !wasTruncated) {
      // Truncation must not be silent: it weakens the (ii-a) channel.
      if (shouldEmitWithinWindow(`scoped-writes-truncated:${operationId}`, AUDIT_THROTTLE_WINDOW_MS)) {
        await safeWriteAuditLog("scoped_writes_truncated", {
          operationId,
          cap: String(SCOPED_WRITE_CAP),
          recorded: String(merged.length),
        }, "warn");
      }
    }

    const now = Date.now();
    const written = session.updateMeta({
      designReviewScopedWrites: {
        operationId,
        ...(current.pipelineId !== undefined ? { pipelineId: current.pipelineId } : {}),
        paths: merged,
        ...(truncated ? { truncated: true } : {}),
        // Preserve the dispatch-time stamp: `recordedAt` proves WHEN the
        // recorder first ran for this operation.
        recordedAt: sameScope ? stored.recordedAt : now,
        updatedAt: now,
      },
    });
    if (written !== undefined) return "recorded";
    // Lock busy: zero writes happened. Retry with a fresh read.
  }

  return drop(operationId, candidatePaths, SCOPED_WRITE_RECORD_ATTEMPTS);
}

/**
 * Honest failure path: throttled audit + `"dropped"`. Never fabricates a
 * recorded ledger.
 */
async function drop(
  operationId: string,
  attemptedPaths: string[],
  attempts: number,
): Promise<ScopedWriteRecordResult> {
  if (shouldEmitWithinWindow(`scoped-writes-dropped:${operationId}`, AUDIT_THROTTLE_WINDOW_MS)) {
    await safeWriteAuditLog("scoped_write_record_dropped", {
      operationId,
      attemptedPaths: attemptedPaths.slice(0, 20).join(","),
      attempts: String(attempts),
    }, "warn");
  }
  return "dropped";
}