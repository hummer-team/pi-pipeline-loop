/**
 * 238 Phase 3: the review/fix loop no-progress module under the BLOCKING-ONLY
 * freeze semantics (W5).
 *
 * Boundaries covered (plan "单元测试目标、边界"):
 * - I3 / DR-3-6: an explicit `verdict: "pass"` round writes the FULL ledger
 *   with `streak: 0` and NEVER freezes, even with a historical streak of 2;
 * - I4: a strict-ledger round whose open set is ONLY Medium/Low can never
 *   freeze (the declared blocking view is empty ⇒ always progress);
 * - DR-1-2: `openIds` stays FULL (Medium/Low included) while
 *   `blockingOpenIds` carries only Blocker/High;
 * - I2: an INVALID ledger (`accepted risk` incident spelling) produces NO
 *   round fact — no `reviewLedger` write, no streak;
 * - I1: the exhausted freeze is PRECEDED by an attributable
 *   `feedback_emitted` (pipelineId + stageStartTime) and
 *   `meta.lastFeedback` matches the current visit.
 *
 * Legacy list-form reports (no `## Issue Ledger`) keep the legacy
 * full-openIds accounting — covered by exhaustion-exit-e2e (zero-change).
 */

import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { noteReviewRoundOutcome, resolveReviewVerdict } from "../../core/auto-pipeline/review-no-progress";
import { getDateAuditFileName, initAuditLog } from "../../utils/auditLog";
import { makeTestConfig, makeTestMeta } from "../helpers";
import type { ReviewFixProgressLedger, SessionMeta } from "../../types";

