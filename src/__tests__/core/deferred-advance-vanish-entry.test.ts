/**
 * 271 Phase 1 (H1 consumer + H2 seam side): `reportExecutorVanished` replays
 * the existing guard chain from a persisted dispatch fact, and an orphan
 * terminal entry is attributed only from a persisted fact.
 */
import { describe, it, expect, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { PipelineConfig, SessionMeta } from "../../types";
import {
  makeTestConfig,
  makeTestMeta,
  deployDispatchAssets,
  makeRealisticManagerRegistry,
} from "../helpers";
import {
  createDeferredAdvanceTerminalObserver,
  setDeferredAdvanceDeps,
  reportExecutorVanished,
} from "../../core/deferred-advance";
import type { DispatchFact } from "../../core/executor-vanish";
import { __resetDispatchFactCapture } from "../../core/dispatch-fact-capture";
import type { SubagentLifecycleEntry } from "../../utils/subagent-lifecycle-registry";

const MANAGER_KEY = Symbol.for("pi-subagents:manager");
const roots: string[] = [];

afterEach(() => {
  setDeferredAdvanceDeps(null);
  __resetDispatchFactCapture();
  delete (globalThis as Record<symbol, unknown>)[MANAGER_KEY];
  while (roots.length > 0) {
    const root = roots.pop()!;
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
});

interface Harness {
  config: PipelineConfig;
  meta: () => SessionMeta;
  retries: Array<NonNullable<SessionMeta["deferredAdvance"]>>;
  audits: Array<{ event: string; payload: Record<string, unknown> }>;
  updateMetaCalls: () => number;
}

function setupHarness(opts?: { meta?: Partial<SessionMeta> }): Harness {
  const root = mkdtempSync(join(tmpdir(), "pi-271-vanish-"));
  roots.push(root);
  const config = makeTestConfig({ projectRoot: root });
  deployDispatchAssets(config);

  let meta: SessionMeta = makeTestMeta({
    pipelineId: "pipe-271-vanish",
    currentStage: "clarify",
    ...opts?.meta,
  });
  const retries: Harness["retries"] = [];
  const audits: Harness["audits"] = [];
  let updates = 0;

  setDeferredAdvanceDeps({
    getMeta: () => meta,
    updateMeta: (patch) => {
      updates += 1;
      meta = { ...meta, ...patch };
    },
    getConfig: () => config,
    retryAdvance: (record) => {
      retries.push(record);
      return true;
    },
    routeReviewFail: () => {},
    notify: () => {},
    audit: (event, payload) => {
      audits.push({ event, payload });
    },
  });

  return {
    config,
    meta: () => meta,
    retries,
    audits,
    updateMetaCalls: () => updates,
  };
}

/** A meta whose persisted ledger holds the fact AND a visit-matching debt. */
function seededMeta(
  fact: DispatchFact,
  overrides?: Partial<SessionMeta>,
): Partial<SessionMeta> {
  const stageStartTime = 1_700_000_000_000;
  return {
    currentStage: fact.stage,
    stageStartTime,
    deferredAdvance: {
      fromStage: fact.stage,
      stageStartTime,
      entry: "apply_verify_pass",
      basis: "probe_live",
      at: Date.now(),
    },
    activeSpawns: {
      [fact.stage]: {
        agentName: fact.agentName,
        agentId: fact.agentId,
        startedAt: fact.startedAt,
      },
    },
    ...overrides,
  };
}

function factOf(overrides: Partial<DispatchFact> = {}): DispatchFact {
  return {
    stage: "clarify",
    agentName: "test-agent",
    agentId: "agent-vanish",
    startedAt: Date.now() - 1_000,
    ...overrides,
  };
}

describe("271 Phase 1 (H1): reportExecutorVanished", () => {
  it("repays the matching debt exactly once and consumes the record", async () => {
    const fact = factOf();
    const h = setupHarness({ meta: seededMeta(fact) });

    await reportExecutorVanished(fact);

    expect(h.retries).toHaveLength(1);
    expect(h.retries[0]?.fromStage).toBe("clarify");
    expect(h.meta().deferredAdvance).toBeUndefined();
    expect(h.audits.some((a) => a.event === "deferred_advance_retried")).toBe(true);
  });

  it("does not repay while the pipeline is frozen", async () => {
    const fact = factOf();
    const h = setupHarness({ meta: seededMeta(fact, { flowState: "blocked" }) });

    await reportExecutorVanished(fact);

    expect(h.retries).toHaveLength(0);
    expect(h.meta().deferredAdvance).toBeDefined();
  });

  it("does not repay while the pipeline is dormant (aborted)", async () => {
    const fact = factOf();
    const h = setupHarness({ meta: seededMeta(fact, { flowState: "aborted" }) });

    await reportExecutorVanished(fact);

    expect(h.retries).toHaveLength(0);
    expect(h.meta().deferredAdvance).toBeDefined();
  });

  it("does not repay while the executor still probes live", async () => {
    const fact = factOf();
    const h = setupHarness({ meta: seededMeta(fact) });
    (globalThis as Record<symbol, unknown>)[MANAGER_KEY] = makeRealisticManagerRegistry({
      [fact.agentId]: "running",
    });

    await reportExecutorVanished(fact);

    expect(h.retries).toHaveLength(0);
    expect(h.meta().deferredAdvance).toBeDefined();
  });

  it("ignores a report whose fact is missing from the ledger", async () => {
    const fact = factOf();
    const seeded = seededMeta(fact);
    const h = setupHarness({
      meta: { ...seeded, activeSpawns: undefined },
    });

    await reportExecutorVanished(fact);

    expect(h.retries).toHaveLength(0);
    expect(h.updateMetaCalls()).toBe(0);
    const audit = h.audits.find((a) => a.event === "executor_vanish_ignored_no_fact");
    expect(audit).toBeDefined();
    expect(audit?.payload.stage).toBe("clarify");
    expect(audit?.payload.agentId).toBe("agent-vanish");
  });

  it("ignores a report whose ledger fact belongs to another stage", async () => {
    const fact = factOf({ stage: "clarify" });
    const seeded = seededMeta(fact);
    const h = setupHarness({
      meta: {
        ...seeded,
        // Same agentId, but the ledger now owns it under a different stage.
        activeSpawns: {
          develop: {
            agentName: "test-agent",
            agentId: fact.agentId,
            startedAt: fact.startedAt,
          },
        },
      },
    });

    await reportExecutorVanished(fact);

    expect(h.retries).toHaveLength(0);
    expect(h.updateMetaCalls()).toBe(0);
    expect(h.audits.some((a) => a.event === "executor_vanish_ignored_no_fact")).toBe(true);
  });

  it("keeps abandoning an orphan terminal entry that has no persisted fact", async () => {
    const h = setupHarness({ meta: { currentStage: "clarify" } });
    const meta = h.meta();
    meta.deferredAdvance = {
      fromStage: "clarify",
      stageStartTime: meta.stageStartTime,
      entry: "apply_verify_pass",
      basis: "probe_live",
      at: Date.now(),
    };
    const entry: SubagentLifecycleEntry = {
      agentType: "test-agent",
      agentId: "agent-orphan",
      stage: "clarify",
      stageAt: "terminal",
      status: "terminal",
      startedAt: new Date().toISOString(),
    };

    await createDeferredAdvanceTerminalObserver()(entry);

    expect(h.retries).toHaveLength(0);
    expect(h.meta().deferredAdvance).toBeDefined();
  });
});
