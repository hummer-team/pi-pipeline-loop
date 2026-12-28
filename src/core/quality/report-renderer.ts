/**
 * @module core/quality/report-renderer
 * 267/268: human-readable quality report rendering (grouped by native level)
 * and read-back of the editable `Fix required: Y/N` marks (the legacy Chinese
 * marker `需要修复` is still accepted as a compatibility alias).
 */

import { mapDisplayLevelToSeverity, selectBlockingIssues } from "./report-parser";
import {
  QUALITY_SEVERITY_RANK,
  type QualityIssue,
  type QualityReport,
  type QualitySeverity,
} from "./types";

/** Options controlling human report rendering. */
export interface RenderHumanReportOptions {
  threshold: QualitySeverity;
  round: number;
  dashboardUrl?: string;
}

/** Result of reading repair marks back from an edited human report. */
export interface RepairMarksResult {
  marks: Map<number, boolean>;
  warnings: string[];
}

const MARK_LINE_PATTERN = /^\s*(?:[-*]\s*)?(?:Fix required|需要修复)\s*[:：]\s*(.*?)\s*$/i;
const VALID_MARK_PATTERN = /^[YNyn]$/;
const ENTRY_LINE_PATTERN = /^\s*\[(\d+)\]\s+(\S+)/;
const SUMMARY_THRESHOLD_PATTERN = /^Summary:.*\(threshold:\s*([A-Za-z]+)\)/;

function displayLevelOf(issue: QualityIssue): string {
  return issue.rawLevel && issue.rawLevel.trim() !== ""
    ? issue.rawLevel.trim()
    : issue.severity.toUpperCase();
}

function isBlocking(issue: QualityIssue, threshold: QualitySeverity): boolean {
  return QUALITY_SEVERITY_RANK[issue.severity] >= QUALITY_SEVERITY_RANK[threshold];
}

/**
 * Render the human-readable, editable quality report markdown.
 * Entries are grouped by native severity label (rawLevel) while the summary
 * counts blocking issues using the normalized threshold.
 */
export function renderHumanReport(
  report: QualityReport,
  opts: RenderHumanReportOptions,
): string {
  const blockingCount = selectBlockingIssues(report, opts.threshold).length;
  const lines: string[] = [
    `# Quality Report (round ${opts.round})`,
    `Summary: ${blockingCount} blocking / ${report.issues.length} total (threshold: ${opts.threshold})`,
  ];
  const dashboardUrl = opts.dashboardUrl ?? report.dashboardUrl;
  if (dashboardUrl) {
    lines.push(`Sonar: ${dashboardUrl}`);
  }

  const groups = new Map<string, QualityIssue[]>();
  for (const issue of report.issues) {
    const level = displayLevelOf(issue);
    const bucket = groups.get(level);
    if (bucket) {
      bucket.push(issue);
    } else {
      groups.set(level, [issue]);
    }
  }

  for (const [level, issues] of groups) {
    lines.push("");
    lines.push(`## ${level}`);
    for (const issue of issues) {
      const mark = isBlocking(issue, opts.threshold) ? "Y" : "N";
      lines.push(`[${issue.index}] ${level} ${issue.file}:${issue.line} ${issue.rule}`);
      lines.push(`    ${issue.message}`);
      lines.push(`    Fix required: ${mark}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Read `Fix required: Y/N` marks from an edited report document (the legacy
 * Chinese marker `需要修复` is accepted as a compatibility alias).
 * Missing or invalid marks fall back to the blocking default (Y for issues at
 * or above the report threshold, N otherwise) with a warning.
 */
export function parseRepairMarks(content: string): RepairMarksResult {
  const warnings: string[] = [];
  const lines = content.split(/\r?\n/);

  let threshold: QualitySeverity = "high";
  for (const line of lines) {
    const match = SUMMARY_THRESHOLD_PATTERN.exec(line);
    if (match) {
      const candidate = match[1].toLowerCase();
      const mapped = mapDisplayLevelToSeverity(candidate);
      if (mapped) threshold = mapped;
      break;
    }
  }

  const defaults = new Map<number, boolean>();
  const marks = new Map<number, boolean>();
  let currentIndex: number | null = null;

  const defaultForLevel = (level: string): boolean => {
    const severity = mapDisplayLevelToSeverity(level) ?? "medium";
    return QUALITY_SEVERITY_RANK[severity] >= QUALITY_SEVERITY_RANK[threshold];
  };

  for (const line of lines) {
    const entryMatch = ENTRY_LINE_PATTERN.exec(line);
    if (entryMatch) {
      currentIndex = Number(entryMatch[1]);
      defaults.set(currentIndex, defaultForLevel(entryMatch[2]));
      continue;
    }
    const markMatch = MARK_LINE_PATTERN.exec(line);
    if (!markMatch) continue;
    if (currentIndex === null) {
      warnings.push("quality report: repair mark without a preceding issue entry");
      continue;
    }
    const raw = markMatch[1];
    if (VALID_MARK_PATTERN.test(raw)) {
      marks.set(currentIndex, raw.toUpperCase() === "Y");
    } else {
      const fallback = defaults.get(currentIndex) ?? true;
      warnings.push(
        `quality report: invalid repair mark "${raw}" for [${currentIndex}]; using default ${fallback ? "Y" : "N"}`,
      );
      marks.set(currentIndex, fallback);
    }
  }

  for (const [index, fallback] of defaults) {
    if (!marks.has(index)) {
      warnings.push(
        `quality report: missing repair mark for [${index}]; using default ${fallback ? "Y" : "N"}`,
      );
      marks.set(index, fallback);
    }
  }

  return { marks, warnings };
}
