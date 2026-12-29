/**
 * @module core/quality/gate
 * 267: quality gate orchestration — probe, scan, parse, render, threshold
 * filtering, degradation handling, and merging the outcome into verification.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AuditLogFn, ExecFn, SessionMeta } from "../../types";
import type { EmitFeedbackInput } from "../feedback/envelope";
import { emitFeedback } from "../feedback/envelope";
import {
  auditLogDirForPipeline,
  getDateAuditFileName,
  safeWriteAuditLog,
} from "../../utils/auditLog";
import { splitCommandLine } from "./config";
import { buildDegradeEnvelope } from "./feedback";
import {
  buildScanGuidance,
  classifyScanFailure,
  resolveScriptPath,
} from "./scan-diagnostics";
import { parseQualityReport, selectBlockingIssues } from "./report-parser";
import { renderHumanReport } from "./report-renderer";
import { decideRepair, qualityIssueKey, type RepairDecisionUi } from "./repair-decision";
import { resolveQualityRepairDetail } from "./repair-prompt";
import { resolveScanScope, type ScanScopeResolution } from "./scan-scope";
import type {
  QualityConfig,
  QualityGateOutcome,
  QualityIssue,
  QualityReport,
  QualityUi,
} from "./types";
import type {
  StructuredVerifyResult,
  VerificationRunResult,
  VerifyFailure,
  VerifyResult,
} from "../auto-verifier";

/** Execution context for one gate run. */
export interface QualityGateContext {
  projectRoot: string;
  reviewDir: string;
  round: number;
  meta: SessionMeta;
  /** Explicit scan paths passed by the manual command (overrides scanScope). */
  explicitPaths?: string[];
  /** Audit/behavior tag for the gate run; defaults to "stage-exit". */
  trigger?: "stage-exit" | "review-entry" | "manual-scan";
  /** Plugin asset dir override (honors a custom piWorkDir for prompt reads). */
  workDir?: string;
}

/** Injected dependencies and feedback channels for the gate. */
export interface QualityGateDeps {
  execFn?: ExecFn;
  logError?: AuditLogFn;
  notify?: (msg: string) => void;
  wake?: (text: string) => Promise<void> | void;
  emitFeedback?: (input: EmitFeedbackInput) => Promise<void>;
  session?: { updateMeta(patch: Partial<SessionMeta>): unknown };
  /** Interactive UI surface (select/confirm/input + capability). */
  ui?: QualityUi;
  /** True when an interactive ask menu is available (default false). */
  hasInteractiveUi?: boolean;
}

function resolveNotify(deps: QualityGateDeps): ((msg: string) => void) | undefined {
  return deps.notify ?? deps.ui?.notify;
}

function resolveWake(deps: QualityGateDeps): ((text: string) => Promise<void> | void) | undefined {
  return deps.wake ?? deps.ui?.wake;
}

interface CommandRun {
  ok: boolean;
  reason?: string;
  /** Last <=2000 characters of stderr on failure (diagnostics evidence). */
  stderrTail?: string;
}

const STDERR_TAIL_CHARS = 2000;

function tailText(text: string, maxChars: number): string {
  return text.length > maxChars ? text.slice(text.length - maxChars) : text;
}

async function executeCommand(
  command: string,
  label: "probe" | "scan",
  projectRoot: string,
  timeoutMs: number,
  execFn: ExecFn,
  extraArgs?: string[],
): Promise<CommandRun> {
  const { cmd, args } = splitCommandLine(command);
  if (!cmd) {
    return { ok: false, reason: `${label} command is empty` };
  }
  try {
    const result = await execFn(
      cmd,
      extraArgs && extraArgs.length > 0 ? [...args, ...extraArgs] : args,
      projectRoot,
      { timeoutMs },
    );
    if (result.killed) {
      return { ok: false, reason: `${label} command was killed (timeout ${timeoutMs}ms)` };
    }
    if (result.code !== 0) {
      const stderrTail = tailText(result.stderr ?? "", STDERR_TAIL_CHARS);
      return {
        ok: false,
        reason: `${label} command exited with code ${result.code}`,
        ...(stderrTail ? { stderrTail } : {}),
      };
    }
    return { ok: true };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `${label} command failed: ${message}` };
  }
}

