/**
 * @module code-review/report-feedback
 * 238 (W2): corrective feedback renderer for an invalid code-review report.
 *
 * Pure renderer (no I/O, no meta writes): turns the strict validator's
 * violations into ONE executable message that names the report path, the
 * defects, the status vocabulary and the ONLY columns the report may be
 * rewritten in — and produces the six-field `FeedbackEnvelope`
 * (`ownerStage: "review"`) for `emitFeedback`.
 *
 * The consumer (stage-advancer gate / verify-advance settle fallback) owns
 * the meta/session plumbing; this module never touches it.
 */

import { ISSUE_STATUS_VOCABULARY_TEXT } from "../design-review/issue-ledger";
import type { FeedbackEnvelope } from "../feedback/envelope";
import { renderFeedback } from "../feedback/envelope";
import type { CodeReviewViolation } from "./report-contract";

/** Envelope code shared by every code-review report-contract feedback item. */
export const CODE_REVIEW_REPORT_FEEDBACK_CODE = "review_report_invalid";

/**
 * Build the six-field envelope for an invalid code-review report.
 * `ownerStage` is "review" — the report is rewritten IN PLACE by the review
 * stage; the fix stage may only ever touch its whitelisted columns later.
 */
export function buildCodeReviewReportEnvelope(input: {
  reportDoc: string;
  violations: readonly CodeReviewViolation[];
}): FeedbackEnvelope {
  const violations = input.violations;
  const summary = violations.map((v) => v.code).join(", ");
  const first = violations[0];
  return {
    code: CODE_REVIEW_REPORT_FEEDBACK_CODE,
    expected:
      first !== undefined
        ? first.expected
        : "a contract-valid code-review report",
    actual:
      first !== undefined
        ? `${first.actual} (+${Math.max(0, violations.length - 1)} more violation(s): ${summary})`
        : "no violations",
    location: first !== undefined ? first.location : input.reportDoc,
    fixTarget:
      `${input.reportDoc} — rewrite the report IN PLACE; the Status/Evidence columns (and the ` +
      "identity/Scope/verdict/gate-data lines) are the ONLY parts you may change. " +
      `Status vocabulary: ${ISSUE_STATUS_VOCABULARY_TEXT}.`,
    ownerStage: "review",
  };
}

/**
 * Render the corrective feedback for an invalid code-review report: the
 * defects, the fix contract, and the six-line envelope render.
 */
export function buildCodeReviewReportFeedback(input: {
  reportDoc: string;
  violations: readonly CodeReviewViolation[];
}): string {
  const block: string[] = [];
  block.push(`Code-review report ${input.reportDoc} is NOT a valid review report (${input.violations.length} contract violation(s)).`);
  block.push("Defects:");
  for (const v of input.violations) {
    block.push(`  - [${v.code}] ${v.location}: expected ${v.expected}; actual: ${v.actual}`);
  }
  block.push("");
  block.push("Fix ONLY this report file, in place. Do not change the stage and do not touch");
  block.push("the code: an invalid report is a FORMAT problem, never a review verdict, and it");
  block.push("must never count as a review round (no round is allocated, no ledger is written).");
  block.push(`The Status column accepts EXACTLY: ${ISSUE_STATUS_VOCABULARY_TEXT}.`);
  block.push(`fixTarget: ${input.reportDoc} — Status/Evidence columns and the identity/Scope/verdict/gate-data lines only.`);
  block.push(`ownerStage: review`);
  block.push("");
  block.push(renderFeedback(buildCodeReviewReportEnvelope(input)));
  return block.join("\n");
}
