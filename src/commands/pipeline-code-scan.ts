/**
 * @module pipeline-code-scan
 * 268: `/pipeline-code-scan [paths...]` — manual quality gate scan.
 *
 * Entry matrix:
 * - quality block missing or missing required fields → admission refused with
 *   English Step-N guidance, no scan (`enabled` does not gate manual scans);
 * - no session/meta/pipelineId or flowState=aborted → standalone scan (report
 *   only, never routes stage);
 * - terminal/frozen stages or stage outside {develop, review, fix} → notify
 *   availability hint, no scan;
 * - active develop/review/fix → runQualityGate and route blocking findings per
 *   stage semantics (review → existing review→fix seam; develop/fix → in-stage
 *   wake; no new transition edge).
 */

import type { Command, ExecFn, PipelineConfig, PipelineStage, SessionMeta } from "../types";
import { getFlowState } from "../core/flow-state";
import { docsDirsOf } from "../docs-paths";
import { createPipelineUI } from "../core/pipeline-ui";
import { hasInteractiveUI } from "../core/ui-capability";
import { runQualityGate, type QualityGateContext, type QualityGateDeps } from "../core/quality/gate";
import { buildAdmissionGuidance } from "../core/quality/scan-diagnostics";
import type { QualityConfig, QualityGateOutcome, QualityUi } from "../core/quality/types";
import { InvalidScanPathError } from "../core/quality/scan-scope";
import { routeReviewFailAuto } from "../core/stage-advancer";
import { safeWriteAuditLog } from "../utils/auditLog";

const SCANNABLE_STAGES: readonly PipelineStage[] = ["develop", "review", "fix"];

/** UI channels handed to the quality gate, mirroring the agent-settled wiring. */
function buildQualityUi(ctx: any): QualityUi {
  return {
    notify: (msg: string) => {
      ctx?.ui?.notify?.(msg);
    },
    ...(typeof ctx?.pi?.sendUserMessage === "function"
      ? {
          wake: async (text: string) => {
            await ctx.pi.sendUserMessage(text, { deliverAs: "followUp" });
          },
        }
      : {}),
    ...(typeof ctx?.ui?.select === "function"
      ? { select: (message: string, options: string[]) => ctx.ui.select(message, options) }
      : {}),
    ...(typeof ctx?.ui?.confirm === "function"
      ? { confirm: (message: string, detail?: string) => ctx.ui.confirm(message, detail ?? "") }
      : {}),
    ...(typeof ctx?.ui?.input === "function"
      ? { input: (message: string, placeholder?: string) => ctx.ui.input(message, placeholder) }
      : {}),
    hasInteractiveUi: hasInteractiveUI(ctx),
  };
}

/** Minimal detached meta stub used only for report-producing standalone scans. */
function buildDetachedScanMeta(meta: SessionMeta | undefined): SessionMeta {
  return {
    currentStage: meta?.currentStage ?? "develop",
    stageStartTime: Date.now(),
    pipelineId: "",
    domain: meta?.domain ?? { id: "general", version: "latest", skillPath: "" },
    summaries: {},
    loopCount: 0,
    currentStepIndex: 0,
    maxLoops: meta?.maxLoops ?? 1,
  };
}

function extractPaths(args: Record<string, unknown>): string[] {
  return Array.isArray(args?.paths)
    ? (args.paths as unknown[]).filter((p): p is string => typeof p === "string" && p.trim() !== "")
    : [];
}

function extractCounts(outcome: QualityGateOutcome): { blockingCount: number; totalCount: number } {
  return {
    blockingCount: outcome.blocking?.length ?? 0,
    totalCount: outcome.report?.issues.length ?? 0,
  };
}

/**
 * Fail-fast feedback for an invalid/non-existent explicit scan path (DR-2-2):
 * notify the user and audit without running any scanner command.
 */
async function reportInvalidPath(
  err: InvalidScanPathError,
  notify: (msg: string) => void,
  meta: SessionMeta | undefined,
): Promise<void> {
  notify(
    `Quality scan aborted: ${err.message}. Provide existing project-relative file or directory paths.`,
  );
  await safeWriteAuditLog(
    "quality_manual_scan_invalid_path",
    {
      pipelineId: meta?.pipelineId ?? "",
      stage: meta?.currentStage ?? "unknown",
      input: err.input,
      error: err.message,
    },
    "warn",
    meta?.pipelineId,
  );
}

