/**
 * 238 Phase 7: the hard-stop feedback INVARIANT (I1/DR-2-7).
 *
 * Covered:
 * - POSITIVE (the four model-repairable hard-stop paths): after the REAL
 *   producers run — `no_progress_detected` (noteReviewRoundOutcome),
 *   `verify_budget` (applyVerifyFail overflow),
 *   `completion_gate_blocked` (enforceCompletionGate),
 *   `fix_exit_invalid` (checkFixExitEvidence) — `meta.lastFeedback` matches
 *   the CURRENT visit and the observer reports NO gap (the invariant holds);
 * - NEGATIVE control: a freeze with the feedback deliberately omitted ⇒ the
 *   `hard_stop_without_feedback` warning APPEARS;
 * - restart/routing boundary (DR-2-7): a NEW visit (routed/resumed) without a
 *   marker ⇒ the warning appears; an existing visit's marker never
 *   cross-matches;
 * - exempt reasons (`wall_clock` / `abort`) never warn;
 * - PATH INVARIANCE: the audit never changes the stop reason / target stage
 *   (pure observation).
 */

import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { auditHardStopFeedbackGap, FEEDBACK_EXEMPT_STOP_REASONS } from "../../core/feedback/hard-stop-audit";
import { emitFeedback } from "../../core/feedback/envelope";
import { noteReviewRoundOutcome } from "../../core/auto-pipeline/review-no-progress";
import { applyVerifyFail } from "../../core/verify-advance";
import { enforceCompletionGate } from "../../core/auto-pipeline/completion-gate";
import { checkFixExitEvidence } from "../../core/fix-exit-evidence";
import { protectedFixReportHash } from "../../core/verifiers/fix-report-edit-verifier";
import { getDateAuditFileName, initAuditLog, __setSafeWriteAuditLogOverride } from "../../utils/auditLog";
import { makeTestConfig, makeTestMeta, seedCompletionEvidence } from "../helpers";
import type { PipelineConfig, SessionMeta } from "../../types";

let ROOT: string;
let config: PipelineConfig;

beforeEach(() => {
  ROOT = fs.mkdtempSync(path.join(tmpdir(), "hard-stop-invariant-"));
  config = makeTestConfig({ projectRoot: ROOT });
});

