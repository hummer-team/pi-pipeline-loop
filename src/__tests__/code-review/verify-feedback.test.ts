/**
 * 238 Phase 3: the settle-side review-report contract feedback (W3).
 *
 * Boundaries covered:
 * - `applyVerifyFail` on the review stage injects the report-contract
 *   violations as `codeReviewReport` items (group `review-report-contract`)
 *   BEFORE the attempt accounting — they ride the existing verify budget;
 * - the corrective feedback is emitted through the unified envelope
 *   (`feedback_emitted` + `meta.lastFeedback`) and the return message carries
 *   the executable text (priority: report > codeReview > update > plan > git);
 * - `applyVerifyPass` on the review stage with an INVALID round report NEVER
 *   advances — the failure path runs instead (no stage change, failures
 *   recorded);
 * - a contract-COMPLIANT report leaves both paths untouched.
 */

import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { applyVerifyFail, applyVerifyPass } from "../../core/verify-advance";
import { getDateAuditFileName, initAuditLog } from "../../utils/auditLog";
import { makeTestConfig, makeTestMeta } from "../helpers";
import type { PipelineConfig, SessionMeta } from "../../types";

function makeEnv() {
  const projectRoot = fs.mkdtempSync(path.join(tmpdir(), "cr-verify-feedback-"));
  const config: PipelineConfig = makeTestConfig({
    projectRoot,
    stages: Object.fromEntries(
      ["clarify", "plan", "design-review", "develop", "review", "fix", "awaiting_human", "completed"].map((s, i, a) => [
        s,
        { agentPath: "a.md", skillPath: "s.md", nextStage: (a[i + 1] ?? null) as never, requireDomain: false },
      ]),
    ) as unknown as PipelineConfig["stages"],
  });
  const meta = makeTestMeta({
    currentStage: "review",
    stageStartTime: 1760000000000,
    pipelineId: "pipe-verify-feedback",
    requirementDoc: "docs/design/238_Bug.md",
  });
  meta.reviewRound = { index: 2, stageStartTime: meta.stageStartTime, enteredAt: meta.stageStartTime, pipelineId: meta.pipelineId };
  const session = {
    getMeta: () => meta,
    updateMeta: (patch: Partial<SessionMeta>) => {
      Object.assign(meta, patch);
      return meta;
    },
  };
  return { projectRoot, config, meta, session };
}

/** Invalid round-2 report: the ledger row uses the lowercase `accepted risk` spelling. */
function invalidReport(pipelineId: string): string {
  return [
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
    "| CR-2-1 | Low | accepted risk | assertion | the incident row |",
    "",
    "## 结论",
    "- 结论：通过",
    "",
    "Open blocking: 0",
    "Open ids: None",
  ].join("\n");
}

/** Compliant round-2 PASS report. */
function validReport(pipelineId: string): string {
  return invalidReport(pipelineId).replace("| Low | accepted risk |", "| Low | Accepted risk |");
}

function writeReport(projectRoot: string, content: string): string {
  const reviewDir = path.join(projectRoot, "docs", "review");
  fs.mkdirSync(reviewDir, { recursive: true });
  const file = path.join(reviewDir, "Code_Review_238_Bug_Develop_Commit_2.md");
  fs.writeFileSync(file, content, "utf-8");
  return file;
}

async function auditText(projectRoot: string): Promise<string> {
  const logPath = path.join(projectRoot, ".pi", "audit", "pipe-verify-feedback", "log", getDateAuditFileName());
  try {
    return await fs.promises.readFile(logPath, "utf-8");
  } catch {
    return "";
  }
}

const VERIFY_RESULT = {
  structuredResult: { failures: [] },
  ruleMissing: [],
  verifyResult: { structured: { passed: false }, overallPassed: false },
  rulesSource: "references/review_spec/verify.md",
  rulesParsed: true,
  selfVerifySkip: false,
};

