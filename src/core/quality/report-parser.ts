/**
 * @module core/quality/report-parser
 * 267: scanner-independent parsing of machine reports (SARIF or minimal JSON)
 * into the normalized {@link QualityReport} shape.
 */

import {
  QUALITY_DEFAULTS,
  QUALITY_SEVERITY_RANK,
  type QualityIssue,
  type QualityReport,
  type QualityReportFormat,
  type QualitySeverity,
} from "./types";

/** Result of parsing a machine report: normalized report plus non-fatal warnings. */
export interface QualityReportParseResult {
  report: QualityReport;
  warnings: string[];
}

const SONAR_NATIVE: Record<string, QualitySeverity> = {
  blocker: "blocker",
  critical: "high",
  major: "medium",
  minor: "low",
  info: "info",
};

const SARIF_LEVEL: Record<string, QualitySeverity> = {
  error: "high",
  warning: "medium",
  note: "low",
  none: "info",
};

const NORMALIZED_NAMES: Record<string, QualitySeverity> = {
  blocker: "blocker",
  high: "high",
  medium: "medium",
  low: "low",
  info: "info",
};

/**
 * Map a native Sonar severity label to its normalized severity.
 * Unknown labels return undefined.
 */
export function mapSonarSeverity(label: string): QualitySeverity | undefined {
  return SONAR_NATIVE[label.trim().toLowerCase()];
}

/**
 * Map an arbitrary display label (native Sonar, SARIF level, or normalized
 * name) to a normalized severity. Unknown labels return undefined.
 */
export function mapDisplayLevelToSeverity(label: string): QualitySeverity | undefined {
  const key = label.trim().toLowerCase();
  return SONAR_NATIVE[key] ?? SARIF_LEVEL[key] ?? NORMALIZED_NAMES[key];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonParseObject(raw: string, format: QualityReportFormat): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: unknown) {
    throw new Error(`Invalid ${format.toUpperCase()} quality report: ${String(err)}`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`Invalid ${format.toUpperCase()} quality report: root must be an object`);
  }
  return parsed;
}

function sortAndIndex(issues: Omit<QualityIssue, "index">[]): QualityIssue[] {
  const sorted = [...issues].sort((a, b) => {
    const rankDiff = QUALITY_SEVERITY_RANK[b.severity] - QUALITY_SEVERITY_RANK[a.severity];
    if (rankDiff !== 0) return rankDiff;
    if (a.file !== b.file) return a.file < b.file ? -1 : 1;
    if (a.line !== b.line) return a.line - b.line;
    if (a.rule !== b.rule) return a.rule < b.rule ? -1 : 1;
    return a.message < b.message ? -1 : a.message > b.message ? 1 : 0;
  });
  return sorted.map((issue, i) => ({ ...issue, index: i + 1 }));
}

function parseSarif(root: Record<string, unknown>, warnings: string[]): Omit<QualityIssue, "index">[] {
  if (!Array.isArray(root.runs)) {
    throw new Error("Invalid SARIF quality report: missing runs array");
  }
  const issues: Omit<QualityIssue, "index">[] = [];
  for (const run of root.runs) {
    if (!isRecord(run)) {
      throw new Error("Invalid SARIF quality report: run must be an object");
    }
    const results = run.results;
    if (results === undefined) continue;
    if (!Array.isArray(results)) {
      throw new Error("Invalid SARIF quality report: results must be an array");
    }
    for (const result of results) {
      if (!isRecord(result)) {
        throw new Error("Invalid SARIF quality report: result must be an object");
      }
      const props = isRecord(result.properties) ? result.properties : {};
      const sonarSeverity = typeof props.sonarSeverity === "string" ? props.sonarSeverity : undefined;
      const level = typeof result.level === "string" ? result.level : undefined;
      let severity: QualitySeverity;
      let rawLevel: string | undefined;
      if (sonarSeverity !== undefined) {
        rawLevel = sonarSeverity;
        const mapped = mapSonarSeverity(sonarSeverity);
        if (mapped) {
          severity = mapped;
        } else {
          severity = "medium";
          warnings.push(`quality report: unknown sonarSeverity "${sonarSeverity}"; mapped to medium`);
        }
      } else if (level === undefined) {
        severity = "info";
      } else {
        rawLevel = level;
        const mapped = SARIF_LEVEL[level.toLowerCase()];
        if (mapped) {
          severity = mapped;
        } else {
          severity = "medium";
          warnings.push(`quality report: unknown SARIF level "${level}"; mapped to medium`);
        }
      }
      const message = isRecord(result.message) && typeof result.message.text === "string"
        ? result.message.text
        : "";
      const ruleId = typeof result.ruleId === "string"
        ? result.ruleId
        : (typeof result.ruleIndex === "number" ? `rule#${result.ruleIndex}` : "unknown");
      let file = "";
      let line = 0;
      const locations = result.locations;
      if (Array.isArray(locations) && locations.length > 0 && isRecord(locations[0])) {
        const physical = locations[0].physicalLocation;
        if (isRecord(physical)) {
          const artifact = physical.artifactLocation;
          if (isRecord(artifact) && typeof artifact.uri === "string") file = artifact.uri;
          const region = physical.region;
          if (isRecord(region) && typeof region.startLine === "number") line = region.startLine;
        }
      }
      issues.push({ severity, rawLevel, file, line, rule: ruleId, message });
    }
  }
  return issues;
}

