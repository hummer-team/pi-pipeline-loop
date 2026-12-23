/**
 * 260 Phase 5: end-to-end regression baselines for the two real incidents.
 *
 * - 12-22: verify PASS while the clarify/plan executor is still live defers
 *   the advance; when the executor terminal arrives (its wake deduped or
 *   classified as chat), the plugin's terminal seam completes the transition
 *   with NO new user message.
 * - 12-23: a chat turn manually advances the stage (advancedThisTurn=true);
 *   the chat-gate settle clears the flag, and the next pipeline/trusted-wake
 *   settle still consumes a ready design-review FAIL report (decision record +
 *   manual menu). reviewPendingFail keeps its review→fix routing.
 */
import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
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
  makeRealisticManagerRegistry,
  reviewReportContent,
} from "../helpers";
import { createAgentSettled } from "../../core/agent-settled";
import { applyVerifyPass } from "../../core/verify-advance";
import {
  registerOwnerWakeObserver,
  setOwnerWakeDeps,
} from "../../core/owner-wake";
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
import {
  createDeferredAdvanceTerminalObserver,
  setDeferredAdvanceDeps,
  retryDeferredAdvance,
} from "../../core/deferred-advance";
import { createPipelineUI } from "../../core/pipeline-ui";
import { routeReviewFailAuto } from "../../core/stage-advancer";
import { createInitialState, computeHash, deriveReportPath } from "../../core/design-review/state";
import { initAuditLog, safeWriteAuditLog } from "../../utils/auditLog";
import { readFile } from "node:fs/promises";

const roots: string[] = [];