async function degradeOutcome(
  reason: string,
  config: QualityConfig,
  ctx: QualityGateContext,
  deps: QualityGateDeps,
  stderrTail?: string,
): Promise<QualityGateOutcome> {
  const meta = ctx.meta;
  const pipelineId = meta.pipelineId ?? "";
  const trigger = ctx.trigger ?? "stage-exit";
  const failureClass = classifyScanFailure({ reason, ...(stderrTail ? { stderrTail } : {}) });
  await safeWriteAuditLog(
    "quality_scanner_degraded",
    {
      pipelineId,
      stage: meta.currentStage,
      trigger,
      reason,
      command: config.command,
      reportPath: config.reportPath,
      failureClass,
      stderrTail: tailText(stderrTail ?? "", STDERR_TAIL_CHARS),
    },
    "warn",
    meta.pipelineId,
  );

  // Review-entry scans never consume the feedback envelope: its fixTarget is
  // meaningless to the reviewer and emitFeedback would write meta.lastFeedback,
  // suppressing hard_stop_without_feedback observability. Visibility is carried
  // by the injected degraded section instead (DR-1-6).
  if (trigger === "review-entry") {
    return { status: "degraded", reason };
  }

  const envelope = buildDegradeEnvelope(reason, config, meta);
  const emitter = deps.emitFeedback ?? emitFeedback;
  const emitSession = deps.session
    ? {
        updateMeta: (patch: Partial<SessionMeta>): SessionMeta | undefined => {
          deps.session!.updateMeta(patch);
          return undefined;
        },
      }
    : undefined;
  await emitter({
    envelope,
    meta,
    ...(emitSession ? { session: emitSession } : {}),
  });

  const notify = resolveNotify(deps);
  const wake = resolveWake(deps);
  if (!notify || !wake) {
    await safeWriteAuditLog(
      "quality_feedback_channel_missing",
      {
        pipelineId,
        stage: meta.currentStage,
        trigger,
        hasNotify: String(!!notify),
        hasWake: String(!!wake),
      },
      "warn",
      meta.pipelineId,
    );
  }
  const auditLogDir = auditLogDirForPipeline(pipelineId);
  const guidance = buildScanGuidance(failureClass, {
    command: config.command,
    reportPath: config.reportPath,
    ...(stderrTail ? { stderrTail: tailText(stderrTail, STDERR_TAIL_CHARS) } : {}),
    ...(auditLogDir ? { auditLogPath: path.join(auditLogDir, getDateAuditFileName()) } : {}),
  });
  notify?.(`Quality gate degraded: ${reason}\n${guidance}`);
  if (wake) {
    try {
      await wake(
        `Quality scanner degraded (${reason}). Check the scanner prerequisites and re-run verification; no verify attempts were consumed.`,
      );
    } catch (err: unknown) {
      await safeWriteAuditLog(
        "quality_degraded_wake_failed",
        {
          pipelineId,
          stage: meta.currentStage,
          trigger,
          error: err instanceof Error ? err.message : String(err),
        },
        "warn",
        meta.pipelineId,
      );
    }
  }
  return { status: "degraded", reason };
}

async function readAndParseReport(
  absReportPath: string,
  config: QualityConfig,
  ctx: QualityGateContext,
  deps: QualityGateDeps,
): Promise<{ report: QualityReport; warnings: string[] } | QualityGateOutcome> {
  let raw: string;
  try {
    raw = await fs.readFile(absReportPath, "utf-8");
  } catch (err: unknown) {
    deps.logError?.("quality_report_read_error", {
      reportPath: absReportPath,
      error: err instanceof Error ? err.message : String(err),
    });
    return degradeOutcome(`report file missing or unreadable: ${config.reportPath}`, config, ctx, deps);
  }
  try {
    return parseQualityReport(raw, config.reportFormat);
  } catch (err: unknown) {
    deps.logError?.("quality_report_parse_error", {
      reportPath: absReportPath,
      error: err instanceof Error ? err.message : String(err),
    });
    return degradeOutcome(
      `report parse failed: ${err instanceof Error ? err.message : String(err)}`,
      config,
      ctx,
      deps,
    );
  }
}

function isOutcome(value: { report: QualityReport; warnings: string[] } | QualityGateOutcome): value is QualityGateOutcome {
  return "status" in value;
}