function parseJson(root: Record<string, unknown>, warnings: string[]): Omit<QualityIssue, "index">[] {
  if (!Array.isArray(root.issues)) {
    throw new Error("Invalid JSON quality report: missing issues array");
  }
  const issues: Omit<QualityIssue, "index">[] = [];
  for (const rawIssue of root.issues) {
    if (!isRecord(rawIssue)) {
      throw new Error("Invalid JSON quality report: issue must be an object");
    }
    const { severity: rawSeverity, file, line, rule, message } = rawIssue;
    if (typeof rawSeverity !== "string" || rawSeverity.trim() === "") {
      throw new Error("Invalid JSON quality report: issue.severity must be a non-empty string");
    }
    if (typeof file !== "string") {
      throw new Error("Invalid JSON quality report: issue.file must be a string");
    }
    if (typeof line !== "number" || !Number.isFinite(line)) {
      throw new Error("Invalid JSON quality report: issue.line must be a number");
    }
    if (typeof rule !== "string") {
      throw new Error("Invalid JSON quality report: issue.rule must be a string");
    }
    if (typeof message !== "string") {
      throw new Error("Invalid JSON quality report: issue.message must be a string");
    }
    const normalized = mapDisplayLevelToSeverity(rawSeverity);
    let severity: QualitySeverity;
    if (normalized) {
      severity = normalized;
    } else {
      severity = "medium";
      warnings.push(`quality report: unknown severity "${rawSeverity}"; mapped to medium`);
    }
    issues.push({
      severity,
      rawLevel: rawSeverity,
      file,
      line,
      rule,
      message,
    });
  }
  return issues;
}

/** Report format literal accepted by the parser (alias of QualityReportFormat). */
export type { QualityReportFormat };

/**
 * Parse a machine report string into a normalized QualityReport.
 * Throws on invalid JSON or structurally invalid report content.
 */
export function parseQualityReport(
  raw: string,
  format: QualityReportFormat,
): QualityReportParseResult {
  const warnings: string[] = [];
  const root = jsonParseObject(raw, format);
  const issues = format === "sarif" ? parseSarif(root, warnings) : parseJson(root, warnings);
  const report: QualityReport = { issues: sortAndIndex(issues) };
  if (typeof root.dashboardUrl === "string" && root.dashboardUrl.trim() !== "") {
    report.dashboardUrl = root.dashboardUrl.trim();
  }
  return { report, warnings };
}

/**
 * Filter issues at or above the configured severity threshold.
 * Preserves the parser-assigned ordering and indexes.
 */
export function selectBlockingIssues(
  report: QualityReport,
  threshold: QualitySeverity = QUALITY_DEFAULTS.severityThreshold,
): QualityIssue[] {
  const thresholdRank = QUALITY_SEVERITY_RANK[threshold];
  return report.issues.filter((issue) => QUALITY_SEVERITY_RANK[issue.severity] >= thresholdRank);
}
