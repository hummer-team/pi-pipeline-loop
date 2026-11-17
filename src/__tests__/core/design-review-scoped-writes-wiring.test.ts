/**
 * 235 Phase 7 (D10, ii-a) — the granted-write ledger across the REAL wiring.
 *
 * `design-review-code-deny-evidence.test.ts` proves the evidence MATH with
 * injected snapshots. This suite proves the two pieces of wiring that the math
 * depends on and that a unit injection cannot cover:
 *
 * 1. CROSS-SESSION. The design-review executor runs as a CHILD session, so the
 *    guard records its granted writes through the child's own
 *    `session.updateMeta`. The verdict is computed by the OWNER. If the record
 *    did not reach the shared store, (ii-a) would read `present: false` and the
 *    requirement's core leak (a `src/**` write the guard granted under a
 *    misconfigured `allowedReadOnlyPaths`) would certify as `ready`.
 * 2. LOCK CONTENTION. `session.updateMeta` answers `undefined` on a busy lock
 *    and writes NOTHING. The guard must never re-block an already-granted write
 *    because of it, must retry a bounded number of times, and must leave an
 *    audited "dropped" trail instead of a fabricated ledger.
 *
 * Deliberately NOT covered: the evidence truth table, the `-z` parse, the
 * baseline sample and the drift selection (see the evidence suite), plus
 * `git_invariants` (N2) and the `scope_violation` hard failure (N3).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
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
import { createToolGuard } from "../../core/tool-guard";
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
import {
  collectCodeDenyEvidence,
  type CodeDenyEvidence,
} from "../../core/write-scope/code-deny-evidence";
import {
  SCOPED_WRITE_RECORD_ATTEMPTS,
  readScopedWrites,
} from "../../core/write-scope/scoped-writes";
import { initAuditLog, __resetAuditDirPath } from "../../utils/auditLog";
import { __resetMemoryThrottle } from "../../utils/audit-throttle";
import {
  auditLogFileFor,
  createMockCtx,
  makeTestConfig,
  makeTestMeta,
  reviewReportContent,
  standaloneReceiptContent,
} from "../helpers";

const PIPELINE_ID = "pipe-235-scoped-wiring";
const REQUIREMENT_DOC = "docs/235_Bug.md";
/** Operation ids must be UUIDs for the standalone receipt derivation. */
const UPDATE_OP_ID = "77777777-7777-4777-8777-777777777777";
const REVIEW_OP_ID = "66666666-6666-4666-8666-666666666666";
const ISSUE_ID = "DR-1-1";
const BASELINE_PLAN = "# Plan\n\n## Phase 1 — design\n\ninitial design content\n";
const REVISED_PLAN = "# Plan\n\n## Phase 1 — design\n\nrevised design content\n";
/** The deny set the project is SUPPOSED to ship (the D5 default). */
const CORRECT_CODE_DENY = ["src/", "scripts/"];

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
 * Every audit line naming `event`, from BOTH routing channels.
 *
 * `scoped_write_record_dropped` carries no `pipelineId` field, so
 * `resolveAuditPipelineId` routes it to `system/log`; reading only the
 * per-pipeline file would make the assertion pass vacuously.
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
  // `os.tmpdir()` is a SYMLINK on macOS (`/var` → `/private/var`). The guard
  // canonicalizes every write target before judging the scope, so a lexical
  // projectRoot would resolve outside itself and every write here would be
  // refused as `outside_root` — masking the grant this suite must observe.
  const projectRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "dr-235-wiring-"));
  fs.mkdirSync(path.join(projectRoot, "docs"), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, "src", "core"), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, ".pi", "audit"), { recursive: true });
  const planDoc = path.join(projectRoot, "docs", "235_Bug_Plan.md");
  fs.writeFileSync(planDoc, BASELINE_PLAN, "utf-8");
  fs.writeFileSync(path.join(projectRoot, REQUIREMENT_DOC), "# Requirements\nx\n", "utf-8");

  const config = makeTestConfig({ projectRoot });
  // Audit routing must be live, or the dropped-record assertion reads nothing.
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

/**
 * A stage config with an EXPLICIT deny set.
 *
 * An explicit `allowedReadOnlyPaths` REPLACES the built-in default (D5), so the
 * empty list is the "misconfigured stage" this suite needs: the guard has no
 * reason to refuse `src/**`.
 */
function withStageCodeDeny(
  config: PipelineConfig,
  codeDeny: readonly string[],
): PipelineConfig {
  return {
    ...config,
    stages: {
      ...config.stages,
      plan: {
        ...config.stages["plan"],
        allowedReadOnlyPaths: [...codeDeny],
      } as PipelineConfig["stages"]["plan"],
    },
  } as PipelineConfig;
}

