/**
 * 235 Phase 4 (D1) — `resolveOperationLiveness` / `designReviewOperationIsLive`
 * truth table.
 *
 * This file pins the ORDER that DR-2-2 makes non-optional: the basis is
 * resolved FIRST, then ONE bound is applied to EVERY basis. A basis that were
 * returned "live" before its bound is checked would make every later bounded
 * branch unreachable — the exact round-2 review defect.
 *
 * Pure: `now`, `timeoutMs` and `probe` are injected, no timers, no I/O.
 */

import { describe, it, expect } from "bun:test";
import type { DesignReviewOperation, SessionMeta } from "../../types";
import {
  designReviewOperationIsLive,
  resolveOperationLiveness,
  type OperationLivenessBasis,
} from "../../core/design-review/operation-liveness";
import { makeTestMeta } from "../helpers";
import type { StageExecutorRun } from "../../core/stage-executor/contracts";

const TIMEOUT = 120_000; // DEFAULT_SPAWN_WAIT_TIMEOUT_MS
const NOW = 1_000_000_000;

function operation(overrides?: Partial<DesignReviewOperation>): DesignReviewOperation {
  return {
    operationId: "op-1",
    kind: "update",
    stageVisitId: 1,
    attempt: 1,
    dispatchState: "dispatched",
    agentId: "agent-1",
    inputHash: "hash-1",
    round: 1,
    createdAt: NOW - 1_000,
    updatedAt: NOW - 1_000,
    ...overrides,
  };
}

function run(overrides?: { operationId?: string; status?: StageExecutorRun["status"] }): StageExecutorRun {
  return {
    binding: {
      runId: "run-1",
      pipelineId: "pipe-1",
      ownerSessionFile: "owner.jsonl",
      stage: "plan",
      stageVisitId: 1,
      operationId: overrides?.operationId ?? "op-1",
      agentId: "agent-1",
    },
    status: overrides?.status ?? "running",
    recovery: "none",
    consecutiveFailures: 0,
    terminalConsumed: false,
  };
}

