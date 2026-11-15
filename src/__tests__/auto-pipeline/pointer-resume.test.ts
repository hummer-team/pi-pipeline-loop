/**
 * 233 Phase 4 (D6/D7/D10/D11/DR-2-1): the sidecar pointer decides RESUME vs
 * NEW inside `startPendingDoc`.
 *
 * Cases (plan §Phase 4 pointer-resume 单元测试目标):
 * 1. resumable pointer run ⇒ resumePipeline 1, startNewPipeline 0,
 *    `pipeline_resumed{reason:"pipeline_resume_auto"}`, the three sidecar
 *    bookkeeping facts, and the budget riding the SAME resume commit
 *    (`buildAutoJobMeta` called exactly once; `autoJob` appears in NO other
 *    `updateMeta` patch — CR-1-2, Plan Phase 4 pointer-resume unit-test goal 1);
 * 2. idempotence: a second run finds the running doc (read-only refusal);
 * 3. pointer run `completed` ⇒ `pointer_run_not_resumable:stage_not_resumable`,
 *    no rebuild;
 * 4. no pointer ⇒ the existing new-start path (zero drift);
 * 5. unreadable pointer meta ⇒ fallback new start + `pointer_unreadable`;
 * 6. a foreign job holding the lock ⇒ `pointer_run_not_resumable:run_active`;
 * 7. a LIVE executor on the pointer run ⇒ `run_not_interrupted`, no rebuild;
 * 8. derived budget exhausted ⇒ the resume succeeds, bookkeeping lands, and
 *    the design-review entry freezes PRE-DISPATCH (the resume-side
 *    `dispatchAfterResume` freeze transaction — the observable frozen row is
 *    `design_review_coordinator_dispatch{trigger:"dispatch_after_resume"}`,
 *    the key the resume side actually writes, §1.1).
 *
 * NOT covered: multi-doc relays (Phase 6) and real subagent spawn (harness
 * stubs only).
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, mock } from "bun:test";
import * as fsSync from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as pipelineStartReal from "../../commands/pipeline-start";
import * as introspectReal from "../../utils/subagents-introspect";
import * as overlayReal from "../../core/auto-pipeline/config-overlay";
import * as coordinatorReal from "../../core/design-review/coordinator";
import * as pipelineAutoMenuReal from "../../commands/pipeline-auto-menu";
import type { CoordinatorContext, CoordinatorResult } from "../../core/design-review/coordinator";
import { startAutoJob } from "../../commands/pipeline-auto";
import { resolvePipelineConfig } from "../../core/json-config-loader";
import type { PipelineJsonConfig } from "../../types";
import {
  __resetAutoJobLockForTests,
} from "../../core/auto-pipeline/config-overlay";
import { __resetFinalizeStateForTests } from "../../core/auto-pipeline/finalize";
import { createJobState, writeJobState, readJobState } from "../../core/auto-pipeline/job-state";
import { hashJobBytes } from "../../core/auto-pipeline/job-schema";
import {
  __setSafeWriteAuditLogOverride,
  initAuditLog,
  __resetAuditDirPath,
  setAuditPipelineContext,
} from "../../utils/auditLog";
import { clearAllDecisionTimers } from "../../core/flow-state";
import { getFlowState } from "../../core/flow-state";
import { auditLogFileFor, makeTestConfig } from "../helpers";
import type { PipelineConfig, SessionMeta } from "../../types";

// ─── seams (captured BEFORE mock.module) ─────────────────────────────────────

const REAL_START_NEW = pipelineStartReal.startNewPipeline;
const REAL_PROBE = introspectReal.probeAgentState;
const REAL_ACTIVE_JOB_ID = overlayReal.getActiveJobId;
const REAL_COORDINATOR = coordinatorReal.coordinateDesignReview;
const REAL_BUILD_AUTO_JOB_META = pipelineAutoMenuReal.buildAutoJobMeta;

let startNewCalls = 0;
let buildAutoJobMetaCalls = 0;
let captureStartOnly: boolean;
let probeOverride: ((agentId: string) => "live" | "settled" | "unknown") | null = null;
let foreignLockId: string | null = null; // when set, getActiveJobId reports this id
let coordinatorSamples: Array<{ autoJobRounds: number | undefined; stage: string | undefined }> = [];

mock.module("../../commands/pipeline-start", () => ({
  ...pipelineStartReal,
  startNewPipeline: (
    ctx: unknown,
    config: unknown,
    ui: unknown,
    file: string,
    startStage: never,
    existingMeta: unknown,
    forwardArgs: unknown,
    startedBy: unknown,
    entryAuth: unknown,
  ) => {
    startNewCalls++;
    if (captureStartOnly) {
      return Promise.resolve({
        success: true,
        pipelineId: "pipe-233-new-start",
        currentStage: startStage,
        clarifyAdvancePending: true as const,
      });
    }
    return REAL_START_NEW(
      ctx as never, config as never, ui as never, file, startStage,
      existingMeta as never, forwardArgs as never, startedBy as never, entryAuth as never,
    );
  },
}));

mock.module("../../utils/subagents-introspect", () => ({
  ...introspectReal,
  probeAgentState: (agentId: string) =>
    probeOverride ? probeOverride(agentId) : REAL_PROBE(agentId),
}));

mock.module("../../core/auto-pipeline/config-overlay", () => ({
  ...overlayReal,
  getActiveJobId: () => (foreignLockId !== null ? foreignLockId : REAL_ACTIVE_JOB_ID()),
}));

mock.module("../../core/design-review/coordinator", () => ({
  ...coordinatorReal,
  coordinateDesignReview: (
    ctx: CoordinatorContext,
    meta: SessionMeta,
    trigger: "advance" | "settle" | "handoff" | "verify",
  ): Promise<CoordinatorResult> => {
    coordinatorSamples.push({
      autoJobRounds: meta.autoJob?.designReviewRounds,
      stage: meta.currentStage,
    });
    return REAL_COORDINATOR(ctx, meta, trigger);
  },
}));

// CR-1-2: count `buildAutoJobMeta` constructions — the budget builder must run
// EXACTLY once for the pointer-resume commit (never for a second write point).
mock.module("../../commands/pipeline-auto-menu", () => ({
  ...pipelineAutoMenuReal,
  buildAutoJobMeta: (input: Parameters<typeof REAL_BUILD_AUTO_JOB_META>[0]) => {
    buildAutoJobMetaCalls++;
    return REAL_BUILD_AUTO_JOB_META(input);
  },
}));

afterAll(() => {
  mock.module("../../commands/pipeline-start", () => ({
    ...pipelineStartReal,
    startNewPipeline: REAL_START_NEW,
  }));
  mock.module("../../utils/subagents-introspect", () => ({
    ...introspectReal,
    probeAgentState: REAL_PROBE,
  }));
  mock.module("../../core/auto-pipeline/config-overlay", () => ({
    ...overlayReal,
    getActiveJobId: REAL_ACTIVE_JOB_ID,
  }));
  mock.module("../../core/design-review/coordinator", () => ({
    ...coordinatorReal,
    coordinateDesignReview: REAL_COORDINATOR,
  }));
  mock.module("../../commands/pipeline-auto-menu", () => ({
    ...pipelineAutoMenuReal,
    buildAutoJobMeta: REAL_BUILD_AUTO_JOB_META,
  }));
});

// ─── fixtures ────────────────────────────────────────────────────────────────

const DOC = "docs/design/233_P.md";
const REQ_BASE = "233_P";
const JOB_ID = "alpha_loop";
const POINTER_ID = "pipe-pointer-001";

interface AuditRow {
  event: string;
  message?: Record<string, string | boolean>;
}

let ROOT = "";
let config: PipelineConfig;
let audits: AuditRow[];

async function writeRunnerFixtures(opts: {
  reports: number[];
  docStartStage?: string;
  freezeExtra?: string[];
}): Promise<string> {
  const docsDir = path.join(ROOT, "docs", "design");
  await fsp.mkdir(docsDir, { recursive: true });
  await fsp.writeFile(path.join(docsDir, `${REQ_BASE}.md`), `# ${REQ_BASE}\n`, "utf-8");
  await fsp.writeFile(path.join(docsDir, `${REQ_BASE}_Plan.md`), "# plan\n", "utf-8");
  for (const n of opts.reports) {
    await fsp.writeFile(
      path.join(docsDir, `Design_Review_${n}_${REQ_BASE}_Design.md`),
      "# report\n",
      "utf-8",
    );
  }
  const agentsDir = path.join(ROOT, ".pi", "agents");
  fsSync.mkdirSync(agentsDir, { recursive: true });
  const srcRoot = path.resolve(__dirname, "..", "..", "..");
  for (const name of [
    "feat-design-plan-agent",
    "design-review-agent",
    "develop-agent",
    "code-review-agent",
    "code-review-withfix-agent",
  ]) {
    fsSync.copyFileSync(
      path.join(srcRoot, "src", "template", "agents", `${name}.md`),
      path.join(agentsDir, `${name}.md`),
    );
  }
  const jobYaml = [
    "version: 1",
    "enabled: true",
    "tier: rule",
    "docs:",
    "  list:",
    `    - doc: ${DOC}`,
    `      startStage: ${opts.docStartStage ?? "clarify"}`,
    ...(opts.freezeExtra ?? []),
    "chain:",
    "  newSession: false",
  ].join("\n");
  const jobPath = path.join(ROOT, "docs", "jobs", `${JOB_ID}.yaml`);
  fsSync.mkdirSync(path.dirname(jobPath), { recursive: true });
  fsSync.writeFileSync(jobPath, jobYaml, "utf-8");
  const template = JSON.parse(
    fsSync.readFileSync(path.join(srcRoot, "src", "template", "pipeline_loop.json"), "utf8"),
  ) as PipelineJsonConfig;
  const json: PipelineJsonConfig = { ...structuredClone(template), projectRoot: ROOT };
  const jsonPath = path.join(ROOT, ".pi", "pipeline_loop.json");
  fsSync.mkdirSync(path.dirname(jsonPath), { recursive: true });
  fsSync.writeFileSync(jsonPath, JSON.stringify(json, null, 2), "utf8");
  const resolved = resolvePipelineConfig(json);
  for (const stageConfig of Object.values(resolved.stages)) {
    if (stageConfig) delete (stageConfig as { verify?: unknown }).verify;
  }
  config = { ...resolved, configSourcePath: jsonPath } as PipelineConfig;
  return path.join(ROOT, "docs", "jobs", `${JOB_ID}.yaml`);
}

async function seedSidecar(jobYamlPath: string, pointerId?: string): Promise<void> {
  const raw = await fsp.readFile(jobYamlPath, "utf-8");
  const base = createJobState({
    jobId: JOB_ID,
    jobPath: `docs/jobs/${JOB_ID}.yaml`,
    jobHash: hashJobBytes(raw),
    docs: [{ doc: DOC }],
  });
  const docs = [{ ...base.docs[0]!, ...(pointerId ? { pipelineId: pointerId } : {}) }];
  await writeJobState(ROOT, {
    ...base,
    docs: docs as never,
    status: "running",
    counters: { ...base.counters, designReviewRounds: {} },
  } as never);
}

async function writeDiskMeta(meta: Partial<SessionMeta>): Promise<void> {
  const dir = path.join(ROOT, ".pi", "audit", POINTER_ID);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(
    path.join(dir, "meta.json"),
    JSON.stringify({ pipelineId: POINTER_ID, loopCount: 0, maxLoops: 3, ...meta }),
    "utf-8",
  );
}

function makeRunnerCtx() {
  let meta: SessionMeta | undefined;
  // CR-1-2: every `updateMeta` patch is recorded so the test can assert the
  // budget rides ONLY the resume commit (no second write point).
  const metaPatches: Array<Partial<SessionMeta>> = [];
  const ctx = {
    session: {
      getMeta: () => meta,
      updateMeta: (patch: Partial<SessionMeta>) => {
        metaPatches.push(patch);
        meta = { ...(meta ?? ({} as SessionMeta)), ...patch } as SessionMeta;
        return meta;
      },
      updateMetaVerified: (patch: Partial<SessionMeta>, expected: unknown) => {
        // The coordinator's operation commits need a strict-capable surface;
        // a healthy store always persists.
        void expected;
        meta = { ...(meta ?? ({} as SessionMeta)), ...patch } as SessionMeta;
        return { status: "persisted", meta } as never;
      },
    },
    ui: { notify: () => {}, select: async () => undefined },
    pi: { sendUserMessage: () => {} },
    // The coordinator's spawn test hook.
    spawnOverride: async () => ({
      spawned: true,
      fallback: false,
      deferred: false,
      agentId: "agent-233-pointer",
      dispatchOutcome: "spawned_id" as const,
    }),
  };
  return { ctx, meta: () => meta, metaPatches };
}

beforeEach(async () => {
  ROOT = fsSync.mkdtempSync(path.join(os.tmpdir(), "pi-233-pointer-"));
  audits = [];
  startNewCalls = 0;
  buildAutoJobMetaCalls = 0;
  captureStartOnly = false;
  probeOverride = null;
  foreignLockId = null;
  coordinatorSamples = [];
  __resetAutoJobLockForTests();
  __resetFinalizeStateForTests();
  config = makeTestConfig({ projectRoot: ROOT });
  await initAuditLog(config);
  __setSafeWriteAuditLogOverride(async (event, message) => {
    audits.push({ event, message: (message ?? {}) as Record<string, string | boolean> });
  });
});

afterEach(async () => {
  __setSafeWriteAuditLogOverride(null);
  __resetAuditDirPath();
  setAuditPipelineContext(null);
  clearAllDecisionTimers();
  __resetAutoJobLockForTests();
  __resetFinalizeStateForTests();
  await fsp.rm(ROOT, { recursive: true, force: true });
  ROOT = "";
});

// (The foreign-lock override is set directly by case 6 before the runner
// acquires its own lock — see `foreignLockId` above.)

function countAudits(event: string, match?: (m: Record<string, unknown>) => boolean): AuditRow[] {
  return audits.filter((a) => a.event === event && (!match || match(a.message ?? {})));
}

async function readStageAudits(pipelineId: string): Promise<Array<Record<string, unknown>>> {
  try {
    const file = auditLogFileFor(path.join(ROOT, ".pi", "audit"), pipelineId);
    const text = await fsp.readFile(file, "utf-8");
    return text
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((line) => {
        const message: Record<string, unknown> = {};
        for (const part of line.split(" | ").slice(1)) {
          const eq = part.indexOf("=");
          if (eq > 0) message[part.slice(0, eq)] = part.slice(eq + 1);
        }
        return message;
      });
  } catch {
    return [];
  }
}

// ─── cases ───────────────────────────────────────────────────────────────────

describe("233 Phase 4 — pointer resume", () => {
  it("1. resumable pointer ⇒ resume (1) not new start (0), bookkeeping + budget in the same commit", async () => {
    const jobYamlPath = await writeRunnerFixtures({ reports: [1, 2] });
    await seedSidecar(jobYamlPath, POINTER_ID);
    await writeDiskMeta({
      currentStage: "design-review",
      flowState: "aborted",
      terminateReason: "session_quit",
      requirementDoc: DOC,
    });
    const { ctx, meta, metaPatches } = makeRunnerCtx();
    captureStartOnly = true; // count (never run) the new-start path

    const result = await startAutoJob({ config, ctx: ctx as never, jobId: JOB_ID });

    expect(result.success).toBe(true);
    // R3 hard assertions: the pointer run was RESUMED, never rebuilt.
    expect(startNewCalls).toBe(0);
    const resumedRows = (await readStageAudits(POINTER_ID)).filter(
      (m) => String(m.reason) === "pipeline_resume_auto",
    );
    expect(resumedRows.length).toBe(1);
    // The three sidecar bookkeeping facts.
    const state = readJobState(ROOT, JOB_ID)!;
    expect(state.docs[0]!.status).toBe("running");
    expect(state.docIndex).toBe(0);
    expect(state.docs[0]!.pipelineId).toBe(POINTER_ID);
    // Budget in the SAME resume commit (derived: sidecar 0, disk [1,2] ⇒ 2).
    expect(meta()?.autoJob?.designReviewRounds).toBe(2);
    // CR-1-2 (Plan Phase 4 pointer-resume unit-test goal 1): behavioral pins
    // for the §2.1 same-commit contract — the budget is CONSTRUCTED exactly
    // once and rides ONLY the resume commit (no second write point).
    expect(buildAutoJobMetaCalls).toBe(1);
    const patchesWithAutoJob = metaPatches.filter((p) => p.autoJob !== undefined);
    expect(patchesWithAutoJob.length).toBe(1);
    // The single autoJob patch IS the resume commit: it carries the pointer
    // run's pipelineId plus the freshly authorized design-review domain.
    const resumePatch = patchesWithAutoJob[0]!;
    expect(resumePatch.pipelineId).toBe(POINTER_ID);
    expect(resumePatch.designReview).toBeDefined();
    expect(resumePatch.autoJob!.designReviewRounds).toBe(2);
  });

  it("2. idempotent: a second run finds the running doc and refuses read-only", async () => {
    const jobYamlPath = await writeRunnerFixtures({ reports: [1] });
    await seedSidecar(jobYamlPath, POINTER_ID);
    await writeDiskMeta({
      currentStage: "develop",
      flowState: "aborted",
      requirementDoc: DOC,
    });
    const { ctx } = makeRunnerCtx();
    captureStartOnly = true;

    await startAutoJob({ config, ctx: ctx as never, jobId: JOB_ID });
    const resumedAfterFirst = (await readStageAudits(POINTER_ID)).filter(
      (m) => String(m.reason) === "pipeline_resume_auto",
    ).length;
    const result = await startAutoJob({ config, ctx: ctx as never, jobId: JOB_ID });

    expect(result.success).toBe(true);
    // Both read-only refusal shapes carry the same honest core: NOTHING was
    // started (stalled wording names /pipeline-resume).
    expect(result.message).toContain("nothing was started");
    expect(startNewCalls).toBe(0);
    expect(
      (await readStageAudits(POINTER_ID)).filter(
        (m) => String(m.reason) === "pipeline_resume_auto",
      ).length,
    ).toBe(resumedAfterFirst);
  });

  it("3. pointer run completed ⇒ explicit failure, no rebuild", async () => {
    const jobYamlPath = await writeRunnerFixtures({ reports: [] });
    await seedSidecar(jobYamlPath, POINTER_ID);
    await writeDiskMeta({ currentStage: "completed", flowState: "running" });
    const { ctx } = makeRunnerCtx();
    captureStartOnly = true;

    await startAutoJob({ config, ctx: ctx as never, jobId: JOB_ID });

    expect(startNewCalls).toBe(0);
    const state = readJobState(ROOT, JOB_ID)!;
    expect(state.docs[0]!.status).toBe("failed");
    expect(state.docs[0]!.failReason).toContain("pointer_run_not_resumable:stage_not_resumable");
    expect(state.docs[0]!.failReason).toContain("cannot be resumed");
  });

  it("4. no pointer ⇒ the existing new-start path (zero drift)", async () => {
    const jobYamlPath = await writeRunnerFixtures({ reports: [] });
    await seedSidecar(jobYamlPath); // no pipelineId
    const { ctx } = makeRunnerCtx();
    captureStartOnly = true;

    const result = await startAutoJob({ config, ctx: ctx as never, jobId: JOB_ID });

    expect(result.success).toBe(true);
    expect(startNewCalls).toBe(1);
    expect(countAudits("pipeline_resumed").length).toBe(0);
    // Bookkeeping still advanced (the shared transaction).
    const state = readJobState(ROOT, JOB_ID)!;
    expect(state.docs[0]!.status).toBe("running");
    expect(state.docIndex).toBe(0);
  });

  it("5. unreadable pointer meta ⇒ fallback new start + pointer_unreadable audit", async () => {
    const jobYamlPath = await writeRunnerFixtures({ reports: [] });
    await seedSidecar(jobYamlPath, "pipe-gone-233"); // pointer with NO disk meta
    const { ctx } = makeRunnerCtx();
    captureStartOnly = true;

    const result = await startAutoJob({ config, ctx: ctx as never, jobId: JOB_ID });

    expect(result.success).toBe(true);
    expect(startNewCalls).toBe(1);
    const unreadable = countAudits(
      "pipeline_auto_decision",
      (m) => m.gate === "pointer_unreadable" && m.choice === "fallback_new_start",
    );
    expect(unreadable.length).toBe(1);
  });

  it("6. a foreign job holds the lock ⇒ pointer_run_not_resumable:run_active", async () => {
    const jobYamlPath = await writeRunnerFixtures({ reports: [] });
    await seedSidecar(jobYamlPath, POINTER_ID);
    await writeDiskMeta({ currentStage: "develop", flowState: "aborted", requirementDoc: DOC });
    const { ctx } = makeRunnerCtx();
    captureStartOnly = true;
    // The runner's own B6 check passes (isAutoJobActive is still false when it
    // runs); by the time the pointer judgment reads the lock the runner holds
    // it — the override makes the held lock belong to a FOREIGN job.
    foreignLockId = "foreign-job-233";

    await startAutoJob({ config, ctx: ctx as never, jobId: JOB_ID });

    expect(startNewCalls).toBe(0);
    const state = readJobState(ROOT, JOB_ID)!;
    expect(state.docs[0]!.status).toBe("failed");
    expect(state.docs[0]!.failReason).toContain("pointer_run_not_resumable:run_active");
    expect(countAudits("pipeline_resumed").length).toBe(0);
  });

  it("7. a LIVE executor on the pointer run ⇒ run_not_interrupted, no rebuild", async () => {
    const jobYamlPath = await writeRunnerFixtures({ reports: [] });
    await seedSidecar(jobYamlPath, POINTER_ID);
    await writeDiskMeta({
      currentStage: "develop",
      flowState: "running",
      requirementDoc: DOC,
      activeSpawns: {
        develop: { agentName: "develop-agent", agentId: "agent-live-pointer", startedAt: Date.now(), source: "rpc" },
      },
    });
    probeOverride = () => "live";
    const { ctx } = makeRunnerCtx();
    captureStartOnly = true;

    await startAutoJob({ config, ctx: ctx as never, jobId: JOB_ID });

    expect(startNewCalls).toBe(0);
    const state = readJobState(ROOT, JOB_ID)!;
    expect(state.docs[0]!.status).toBe("failed");
    expect(state.docs[0]!.failReason).toContain("pointer_run_not_resumable:run_not_interrupted");
  });

  it("8. derived budget exhausted ⇒ resume succeeds, entry freezes pre-dispatch", async () => {
    const jobYamlPath = await writeRunnerFixtures({
      reports: [1, 2, 3, 4, 5],
      docStartStage: "design-review",
      // The `await-human` exhaustion arm parks the frozen pipeline WITHOUT
      // finalizing the job — the freeze stays observable (flowState/blockedReason)
      // and the runner's release cleanup never erases it.
      freezeExtra: ["onExhausted:", "  designReview: await-human"],
    });
    await seedSidecar(jobYamlPath, POINTER_ID);
    await writeDiskMeta({
      currentStage: "design-review",
      flowState: "aborted",
      terminateReason: "session_quit",
      requirementDoc: DOC,
    });
    const { ctx, meta } = makeRunnerCtx();

    const result = await startAutoJob({ config, ctx: ctx as never, jobId: JOB_ID });

    // The RESUME itself succeeded (the freeze is NOT a resume failure).
    expect(startNewCalls).toBe(0);
    const resumedRows = (await readStageAudits(POINTER_ID)).filter(
      (m) => String(m.reason) === "pipeline_resume_auto",
    );
    expect(resumedRows.length).toBe(1);
    const state = readJobState(ROOT, JOB_ID)!;
    expect(state.docs[0]!.status).toBe("running");
    expect(state.docIndex).toBe(0);
    expect(state.docs[0]!.pipelineId).toBe(POINTER_ID);

    // Dispatch side: zero routed dispatch; the coordinator froze BEFORE it.
    expect(
      countAudits(
        "design_review_coordinator_dispatch",
        (m) => m.action === "routed",
      ).length,
    ).toBe(0);
    const budgetRows = countAudits(
      "design_review_coordinator",
      (m) => m.action === "auto_round_budget_exceeded_before_review",
    );
    expect(budgetRows.length).toBe(1);
    expect(budgetRows[0]!.message?.round).toBe("6");
    expect(budgetRows[0]!.message?.designReviewRounds).toBe("5");
    expect(budgetRows[0]!.message?.maxRounds).toBe("3");
    // The resume-side frozen row (dispatchAfterResume — §1.1's resume-side key).
    expect(
      countAudits(
        "design_review_coordinator_dispatch",
        (m) => m.trigger === "dispatch_after_resume" && m.action === "frozen",
      ).length,
    ).toBe(1);

    // Freeze side: a REAL blocked state, and the budget was visible to the
    // coordinator AT dispatch time (sampled by the coordinator seam).
    expect(meta()?.autoJob?.designReviewRounds).toBe(5);
    expect(coordinatorSamples.length).toBeGreaterThan(0);
    expect(coordinatorSamples[0]!.autoJobRounds).toBe(5);
    expect(getFlowState(meta()!)).toBe("blocked");
    expect(meta()?.blockedReason).toBe("design_review_budget_exhausted");
    expect(
      countAudits(
        "pipeline_blocked",
        (m) => m.stage === "design-review" && m.reason === "design_review_budget_exhausted",
      ).length,
    ).toBe(1);
  });

  it("8b. contrast maxRounds 6 ⇒ normal dispatch, no freeze", async () => {
    // The v1 yaml exposes designReview.maxRounds — a raised budget resumes
    // and dispatches normally.
    const docsDir = path.join(ROOT, "docs", "design");
    await fsp.mkdir(docsDir, { recursive: true });
    await fsp.writeFile(path.join(docsDir, `${REQ_BASE}.md`), "# req\n", "utf-8");
    await fsp.writeFile(path.join(docsDir, `${REQ_BASE}_Plan.md`), "# plan\n", "utf-8");
    for (const n of [1, 2, 3, 4, 5]) {
      await fsp.writeFile(
        path.join(docsDir, `Design_Review_${n}_${REQ_BASE}_Design.md`),
        "# r\n",
        "utf-8",
      );
    }
    const agentsDir = path.join(ROOT, ".pi", "agents");
    fsSync.mkdirSync(agentsDir, { recursive: true });
    const srcRoot = path.resolve(__dirname, "..", "..", "..");
    for (const name of ["feat-design-plan-agent", "design-review-agent", "develop-agent", "code-review-agent", "code-review-withfix-agent"]) {
      fsSync.copyFileSync(path.join(srcRoot, "src", "template", "agents", `${name}.md`), path.join(agentsDir, `${name}.md`));
    }
    const jobYaml = [
      "version: 1",
      "enabled: true",
      "tier: rule",
      "docs:",
      "  list:",
      `    - doc: ${DOC}`,
      "      startStage: design-review",
      "designReview:",
      "  maxRounds: 6",
      "freezePolicy:",
      "  onFreeze: stop-and-report",
      "chain:",
      "  newSession: false",
    ].join("\n");
    const jobPath = path.join(ROOT, "docs", "jobs", `${JOB_ID}.yaml`);
    fsSync.mkdirSync(path.dirname(jobPath), { recursive: true });
    fsSync.writeFileSync(jobPath, jobYaml, "utf-8");
    const template = JSON.parse(
      fsSync.readFileSync(path.join(srcRoot, "src", "template", "pipeline_loop.json"), "utf8"),
    ) as PipelineJsonConfig;
    const json: PipelineJsonConfig = { ...structuredClone(template), projectRoot: ROOT };
    const jsonPath = path.join(ROOT, ".pi", "pipeline_loop.json");
    fsSync.mkdirSync(path.dirname(jsonPath), { recursive: true });
    fsSync.writeFileSync(jsonPath, JSON.stringify(json, null, 2), "utf8");
    const resolved = resolvePipelineConfig(json);
    for (const stageConfig of Object.values(resolved.stages)) {
      if (stageConfig) delete (stageConfig as { verify?: unknown }).verify;
    }
    config = { ...resolved, configSourcePath: jsonPath } as PipelineConfig;
    const raw = await fsp.readFile(jobPath, "utf-8");
    const base = createJobState({
      jobId: JOB_ID,
      jobPath: `docs/jobs/${JOB_ID}.yaml`,
      jobHash: hashJobBytes(raw),
      docs: [{ doc: DOC }],
    });
    await writeJobState(ROOT, {
      ...base,
      docs: [{ ...base.docs[0]!, pipelineId: POINTER_ID }] as never,
      status: "running",
      counters: { ...base.counters, designReviewRounds: {} },
    } as never);
    await writeDiskMeta({
      currentStage: "design-review",
      flowState: "aborted",
      terminateReason: "session_quit",
      requirementDoc: DOC,
    });
    const { ctx, meta } = makeRunnerCtx();

    const result = await startAutoJob({ config, ctx: ctx as never, jobId: JOB_ID });

    expect(result.success).toBe(true);
    expect(startNewCalls).toBe(0);
    expect(
      countAudits(
        "design_review_coordinator_dispatch",
        (m) => m.action === "routed",
      ).length,
    ).toBe(1);
    expect(
      countAudits(
        "design_review_coordinator",
        (m) => m.action === "auto_round_budget_exceeded_before_review",
      ).length,
    ).toBe(0);
    expect(getFlowState(meta()!)).toBe("running");
    expect(countAudits("pipeline_blocked").length).toBe(0);
  });
});
