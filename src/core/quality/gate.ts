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
import { safeWriteAuditLog } from "../../utils/auditLog";
import { splitCommandLine } from "./config";
import { buildDegradeEnvelope, buildQualityFailureDetail } from "./feedback";
import { parseQualityReport, selectBlockingIssues } from "./report-parser";
import { renderHumanReport } from "./report-renderer";
import type {
  QualityConfig,
  QualityGateOutcome,
  QualityReport,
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
}

/** Injected dependencies and feedback channels for the gate. */
export interface QualityGateDeps {
  execFn?: ExecFn;
  logError?: AuditLogFn;
  notify?: (msg: string) => void;
  wake?: (text: string) => Promise<void> | void;
  emitFeedback?: (input: EmitFeedbackInput) => Promise<void>;
  session?: { updateMeta(patch: Partial<SessionMeta>): unknown };
  /** True when an interactive ask menu is available (default false). */
  hasInteractiveUi?: boolean;
}

interface CommandRun {
  ok: boolean;
  reason?: string;
}

async function executeCommand(
  command: string,
  label: "probe" | "scan",
  projectRoot: string,
  timeoutMs: number,
  execFn: ExecFn,
): Promise<CommandRun> {
  const { cmd, args } = splitCommandLine(command);
  if (!cmd) {
    return { ok: false, reason: `${label} command is empty` };
  }
  try {
    const result = await execFn(cmd, args, projectRoot, { timeoutMs });
    if (result.killed) {
      return { ok: false, reason: `${label} command was killed (timeout ${timeoutMs}ms)` };
    }
    if (result.code !== 0) {
      return { ok: false, reason: `${label} command exited with code ${result.code}` };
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
): Promise<QualityGateOutcome> {
  const meta = ctx.meta;
  const pipelineId = meta.pipelineId ?? "";
  await safeWriteAuditLog(
    "quality_scanner_degraded",
    {
      pipelineId,
      stage: meta.currentStage,
      reason,
      command: config.command,
      reportPath: config.reportPath,
    },
    "warn",
    meta.pipelineId,
  );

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

  if (!deps.notify || !deps.wake) {
    await safeWriteAuditLog(
      "quality_feedback_channel_missing",
      {
        pipelineId,
        stage: meta.currentStage,
        hasNotify: String(!!deps.notify),
        hasWake: String(!!deps.wake),
      },
      "warn",
      meta.pipelineId,
    );
  }
  deps.notify?.(`Quality gate degraded: ${reason}`);
  if (deps.wake) {
    try {
      await deps.wake(
        `Quality scanner degraded (${reason}). Check the scanner prerequisites and re-run verification; no verify attempts were consumed.`,
      );
    } catch (err: unknown) {
      await safeWriteAuditLog(
        "quality_degraded_wake_failed",
        {
          pipelineId,
          stage: meta.currentStage,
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
  const fileName = `quality-report-${ctx.round}.md`;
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

async function runScanAndReport(
  config: QualityConfig,
  ctx: QualityGateContext,
  deps: QualityGateDeps,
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

  const scan = await executeCommand(
    config.command,
    "scan",
    ctx.projectRoot,
    config.timeoutMs,
    deps.execFn!,
  );
  if (!scan.ok) {
    return degradeOutcome(scan.reason ?? "scan command failed", config, ctx, deps);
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

  if (config.repairMode === "ask" && !deps.hasInteractiveUi) {
    await safeWriteAuditLog(
      "quality_ask_fallback_auto",
      {
        pipelineId,
        stage: ctx.meta.currentStage,
        reason: "no interactive UI available",
      },
      "warn",
      ctx.meta.pipelineId,
    );
  }

  const detail = buildQualityFailureDetail(parsed.report, blocking, {
    maxIssuesInPrompt: config.maxIssuesInPrompt,
    reportPath,
    ...(parsed.report.dashboardUrl ? { dashboardUrl: parsed.report.dashboardUrl } : {}),
  });
  await safeWriteAuditLog(
    "quality_gate_blocked",
    {
      pipelineId,
      stage: ctx.meta.currentStage,
      round: String(ctx.round),
      blockingCount: String(blocking.length),
      total: String(parsed.report.issues.length),
      reportPath,
    },
    "warn",
    ctx.meta.pipelineId,
  );
  return {
    status: "blocked",
    report: parsed.report,
    blocking,
    reportPath,
    failure: { ruleType: "quality", detail },
  };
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

  const probe = await executeCommand(
    config.probe,
    "probe",
    ctx.projectRoot,
    config.timeoutMs,
    deps.execFn,
  );
  if (!probe.ok) {
    return degradeOutcome(probe.reason ?? "probe command failed", config, ctx, deps);
  }

  return runScanAndReport(config, ctx, deps);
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
