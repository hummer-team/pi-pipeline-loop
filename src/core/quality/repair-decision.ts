/**
 * @module core/quality/repair-decision
 * 267: ask-mode repair decision menu — quick summary menu with Filter (number
 * or edited-document channels), Skip (accept risk), and Cancel (defer).
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AuditLogFn, SessionMeta } from "../../types";
import { safeWriteAuditLog } from "../../utils/auditLog";
import { parseRepairMarks } from "./report-renderer";
import type { QualityIssue, QualityReport } from "./types";

/** Outcome of the ask-mode repair decision. */
export type RepairDecision =
  | { kind: "fix-all" }
  | { kind: "filter"; keys: string[]; indices: number[] }
  | { kind: "skip" }
  | { kind: "defer" };

/** Minimal interactive UI surface required by the decision menu. */
export interface RepairDecisionUi {
  select: (message: string, options: string[]) => Promise<string | undefined>;
  confirm: (message: string, detail?: string) => Promise<boolean>;
  input: (message: string, placeholder?: string) => Promise<string | undefined>;
  notify?: (msg: string) => void;
}

/** Dependencies for {@link decideRepair}. */
export interface RepairDecisionDeps {
  ui: RepairDecisionUi;
  /** Human-readable quality report path (shown in the summary/audits). */
  reportPath: string;
  /** Optional dashboard link shown in the summary. */
  dashboardUrl?: string;
  /** Audit attribution context. */
  meta: Pick<SessionMeta, "pipelineId" | "currentStage">;
  /** Project root used to resolve relative document paths. */
  projectRoot?: string;
  logError?: AuditLogFn;
}

const OPTION_FIX_ALL = "Fix all";
const OPTION_FILTER = "Filter";
const OPTION_SKIP = "Skip (accept risk)";
const OPTION_CANCEL = "Cancel (defer)";
const MENU_OPTIONS = [OPTION_FIX_ALL, OPTION_FILTER, OPTION_SKIP, OPTION_CANCEL];
const MAX_FILTER_ATTEMPTS = 3;

/** Stable issue identity used to persist and match filter selections. */
export function qualityIssueKey(issue: Pick<QualityIssue, "rule" | "file" | "line">): string {
  return `${issue.rule}|${issue.file}|${issue.line}`;
}

function buildMenuTitle(
  blocking: QualityIssue[],
  report: QualityReport,
  deps: RepairDecisionDeps,
): string {
  const counts = new Map<string, number>();
  for (const issue of blocking) {
    const level = issue.rawLevel ?? issue.severity.toUpperCase();
    counts.set(level, (counts.get(level) ?? 0) + 1);
  }
  const distribution = [...counts.entries()].map(([level, count]) => `${level}:${count}`).join(", ");
  const lines = [
    `Quality gate: ${blocking.length} blocking issue(s) (${distribution})`,
    `Report: ${deps.reportPath}`,
  ];
  const dashboardUrl = deps.dashboardUrl ?? report.dashboardUrl;
  if (dashboardUrl) lines.push(`Sonar: ${dashboardUrl}`);
  return lines.join("\n");
}

/**
 * Parse a numeric selection ("1,3,5-8") into sorted 1-based indices.
 * Returns null for empty, malformed, reversed, or out-of-range input.
 */
export function parseIssueSelection(input: string, maxIndex: number): number[] | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(/[,，]/).map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const selected = new Set<number>();
  for (const part of parts) {
    const range = /^(\d+)\s*-\s*(\d+)$/.exec(part);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (start < 1 || end < start || end > maxIndex) return null;
      for (let n = start; n <= end; n++) selected.add(n);
      continue;
    }
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (n < 1 || n > maxIndex) return null;
    selected.add(n);
  }
  return [...selected].sort((a, b) => a - b);
}

function looksLikePath(value: string): boolean {
  return value.includes("/") || value.includes("\\") || value.toLowerCase().endsWith(".md");
}

async function subsetFromDocument(
  inputPath: string,
  deps: RepairDecisionDeps,
  blocking: QualityIssue[],
): Promise<QualityIssue[]> {
  const absPath = path.resolve(deps.projectRoot ?? process.cwd(), inputPath);
  const content = await fs.readFile(absPath, "utf-8");
  const { marks, warnings } = parseRepairMarks(content);
  if (warnings.length > 0) {
    await deps.logError?.("quality_repair_mark_warning", {
      reportPath: absPath,
      warnings: warnings.join("; ").slice(0, 500),
    });
  }
  return blocking.filter((issue) => marks.get(issue.index) === true);
}

