/**
 * 240 Phase 0 (Goal 1/2): `hasQueuedExecutor` — the queue-based defer evidence.
 *
 * Three states:
 * 1. no queue entry ⇒ false (nothing owed);
 * 2. entry present, `dispatchConsumedAt` absent ⇒ true (queued, in flight);
 * 3. entry present with `dispatchConsumedAt` ⇒ false (a manual dispatch already
 *    consumed the authorization — 218 Q23-A).
 */

import { describe, it, expect } from "bun:test";
import { hasQueuedExecutor } from "../../utils/spawn-evidence";
import { makeTestMeta } from "../helpers";
import type { PendingSpawnEntry, SessionMeta } from "../../types";

function queueEntry(overrides?: Partial<PendingSpawnEntry>): PendingSpawnEntry {
  return {
    agentName: "develop-agent",
    requestedAt: 1760000000000,
    attempts: 0,
    ...overrides,
  };
}

function meta(overrides?: Partial<SessionMeta>): SessionMeta {
  return makeTestMeta({ currentStage: "develop", pipelineId: "pipe-queued", ...overrides });
}

describe("hasQueuedExecutor", () => {
  it("no pendingSpawns at all ⇒ false", () => {
    expect(hasQueuedExecutor(meta(), "develop")).toBe(false);
  });

  it("an entry for ANOTHER stage ⇒ false (the check is stage-scoped)", () => {
    const m = meta({ pendingSpawns: { review: queueEntry({ agentName: "review-agent" }) } });
    expect(hasQueuedExecutor(m, "develop")).toBe(false);
    expect(hasQueuedExecutor(m, "review")).toBe(true);
  });

  it("entry WITHOUT dispatchConsumedAt ⇒ true (queued, not yet dispatched)", () => {
    const m = meta({ pendingSpawns: { develop: queueEntry() } });
    expect(hasQueuedExecutor(m, "develop")).toBe(true);
  });

  it("entry WITH dispatchConsumedAt ⇒ false (manual dispatch consumed it)", () => {
    const m = meta({
      pendingSpawns: { develop: queueEntry({ dispatchConsumedAt: 1760000001000 }) },
    });
    expect(hasQueuedExecutor(m, "develop")).toBe(false);
  });

  it("a stalled+authorized entry stays queued evidence until it is consumed", () => {
    const m = meta({
      pendingSpawns: {
        develop: queueEntry({ stalledAt: 1760000002000, dispatchAuthorizedAt: 1760000002000 }),
      },
    });
    expect(hasQueuedExecutor(m, "develop")).toBe(true);
  });
});
