/**
 * 235 Phase 7 (D10): the three-evidence chain that makes `ready` mean
 * "deliverable changed ∧ code directories unchanged ∧ receipt binding holds".
 *
 * Two INDEPENDENT channels prove the code write-deny set (`allowedReadOnlyPaths`)
 * was left alone, and this suite pins both plus the availability rule that keeps
 * "no evidence" distinguishable from "clean":
 *
 * - (ii-a) the guard's GRANTED-write ledger (`meta.designReviewScopedWrites`),
 *   written by the dispatch-time reset and appended by every allowed write;
 * - (ii-b) the git-status DELTA against the dispatch-time baseline
 *   (`designReview.codeDenyBaseline`), skipped — never mixed — when the deny
 *   set changed mid-operation (DR-2-5).
 *
 * Deliberately NOT covered (the plan's boundary): `git_invariants` (N2) and the
 * `scope_violation` hard-failure logic (N3, only threaded through), plus the
 * false-positive suppression for a user/external tool editing code inside the
 * same window (the requirement freezes that at baseline-delta + audit).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  DesignReviewState,
  ExecFn,
  PipelineConfig,
  SessionMeta,
} from "../../types";
import { runVerification } from "../../core/auto-verifier";
import {
  coordinateDesignReview,
  type CoordinatorContext,
} from "../../core/design-review/coordinator";
import {
  computeHash,
  createInitialState,
  deriveReportPath,
} from "../../core/design-review/state";
import {
  computeBaselineSectionsHash,
  createStandaloneUpdateArtifact,
  deriveStandaloneReceiptPath,
  extractLegacyUpdateSections,
} from "../../core/design-review/update-artifact";
import { computeSectionHashes } from "../../core/design-review/section-hashes";
import { prepareUpdateDispatch } from "../../core/design-review/update-preparation";
import { resolveStageCodeDeny } from "../../core/write-scope/code-deny";
import {
  captureCodeDenyBaseline,
  parsePorcelainZ,
  type CodeDenyBaseline,
} from "../../core/write-scope/code-deny-baseline";
import {
  collectCodeDenyEvidence,
  selectWriteDrift,
} from "../../core/write-scope/code-deny-evidence";
import {
  SCOPED_WRITE_CAP,
  SCOPED_WRITE_RECORD_ATTEMPTS,
  readScopedWrites,
  recordScopedWrites,
  resetScopedWrites,
} from "../../core/write-scope/scoped-writes";
import { initAuditLog, __resetAuditDirPath } from "../../utils/auditLog";
import { __resetMemoryThrottle } from "../../utils/audit-throttle";
import {
  auditLogFileFor,
  makeStrictSession,
  makeTestConfig,
  makeTestMeta,
  reviewReportContent,
  standaloneReceiptContent,
} from "../helpers";

const PIPELINE_ID = "pipe-235-code-deny";
const REQUIREMENT_DOC = "docs/235_Bug.md";
/** Operation ids must be UUIDs for the standalone receipt derivation. */
const UPDATE_OP_ID = "77777777-7777-4777-8777-777777777777";
const REVIEW_OP_ID = "66666666-6666-4666-8666-666666666666";
const BASELINE_PLAN = "# Plan\n\n## Phase 1 — design\n\ninitial design content\n";
const REVISED_PLAN = "# Plan\n\n## Phase 1 — design\n\nrevised design content\n";
const ISSUE_ID = "DR-1-1";

// ─── audit helpers ───────────────────────────────────────────────────────────

