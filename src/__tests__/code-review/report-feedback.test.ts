/**
 * 238 Phase 1: the code-review report feedback renderer (pure).
 *
 * Boundaries covered: the envelope is COMPLETE (six fields, ownerStage
 * "review", fixTarget naming the report path and the only rewritable
 * columns); the rendered message lists every violation code, the shipped
 * status vocabulary, and ends with the canonical six-line envelope render.
 * Includes the PAIRED vocabulary case: an `Accepted risk` report produces no
 * status_unknown feedback while the lowercase `accepted risk` one does.
 */

import { describe, expect, it } from "bun:test";
import { isCompleteFeedback, renderFeedback } from "../../core/feedback/envelope";
import { validateCodeReviewReport } from "../../core/code-review/report-contract";
import {
  CODE_REVIEW_REPORT_FEEDBACK_CODE,
  buildCodeReviewReportEnvelope,
  buildCodeReviewReportFeedback,
} from "../../core/code-review/report-feedback";
import type { CodeReviewViolation } from "../../core/code-review/report-contract";

const violations: CodeReviewViolation[] = [
  {
    code: "status_unknown",
    expected: "a Status cell from the shipped vocabulary: open | fixed | Fixed | 已修复 | ...",
    actual: "accepted risk",
    location: "## Issue Ledger row 2",
  },
  {
    code: "verdict_unparsable",
    expected: "a parseable verdict line",
    actual: "no parseable verdict line",
    location: "## 结论",
  },
];

describe("238 Phase 1: buildCodeReviewReportEnvelope", () => {
  it("carries all six fields, complete and review-owned", () => {
    const env = buildCodeReviewReportEnvelope({ reportDoc: "docs/review/Code_Review_X_Develop_Commit_2.md", violations });
    expect(isCompleteFeedback(env)).toBe(true);
    expect(env.code).toBe(CODE_REVIEW_REPORT_FEEDBACK_CODE);
    expect(env.ownerStage).toBe("review");
    expect(env.expected).toContain("Status cell");
    expect(env.location).toBe("## Issue Ledger row 2");
  });

  it("fixTarget names the report path and the ONLY rewritable columns", () => {
    const env = buildCodeReviewReportEnvelope({ reportDoc: "docs/review/Code_Review_X_Develop_Commit_2.md", violations });
    expect(env.fixTarget).toContain("Code_Review_X_Develop_Commit_2.md");
    expect(env.fixTarget).toContain("Status/Evidence");
  });
});

describe("238 Phase 1: buildCodeReviewReportFeedback", () => {
  it("renders every violation code and ends with the six-line envelope", () => {
    const text = buildCodeReviewReportFeedback({ reportDoc: "docs/review/report.md", violations });
    expect(text).toContain("docs/review/report.md");
    expect(text).toContain("[status_unknown]");
    expect(text).toContain("[verdict_unparsable]");
    const rendered = renderFeedback(
      buildCodeReviewReportEnvelope({ reportDoc: "docs/review/report.md", violations }),
    );
    expect(text.endsWith(rendered)).toBe(true);
    expect(rendered.split("\n")).toHaveLength(6);
    expect(text).toContain("code:     review_report_invalid");
    expect(text).toContain("owner:    review");
  });

  it("PAIRED vocabulary case: `Accepted risk` report ⇒ no feedback-worthy status defect; `accepted risk` ⇒ status_unknown present", () => {
    const reportFor = (status: string): string =>
      [
        "**pipeline**: pipe-1",
        "",
        "# Summary",
        "- Scope for this round: commits abc..def",
        "",
        "## Review发现以下问题",
        "### 问题 1",
        "- ID: CR-1-5",
        "- 问题: 低危项",
        "- 等级：Low",
        `- 状态：${status}`,
        "- 证据：n/a",
        "",
        "## Issue Ledger",
        "| ID | 等级 | 状态 | 证据 | Summary |",
        "| --- | --- | --- | --- | --- |",
        `| CR-1-5 | Low | ${status} | n/a | 低危项 |`,
        "",
        "## 结论",
        "- 结论：通过",
        "",
        "Open blocking: 0",
        "Open ids: None",
      ].join("\n");

    const legal = validateCodeReviewReport({
      content: reportFor("Accepted risk"),
      pipelineId: "pipe-1",
      round: 1,
      injectedOpenIds: [],
      gateData: "check",
    });
    expect(legal).toEqual([]);

    const illegal = validateCodeReviewReport({
      content: reportFor("accepted risk"),
      pipelineId: "pipe-1",
      round: 1,
      injectedOpenIds: [],
      gateData: "check",
    });
    expect(illegal.map((v) => v.code)).toContain("status_unknown");

    const illegalFeedback = buildCodeReviewReportFeedback({
      reportDoc: "docs/review/report.md",
      violations: illegal,
    });
    expect(illegalFeedback).toContain("status_unknown");
    expect(illegalFeedback).toContain("accepted risk");
  });
});
