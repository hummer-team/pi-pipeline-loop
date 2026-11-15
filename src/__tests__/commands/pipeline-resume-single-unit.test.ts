/**
 * 233 Phase 1: the ONE gated resume execution unit (R1/D5/D10).
 *
 * Contract under test (plan §Phase 1 单元测试目标):
 * 1. R1 regression — authorization success ⇒ EXACTLY ONE updateMeta whose
 *    patch carries a defined `designReview` with `round = disk max + 1`
 *    (D2/D12 same source), and an `opts.autoJob` budget rides the SAME patch
 *    (never a second write).
 * 2. Fake success eliminated — `updateMeta` returning `undefined` (lock busy)
 *    OR a read-back that silently lost the domain ⇒ `success:false`,
 *    NO `pipeline_resumed`, exactly one `pipeline_resume_failed`.
 * 3. Write-back rejected — a REAL shared-state barrier (another valid domain
 *    already authoritative) ⇒ `design_review_overwrite_requires_strict`,
 *    success:false, byte-level zero change to shared meta.
 * 4. Two entries, one path — `runRestoreBranch` and the
 *    `/pipeline-start <same-doc aborted>` branch both cross the SAME gate
 *    (authorization consulted exactly once per entry) with their own
 *    call-site gate source.
 * 5. A valid existing authorization is NOT re-authorized.
 * 6. Child session (deferred) — no dispatch, no success claim, the
 *    `designReviewEntryPending` marker IS committed (227 D-8 kept).
 *
 * NOT covered: real TUI `ui.select` (stubbed), cross-process lock contention
 * (`lock_busy` semantics belong to session-state's own tests).
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, mock } from "bun:test";
import * as fsSync from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as authorizationReal from "../../core/design-review/authorization";
import type { AuthorisationGateResult } from "../../core/design-review/authorization";
import * as coordinatorReal from "../../core/design-review/coordinator";
import type { CoordinatorContext } from "../../core/design-review/coordinator";
import {
  resumePipeline,
  createPipelineStartCommand,
  RESUME_GATE_SOURCES,
} from "../../commands/pipeline-start";
import { runRestoreBranch, type ResumeMenuDeps } from "../../commands/pipeline-resume-menu";
import { createPipelineUI } from "../../core/pipeline-ui";
import {
  __setSafeWriteAuditLogOverride,
  initAuditLog,
  __resetAuditDirPath,
} from "../../utils/auditLog";
import {
  __resetSharedStateDir,
  createSessionState,
  readSharedPipelineMeta,
} from "../../core/session-state";
import { clearStageWatchdog } from "../../core/stage-watchdog";
import { makeTestConfig, makeTestMeta, auditLogFileFor } from "../helpers";
import { isAuthorizationValid } from "../../core/design-review/state";
import type {
  DesignReviewState,
  PipelineConfig,
  SessionMeta,
} from "../../types";

// ─── seams (captured BEFORE mock.module — live namespace bindings) ───────────

const REAL_GATE = authorizationReal.designReviewAuthorisationGate;
const REAL_COORDINATOR = coordinatorReal.coordinateDesignReview;

type GateStub = (
  ctx: Parameters<typeof REAL_GATE>[0],
  config: PipelineConfig,
  meta: SessionMeta,
) => Promise<AuthorisationGateResult>;

let gateStub: GateStub | null = null;
let gateCalls = 0;
let coordinatorCalls = 0;

mock.module("../../core/design-review/authorization", () => ({
  ...authorizationReal,
  designReviewAuthorisationGate: (
    ctx: Parameters<typeof REAL_GATE>[0],
    config: PipelineConfig,
    meta: SessionMeta,
    opts?: Parameters<typeof REAL_GATE>[3],
  ): Promise<AuthorisationGateResult> => {
    gateCalls++;
    if (gateStub) return gateStub(ctx, config, meta);
    return REAL_GATE(ctx, config, meta, opts);
  },
}));

type CoordinatorResult = Awaited<ReturnType<typeof REAL_COORDINATOR>>;
const STUB_PENDING: CoordinatorResult = {
  status: "handled",
  action: "pending",
  reason: "stubbed-pending",
} as CoordinatorResult;

mock.module("../../core/design-review/coordinator", () => ({
  ...coordinatorReal,
  coordinateDesignReview: (
    ctx: CoordinatorContext,
    meta: SessionMeta,
    trigger: string,
  ): Promise<CoordinatorResult> => {
    coordinatorCalls++;
    void ctx;
    void meta;
    void trigger;
    return Promise.resolve(STUB_PENDING);
  },
}));

afterAll(() => {
  mock.module("../../core/design-review/authorization", () => ({
    ...authorizationReal,
    designReviewAuthorisationGate: REAL_GATE,
  }));
  mock.module("../../core/design-review/coordinator", () => ({
    ...coordinatorReal,
    coordinateDesignReview: REAL_COORDINATOR,
  }));
});

// ─── audit capture ───────────────────────────────────────────────────────────

interface AuditRec {
  event: string;
  message: Record<string, unknown>;
  level: string | undefined;
}
let audits: AuditRec[] = [];

beforeEach(() => {
  audits = [];
  gateStub = null;
  gateCalls = 0;
  coordinatorCalls = 0;
  __setSafeWriteAuditLogOverride(async (event, message, level) => {
    audits.push({ event, message: (message ?? {}) as Record<string, unknown>, level });
  });
});

afterEach(async () => {
  __setSafeWriteAuditLogOverride(null);
  __resetAuditDirPath();
  __resetSharedStateDir();
});

// ─── fixtures ────────────────────────────────────────────────────────────────

const REQ_BASE = "233_R1";
const AUTO_JOB = {
  jobId: "job-233-unit",
  jobPath: "docs/jobs/alpha.yaml",
  docIndex: 0,
  totalDocs: 1,
};

/** Requirement + plan + N strictly-named review reports on disk. */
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