afterEach(() => {
  __setSafeWriteAuditLogOverride(null);
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const T = 1_760_000_000_000;

function baseMeta(overrides?: Partial<SessionMeta>): SessionMeta {
  return makeTestMeta({
    currentStage: "review",
    stageStartTime: T,
    pipelineId: "pipe-invariant",
    requirementDoc: "docs/design/238_Bug.md",
    reviewRound: { index: 2, stageStartTime: T, enteredAt: T, pipelineId: "pipe-invariant" },
    ...overrides,
  });
}

function sessionOf(meta: SessionMeta) {
  return {
    getMeta: () => meta,
    updateMeta: (patch: Partial<SessionMeta>) => {
      Object.assign(meta, patch);
      return meta;
    },
  };
}

function writeRoundReport(pipelineId: string, status = "待修复"): string {
  const dir = path.join(ROOT, "docs", "review");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "Code_Review_238_Bug_Develop_Commit_2.md");
  fs.writeFileSync(file, [
    `**pipeline**: ${pipelineId}`,
    "",
    "# Summary",
    "- Scope for this round: commits abc..def",
    "",
    "## Review发现以下问题",
    "None",
    "",
    "## Issue Ledger",
    "| ID | 等级 | 状态 | 证据 | Summary |",
    "| --- | --- | --- | --- | --- |",
    `| CR-2-1 | Blocker | ${status} | assertion | crash |`,
    "",
    "## 结论",
    "- 结论：不通过",
    "",
    "Open blocking: 1",
    "Open ids: CR-2-1",
  ].join("\n"), "utf-8");
  return file;
}

function capturedHardStopWarnings(): string[] {
  return capturedEvents.filter((e) => e.startsWith("hard_stop_without_feedback"));
}

let capturedEvents: string[] = [];

function captureAudit(): void {
  capturedEvents = [];
  __setSafeWriteAuditLogOverride(async (event) => {
    capturedEvents.push(event);
  });
}

describe("238 Phase 7: I1 — the four model-repairable hard-stop paths emit feedback FIRST", () => {
  it("no_progress_detected: the exhausted freeze is preceded by feedback (meta.lastFeedback matches)", async () => {
    await initAuditLog(config);
    captureAudit();
    const meta = baseMeta({
      // Round 1 was flat (streak 1 recorded) — round 2 repeating it exhausts.
      reviewLedger: {
        loop: "reviewFix",
        roundIndex: 1,
        pipelineId: "pipe-invariant",
        openIds: ["CR-2-1"],
        blockingOpenIds: ["CR-2-1"],
        severityCounts: { Blocker: 1 },
        streak: 1,
      },
    });
    const report = writeRoundReport(meta.pipelineId);
    await noteReviewRoundOutcome({
      config, meta, session: sessionOf(meta), reportPath: report, round: 2, verdict: "fail",
    });
    expect(meta.flowState).toBe("blocked");
    expect(meta.lastFeedback?.stageStartTime).toBe(T);
    expect(meta.lastFeedback?.code).toBe("no_progress_detected");
    expect(capturedHardStopWarnings()).toEqual([]);
  });

  it("verify_budget: the overflow freeze is preceded by feedback", async () => {
    await initAuditLog(config);
    captureAudit();
    const meta = baseMeta({
      currentStage: "develop",
      verifyAttempts: 3,
      maxLoops: 3,
      verifyConfigError: false,
      stageVisitOrder: ["plan", "develop"],
    });
    const ctx = { session: sessionOf(meta), ui: { notify: () => {} }, config };
    await applyVerifyFail(
      ctx as never,
      meta,
      "develop",
      {
        structuredResult: { failures: [{ ruleType: "keywords", detail: "Missing keywords: DONE" }] },
        ruleMissing: ["DONE"],
        verifyResult: { structured: { passed: false }, overallPassed: false },
        rulesSource: "references/develop_spec/verify.md",
        rulesParsed: true,
      },
      "tool",
      undefined,
      config,
    );
    expect(meta.flowState).toBe("blocked"); // the overflow froze
    expect(meta.lastFeedback?.stageStartTime).toBe(T);
    expect(capturedHardStopWarnings()).toEqual([]);
  });

  it("completion_gate_blocked: the gate refusal is preceded by feedback", async () => {
    await initAuditLog(config);
    captureAudit();
    const meta = baseMeta();
    meta.stageVisitOrder = ["plan", "develop", "review", "fix"];
    await seedCompletionEvidence(config, meta); // fix summary has NO commit ids ⇒ ④
    const gate = await enforceCompletionGate({ config, meta, session: sessionOf(meta) });
    expect(gate.allowed).toBe(false);
    expect(meta.lastFeedback?.code).toBe("completion_gate:fix_commit_unproven");
    expect(meta.lastFeedback?.stageStartTime).toBe(T);
    expect(capturedHardStopWarnings()).toEqual([]);
  });

  it("fix_exit_invalid: the exit refusal is preceded by feedback", async () => {
    await initAuditLog(config);
    captureAudit();
    const report = writeRoundReport("pipe-invariant", "accepted risk"); // the incident spelling
    const meta = baseMeta({
      currentStage: "fix",
      reviewReportPathAtFixStart: report,
      reviewReportHashAtFixStart: protectedFixReportHash(writeRoundReport("pipe-invariant")),
      fixInjectedOpenIds: ["CR-2-1"],
    });
    const violations = await checkFixExitEvidence(config, meta, { session: sessionOf(meta) });
    expect(violations.length).toBeGreaterThan(0);
    expect(meta.lastFeedback?.stageStartTime).toBe(T);
    expect(capturedHardStopWarnings()).toEqual([]);
  });
});

describe("238 Phase 7: the negative control + the visit boundary (DR-2-7)", () => {
  it("NEGATIVE: a freeze WITHOUT any emitted feedback ⇒ the warning APPEARS", async () => {
    await initAuditLog(config);
    captureAudit();
    const meta = baseMeta();
    await auditHardStopFeedbackGap({ meta, reason: "no_progress_detected" });
    expect(capturedHardStopWarnings()).toHaveLength(1);
  });

  it("a NEW visit (routing/resume rebased the clock) without a marker ⇒ the warning appears", async () => {
    await initAuditLog(config);
    captureAudit();
    const meta = baseMeta();
    // The PREVIOUS visit emitted feedback…
    await emitFeedback({
      envelope: { code: "c1", expected: "e", actual: "a", location: "l", fixTarget: "f", ownerStage: "review" },
      meta,
      session: sessionOf(meta),
    });
    // …then the visit was rebased (a NEW visit) — the marker does NOT match.
    meta.stageStartTime = T + 999_999;
    await auditHardStopFeedbackGap({ meta, reason: "no_progress_detected" });
    expect(capturedHardStopWarnings()).toHaveLength(1);
  });

  it("an existing visit's marker never cross-matches another visit", async () => {
    const metaA = baseMeta();
    await emitFeedback({
      envelope: { code: "c", expected: "e", actual: "a", location: "l", fixTarget: "f", ownerStage: "review" },
      meta: metaA,
    });
    const metaB = baseMeta({ stageStartTime: T + 5 }); // a different visit
    expect(metaB.lastFeedback).toBeUndefined();
  });

  it("the exempt reasons never warn", async () => {
    await initAuditLog(config);
    captureAudit();
    const meta = baseMeta();
    for (const reason of FEEDBACK_EXEMPT_STOP_REASONS) {
      await auditHardStopFeedbackGap({ meta, reason });
    }
    expect(capturedHardStopWarnings()).toEqual([]);
  });

  it("PATH INVARIANCE: the audit never changes the stop state (flowState/blockedReason untouched)", async () => {
    await initAuditLog(config);
    captureAudit();
    const meta = baseMeta();
    await auditHardStopFeedbackGap({ meta, reason: "no_progress_detected" });
    expect(meta.flowState).toBeUndefined(); // the observer did NOT freeze
    expect(meta.blockedReason).toBeUndefined();
    expect(meta.currentStage).toBe("review"); // the stop path is unchanged
  });
});