function readAuditFile(root: string, pipelineId: string): string[] {
  try {
    return fs
      .readFileSync(auditLogFileFor(path.join(root, ".pi", "audit"), pipelineId), "utf-8")
      .split("\n")
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Every audit line naming `event`, from BOTH channels.
 *
 * The pipeline-scoped file is not enough: some events below (`scoped_writes_*`,
 * `design_review_write_drift`) carry no `pipelineId` field, and
 * `resolveAuditPipelineId` routes those to `system/log` — reading only the
 * per-pipeline directory would make the assertion pass vacuously.
 */
function auditLines(projectRoot: string, event: string): string[] {
  return [
    ...readAuditFile(projectRoot, PIPELINE_ID),
    ...readAuditFile(projectRoot, "system"),
  ].filter((line) => line.includes(event));
}

// ─── harness ─────────────────────────────────────────────────────────────────

type Harness = {
  projectRoot: string;
  planDoc: string;
  reportDoc: string;
  planHash: string;
  config: PipelineConfig;
  cleanup: () => void;
};

function makeHarness(): Harness {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dr-235-code-deny-"));
  fs.mkdirSync(path.join(projectRoot, "docs"), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, ".pi", "audit"), { recursive: true });
  const planDoc = path.join(projectRoot, "docs", "235_Bug_Plan.md");
  fs.writeFileSync(planDoc, BASELINE_PLAN, "utf-8");
  fs.writeFileSync(path.join(projectRoot, REQUIREMENT_DOC), "# Requirements\nx\n", "utf-8");

  const config = makeTestConfig({ projectRoot });
  // Audit routing must be live, or every `*(event)` assertion reads an empty
  // file and passes vacuously.
  void initAuditLog(config);

  const reportDoc = deriveReportPath(planDoc, 1);
  fs.writeFileSync(
    reportDoc,
    reviewReportContent({
      pipelineId: PIPELINE_ID,
      planDoc,
      round: 1,
      operationId: REVIEW_OP_ID,
      inputHash: computeHash(BASELINE_PLAN),
      verdict: "FAIL",
      issues: ["Missing error handling"],
    }),
    "utf-8",
  );

  return {
    projectRoot,
    planDoc,
    reportDoc,
    planHash: computeHash(BASELINE_PLAN),
    config,
    cleanup: () => {
      __resetAuditDirPath();
      fs.rmSync(projectRoot, { recursive: true, force: true });
    },
  };
}

/** Persist the two deliverables a dispatched standalone update must produce. */
function writeDeliverables(h: Harness, operationId: string): string {
  fs.writeFileSync(h.planDoc, REVISED_PLAN, "utf-8");
  const receiptDoc = deriveStandaloneReceiptPath(h.planDoc, 1, operationId);
  if (receiptDoc === null) throw new Error("cannot derive the standalone receipt path");
  fs.writeFileSync(
    receiptDoc,
    standaloneReceiptContent({
      pipelineId: PIPELINE_ID,
      planDoc: h.planDoc,
      reviewOperationId: REVIEW_OP_ID,
      reportDoc: h.reportDoc,
      round: 1,
      updateOperationId: operationId,
      baselinePlanHash: h.planHash,
      dispositions: [
        {
          issueId: ISSUE_ID,
          text: "Missing error handling",
          disposition: "fixed",
          justification: "added the error handling section",
        },
      ],
      // 229 Phase 3 (F3/B15): the entry declares the section the revision
      // actually changed, so the mechanical scope check has nothing to flag.
      changesMade: [`- ${ISSUE_ID}: Phase 1 — added the error handling section.`],
    }),
    "utf-8",
  );
  return receiptDoc;
}

/**
 * An `update_running` meta as the coordinator would have left it after a
 * dispatch, with the two (ii-a)/(ii-b) carriers under explicit control —
 * `undefined` models the LEGACY in-flight operation that has no evidence.
 */
function updateMeta(
  h: Harness,
  opts: {
    operationId?: string;
    granted?: readonly string[] | undefined;
    baseline?: CodeDenyBaseline | undefined;
    currentStage?: SessionMeta["currentStage"];
  } = {},
): SessionMeta {
  const operationId = opts.operationId ?? UPDATE_OP_ID;
  const base = createInitialState(h.planDoc, "menu", h.planHash, undefined, {
    pipelineId: PIPELINE_ID,
    requirementDoc: path.join(h.projectRoot, REQUIREMENT_DOC),
  });
  const now = Date.now();
  const artifact = createStandaloneUpdateArtifact(
    h.planDoc,
    1,
    operationId,
    extractLegacyUpdateSections(BASELINE_PLAN),
  );
  if (artifact === null) throw new Error("cannot pin the standalone artifact");

  const state: DesignReviewState = {
    ...base,
    phase: "update_running",
    reportDoc: h.reportDoc,
    updateBaselineSectionHashes: computeSectionHashes(BASELINE_PLAN),
    operation: {
      operationId,
      kind: "update",
      stageVisitId: now,
      attempt: 1,
      // Terminal: the D1 liveness gate must never defer this fixture.
      dispatchState: "completed",
      agentId: "agent-update-1",
      inputHash: "update-input-hash",
      round: 1,
      createdAt: now,
      updatedAt: now,
      updateArtifact: artifact,
    },
    reviewInputReceipt: {
      reviewIdentity: {
        pipelineId: PIPELINE_ID,
        planDoc: h.planDoc,
        authorizationId: base.authorizationId,
        round: 1,
        kind: "review",
        operationId: REVIEW_OP_ID,
        stageVisitId: 1,
      },
      reportDoc: h.reportDoc,
      reportHash: computeHash(fs.readFileSync(h.reportDoc, "utf-8")),
      inputPlanHash: h.planHash,
      issueIds: [ISSUE_ID],
    },
    ...(opts.baseline !== undefined ? { codeDenyBaseline: opts.baseline } : {}),
  };

  return makeTestMeta({
    currentStage: opts.currentStage ?? "plan",
    pipelineId: PIPELINE_ID,
    requirementDoc: path.join(h.projectRoot, REQUIREMENT_DOC),
    ...(opts.granted !== undefined
      ? {
          designReviewScopedWrites: {
            operationId,
            pipelineId: PIPELINE_ID,
            paths: [...opts.granted],
            recordedAt: now,
            updatedAt: now,
          },
        }
      : {}),
    designReview: state,
  });
}

/** A git-status sample standing in for the injected shell execution. */
function gitStatusFn(stdout: string, code = 0): ExecFn {
  return async (cmd, args, cwd) => {
    void cmd;
    void args;
    void cwd;
    return { stdout, stderr: "", code };
  };
}

/**
 * 235 CR-1-3: a REAL git execution for the cases that must observe git's own
 * untracked-file collapsing. Injected through the same `ExecFn` seam production
 * uses — the production modules still never fall back to `child_process`.
 */
const realGitExec: ExecFn = async (cmd, args, cwd) =>
  await new Promise((resolve) => {
    execFile(cmd, args, { cwd, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      const exitCode = error === null
        ? 0
        : typeof (error as { code?: unknown }).code === "number"
          ? (error as { code: number }).code
          : 1;
      resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), code: exitCode });
    });
  });

function cleanBaseline(h: Harness, overrides: Partial<CodeDenyBaseline> = {}): CodeDenyBaseline {
  return {
    capturedAt: Date.now(),
    paths: [],
    codeDeny: resolveStageCodeDeny(h.config, "plan"),
    ...overrides,
  };
}

let harness: Harness | undefined;

beforeEach(() => {
  // Throttles are process-local: a previous case must never supply this case's
  // window, or the "exactly one audit line" assertions read vacuously.
  __resetMemoryThrottle();
  harness = undefined;
});

afterEach(() => {
  harness?.cleanup();
  harness = undefined;
});

// ─── 1. the acceptance cases ─────────────────────────────────────────────────