function makeEnv() {
  const projectRoot = fs.mkdtempSync(path.join(tmpdir(), "rnp-blocking-"));
  const config = makeTestConfig({ projectRoot });
  const meta = makeTestMeta({
    currentStage: "review",
    stageStartTime: 1760000000000,
    pipelineId: "pipe-blocking",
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

/** Strict-ledger FAIL report: `blocking` = blocking open ids, `medium` = Medium/Low open ids. */
function ledgerReport(pipelineId: string, round: number, blocking: string[], medium: string[]): string {
  const rows = [
    ...blocking.map((id) => `| ${id} | Blocker | 待修复 | assertion | blocking issue |`),
    ...medium.map((id) => `| ${id} | Medium | 待修复 | assertion | minor issue |`),
  ];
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
    ...rows,
    "",
    "## 结论",
    "- 结论：不通过",
    "",
    `Open blocking: ${String(blocking.length)}`,
    `Open ids: ${[...blocking, ...medium].join(",") || "None"}`,
  ].join("\n");
}

function writeReport(projectRoot: string, round: number, content: string): string {
  const reviewDir = path.join(projectRoot, "docs", "review");
  fs.mkdirSync(reviewDir, { recursive: true });
  const file = path.join(reviewDir, `Code_Review_238_Bug_Develop_Commit_${round}.md`);
  fs.writeFileSync(file, content, "utf-8");
  return file;
}

async function auditText(projectRoot: string): Promise<string> {
  const logPath = path.join(projectRoot, ".pi", "audit", "pipe-blocking", "log", getDateAuditFileName());
  try {
    return await fs.promises.readFile(logPath, "utf-8");
  } catch {
    return "";
  }
}

describe("238 Phase 3: blocking-only no-progress ledger (W5)", () => {
  it("DR-1-2: openIds stay FULL while blockingOpenIds carries only Blocker/High", async () => {
    const env = makeEnv();
    await initAuditLog(env.config);
    const report = writeReport(env.projectRoot, 2, ledgerReport(env.meta.pipelineId, 2, ["CR-2-1"], ["CR-2-2"]));
    const outcome = await noteReviewRoundOutcome({
      config: env.config,
      meta: env.meta,
      session: env.session,
      reportPath: report,
      round: 2,
      verdict: "fail",
    });
    expect(outcome).toMatchObject({ verdict: "progress", frozen: false }); // prev undefined ⇒ progress
    const ledger = env.meta.reviewLedger!;
    expect(ledger.openIds).toEqual(["CR-2-1", "CR-2-2"]);
    expect(ledger.blockingOpenIds).toEqual(["CR-2-1"]);
  });

  it("I3/DR-3-6: explicit PASS + historical streak=2 ⇒ streak 0, never frozen", async () => {
    const env = makeEnv();
    await initAuditLog(env.config);
    env.meta.reviewLedger = {
      loop: "reviewFix",
      roundIndex: 1,
      pipelineId: env.meta.pipelineId,
      openIds: ["CR-1-1"],
      blockingOpenIds: ["CR-1-1"],
      severityCounts: { Blocker: 1 },
      streak: 2,
    };
    // The PASS round's report still carries blocking debt in the ledger table —
    // the verdict (not the table) decides: a PASS never freezes.
    const report = writeReport(env.projectRoot, 2, ledgerReport(env.meta.pipelineId, 2, ["CR-2-1"], []));
    const outcome = await noteReviewRoundOutcome({
      config: env.config,
      meta: env.meta,
      session: env.session,
      reportPath: report,
      round: 2,
      verdict: "pass",
    });
    expect(outcome).toEqual({ verdict: "progress", streak: 0, frozen: false });
    expect(env.meta.reviewLedger!.streak).toBe(0);
    expect(env.meta.reviewLedger!.openIds).toEqual(["CR-2-1"]);
    expect(env.meta.flowState).toBeUndefined(); // no freeze
  });

  it("I4: a strict-ledger round with ONLY Medium/Low open debt never freezes", async () => {
    const env = makeEnv();
    await initAuditLog(env.config);
    env.meta.reviewLedger = {
      loop: "reviewFix",
      roundIndex: 1,
      pipelineId: env.meta.pipelineId,
      openIds: ["CR-1-9"],
      blockingOpenIds: ["CR-1-9"],
      severityCounts: { Blocker: 1 },
      streak: 1,
    };
    // Flat Medium-only round: the blocking view is empty ⇒ progress (streak 0).
    const report = writeReport(env.projectRoot, 2, ledgerReport(env.meta.pipelineId, 2, [], ["CR-2-2"]));
    const outcome = await noteReviewRoundOutcome({
      config: env.config,
      meta: env.meta,
      session: env.session,
      reportPath: report,
      round: 2,
      verdict: "fail",
    });
    expect(outcome).toMatchObject({ verdict: "progress", streak: 0, frozen: false });
    expect(env.meta.reviewLedger!.streak).toBe(0);
    expect(env.meta.reviewLedger!.blockingOpenIds).toEqual([]);
    expect(env.meta.reviewLedger!.openIds).toEqual(["CR-2-2"]);
  });

  it("a legitimated exhausted round freezes ONLY AFTER emitting attributable feedback (I1)", async () => {
    const env = makeEnv();
    await initAuditLog(env.config);
    env.meta.reviewLedger = {
      loop: "reviewFix",
      roundIndex: 1,
      pipelineId: env.meta.pipelineId,
      openIds: ["CR-1-1"],
      blockingOpenIds: ["CR-1-1"],
      severityCounts: { Blocker: 1 },
      streak: 1,
    };
    // Same blocking id again, grace already consumed by the job? (no job ⇒
    // effectiveGrace 1) — streak 2 > 1 ⇒ exhausted.
    const report = writeReport(env.projectRoot, 2, ledgerReport(env.meta.pipelineId, 2, ["CR-1-1"], []));
    const outcome = await noteReviewRoundOutcome({
      config: env.config,
      meta: env.meta,
      session: env.session,
      reportPath: report,
      round: 2,
      verdict: "fail",
    });
    expect(outcome).toMatchObject({ verdict: "exhausted", frozen: true });
    expect(env.meta.flowState).toBe("blocked");

    const text = await auditText(env.projectRoot);
    const feedbackIdx = text.indexOf("feedback_emitted");
    expect(feedbackIdx).toBeGreaterThanOrEqual(0);
    const feedbackLine = text.split("\n").find((l) => l.includes("feedback_emitted"))!;
    expect(feedbackLine).toContain("pipelineId=pipe-blocking");
    expect(feedbackLine).toContain("stageStartTime=" + String(env.meta.stageStartTime));
    expect(feedbackLine).toContain("code=no_progress_detected");
    // I1: the marker matches the CURRENT visit.
    expect(env.meta.lastFeedback?.stageStartTime).toBe(env.meta.stageStartTime);
    expect(env.meta.lastFeedback?.code).toBe("no_progress_detected");
  });

  it("I2: an INVALID ledger row (the `accepted risk` incident spelling) writes NO ledger and no streak", async () => {
    const env = makeEnv();
    await initAuditLog(env.config);
    env.meta.reviewLedger = {
      loop: "reviewFix",
      roundIndex: 1,
      pipelineId: env.meta.pipelineId,
      openIds: ["CR-1-1"],
      blockingOpenIds: ["CR-1-1"],
      severityCounts: { Blocker: 1 },
      streak: 1,
    };
    const before = JSON.parse(JSON.stringify(env.meta.reviewLedger)) as ReviewFixProgressLedger;
    const report = writeReport(
      env.projectRoot,
      2,
      ledgerReport(env.meta.pipelineId, 2, ["CR-2-1"], []).replace("| 待修复 | assertion | blocking issue |", "| accepted risk | assertion | blocking issue |"),
    );
    const outcome = await noteReviewRoundOutcome({
      config: env.config,
      meta: env.meta,
      session: env.session,
      reportPath: report,
      round: 2,
      verdict: "fail",
    });
    // No round fact: the outcome reads as progress and the ledger is UNTOUCHED.
    expect(outcome).toEqual({ verdict: "progress", streak: 0, frozen: false });
    expect(env.meta.reviewLedger).toEqual(before);
    expect((await auditText(env.projectRoot))).toContain("review_ledger_skipped_invalid_report");
  });

  it("resolveReviewVerdict: a PASS report resolves pass; an unparseable one resolves fail", async () => {
    const env = makeEnv();
    // Deploy the verdict anchor (verify.md) like a real project.
    const specDir = path.join(env.projectRoot, ".pi", "references", "review_spec");
    fs.mkdirSync(specDir, { recursive: true });
    fs.writeFileSync(
      path.join(specDir, "verify.md"),
      "---\nrules:\n  path: \"{reviewDir}/*\"\n  groups:\n    - name: conclusion\n      ruleMode: and\n      rules:\n        - type: fileContentPattern\n          runtime: verdict\n          patterns:\n            - \"结论\\\\s*[:：]\\\\s*[*_]{0,2}(不通过|通过)[*_]{0,2}\"\n---\n验证结论。\n",
      "utf-8",
    );
    const passReport = writeReport(
      env.projectRoot,
      2,
      ledgerReport(env.meta.pipelineId, 2, [], []).replace("- 结论：不通过", "- 结论：通过"),
    );
    expect(await resolveReviewVerdict(env.config, env.meta, passReport)).toBe("pass");
    const failReport = writeReport(env.projectRoot, 2, ledgerReport(env.meta.pipelineId, 2, [], []));
    expect(await resolveReviewVerdict(env.config, env.meta, failReport)).toBe("fail");
    // Unreadable path ⇒ fail (the caller treats the report as invalid).
    expect(await resolveReviewVerdict(env.config, env.meta, path.join(env.projectRoot, "nope.md"))).toBe("fail");
  });
});
