/**
 * @module core/quality/repair-prompt
 * 268: configurable blocked-gate repair prompt read from the yml single key
 * `quality_repair_prompt`. Missing file/key silently falls back to the
 * built-in detail (built by `buildQualityFailureDetail`); malformed config
 * falls back with a warn audit. Gate verdicts never depend on this config.
 */

import { readStrictPromptKey } from "../prompt-config";
import { safeWriteAuditLog } from "../../utils/auditLog";
import { buildQualityFailureDetail, type QualityFailureDetailOptions } from "./feedback";
import type { QualityIssue, QualityReport, QualitySeverity } from "./types";

/** Data substituted into the configurable repair prompt template. */
export interface QualityRepairPromptData {
  issueCount: number;
  issues: string;
  reportPath: string;
  dashboardUrl?: string;
  threshold: QualitySeverity;
}

/** Options for resolving the repair failure detail. */
export interface ResolveQualityRepairDetailOptions {
  maxIssuesInPrompt: number;
  reportPath: string;
  dashboardUrl?: string;
  threshold: QualitySeverity;
}

const MAX_MESSAGE_CHARS = 120;

function truncateMessage(message: string): string {
  return message.length > MAX_MESSAGE_CHARS
    ? `${message.slice(0, MAX_MESSAGE_CHARS - 3)}...`
    : message;
}

function formatIssueLine(issue: QualityIssue): string {
  const level = issue.rawLevel ?? issue.severity.toUpperCase();
  return `[${issue.index}] ${level} ${issue.file}:${issue.line} ${issue.rule} - ${truncateMessage(issue.message)}`;
}

/** Numbered blocking list capped by maxIssuesInPrompt (same format as the built-in detail). */
export function formatBlockingIssueList(blocking: QualityIssue[], maxIssuesInPrompt: number): string {
  const shown = blocking.slice(0, Math.max(0, maxIssuesInPrompt));
  const lines = shown.map(formatIssueLine);
  if (shown.length < blocking.length) {
    lines.push(`... and ${blocking.length - shown.length} more (see the full report)`);
  }
  return lines.join("\n");
}

/**
 * Render a repair prompt template by substituting the five known tokens.
 * Unknown `{token}` placeholders are preserved verbatim; a missing dashboard
 * URL renders as an empty string.
 */
export function renderQualityRepairPrompt(
  template: string,
  data: QualityRepairPromptData,
): string {
  return template
    .replaceAll("{issueCount}", String(data.issueCount))
    .replaceAll("{issues}", data.issues)
    .replaceAll("{reportPath}", data.reportPath)
    .replaceAll("{dashboardUrl}", data.dashboardUrl ?? "")
    .replaceAll("{threshold}", data.threshold);
}

/**
 * Resolve the blocked-gate detail from `quality_repair_prompt` with strict
 * read semantics:
 * - found with `{issues}` → render the custom template;
 * - missing-file / missing-key → built-in default, no audit;
 * - found without `{issues}` or any configuration error → built-in default
 *   plus a `quality_repair_prompt_fallback` warn audit.
 */
export async function resolveQualityRepairDetail(
  projectRoot: string,
  workDir: string | undefined,
  report: QualityReport,
  blocking: QualityIssue[],
  opts: ResolveQualityRepairDetailOptions,
): Promise<string> {
  const fallbackOpts: QualityFailureDetailOptions = {
    maxIssuesInPrompt: opts.maxIssuesInPrompt,
    reportPath: opts.reportPath,
    ...(opts.dashboardUrl ? { dashboardUrl: opts.dashboardUrl } : {}),
  };
  const result = await readStrictPromptKey(projectRoot, "quality_repair_prompt", workDir);
  if (result.status === "found") {
    if (result.value.includes("{issues}")) {
      return renderQualityRepairPrompt(result.value, {
        issueCount: blocking.length,
        issues: formatBlockingIssueList(blocking, opts.maxIssuesInPrompt),
        reportPath: opts.reportPath,
        dashboardUrl: opts.dashboardUrl ?? report.dashboardUrl ?? "",
        threshold: opts.threshold,
      });
    }
    await safeWriteAuditLog(
      "quality_repair_prompt_fallback",
      { reason: "missing_issues_placeholder", filePath: result.filePath },
      "warn",
    );
    return buildQualityFailureDetail(report, blocking, fallbackOpts);
  }
  if (result.status !== "missing-file" && result.status !== "missing-key") {
    const reason = result.status === "invalid-value"
      ? `invalid-value:${result.reason}`
      : result.status;
    await safeWriteAuditLog(
      "quality_repair_prompt_fallback",
      { reason, filePath: result.filePath },
      "warn",
    );
  }
  return buildQualityFailureDetail(report, blocking, fallbackOpts);
}