/** Summary text for pass/skip/degraded/deferred outcomes shared by both branches. */
function notifyScanOutcome(
  outcome: QualityGateOutcome,
  notify: (msg: string) => void,
): void {
  const { blockingCount, totalCount } = extractCounts(outcome);
  switch (outcome.status) {
    case "pass":
      notify(
        `Quality scan passed: ${totalCount} total issue(s), no blocking issue. Report: ${outcome.reportPath ?? "n/a"}`,
      );
      break;
    case "skipped":
      notify(
        outcome.reason === "empty_diff"
          ? "Quality scan skipped: no changed files since the pipeline baseline (empty diff)."
          : `Quality scan skipped: ${outcome.reason ?? "not applicable"}.`,
      );
      break;
    case "deferred":
      notify("Quality scan deferred by user; no routing performed.");
      break;
    case "blocked":
      notify(
        `Quality scan found ${blockingCount} blocking issue(s) (${totalCount} total). Report: ${outcome.reportPath ?? "n/a"}`,
      );
      break;
    case "degraded":
      // Gate degradation already notified through the supplied channel.
      break;
  }
}

export function createPipelineCodeScanCommand(
  config: PipelineConfig,
  deps: { execFn?: ExecFn } = {},
): Command {
  return {
    name: "pipeline-code-scan",
    description: "Run a quality scan now (optional file/directory paths) and route blocking findings per stage",
    execute: async (args: Record<string, unknown>, ctx?: any): Promise<unknown> => {
      const notify = (msg: string): void => {
        ctx?.ui?.notify?.(msg);
      };
      const quality = config.quality;
      if (!quality || (quality.missingRequiredFields?.length ?? 0) > 0) {
        const refusalReason = quality ? "incomplete_fields" : "missing_block";
        notify(buildAdmissionGuidance(quality));
        await safeWriteAuditLog(
          "quality_manual_scan_admission_refused",
          {
            pipelineId: ctx?.session?.getMeta?.()?.pipelineId ?? "",
            stage: ctx?.session?.getMeta?.()?.currentStage ?? "unknown",
            reason: refusalReason,
            missingFields: (quality?.missingRequiredFields ?? []).join(","),
          },
          "warn",
          ctx?.session?.getMeta?.()?.pipelineId,
        );
        return { success: false };
      }
      const effectiveQuality: QualityConfig = { ...quality, enabled: true };
      const paths = extractPaths(args);
      const meta: SessionMeta | undefined = ctx?.session?.getMeta?.();
      const flowState = meta ? getFlowState(meta) : undefined;

      const hasActivePipeline = !!ctx?.session && !!meta && !!meta.pipelineId && flowState !== "aborted";
      if (!hasActivePipeline) {
        return await runStandaloneScan(config, effectiveQuality, deps, meta, paths, notify, ctx);
      }

      // Remaining non-running states and terminal stages: notify only, no scan.
      if (meta!.currentStage === "completed" || meta!.currentStage === "awaiting_human") {
        notify(
          `No active pipeline at a scannable stage (current: ${meta!.currentStage}). Run /pipeline-start before scanning.`,
        );
        return { success: false };
      }
      if (flowState !== "running") {
        notify(
          "Pipeline is frozen at a pending decision — resolve it with /pipeline-resume before running /pipeline-code-scan.",
        );
        return { success: false };
      }
      if (!SCANNABLE_STAGES.includes(meta!.currentStage)) {
        notify(
          `Quality scan is available only in develop, review or fix stages (current stage: ${meta!.currentStage}).`,
        );
        return { success: false };
      }

      const qualityUi = buildQualityUi(ctx);
      const gateCtx: QualityGateContext = {
        projectRoot: config.projectRoot,
        reviewDir: docsDirsOf(config).reviewDir,
        round: (meta!.verifyAttempts ?? 0) + 1,
        meta: meta!,
        workDir: config.piWorkDir,
        trigger: "manual-scan",
        ...(paths.length > 0 ? { explicitPaths: paths } : {}),
      };
      const gateDeps: QualityGateDeps = {
        ...(deps.execFn ? { execFn: deps.execFn } : {}),
        notify,
        ...(qualityUi.wake ? { wake: qualityUi.wake } : {}),
        session: ctx.session,
        ui: qualityUi,
        hasInteractiveUi: hasInteractiveUI(ctx),
      };

      const progressUi = createPipelineUI(config);
      progressUi.progressStart(ctx, "code-scan", "Scanning...");
      let outcome: QualityGateOutcome;
      try {
        outcome = await runQualityGate(effectiveQuality, gateCtx, gateDeps);
      } catch (err: unknown) {
        if (err instanceof InvalidScanPathError) {
          await reportInvalidPath(err, notify, meta);
          return { success: false };
        }
        throw err;
      } finally {
        progressUi.progressEnd(ctx);
      }

      const { blockingCount } = extractCounts(outcome);
      const scope = paths.length > 0 ? "files" : quality.scanScope;
      let routed = false;

      if (outcome.status === "degraded") {
        // The gate already notified/woke; return a degraded summary without
        // routing or consuming verify budget.
        await safeWriteAuditLog(
          "quality_manual_scan",
          {
            pipelineId: meta!.pipelineId,
            stage: meta!.currentStage,
            blockingCount: String(blockingCount),
            scope,
            routed: false,
          },
          "info",
          meta!.pipelineId,
        );
        return { success: false, message: `Quality scan degraded: ${outcome.reason ?? "unknown reason"}` };
      }

      if (outcome.status === "blocked") {
        if (meta!.currentStage === "review") {
          if (meta!.reviewRound === undefined) {
            notify(
              `Review round not established yet — report saved at ${outcome.reportPath ?? "n/a"}. Re-run /pipeline-code-scan after the reviewer round starts.`,
            );
            await safeWriteAuditLog(
              "quality_manual_scan_no_round",
              {
                pipelineId: meta!.pipelineId,
                stage: "review",
                blockingCount: String(blockingCount),
              },
              "warn",
              meta!.pipelineId,
            );
          } else {
            routed = await routeReviewFailAuto(
              config,
              { session: ctx.session, ui: ctx.ui, pi: ctx.pi },
              meta!,
              createPipelineUI(config),
              {
                reason: "manual quality scan found blocking issues",
                auditEvent: "quality_manual_scan_route_fix",
              },
            );
            if (!routed) {
              notify(
                "Blocking issues found, but routing to fix is deferred (cause: review executor still live / recheck owed / bound-exit refused / loop budget — see audit). If this review round concludes FAIL, the route runs automatically after the executor settles; otherwise re-run /pipeline-code-scan.",
              );
              await safeWriteAuditLog(
                "quality_manual_scan_route_deferred",
                {
                  pipelineId: meta!.pipelineId,
                  stage: "review",
                  blockingCount: String(blockingCount),
                  reportPath: outcome.reportPath ?? "",
                },
                "warn",
                meta!.pipelineId,
              );
            }
          }
        } else {
          // develop | fix: in-stage wake feedback; never opens a develop→fix edge.
          const detail = outcome.failure?.detail ?? "Quality scan found blocking issues.";
          if (typeof ctx?.pi?.sendUserMessage === "function") {
            await ctx.pi.sendUserMessage(detail, { deliverAs: "followUp" });
          } else {
            notify(detail);
            await safeWriteAuditLog(
              "quality_manual_scan_no_pi",
              {
                pipelineId: meta!.pipelineId,
                stage: meta!.currentStage,
                blockingCount: String(blockingCount),
              },
              "warn",
              meta!.pipelineId,
            );
          }
        }
      } else {
        notifyScanOutcome(outcome, notify);
      }

      await safeWriteAuditLog(
        "quality_manual_scan",
        {
          pipelineId: meta!.pipelineId,
          stage: meta!.currentStage,
          blockingCount: String(blockingCount),
          scope,
          routed,
        },
        "info",
        meta!.pipelineId,
      );
      return { success: true };
    },
  };
}