function abortedDesignReviewMeta(overrides?: Partial<SessionMeta>): SessionMeta {
  return makeTestMeta({
    currentStage: "design-review",
    previousStage: "plan",
    pipelineId: "pipe-233-unit-001",
    flowState: "aborted",
    terminateReason: "session_quit",
    requirementDoc: `docs/design/${REQ_BASE}.md`,
    ...overrides,
  });
}

/** Valid PRESERVED authorization (the "same loop continues" fixture). */
const VALID_STATE: DesignReviewState = {
  schemaVersion: 1,
  planDoc: "/abs/plan.md",
  authorizationId: "auth-valid-233",
  authorizationSource: "menu",
  round: 2,
  phase: "review_running",
  authorizedAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};

/** A granted STUB state (distinct from VALID_STATE). */
const GRANTED_STATE: DesignReviewState = {
  ...VALID_STATE,
  authorizationId: "auth-granted-233",
  round: 6,
  phase: "review_ready",
};

function countAudits(event: string): AuditRec[] {
  return audits.filter((a) => a.event === event);
}

/**
 * Stage-level audits (`pipeline_resumed` / `pipeline_resume_failed` /
 * `pipeline_start`) go through `writeStageAudit` → the REAL per-pipeline audit
 * file (the safeWriteAuditLog test override does not intercept that path) —
 * parse the file instead: `{date} {time} - [LEVEL] {event} | k=v | ...`.
 */
async function readStageAudits(projectRoot: string, pipelineId: string): Promise<AuditRec[]> {
  const file = auditLogFileFor(path.join(projectRoot, ".pi", "audit"), pipelineId);
  let text = "";
  try {
    text = await fsp.readFile(file, "utf-8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      const parts = line.split(" | ");
      const head = parts[0] ?? "";
      const event = head.split(" - ").slice(1).join(" - ").replace(/^\[\w+\] /, "").trim();
      const message: Record<string, unknown> = {};
      for (const part of parts.slice(1)) {
        const eq = part.indexOf("=");
        if (eq > 0) message[part.slice(0, eq)] = part.slice(eq + 1);
      }
      const levelMatch = head.match(/\[(\w+)\] /);
      return { event, message, level: levelMatch?.[1]?.toLowerCase() };
    });
}