describe("238 Phase 3: settle-side codeReviewReport injection (W3)", () => {
  it("applyVerifyFail on review injects the contract violations into verifyFailures (group review-report-contract)", async () => {
    const env = makeEnv();
    await initAuditLog(env.config);
    writeReport(env.projectRoot, invalidReport(env.meta.pipelineId));
    const ctx = { session: env.session, ui: { notify: () => {} }, config: env.config };

    const result = await applyVerifyFail(ctx, env.meta, "review", VERIFY_RESULT, "tool", undefined, env.config);

    expect(result.success).toBe(false);
    const items = env.meta.verifyFailures ?? [];
    expect(items.some((f) => f.ruleType === "codeReviewReport" && f.group === "review-report-contract")).toBe(true);
    expect(items.some((f) => f.detail.includes("status_unknown"))).toBe(true);
    // The violations ride the existing budget: one attempt consumed.
    expect(env.meta.verifyAttempts).toBe(1);
    // Executable feedback emitted through the envelope.
    const text = await auditText(env.projectRoot);
    expect(text).toContain("feedback_emitted");
    expect(env.meta.lastFeedback?.code).toBe("review_report_invalid");
    expect(env.meta.lastFeedback?.stageStartTime).toBe(env.meta.stageStartTime);
    // The corrective message wins the return text.
    expect(result.message).toContain("status_unknown");
  });

  it("applyVerifyPass on review with an INVALID round report never advances (failure path runs)", async () => {
    const env = makeEnv();
    await initAuditLog(env.config);
    writeReport(env.projectRoot, invalidReport(env.meta.pipelineId));
    const ctx = { session: env.session, ui: { notify: () => {} }, config: env.config };

    const result = (await applyVerifyPass(
      ctx,
      env.meta,
      "review",
      "completed",
      { ...VERIFY_RESULT, verifyResult: { structured: { passed: true }, overallPassed: true } },
      { method: "tool", returnResult: true, handleTerminal: false },
    )) as { success?: boolean; blockReason?: string };

    expect(result.success).toBe(false);
    expect(result.blockReason).toBe("review_report_invalid");
    expect(env.meta.currentStage).toBe("review"); // NO advance
    expect((env.meta.verifyFailures ?? []).some((f) => f.ruleType === "codeReviewReport")).toBe(true);
  });

  it("a contract-COMPLIANT report leaves the settle paths untouched", async () => {
    const env = makeEnv();
    await initAuditLog(env.config);
    writeReport(env.projectRoot, validReport(env.meta.pipelineId));
    const ctx = { session: env.session, ui: { notify: () => {} }, config: env.config };

    const result = (await applyVerifyPass(
      ctx,
      env.meta,
      "review",
      "completed",
      { ...VERIFY_RESULT, verifyResult: { structured: { passed: true }, overallPassed: true } },
      { method: "tool", returnResult: true, handleTerminal: false },
    )) as { success?: boolean };

    expect(result.success).toBe(true);
    expect(env.meta.currentStage).toBe("completed");
    expect((env.meta.verifyFailures ?? []).some((f) => f.ruleType === "codeReviewReport")).toBe(false);
  });
});

describe("238 CR-2-2: settle NEVER re-validates V7 (gateData: skip)", () => {
  /** Compliant EXCEPT the stale write-protected gate-data lines (ledger says 1 open Blocker). */
  function staleGateReport(pipelineId: string): string {
    return [
      `**pipeline**: ${pipelineId}`,
      "",
      "# Summary",
      "- Scope for this round: commits abc..def",
      "",
      "## Review发现以下问题",
      "### 问题 1",
      "- ID: CR-2-1",
      "- 问题: 阻断项",
      "- 等级：Blocker",
      "- 状态：待修复",
      "- 证据：assertion",
      "",
      "## Issue Ledger",
      "| ID | 等级 | 状态 | 证据 | Summary |",
      "| --- | --- | --- | --- | --- |",
      "| CR-2-1 | Blocker | 待修复 | assertion | 阻断项 |",
      "",
      "## 结论",
      "- 结论：不通过",
      "",
      "Open blocking: 0",
      "Open ids: None",
    ].join("\n");
  }

  it("a report whose ONLY defect is stale gate data ⇒ settle emits ZERO codeReviewReport failures", async () => {
    const env = makeEnv();
    await initAuditLog(env.config);
    writeReport(env.projectRoot, staleGateReport(env.meta.pipelineId));
    const ctx = { session: env.session, ui: { notify: () => {} }, config: env.config };

    // Under `check` this report yields open_blocking_mismatch + open_ids_mismatch
    // (paired proof: report-contract.test.ts "check vs skip"); the settle path
    // runs `skip`, so V7 is not re-evaluated here.
    const result = await applyVerifyFail(ctx, env.meta, "review", VERIFY_RESULT, "tool", undefined, env.config);

    expect(result.success).toBe(false);
    expect((env.meta.verifyFailures ?? []).some((f) => f.ruleType === "codeReviewReport")).toBe(false);
  });

  it("...and the settle PASS path ADVANCES it (no stale-gate-data refusal)", async () => {
    const env = makeEnv();
    await initAuditLog(env.config);
    writeReport(env.projectRoot, staleGateReport(env.meta.pipelineId));
    const ctx = { session: env.session, ui: { notify: () => {} }, config: env.config };

    const result = (await applyVerifyPass(
      ctx,
      env.meta,
      "review",
      "completed",
      { ...VERIFY_RESULT, verifyResult: { structured: { passed: true }, overallPassed: true } },
      { method: "tool", returnResult: true, handleTerminal: false },
    )) as { success?: boolean; blockReason?: string };

    expect(result.success).toBe(true);
    expect(env.meta.currentStage).toBe("completed");
  });
});
