/**
 * 233 Phase 2 (R2/D4/D8/D12, DR-2-1/DR-2-2/DR-3-1): a design-review START
 * builds the authorisation domain, commits it in the SAME updateMeta as the
 * start (budget included), and dispatches exactly once from the committed
 * meta — with the coordinator's frozen outcome turned into a REAL freeze by
 * the start unit's own `freezeAndPrompt` transaction.
 *
 * Cases (plan §Phase 2 单元测试目标):
 * 1. auto channel — explicit `autoJobId` ⇒ no `tui_unavailable`, round =
 *    disk max + 1, ONE commit carrying domain AND budget, dispatch sees the
 *    committed budget (pre-dispatch visibility).
 * 2. human host without UI ⇒ explicit refusal (`entry_rejected`, zero write).
 * 3. non-design-review start ⇒ the gate is NEVER consulted (zero drift).
 * 4. doc switch ⇒ the domain binds THIS start's doc/plan/pipelineId
 *    (DR-2-2: `newMeta` is the only ownership source; a stale old plan
 *    missing must not fail the start).
 * 5. derived budget exhausted ⇒ start SUCCEEDS and freezes in the same
 *    breath (routed 0 / auto_round_budget_exceeded 1 / frozen 1 / blocked
 *    flowState / domain + budget still present); maxRounds=6 contrast ⇒
 *    normal dispatch, no freeze.
 *
 * NOT covered: real child-session role detection (stubbed via _ctx shape),
 * real subagent spawn (spawnOverride stub).
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, mock } from "bun:test";
import * as fsSync from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as entryAutomationReal from "../../core/design-review/entry-automation";
import { startNewPipeline, RESUME_GATE_SOURCES } from "../../commands/pipeline-start";
import { createPipelineUI } from "../../core/pipeline-ui";
import {
  __setSafeWriteAuditLogOverride,
  initAuditLog,
  __resetAuditDirPath,
  setAuditPipelineContext,
} from "../../utils/auditLog";
import { clearAllDecisionTimers } from "../../core/flow-state";
import { clearStageWatchdog } from "../../core/stage-watchdog";
import { matchCommitExpectation } from "../../core/session-state";
import type { MetaCommitExpectation } from "../../core/session-state";
import type { ReliableMetaCommitResult } from "../../types";
import { makeTestConfig, makeTestMeta, auditLogFileFor } from "../helpers";
import { getFlowState } from "../../core/flow-state";
import type { PipelineConfig, SessionMeta } from "../../types";

// ─── seams ───────────────────────────────────────────────────────────────────

const REAL_DISPATCH_ENTRY = entryAutomationReal.dispatchDesignReviewEntry;
let dispatchEntryCalls: Array<{ metaAutoJob?: unknown; metaStage?: unknown }> = [];

mock.module("../../core/design-review/entry-automation", () => ({
  ...entryAutomationReal,
  dispatchDesignReviewEntry: (
    args: Parameters<typeof REAL_DISPATCH_ENTRY>[0],
  ) => {
    dispatchEntryCalls.push({
      metaAutoJob: (args.meta as SessionMeta).autoJob,
      metaStage: (args.meta as SessionMeta).currentStage,
    });
    return REAL_DISPATCH_ENTRY(args);
  },
}));

afterAll(() => {
  mock.module("../../core/design-review/entry-automation", () => ({
    ...entryAutomationReal,
    dispatchDesignReviewEntry: REAL_DISPATCH_ENTRY,
  }));
});

// ─── audit capture ───────────────────────────────────────────────────────────

interface AuditRec {
  event: string;
  message: Record<string, unknown>;
}
let audits: AuditRec[] = [];

beforeEach(() => {
  audits = [];
  dispatchEntryCalls = [];
  __setSafeWriteAuditLogOverride(async (event, message) => {
    audits.push({ event, message: (message ?? {}) as Record<string, unknown> });
  });
});

afterEach(async () => {
  __setSafeWriteAuditLogOverride(null);
  __resetAuditDirPath();
  // startNewPipeline binds the module-level audit pipeline context
  // (prepareAuditPipelineLog); never leak it into a later test file.
  setAuditPipelineContext(null);
  clearAllDecisionTimers();
  clearStageWatchdog(CURRENT_PIPELINE_ID);
});

// ─── fixtures ────────────────────────────────────────────────────────────────

const CURRENT_PIPELINE_ID = "pipe-233-entry-001";
const AUTO_JOB_ID = "job-233-entry";
const AUTO_JOB_BASE = {
  jobId: AUTO_JOB_ID,
  jobPath: "docs/jobs/alpha.yaml",
  docIndex: 0,
  totalDocs: 1,
};
const REQ_BASE = "233_E";

async function scaffoldDocs(root: string, rounds: number[]): Promise<void> {
  const dir = path.join(root, "docs", "design");
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, `${REQ_BASE}.md`), `# ${REQ_BASE} requirement\n`, "utf-8");
  await fsp.writeFile(path.join(dir, `${REQ_BASE}_Plan.md`), `# ${REQ_BASE} plan\n`, "utf-8");
  for (const n of rounds) {
    await fsp.writeFile(
      path.join(dir, `Design_Review_${n}_${REQ_BASE}_Design.md`),
      `# Round ${n} report\n`,
      "utf-8",
    );
  }
}

function count(event: string): AuditRec[] {
  return audits.filter((a) => a.event === event);
}

function makeCtx(meta: SessionMeta, opts?: { confirm?: boolean }) {
  const updates: Array<Partial<SessionMeta>> = [];
  const notifications: string[] = [];
  let plainCalls = 0;
  let strictCalls = 0;
  const session = {
    getMeta: (): SessionMeta => meta,
    updateMeta: (patch: Partial<SessionMeta>): SessionMeta => {
      plainCalls++;
      updates.push(JSON.parse(JSON.stringify(patch)) as Partial<SessionMeta>);
      Object.assign(meta, patch);
      return meta;
    },
    // Strict-capable adapter surface (the round-budget test pattern): the
    // coordinator's operation commits need a real expectation comparison.
    updateMetaVerified: (
      patch: Partial<SessionMeta>,
      expected: MetaCommitExpectation,
    ): ReliableMetaCommitResult => {
      const conflict = matchCommitExpectation(meta, expected);
      if (conflict) return { status: "conflict", reason: conflict };
      strictCalls++;
      updates.push(JSON.parse(JSON.stringify(patch)) as Partial<SessionMeta>);
      Object.assign(meta, patch);
      return { status: "persisted", meta };
    },
  };
  const ctx: Record<string, unknown> = {
    session,
    ui: {
      notify: (msg: string) => {
        notifications.push(msg);
      },
      setStatus: () => {},
      select: async () => undefined,
      ...(opts?.confirm !== undefined ? { confirm: async () => opts.confirm } : {}),
    },
    _ctx: { sessionManager: { getSessionFile: () => "owner-session-file", getHeader: () => undefined } },
    // The coordinator's spawn test hook (same seam as production harnesses).
    spawnOverride: async () => ({
      spawned: true,
      fallback: false,
      deferred: false,
      agentId: "agent-233-entry",
      dispatchOutcome: "spawned_id" as const,
    }),
  };
  return { ctx, updates, plainCalls: () => plainCalls, strictCalls: () => strictCalls, notifications };
}

describe("233 Phase 2 — design-review start builds the domain (auto channel)", () => {
  let TMP = "";
  let config: PipelineConfig;
  let meta: SessionMeta;

  beforeEach(async () => {
    TMP = fsSync.mkdtempSync(path.join(os.tmpdir(), "pi-233-entry-"));
    await scaffoldDocs(TMP, [1, 2]);
    config = makeTestConfig({ projectRoot: TMP });
    await initAuditLog(config);
    meta = makeTestMeta({ pipelineId: CURRENT_PIPELINE_ID, currentStage: "design-review", flowState: "aborted" });
  });

  afterEach(async () => {
    await fsp.rm(TMP, { recursive: true, force: true });
  });

  it("autoJobId ⇒ success, round = disk max + 1, ONE commit with domain AND budget, dispatch sees the budget", async () => {
    const h = makeCtx(meta);
    const autoJob = {
      ...AUTO_JOB_BASE,
      designReviewMaxRounds: 6,
      designReviewRounds: 2,
      lastCountedDesignReviewRound: 2,
    };

    const result = await startNewPipeline(
      h.ctx as never,
      config,
      createPipelineUI(config),
      `docs/design/${REQ_BASE}.md`,
      "design-review",
      meta,
      undefined,
      "human",
      { autoJobId: AUTO_JOB_ID, autoJob },
    );

    expect(result.success).toBe(true);
    expect(result.currentStage).toBe("design-review");
    // The domain landed and the round came from the disk floor (D2/D12).
    expect(meta.designReview).toBeDefined();
    expect(meta.designReview!.round).toBe(3);
    expect(meta.designReview!.authorizationSource).toBe("auto");
    // Same-commit contract (§2.1): ONE updateMeta carrying BOTH the domain
    // and the auto budget.
    expect(h.plainCalls()).toBe(1);
    const patch = h.updates[0]!;
    expect(patch.designReview).toBeDefined();
    expect(patch.autoJob).toBeDefined();
    expect(patch.autoJob!.designReviewRounds).toBe(2);
    // Pre-dispatch visibility: the dispatch received the committed budget.
    expect(dispatchEntryCalls.length).toBe(1);
    const seenAutoJob = dispatchEntryCalls[0]!.metaAutoJob as { designReviewRounds?: number } | undefined;
    expect(seenAutoJob?.designReviewRounds).toBe(2);
    // The auto channel was used — no TUI mis-read (D8).
    expect(
      count("design_review_authorisation_gate").some((a) => a.message.result === "authorised_auto"),
    ).toBe(true);
    expect(
      count("design_review_authorisation_gate").some((a) => a.message.result === "rejected_no_tui"),
    ).toBe(false);
    // Dispatched exactly once (normal route under a non-exhausted budget).
    const routedRows = count("design_review_coordinator_dispatch").filter(
      (a) => a.message.action === "routed",
    );
    expect(routedRows.length).toBe(1);
    expect(routedRows[0]!.message.trigger).toBe("design_review_start");
  });
});

describe("233 Phase 2 — human start without UI refuses explicitly", () => {
  let TMP = "";
  let config: PipelineConfig;
  let meta: SessionMeta;

  beforeEach(async () => {
    TMP = fsSync.mkdtempSync(path.join(os.tmpdir(), "pi-233-entry-reject-"));
    await scaffoldDocs(TMP, [1]);
    config = makeTestConfig({ projectRoot: TMP });
    await initAuditLog(config);
    meta = makeTestMeta({ pipelineId: CURRENT_PIPELINE_ID, currentStage: "design-review", flowState: "aborted" });
  });

  afterEach(async () => {
    await fsp.rm(TMP, { recursive: true, force: true });
  });

  it("no autoJobId + no ui.confirm ⇒ success:false, zero write, one entry_rejected audit", async () => {
    const h = makeCtx(meta); // no confirm control ⇒ the gate's no-TUI arm

    const result = await startNewPipeline(
      h.ctx as never,
      config,
      createPipelineUI(config),
      `docs/design/${REQ_BASE}.md`,
      "design-review",
      meta,
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain("design-review entry blocked");
    expect(result.error).toContain("Start from plan instead");
    // ZERO write — a refused start never materialises a pipeline.
    expect(h.plainCalls()).toBe(0);
    expect(meta.currentStage).toBe("design-review"); // untouched
    const rejected = count("design_review_authorisation").filter(
      (a) => a.message.action === "entry_rejected",
    );
    expect(rejected.length).toBe(1);
    expect(rejected[0]!.message.startStage).toBe("design-review");
    expect(rejected[0]!.message.source).toBe("pipeline_start");
  });
});

describe("233 Phase 2 — non-design-review starts keep zero drift", () => {
  let TMP = "";
  let config: PipelineConfig;
  let meta: SessionMeta;

  beforeEach(async () => {
    TMP = fsSync.mkdtempSync(path.join(os.tmpdir(), "pi-233-entry-clarify-"));
    await scaffoldDocs(TMP, []);
    config = makeTestConfig({ projectRoot: TMP });
    await initAuditLog(config);
    meta = makeTestMeta({ pipelineId: CURRENT_PIPELINE_ID, currentStage: "design-review", flowState: "aborted" });
  });

  afterEach(async () => {
    await fsp.rm(TMP, { recursive: true, force: true });
  });

  it("startStage clarify ⇒ the authorisation gate is never consulted", async () => {
    const h = makeCtx(meta);
    // Tripwire: no autoJobId, no confirm — a consulted gate would refuse.
    const result = await startNewPipeline(
      h.ctx as never,
      config,
      createPipelineUI(config),
      `docs/design/${REQ_BASE}.md`,
      "clarify",
      meta,
    );

    expect(result.success).toBe(true);
    expect(result.currentStage).toBe("clarify");
    expect(count("design_review_authorisation").length).toBe(0);
    expect(count("design_review_authorisation_gate").length).toBe(0);
    expect(dispatchEntryCalls.length).toBe(0);
  });
});

describe("233 Phase 2 — the domain binds THIS start (DR-2-2)", () => {
  let TMP = "";
  let config: PipelineConfig;

  beforeEach(async () => {
    TMP = fsSync.mkdtempSync(path.join(os.tmpdir(), "pi-233-entry-switch-"));
    // OLD requirement doc exists but its plan does NOT — had the gate consumed
    // the stale meta, it would fail `plan_doc_missing`.
    const dir = path.join(TMP, "docs", "design");
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, "233_OLDREQ.md"), "# old\n", "utf-8");
    // NEW doc: requirement + plan, no reports.
    await scaffoldDocs(TMP, []);
    config = makeTestConfig({ projectRoot: TMP });
    await initAuditLog(config);
  });

  afterEach(async () => {
    await fsp.rm(TMP, { recursive: true, force: true });
  });

  it("start at design-review on a NEW doc ⇒ domain planDoc/pipelineId/requirementDoc all from the new start", async () => {
    const existingMeta = makeTestMeta({
      pipelineId: "pipe-233-old-001",
      currentStage: "design-review",
      requirementDoc: "docs/design/233_OLDREQ.md",
      flowState: "aborted",
      terminateReason: "session_quit",
    });
    const h = makeCtx(existingMeta, { confirm: true });

    const result = await startNewPipeline(
      h.ctx as never,
      config,
      createPipelineUI(config),
      `docs/design/${REQ_BASE}.md`,
      "design-review",
      existingMeta,
    );

    expect(result.success).toBe(true);
    const dr = existingMeta.designReview!;
    expect(dr.planDoc.endsWith(`${REQ_BASE}_Plan.md`)).toBe(true);
    expect(dr.pipelineId).toBe(result.pipelineId);
    expect(dr.pipelineId).not.toBe("pipe-233-old-001");
    expect(dr.requirementDoc).toContain(`${REQ_BASE}.md`);
    // Round 1: the NEW doc has no reports (the old doc's absence is irrelevant).
    expect(dr.round).toBe(1);
    // The stale plan never poisoned the gate.
    expect(
      count("design_review_authorisation_gate").some(
        (a) => String(a.message.result).includes("plan_doc_missing"),
      ),
    ).toBe(false);
  });
});

describe("233 Phase 2 — derived budget freezes at the entry, pre-dispatch (DR-2-1/DR-3-1)", () => {
  let TMP = "";
  let config: PipelineConfig;

  function makeStartMeta(): SessionMeta {
    return makeTestMeta({ pipelineId: CURRENT_PIPELINE_ID, flowState: "aborted" });
  }

  async function runCase(maxRounds: number) {
    TMP = fsSync.mkdtempSync(path.join(os.tmpdir(), "pi-233-entry-freeze-"));
    await scaffoldDocs(TMP, [1, 2, 3, 4, 5]);
    config = makeTestConfig({ projectRoot: TMP });
    await initAuditLog(config);
    const meta = makeStartMeta();
    const h = makeCtx(meta);
    const autoJob = {
      ...AUTO_JOB_BASE,
      designReviewMaxRounds: maxRounds,
      designReviewRounds: 5,
      lastCountedDesignReviewRound: 5,
    };
    const result = await startNewPipeline(
      h.ctx as never,
      config,
      createPipelineUI(config),
      `docs/design/${REQ_BASE}.md`,
      "design-review",
      meta,
      undefined,
      "human",
      { autoJobId: AUTO_JOB_ID, autoJob },
    );
    return { result, meta, h };
  }

  afterEach(async () => {
    await fsp.rm(TMP, { recursive: true, force: true });
    TMP = "";
  });

  it("maxRounds 3 + disk 1..5 ⇒ start success AND a real freeze before dispatch", async () => {
    const { result, meta, h } = await runCase(3);

    // Still a successful START — pipeline built, domain built, budget stamped.
    expect(result.success).toBe(true);
    expect(result.message).toContain("frozen(design_review_budget_exhausted)");
    expect(result.message).toContain("Started at design-review");
    expect(meta.designReview).toBeDefined();
    expect(meta.designReview!.round).toBe(6);
    expect(meta.autoJob?.designReviewRounds).toBe(5);

    // Dispatch side: zero routed dispatch; the coordinator froze BEFORE it.
    expect(
      count("design_review_coordinator_dispatch").filter((a) => a.message.action === "routed").length,
    ).toBe(0);
    const budgetRows = count("design_review_coordinator").filter(
      (a) => a.message.action === "auto_round_budget_exceeded_before_review",
    );
    expect(budgetRows.length).toBe(1);
    // String-typed values (the coordinator writes them with String(...)).
    expect(budgetRows[0]!.message.round).toBe("6");
    expect(budgetRows[0]!.message.designReviewRounds).toBe("5");
    expect(budgetRows[0]!.message.maxRounds).toBe("3");
    expect(count("design_review_auto_entry").filter((a) => a.message.action === "frozen").length).toBe(1);

    // Freeze side (DR-3-1): a REAL frozen state, not just an audit string.
    expect(getFlowState(meta)).toBe("blocked");
    expect(meta.blockedReason).toBe("design_review_budget_exhausted");
    const blockedRows = count("pipeline_blocked").filter(
      (a) => a.message.stage === "design-review" && a.message.reason === "design_review_budget_exhausted",
    );
    expect(blockedRows.length).toBe(1);
    const loopRows = count("loop_budget_exhausted").filter(
      (a) => a.message.loop === "designReview" && a.message.reason === "design_review_budget_exhausted",
    );
    expect(loopRows.length).toBe(1);
    // The freeze never rolled the domain or the budget back.
    expect(meta.designReview).toBeDefined();
    expect(meta.autoJob?.designReviewRounds).toBe(5);
    expect(h.plainCalls()).toBeGreaterThanOrEqual(2);
  });

  it("maxRounds 6 contrast ⇒ normal dispatch, no freeze", async () => {
    const { result, meta } = await runCase(6);

    expect(result.success).toBe(true);
    expect(getFlowState(meta)).toBe("running");
    expect(meta.blockedReason).toBeUndefined();
    expect(
      count("design_review_coordinator_dispatch").filter((a) => a.message.action === "routed").length,
    ).toBe(1);
    expect(
      count("design_review_coordinator").filter(
        (a) => a.message.action === "auto_round_budget_exceeded_before_review",
      ).length,
    ).toBe(0);
    expect(count("pipeline_blocked").length).toBe(0);
  });
});

// Keep the import referenced (the audit-file reader is used by future phases;
// the start-path stage audits live on disk like every other pipeline event).
void auditLogFileFor;
void RESUME_GATE_SOURCES;