function stageCount(lines: AuditRec[], event: string): AuditRec[] {
  return lines.filter((l) => l.event === event);
}

// ─── in-memory session harness ───────────────────────────────────────────────

type UpdateBehaviour = "normal" | "undefined" | "drop-designReview";

function makeCtx(
  meta: SessionMeta,
  config: PipelineConfig,
  behaviour: UpdateBehaviour = "normal",
  roleOverrides?: { parentSession?: string },
) {
  const updates: Array<Partial<SessionMeta>> = [];
  let updateCalls = 0;
  const session = {
    getMeta: (): SessionMeta => meta,
    updateMeta: (patch: Partial<SessionMeta>): SessionMeta | undefined => {
      updateCalls++;
      updates.push(JSON.parse(JSON.stringify(patch)) as Partial<SessionMeta>);
      if (behaviour === "undefined") return undefined;
      const merged = { ...meta, ...patch } as SessionMeta;
      if (behaviour === "drop-designReview") {
        const dropped = { ...merged } as Record<string, unknown>;
        delete dropped.designReview;
        Object.assign(meta, dropped);
        return dropped as unknown as SessionMeta;
      }
      Object.assign(meta, merged);
      return meta;
    },
  };
  const notifications: string[] = [];
  const header = roleOverrides?.parentSession
    ? { parentSession: roleOverrides.parentSession }
    : undefined;
  const ctx = {
    session,
    ui: {
      notify: (_c: unknown, msg: string) => {
        notifications.push(msg);
      },
      notifyDirect: (msg: string) => {
        notifications.push(msg);
      },
      setStatus: () => {},
      select: async () => undefined,
      confirm: async () => false,
    },
    _ctx: {
      sessionManager: {
        getSessionFile: () => (roleOverrides ? "child-session-file" : "owner-session-file"),
        getHeader: () => header,
      },
    },
  };
  return { ctx, updates, updateCalls: () => updateCalls, notifications };
}

function baseConfig(projectRoot: string): PipelineConfig {
  return makeTestConfig({ projectRoot });
}

// ─── 1. R1 regression: one commit carries domain AND budget ──────────────────

describe("233 single-unit — R1 regression (one commit, domain + budget)", () => {
  let TMP = "";
  let config: PipelineConfig;

  beforeEach(async () => {
    TMP = fsSync.mkdtempSync(path.join(os.tmpdir(), "pi-233-unit-"));
    await scaffoldDocs(TMP, [1, 2, 3, 4, 5]);
    config = baseConfig(TMP);
    await initAuditLog(config);
  });

  afterEach(async () => {
    clearStageWatchdog("pipe-233-unit-001");
    await fsp.rm(TMP, { recursive: true, force: true });
  });

  it("REAL auto-channel gate ⇒ exactly 1 updateMeta; round = disk max + 1; autoJob rides the SAME patch", async () => {
    const meta = abortedDesignReviewMeta();
    const h = makeCtx(meta, config);
    const autoJob = { ...AUTO_JOB, designReviewRounds: 5, lastCountedDesignReviewRound: 5 };

    const result = await resumePipeline(
      h.ctx as never,
      meta,
      config,
      createPipelineUI(config),
      "",
      "pipeline_start_resume",
      undefined,
      { gateSource: RESUME_GATE_SOURCES.pipelineStartResume, autoJobId: AUTO_JOB.jobId, autoJob },
    );

    expect(result.success).toBe(true);
    // EXACTLY ONE commit — domain and budget never split across writes.
    expect(h.updateCalls()).toBe(1);
    const patch = h.updates[0]!;
    expect(patch.designReview).toBeDefined();
    // D2/D12 same source: the disk already holds rounds 1..5 ⇒ round 6.
    expect(patch.designReview!.round).toBe(6);
    expect(patch.designReview!.authorizationSource).toBe("auto");
    // §2.1: the budget is IN the same patch (never a second write).
    expect(patch.autoJob).toBeDefined();
    expect(patch.autoJob!.designReviewRounds).toBe(5);
    // The auto channel was used — never a TUI refusal (D8).
    const autoAudit = countAudits("design_review_authorisation_gate").find(
      (a) => a.message.result === "authorised_auto",
    );
    expect(autoAudit).toBeDefined();
    expect(autoAudit!.message.jobId).toBe(AUTO_JOB.jobId);
    // Success path audits intact (stage audits live on disk).
    const stageAudits = await readStageAudits(TMP, meta.pipelineId!);
    expect(stageCount(stageAudits, "pipeline_resumed").length).toBe(1);
    expect(stageCount(stageAudits, "pipeline_resume_failed").length).toBe(0);
  });
});

