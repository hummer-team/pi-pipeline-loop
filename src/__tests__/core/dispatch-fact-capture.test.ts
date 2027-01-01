/**
 * 271 Phase 1 (H2): the pre-clear dispatch-fact capture channel.
 *
 * Covers the channel itself (one-shot consumption, fail-safe, per-pipeline
 * clear, reset) and the REAL observer chain (capture → ledger → seam): the
 * ledger clears `activeSpawns` before the seam judges, so an orphan terminal
 * entry can only be attributed when the capture observer ran first.
 */
import { describe, it, expect, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { PipelineConfig, SessionMeta } from "../../types";
import { makeTestConfig, makeTestMeta, deployDispatchAssets } from "../helpers";
import {
  createDispatchFactCaptureObserver,
  setDispatchFactCaptureMetaReader,
  takeCapturedDispatchFact,
  clearDispatchFactCapture,
  __resetDispatchFactCapture,
} from "../../core/dispatch-fact-capture";
import { createDeferredAdvanceTerminalObserver, setDeferredAdvanceDeps } from "../../core/deferred-advance";
import {
  setSpawnLedgerConfig,
  setSpawnLedgerSession,
  createSpawnLedgerTerminalObserver,
  __resetSpawnLedger,
} from "../../utils/spawn-ledger";
import {
  registerTerminal,
  registerTerminalObserver,
  __resetLifecycleRegistry,
} from "../../utils/subagent-lifecycle-registry";

const roots: string[] = [];
const STARTED_AT = 1_700_000_000_000;

afterEach(() => {
  __resetDispatchFactCapture();
  __resetSpawnLedger();
  __resetLifecycleRegistry();
  setDeferredAdvanceDeps(null);
  while (roots.length > 0) {
    const root = roots.pop()!;
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
});

function metaWithFact(pipelineId: string, agentId = "agent-cap", startedAt = STARTED_AT): SessionMeta {
  return makeTestMeta({
    pipelineId,
    currentStage: "clarify",
    activeSpawns: {
      clarify: { agentName: "test-agent", agentId, startedAt },
    },
  });
}

describe("271 Phase 1 (H2): dispatch-fact capture channel", () => {
  it("captures the persisted fact for the terminal agentId and consumes it once", () => {
    const meta = metaWithFact("pipe-cap");
    setDispatchFactCaptureMetaReader(() => meta);

    createDispatchFactCaptureObserver()({ agentId: "agent-cap" });

    expect(takeCapturedDispatchFact("agent-cap")).toEqual({
      stage: "clarify",
      agentName: "test-agent",
      agentId: "agent-cap",
      startedAt: STARTED_AT,
    });
    expect(takeCapturedDispatchFact("agent-cap")).toBeNull();
  });

  it("stays a silent no-op without a reader or without a matching fact", () => {
    const observer = createDispatchFactCaptureObserver();

    expect(() => observer({ agentId: "agent-cap" })).not.toThrow();
    expect(takeCapturedDispatchFact("agent-cap")).toBeNull();

    setDispatchFactCaptureMetaReader(() => metaWithFact("pipe-cap"));
    expect(() => observer({ agentId: "agent-unknown" })).not.toThrow();
    expect(takeCapturedDispatchFact("agent-unknown")).toBeNull();
    expect(() => observer({})).not.toThrow();
  });

  it("clears only the snapshots of the named pipeline", () => {
    let meta = metaWithFact("pipe-a", "agent-a");
    setDispatchFactCaptureMetaReader(() => meta);
    createDispatchFactCaptureObserver()({ agentId: "agent-a" });

    meta = metaWithFact("pipe-b", "agent-b", STARTED_AT + 1);
    createDispatchFactCaptureObserver()({ agentId: "agent-b" });

    clearDispatchFactCapture("pipe-a");

    expect(takeCapturedDispatchFact("agent-a")).toBeNull();
    expect(takeCapturedDispatchFact("agent-b")?.agentId).toBe("agent-b");
  });

  it("__resetDispatchFactCapture drops every snapshot and the reader", () => {
    setDispatchFactCaptureMetaReader(() => metaWithFact("pipe-cap"));
    createDispatchFactCaptureObserver()({ agentId: "agent-cap" });

    __resetDispatchFactCapture();

    expect(takeCapturedDispatchFact("agent-cap")).toBeNull();
    createDispatchFactCaptureObserver()({ agentId: "agent-cap" });
    expect(takeCapturedDispatchFact("agent-cap")).toBeNull();
  });
});

describe("271 Phase 1 (H2): capture → ledger → seam observer chain", () => {
  function driveChain(withCaptureObserver: boolean): {
    retriedRecords: Array<NonNullable<SessionMeta["deferredAdvance"]>>;
    meta: () => SessionMeta;
    audits: Array<{ event: string; payload: Record<string, unknown> }>;
  } {
    const root = mkdtempSync(join(tmpdir(), "pi-271-capture-"));
    roots.push(root);
    const config: PipelineConfig = makeTestConfig({ projectRoot: root });
    deployDispatchAssets(config);

    let meta: SessionMeta = makeTestMeta({
      pipelineId: "pipe-271-chain",
      currentStage: "clarify",
      activeSpawns: {
        clarify: { agentName: "test-agent", agentId: "agent-orphan", startedAt: STARTED_AT },
      },
    });
    meta.deferredAdvance = {
      fromStage: "clarify",
      stageStartTime: meta.stageStartTime,
      entry: "apply_verify_pass",
      basis: "probe_live",
      at: Date.now(),
    };

    const retriedRecords: Array<NonNullable<SessionMeta["deferredAdvance"]>> = [];
    const audits: Array<{ event: string; payload: Record<string, unknown> }> = [];

    setSpawnLedgerConfig(config);
    setSpawnLedgerSession({
      getMeta: () => meta,
      updateMeta: (patch) => {
        meta = { ...meta, ...patch };
        return meta;
      },
    });
    setDispatchFactCaptureMetaReader(() => meta);
    setDeferredAdvanceDeps({
      getMeta: () => meta,
      updateMeta: (patch) => {
        meta = { ...meta, ...patch };
      },
      getConfig: () => config,
      retryAdvance: (record) => {
        retriedRecords.push(record);
        return true;
      },
      routeReviewFail: () => {},
      notify: () => {},
      audit: (event, payload) => {
        audits.push({ event, payload });
      },
    });

    // Registration order IS the contract: capture (pre-clear) → ledger (clear) → seam.
    if (withCaptureObserver) registerTerminalObserver(createDispatchFactCaptureObserver());
    registerTerminalObserver(createSpawnLedgerTerminalObserver());
    registerTerminalObserver(createDeferredAdvanceTerminalObserver());

    // An orphan terminal event: the agentId has no dispatch-time registry entry.
    registerTerminal(
      "test-agent",
      "agent-orphan",
      "terminal",
      "completed",
      "clarify",
      "pipe-271-chain",
    );

    return { retriedRecords, meta: () => meta, audits };
  }

  it("repays the debt once from the captured fact and still clears the ledger first", async () => {
    const chain = driveChain(true);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(chain.retriedRecords).toHaveLength(1);
    expect(chain.retriedRecords[0]?.fromStage).toBe("clarify");
    // The ledger observer still cleared its evidence (existing contract kept).
    expect(chain.meta().activeSpawns).toEqual({});
    expect(chain.audits.some((a) => a.event === "deferred_advance_retried")).toBe(true);
  });

  it("does not repay without the capture observer (H2 depends on the channel)", async () => {
    const chain = driveChain(false);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(chain.retriedRecords).toHaveLength(0);
    expect(chain.meta().activeSpawns).toEqual({});
  });
});