describe("235 Phase 7: the code-directory evidence chain", () => {
  it("a granted src/ write during an update fails the update as code_deny_violation", async () => {
    harness = makeHarness();
    const h = harness;
    writeDeliverables(h, UPDATE_OP_ID);
    // The leak this requirement is about: the guard ALLOWED a src/** write
    // (misconfigured allowedReadOnlyPaths) and recorded it in the ledger.
    const meta = updateMeta(h, { granted: ["src/core/app.ts"] });

    const vr = await runVerification(h.config, meta, [], {
      execFn: gitStatusFn(""),
    });
    const out = vr.designReviewOutcome;
    expect(out?.kind).toBe("invalid");
    if (out?.kind === "invalid") {
      expect(out.failures).toHaveLength(1);
      expect(out.failures[0]!.detail).toContain("code_deny_violation");
      expect(out.failures[0]!.detail).toContain("src/core/app.ts");
    }
    const audits = auditLines(h.projectRoot, "design_review_code_deny_violation");
    expect(audits).toHaveLength(1);
    expect(audits[0]).toContain("source=granted");
    expect(audits[0]).toContain(`operationId=${UPDATE_OP_ID}`);
  });

  it("a git-status delta under codeDeny fails the update", async () => {
    harness = makeHarness();
    const h = harness;
    writeDeliverables(h, UPDATE_OP_ID);
    // The executor wrote nothing the guard saw, but the tree now shows a code
    // file that was NOT dirty at dispatch time — only the delta is blamed.
    const meta = updateMeta(h, {
      granted: [],
      baseline: cleanBaseline(h, { paths: ["src/pre-existing.ts"] }),
    });

    const vr = await runVerification(h.config, meta, [], {
      // `src/pre-existing.ts` is pre-existing dirt: NOT the update's write.
      execFn: gitStatusFn(" M src/pre-existing.ts\0 M src/leaked.ts\0"),
    });
    const out = vr.designReviewOutcome;
    expect(out?.kind).toBe("invalid");
    if (out?.kind === "invalid") {
      expect(out.failures[0]!.detail).toContain("code_deny_violation");
      expect(out.failures[0]!.detail).toContain("src/leaked.ts");
      // The baseline entry is subtracted, never reported.
      expect(out.failures[0]!.detail).not.toContain("src/pre-existing.ts");
    }

    // ── the SAME delta when the baseline already contains it does NOT fail ──
    __resetMemoryThrottle();
    const baselineHadIt = updateMeta(h, {
      granted: [],
      baseline: cleanBaseline(h, { paths: ["src/leaked.ts"] }),
    });
    const okRun = await runVerification(h.config, baselineHadIt, [], {
      execFn: gitStatusFn(" M src/leaked.ts\0"),
    });
    expect(okRun.designReviewOutcome?.kind).toBe("update");
    if (okRun.designReviewOutcome?.kind === "update") {
      expect(okRun.designReviewOutcome.status).toBe("ready");
    }
  });

  it("a new file inside an already-untracked deny directory fails the update", async () => {
    harness = makeHarness();
    const h = harness;
    writeDeliverables(h, UPDATE_OP_ID);

    // 235 CR-1-3: REAL git, because the bug only exists in git's own output
    // shape. A wholly-untracked deny directory is collapsed to ONE `?? src/`
    // entry by default; with `-uall` every file inside it is listed.
    const init = await realGitExec("git", ["init"], h.projectRoot);
    expect(init.code).toBe(0);
    fs.mkdirSync(path.join(h.projectRoot, "src", "generated"), { recursive: true });
    // NOT staged: at dispatch time the directory is already untracked as a whole.
    fs.writeFileSync(path.join(h.projectRoot, "src", "generated", "existing.ts"), "export const x = 1;\n", "utf-8");

    const codeDeny = resolveStageCodeDeny(h.config, "plan");
    const capture = await captureCodeDenyBaseline({
      execFn: realGitExec,
      projectRoot: h.projectRoot,
      codeDeny,
    });
    const baseline = capture.baseline;
    expect(baseline).toBeDefined();
    // `-uall` is what makes the baseline name the FILE — without it this is the
    // collapsed "src/generated/" entry and the delta below would be empty.
    expect(baseline!.paths).toContain("src/generated/existing.ts");
    expect(baseline!.paths).not.toContain("src/generated/");

    // The write the guard never saw (an external tool wrote it): same directory,
    // one new file. Only `-uall` makes this produce a delta.
    fs.writeFileSync(path.join(h.projectRoot, "src", "generated", "evil.ts"), "export const y = 2;\n", "utf-8");

    const evidence = await collectCodeDenyEvidence({
      projectRoot: h.projectRoot,
      codeDeny,
      baseline: baseline!,
      granted: { present: true, paths: [], truncated: false },
      execFn: realGitExec,
    });
    expect(evidence.crosscheckSkipped).toBeUndefined();
    expect(evidence.violations).toContain("src/generated/evil.ts");
    // The pre-existing file is baseline dirt, never blamed on this update.
    expect(evidence.violations).not.toContain("src/generated/existing.ts");
    expect(evidence.evidence).not.toBe("none");

    // …and the verifier refuses to certify the update: NOT `ready`.
    const meta = updateMeta(h, { granted: [], baseline: baseline! });
    const vr = await runVerification(h.config, meta, [], { execFn: realGitExec });
    const out = vr.designReviewOutcome;
    expect(out?.kind).toBe("invalid");
    if (out?.kind === "invalid") {
      expect(out.failures[0]!.detail).toContain("code_deny_violation");
      expect(out.failures[0]!.detail).toContain("src/generated/evil.ts");
    }
  });

  it("no execFn degrades to (ii-a) and audits code_deny_crosscheck_skipped", async () => {
    harness = makeHarness();
    const h = harness;
    writeDeliverables(h, UPDATE_OP_ID);
    // A dispatched operation with a healthy ledger but NO shell capability:
    // (ii-b) cannot run, (ii-a) still proves the negative.
    const meta = updateMeta(h, { granted: [], baseline: cleanBaseline(h) });

    const vr = await runVerification(h.config, meta, []);
    const out = vr.designReviewOutcome;
    expect(out?.kind).toBe("update");
    if (out?.kind === "update") {
      expect(out.status).toBe("ready");
    }
    const audits = auditLines(h.projectRoot, "code_deny_crosscheck_skipped");
    expect(audits).toHaveLength(1);
    expect(audits[0]).toContain("reason=exec_fn_unavailable");
  });

  it("a dispatched update always carries a baseline on BOTH dispatch paths", async () => {
    // ── path 1: the FAIL-consumption dispatch (handleFail) ──────────────────
    harness = makeHarness();
    const h = harness;
    const reviewMeta = makeTestMeta({
      currentStage: "design-review",
      pipelineId: PIPELINE_ID,
      requirementDoc: path.join(h.projectRoot, REQUIREMENT_DOC),
      designReview: {
        ...createInitialState(h.planDoc, "menu", h.planHash, undefined, {
          pipelineId: PIPELINE_ID,
          requirementDoc: path.join(h.projectRoot, REQUIREMENT_DOC),
        }),
        phase: "review_running",
        reportDoc: h.reportDoc,
        operation: {
          operationId: REVIEW_OP_ID,
          kind: "review",
          stageVisitId: Date.now(),
          attempt: 1,
          // Terminal: the review report already landed.
          dispatchState: "completed",
          agentId: "agent-review-1",
          inputHash: h.planHash,
          round: 1,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      },
    });
    const failSession = makeStrictSession(reviewMeta);
    const failCtx = coordinatorCtx(h, failSession);
    const sampleStageDeny = resolveStageCodeDeny(h.config, failSession.getMeta()!.currentStage);

    const r = await coordinateDesignReview(failCtx, failSession.getMeta()!, "settle");
    expect(r.status === "handled" && r.action).toBe("routed");

    const afterFail = failSession.getMeta()!;
    const updateOpId = afterFail.designReview!.operation!.operationId;
    expect(afterFail.designReview!.operation!.kind).toBe("update");
    const failBaseline = afterFail.designReview!.codeDenyBaseline;
    expect(failBaseline).toBeDefined();
    expect(failBaseline!.codeDeny).toEqual(sampleStageDeny);
    // The ledger reset proves the recorder RAN (recordedAt) with zero grants.
    expect(afterFail.designReviewScopedWrites?.operationId).toBe(updateOpId);
    expect(afterFail.designReviewScopedWrites?.paths).toEqual([]);
    expect(afterFail.designReviewScopedWrites?.recordedAt).toBeGreaterThan(0);

    // ── path 2: the `update_ready` retry dispatch (handleUpdateReady) ───────
    harness.cleanup();
    harness = makeHarness();
    const h2 = harness;
    const readyMeta = makeTestMeta({
      currentStage: "plan",
      pipelineId: PIPELINE_ID,
      requirementDoc: path.join(h2.projectRoot, REQUIREMENT_DOC),
      designReview: {
        ...createInitialState(h2.planDoc, "menu", h2.planHash, undefined, {
          pipelineId: PIPELINE_ID,
          requirementDoc: path.join(h2.projectRoot, REQUIREMENT_DOC),
        }),
        phase: "update_ready",
        round: 1,
      },
    });
    const readySession = makeStrictSession(readyMeta);
    const readyCtx = coordinatorCtx(h2, readySession);
    const readyStageDeny = resolveStageCodeDeny(h2.config, readySession.getMeta()!.currentStage);

    const r2 = await coordinateDesignReview(readyCtx, readySession.getMeta()!, "settle");
    expect(r2.status === "handled" && r2.action).toBe("routed");

    const afterReady = readySession.getMeta()!;
    const readyOpId = afterReady.designReview!.operation!.operationId;
    expect(afterReady.designReview!.codeDenyBaseline).toBeDefined();
    expect(afterReady.designReview!.codeDenyBaseline!.codeDeny).toEqual(readyStageDeny);
    expect(afterReady.designReviewScopedWrites?.operationId).toBe(readyOpId);
    expect(afterReady.designReviewScopedWrites?.paths).toEqual([]);
    expect(afterReady.designReviewScopedWrites?.recordedAt).toBeGreaterThan(0);
  });

  it("the baseline samples the SAME stage the verifier enforces", async () => {
    harness = makeHarness();
    const h = harness;
    // DR-2-5: the two stages resolve DIFFERENT deny sets, so a hardcoded
    // "plan" is observable. Inside the review round `currentStage` is
    // "design-review" — the sample must follow it.
    const config = h.config;
    config.stages["design-review"] = {
      ...config.stages["design-review"],
      allowedReadOnlyPaths: ["src/", "scripts/", "apps/"],
    } as PipelineConfig["stages"]["design-review"];
    config.stages["plan"] = {
      ...config.stages["plan"],
      allowedReadOnlyPaths: ["src/", "scripts/"],
    } as PipelineConfig["stages"]["plan"];

    const reviewStageDeny = resolveStageCodeDeny(config, "design-review");
    const planStageDeny = resolveStageCodeDeny(config, "plan");
    expect(reviewStageDeny).not.toEqual(planStageDeny);

    const base = createInitialState(h.planDoc, "menu", h.planHash, undefined, {
      pipelineId: PIPELINE_ID,
      requirementDoc: path.join(h.projectRoot, REQUIREMENT_DOC),
    });
    const prepared = await prepareUpdateDispatch({
      config,
      meta: makeTestMeta({
        currentStage: "design-review",
        pipelineId: PIPELINE_ID,
        requirementDoc: path.join(h.projectRoot, REQUIREMENT_DOC),
      }),
      baseState: { ...base, phase: "update_ready" },
      reportDoc: h.reportDoc,
      reportHash: computeHash(fs.readFileSync(h.reportDoc, "utf-8")),
      issues: ["Missing error handling"],
      issueIds: [ISSUE_ID],
      stageVisitId: Date.now(),
      execFn: gitStatusFn(""),
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;

    const baseline = prepared.candidate.codeDenyBaseline;
    expect(baseline).toBeDefined();
    expect(baseline!.codeDeny).toEqual(reviewStageDeny);
    // The hardcoded "plan" set must be absent from the sample.
    expect(baseline!.codeDeny).not.toEqual(planStageDeny);
  });

  it("a changed allowedReadOnlyPaths mid-operation skips the crosscheck instead of mixing sets", async () => {
    harness = makeHarness();
    const h = harness;
    writeDeliverables(h, UPDATE_OP_ID);
    // Baseline sampled over ["src/" ...] but the project narrowed the set
    // without "src/" while the operation was in flight → a delta would be
    // meaningless, so (ii-b) must refuse. (ii-a) keeps judging the CURRENT set.
    const meta = updateMeta(h, {
      baseline: cleanBaseline(h, { codeDeny: ["src/", "scripts/"] }),
      granted: ["scripts/tool.sh"],
    });
    h.config.stages["plan"] = {
      ...h.config.stages["plan"],
      allowedReadOnlyPaths: ["scripts/", "src/", "apps/"],
    } as PipelineConfig["stages"]["plan"];

    let gitCalls = 0;
    const vr = await runVerification(h.config, meta, [], {
      execFn: async () => {
        gitCalls += 1;
        return { stdout: " M scripts/tool.sh\0", stderr: "", code: 0 };
      },
    });

    // No mixed-set delta was trusted...
    expect(gitCalls).toBe(0);
    // ...and the CURRENT set still flags the granted scripts/ write.
    const out = vr.designReviewOutcome;
    expect(out?.kind).toBe("invalid");
    if (out?.kind === "invalid") {
      expect(out.failures[0]!.detail).toContain("code_deny_violation");
      expect(out.failures[0]!.detail).toContain("scripts/tool.sh");
    }

    // A CLEAN ledger under the same mismatch stays ready — the crosscheck is
    // skipped (audited), never turned into a failure.
    __resetMemoryThrottle();
    const cleanMeta = updateMeta(h, {
      baseline: cleanBaseline(h, { codeDeny: ["src/", "scripts/"] }),
      granted: [],
    });
    const cleanRun = await runVerification(h.config, cleanMeta, [], {
      execFn: gitStatusFn(""),
    });
    expect(cleanRun.designReviewOutcome?.kind).toBe("update");
    if (cleanRun.designReviewOutcome?.kind === "update") {
      expect(cleanRun.designReviewOutcome.status).toBe("ready");
    }
    const skipped = auditLines(h.projectRoot, "code_deny_crosscheck_skipped");
    expect(skipped.some((line) => line.includes("reason=code_deny_changed"))).toBe(true);
  });

  it("no evidence at all never yields ready", async () => {
    harness = makeHarness();
    const h = harness;
    writeDeliverables(h, UPDATE_OP_ID);
    // A LEGACY in-flight operation: no ledger reset and no baseline. The
    // deliverable and receipt binding are perfect — and it still must NOT be
    // certified, because nothing proves the code directories were left alone.
    const meta = updateMeta(h);

    const vr = await runVerification(h.config, meta, [], { execFn: gitStatusFn("") });
    const out = vr.designReviewOutcome;
    expect(out?.kind).toBe("invalid");
    if (out?.kind === "invalid") {
      expect(out.failures[0]!.detail).toContain("code_deny_evidence_unavailable");
    }
    const audits = auditLines(h.projectRoot, "code_deny_evidence_unavailable");
    expect(audits).toHaveLength(1);
    expect(audits[0]).toContain("crosscheckSkipped=no_baseline");
  });

  it("a clean update stays ready", async () => {
    harness = makeHarness();
    const h = harness;
    writeDeliverables(h, UPDATE_OP_ID);
    const meta = updateMeta(h, { granted: [], baseline: cleanBaseline(h) });

    const vr = await runVerification(h.config, meta, [], { execFn: gitStatusFn("") });
    const out = vr.designReviewOutcome;
    expect(out?.kind).toBe("update");
    if (out?.kind === "update") {
      expect(out.status).toBe("ready");
      expect(out.identity.operationId).toBe(UPDATE_OP_ID);
    }
    // Both channels available, nothing to report: no violation, no skip, no
    // unavailable-evidence line.
    expect(auditLines(h.projectRoot, "design_review_code_deny_violation")).toHaveLength(0);
    expect(auditLines(h.projectRoot, "code_deny_crosscheck_skipped")).toHaveLength(0);
    expect(auditLines(h.projectRoot, "code_deny_evidence_unavailable")).toHaveLength(0);
  });

  it("writes outside the deliverables but outside codeDeny only produce a drift audit", async () => {
    harness = makeHarness();
    const h = harness;
    writeDeliverables(h, UPDATE_OP_ID);
    // `docs/note.md` is neither a deliverable nor inside the deny set: the
    // update's write domain explicitly allows it, so it is EVIDENCE for the
    // next round — never a failure.
    const meta = updateMeta(h, {
      granted: ["docs/note.md", "docs/235_Bug_Plan.md"],
      baseline: cleanBaseline(h),
    });

    const vr = await runVerification(h.config, meta, [], { execFn: gitStatusFn("") });
    const out = vr.designReviewOutcome;
    expect(out?.kind).toBe("update");
    if (out?.kind === "update") {
      expect(out.status).toBe("ready");
    }
    expect(auditLines(h.projectRoot, "design_review_code_deny_violation")).toHaveLength(0);

    const drift = auditLines(h.projectRoot, "design_review_write_drift");
    expect(drift).toHaveLength(1);
    expect(drift[0]).toContain("paths=docs/note.md");
    // The plan is a DELIVERABLE: expected, never drift.
    expect(drift[0]).not.toContain("235_Bug_Plan.md");
  });
});

// ─── 2. (ii-b) sample + parse units ──────────────────────────────────────────

describe("235 Phase 7: the code-deny baseline sample", () => {
  it("parses -z output and keeps the NEW name of a rename", () => {
    expect(parsePorcelainZ("")).toEqual([]);
    expect(parsePorcelainZ(" M src/a.ts\0")).toEqual(["src/a.ts"]);
    expect(parsePorcelainZ("?? docs/new.md\0")).toEqual(["docs/new.md"]);
    // Rename: the ORIGINAL path is the next NUL field and must be consumed —
    // never mistaken for an entry of its own.
    expect(parsePorcelainZ("R  src/new.ts\0src/old.ts\0")).toEqual(["src/new.ts"]);
    // Copy behaves the same way.
    expect(parsePorcelainZ("C  src/copy.ts\0src/source.ts\0")).toEqual(["src/copy.ts"]);
    // De-duplicated, and a trailing NUL never yields an empty entry.
    expect(parsePorcelainZ(" M src/a.ts\0 M src/a.ts\0")).toEqual(["src/a.ts"]);
  });

  it("captureCodeDenyBaseline never shells out on its own", async () => {
    let calls = 0;
    const skippedExec = await captureCodeDenyBaseline({
      projectRoot: "/tmp/project",
      codeDeny: ["src/"],
      execFn: async () => {
        calls += 1;
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    expect(calls).toBe(1);
    expect(skippedExec.skipped).toBeUndefined();
    expect(skippedExec.baseline?.codeDeny).toEqual(["src/"]);

    // No injected shell ⇒ an honest skip, never a child_process fallback.
    const noExec = await captureCodeDenyBaseline({ projectRoot: "/tmp/project", codeDeny: ["src/"] });
    expect(noExec).toEqual({ skipped: "exec_fn_unavailable" });
    expect(noExec.baseline).toBeUndefined();
  });

  it("captureCodeDenyBaseline reports git_failed for a non-zero exit or a throw", () => {
    const failing = captureCodeDenyBaseline({
      projectRoot: "/tmp/project",
      codeDeny: ["src/"],
      execFn: async () => ({ stdout: "", stderr: "not a git repository", code: 128 }),
    });
    return failing.then((capture) => {
      expect(capture.skipped).toBe("git_failed");
      expect(capture.baseline).toBeUndefined();
    }).then(async () => {
      const throwing = await captureCodeDenyBaseline({
        projectRoot: "/tmp/project",
        codeDeny: ["src/"],
        execFn: async () => {
          throw new Error("spawn refused");
        },
      });
      expect(throwing.skipped).toBe("git_failed");
      expect(throwing.baseline).toBeUndefined();
    });
  });

  it("captureCodeDenyBaseline samples exactly the deny set and an empty set samples nothing", async () => {
    const seen: { cmd: string; args: string[]; cwd: string }[] = [];
    const capture = await captureCodeDenyBaseline({
      projectRoot: "/tmp/project",
      codeDeny: ["src/", "scripts/"],
      execFn: async (cmd, args, cwd) => {
        seen.push({ cmd, args, cwd });
        return { stdout: " M src/a.ts\0", stderr: "", code: 0 };
      },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.cmd).toBe("git");
    // 235 CR-1-3: `-uall` is part of the frozen argv — without it a wholly
    // untracked deny directory collapses into one `?? dir/` entry.
    expect(seen[0]!.args).toEqual(["status", "--porcelain", "-z", "-uall", "--", "src/", "scripts/"]);
    expect(seen[0]!.cwd).toBe("/tmp/project");
    expect(capture.baseline?.paths).toEqual(["src/a.ts"]);

    let emptyCalls = 0;
    const empty = await captureCodeDenyBaseline({
      projectRoot: "/tmp/project",
      codeDeny: [],
      execFn: async () => {
        emptyCalls += 1;
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    // An empty deny set has nothing to prove: sampling the whole tree would
    // blame unrelated dirt.
    expect(emptyCalls).toBe(0);
    expect(empty.baseline).toEqual({ capturedAt: expect.any(Number), paths: [], codeDeny: [] });
  });
});

// ─── 3. the evidence combiner truth table ────────────────────────────────────

describe("235 Phase 7: collectCodeDenyEvidence", () => {
  const noGranted = { present: false, paths: [], truncated: false };
  const emptyGranted = { present: true, paths: [], truncated: false };

  it("distinguishes AVAILABILITY (evidence) from CONTRIBUTION (source)", async () => {
    // Both channels available, nothing found → evidence both, source none.
    const clean = await collectCodeDenyEvidence({
      projectRoot: "/tmp/project",
      codeDeny: ["src/"],
      baseline: { capturedAt: 1, paths: [], codeDeny: ["src/"] },
      granted: emptyGranted,
      execFn: gitStatusFn(""),
    });
    expect(clean).toEqual({ violations: [], source: "none", evidence: "both" });

    // No channel at all → evidence none, and the caller must refuse.
    const none = await collectCodeDenyEvidence({
      projectRoot: "/tmp/project",
      codeDeny: ["src/"],
      granted: noGranted,
    });
    expect(none.violations).toEqual([]);
    expect(none.evidence).toBe("none");
    expect(none.source).toBe("none");
    expect(none.crosscheckSkipped).toBe("no_baseline");

    // Ledger only: (ii-b) skipped for lack of an exec ⇒ evidence granted.
    const grantedOnly = await collectCodeDenyEvidence({
      projectRoot: "/tmp/project",
      codeDeny: ["src/"],
      baseline: { capturedAt: 1, paths: [], codeDeny: ["src/"] },
      granted: { present: true, paths: ["src/x.ts"], truncated: false },
    });
    expect(grantedOnly.evidence).toBe("granted");
    expect(grantedOnly.source).toBe("granted");
    expect(grantedOnly.crosscheckSkipped).toBe("exec_fn_unavailable");
    expect(grantedOnly.violations).toEqual(["src/x.ts"]);
  });

  it("merges both channels into one sorted, de-duplicated violation list", async () => {
    const both = await collectCodeDenyEvidence({
      projectRoot: "/tmp/project",
      codeDeny: ["src/", "scripts/"],
      baseline: { capturedAt: 1, paths: [], codeDeny: ["src/", "scripts/"] },
      granted: { present: true, paths: ["src/b.ts", "docs/note.md"], truncated: false },
      execFn: gitStatusFn(" M src/a.ts\0 M src/b.ts\0"),
    });
    expect(both.evidence).toBe("both");
    expect(both.source).toBe("both");
    expect(both.violations).toEqual(["src/a.ts", "src/b.ts"]);
    expect(both.crosscheckSkipped).toBeUndefined();
  });

  it("refuses to compare two different deny sets (DR-2-5)", async () => {
    let gitCalls = 0;
    const changed = await collectCodeDenyEvidence({
      projectRoot: "/tmp/project",
      codeDeny: ["src/", "scripts/", "apps/"],
      baseline: { capturedAt: 1, paths: [], codeDeny: ["src/", "scripts/"] },
      granted: emptyGranted,
      execFn: async () => {
        gitCalls += 1;
        return { stdout: " M apps/new.ts\0", stderr: "", code: 0 };
      },
    });
    expect(gitCalls).toBe(0);
    expect(changed.crosscheckSkipped).toBe("code_deny_changed");
    // (ii-a) still filters against the CURRENT set.
    expect(changed.evidence).toBe("granted");

    // Set equality is order-insensitive: the same members never skip.
    const reordered = await collectCodeDenyEvidence({
      projectRoot: "/tmp/project",
      codeDeny: ["scripts/", "src/"],
      baseline: { capturedAt: 1, paths: [], codeDeny: ["src/", "scripts/"] },
      granted: emptyGranted,
      execFn: gitStatusFn(""),
    });
    expect(reordered.crosscheckSkipped).toBeUndefined();
    expect(reordered.evidence).toBe("both");
  });

  it("a git failure keeps (ii-a) usable and reports the skip", async () => {
    const failed = await collectCodeDenyEvidence({
      projectRoot: "/tmp/project",
      codeDeny: ["src/"],
      baseline: { capturedAt: 1, paths: [], codeDeny: ["src/"] },
      granted: emptyGranted,
      execFn: gitStatusFn("", 128),
    });
    expect(failed.crosscheckSkipped).toBe("git_failed");
    expect(failed.evidence).toBe("granted");
    expect(failed.violations).toEqual([]);
  });

  it("selectWriteDrift ignores deliverables and the deny set", () => {
    const drift = selectWriteDrift({
      granted: {
        present: true,
        paths: ["docs/plan.md", "src/a.ts", "docs/scratch.md", "docs/scratch.md"],
        truncated: false,
      },
      codeDeny: ["src/"],
      deliverables: ["docs/plan.md"],
    });
    expect(drift).toEqual(["docs/scratch.md"]);
    // No ledger ⇒ no drift claim at all (absence is not "nothing drifted").
    expect(selectWriteDrift({ granted: noGranted, codeDeny: ["src/"], deliverables: [] })).toEqual([]);
  });
});

// ─── 4. the granted-write ledger ─────────────────────────────────────────────

describe("235 Phase 7: the granted-write ledger", () => {
  it("separates 'no recorder' from 'zero writes'", () => {
    const meta = makeTestMeta({ pipelineId: PIPELINE_ID });
    // Absent record ⇒ no evidence.
    expect(readScopedWrites(meta, "op-1", PIPELINE_ID)).toEqual({
      present: false,
      paths: [],
      truncated: false,
    });

    const recorded = makeTestMeta({
      pipelineId: PIPELINE_ID,
      designReviewScopedWrites: {
        operationId: "op-1",
        pipelineId: PIPELINE_ID,
        paths: [],
        recordedAt: 1,
        updatedAt: 1,
      },
    });
    // Present with an EMPTY list ⇒ "the recorder ran and granted zero writes".
    expect(readScopedWrites(recorded, "op-1", PIPELINE_ID)).toEqual({
      present: true,
      paths: [],
      truncated: false,
    });
  });

  it("self-invalidates on a foreign operation or pipeline period", () => {
    const meta = makeTestMeta({
      pipelineId: PIPELINE_ID,
      designReviewScopedWrites: {
        operationId: "op-1",
        pipelineId: PIPELINE_ID,
        paths: ["docs/a.md"],
        recordedAt: 1,
        updatedAt: 1,
      },
    });
    expect(readScopedWrites(meta, "op-2", PIPELINE_ID).present).toBe(false);
    expect(readScopedWrites(meta, "op-1", "pipe-other").present).toBe(false);
    expect(readScopedWrites(meta, "op-1", PIPELINE_ID).paths).toEqual(["docs/a.md"]);

    // A LEGACY record without a period stamp stays usable for its operation.
    const legacy = makeTestMeta({
      pipelineId: PIPELINE_ID,
      designReviewScopedWrites: {
        operationId: "op-1",
        paths: ["docs/a.md"],
        recordedAt: 1,
        updatedAt: 1,
      },
    });
    expect(readScopedWrites(legacy, "op-1", PIPELINE_ID).present).toBe(true);
  });

  it("the reset stamps an EMPTY record so the next operation starts provably clean", () => {
    const patch = resetScopedWrites("op-new", PIPELINE_ID);
    expect(patch.designReviewScopedWrites?.operationId).toBe("op-new");
    expect(patch.designReviewScopedWrites?.pipelineId).toBe(PIPELINE_ID);
    expect(patch.designReviewScopedWrites?.paths).toEqual([]);
    expect(patch.designReviewScopedWrites?.recordedAt).toBeGreaterThan(0);
  });

  it("de-duplicates and preserves the dispatch-time recordedAt", async () => {
    harness = makeHarness();
    const h = harness;
    const session = makeStrictSession(
      makeTestMeta({
        pipelineId: PIPELINE_ID,
        designReviewScopedWrites: {
          operationId: "op-1",
          pipelineId: PIPELINE_ID,
          paths: ["docs/a.md"],
          recordedAt: 111,
          updatedAt: 111,
        },
      }),
    );

    const result = await recordScopedWrites(session, "op-1", ["docs/a.md", "docs/b.md", "docs/b.md"]);
    expect(result).toBe("recorded");
    const stored = session.getMeta()!.designReviewScopedWrites!;
    expect(stored.paths).toEqual(["docs/a.md", "docs/b.md"]);
    // `recordedAt` proves WHEN the recorder first ran — never re-stamped.
    expect(stored.recordedAt).toBe(111);
    expect(stored.updatedAt).toBeGreaterThan(0);
    expect(stored.pipelineId).toBe(PIPELINE_ID);
  });

  it("caps the ledger and audits the truncation", async () => {
    harness = makeHarness();
    const h = harness;
    const session = makeStrictSession(makeTestMeta({ pipelineId: PIPELINE_ID }));
    const paths = Array.from({ length: SCOPED_WRITE_CAP + 25 }, (_v, i) => `docs/f${String(i)}.md`);

    const result = await recordScopedWrites(session, "op-cap", paths);
    expect(result).toBe("recorded");
    const stored = session.getMeta()!.designReviewScopedWrites!;
    expect(stored.paths).toHaveLength(SCOPED_WRITE_CAP);
    expect(stored.truncated).toBe(true);
    // Truncation weakens (ii-a) — it must never be silent.
    expect(auditLines(h.projectRoot, "scoped_writes_truncated")).toHaveLength(1);

    // A later call cannot re-open the cap and never re-audits the same event.
    const again = await recordScopedWrites(session, "op-cap", ["docs/late.md"]);
    expect(again).toBe("recorded");
    expect(session.getMeta()!.designReviewScopedWrites!.paths).toHaveLength(SCOPED_WRITE_CAP);
    expect(auditLines(h.projectRoot, "scoped_writes_truncated")).toHaveLength(1);
  });

  it("an idempotent re-record writes nothing and burns no attempt", async () => {
    const writes: Array<Partial<SessionMeta>> = [];
    let current = makeTestMeta({
      pipelineId: PIPELINE_ID,
      designReviewScopedWrites: {
        operationId: "op-1",
        pipelineId: PIPELINE_ID,
        paths: ["docs/a.md"],
        recordedAt: 111,
        updatedAt: 111,
      },
    });
    const session = {
      getMeta: () => current,
      updateMeta: (patch: Partial<SessionMeta>) => {
        writes.push(patch);
        current = { ...current, ...patch };
        return current;
      },
    };

    const result = await recordScopedWrites(session, "op-1", ["docs/a.md"]);
    expect(result).toBe("recorded");
    expect(writes).toHaveLength(0);
  });

  it("a busy meta lock is retried, and a final failure is audited as dropped", async () => {
    harness = makeHarness();
    const h = harness;
    // Production semantics: `updateMeta` returns undefined on a busy lock and
    // writes NOTHING.
    let attempts = 0;
    const meta = makeTestMeta({ pipelineId: PIPELINE_ID });
    const session = {
      getMeta: () => meta,
      updateMeta: (_patch: Partial<SessionMeta>) => {
        attempts += 1;
        return undefined;
      },
    };

    const result = await recordScopedWrites(session, "op-busy", ["docs/a.md"]);
    expect(result).toBe("dropped");
    expect(attempts).toBe(SCOPED_WRITE_RECORD_ATTEMPTS);
    const audits = auditLines(h.projectRoot, "scoped_write_record_dropped");
    expect(audits).toHaveLength(1);
    expect(audits[0]).toContain(`attempts=${String(SCOPED_WRITE_RECORD_ATTEMPTS)}`);
    expect(audits[0]).toContain("attemptedPaths=docs/a.md");
  });

  it("a retry re-reads the latest meta instead of overwriting a concurrent writer", async () => {
    let attempt = 0;
    let current = makeTestMeta({
      pipelineId: PIPELINE_ID,
      designReviewScopedWrites: {
        operationId: "op-1",
        pipelineId: PIPELINE_ID,
        paths: ["docs/a.md"],
        recordedAt: 111,
        updatedAt: 111,
      },
    });
    const session = {
      getMeta: () => current,
      updateMeta: (patch: Partial<SessionMeta>) => {
        attempt += 1;
        if (attempt === 1) {
          // Another writer claimed the store between read and write: the lock
          // is busy, so nothing lands and this caller must re-read.
          current = {
            ...current,
            designReviewScopedWrites: {
              ...current.designReviewScopedWrites!,
              paths: ["docs/a.md", "docs/concurrent.md"],
            },
          };
          return undefined;
        }
        current = { ...current, ...patch };
        return current;
      },
    };

    const result = await recordScopedWrites(session, "op-1", ["docs/b.md"]);
    expect(result).toBe("recorded");
    expect(attempt).toBe(2);
    // The concurrent entry survives: the merge base is the FRESH read.
    expect(current.designReviewScopedWrites!.paths).toEqual([
      "docs/a.md",
      "docs/concurrent.md",
      "docs/b.md",
    ]);
    expect(current.designReviewScopedWrites!.recordedAt).toBe(111);
  });

  it("a record from ANOTHER operation is replaced, not merged", async () => {
    let current = makeTestMeta({
      pipelineId: PIPELINE_ID,
      designReviewScopedWrites: {
        operationId: "op-old",
        pipelineId: PIPELINE_ID,
        paths: ["docs/stale.md"],
        recordedAt: 1,
        updatedAt: 1,
      },
    });
    const session = {
      getMeta: () => current,
      updateMeta: (patch: Partial<SessionMeta>) => {
        current = { ...current, ...patch };
        return current;
      },
    };

    const result = await recordScopedWrites(session, "op-new", ["docs/a.md"]);
    expect(result).toBe("recorded");
    expect(current.designReviewScopedWrites!.operationId).toBe("op-new");
    expect(current.designReviewScopedWrites!.paths).toEqual(["docs/a.md"]);
    expect(current.designReviewScopedWrites!.recordedAt).not.toBe(1);
  });
});

// ─── shared coordinator harness ─────────────────────────────────────────────

/** The coordinator context both dispatch paths are driven through. */
function coordinatorCtx(h: Harness, session: ReturnType<typeof makeStrictSession>): CoordinatorContext {
  return {
    config: h.config,
    session,
    ui: { notify: () => {} },
    pi: { sendUserMessage: () => {} },
    // 235 D10: the injected shell sample always succeeds; the dispatch
    // assertions only care that a baseline was TAKEN and committed.
    verificationOptions: { execFn: gitStatusFn("") },
    spawnOverride: async () => ({
      spawned: true,
      fallback: false,
      deferred: false,
      agentId: "agent-235-dispatch",
      dispatchOutcome: "spawned_id" as const,
    }),
  };
}