// ─── 2. Fake success eliminated ──────────────────────────────────────────────

describe("233 single-unit — fake success eliminated (D10)", () => {
  let TMP = "";
  let config: PipelineConfig;

  beforeEach(async () => {
    TMP = fsSync.mkdtempSync(path.join(os.tmpdir(), "pi-233-unit-fail-"));
    await scaffoldDocs(TMP, [1, 2, 3, 4, 5]);
    config = baseConfig(TMP);
    await initAuditLog(config);
  });

  afterEach(async () => {
    clearStageWatchdog("pipe-233-unit-001");
    await fsp.rm(TMP, { recursive: true, force: true });
  });

  it("updateMeta returns undefined (lock busy shape) ⇒ success:false + pipeline_resume_failed(lock_busy), no pipeline_resumed", async () => {
    const meta = abortedDesignReviewMeta();
    const h = makeCtx(meta, config, "undefined");
    gateStub = async () => ({ ok: true, state: GRANTED_STATE });

    const result = await resumePipeline(
      h.ctx as never,
      meta,
      config,
      createPipelineUI(config),
      "",
      "pipeline_start_resume",
    );

    expect(result.success).toBe(false);
    expect(stageCount(await readStageAudits(TMP, meta.pipelineId!), "pipeline_resumed").length).toBe(0);
    const failed = stageCount(await readStageAudits(TMP, meta.pipelineId!), "pipeline_resume_failed");
    expect(failed.length).toBe(1);
    expect(failed[0]!.message.reason).toBe("lock_busy");
    expect(failed[0]!.message.gateSource).toBe(RESUME_GATE_SOURCES.pipelineStartResume);
    // Zero writes: the pending marker / domain never landed.
    expect(meta.designReview).toBeUndefined();
  });

  it("read-back silently lost the domain ⇒ success:false + pipeline_resume_failed (the (d) defence)", async () => {
    const meta = abortedDesignReviewMeta();
    const h = makeCtx(meta, config, "drop-designReview");
    gateStub = async () => ({ ok: true, state: GRANTED_STATE });

    const result = await resumePipeline(
      h.ctx as never,
      meta,
      config,
      createPipelineUI(config),
      "",
      "pipeline_start_resume",
    );

    expect(result.success).toBe(false);
    const stageAudits = await readStageAudits(TMP, meta.pipelineId!);
    expect(stageCount(stageAudits, "pipeline_resumed").length).toBe(0);
    const failed = stageCount(stageAudits, "pipeline_resume_failed");
    expect(failed.length).toBe(1);
    expect(failed[0]!.message.reason).toBe("design_review_domain_lost_after_commit");
  });
});

// ─── 3. Real shared-state barrier rejection ──────────────────────────────────

