/**
 * 271 Phase 2 (H1): executor-vanish watchdog unit tests.
 *
 * Tiny `spawnWaitTimeoutMs` window with real timers (same shape as the
 * pending-spawn stall watchdog tests): reports a vanished executor exactly
 * once, stays silent when the ledger entry is gone or replaced, reschedules a
 * full window while the executor is still there, and arms nothing without deps.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import {
  armExecutorVanishWatchdog,
  clearExecutorVanishWatchdog,
  setExecutorVanishWatchdogDeps,
  __resetExecutorVanishWatchdog,
  type ExecutorVanishWatchdogDeps,
} from "../../core/executor-vanish-watchdog";
import type { DispatchFact } from "../../core/executor-vanish";
import type { SessionMeta } from "../../types";
import { makeTestConfig, makeTestMeta } from "../helpers";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const WINDOW_MS = 25;

describe("271 Phase 2 (H1): executor-vanish watchdog", () => {
  let meta: SessionMeta;
  let audits: Array<{ event: string; payload: Record<string, unknown> }>;
  let reports: DispatchFact[];
  let probeState: "live" | "settled" | "unknown";
  let configWindowMs: number;
  let deps: ExecutorVanishWatchdogDeps;

  beforeEach(() => {
    __resetExecutorVanishWatchdog();
    meta = makeTestMeta({
      pipelineId: "pipe-271-w",
      currentStage: "clarify",
      activeSpawns: {
        clarify: { agentName: "test-agent", agentId: "agent-w", startedAt: Date.now() },
      },
    });
    audits = [];
    reports = [];
    probeState = "settled";
    configWindowMs = WINDOW_MS;
    deps = {
      getMeta: () => meta,
      getConfig: () => ({ ...makeTestConfig(), spawnWaitTimeoutMs: configWindowMs }),
      audit: (event, payload) => {
        audits.push({ event, payload });
      },
      probe: () => probeState,
      reportVanished: (fact) => {
        reports.push(fact);
      },
    };
    setExecutorVanishWatchdogDeps(deps);
  });

  afterEach(() => {
    __resetExecutorVanishWatchdog();
  });

  const factOf = (startedAt: number = Date.now()): DispatchFact => ({
    stage: "clarify",
    agentName: "test-agent",
    agentId: "agent-w",
    startedAt,
  });

  it("reports once when the persisted entry is intact and the probe is settled", async () => {
    const fact = factOf();
    armExecutorVanishWatchdog("pipe-271-w", fact);

    await sleep(WINDOW_MS + 30);

    expect(reports).toHaveLength(1);
    expect(reports[0]).toEqual(fact);
    const detected = audits.filter((a) => a.event === "executor_vanish_detected");
    expect(detected).toHaveLength(1);
    expect(detected[0]?.payload.agentId).toBe("agent-w");
  });

  it("stays silent when the ledger entry was cleared before the deadline", async () => {
    probeState = "settled";
    armExecutorVanishWatchdog("pipe-271-w", factOf());
    meta.activeSpawns = {};

    await sleep(WINDOW_MS + 30);

    expect(reports).toHaveLength(0);
    expect(audits.some((a) => a.event === "executor_vanish_watchdog_stale")).toBe(true);
  });

  it("stays silent when the entry now belongs to another agentId", async () => {
    probeState = "settled";
    armExecutorVanishWatchdog("pipe-271-w", factOf());
    meta.activeSpawns = {
      clarify: { agentName: "test-agent", agentId: "agent-other", startedAt: Date.now() },
    };

    await sleep(WINDOW_MS + 30);

    expect(reports).toHaveLength(0);
    expect(audits.some((a) => a.event === "executor_vanish_watchdog_stale")).toBe(true);
  });

  it("reschedules a full window while unknown and reports once the executor settles", async () => {
    probeState = "unknown";
    configWindowMs = 5;
    const fact = factOf(Date.now());
    armExecutorVanishWatchdog("pipe-271-w", fact);
    // The wait window widens after arming, so the first deadline lands INSIDE it.
    configWindowMs = 40;

    await sleep(20);
    const reschedules = audits.filter((a) => a.event === "executor_vanish_watchdog_rescheduled");
    expect(reschedules).toHaveLength(1);
    expect(reports).toHaveLength(0);

    probeState = "settled";
    await sleep(40 + 25);

    expect(reports).toHaveLength(1);
    expect(reports[0]?.agentId).toBe("agent-w");
  });

  it("keeps one timer per identity and never re-reports an already reported entry", async () => {
    probeState = "settled";
    const fact = factOf();
    armExecutorVanishWatchdog("pipe-271-w", fact);
    armExecutorVanishWatchdog("pipe-271-w", fact);

    await sleep(WINDOW_MS + 30);
    expect(reports).toHaveLength(1);

    armExecutorVanishWatchdog("pipe-271-w", fact);
    await sleep(WINDOW_MS + 30);
    expect(reports).toHaveLength(1);
  });

  it("clears one pipeline's timer and record, leaving other pipelines armed", async () => {
    probeState = "settled";
    const fact = factOf();
    armExecutorVanishWatchdog("pipe-a", fact);
    armExecutorVanishWatchdog("pipe-b", fact);

    clearExecutorVanishWatchdog("pipe-a");
    await sleep(WINDOW_MS + 30);
    expect(reports).toHaveLength(1); // only pipe-b's deadline fired

    // The cleared pipeline's record is gone, so it can be armed again.
    armExecutorVanishWatchdog("pipe-a", fact);
    await sleep(WINDOW_MS + 30);
    expect(reports).toHaveLength(2);
  });

  it("arms no timer at all when deps are not installed (cold start)", async () => {
    probeState = "settled";
    setExecutorVanishWatchdogDeps(null);
    armExecutorVanishWatchdog("pipe-271-w", factOf());

    // Control: install deps afterwards and let time pass — nothing may fire.
    setExecutorVanishWatchdogDeps(deps);
    await sleep(WINDOW_MS + 30);

    expect(reports).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });
});
