/**
 * 238 Phase 6: the resume continuity contract (W7).
 *
 * Covered (plan "单元测试目标、边界"):
 * - DR-3-1: `meta.reviewRound.stageStartTime === meta.stageStartTime` holds
 *   STRICTLY after a resume (the ONE `resumeClock` variable feeds both);
 * - the round identity survives: `reviewRound.index` unchanged, `enteredAt`
 *   moved UP to the round report's mtime (I5, R3-Q1 B);
 * - DR-2-5 acceptance: a review-stage resume does NOT re-dispatch review —
 *   a straight `stage_advance({ nextStage: "completed" })` afterwards is NOT
 *   stuck on `summary_not_valid` (the round rebind makes the gate's evidence
 *   ⑤ hold);
 * - DR-3-2: a fix-stage resume keeps the PAIRED fix evidence
   (`fixInjectedOpenIds` / `reviewReportPathAtFixStart` /
   `reviewReportHashAtFixStart`) and `checkFixExitEvidence` does NOT produce
   a fixed `fix_injected_ids_missing` violation;
 * - `autoJob` / `continuity` / `reviewLedger` survive; `exhaustedLoops` /
 *   `loopCycleCount` reset;
 * - the MODE matrix: `meta.autoJob` + sidecar `failed` ⇒ refused; sidecar
 *   `running` ⇒ auto; `meta.autoJob` without a sidecar ⇒ refused; `--human`
 *   ⇒ human (and the human decision wins over a dead sidecar);
 * - the `resumePipeline` entry gates EVERY source: at least
 *   `pipeline_start_resume` and `pipeline_resume`, with `resume_mode_refused`
 *   audits carrying `gateSource`; a refused resume performs ZERO writes and
 *   ZERO dispatches;
 * - `stageVisitOrder` is still REBUILT (DR-1-14).
 */

import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import type { PipelineConfig, SessionMeta } from "../../types";
import { makeTestConfig, makeTestMeta } from "../helpers";
import {
  readRoundReportMtime,
  rebaseReviewRoundForResume,
  resolveResumeMode,
  RESUME_PRESERVED_FIELDS,
  RESUME_RESET_FIELDS,
} from "../../core/resume/resume-continuity";
import { buildResumeMeta, resumePipeline, RESUME_GATE_SOURCES } from "../../commands/pipeline-start";
import { createStageAdvancer } from "../../core/stage-advancer";
import { checkFixExitEvidence } from "../../core/fix-exit-evidence";
import { protectedFixReportHash } from "../../core/verifiers/fix-report-edit-verifier";
import { createJobState, writeJobState, type AutoJobState } from "../../core/auto-pipeline/job-state";
import { __resetAutoJobLockForTests } from "../../core/auto-pipeline/config-overlay";
import { getDateAuditFileName, initAuditLog, __setSafeWriteAuditLogOverride } from "../../utils/auditLog";
import { codeReviewDocFileName } from "../../docs-paths";

let ROOT: string;
let config: PipelineConfig;

beforeEach(() => {
  ROOT = fs.mkdtempSync(path.join(tmpdir(), "resume-continuity-"));
  config = makeTestConfig({ projectRoot: ROOT });
  __resetAutoJobLockForTests();
});