describe("233 single-unit — write-back rejected by the REAL barrier", () => {
  let TMP = "";
  let config: PipelineConfig;
  let entries: unknown[];
  let session: ReturnType<typeof createSessionState> | undefined;

  function mockSessionManager() {
    return {
      getEntries: () => entries,
      getHeader: () => undefined,
      getSessionFile: () => "owner-session-file",
    };
  }

  beforeEach(async () => {
    TMP = fsSync.mkdtempSync(path.join(os.tmpdir(), "pi-233-unit-barrier-"));
    await scaffoldDocs(TMP, [1, 2, 3, 4, 5]);
    config = baseConfig(TMP);
    await initAuditLog(config);
    entries = [];
    session = createSessionState(
      { appendEntry: (customType: string, data: unknown) => {
          entries.push({ type: "custom", customType, data });
        } } as never,
      { sessionManager: mockSessionManager() } as never,
      { projectRoot: TMP, auditDir: ".pi/audit" },
    );
  });

  afterEach(async () => {
    session = undefined;
    __resetSharedStateDir();
    await fsp.rm(TMP, { recursive: true, force: true });
  });

  it("another valid domain already authoritative ⇒ design_review_overwrite_requires_strict, zero shared change", async () => {
    const AUTHORITATIVE: DesignReviewState = {
      ...VALID_STATE,
      authorizationId: "auth-authoritative-233",
      phase: "review_running",
    };
    const seedMeta = abortedDesignReviewMeta({ designReview: AUTHORITATIVE });
    expect(session!.updateMeta(seedMeta)).toBeDefined();

    const before = readSharedPipelineMeta(path.resolve(TMP, ".pi/audit"), seedMeta.pipelineId!);

    // The resuming run carries NO domain — the gate grants a DIFFERENT one.
    const meta = abortedDesignReviewMeta({ designReview: undefined });
    gateStub = async () => ({ ok: true, state: GRANTED_STATE });

    const result = await resumePipeline(
      { session: session!, ui: createPipelineUI(config), _ctx: { sessionManager: mockSessionManager() } } as never,
      meta,
      config,
      createPipelineUI(config),
      "",
      "pipeline_start_resume",
    );

    expect(result.success).toBe(false);
    const stageAudits = await readStageAudits(TMP, seedMeta.pipelineId!);
    expect(stageCount(stageAudits, "pipeline_resumed").length).toBe(0);
    const failed = stageCount(stageAudits, "pipeline_resume_failed");
    expect(failed.length).toBe(1);
    expect(failed[0]!.message.reason).toBe("design_review_overwrite_requires_strict");
    // Byte-level zero change: the authoritative domain survived untouched.
    const after = readSharedPipelineMeta(path.resolve(TMP, ".pi/audit"), seedMeta.pipelineId!);
    expect(JSON.stringify(after.meta?.designReview)).toBe(
      JSON.stringify(before.meta?.designReview),
    );
    expect(after.meta?.designReview?.authorizationId).toBe("auth-authoritative-233");
  });
});

// ─── 4. Two entries, one path ────────────────────────────────────────────────

describe("233 single-unit — both manual entries cross the SAME gate (D5)", () => {
  let TMP = "";
  let config: PipelineConfig;

  beforeEach(async () => {
    TMP = fsSync.mkdtempSync(path.join(os.tmpdir(), "pi-233-unit-entries-"));
    await scaffoldDocs(TMP, [1, 2, 3, 4, 5]);
    config = baseConfig(TMP);
    await initAuditLog(config);
  });

  afterEach(async () => {
    clearStageWatchdog("pipe-233-unit-001");
    await fsp.rm(TMP, { recursive: true, force: true });
  });

  it("runRestoreBranch: gate consulted once, gateSource resume_menu_restore in the audit", async () => {
    const meta = abortedDesignReviewMeta();
    gateStub = async () => ({ ok: true, state: GRANTED_STATE });
    const h = makeCtx(meta, config);
    const deps = { ctx: h.ctx, config, ui: createPipelineUI(config), meta } as unknown as ResumeMenuDeps;

    const result = await runRestoreBranch(deps);

    expect(result.changed).toBe(true);
    expect(gateCalls).toBe(1);
    const resumedRows = stageCount(await readStageAudits(TMP, meta.pipelineId!), "pipeline_resumed");
    expect(resumedRows.length).toBe(1);
    expect(resumedRows[0]!.message.gateSource).toBe(RESUME_GATE_SOURCES.resumeMenuRestore);
    expect(resumedRows[0]!.message.reason).toBe("resume_menu_restore");
  });

  it("/pipeline-start <same-doc aborted>: gate consulted once, gateSource pipeline_start_resume", async () => {
    const meta = abortedDesignReviewMeta();
    gateStub = async () => ({ ok: true, state: GRANTED_STATE });
    const h = makeCtx(meta, config);
    const cmd = createPipelineStartCommand(config);

    const result = (await cmd.execute({}, h.ctx as never)) as { success: boolean };

    expect(result.success).toBe(true);
    expect(gateCalls).toBe(1);
    const resumedRows = stageCount(await readStageAudits(TMP, meta.pipelineId!), "pipeline_resumed");
    expect(resumedRows.length).toBe(1);
    expect(resumedRows[0]!.message.gateSource).toBe(RESUME_GATE_SOURCES.pipelineStartResume);
  });
});