afterEach(() => {
  __resetLifecycleRegistry();
  __resetSpawnLedger();
  setOwnerWakeDeps(null);
  setDeferredAdvanceDeps(null);
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi-subagents:manager")];
  while (roots.length > 0) {
    const root = roots.pop()!;
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
});

/** Build a project with docs, deployed agents and a simple passing verify spec. */
function makeConfig(opts?: { sharedPlanAgent?: boolean; manualDesignReview?: boolean }): {
  config: PipelineConfig;
  root: string;
  planDoc: string;
} {
  const root = mkdtempSync(join(tmpdir(), "pi-260-incident-"));
  roots.push(root);
  mkdirSync(join(root, "docs", "design"), { recursive: true });
  writeFileSync(join(root, "docs", "design", "260_Feat.md"), "# 260_Feat\n\n## 目标\nShip it.\n", "utf-8");
  const planDoc = join(root, "docs", "design", "260_Feat_Plan.md");
  writeFileSync(planDoc, "# 260_Feat Plan\n\n## Approach\nDetails.\n", "utf-8");
  mkdirSync(join(root, "references", "spec"), { recursive: true });
  writeFileSync(
    join(root, "references", "spec", "verify.md"),
    '---\nrules:\n  requiredFiles:\n    - "docs/design/260_Feat.md"\n---\nBody\n',
    "utf-8",
  );

  let stages: Record<string, unknown>;
  if (opts?.sharedPlanAgent) {
    const sharedPath = ".pi/agents/feat-design-plan-agent.md";
    stages = Object.fromEntries(
      STAGE_LIST.map((s, i) => [
        s,
        makeStageConfig({
          agentPath: s === "clarify" || s === "plan" ? sharedPath : `.pi/agents/${s}-agent.md`,
          skillPath: "test-skill/SKILL.md",
          nextStage: STAGE_LIST[i + 1] ?? null,
        }),
      ]),
    );
  } else {
    stages = Object.fromEntries(
      STAGE_LIST.map((s, i) => [
        s,
        makeStageConfig({
          agentPath: "./agents/test-agent.md",
          skillPath: "test-skill/SKILL.md",
          nextStage: STAGE_LIST[i + 1] ?? null,
        }),
      ]),
    );
  }
  const config = makeTestConfig({ projectRoot: root, stages: stages as never });
  deployDispatchAssets(config);
  if (opts?.sharedPlanAgent) {
    writeFileSync(join(root, ".pi/agents/feat-design-plan-agent.md"), "---\nname: feat-design-plan-agent\n---\nbody\n", "utf-8");
    for (const s of STAGE_LIST) {
      if (s === "clarify" || s === "plan") continue;
      writeFileSync(join(root, ".pi/agents", `${s}-agent.md`), `---\nname: ${s}-agent\n---\nbody\n`, "utf-8");
    }
  }
  config.stages.clarify = {
    ...config.stages.clarify,
    verify: { require: true, verifyFile: "references/spec/verify.md", mode: "hook" },
  } as typeof config.stages.clarify;
  config.stages.plan = {
    ...config.stages.plan,
    verify: { require: true, verifyFile: "references/spec/verify.md", mode: "hook" },
  } as typeof config.stages.plan;
  if (opts?.manualDesignReview) {
    config.stages["design-review"] = {
      ...config.stages["design-review"],
      confirm: { mode: "manual" },
    };
  }
  return { config, root, planDoc };
}

interface Seam {
  cleanup: () => void;
  audits: Array<{ event: string; payload: Record<string, unknown> }>;
  sent: string[];
  warnings: string[];
  lastSeamPromise: () => Promise<void>;
  flushAudits: () => Promise<void>;
}

function installSeam(config: PipelineConfig, ctx: ReturnType<typeof createMockCtx>): Seam {
  const audits: Seam["audits"] = [];
  const sent: string[] = [];
  const warnings: string[] = [];
  const pendingAudits: Array<Promise<void>> = [];
  let lastPromise: Promise<void> = Promise.resolve();
  const recordAudit = (event: string, payload: Record<string, unknown>): void => {
    audits.push({ event, payload });
    pendingAudits.push(safeWriteAuditLog(event, payload as Record<string, string | boolean>));
  };
  setSpawnLedgerConfig(config);
  setSpawnLedgerSession({
    getMeta: () => ctx.session.getMeta(),
    updateMeta: (patch) => ctx.session.updateMeta(patch),
  });
  setOwnerWakeDeps({
    getMeta: () => ctx.session.getMeta(),
    updateMeta: (patch) => ctx.session.updateMeta(patch),
    sendFollowUp: (summary) => { sent.push(summary); },
    deliver: (summary) => {
      sent.push(summary);
      return { delivered: true, via: "registry_run_binding" };
    },
    audit: recordAudit,
    syncStatusBar: () => {},
  });
  setDeferredAdvanceDeps({
    getMeta: () => ctx.session.getMeta(),
    updateMeta: (patch) => ctx.session.updateMeta(patch),
    getConfig: () => config,
    retryAdvance: (record) =>
      retryDeferredAdvance({
        config,
        ctx: ctx as never,
        record,
        ui: createPipelineUI(config),
      }),
    routeReviewFail: async (meta) => {
      await routeReviewFailAuto(config, ctx as never, meta, createPipelineUI(config), {
        reason: "review fail declared (deferred, routed at terminal)",
      });
    },
    notify: (message) => { warnings.push(message); },
    audit: recordAudit,
  });
  const cleanups = [
    registerOwnerWakeObserver(),
    registerTerminalObserver(createSpawnLedgerTerminalObserver()),
    registerTerminalObserver((entry) => {
      lastPromise = createDeferredAdvanceTerminalObserver()(entry);
    }),
  ];
  return {
    cleanup: () => { for (const off of cleanups) off(); },
    audits,
    sent,
    warnings,
    lastSeamPromise: () => lastPromise,
    flushAudits: async () => {
      await Promise.all(pendingAudits);
    },
  };
}

async function sweepLastSeam(seam: Seam): Promise<void> {
  await seam.lastSeamPromise();
  await seam.flushAudits();
}

async function readAudit(root: string, pipelineId: string): Promise<string> {
  try {
    return await readFile(auditLogFileFor(join(root, ".pi", "audit"), pipelineId), "utf-8");
  } catch {
    return "";
  }
}

describe("260 Phase 5: incident 12-22 (clarify→plan race)", () => {
  it("verify PASS while executor live defers; deduped terminal seam completes clarify→plan with no new user message", async () => {
    const { config, root } = makeConfig();
    await initAuditLog(config);
    const pipelineId = "pipe-260-12-22";
    const meta = makeTestMeta({
      currentStage: "clarify",
      pipelineId,
      requirementDoc: "docs/design/260_Feat.md",
      activeSpawns: {
        clarify: { agentName: "test-agent", agentId: "agent-22", startedAt: Date.now() },
      },
      terminalWake: { agentId: "agent-22", stage: "clarify", visitOrder: 0, at: Date.now() - 1000 },
    });
    const ctx = createMockCtx(meta);
    (ctx as any).pi = { sendUserMessage: () => {} };
    (globalThis as Record<symbol, unknown>)[Symbol.for("pi-subagents:manager")] =
      makeRealisticManagerRegistry({ "agent-22": "running" });
    const seam = installSeam(config, ctx);

    // Shared verify PASS while the clarify executor is still live → deferred record.
    const passResult = { structuredResult: { failures: [] }, ruleMissing: [], verifyResult: null };
    const verdict = await applyVerifyPass(
      { session: ctx.session, config, ui: ctx.ui } as never,
      meta,
      "clarify",
      "plan",
      passResult,
      { method: "rule", handleTerminal: false, returnResult: true, ui: createPipelineUI(config) },
    );
    expect(verdict.success).toBe(false);
    const afterSettle = ctx.session.getMeta()!;
    expect(afterSettle.currentStage).toBe("clarify");
    expect(afterSettle.deferredAdvance).toMatchObject({
      fromStage: "clarify",
      entry: "apply_verify_pass",
      basis: "probe_live",
    });

    // The executor terminal arrives: wake is deduped, ledger clears, seam repays.
    registerStarted("test-agent", "agent-22", "clarify", pipelineId);
    registerTerminal("test-agent", "agent-22", "terminal", "completed", "clarify", pipelineId);
    await sweepLastSeam(seam);
    const afterSeam = ctx.session.getMeta()!;

    expect(afterSeam.currentStage).toBe("plan");
    expect(afterSeam.previousStage).toBe("clarify");
    expect(afterSeam.deferredAdvance).toBeUndefined();
    expect(afterSeam.stageVisitOrder ?? []).toContain("plan");

    const audit = await readAudit(root, pipelineId);
    expect(audit).toContain("deferred_advance_recorded");
    expect(audit).toContain("owner_wake_skipped");
    expect(audit).toContain("reason=dedup");
    expect(audit).toContain("deferred_advance_retried");
    expect(audit.indexOf("deferred_advance_recorded")).toBeLessThan(audit.indexOf("deferred_advance_retried"));
    seam.cleanup();
  });

  it("plan-stage variant (DR-2-1): clarify/plan sharing one agent file completes plan→design-review", async () => {
    const { config, root } = makeConfig({ sharedPlanAgent: true });
    await initAuditLog(config);
    const pipelineId = "pipe-260-plan-variant";
    const meta = makeTestMeta({
      currentStage: "plan",
      pipelineId,
      requirementDoc: "docs/design/260_Feat.md",
      activeSpawns: {
        plan: { agentName: "feat-design-plan-agent", agentId: "agent-plan-1", startedAt: Date.now() },
      },
    });
    const ctx = createMockCtx(meta);
    (globalThis as Record<symbol, unknown>)[Symbol.for("pi-subagents:manager")] =
      makeRealisticManagerRegistry({ "agent-plan-1": "running" });
    const seam = installSeam(config, ctx);
    // Plan verify PASS while its executor is live → deferral with fromStage=plan.
    const passResult = { structuredResult: { failures: [] }, ruleMissing: [], verifyResult: null };
    const verdict = await applyVerifyPass(
      { session: ctx.session, config, ui: ctx.ui } as never,
      meta,
      "plan",
      "design-review",
      passResult,
      { method: "rule", handleTerminal: false, returnResult: true, ui: createPipelineUI(config) },
    );
    expect(verdict.success).toBe(false);
    const afterSettle = ctx.session.getMeta()!;
    expect(afterSettle.currentStage).toBe("plan");
    expect(afterSettle.deferredAdvance).toMatchObject({
      fromStage: "plan",
      entry: "apply_verify_pass",
    });

    registerStarted("feat-design-plan-agent", "agent-plan-1", "clarify", pipelineId);
    registerTerminal("feat-design-plan-agent", "agent-plan-1", "terminal", "completed", "clarify", pipelineId);
    await sweepLastSeam(seam);
    const afterSeam = ctx.session.getMeta()!;

    expect(afterSeam.currentStage).toBe("design-review");
    expect(afterSeam.deferredAdvance).toBeUndefined();
    const audit = await readAudit(root, pipelineId);
    expect(audit).toContain("deferred_advance_retried");
    seam.cleanup();
  });
});

describe("260 Phase 5: incident 12-23 (chat-turn flag leak + FAIL report)", () => {
  it("chat-turn settle clears the leaked flag; next trusted-wake settle consumes the FAIL report and opens the manual menu", async () => {
    const { config, root, planDoc } = makeConfig({ manualDesignReview: true });
    await initAuditLog(config);
    const pipelineId = "pipe-260-12-23";
    const planHash = computeHash(fs.readFileSync(planDoc, "utf-8"));
    const opId = "op-260-12-23";
    fs.writeFileSync(
      deriveReportPath(planDoc, 1),
      reviewReportContent({
        pipelineId,
        planDoc,
        round: 1,
        operationId: opId,
        inputHash: planHash,
        verdict: "FAIL",
        issues: ["Missing rollback plan for the migration phase"],
      }),
      "utf-8",
    );

    const base = createInitialState(planDoc, "menu", planHash, "/x/owner.json", { pipelineId });
    const meta = makeTestMeta({
      currentStage: "design-review",
      pipelineId,
      requirementDoc: "docs/design/260_Feat.md",
      stageStartTime: 1000,
      advancedThisTurn: true,
      designReview: {
        ...base,
        phase: "review_running",
        operation: {
          operationId: opId,
          kind: "review",
          stageVisitId: 1000,
          attempt: 1,
          dispatchState: "dispatched",
          agentId: "agent-review-1",
          inputHash: planHash,
          round: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      },
      loopCycleCount: 0,
    });
    const ctx = createMockCtx(meta, { sessionFile: "/x/owner.json", sessionName: "owner" });
    let selectCalls = 0;
    ctx.ui.select = async () => {
      selectCalls += 1;
      return undefined;
    };
    (ctx._ctx.sessionManager as any).getBranch = () => [
      { type: "message", message: { role: "user", content: "chat turn" } },
    ];

    // Chat-turn settle: hits the chat gate and clears the leaked flags.
    await createAgentSettled(config).handler(ctx as never);
    expect(ctx.session.getMeta()!.advancedThisTurn).toBeUndefined();
    expect(ctx.session.getMeta()!.designReview?.phase).toBe("review_running");
    expect(selectCalls).toBe(0);

    // Next settle via trusted wake consumes the ready FAIL report → decision + menu.
    const wakeRun = {
      binding: {
        runId: "run-260-12-23",
        pipelineId,
        ownerSessionFile: "/x/owner.json",
        stage: "design-review" as const,
        stageVisitId: 1000,
        operationId: opId,
        agentId: "agent-review-1",
      },
      status: "completed" as const,
      recovery: "none" as const,
      consecutiveFailures: 0,
      terminalConsumed: false,
      pendingWakeId: "wake-260-12-23",
    };
    ctx.session.updateMeta({ stageExecutorRun: wakeRun });
    (ctx._ctx.sessionManager as any).getBranch = () => [
      { type: "message", message: { role: "user", content: "pi-pipeline:owner-wake wake-260-12-23" } },
    ];
    await createAgentSettled(config).handler(ctx as never);

    const after = ctx.session.getMeta()!;
    expect(after.designReview?.decision).toBeDefined();
    expect(selectCalls).toBeGreaterThan(0);
    const audit = await readAudit(root, pipelineId);
    expect(audit).toContain("decision_pending_created");
    expect(audit).not.toContain("hook_skip_after_manual_advance");
  });

  it("review→fix routing debt is repaid at the terminal seam after a chat-turn leak (no swallow)", async () => {
    const { config, root } = makeConfig();
    await initAuditLog(config);
    const pipelineId = "pipe-260-review-fix";
    const visitStart = Date.now();
    const meta = makeTestMeta({
      currentStage: "review",
      pipelineId,
      requirementDoc: "docs/design/260_Feat.md",
      stageStartTime: visitStart,
      advancedThisTurn: true,
      reviewPendingFail: { stageStartTime: visitStart, declaredAt: visitStart },
    });
    const ctx = createMockCtx(meta);
    (ctx._ctx.sessionManager as any).getBranch = () => [
      { type: "message", message: { role: "user", content: "chat turn" } },
    ];

    // Chat-turn settle: the leak is cleared, the debt survives (chat gate).
    await createAgentSettled(config).handler(ctx as never);
    expect(ctx.session.getMeta()!.advancedThisTurn).toBeUndefined();
    expect(ctx.session.getMeta()!.reviewPendingFail).toBeDefined();

    // Terminal seam repays reviewPendingFail (default shared fixture: test-agent).
    const seam = installSeam(config, ctx);
    registerStarted("test-agent", "agent-review-term", "review", pipelineId);
    registerTerminal("test-agent", "agent-review-term", "terminal", "completed", "review", pipelineId);
    await seam.lastSeamPromise();

    const after = ctx.session.getMeta()!;
    expect(after.currentStage).toBe("fix");
    expect(after.reviewPendingFail).toBeUndefined();
    expect(seam.audits.some((a) => a.event === "review_pending_fail_routed_at_terminal")).toBe(true);
    const audit = await readAudit(root, pipelineId);
    expect(audit).toContain("review_auto_route_fix");
    seam.cleanup();
  });
});