/**
 * Standalone scan branch (no active pipeline / aborted pipeline): produce a
 * report only. Uses a detached meta stub, never touches the real session meta
 * (DR-2-3: no session passed, trigger manual-scan, round 1) and never routes.
 */
async function runStandaloneScan(
  config: PipelineConfig,
  quality: QualityConfig,
  deps: { execFn?: ExecFn },
  meta: SessionMeta | undefined,
  paths: string[],
  notify: (msg: string) => void,
  ctx: any,
): Promise<unknown> {
  const detached = buildDetachedScanMeta(meta);
  const gateCtx: QualityGateContext = {
    projectRoot: config.projectRoot,
    reviewDir: docsDirsOf(config).reviewDir,
    round: 1,
    meta: detached,
    workDir: config.piWorkDir,
    trigger: "manual-scan",
    ...(paths.length > 0 ? { explicitPaths: paths } : {}),
  };
  const progressUi = createPipelineUI(config);
  progressUi.progressStart(ctx, "code-scan", "Scanning...");
  let outcome: QualityGateOutcome;
  try {
    outcome = await runQualityGate(quality, gateCtx, {
      ...(deps.execFn ? { execFn: deps.execFn } : {}),
      notify,
    });
  } catch (err: unknown) {
    if (err instanceof InvalidScanPathError) {
      await reportInvalidPath(err, notify, meta);
      return { success: false };
    }
    throw err;
  } finally {
    progressUi.progressEnd(ctx);
  }

  const { blockingCount } = extractCounts(outcome);
  notifyScanOutcome(outcome, notify);
  const scope = paths.length > 0 ? "files" : quality.scanScope;
  await safeWriteAuditLog(
    "quality_manual_scan",
    {
      pipelineId: "",
      stage: detached.currentStage,
      blockingCount: String(blockingCount),
      scope,
      routed: false,
    },
    "info",
  );
  // ctx is used only for the progress status bar; the standalone branch
  // intentionally consumes no session/pi channel.
  return { success: true };
}