async function writeHumanReport(
  report: QualityReport,
  config: QualityConfig,
  ctx: QualityGateContext,
): Promise<{ relativePath: string } | { error: string }> {
  // Review-entry scans keep a separate report file family so they never
  // overwrite a stage-exit report with the same round number (DR-1-8).
  const fileName = ctx.trigger === "review-entry"
    ? `quality-report-review-${ctx.round}.md`
    : `quality-report-${ctx.round}.md`;
  const relativePath = path.join(ctx.reviewDir, fileName);
  const absPath = path.resolve(ctx.projectRoot, ctx.reviewDir, fileName);
  const markdown = renderHumanReport(report, {
    threshold: config.severityThreshold,
    round: ctx.round,
    ...(report.dashboardUrl ? { dashboardUrl: report.dashboardUrl } : {}),
  });
  try {
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await fs.writeFile(absPath, markdown, "utf-8");
    return { relativePath };
  } catch (err: unknown) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

function isAskUiAvailable(deps: QualityGateDeps): boolean {
  const interactive = deps.hasInteractiveUi ?? deps.ui?.hasInteractiveUi ?? false;
  const ui = deps.ui;
  return (
    interactive
    && !!ui
    && typeof ui.select === "function"
    && typeof ui.confirm === "function"
    && typeof ui.input === "function"
  );
}

function resolveDecisionUi(deps: QualityGateDeps): RepairDecisionUi {
  const ui = deps.ui!;
  return {
    select: ui.select!,
    confirm: (message: string, detail?: string) => ui.confirm!(message, detail ?? ""),
    input: (message: string, placeholder?: string) => ui.input!(message, placeholder),
    ...(ui.notify ? { notify: ui.notify } : {}),
  };
}

async function clearSelection(deps: QualityGateDeps): Promise<void> {
  if (deps.session) {
    await deps.session.updateMeta({ qualitySelection: undefined });
  }
}

async function persistSelection(
  deps: QualityGateDeps,
  selection: NonNullable<SessionMeta["qualitySelection"]>,
): Promise<void> {
  if (deps.session) {
    await deps.session.updateMeta({ qualitySelection: selection });
  }
}

async function resolveValidSelection(
  meta: SessionMeta,
  deps: QualityGateDeps,
): Promise<string[] | undefined> {
  const selection = meta.qualitySelection;
  if (!selection) return undefined;
  if (
    selection.stage === meta.currentStage
    && selection.stageStartTime === meta.stageStartTime
    && selection.keys.length > 0
  ) {
    return selection.keys;
  }
  await clearSelection(deps);
  return undefined;
}

async function buildBlockedOutcome(
  report: QualityReport,
  blocking: QualityIssue[],
  reportPath: string,
  config: QualityConfig,
  ctx: QualityGateContext,
): Promise<QualityGateOutcome> {
  const detail = await resolveQualityRepairDetail(
    ctx.projectRoot,
    ctx.workDir,
    report,
    blocking,
    {
      maxIssuesInPrompt: config.maxIssuesInPrompt,
      reportPath,
      threshold: config.severityThreshold,
      ...(report.dashboardUrl ? { dashboardUrl: report.dashboardUrl } : {}),
    },
  );
  return {
    status: "blocked",
    report,
    blocking,
    reportPath,
    failure: { ruleType: "quality", detail },
  };
}

type AskChoiceResult =
  | { kind: "outcome"; outcome: QualityGateOutcome }
  | { kind: "blocking"; blocking: QualityIssue[] };

async function applyAskChoice(
  report: QualityReport,
  blocking: QualityIssue[],
  reportPath: string,
  ctx: QualityGateContext,
  deps: QualityGateDeps,
): Promise<AskChoiceResult> {
  const decision = await decideRepair(report, blocking, {
    ui: resolveDecisionUi(deps),
    reportPath,
    ...(report.dashboardUrl ? { dashboardUrl: report.dashboardUrl } : {}),
    meta: ctx.meta,
    projectRoot: ctx.projectRoot,
    ...(deps.logError ? { logError: deps.logError } : {}),
  });

  if (decision.kind === "defer") {
    return {
      kind: "outcome",
      outcome: {
        status: "deferred",
        report,
        blocking,
        reportPath,
        failure: {
          ruleType: "quality",
          detail: "quality gate deferred by user; re-decide on next settle",
          nonCountable: true,
        },
      },
    };
  }
  if (decision.kind === "skip") {
    await clearSelection(deps);
    return {
      kind: "outcome",
      outcome: {
        status: "pass",
        report,
        blocking: [],
        reportPath,
        reason: "accepted risk (skip)",
      },
    };
  }
  if (decision.kind === "fix-all") {
    await clearSelection(deps);
    return { kind: "blocking", blocking };
  }

  const selected = new Set(decision.indices);
  const subset = blocking.filter((issue) => selected.has(issue.index));
  const excluded = blocking.filter((issue) => !selected.has(issue.index));
  await persistSelection(deps, {
    stage: ctx.meta.currentStage,
    stageStartTime: ctx.meta.stageStartTime,
    keys: decision.keys,
    reportRound: ctx.round,
  });
  if (excluded.length > 0) {
    await safeWriteAuditLog(
      "quality_accepted_risk",
      {
        pipelineId: ctx.meta.pipelineId ?? "",
        stage: ctx.meta.currentStage,
        scope: "filter-excluded",
        count: String(excluded.length),
        keys: excluded.map(qualityIssueKey).join(",").slice(0, 500),
        reportPath,
      },
      "warn",
      ctx.meta.pipelineId,
    );
  }
  return { kind: "blocking", blocking: subset };
}

async function processBlocking(
  report: QualityReport,
  blocking: QualityIssue[],
  reportPath: string,
  config: QualityConfig,
  ctx: QualityGateContext,
  deps: QualityGateDeps,
): Promise<QualityGateOutcome> {
  const meta = ctx.meta;
  const pipelineId = meta.pipelineId ?? "";
  let effective = blocking;
  const selection = await resolveValidSelection(meta, deps);

  if (selection) {
    const selectedKeys = new Set(selection);
    const subset = blocking.filter((issue) => selectedKeys.has(qualityIssueKey(issue)));
    if (subset.length === 0) {
      await clearSelection(deps);
      return { status: "pass", report, blocking: [], reportPath };
    }
    effective = subset;
  } else if (config.repairMode === "ask") {
    if (isAskUiAvailable(deps)) {
      const applied = await applyAskChoice(report, blocking, reportPath, ctx, deps);
      if (applied.kind === "outcome") return applied.outcome;
      effective = applied.blocking;
    } else {
      await safeWriteAuditLog(
        "quality_ask_fallback_auto",
        {
          pipelineId,
          stage: meta.currentStage,
          reason: "no interactive UI available",
        },
        "warn",
        meta.pipelineId,
      );
    }
  }

  await safeWriteAuditLog(
    "quality_gate_blocked",
    {
      pipelineId,
      stage: meta.currentStage,
      trigger: ctx.trigger ?? "stage-exit",
      round: String(ctx.round),
      blockingCount: String(effective.length),
      total: String(report.issues.length),
      reportPath,
    },
    "warn",
    meta.pipelineId,
  );
  return await buildBlockedOutcome(report, effective, reportPath, config, ctx);
}

async function runScanAndReport(
  config: QualityConfig,
  ctx: QualityGateContext,
  deps: QualityGateDeps,
  scope: ScanScopeResolution,
): Promise<QualityGateOutcome> {
  const absReportPath = path.resolve(ctx.projectRoot, config.reportPath);
  // Freshness baseline: remove any stale report before scanning so an
  // exit-0 scan that writes nothing can never parse a previous round.
  try {
    await fs.rm(absReportPath, { force: true });
  } catch (err: unknown) {
    await safeWriteAuditLog(
      "quality_report_cleanup_failed",
      {
        pipelineId: ctx.meta.pipelineId ?? "",
        stage: ctx.meta.currentStage,
        reportPath: absReportPath,
        error: err instanceof Error ? err.message : String(err),
      },
      "warn",
      ctx.meta.pipelineId,
    );
  }

  const extraArgs = scope.kind === "files" ? ["--files", scope.files.join(",")] : [];
  const scan = await executeCommand(
    config.command,
    "scan",
    ctx.projectRoot,
    config.timeoutMs,
    deps.execFn!,
    extraArgs,
  );
  if (!scan.ok) {
    return degradeOutcome(scan.reason ?? "scan command failed", config, ctx, deps, scan.stderrTail);
  }

  const parsed = await readAndParseReport(absReportPath, config, ctx, deps);
  if (isOutcome(parsed)) return parsed;
  if (parsed.warnings.length > 0) {
    await safeWriteAuditLog(
      "quality_report_warning",
      {
        pipelineId: ctx.meta.pipelineId ?? "",
        stage: ctx.meta.currentStage,
        warnings: parsed.warnings.join("; ").slice(0, 500),
      },
      "warn",
      ctx.meta.pipelineId,
    );
  }

  const written = await writeHumanReport(parsed.report, config, ctx);
  if ("error" in written) {
    return degradeOutcome(`human report write failed: ${written.error}`, config, ctx, deps);
  }
  const reportPath = written.relativePath;
  const blocking = selectBlockingIssues(parsed.report, config.severityThreshold);
  const pipelineId = ctx.meta.pipelineId ?? "";

  if (blocking.length === 0) {
    await safeWriteAuditLog(
      "quality_gate_pass",
      {
        pipelineId,
        stage: ctx.meta.currentStage,
        trigger: ctx.trigger ?? "stage-exit",
        round: String(ctx.round),
        reportPath,
        total: String(parsed.report.issues.length),
      },
      "info",
      ctx.meta.pipelineId,
    );
    return {
      status: "pass",
      report: parsed.report,
      blocking: [],
      reportPath,
    };
  }

  return processBlocking(parsed.report, blocking, reportPath, config, ctx, deps);
}

/**
 * Execute the quality gate for one verification run.
 * Priority: disabled → skipped; missing execFn/probe/scan/parse/render failure
 * → degraded (no failure item); parsed and above-threshold issues → blocked
 * (single countable failure); otherwise pass.
 */
export async function runQualityGate(
  config: QualityConfig,
  ctx: QualityGateContext,
  deps: QualityGateDeps,
): Promise<QualityGateOutcome> {
  if (!config.enabled) {
    return { status: "skipped", reason: "quality gate disabled" };
  }
  if (!deps.execFn) {
    return degradeOutcome("pi.exec unavailable (no execFn)", config, ctx, deps);
  }

  const scope = await resolveScanScope(
    config,
    ctx.meta,
    deps.execFn,
    ctx.projectRoot,
    ctx.explicitPaths,
  );
  if (scope.kind === "skip") {
    await safeWriteAuditLog(
      "quality_scan_skipped_empty_diff",
      {
        pipelineId: ctx.meta.pipelineId ?? "",
        stage: ctx.meta.currentStage,
        trigger: ctx.trigger ?? "stage-exit",
      },
      "info",
      ctx.meta.pipelineId,
    );
    return { status: "skipped", reason: "empty_diff" };
  }

  // Preflight: a missing script can never produce a report, so intercept it
  // with materialization guidance before running any subprocess.
  const scriptPath = resolveScriptPath(config.command);
  if (scriptPath) {
    try {
      await fs.access(path.resolve(ctx.projectRoot, scriptPath));
    } catch {
      return degradeOutcome(`scan script missing: ${scriptPath}`, config, ctx, deps);
    }
  }

  const probe = await executeCommand(
    config.probe,
    "probe",
    ctx.projectRoot,
    config.timeoutMs,
    deps.execFn,
  );
  if (!probe.ok) {
    return degradeOutcome(probe.reason ?? "probe command failed", config, ctx, deps, probe.stderrTail);
  }

  return runScanAndReport(config, ctx, deps, scope);
}

/**
 * Merge a gate outcome into a verification result.
 * Only blocked/deferred outcomes alter the result; blocked/deferred failures
 * are appended to a `structuredResult` synthesized when the base verifier
 * short-circuited (e.g. `verify.require=false`).
 */
export function mergeGateOutcome(
  result: VerificationRunResult,
  outcome: QualityGateOutcome,
): VerificationRunResult {
  if (outcome.status !== "blocked" && outcome.status !== "deferred") {
    return result;
  }
  if (!outcome.failure) return result;

  const failure: VerifyFailure = {
    ruleType: outcome.failure.ruleType,
    detail: outcome.failure.detail,
    ...(outcome.failure.nonCountable ? { nonCountable: true } : {}),
  };
  const baseStructured: StructuredVerifyResult = result.structuredResult ?? {
    passed: true,
    failures: [],
  };
  const structuredResult: StructuredVerifyResult = {
    ...baseStructured,
    passed: false,
    failures: [...baseStructured.failures, failure],
  };
  const verifyResult: VerifyResult = {
    structured: structuredResult,
    overallPassed: false,
  };
  return {
    ...result,
    rulePassed: false,
    structuredResult,
    verifyResult,
  };
}
