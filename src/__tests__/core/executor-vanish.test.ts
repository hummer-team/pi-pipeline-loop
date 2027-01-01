/**
 * 271 Phase 0: pure predicate tests for the persisted dispatch-fact resolver
 * and the three-state vanish judgement.
 */
import { describe, it, expect } from "bun:test";
import {
  resolveDispatchFact,
  classifyExecutorVanish,
  executorVanishWindowMs,
  type DispatchFact,
} from "../../core/executor-vanish";
import { DEFAULT_SPAWN_WAIT_TIMEOUT_MS } from "../../constants";
import { makeTestMeta } from "../helpers";

const STARTED_AT = 1_000_000;

function factOf(overrides: Partial<DispatchFact> = {}): DispatchFact {
  return {
    stage: "develop",
    agentName: "develop-agent",
    agentId: "agent-1",
    startedAt: STARTED_AT,
    ...overrides,
  };
}

describe("271 Phase 0: resolveDispatchFact", () => {
  it("returns the persisted fact when the ledger holds the agentId", () => {
    const meta = makeTestMeta({
      activeSpawns: {
        develop: { agentName: "develop-agent", agentId: "agent-1", startedAt: STARTED_AT },
      },
    });

    expect(resolveDispatchFact(meta, "agent-1")).toEqual({
      stage: "develop",
      agentName: "develop-agent",
      agentId: "agent-1",
      startedAt: STARTED_AT,
    });
  });

  it("returns null when the agentId is absent from the ledger", () => {
    const meta = makeTestMeta({
      activeSpawns: {
        develop: { agentName: "develop-agent", agentId: "agent-1", startedAt: STARTED_AT },
      },
    });

    expect(resolveDispatchFact(meta, "agent-other")).toBeNull();
  });

  it("returns null when meta or the ledger map is missing", () => {
    expect(resolveDispatchFact(undefined, "agent-1")).toBeNull();
    expect(resolveDispatchFact(makeTestMeta(), "agent-1")).toBeNull();
  });

  it("returns null for an empty agentId", () => {
    const meta = makeTestMeta({
      activeSpawns: {
        develop: { agentName: "develop-agent", agentId: "agent-1", startedAt: STARTED_AT },
      },
    });

    expect(resolveDispatchFact(meta, "")).toBeNull();
  });

  it("returns only the matching stage when two stages carry entries", () => {
    const meta = makeTestMeta({
      activeSpawns: {
        clarify: { agentName: "clarify-agent", agentId: "agent-c", startedAt: STARTED_AT },
        develop: { agentName: "develop-agent", agentId: "agent-d", startedAt: STARTED_AT + 5 },
      },
    });

    expect(resolveDispatchFact(meta, "agent-d")).toEqual({
      stage: "develop",
      agentName: "develop-agent",
      agentId: "agent-d",
      startedAt: STARTED_AT + 5,
    });
    expect(resolveDispatchFact(meta, "agent-c")?.stage).toBe("clarify");
  });

  it("never matches an id-less reserved placeholder", () => {
    const meta = makeTestMeta({
      activeSpawns: {
        develop: { agentName: "develop-agent", reserved: true, startedAt: STARTED_AT },
      },
    });

    expect(resolveDispatchFact(meta, "agent-1")).toBeNull();
    expect(resolveDispatchFact(meta, "")).toBeNull();
  });
});

describe("271 Phase 0: classifyExecutorVanish", () => {
  it("keeps a probed live executor live regardless of the window", () => {
    const fact = factOf();

    expect(
      classifyExecutorVanish({ fact, probe: "live", now: STARTED_AT + 1, windowMs: 100 }),
    ).toBe("live");
    expect(
      classifyExecutorVanish({ fact, probe: "live", now: STARTED_AT + 10_000, windowMs: 100 }),
    ).toBe("live");
  });

  it("treats a settled executor as vanished even inside the window", () => {
    const fact = factOf();

    expect(
      classifyExecutorVanish({ fact, probe: "settled", now: STARTED_AT + 1, windowMs: 100 }),
    ).toBe("vanished");
  });

  it("keeps an unknown executor live while the window has not elapsed", () => {
    const fact = factOf();

    expect(
      classifyExecutorVanish({ fact, probe: "unknown", now: STARTED_AT + 99, windowMs: 100 }),
    ).toBe("live");
  });

  it("treats an unknown executor as vanished once the window elapsed (boundary inclusive)", () => {
    const fact = factOf();

    expect(
      classifyExecutorVanish({ fact, probe: "unknown", now: STARTED_AT + 100, windowMs: 100 }),
    ).toBe("vanished");
  });
});

describe("271 Phase 0: executorVanishWindowMs", () => {
  it("falls back to the shared default when config is absent or silent", () => {
    expect(executorVanishWindowMs(undefined)).toBe(DEFAULT_SPAWN_WAIT_TIMEOUT_MS);
    expect(executorVanishWindowMs({})).toBe(DEFAULT_SPAWN_WAIT_TIMEOUT_MS);
  });

  it("prefers an explicit configured window", () => {
    expect(executorVanishWindowMs({ spawnWaitTimeoutMs: 5000 })).toBe(5000);
  });
});
