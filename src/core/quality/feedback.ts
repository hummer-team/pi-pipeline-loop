/**
 * @module core/quality/feedback
 * 267: executable feedback builders for the quality gate (blocked issue list
 * detail and degraded-envelope content). Audit/emission stays in envelope.ts.
 */

import type { SessionMeta } from "../../types";
import type { FeedbackEnvelope } from "../feedback/envelope";
import type { QualityConfig, QualityIssue, QualityReport } from "./types";

/** Options for rendering the blocked quality failure detail. */
export interface QualityFailureDetailOptions {
  /** Maximum issues listed in the detail (remaining items summarized). */
  maxIssuesInPrompt: number;
  /** Human-readable report path shown to the model. */
  reportPath: string;
  /** Sonar/dashboard link when available. */
  dashboardUrl?: string;
}

const MAX_MESSAGE_CHARS = 120;

function truncateMessage(message: string): string {
  return message.length > MAX_MESSAGE_CHARS
    ? `${message.slice(0, MAX_MESSAGE_CHARS - 3)}...`
    : message;
}

/**
 * Build the single quality failure detail: numbered blocking list (capped by
 * `maxIssuesInPrompt`), report path, dashboard link, and repair guidance.
 */
export function buildQualityFailureDetail(
  report: QualityReport,
  blocking: QualityIssue[],
  opts: QualityFailureDetailOptions,
): string {
  const shown = blocking.slice(0, Math.max(0, opts.maxIssuesInPrompt));
  const lines: string[] = [
    `Quality gate blocked: ${blocking.length} issue(s) at or above the configured severity threshold.`,
    `Issues (showing ${shown.length} of ${blocking.length}):`,
  ];
  for (const issue of shown) {
    const level = issue.rawLevel ?? issue.severity.toUpperCase();
    lines.push(
      `[${issue.index}] ${level} ${issue.file}:${issue.line} ${issue.rule} - ${truncateMessage(issue.message)}`,
    );
  }
  if (shown.length < blocking.length) {
    lines.push(`... and ${blocking.length - shown.length} more (see the full report)`);
  }
  lines.push(`Report: ${opts.reportPath}`);
  const dashboardUrl = opts.dashboardUrl ?? report.dashboardUrl;
  if (dashboardUrl) {
    lines.push(`Sonar: ${dashboardUrl}`);
  }
  lines.push(
    "Fix all listed blocking issues, then re-run verification to pass the quality gate.",
  );
  return lines.join("\n");
}

/**
 * Build the six-field degraded feedback envelope (code QUALITY_SCANNER_DEGRADED).
 */
export function buildDegradeEnvelope(
  reason: string,
  config: QualityConfig,
  meta: Pick<SessionMeta, "currentStage">,
): FeedbackEnvelope {
  return {
    code: "QUALITY_SCANNER_DEGRADED",
    expected: "Quality scanner probe and scan succeed and produce a parsable machine report.",
    actual: reason,
    location: config.reportPath,
    fixTarget: `Check the quality scanner environment and command ("${config.command}"), then re-run verification.`,
    ownerStage: meta.currentStage,
  };
}