afterEach(() => {
  __resetAutoJobLockForTests();
  __setSafeWriteAuditLogOverride(null);
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const T = 1_760_000_000_000;

function roundReport(round: number, mtimeBackMs = 0): string {
  const dir = path.join(ROOT, "docs", "review");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, codeReviewDocFileName("238_Bug", round));
  fs.writeFileSync(file, `**pipeline**: pipe-resume\n\n# round ${round}\n`, "utf-8");
  const past = new Date(Date.now() - mtimeBackMs);
  fs.utimesSync(file, past, past);
  return file;
}

function metaWith(overrides?: Partial<SessionMeta>): SessionMeta {
  return makeTestMeta({
    currentStage: "review",
    stageStartTime: T,
    pipelineId: "pipe-resume",
    requirementDoc: "docs/design/238_Bug.md",
    reviewRound: { index: 3, stageStartTime: T, enteredAt: T + 1000, pipelineId: "pipe-resume" },
    ...overrides,
  });
}

async function auditText(): Promise<string> {
  const logPath = path.join(ROOT, ".pi", "audit", "pipe-resume", "log", getDateAuditFileName());
  try {
    return await fs.promises.readFile(logPath, "utf-8");
  } catch {
    return "";
  }
}

function sidecar(status: AutoJobState["status"], jobId = "job-238"): AutoJobState {
  const state = createJobState({
    jobId,
    jobPath: "docs/jobs/238.yaml",
    jobHash: "hash-238",
    docs: [{ doc: "docs/design/238_Bug.md" }],
  });
  return { ...state, status };
}

async function writeSidecar(state: AutoJobState): Promise<void> {
  await writeJobState(ROOT, state);
}

describe("238 Phase 6: rebaseReviewRoundForResume (the single clock)", () => {
  it("DR-3-1: stageStartTime === the SAME resumeClock the caller writes into meta", () => {
    const resumeClock = Date.now(); // ← the ONE variable (the caller's shape)
    const rebased = rebaseReviewRoundForResume(
      { index: 3, stageStartTime: T, enteredAt: T + 1000, pipelineId: "pipe-resume" },
      resumeClock,
      null,
    );
    expect(rebased.stageStartTime).toBe(resumeClock);
    expect(rebased.index).toBe(3); // round identity untouched
    expect(rebased.enteredAt).toBe(T + 1000); // no report ⇒ enteredAt unchanged
  });

  it("I5/R3-Q1 B: enteredAt moves UP to the round report's mtime", () => {
    const reportMtime = T - 60_000; // the report predates the original entry
    const rebased = rebaseReviewRoundForResume(
      { index: 3, stageStartTime: T, enteredAt: T + 1000, pipelineId: "pipe-resume" },
      Date.now(),
      reportMtime,
    );
    expect(rebased.enteredAt).toBe(reportMtime);
  });

  it("buildResumeMeta keeps the identity INVARIANT strictly (DR-3-1)", () => {
    const meta = metaWith();
    roundReport(3);
    const newMeta = buildResumeMeta(meta, config);
    expect(newMeta.reviewRound).toBeDefined();
    expect(newMeta.reviewRound!.stageStartTime).toBe(newMeta.stageStartTime); // strict equality
    expect(newMeta.reviewDispatchedAt).toBeUndefined();
  });
});

describe("238 Phase 6: graded continuation fields", () => {
  it("autoJob / continuity / reviewLedger / the fix evidence trio survive", () => {
    const meta = metaWith({
      autoJob: { jobId: "job-238", jobPath: "docs/jobs/238.yaml", docIndex: 0, totalDocs: 1 },
      continuity: "resume",
      reviewLedger: {
        loop: "reviewFix",
        roundIndex: 3,
        pipelineId: "pipe-resume",
        openIds: ["CR-2-1"],
        severityCounts: { Blocker: 1 },
        streak: 1,
      },
      fixInjectedOpenIds: ["CR-2-1"],
      reviewReportPathAtFixStart: "/x/report.md",
      reviewReportHashAtFixStart: "h123",
      // 238 (CR-1-3): the baseline BODY travels with the fix evidence trio.
      reviewReportBodyAtFixStart: "# report body",
    });
    const newMeta = buildResumeMeta(meta, config);
    expect(newMeta.autoJob?.jobId).toBe("job-238");
    expect(newMeta.continuity).toBe("resume");
    expect(newMeta.reviewLedger?.openIds).toEqual(["CR-2-1"]);
    expect(newMeta.fixInjectedOpenIds).toEqual(["CR-2-1"]);
    expect(newMeta.reviewReportPathAtFixStart).toBe("/x/report.md");
    expect(newMeta.reviewReportHashAtFixStart).toBe("h123");
    expect(newMeta.reviewReportBodyAtFixStart).toBe("# report body");
    expect(newMeta.reviewRound?.index).toBe(3);
  });

  it("exhaustedLoops / loopCycleCount reset (the freeze-limit counters) — and the ledger STREAK resets with them (DR-4-2)", () => {
    const meta = metaWith({
      exhaustedLoops: [{ loop: "reviewFix", reason: "no_progress_detected", at: T }],
      loopCycleCount: 3,
      loopBudgetExtensionCount: 1,
      loopBudgetWarned: true,
      loopRewindCount: 2,
      reviewLedger: {
        loop: "reviewFix",
        roundIndex: 3,
        pipelineId: "pipe-resume",
        openIds: ["CR-2-1"],
        severityCounts: { Blocker: 1 },
        streak: 2,
      },
    });
    const newMeta = buildResumeMeta(meta, config);
    expect(newMeta.exhaustedLoops).toBeUndefined();
    expect(newMeta.loopCycleCount).toBe(0);
    expect(newMeta.loopBudgetExtensionCount).toBe(0);
    expect(newMeta.loopBudgetWarned).toBe(false);
    expect(newMeta.loopRewindCount).toBe(0);
    // DR-4-2: the streak is the ledger-carried freeze-limit counter — the
    // sidecar's noProgressGraceUsed reset must not be dead code.
    expect(newMeta.reviewLedger?.streak).toBe(0);
    expect(newMeta.reviewLedger?.openIds).toEqual(["CR-2-1"]); // the debt view survives
  });

  it("stageVisitOrder is still REBUILT (DR-1-14) and the preserved/reset lists are declared", () => {
    const meta = metaWith();
    const newMeta = buildResumeMeta(meta, config);
    expect(newMeta.stageVisitOrder).toEqual(["clarify", "plan", "design-review", "develop", "review"]);
    expect(RESUME_PRESERVED_FIELDS).toContain("reviewRound");
    expect(RESUME_PRESERVED_FIELDS).toContain("fixInjectedOpenIds");
    expect(RESUME_RESET_FIELDS).toContain("exhaustedLoops");
  });

  it("the field lists DRIVE the builder (review #4 DR-4-4): EVERY preserved field survives, EVERY reset field clears", () => {
    const meta = metaWith({
      autoJob: { jobId: "job-238", jobPath: "docs/jobs/238.yaml", docIndex: 0, totalDocs: 1 },
      continuity: "resume",
      reviewLedger: {
        loop: "reviewFix",
        roundIndex: 3,
        pipelineId: "pipe-resume",
        openIds: ["CR-2-1"],
        severityCounts: { Blocker: 1 },
        streak: 2,
      },
      designReview: { schemaVersion: 1, planDoc: "/x/p", round: 1, authorizationId: "a", authorizationSource: "menu", phase: "review_running", authorizedAt: T, updatedAt: T } as never,
      gitInvariantBaseline: {
        branch: "main", headSha: "h", stashCount: 0, allowedWritesAtBaseline: 0,
        stage: "review", stageStartTime: T, recordedAt: T,
      },
      exhaustedLoops: [{ loop: "reviewFix", reason: "no_progress_detected", at: T }],
      loopBudgetExtensionCount: 1,
      loopBudgetWarned: true,
      loopRewindCount: 1,
      confirmGateDeferredAt: { stage: "review", at: T },
      confirmGateReask: {} as never,
      confirmGateEscalation: { stage: "review", visitOrder: 1, at: T },
      fixInjectedOpenIds: ["CR-2-1"],
      reviewReportPathAtFixStart: "/x/report.md",
      reviewReportHashAtFixStart: "h123",
      // 238 (CR-1-3): the baseline BODY travels with the fix evidence trio.
      reviewReportBodyAtFixStart: "# report body",
    });
    const newMeta = buildResumeMeta(meta, config);
    for (const field of RESUME_PRESERVED_FIELDS) {
      expect(`${field}:present=${newMeta[field] !== undefined}`).toBe(`${field}:present=true`);
    }
    for (const field of RESUME_RESET_FIELDS) {
      const value = newMeta[field];
      const cleared = value === undefined || value === 0 || value === false;
      expect(`${field}:cleared=${cleared}`).toBe(`${field}:cleared=true`);
    }
    // The ledger's DEBT survives while the streak (a freeze-limit counter)
    // resets with the resume (the review #4 DR-4-2 finding).
    expect(newMeta.reviewLedger?.openIds).toEqual(["CR-2-1"]);
    expect(newMeta.reviewLedger?.streak).toBe(0);
  });
});

describe("238 Phase 6: resolveResumeMode (the mode matrix)", () => {
  it("meta.autoJob + sidecar failed ⇒ refused; sidecar running ⇒ auto", () => {
    const meta = metaWith({ autoJob: { jobId: "job-238", jobPath: "docs/jobs/238.yaml", docIndex: 0, totalDocs: 1 } });
    expect(resolveResumeMode({ meta, jobState: sidecar("failed") }).kind).toBe("refused");
    expect(resolveResumeMode({ meta, jobState: sidecar("running") }).kind).toBe("auto");
  });

  it("meta.autoJob WITHOUT a sidecar ⇒ refused; --human ⇒ human (wins over a dead sidecar)", () => {
    const meta = metaWith({ autoJob: { jobId: "job-238", jobPath: "docs/jobs/238.yaml", docIndex: 0, totalDocs: 1 } });
    const refused = resolveResumeMode({ meta, jobState: null });
    expect(refused.kind).toBe("refused");
    expect(refused.kind !== "refused" || refused.reason).toContain("--human");
    const human = resolveResumeMode({ meta, jobState: sidecar("failed"), opts: { human: true } });
    expect(human.kind).toBe("human");
  });

  it("a plain human run (no autoJob, no sidecar) ⇒ human", () => {
    expect(resolveResumeMode({ meta: metaWith(), jobState: null }).kind).toBe("human");
  });
});

describe("238 Phase 6: the resumePipeline entry gate (DR-3-3)", () => {
  it("refused ⇒ ZERO writes, ZERO dispatch; the audit carries gateSource (pipeline_start_resume)", async () => {
    await initAuditLog(config);
    const meta = metaWith({ autoJob: { jobId: "job-238", jobPath: "docs/jobs/238.yaml", docIndex: 0, totalDocs: 1 } });
    const session = {
      getMeta: () => meta,
      updateMeta: (patch: Partial<SessionMeta>) => {
        Object.assign(meta, patch);
        return meta;
      },
    };
    const ui = { notify: () => {}, setStatus: () => {}, setStage: () => {}, transition: () => {}, clearStage: () => {} };
    const result = await resumePipeline({ session }, meta, config, ui as never, "", "r", undefined, {
      gateSource: RESUME_GATE_SOURCES.pipelineStartResume,
    });
    expect(result.success).toBe(false);
    expect(String(result.error)).toContain("Resume refused");
    expect(String(result.error)).toContain("--human");
    expect(meta.stageStartTime).toBe(T); // NO write happened (clock untouched)
    const logText = await auditText();
    const refusedRow = logText.split("\n").find((l) => l.includes("resume_mode_refused"));
    expect(refusedRow).toBeDefined();
    expect(refusedRow).toContain("gateSource=pipeline_start_resume");
    expect(logText).not.toContain("pipeline_resumed");
  });

  it("gateSource coverage: pipeline_resume (via the menu restore entry) also audits resume_mode_refused", async () => {
    await initAuditLog(config);
    const meta = metaWith({ autoJob: { jobId: "job-238", jobPath: "docs/jobs/238.yaml", docIndex: 0, totalDocs: 1 } });
    const session = {
      getMeta: () => meta,
      updateMeta: (patch: Partial<SessionMeta>) => {
        Object.assign(meta, patch);
        return meta;
      },
    };
    const ui = { notify: () => {}, setStatus: () => {}, setStage: () => {}, transition: () => {}, clearStage: () => {} };
    const result = await resumePipeline({ session }, meta, config, ui as never, "", "r", undefined, {
      gateSource: RESUME_GATE_SOURCES.resumeMenuRestore,
    });
    expect(result.success).toBe(false);
    expect(await auditText()).toContain("gateSource=resume_menu_restore");
  });

  it("a HUMAN run resume (no autoJob, no sidecar) proceeds and audits resume_continuity", async () => {
    await initAuditLog(config);
    const meta = metaWith();
    roundReport(3);
    const session = {
      getMeta: () => meta,
      updateMeta: (patch: Partial<SessionMeta>) => {
        Object.assign(meta, patch);
        return meta;
      },
    };
    const ui = { notify: () => {}, setStatus: () => {}, setStage: () => {}, transition: () => {}, clearStage: () => {} };
    const result = await resumePipeline({ session }, meta, config, ui as never, "", "r", undefined, {
      gateSource: RESUME_GATE_SOURCES.pipelineStartResume,
    });
    expect(result.success).toBe(true);
    expect(meta.currentStage).toBe("review");
    const logText = await auditText();
    expect(logText).toContain("resume_continuity");
    expect(logText).toContain("resume_budget_reset");
    expect(logText).toContain("resume_freshness_rebased");
    // DR-3-1 holds on the COMMITTED meta.
    expect(meta.reviewRound!.stageStartTime).toBe(meta.stageStartTime);
  });
});

describe("238 Phase 6: a review-stage resume does NOT re-dispatch review (DR-2-5)", () => {
  it("stage_advance({ nextStage: 'completed' }) after the resume is not stuck on summary_not_valid", async () => {
    await initAuditLog(config);
    const meta = metaWith();
    // The round report EXISTS and is contract-compliant (written before the
    // resume — the declaration gate validates it at the advance).
    const reviewDir = path.join(ROOT, "docs", "review");
    fs.mkdirSync(reviewDir, { recursive: true });
    roundReport(3, 5_000); // mtime BEFORE the original entry — the rebase input
    fs.writeFileSync(
      path.join(reviewDir, codeReviewDocFileName("238_Bug", 3)),
      [
        "**pipeline**: pipe-resume",
        "",
        "# Summary",
        "- Scope for this round: resume continuation",
        "",
        "## Review发现以下问题",
        "None",
        "",
        "## Issue Ledger",
        "| ID | 等级 | 状态 | 证据 | Summary |",
        "| --- | --- | --- | --- | --- |",
        "",
        "## 结论",
        "- 结论：通过",
        "",
        "Open blocking: 0",
        "Open ids: None",
      ].join("\n"),
      "utf-8",
    );
    // Deploy the verdict runtime anchor (the completion gate's evidence ①
    // parses the PASS verdict through it).
    const specDir = path.join(ROOT, ".pi", "references", "review_spec");
    fs.mkdirSync(specDir, { recursive: true });
    fs.writeFileSync(
      path.join(specDir, "verify.md"),
      "---\nrules:\n  path: \"docs/review/Code_Review_*.md\"\n  groups:\n    - name: conclusion\n      ruleMode: and\n      rules:\n        - type: fileContentPattern\n          runtime: verdict\n          patterns:\n            - \"结论\\\\s*[:：]\\\\s*[*_]{0,2}(不通过|通过)[*_]{0,2}\"\n---\n验证结论。\n",
      "utf-8",
    );
    // A pipeline WITHOUT a design-review stage in its chain (the rebuilt
    // visit order then never marks design-review as visited).
    config.stages.plan = { ...config.stages.plan, nextStage: "develop" as never };
    // Resume through the unit (the report mtime rebases enteredAt).
    const session = {
      getMeta: () => meta,
      updateMeta: (patch: Partial<SessionMeta>) => {
        Object.assign(meta, patch);
        return meta;
      },
    };
    const ui = { notify: () => {}, setStatus: () => {}, setStage: () => {}, transition: () => {}, clearStage: () => {} };
    const resumed = await resumePipeline({ session }, meta, config, ui as never, "", "r", undefined, {
      gateSource: RESUME_GATE_SOURCES.pipelineStartResume,
    });
    expect(resumed.success).toBe(true);
    expect(meta.reviewRound!.enteredAt).toBeLessThanOrEqual(readRoundReportMtime(config, meta)!);

    // The resumed review visit can complete WITHOUT re-dispatching review:
    // a valid summary for THIS visit (bound hash) + the completion gate.
    const { createHash } = await import("node:crypto");
    const summaryFile = path.join(ROOT, "review_summary.md");
    fs.writeFileSync(summaryFile, "---\n{\"stage\":\"review\",\"pipelineId\":\"pipe-resume\"}\n---\n# review summary\n", "utf-8");
    const devSummaryFile = path.join(ROOT, "develop_summary.md");
    fs.writeFileSync(devSummaryFile, "---\n{\"stage\":\"develop\",\"pipelineId\":\"pipe-resume\"}\n---\n# develop summary\n", "utf-8");
    meta.summaries = {
      develop: {
        path: devSummaryFile,
        hash: createHash("sha256").update(fs.readFileSync(devSummaryFile, "utf-8")).digest("hex"),
        status: "valid",
      } as never,
      review: {
        path: summaryFile,
        hash: createHash("sha256").update(fs.readFileSync(summaryFile, "utf-8")).digest("hex"),
        status: "valid",
      } as never,
    };
    config.stages.review = { ...config.stages.review, nextStage: "completed" as never };
    const tool = createStageAdvancer(config);
    const ctx = { session, _ctx: { sessionManager: { getBranch: () => [], getEntries: () => [] } } };
    const result = (await tool.execute({}, ctx as never)) as { success?: boolean; message?: string };
    // NOT stuck on summary_not_valid: the round/visit identity survives.
    expect(String(result.message)).not.toContain("summary_not_valid");
    expect(meta.currentStage).toBe("completed");
  });
});

describe("238 Phase 6: a fix-stage resume keeps the exit judgeable (DR-3-2)", () => {
  it("the fix evidence trio survives and checkFixExitEvidence reports NO fixed fix_injected_ids_missing", async () => {
    await initAuditLog(config);
    const summary = path.join(ROOT, "fix_summary.md");
    fs.writeFileSync(summary, "# fix summary\n", "utf-8");
    const report = roundReport(3);
    const meta = metaWith({
      currentStage: "fix" as never,
      fixInjectedOpenIds: [],
      reviewReportPathAtFixStart: report,
      reviewReportHashAtFixStart: protectedFixReportHash(fs.readFileSync(report, "utf-8")),
      summaries: { fix: { path: summary, hash: "h", status: "valid" } as never },
    });
    const newMeta = buildResumeMeta(meta, config);
    Object.assign(meta, newMeta);
    const violations = await checkFixExitEvidence(config, meta, {
      session: { updateMeta: (patch: Partial<SessionMeta>) => {
        Object.assign(meta, patch);
        return meta;
      } },
    });
    expect(violations.some((v) => v.code === "fix_injected_ids_missing")).toBe(false);
  });
});