describe("235 Phase 4: resolveOperationLiveness — basis resolution and bounded escape", () => {
  it("a running bound run defers", () => {
    const verdict = resolveOperationLiveness({
      operation: operation({ updatedAt: NOW - 1_000 }),
      run: run(),
      now: NOW,
      timeoutMs: TIMEOUT,
      probe: () => "settled",
    });
    expect(verdict.live).toBe(true);
    expect(verdict.basis).toBe("executor_run");
    expect(verdict.runId).toBe("run-1");
    expect(verdict.agentId).toBe("agent-1");
    expect(verdict.escapedByTimeout).toBeUndefined();
  });

  it("a dispatched operation without a run defers", () => {
    const verdict = resolveOperationLiveness({
      operation: operation({ updatedAt: NOW - 1_000 }),
      now: NOW,
      timeoutMs: TIMEOUT,
    });
    expect(verdict.live).toBe(true);
    expect(verdict.basis).toBe("dispatch_state");
  });

  it("a dispatched operation past the timeout escapes instead of deferring", () => {
    const verdict = resolveOperationLiveness({
      operation: operation({ updatedAt: NOW - TIMEOUT - 1 }),
      now: NOW,
      timeoutMs: TIMEOUT,
    });
    expect(verdict.live).toBe(false);
    expect(verdict.escapedByTimeout).toBe(true);
    expect(verdict.basis).toBe("dispatch_state");
    expect(verdict.elapsedMs).toBe(TIMEOUT + 1);
    expect(verdict.timeoutMs).toBe(TIMEOUT);
  });

  it("a running bound run past the timeout escapes instead of deferring", () => {
    // DR-2-2: this branch used to be UNREACHABLE because the executor_run
    // basis returned `live` before any bound was checked.
    const verdict = resolveOperationLiveness({
      operation: operation({ updatedAt: NOW - TIMEOUT - 1 }),
      run: run(),
      now: NOW,
      timeoutMs: TIMEOUT,
      probe: () => "live",
    });
    expect(verdict.live).toBe(false);
    expect(verdict.basis).toBe("executor_run");
    expect(verdict.escapedByTimeout).toBe(true);
    expect(verdict.elapsedMs).toBe(TIMEOUT + 1);
    expect(verdict.timeoutMs).toBe(TIMEOUT);
  });

  it("the run basis is never unbounded even when dispatchState is stale too", () => {
    // BOTH persisted facts are stale and a probe would say live: the resolved
    // basis must still be `executor_run` (step A) and it must still escape
    // (step B) — no "return live early" short-circuit anywhere.
    const verdict = resolveOperationLiveness({
      operation: operation({ dispatchState: "dispatched", updatedAt: NOW - TIMEOUT - 5 }),
      run: run(),
      now: NOW,
      timeoutMs: TIMEOUT,
      probe: () => "live",
    });
    expect(verdict.basis).toBe("executor_run");
    expect(verdict.live).toBe(false);
    expect(verdict.escapedByTimeout).toBe(true);
  });

  it("a completed operation does not defer", () => {
    const verdict = resolveOperationLiveness({
      operation: operation({ dispatchState: "completed", settledAt: NOW - 10 }),
      run: run({ status: "completed" }),
      now: NOW,
      timeoutMs: TIMEOUT,
    });
    expect(verdict.live).toBe(false);
    expect(verdict.basis).toBe("none");
    expect(verdict.escapedByTimeout).toBeUndefined();
  });

  it("probe unknown keeps deferring until the bounded timeout", () => {
    const before = resolveOperationLiveness({
      operation: operation({ dispatchState: "pending", updatedAt: NOW - TIMEOUT + 1 }),
      now: NOW,
      timeoutMs: TIMEOUT,
      probe: () => "unknown",
    });
    expect(before.live).toBe(true);
    expect(before.basis).toBe("probe_unknown");

    const after = resolveOperationLiveness({
      operation: operation({ dispatchState: "pending", updatedAt: NOW - TIMEOUT }),
      now: NOW,
      timeoutMs: TIMEOUT,
      probe: () => "unknown",
    });
    expect(after.live).toBe(false);
    expect(after.basis).toBe("probe_unknown");
    expect(after.escapedByTimeout).toBe(true);
    expect(after.timeoutMs).toBe(TIMEOUT);
    expect(after.elapsedMs).toBe(TIMEOUT);
  });

  it("probe settled releases the deferral", () => {
    const verdict = resolveOperationLiveness({
      operation: operation({ dispatchState: "pending", updatedAt: NOW - 1_000 }),
      now: NOW,
      timeoutMs: TIMEOUT,
      probe: () => "settled",
    });
    expect(verdict.live).toBe(false);
    expect(verdict.basis).toBe("none");
    expect(verdict.escapedByTimeout).toBeUndefined();
    expect(verdict.agentId).toBe("agent-1");
  });

  it("probe live is trusted at the ordinary bound", () => {
    const verdict = resolveOperationLiveness({
      operation: operation({ dispatchState: "pending", updatedAt: NOW - (TIMEOUT - 1) }),
      now: NOW,
      timeoutMs: TIMEOUT,
      probe: () => "live",
    });
    expect(verdict.live).toBe(true);
    expect(verdict.basis).toBe("probe_live");
    expect(verdict.agentId).toBe("agent-1");
    // The probe channel runs on its own (wider) bound, not the shared one.
    expect(verdict.timeoutMs).toBeUndefined();
  });

  it("probe live escapes at twice the bound", () => {
    // DR-3-6: `probeAgentState` has no TTL, so a stale registry record must
    // NOT become a permanent defer reason. The probe earns a wider bound than
    // the persisted facts (it is FRESH evidence), but it is still bounded.
    const inside = resolveOperationLiveness({
      operation: operation({ dispatchState: "pending", updatedAt: NOW - (2 * TIMEOUT - 1) }),
      now: NOW,
      timeoutMs: TIMEOUT,
      probe: () => "live",
    });
    expect(inside.live).toBe(true);
    expect(inside.basis).toBe("probe_live");

    const atBound = resolveOperationLiveness({
      operation: operation({ dispatchState: "pending", updatedAt: NOW - 2 * TIMEOUT }),
      now: NOW,
      timeoutMs: TIMEOUT,
      probe: () => "live",
    });
    expect(atBound.live).toBe(false);
    expect(atBound.basis).toBe("probe_live");
    expect(atBound.escapedByTimeout).toBe(true);
    expect(atBound.elapsedMs).toBe(2 * TIMEOUT);
    // The recorded bound must be the bound that was APPLIED (2×), otherwise
    // the escape audit misleads the operator.
    expect(atBound.timeoutMs).toBe(2 * TIMEOUT);
  });

  it("an unrelated run (different operationId) never defers", () => {
    const verdict = resolveOperationLiveness({
      operation: operation({ dispatchState: "completed" }),
      run: run({ operationId: "op-other" }),
      now: NOW,
      timeoutMs: TIMEOUT,
    });
    expect(verdict.live).toBe(false);
    expect(verdict.basis).toBe("none");
  });

  it("no operation at all makes no liveness claim", () => {
    const verdict = resolveOperationLiveness({
      operation: undefined,
      run: run(),
      now: NOW,
      timeoutMs: TIMEOUT,
    });
    expect(verdict).toEqual({ live: false, basis: "none" });
  });

  it("the public basis enum covers every basis the resolver can produce", () => {
    // DR-3-5: `probe_unknown` must be expressible in the PUBLIC type — an
    // internal-only variable would make "basis is recorded faithfully"
    // unprovable in the type system.
    const produced: OperationLivenessBasis[] = [
      resolveOperationLiveness({ operation: operation({ updatedAt: NOW }), run: run(), now: NOW, timeoutMs: TIMEOUT }).basis,
      resolveOperationLiveness({ operation: operation({ updatedAt: NOW }), now: NOW, timeoutMs: TIMEOUT }).basis,
      resolveOperationLiveness({ operation: operation({ dispatchState: "pending", updatedAt: NOW }), now: NOW, timeoutMs: TIMEOUT, probe: () => "live" }).basis,
      resolveOperationLiveness({ operation: operation({ dispatchState: "pending", updatedAt: NOW }), now: NOW, timeoutMs: TIMEOUT, probe: () => "unknown" }).basis,
      resolveOperationLiveness({ operation: undefined, now: NOW, timeoutMs: TIMEOUT }).basis,
    ];
    const all: OperationLivenessBasis[] = ["executor_run", "dispatch_state", "probe_live", "probe_unknown", "none"];
    for (const basis of all) expect(produced).toContain(basis);
  });
});

