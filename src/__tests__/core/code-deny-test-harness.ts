/**
 * @module __tests__/core/code-deny-test-harness
 * 236 Phase 1 (CR-1-9 / CR-2-2): the ONE shared fixture harness behind the
 * three themed code-deny suites — the verdict chain
 * (`design-review-code-deny-evidence.test.ts`), baseline sampling/parsing
 * (`design-review-code-deny-baseline.test.ts`) and the granted-write ledger
 * (`design-review-scoped-writes.test.ts`). Everything below was moved verbatim
 * from the former single 1182-line evidence suite; this module is NOT a
 * `.test.ts`, so `bun test` never runs it as a suite.
 */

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
import {
  computeHash,
  createInitialState,
  deriveReportPath,
} from "../../core/design-review/state";
import {
  createStandaloneUpdateArtifact,
  deriveStandaloneReceiptPath,
  extractLegacyUpdateSections,
} from "../../core/design-review/update-artifact";
import { computeSectionHashes } from "../../core/design-review/section-hashes";
import { resolveStageCodeDeny } from "../../core/write-scope/code-deny";
import type { CodeDenyBaseline } from "../../core/write-scope/code-deny-baseline";
import { initAuditLog, __resetAuditDirPath } from "../../utils/auditLog";
import {
  auditLogFileFor,
  makeTestConfig,
  makeTestMeta,
  reviewReportContent,
  standaloneReceiptContent,
} from "../helpers";

export const PIPELINE_ID = "pipe-235-code-deny";
export const REQUIREMENT_DOC = "docs/235_Bug.md";
/** Operation ids must be UUIDs for the standalone receipt derivation. */
export const UPDATE_OP_ID = "77777777-7777-4777-8777-777777777777";
export const REVIEW_OP_ID = "66666666-6666-4666-8666-666666666666";
export const BASELINE_PLAN = "# Plan\n\n## Phase 1 — design\n\ninitial design content\n";
export const REVISED_PLAN = "# Plan\n\n## Phase 1 — design\n\nrevised design content\n";
export const ISSUE_ID = "DR-1-1";

// ─── audit helpers ───────────────────────────────────────────────────────────

export function readAuditFile(root: string, pipelineId: string): string[] {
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
export function auditLines(projectRoot: string, event: string): string[] {
  return [
    ...readAuditFile(projectRoot, PIPELINE_ID),
    ...readAuditFile(projectRoot, "system"),
  ].filter((line) => line.includes(event));
}

// ─── harness ─────────────────────────────────────────────────────────────────

export type Harness = {
  projectRoot: string;
  planDoc: string;
  reportDoc: string;
  planHash: string;
  config: PipelineConfig;
  cleanup: () => void;
};

export function makeHarness(): Harness {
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
export function writeDeliverables(h: Harness, operationId: string): string {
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
export function updateMeta(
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
export function gitStatusFn(stdout: string, code = 0): ExecFn {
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
 *
 * 236 CR-2-1: the child git runs with GIT_CONFIG_GLOBAL/GIT_CONFIG_SYSTEM
 * pointed at `os.devNull`, so ambient host config (e.g.
 * `status.showUntrackedFiles = all`) can never mask a missing `-uall` — the
 * collapse reproduction is decided ONLY by the code under test.
 */
export const realGitExec: ExecFn = async (cmd, args, cwd) =>
  await new Promise((resolve) => {
    execFile(
      cmd,
      args,
      {
        cwd,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull },
      },
      (error, stdout, stderr) => {
        const exitCode = error === null
          ? 0
          : typeof (error as { code?: unknown }).code === "number"
            ? (error as { code: number }).code
            : 1;
        resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), code: exitCode });
      },
    );
  });

export function cleanBaseline(h: Harness, overrides: Partial<CodeDenyBaseline> = {}): CodeDenyBaseline {
  return {
    capturedAt: Date.now(),
    paths: [],
    codeDeny: resolveStageCodeDeny(h.config, "plan"),
    ...overrides,
  };
}