async function confirmFilter(
  subset: QualityIssue[],
  deps: RepairDecisionDeps,
): Promise<RepairDecision | null> {
  const preview = subset
    .slice(0, 3)
    .map((issue) => `[${issue.index}] ${issue.severity.toUpperCase()} ${issue.file}:${issue.line} ${issue.rule}`)
    .join("\n");
  const ok = await deps.ui.confirm(
    `Repair ${subset.length} selected blocking issue(s)?`,
    preview,
  );
  if (!ok) return null;
  return {
    kind: "filter",
    keys: subset.map(qualityIssueKey),
    indices: subset.map((issue) => issue.index),
  };
}

async function handleFilter(
  report: QualityReport,
  blocking: QualityIssue[],
  deps: RepairDecisionDeps,
): Promise<RepairDecision | null> {
  const maxIndex = report.issues.length;
  const blockingByIndex = new Map(blocking.map((issue) => [issue.index, issue]));
  for (let attempt = 0; attempt < MAX_FILTER_ATTEMPTS; attempt++) {
    const raw = await deps.ui.input(
      "Issue numbers (e.g. 1,3,5-8) or path to an edited quality-report .md document:",
    );
    if (raw === undefined) return null;
    const value = raw.trim();
    if (looksLikePath(value)) {
      try {
        const subset = await subsetFromDocument(value, deps, blocking);
        if (subset.length === 0) {
          deps.ui.notify?.("No blocking issues selected.");
          return null;
        }
        return confirmFilter(subset, deps);
      } catch (err: unknown) {
        deps.ui.notify?.(
          `Could not read the report document (${err instanceof Error ? err.message : String(err)}).`,
        );
        continue;
      }
    }
    const indices = parseIssueSelection(value, maxIndex);
    if (indices === null) {
      deps.ui.notify?.(
        `Invalid selection. Use comma-separated numbers or ranges between 1 and ${maxIndex}.`,
      );
      continue;
    }
    const subset = indices
      .map((index) => blockingByIndex.get(index))
      .filter((issue): issue is QualityIssue => issue !== undefined);
    if (subset.length === 0) {
      deps.ui.notify?.("No blocking issues selected.");
      return null;
    }
    return confirmFilter(subset, deps);
  }
  deps.ui.notify?.("Too many invalid selections; returning to the quality gate menu.");
  return null;
}

async function handleSkip(
  blocking: QualityIssue[],
  deps: RepairDecisionDeps,
): Promise<RepairDecision | null> {
  const ok = await deps.ui.confirm(
    "Skip the quality gate and accept the risk?",
    `${blocking.length} blocking issue(s) will not be fixed.`,
  );
  if (!ok) return null;
  await safeWriteAuditLog(
    "quality_accepted_risk",
    {
      pipelineId: deps.meta.pipelineId ?? "",
      stage: deps.meta.currentStage,
      scope: "skip",
      count: String(blocking.length),
      keys: blocking.map(qualityIssueKey).join(",").slice(0, 500),
      reportPath: deps.reportPath,
    },
    "warn",
    deps.meta.pipelineId,
  );
  return { kind: "skip" };
}

async function handleCancel(
  blocking: QualityIssue[],
  deps: RepairDecisionDeps,
): Promise<RepairDecision> {
  deps.ui.notify?.("Quality gate deferred — you will be asked again after the next settle.");
  await safeWriteAuditLog(
    "quality_deferred",
    {
      pipelineId: deps.meta.pipelineId ?? "",
      stage: deps.meta.currentStage,
      count: String(blocking.length),
      reportPath: deps.reportPath,
    },
    "info",
    deps.meta.pipelineId,
  );
  return { kind: "defer" };
}

/**
 * Present the ask-mode repair menu and resolve one decision.
 * Loops back to the menu after cancelled/failed sub-flows.
 */
export async function decideRepair(
  report: QualityReport,
  blocking: QualityIssue[],
  deps: RepairDecisionDeps,
): Promise<RepairDecision> {
  const title = buildMenuTitle(blocking, report, deps);
  for (;;) {
    const choice = await deps.ui.select(title, MENU_OPTIONS);
    if (choice === OPTION_FIX_ALL) return { kind: "fix-all" };
    if (choice === OPTION_CANCEL || choice === undefined) return handleCancel(blocking, deps);
    if (choice === OPTION_SKIP) {
      const decision = await handleSkip(blocking, deps);
      if (decision) return decision;
      continue;
    }
    if (choice === OPTION_FILTER) {
      const decision = await handleFilter(report, blocking, deps);
      if (decision) return decision;
      continue;
    }
    deps.ui.notify?.("Unrecognized choice; please select an action again.");
  }
}