describe("235 Phase 4: designReviewOperationIsLive — meta wrapper", () => {
  function metaWith(dr: Partial<SessionMeta>, runRecord?: StageExecutorRun): SessionMeta {
    return makeTestMeta({
      currentStage: "plan",
      designReview: {
        phase: "update_running",
        round: 1,
        operation: operation({ updatedAt: Date.now() - 1_000 }),
        ...dr,
      } as SessionMeta["designReview"],
      ...(runRecord !== undefined ? { stageExecutorRun: runRecord } : {}),
    });
  }

  it("reads the operation and the run off meta without writing anything", () => {
    const meta = metaWith({}, run());
    const before = JSON.stringify(meta);
    const verdict = designReviewOperationIsLive(meta);
    expect(verdict.live).toBe(true);
    expect(verdict.basis).toBe("executor_run");
    expect(JSON.stringify(meta)).toBe(before);
  });

  it("honours the configured timeout", () => {
    const meta = makeTestMeta({
      designReview: {
        phase: "update_running",
        round: 1,
        operation: operation({ updatedAt: Date.now() - 5_000 }),
      } as SessionMeta["designReview"],
    });
    expect(designReviewOperationIsLive(meta, { spawnWaitTimeoutMs: 10_000 }).live).toBe(true);
    const escaped = designReviewOperationIsLive(meta, { spawnWaitTimeoutMs: 4_000 });
    expect(escaped.live).toBe(false);
    expect(escaped.escapedByTimeout).toBe(true);
    expect(escaped.timeoutMs).toBe(4_000);
  });

  it("reports no liveness when the session has no design-review state", () => {
    const meta = makeTestMeta();
    const verdict = designReviewOperationIsLive(meta);
    expect(verdict).toEqual({ live: false, basis: "none" });
  });
});