/**
 * The `update_running` meta a dispatch leaves behind, with the dispatch-time
 * ledger reset already committed (that reset is the whole point of (ii-a)'s
 * "recorder ran" evidence).
 *
 * @param baselineCodeDeny - The deny set the baseline was SAMPLED over. It is
 *   passed explicitly because a dispatch under a misconfigured stage samples a
 *   different set than the one verification later enforces (DR-2-5).
 */
function dispatchedUpdateMeta(
  h: Harness,
  baselineCodeDeny: readonly string[],
): SessionMeta {
  const base = createInitialState(h.planDoc, "menu", h.planHash, undefined, {
    pipelineId: PIPELINE_ID,
    requirementDoc: path.join(h.projectRoot, REQUIREMENT_DOC),
  });
  const now = Date.now();
  const artifact = createStandaloneUpdateArtifact(
    h.planDoc,
    1,
    UPDATE_OP_ID,
    extractLegacyUpdateSections(BASELINE_PLAN),
  );
  if (artifact === null) throw new Error("cannot pin the standalone artifact");

  const state: DesignReviewState = {
    ...base,
    phase: "update_running",
    reportDoc: h.reportDoc,
    updateBaselineSectionHashes: computeSectionHashes(BASELINE_PLAN),
    // Sampled at dispatch over whatever set was configured THEN.
    codeDenyBaseline: { capturedAt: now, paths: [], codeDeny: [...baselineCodeDeny] },
    operation: {
      operationId: UPDATE_OP_ID,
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
  };

  return makeTestMeta({
    currentStage: "plan",
    pipelineId: PIPELINE_ID,
    requirementDoc: path.join(h.projectRoot, REQUIREMENT_DOC),
    // The dispatch-time reset (`resetScopedWrites`): present + zero paths.
    designReviewScopedWrites: {
      operationId: UPDATE_OP_ID,
      pipelineId: PIPELINE_ID,
      paths: [],
      recordedAt: now,
      updatedAt: now,
    },
    designReview: state,
  });
}

/** Persist the two deliverables a dispatched standalone update must produce. */
function writeUpdateDeliverables(h: Harness): void {
  fs.writeFileSync(h.planDoc, REVISED_PLAN, "utf-8");
  const receiptDoc = deriveStandaloneReceiptPath(h.planDoc, 1, UPDATE_OP_ID);
  if (receiptDoc === null) throw new Error("cannot derive the standalone receipt path");
  fs.writeFileSync(
    receiptDoc,
    standaloneReceiptContent({
      pipelineId: PIPELINE_ID,
      planDoc: h.planDoc,
      reviewOperationId: REVIEW_OP_ID,
      reportDoc: h.reportDoc,
      round: 1,
      updateOperationId: UPDATE_OP_ID,
      baselinePlanHash: h.planHash,
      dispositions: [
        {
          issueId: ISSUE_ID,
          text: "Missing error handling",
          disposition: "fixed",
          justification: "added the error handling section",
        },
      ],
      changesMade: [`- ${ISSUE_ID}: Phase 1 — added the error handling section.`],
    }),
    "utf-8",
  );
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

// ─── 1. cross-session wiring ─────────────────────────────────────────────────

describe("235 Phase 7 (ii-a): the granted-write ledger crosses the session boundary", () => {
  it("a granted src/ write recorded in the child session fails the owner update as code_deny_violation", async () => {
    harness = makeHarness();
    const h = harness;
    // The stage is MISCONFIGURED (`allowedReadOnlyPaths: []` replaces the
    // default), which is exactly how the leak this requirement is about
    // happens: the guard has no deny entry to refuse `src/**`.
    const misconfigured = withStageCodeDeny(h.config, []);
    expect(resolveStageCodeDeny(misconfigured, "plan")).toEqual([]);

    const meta = dispatchedUpdateMeta(h, resolveStageCodeDeny(misconfigured, "plan"));

    // ── the executor's session: a CHILD, as the design-review spawn is ──────
    const childCtx = createMockCtx(meta, {
      sessionHeader: { parentSession: "/tmp/owner-235-wiring.jsonl" },
      sessionName: "design-review-update#a1b2c3d4",
    });
    childCtx.toolCall = {
      name: "write",
      arguments: {
        file_path: path.join(h.projectRoot, "src", "core", "app.ts"),
        content: "export const leaked = 1;\n",
      },
    };
    const guard = createToolGuard(misconfigured);
    const guardResult = await guard.handler(childCtx as never);
    // GRANTED — this is the leak, not a guard failure.
    expect(guardResult).toBeUndefined();

    // The record reached the CHILD's session meta, i.e. the shared store the
    // owner commits into. Nothing was injected by the test at this point.
    const childMeta = childCtx.session.getMeta();
    expect(readScopedWrites(childMeta, UPDATE_OP_ID, PIPELINE_ID)).toEqual({
      present: true,
      paths: ["src/core/app.ts"],
      truncated: false,
    });

    // ── the owner's verification of the SAME operation ─────────────────────
    // The project corrected the stage (the deny set now has `src/`), and the
    // baseline was sampled over the OLD (empty) set, so (ii-b) must refuse to
    // mix sets — (ii-a) alone must carry the violation.
    writeUpdateDeliverables(h);
    const corrected = withStageCodeDeny(h.config, CORRECT_CODE_DENY);
    const vr = await runVerification(corrected, childMeta, [], { execFn: gitStatusFn("") });

    const out = vr.designReviewOutcome;
    expect(out?.kind).toBe("invalid");
    if (out?.kind === "invalid") {
      expect(out.failures).toHaveLength(1);
      expect(out.failures[0]!.detail).toContain("code_deny_violation");
      // The path came from the ledger record the CHILD wrote.
      expect(out.failures[0]!.detail).toContain("src/core/app.ts");
    }

    const audits = auditLines(h.projectRoot, "design_review_code_deny_violation");
    expect(audits).toHaveLength(1);
    expect(audits[0]).toContain("source=granted");
    expect(audits[0]).toContain(`operationId=${UPDATE_OP_ID}`);
    expect(audits[0]).toContain("paths=src/core/app.ts");

    // The owner-side combiner agrees, and reports the set mismatch instead of
    // silently comparing two different deny sets.
    const evidence: CodeDenyEvidence = await collectCodeDenyEvidence({
      projectRoot: h.projectRoot,
      codeDeny: resolveStageCodeDeny(corrected, childMeta.currentStage),
      baseline: childMeta.designReview!.codeDenyBaseline,
      granted: readScopedWrites(childMeta, UPDATE_OP_ID, PIPELINE_ID),
      execFn: gitStatusFn(""),
    });
    expect(evidence.violations).toEqual(["src/core/app.ts"]);
    expect(evidence.source).toBe("granted");
    expect(evidence.crosscheckSkipped).toBe("code_deny_changed");
  });
});

// ─── 2. lock contention ──────────────────────────────────────────────────────

describe("235 Phase 7 (ii-a): a busy meta lock never re-blocks a granted write", () => {
  it("a busy meta lock records are retried and audited as dropped on final failure", async () => {
    harness = makeHarness();
    const h = harness;
    // A correctly configured stage: the write below is a LEGITIMATE update
    // write (in-root, outside the deny set) that the guard grants.
    const config = withStageCodeDeny(h.config, CORRECT_CODE_DENY);
    const meta = dispatchedUpdateMeta(h, resolveStageCodeDeny(config, "plan"));

    const ctx = createMockCtx(meta);
    ctx.toolCall = {
      name: "write",
      arguments: {
        file_path: path.join(h.projectRoot, "docs", "note.md"),
        content: "note\n",
      },
    };
    // Production lock semantics: `updateMeta` answers `undefined` and writes
    // NOTHING while another writer holds the shared lock. The mock ctx types
    // `updateMeta` as always returning meta, so the honest zero-write answer
    // is installed through the same cast the other lock tests use.
    let attempts = 0;
    ctx.session.updateMeta = ((_patch: Partial<SessionMeta>) => {
      attempts += 1;
      return undefined;
    }) as unknown as typeof ctx.session.updateMeta;

    const guard = createToolGuard(config);
    const result = await guard.handler(ctx as never);
    // Losing a ledger entry must NEVER turn an already-granted write into a
    // block — the guard's grant decision is independent of the record.
    expect(result).toBeUndefined();
    expect(attempts).toBe(SCOPED_WRITE_RECORD_ATTEMPTS);
    // No fabricated ledger: the reset's zero-paths record is what remains, so
    // verification still sees "the recorder ran, then lost this entry".
    expect(readScopedWrites(ctx.session.getMeta(), UPDATE_OP_ID, PIPELINE_ID)).toEqual({
      present: true,
      paths: [],
      truncated: false,
    });

    const audits = auditLines(h.projectRoot, "scoped_write_record_dropped");
    expect(audits).toHaveLength(1);
    expect(audits[0]).toContain(`attempts=${String(SCOPED_WRITE_RECORD_ATTEMPTS)}`);
    expect(audits[0]).toContain("attemptedPaths=docs/note.md");
  });
});