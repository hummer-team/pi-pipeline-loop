/**
 * @module core/quality/config
 * 267: validation and defaulting for the declarative `quality` config block,
 * plus the single predicate deciding whether the gate applies to a stage.
 */

import type { PipelineConfig } from "../../types";
import { hasShellOperator } from "../verifiers/command-verifier";
import {
  QUALITY_DEFAULTS,
  QUALITY_GATE_STAGES,
  QUALITY_SEVERITIES,
  type QualityConfig,
  type QualityRepairMode,
  type QualityReportFormat,
  type QualityScanScope,
  type QualitySeverity,
} from "./types";

const KNOWN_KEYS = new Set([
  "enabled",
  "command",
  "reportPath",
  "probe",
  "reportFormat",
  "severityThreshold",
  "timeoutMs",
  "repairMode",
  "maxIssuesInPrompt",
  "scanScope",
  "_comment",
]);

const REPORT_FORMATS: readonly QualityReportFormat[] = ["sarif", "json"];
const REPAIR_MODES: readonly QualityRepairMode[] = ["auto", "ask"];
const SCAN_SCOPES: readonly QualityScanScope[] = ["project", "incremental"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePositiveInt(
  raw: unknown,
  key: string,
  fallback: number,
  warnings: string[],
): number {
  if (raw === undefined) return fallback;
  if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) return raw;
  warnings.push(`quality.${key}: invalid value (${String(raw)}); using default ${fallback}`);
  return fallback;
}

function parseCommandField(
  raw: unknown,
  key: string,
  warnings: string[],
): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || raw.trim() === "") {
    warnings.push(`quality.${key}: expected a non-empty string`);
    return undefined;
  }
  const value = raw.trim();
  if (hasShellOperator(value)) {
    warnings.push(
      `quality.${key}: shell operators are not supported ("${value}"); split into a script invocation`,
    );
    return undefined;
  }
  return value;
}

/**
 * Validate and default a raw `quality` block.
 * Returns `config` only when a block was supplied; invalid required fields
 * downgrade the gate to `enabled: false` with warnings (best-effort, never
 * throws).
 */
export function parseQualityConfig(raw: unknown): {
  config?: QualityConfig;
  warnings: string[];
} {
  const warnings: string[] = [];
  if (raw === undefined) return { warnings };
  if (!isRecord(raw)) {
    warnings.push("quality: expected an object; ignoring the quality block");
    return { warnings };
  }

  for (const key of Object.keys(raw)) {
    // `_comment_*` annotations are the template convention and never warn.
    if (!KNOWN_KEYS.has(key) && !key.startsWith("_comment")) {
      warnings.push(`quality.${key}: unknown key ignored`);
    }
  }

  let enabled: boolean = QUALITY_DEFAULTS.enabled;
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled === "boolean") {
      enabled = raw.enabled;
    } else {
      warnings.push(`quality.enabled: expected boolean; using default ${enabled}`);
    }
  }

  const command = parseCommandField(raw.command, "command", warnings);
  const probe = parseCommandField(raw.probe, "probe", warnings);
  let reportPath: string | undefined;
  if (raw.reportPath !== undefined) {
    if (typeof raw.reportPath === "string" && raw.reportPath.trim() !== "") {
      reportPath = raw.reportPath.trim();
    } else {
      warnings.push("quality.reportPath: expected a non-empty string");
    }
  }

  const missingRequiredFields: string[] = [];
  for (const [key, value] of [
    ["command", command],
    ["reportPath", reportPath],
    ["probe", probe],
  ] as const) {
    if (!value) missingRequiredFields.push(key);
  }

  if (enabled) {
    for (const key of missingRequiredFields) {
      warnings.push(
        `quality.${key}: required when quality.enabled is true; quality gate disabled`,
      );
      enabled = false;
    }
  }

  let reportFormat: QualityReportFormat = QUALITY_DEFAULTS.reportFormat;
  if (raw.reportFormat !== undefined) {
    if (REPORT_FORMATS.includes(raw.reportFormat as QualityReportFormat)) {
      reportFormat = raw.reportFormat as QualityReportFormat;
    } else {
      warnings.push(
        `quality.reportFormat: invalid value (${String(raw.reportFormat)}); using "${reportFormat}"`,
      );
    }
  }

  let severityThreshold: QualitySeverity = QUALITY_DEFAULTS.severityThreshold;
  if (raw.severityThreshold !== undefined) {
    const candidate = typeof raw.severityThreshold === "string"
      ? raw.severityThreshold.trim().toLowerCase()
      : "";
    if (QUALITY_SEVERITIES.includes(candidate as QualitySeverity)) {
      severityThreshold = candidate as QualitySeverity;
    } else {
      warnings.push(
        `quality.severityThreshold: invalid value (${String(raw.severityThreshold)}); using "${severityThreshold}"`,
      );
    }
  }

  let repairMode: QualityRepairMode = QUALITY_DEFAULTS.repairMode;
  if (raw.repairMode !== undefined) {
    if (REPAIR_MODES.includes(raw.repairMode as QualityRepairMode)) {
      repairMode = raw.repairMode as QualityRepairMode;
    } else {
      warnings.push(
        `quality.repairMode: invalid value (${String(raw.repairMode)}); using "${repairMode}"`,
      );
    }
  }

  let scanScope: QualityScanScope = QUALITY_DEFAULTS.scanScope;
  if (raw.scanScope !== undefined) {
    if (SCAN_SCOPES.includes(raw.scanScope as QualityScanScope)) {
      scanScope = raw.scanScope as QualityScanScope;
    } else {
      warnings.push(
        `quality.scanScope: invalid value (${String(raw.scanScope)}); using "${scanScope}"`,
      );
    }
  }

  const timeoutMs = parsePositiveInt(raw.timeoutMs, "timeoutMs", QUALITY_DEFAULTS.timeoutMs, warnings);
  const maxIssuesInPrompt = parsePositiveInt(
    raw.maxIssuesInPrompt,
    "maxIssuesInPrompt",
    QUALITY_DEFAULTS.maxIssuesInPrompt,
    warnings,
  );

  return {
    config: {
      enabled,
      command: command ?? "",
      reportPath: reportPath ?? "",
      probe: probe ?? "",
      reportFormat,
      severityThreshold,
      timeoutMs,
      repairMode,
      maxIssuesInPrompt,
      scanScope,
      ...(missingRequiredFields.length > 0 ? { missingRequiredFields } : {}),
    },
    warnings,
  };
}

/**
 * True when the quality gate is a parallel trigger for stage verification:
 * the block is enabled AND the stage is one of the stage-exit gates.
 */
export function qualityGateApplies(
  config: Pick<PipelineConfig, "quality">,
  stage: string,
): boolean {
  return (
    config.quality?.enabled === true
    && (QUALITY_GATE_STAGES as readonly string[]).includes(stage)
  );
}

/**
 * Split a configured single-string command into `{ cmd, args }` on whitespace,
 * matching the existing `requiredCommands` convention.
 */
export function splitCommandLine(command: string): { cmd: string; args: string[] } {
  const parts = command.trim().split(/\s+/).filter(Boolean);
  return { cmd: parts[0] ?? "", args: parts.slice(1) };
}
