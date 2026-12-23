/**
 * 260 Phase 2 (S1 + S5b): the deferred-advance terminal seam.
 *
 * Covers: record matching/consumption, visit staleness, liveness/frozen/dormant
 * guards, single-flight, one-shot failure semantics, trigger-source identity
 * guards (DR-2-1: executor identity + shared clarify/plan agent + fail-closed),
 * manual/smart confirm boundaries, and reviewPendingFail repayment.
 */
import { describe, it, expect, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { PipelineConfig, PipelineStage, SessionMeta } from "../../types";
import {
  makeTestConfig,
  makeTestMeta,
  makeStageConfig,
  createMockCtx,
  deployDispatchAssets,
  STAGE_LIST,
  auditLogFileFor,
  reviewReportContent,
  makeRealisticManagerRegistry,
  makeStrictSession,
} from "../helpers";
import {
  createDeferredAdvanceTerminalObserver,
  setDeferredAdvanceDeps,
  retryDeferredAdvance,
} from "../../core/deferred-advance";
import { createPipelineUI } from "../../core/pipeline-ui";
import { initAuditLog } from "../../utils/auditLog";
import type { SubagentLifecycleEntry } from "../../utils/subagent-lifecycle-registry";
import {
  registerStarted,
  registerTerminal,
  registerTerminalObserver,
  __resetLifecycleRegistry,
} from "../../utils/subagent-lifecycle-registry";
import {
  setSpawnLedgerConfig,
  setSpawnLedgerSession,
  createSpawnLedgerTerminalObserver,
  __resetSpawnLedger,
} from "../../utils/spawn-ledger";
import { applyVerifyPass } from "../../core/verify-advance";
import {
  createInitialState,
  computeHash,
  deriveReportPath,
} from "../../core/design-review/state";
import { coordinateDesignReview } from "../../core/design-review/coordinator";

const roots: string[] = [];
const MANAGER_KEY = Symbol.for("pi-subagents:manager");

afterEach(() => {
  setDeferredAdvanceDeps(null);
  __resetLifecycleRegistry();
  __resetSpawnLedger();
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

function makeConfigWithAgents(overrides?: Partial<PipelineConfig>): { config: PipelineConfig; root: string } {
  const root = mkdtempSync(join(tmpdir(), "pi-260-da-"));
  roots.push(root);
  const config = makeTestConfig({ projectRoot: root, ...overrides });
  deployDispatchAssets(config);
  return { config, root };
}

function makeEntry(overrides: Partial<SubagentLifecycleEntry> = {}): SubagentLifecycleEntry {
  return {
    agentType: "test-agent",
    agentId: "agent-1",
    stage: "clarify",
    stageAt: "dispatch",
    status: "terminal",
    startedAt: new Date().toISOString(),
    ...overrides,
  };
}

interface Harness {
  config: PipelineConfig;
  root: string;
  ctx: ReturnType<typeof createMockCtx>;
  audits: Array<{ event: string; payload: Record<string, unknown> }>;
  retries: Array<{ record: SessionMeta["deferredAdvance"]; metaAtCall: SessionMeta | undefined }>;
  routeCalls: number;
  notified: string[];
}

function setupHarness(opts?: {
  meta?: Partial<SessionMeta>;
  config?: PipelineConfig;
  retryImpl?: (record: NonNullable<SessionMeta["deferredAdvance"]>, meta: SessionMeta) => Promise<boolean> | boolean;
}): Harness {
  let config = opts?.config;
  let root = "";
  if (!config) {
    const made = makeConfigWithAgents();
    config = made.config;
    root = made.root;
  } else {
    root = config.projectRoot;
  }
  const meta = makeTestMeta({
    currentStage: "clarify",
    pipelineId: "pipe-260-da",
    ...opts?.meta,
  });
  const ctx = createMockCtx(meta);
  const audits: Harness["audits"] = [];
  const retries: Harness["retries"] = [];
  const notified: string[] = [];
  const harness: Harness = {
    config,
    root,
    ctx,
    audits,
    retries,
    routeCalls: 0,
    notified,
  };
  setDeferredAdvanceDeps({
    getMeta: () => ctx.session.getMeta(),
    updateMeta: (patch) => {
      ctx.session.updateMeta(patch);
    },
    getConfig: () => config!,
    retryAdvance: async (record, metaAtCall) => {
      retries.push({ record, metaAtCall: ctx.session.getMeta() ?? metaAtCall });
      const impl = opts?.retryImpl;
      return impl ? impl(record, metaAtCall) : true;
    },
    routeReviewFail: () => {
      harness.routeCalls += 1;
    },
    notify: (message) => {
      notified.push(message);
    },
    audit: (event, payload) => {
      audits.push({ event, payload });
    },
  });
  return harness;
}

function validRecord(meta: SessionMeta, overrides: Partial<NonNullable<SessionMeta["deferredAdvance"]>> = {}) {
  return {
    fromStage: meta.currentStage,
    stageStartTime: meta.stageStartTime,
    entry: "apply_verify_pass",
    basis: "probe_live",
    at: Date.now(),
    ...overrides,
  };
}

describe("260 Phase 2 (S1/S5b): deferred-advance terminal seam", () => {
  it("matching dispatch-time terminal repays once and clears the record before the attempt", async () => {
    const h = setupHarness({ meta: { currentStage: "clarify" } });
    const meta = h.ctx.session.getMeta()!;
    meta.deferredAdvance = validRecord(meta);
    const observer = createDeferredAdvanceTerminalObserver();

    await observer(makeEntry({ agentType: "test-agent", stage: "clarify" }));

    expect(h.retries.length).toBe(1);
    expect(h.retries[0].record?.fromStage).toBe("clarify");
    // Record consumed BEFORE the retry attempt (start of attempt).
    expect(h.retries[0].metaAtCall?.deferredAdvance).toBeUndefined();
    expect(h.ctx.session.getMeta()!.deferredAdvance).toBeUndefined();
    expect(h.audits.some((a) => a.event === "deferred_advance_retried")).toBe(true);
  });

  it("visit-mismatched record is cleared as stale and never retried", async () => {
    const h = setupHarness({ meta: { currentStage: "clarify", stageStartTime: 2000 } });
    const meta = h.ctx.session.getMeta()!;
    meta.deferredAdvance = validRecord(meta, { stageStartTime: 1000 });
    const observer = createDeferredAdvanceTerminalObserver();

    await observer(makeEntry({ agentType: "test-agent" }));

    expect(h.retries.length).toBe(0);
    expect(h.ctx.session.getMeta()!.deferredAdvance).toBeUndefined();
    expect(h.audits.some((a) => a.event === "deferred_advance_stale")).toBe(true);
  });

  it("keeps the record (no retry) while the stage executor is still live", async () => {
    const h = setupHarness({
      meta: {
        currentStage: "clarify",
        activeSpawns: {
          clarify: { agentName: "test-agent", reserved: true, startedAt: Date.now() },
        },
      },
    });
    const meta = h.ctx.session.getMeta()!;
    meta.deferredAdvance = validRecord(meta);
    const observer = createDeferredAdvanceTerminalObserver();

    await observer(makeEntry({ agentType: "test-agent" }));

    expect(h.retries.length).toBe(0);
    expect(h.ctx.session.getMeta()!.deferredAdvance).toBeDefined();
    expect(h.audits.some((a) => a.event === "deferred_advance_retried")).toBe(false);
  });

  it("does not retry while frozen or dormant", async () => {
    const frozen = setupHarness({ meta: { currentStage: "clarify", flowState: "blocked" } });
    const frozenMeta = frozen.ctx.session.getMeta()!;
    frozenMeta.deferredAdvance = validRecord(frozenMeta);
    await createDeferredAdvanceTerminalObserver()(makeEntry({ agentType: "test-agent" }));
    expect(frozen.retries.length).toBe(0);
    expect(frozen.ctx.session.getMeta()!.deferredAdvance).toBeDefined();

    const dormant = setupHarness({ meta: { currentStage: "clarify" } });
    const dormantMeta = dormant.ctx.session.getMeta()!;
    dormantMeta.deferredAdvance = validRecord(dormantMeta);
    dormantMeta.currentStage = "completed";
    await createDeferredAdvanceTerminalObserver()(makeEntry({ agentType: "test-agent" }));
    expect(dormant.retries.length).toBe(0);
  });

  it("single-flight: concurrent terminal events trigger at most one attempt", async () => {
    let release!: (value: boolean) => void;
    const gatePromise = new Promise<boolean>((resolve) => {
      release = resolve;
    });
    const h = setupHarness({
      meta: { currentStage: "clarify" },
      retryImpl: () => gatePromise,
    });
    const meta = h.ctx.session.getMeta()!;
    meta.deferredAdvance = validRecord(meta);
    const observer = createDeferredAdvanceTerminalObserver();

    const first = observer(makeEntry({ agentType: "test-agent" }));
    const second = observer(makeEntry({ agentType: "test-agent" }));
    release(true);
    await Promise.all([first, second]);

    expect(h.retries.length).toBe(1);
    expect(h.audits.filter((a) => a.event === "deferred_advance_retried").length).toBe(1);
  });

  it("failure is one-shot: verify fail applies applyVerifyFail once and later terminals do not retry", async () => {
    const { config, root } = makeConfigWithAgents();
    mkdirSync(join(root, "references", "spec"), { recursive: true });
    writeFileSync(
      join(root, "references", "spec", "verify.md"),
      '---\nrules:\n  requiredFiles:\n    - "missing-deliverable.md"\n---\nBody\n',
      "utf-8",
    );
    const stageWithVerify = {
      ...config.stages.clarify,
      verify: { require: true, verifyFile: "references/spec/verify.md", mode: "hook" as const },
    };
    const failingConfig = {
      ...config,
      stages: { ...config.stages, clarify: stageWithVerify as typeof config.stages.clarify },
    } as PipelineConfig;
    await initAuditLog(failingConfig);

    const meta = makeTestMeta({ currentStage: "clarify", pipelineId: "pipe-260-fail" });
    const ctx = createMockCtx(meta);
    meta.deferredAdvance = validRecord(meta);
    setDeferredAdvanceDeps({
      getMeta: () => ctx.session.getMeta(),
      updateMeta: (patch) => {
        ctx.session.updateMeta(patch);
      },
      getConfig: () => failingConfig,
      retryAdvance: (record) =>
        retryDeferredAdvance({
          config: failingConfig,
          ctx: ctx as never,
          record,
          ui: createPipelineUI(failingConfig),
        }),
      routeReviewFail: () => {},
      notify: () => {},
      audit: () => {},
    });

    const observer = createDeferredAdvanceTerminalObserver();
    await observer(makeEntry({ agentType: "test-agent" }));
    const afterFirst = ctx.session.getMeta()!;
    expect(afterFirst.deferredAdvance).toBeUndefined();
    expect(afterFirst.verifyAttempts).toBe(1);

    await observer(makeEntry({ agentType: "test-agent" }));
    const afterSecond = ctx.session.getMeta()!;
    expect(afterSecond.verifyAttempts).toBe(1);
    const audit = readFileSync(auditLogFileFor(join(root, ".pi", "audit"), "pipe-260-fail"), "utf-8");
    expect((audit.match(/auto_verify_fail/g) ?? []).length).toBe(1);
  });

  it("retry exception is audited and not re-armed", async () => {
    const h = setupHarness({
      meta: { currentStage: "clarify" },
      retryImpl: () => {
        throw new Error("boom");
      },
    });
    const meta = h.ctx.session.getMeta()!;
    meta.deferredAdvance = validRecord(meta);
    const observer = createDeferredAdvanceTerminalObserver();

    await observer(makeEntry({ agentType: "test-agent" }));
    await observer(makeEntry({ agentType: "test-agent" }));

    expect(h.retries.length).toBe(1);
    expect(h.ctx.session.getMeta()!.deferredAdvance).toBeUndefined();
    expect(h.audits.filter((a) => a.event === "deferred_advance_retry_failed").length).toBe(1);
  });

  it("plan auto confirm G5 deferral repays after auto-writing the missing marker (CR-1-1)", async () => {
    const { config, root } = makeConfigWithAgents();
    mkdirSync(join(root, "docs", "design"), { recursive: true });
    writeFileSync(join(root, "docs", "design", "260_Feat.md"), "# 260_Feat\n", "utf-8");
    // Plan doc WITHOUT the bilingual confirm marker.
    writeFileSync(join(root, "docs", "design", "260_Feat_Plan.md"), "# Plan\ncontent\n", "utf-8");
    mkdirSync(join(root, "references", "spec"), { recursive: true });
    writeFileSync(
      join(root, "references", "spec", "verify.md"),
      '---\nrules:\n  path: "docs/design/*_Plan.md"\n  groups:\n    - name: plan-ready\n      ruleMode: and\n      rules:\n        - type: requiredFile\n        - type: fileContentPattern\n          patterns: ["^## (用户确认|User Confirmation)"]\n---\nplan verify\n',
      "utf-8",
    );
    const base = makeTestConfig({ projectRoot: root });
    const planConfig = {
      ...config,
      stages: {
        ...config.stages,
        plan: {
          ...base.stages.plan,
          nextStage: "design-review" as PipelineStage,
          allowedWritePaths: ["docs/"],
          confirm: { mode: "auto" as const },
          verify: { require: true, verifyFile: "references/spec/verify.md", mode: "hook" as const },
        },
      },
    } as PipelineConfig;
    await initAuditLog(planConfig);

    const stageStart = Date.now();
    const meta = makeTestMeta({
      currentStage: "plan",
      pipelineId: "pipe-260-cr11",
      requirementDoc: "docs/design/260_Feat.md",
      stageStartTime: stageStart,
    });
    const record = validRecord(meta, { entry: "settle_g5" });
    meta.deferredAdvance = record;
    const ctx = createMockCtx(meta);
    (ctx as unknown as { pi: unknown }).pi = { sendUserMessage: () => {} };

    const ok = await retryDeferredAdvance({
      config: planConfig,
      ctx: ctx as never,
      record,
      ui: createPipelineUI(planConfig),
    });

    const after = ctx.session.getMeta()!;
    expect(ok).toBe(true);
    expect(after.currentStage).toBe("design-review");
    expect(after.verifyAttempts ?? 0).toBe(0);
  });

  it("manual confirm mode presents the human gate instead of advancing", async () => {
    const base = makeTestConfig();
    const { config, root } = makeConfigWithAgents({
      stages: {
        ...base.stages,
        review: { ...base.stages.review, confirm: { mode: "manual" } },
      },
    });
    const meta = makeTestMeta({ currentStage: "review", pipelineId: "pipe-260-manual", requirementDoc: "docs/design/260_Feat.md" });
    const ctx = createMockCtx(meta);
    let selectCalls = 0;
    ctx.ui.select = async () => {
      selectCalls += 1;
      return undefined;
    };
    const record = validRecord(meta);
    const applied = await retryDeferredAdvance({
      config,
      ctx: ctx as never,
      record,
      ui: createPipelineUI(config),
    });
    expect(selectCalls).toBe(1);
    expect(ctx.session.getMeta()!.currentStage).toBe("review");
    // gate handled the settle; no auto-advance happened
    expect(applied).toBe(true);
    void root;
  });

  it("smart confirm mode also routes through the gate (never decides for the human)", async () => {
    const base = makeTestConfig();
    const { config } = makeConfigWithAgents({
      stages: {
        ...base.stages,
        review: { ...base.stages.review, confirm: { mode: "smart" } },
      },
    });
    const meta = makeTestMeta({ currentStage: "review", pipelineId: "pipe-260-smart", requirementDoc: "docs/design/260_Feat.md" });
    const ctx = createMockCtx(meta);
    let selectCalls = 0;
    ctx.ui.select = async () => {
      selectCalls += 1;
      return undefined;
    };
    await retryDeferredAdvance({
      config,
      ctx: ctx as never,
      record: validRecord(meta),
      ui: createPipelineUI(config),
    });
    expect(selectCalls).toBe(1);
    expect(ctx.session.getMeta()!.currentStage).toBe("review");
  });

  it("trigger-source guard: unrelated agent and orphan-terminal never repay (per-stage fixture)", async () => {
    const stages = Object.fromEntries(
      STAGE_LIST.map((s, i) => [
        s,
        makeStageConfig({
          agentPath: `.pi/agents/${s}-agent.md`,
          nextStage: STAGE_LIST[i + 1] ?? null,
        }),
      ]),
    );
    const { config, root } = makeConfigWithAgents({ stages: stages as never });
    for (const s of STAGE_LIST) {
      writeFileSync(join(root, ".pi/agents", `${s}-agent.md`), `---\nname: ${s}-agent\n---\nbody\n`, "utf-8");
    }
    const h = setupHarness({ config, meta: { currentStage: "clarify" } });
    const meta = h.ctx.session.getMeta()!;
    meta.deferredAdvance = validRecord(meta);
    const observer = createDeferredAdvanceTerminalObserver();

    // Unrelated executor (plan stage's agent)
    await observer(makeEntry({ agentType: "plan-agent" }));
    expect(h.retries.length).toBe(0);
    expect(h.ctx.session.getMeta()!.deferredAdvance).toBeDefined();

    // Orphan terminal entry (stageAt=terminal is untrusted)
    await observer(makeEntry({ agentType: "clarify-agent", stageAt: "terminal" }));
    expect(h.retries.length).toBe(0);

    // Pipeline mismatch on the optional pipelineId field rejects
    await observer(makeEntry({ agentType: "clarify-agent", pipelineId: "pipe-other" }));
    expect(h.retries.length).toBe(0);
  });

  it("resolveAgentMention returning null is fail-closed (no repayment, record kept)", async () => {
    const { config } = makeConfigWithAgents();
    // Point clarify at a missing agent file
    config.stages.clarify = { ...config.stages.clarify, agentPath: ".pi/agents/missing-agent.md" };
    const h = setupHarness({ config, meta: { currentStage: "clarify" } });
    const meta = h.ctx.session.getMeta()!;
    meta.deferredAdvance = validRecord(meta);

    await createDeferredAdvanceTerminalObserver()(makeEntry({ agentType: "missing-agent" }));

    expect(h.retries.length).toBe(0);
    expect(h.ctx.session.getMeta()!.deferredAdvance).toBeDefined();
  });

  it("shared clarify/plan agent file makes BOTH stages repayable (DR-2-1)", async () => {
    const base = makeTestConfig();
    const sharedPath = ".pi/agents/feat-design-plan-agent.md";
    const stages = Object.fromEntries(
      STAGE_LIST.map((s, i) => [
        s,
        makeStageConfig({
          agentPath: s === "clarify" || s === "plan" ? sharedPath : `.pi/agents/${s}-agent.md`,
          nextStage: STAGE_LIST[i + 1] ?? null,
        }),
      ]),
    );
    const { config, root } = makeConfigWithAgents({
      stages: { ...base.stages, ...stages } as never,
    });
    writeFileSync(join(root, sharedPath), "---\nname: feat-design-plan-agent\n---\nbody\n", "utf-8");

    // clarify record
    const clarifyHarness = setupHarness({ config, meta: { currentStage: "clarify" } });
    const clarifyMeta = clarifyHarness.ctx.session.getMeta()!;
    clarifyMeta.deferredAdvance = validRecord(clarifyMeta);
    await createDeferredAdvanceTerminalObserver()(
      makeEntry({ agentType: "feat-design-plan-agent", stage: "clarify" }),
    );
    expect(clarifyHarness.retries.length).toBe(1);
    expect(clarifyHarness.retries[0].record?.fromStage).toBe("clarify");

    // plan record (the exact DR-2-1 regression: plan resolves to the SAME mention)
    const planHarness = setupHarness({
      config,
      meta: { currentStage: "plan", stageStartTime: 5000 },
    });
    const planMeta = planHarness.ctx.session.getMeta()!;
    planMeta.deferredAdvance = validRecord(planMeta);
    await createDeferredAdvanceTerminalObserver()(
      makeEntry({ agentType: "feat-design-plan-agent", stage: "clarify" }),
    );
    expect(planHarness.retries.length).toBe(1);
    expect(planHarness.retries[0].record?.fromStage).toBe("plan");
  });

  it("reviewPendingFail is repaid at the seam with the shared default fixture and is idempotent", async () => {
    const stageStart = Date.now();
    const h = setupHarness({
      meta: {
        currentStage: "review",
        stageStartTime: stageStart,
        reviewPendingFail: { stageStartTime: stageStart, declaredAt: stageStart },
      },
    });
    const observer = createDeferredAdvanceTerminalObserver();
    const entry = makeEntry({ agentType: "test-agent", stage: "review" });

    await observer(entry);
    expect(h.routeCalls).toBe(1);
    expect(h.ctx.session.getMeta()!.reviewPendingFail).toBeUndefined();
    expect(h.audits.some((a) => a.event === "review_pending_fail_routed_at_terminal")).toBe(true);

    // Idempotent: the debt is gone, a second terminal does nothing.
    await observer(entry);
    expect(h.routeCalls).toBe(1);
  });

  it("reviewPendingFail is not routed while the review executor is live or the agent is unrelated", async () => {
    const stageStart = Date.now();
    const h = setupHarness({
      meta: {
        currentStage: "review",
        stageStartTime: stageStart,
        reviewPendingFail: { stageStartTime: stageStart, declaredAt: stageStart },
        activeSpawns: {
          review: { agentName: "test-agent", reserved: true, startedAt: Date.now() },
        },
      },
    });
    const observer = createDeferredAdvanceTerminalObserver();
    await observer(makeEntry({ agentType: "test-agent", stage: "review" }));
    expect(h.routeCalls).toBe(0);
    expect(h.ctx.session.getMeta()!.reviewPendingFail).toBeDefined();

    // clear live evidence; unrelated agent still must not trigger review routing
    h.ctx.session.getMeta()!.activeSpawns = undefined;
    await observer(makeEntry({ agentType: "other-agent", stage: "review" }));
    expect(h.routeCalls).toBe(0);
    expect(h.ctx.session.getMeta()!.reviewPendingFail).toBeDefined();
  });
});

// ── 260 Phase 4 (S3, DR-1-1 candidate A): visibility + feedback ─────────────

describe("260 Phase 4 (S3): deferred visibility and retry failure feedback", () => {
  it("deferred-advance notification is throttled within the window (applyVerifyPass write point)", async () => {
    const { config } = makeConfigWithAgents();
    const meta = makeTestMeta({
      currentStage: "clarify",
      pipelineId: "pipe-260-notify",
      pendingSpawns: { clarify: { agentName: "test-agent", requestedAt: Date.now(), attempts: 0 } },
    });
    const ctx = createMockCtx(meta);
    const notifications: string[] = [];
    const ui = {
      notify: (_ctx: unknown, msg: string) => { notifications.push(msg); },
    } as never;
    const passResult = { structuredResult: { failures: [] }, ruleMissing: [], verifyResult: null };
    const run = () =>
      applyVerifyPass(
        { session: ctx.session, config, ui: undefined } as never,
        meta,
        "clarify",
        "plan",
        passResult,
        { method: "rule", handleTerminal: false, returnResult: true, ui },
      );
    await run();
    await run();
    expect(notifications.filter((m) => m.includes("is deferred")).length).toBe(1);
  });

  async function setupFailingStage(stage: PipelineStage): Promise<PipelineConfig> {
    const { config, root } = makeConfigWithAgents();
    mkdirSync(join(root, "references", "spec"), { recursive: true });
    writeFileSync(
      join(root, "references", "spec", "verify.md"),
      '---\nrules:\n  requiredFiles:\n    - "missing.md"\n---\n',
      "utf-8",
    );
    const failing = {
      ...config,
      stages: {
        ...config.stages,
        [stage]: {
          ...config.stages[stage],
          verify: { require: true, verifyFile: "references/spec/verify.md", mode: "hook" as const },
        },
      },
    } as PipelineConfig;
    await initAuditLog(failing);
    return failing;
  }

  it("candidate A: clarify/plan/fix verify fail sends verify_fail_wake followUp + TUI warning, never trusted wake", async () => {
    for (const stage of ["clarify", "plan", "fix"] as const) {
      const config = await setupFailingStage(stage);
      const meta = makeTestMeta({ currentStage: stage, pipelineId: `pipe-260-a-${stage}` });
      const sent: Array<{ msg: string; opts: unknown }> = [];
      const ctx = createMockCtx(meta, {
        pi: {
          sendUserMessage: (msg: string, opts?: Record<string, unknown>) => {
            sent.push({ msg, opts });
          },
        },
      });
      meta.deferredAdvance = validRecord(meta);
      const warned: string[] = [];
      let trustedCalls = 0;
      let callbackFollowUps = 0;
      setDeferredAdvanceDeps({
        getMeta: () => ctx.session.getMeta(),
        updateMeta: (patch) => { ctx.session.updateMeta(patch); },
        getConfig: () => config,
        retryAdvance: (record) =>
          retryDeferredAdvance({
            config,
            ctx: ctx as never,
            record,
            ui: createPipelineUI(config),
          }),
        routeReviewFail: () => {},
        notify: (message) => { warned.push(message); },
        hasFollowUpChannel: () => true,
        sendFollowUp: () => {
          callbackFollowUps += 1;
          return false;
        },
        sendTrustedWake: () => {
          trustedCalls += 1;
          return true;
        },
        audit: () => {},
      });

      await createDeferredAdvanceTerminalObserver()(makeEntry({ agentType: "test-agent" }));

      expect(warned.some((m) => m.includes(`Advance retry failed for "${stage}"`))).toBe(true);
      const wake = sent.find((s) => s.msg.startsWith(`Verification failed for "${stage}"`));
      expect(wake).toBeDefined();
      expect(wake?.opts).toMatchObject({ deliverAs: "followUp" });
      // Primary channel is applyVerifyFail's verify_fail_wake (no duplicate callback copy).
      expect(callbackFollowUps).toBe(0);
      // Non-run-bound clarify/plan/fix must not invoke trusted wake issuance.
      expect(trustedCalls).toBe(0);
    }
  });

  it("retry exception sends the failure-summary followUp through the same channel", async () => {
    const h = setupHarness({
      meta: { currentStage: "clarify" },
      retryImpl: () => {
        throw new Error("boom");
      },
    });
    const meta = h.ctx.session.getMeta()!;
    meta.deferredAdvance = validRecord(meta);
    const followUps: string[] = [];
    const warned: string[] = [];
    const audits: string[] = [];
    setDeferredAdvanceDeps({
      getMeta: () => h.ctx.session.getMeta(),
      updateMeta: (patch) => { h.ctx.session.updateMeta(patch); },
      getConfig: () => h.config,
      retryAdvance: () => {
        throw new Error("boom");
      },
      routeReviewFail: () => {},
      notify: (message) => { warned.push(message); },
      sendFollowUp: (message) => {
        followUps.push(message);
        return true;
      },
      audit: (event) => { audits.push(event); },
    });

    await createDeferredAdvanceTerminalObserver()(makeEntry({ agentType: "test-agent" }));

    expect(warned.some((m) => m.includes('Advance retry failed for "clarify"'))).toBe(true);
    expect(followUps.length).toBe(1);
    expect(followUps[0]).toContain('Verification failed for "clarify": boom');
    expect(audits).not.toContain("deferred_advance_feedback_undeliverable");
  });

  it("undeliverable feedback degrades to notify + audit (fail-open)", async () => {
    const h = setupHarness({ meta: { currentStage: "clarify" } });
    const meta = h.ctx.session.getMeta()!;
    meta.deferredAdvance = validRecord(meta);
    const events: string[] = [];
    const warned: string[] = [];
    setDeferredAdvanceDeps({
      getMeta: () => h.ctx.session.getMeta(),
      updateMeta: (patch) => { h.ctx.session.updateMeta(patch); },
      getConfig: () => h.config,
      retryAdvance: () => {
        throw new Error("channel-less");
      },
      routeReviewFail: () => {},
      notify: (message) => { warned.push(message); },
      sendFollowUp: () => false,
      audit: (event) => { events.push(event); },
    });

    await createDeferredAdvanceTerminalObserver()(makeEntry({ agentType: "test-agent" }));

    expect(warned.some((m) => m.includes('Advance retry failed for "clarify"'))).toBe(true);
    expect(events).toContain("deferred_advance_feedback_undeliverable");
  });

  it("trusted wake boundary is attempted only for eligible run-bound metas", async () => {
    const makeRun = (over: Record<string, unknown>) => ({
      terminalConsumed: false,
      pendingWakeId: undefined,
      ...over,
    });

    for (const [label, run, expectedCalls] of [
      ["eligible run-bound", makeRun({}), 1],
      ["terminal already consumed", makeRun({ terminalConsumed: true }), 0],
      ["pending wake outstanding", makeRun({ pendingWakeId: "w-1" }), 0],
    ] as const) {
      const h = setupHarness({ meta: { currentStage: "clarify" } });
      const meta = h.ctx.session.getMeta()!;
      meta.deferredAdvance = validRecord(meta);
      meta.stageExecutorRun = run as never;
      let trustedCalls = 0;
      setDeferredAdvanceDeps({
        getMeta: () => h.ctx.session.getMeta(),
        updateMeta: (patch) => { h.ctx.session.updateMeta(patch); },
        getConfig: () => h.config,
        retryAdvance: () => false,
        routeReviewFail: () => {},
        notify: () => {},
        hasFollowUpChannel: () => true,
        sendTrustedWake: () => {
          trustedCalls += 1;
          return true;
        },
        audit: () => {},
      });

      await createDeferredAdvanceTerminalObserver()(makeEntry({ agentType: "test-agent" }));
      expect(trustedCalls, label).toBe(expectedCalls);
    }
  });
});

// ── 260 fix round 2 (CR-2-1): design-review domain boundary guard e ──────────

describe("260 CR-2-1: deferred seam yields to the design-review domain", () => {
  interface DomainFixture {
    root: string;
    planDoc: string;
    pipelineId: string;
    opId: string;
    planHash: string;
    state: ReturnType<typeof createInitialState>;
  }

  function makeDomainFixture(name: string): DomainFixture {
    const root = mkdtempSync(join(tmpdir(), `pi-260-${name}-`));
    roots.push(root);
    mkdirSync(join(root, "docs", "design"), { recursive: true });
    writeFileSync(join(root, "docs", "design", "260_Feat.md"), "# 260_Feat\n", "utf-8");
    const planDoc = join(root, "docs", "design", "260_Feat_Plan.md");
    const pipelineId = `pipe-260-${name}`;
    const opId = `op-${name}-1`;
    return { root, planDoc, pipelineId, opId, planHash: "", state: undefined as never };
  }

  function makePlanDocWithMarker(fx: DomainFixture): void {
    writeFileSync(
      fx.planDoc,
      "# Plan\ncontent\n\n## 用户确认：确认无误\n\n## User Confirmation: Confirmed\n",
      "utf-8",
    );
    fx.planHash = computeHash(readFileSync(fx.planDoc, "utf-8"));
  }

  function makeDomainState(fx: DomainFixture): void {
    fx.planHash = computeHash(readFileSync(fx.planDoc, "utf-8"));
    fx.state = createInitialState(fx.planDoc, "menu", fx.planHash, "/x/owner.json", {
      pipelineId: fx.pipelineId,
    });
  }

  function wireSeam(
    config: PipelineConfig,
    ctx: ReturnType<typeof createMockCtx>,
    audits: Array<{ event: string; payload: Record<string, unknown> }>,
  ) {
    __resetLifecycleRegistry();
    __resetSpawnLedger();
    setSpawnLedgerConfig(config);
    setSpawnLedgerSession({
      getMeta: () => ctx.session.getMeta(),
      updateMeta: (patch) => ctx.session.updateMeta(patch),
    });
    setDeferredAdvanceDeps({
      getMeta: () => ctx.session.getMeta(),
      updateMeta: (patch) => ctx.session.updateMeta(patch),
      getConfig: () => config,
      retryAdvance: (record) =>
        retryDeferredAdvance({ config, ctx: ctx as never, record, ui: createPipelineUI(config) }),
      routeReviewFail: () => {},
      notify: () => {},
      audit: (event, payload) => audits.push({ event, payload }),
    });
    registerTerminalObserver(createSpawnLedgerTerminalObserver());
    let seam: Promise<void> = Promise.resolve();
    registerTerminalObserver((entry) => {
      seam = createDeferredAdvanceTerminalObserver()(entry);
    });
    return (agentType: string, agentId: string, stage: string): Promise<void> => {
      const pipelineId = ctx.session.getMeta()?.pipelineId ?? "";
      registerStarted(agentType, agentId, stage, pipelineId);
      registerTerminal(agentType, agentId, "terminal", "completed", stage, pipelineId);
      return seam;
    };
  }

  it("case A: design-review review_running FAIL report + G5 record → terminal yields (no auto-advance, no consumption)", async () => {
    const fx = makeDomainFixture("dr-g5");
    writeFileSync(fx.planDoc, "# Plan\ncontent\n", "utf-8");
    mkdirSync(join(fx.root, "references", "design-review_spec"), { recursive: true });
    writeFileSync(
      join(fx.root, "references", "design-review_spec", "verify.md"),
      '---\nrules:\n  path: "{designDir}/Design_Review_*_*.md"\n  groups:\n    - name: design-review-report-ready\n      ruleMode: and\n      rules:\n        - type: requiredFile\n        - type: fileContentPattern\n          patterns: ["^\\\\*\\\\*Design Review:\\\\s*(PASS|FAIL)\\\\*\\\\*"]\n---\n',
      "utf-8",
    );
    makeDomainState(fx);
    writeFileSync(
      deriveReportPath(fx.planDoc, 1),
      reviewReportContent({
        pipelineId: fx.pipelineId,
        planDoc: fx.planDoc,
        round: 1,
        operationId: fx.opId,
        inputHash: fx.planHash,
        verdict: "FAIL",
        issues: ["missing rollback plan"],
      }),
      "utf-8",
    );
    const base = makeTestConfig({ projectRoot: fx.root });
    const config = {
      ...base,
      stages: {
        ...base.stages,
        "design-review": {
          ...base.stages["design-review"],
          nextStage: "develop" as PipelineStage,
          confirm: { mode: "manual" as const },
          verify: {
            require: true,
            verifyFile: "references/design-review_spec/verify.md",
            mode: "hook" as const,
          },
        },
      },
    } as PipelineConfig;
    deployDispatchAssets(config);
    await initAuditLog(config);

    const stageStart = Date.now();
    const meta = makeTestMeta({
      currentStage: "design-review",
      pipelineId: fx.pipelineId,
      requirementDoc: "docs/design/260_Feat.md",
      stageStartTime: stageStart,
      activeSpawns: {
        "design-review": { agentName: "test-agent", agentId: "agent-review-1", startedAt: Date.now() },
      },
      designReview: {
        ...fx.state,
        phase: "review_running" as const,
        operation: {
          operationId: fx.opId,
          kind: "review" as const,
          stageVisitId: 1000,
          attempt: 1,
          dispatchState: "dispatched" as const,
          agentId: "agent-review-1",
          inputHash: fx.planHash,
          round: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      },
      loopCycleCount: 0,
    });
    meta.deferredAdvance = {
      fromStage: "design-review",
      stageStartTime: stageStart,
      entry: "settle_g5",
      basis: "probe_live",
      at: Date.now(),
    };
    const ctx = createMockCtx(meta);
    (globalThis as Record<symbol, unknown>)[MANAGER_KEY] = makeRealisticManagerRegistry({
      "agent-review-1": "running",
    });
    const audits: Array<{ event: string; payload: Record<string, unknown> }> = [];
    const drive = wireSeam(config, ctx, audits);

    await drive("test-agent", "agent-review-1", "design-review");

    const after = ctx.session.getMeta()!;
    expect(after.currentStage).toBe("design-review");
    expect(after.designReview?.phase).toBe("review_running");
    expect(after.designReview?.decision ?? null).toBeNull();
    expect(after.deferredAdvance).toMatchObject({
      fromStage: "design-review",
      entry: "settle_g5",
      basis: "probe_live",
    });
    expect(after.verifyAttempts ?? 0).toBe(0);
    expect(audits.some((a) => a.event === "deferred_advance_yielded_to_domain")).toBe(true);
    expect(audits.some((a) => a.event === "deferred_advance_retried")).toBe(false);
    expect(audits.some((a) => a.event === "deferred_advance_retry_failed")).toBe(false);
    const auditPath = auditLogFileFor(join(fx.root, ".pi", "audit"), fx.pipelineId);
    const audit = existsSync(auditPath) ? readFileSync(auditPath, "utf-8") : "";
    expect(audit).not.toContain("auto_verify_pass");
  });

  it("case B: update_running plan G5 record → seam yields, coordinator still pauses new-decision", async () => {
    const fx = makeDomainFixture("update");
    makePlanDocWithMarker(fx);
    mkdirSync(join(fx.root, "references", "spec"), { recursive: true });
    writeFileSync(
      join(fx.root, "references", "spec", "verify.md"),
      '---\nrules:\n  path: "docs/design/*_Plan.md"\n  groups:\n    - name: plan-ready\n      ruleMode: and\n      rules:\n        - type: requiredFile\n        - type: fileContentPattern\n          patterns: ["^## (用户确认|User Confirmation)"]\n---\n',
      "utf-8",
    );
    makeDomainState(fx);
    const base = makeTestConfig({ projectRoot: fx.root });
    const config = {
      ...base,
      stages: {
        ...base.stages,
        plan: {
          ...base.stages.plan,
          nextStage: "design-review" as PipelineStage,
          allowedWritePaths: ["**"],
          confirm: { mode: "auto" as const },
          verify: { require: true, verifyFile: "references/spec/verify.md", mode: "hook" as const },
        },
      },
    } as PipelineConfig;
    deployDispatchAssets(config);
    await initAuditLog(config);

    const stageStart = Date.now();
    const meta = makeTestMeta({
      currentStage: "plan",
      pipelineId: fx.pipelineId,
      requirementDoc: "docs/design/260_Feat.md",
      stageStartTime: stageStart,
      designReview: {
        ...fx.state,
        phase: "update_running" as const,
        operation: {
          operationId: fx.opId,
          kind: "update" as const,
          stageVisitId: stageStart,
          attempt: 1,
          dispatchState: "dispatched" as const,
          agentId: "agent-update-1",
          inputHash: fx.planHash,
          round: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      },
      loopCycleCount: 0,
    });
    const record = {
      fromStage: "plan" as const,
      stageStartTime: stageStart,
      entry: "settle_g5",
      basis: "probe_live",
      at: Date.now(),
    };
    meta.deferredAdvance = record;
    const ctx = createMockCtx(meta);
    (ctx as unknown as { pi: unknown }).pi = { sendUserMessage: () => {} };
    const audits: Array<{ event: string; payload: Record<string, unknown> }> = [];
    const drive = wireSeam(config, ctx, audits);

    await drive("test-agent", "agent-update-1", "plan");
    const after = ctx.session.getMeta()!;
    expect(after.currentStage).toBe("plan");
    expect(after.deferredAdvance).toMatchObject({
      fromStage: "plan",
      entry: "settle_g5",
      basis: "probe_live",
    });
    expect(after.verifyAttempts ?? 0).toBe(0);
    expect(audits.some((a) => a.event === "deferred_advance_yielded_to_domain")).toBe(true);
    expect(audits.some((a) => a.event === "deferred_advance_retried")).toBe(false);
    const auditPath = auditLogFileFor(join(fx.root, ".pi", "audit"), fx.pipelineId);
    const audit = existsSync(auditPath) ? readFileSync(auditPath, "utf-8") : "";
    expect(audit).not.toContain("auto_verify_pass");

    // Direct retry recheck: fresh-meta guard e yields as a no-op (probe B shape).
    const direct = await retryDeferredAdvance({
      config,
      ctx: ctx as never,
      record,
      ui: createPipelineUI(config),
    });
    expect(direct).toBe(true);
    expect(ctx.session.getMeta()!.currentStage).toBe("plan");
    expect(ctx.session.getMeta()!.designReview?.phase).toBe("update_running");
    const directAuditPath = auditLogFileFor(join(fx.root, ".pi", "audit"), fx.pipelineId);
    expect(existsSync(directAuditPath) ? readFileSync(directAuditPath, "utf-8") : "").toContain(
      "deferred_advance_yielded_to_domain",
    );

    // The coordinator's receipt consumption still reaches paused(new-decision).
    const strict = makeStrictSession(ctx.session.getMeta()!);
    const r = await coordinateDesignReview(
      {
        config,
        session: strict as never,
        verificationResult: {
          designReviewOutcome: { kind: "paused", reason: "new-decision" },
        } as never,
        ui: { notify: () => {} },
      },
      strict.getMeta()!,
      "settle",
    );
    expect((r as { reason?: string }).reason ?? "").toBe("paused:new-decision");
    const afterCoord = strict.getMeta()!;
    expect(afterCoord.designReview?.phase).toBe("paused");
    expect(afterCoord.designReview?.pauseReason).toBe("new-decision");
  });

  it("case C: repeat terminals stay yielded (not attempts); domain finished resumes repayment", async () => {
    const fx = makeDomainFixture("resume");
    makePlanDocWithMarker(fx);
    mkdirSync(join(fx.root, "references", "spec"), { recursive: true });
    writeFileSync(
      join(fx.root, "references", "spec", "verify.md"),
      '---\nrules:\n  path: "docs/design/*_Plan.md"\n  groups:\n    - name: plan-ready\n      ruleMode: and\n      rules:\n        - type: requiredFile\n        - type: fileContentPattern\n          patterns: ["^## (用户确认|User Confirmation)"]\n---\n',
      "utf-8",
    );
    makeDomainState(fx);
    const base = makeTestConfig({ projectRoot: fx.root });
    const config = {
      ...base,
      stages: {
        ...base.stages,
        plan: {
          ...base.stages.plan,
          nextStage: "design-review" as PipelineStage,
          allowedWritePaths: ["**"],
          confirm: { mode: "auto" as const },
          verify: { require: true, verifyFile: "references/spec/verify.md", mode: "hook" as const },
        },
      },
    } as PipelineConfig;
    deployDispatchAssets(config);
    await initAuditLog(config);

    const stageStart = Date.now();
    const meta = makeTestMeta({
      currentStage: "plan",
      pipelineId: fx.pipelineId,
      requirementDoc: "docs/design/260_Feat.md",
      stageStartTime: stageStart,
      designReview: {
        ...fx.state,
        phase: "update_running" as const,
        operation: {
          operationId: fx.opId,
          kind: "update" as const,
          stageVisitId: stageStart,
          attempt: 1,
          dispatchState: "dispatched" as const,
          agentId: "agent-update-1",
          inputHash: fx.planHash,
          round: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      },
      loopCycleCount: 0,
    });
    const record = {
      fromStage: "plan" as const,
      stageStartTime: stageStart,
      entry: "settle_g5",
      basis: "probe_live",
      at: Date.now(),
    };
    meta.deferredAdvance = record;
    const ctx = createMockCtx(meta);
    (ctx as unknown as { pi: unknown }).pi = { sendUserMessage: () => {} };
    const audits: Array<{ event: string; payload: Record<string, unknown> }> = [];
    const drive = wireSeam(config, ctx, audits);

    await drive("test-agent", "agent-update-1", "plan");
    await drive("test-agent", "agent-update-1", "plan");
    const yielded = ctx.session.getMeta()!;
    expect(yielded.currentStage).toBe("plan");
    expect(yielded.verifyAttempts ?? 0).toBe(0);
    expect(yielded.deferredAdvance).toBeDefined();
    expect(audits.filter((a) => a.event === "deferred_advance_yielded_to_domain").length).toBe(2);
    expect(audits.some((a) => a.event === "deferred_advance_retry_failed")).toBe(false);
    expect(audits.some((a) => a.event === "deferred_advance_retried")).toBe(false);

    // Domain reaches a legal terminal phase (finished → ordinary): the same
    // visit's record is now repayable through the shared verify+advance path.
    ctx.session.updateMeta({
      designReview: { ...yielded.designReview!, phase: "finished" },
    });
    const ok = await retryDeferredAdvance({
      config,
      ctx: ctx as never,
      record,
      ui: createPipelineUI(config),
    });
    expect(ok).toBe(true);
    const resumed = ctx.session.getMeta()!;
    expect(resumed.currentStage).toBe("design-review");
    expect(resumed.verifyAttempts ?? 0).toBe(0);
  });
});