// ─── 5. Valid authorization is NOT re-authorized ─────────────────────────────

describe("233 single-unit — a live domain is never re-authorized", () => {
  let TMP = "";
  let config: PipelineConfig;

  beforeEach(async () => {
    TMP = fsSync.mkdtempSync(path.join(os.tmpdir(), "pi-233-unit-live-"));
    await scaffoldDocs(TMP, [1, 2]);
    config = baseConfig(TMP);
    await initAuditLog(config);
  });

  afterEach(async () => {
    clearStageWatchdog("pipe-233-unit-001");
    await fsp.rm(TMP, { recursive: true, force: true });
  });

  it("valid meta.designReview ⇒ authorization NOT consulted, domain preserved verbatim", async () => {
    const meta = abortedDesignReviewMeta({ designReview: VALID_STATE });
    const before = JSON.parse(JSON.stringify(meta.designReview));
    const h = makeCtx(meta, config);
    // Tripwire: any gate consultation fails the test.
    gateStub = async () => {
      throw new Error("gate must not run for a valid domain");
    };

    const result = await resumePipeline(
      h.ctx as never,
      meta,
      config,
      createPipelineUI(config),
      "",
      "pipeline_start_resume",
    );

    expect(result.success).toBe(true);
    expect(gateCalls).toBe(0);
    expect(h.updateCalls()).toBe(1);
    expect(JSON.parse(JSON.stringify(meta.designReview))).toEqual(before);
  });
});

// ─── 6. Child session: deferred entry (227 D-8 kept) ─────────────────────────

describe("233 single-unit — child session defers the entry", () => {
  let TMP = "";
  let config: PipelineConfig;

  beforeEach(async () => {
    TMP = fsSync.mkdtempSync(path.join(os.tmpdir(), "pi-233-unit-child-"));
    await scaffoldDocs(TMP, [1, 2]);
    config = baseConfig(TMP);
    await initAuditLog(config);
  });

  afterEach(async () => {
    clearStageWatchdog("pipe-233-unit-001");
    await fsp.rm(TMP, { recursive: true, force: true });
  });

  it("isChild ⇒ no dispatch, no success claim, designReviewEntryPending committed", async () => {
    const meta = abortedDesignReviewMeta();
    const h = makeCtx(meta, config, "normal", { parentSession: "owner-session" });
    gateStub = async () => {
      throw new Error("the gate must not run for a child (deferred before step 1)");
    };

    const result = await resumePipeline(
      h.ctx as never,
      meta,
      config,
      createPipelineUI(config),
      "",
      "pipeline_start_resume",
    );

    // 227 semantics: backfill happened, but the child neither dispatches nor
    // claims a resumed pipeline.
    expect(result.success).toBe(false);
    expect(gateCalls).toBe(0);
    expect(coordinatorCalls).toBe(0);
    expect(stageCount(await readStageAudits(TMP, meta.pipelineId!), "pipeline_resumed").length).toBe(0);
    expect(h.updateCalls()).toBe(1);
    expect(meta.designReviewEntryPending).toBeDefined();
    expect(meta.designReview).toBeUndefined();
    expect(countAudits("design_review_entry_pending").length).toBe(1);
  });
});
