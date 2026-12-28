/**
 * @module pipeline-verify
 * Factory for the `pipeline_verify` tool.
 * Provides agent-triggered verification for stages configured with verify.mode = "tool".
 * Reads verify.md, runs structured rules + optional LLM verification, and auto-advances on success.
 */

import type { PipelineConfig, Tool, SessionMeta, PipelineStage, ExecFn } from "../types";
import { runVerification, precheckRequiredFiles, precheckClarifyAwaitAnswer } from "../core/auto-verifier";
import type { RunVerificationOptions } from "../core/auto-verifier";
import { applyVerifyPass, applyVerifyFail } from "../core/verify-advance";
import { createPipelineUI } from "../core/pipeline-ui";
import { extractAssistantMessages } from "../core/session-state";
import { safeWriteAuditLog } from "../utils/auditLog";
import { buildPlanConfirmMarkerRule, shouldDeferPlanMarkerRule } from "../core/stage-advancer";
import { docsDirsOf } from "../docs-paths";
import { isDormant, DORMANT_NO_PIPELINE_MESSAGE } from "../core/dormancy";
import { coordinateDesignReview } from "../core/design-review/coordinator";
// 194 Phase 3 (C5): shared caller gate for the stage-side tools
import { gateStageToolCall } from "../core/stage-executor/tool-consumption";
// 193 Phase 3 (task 1): shared safe coordinator-context builder
import { createDesignReviewRuntimeContext } from "../core/design-review/runtime-context";
// 193 Phase 0: single honest consumer for design-review coordinator results
import { consumeDesignReviewResult } from "../core/design-review/entry-result";
import { qualityGateApplies } from "../core/quality/config";
import type { QualityUi } from "../core/quality/types";
import { hasInteractiveUI } from "../core/ui-capability";

/**
 * Options injected into the pipeline_verify tool via closure.
 */
export interface PipelineVerifyDeps {
  /** Injected shell execution function (replaces child_process.execSync) */
  execFn?: ExecFn;
}

/**
 * Creates the `pipeline_verify` tool.
 *
 * This tool allows the agent to explicitly trigger verification for a stage,
 * used when verify.mode = "tool" (as opposed to automatic hook-based verification).
 *
 * On success: auto-advances to the next stage (same logic as agent-settled hook).
 * On failure: writes verifyFailures to SessionMeta for prompt injection feedback.
 *
 * @param config - The pipeline configuration
 * @param deps - Injected dependencies (execFn)
 * @returns A Tool object for the "pipeline_verify" tool
 */
export function createPipelineVerify(
  config: PipelineConfig,
  deps?: PipelineVerifyDeps,
): Tool {
  const ui = createPipelineUI(config);
  return {
    name: "pipeline_verify",
    description:
      "Run verification for the current (or specified) pipeline stage. " +
      "Checks structured rules from verify.md and optionally runs LLM verification. " +
      "On success, auto-advances to the next stage. On failure, records verifyFailures " +
      "for the agent to fix.",
    parameters: {
      type: "object",
      properties: {
        stage: {
          type: "string",
          description:
            "The stage to verify (default: current stage from session metadata)",
        },
        verifyFile: {
          type: "string",
          description:
            "Override path to verify.md file (default: from stage config)",
        },
      },
      required: [],
    },
    execute: async (args: Record<string, unknown>, ctx?: unknown): Promise<unknown> => {
      if (!ctx || typeof ctx !== "object") {
        return { error: "No session context available" };
      }

      const sessionCtx = ctx as {
        session: {
          getMeta: () => SessionMeta | undefined;
          updateMeta: (patch: Partial<SessionMeta>) => SessionMeta | undefined;
        };
        ui?: {
          notify: (msg: string) => void;
          select?: (message: string, options: string[]) => Promise<string | undefined>;
          confirm?: (message: string, detail?: string) => Promise<boolean>;
          input?: (message: string, placeholder?: string) => Promise<string | undefined>;
        };
        pi?: { sendUserMessage?: (msg: string, opts?: Record<string, unknown>) => void | Promise<void> };
        hasUI?: boolean | (() => boolean);
        /** @internal Original ExtensionContext for standalone functions */
        config: PipelineConfig;
        _ctx: { sessionManager: { getBranch(): any[] } };
      };
      // M4 (review-issue): Inject config from closure to fix type-runtime mismatch
      sessionCtx.config = config;

      if (!sessionCtx.session) {
        return { error: "No session context available" };
      }

      const rawMeta = sessionCtx.session.getMeta() as SessionMeta | undefined;
      // Phase 2b (173) C3: dormant guard — guidance message
      if (!rawMeta || isDormant(rawMeta)) {
        return { message: DORMANT_NO_PIPELINE_MESSAGE };
      }
      const meta: SessionMeta = rawMeta;

      // 194 Phase 3 (C5): the caller gate runs BEFORE the coordinator and any
      // verification. A current bound child only registers its declaration;
      // stale/unknown callers get zero side effects; the owner continues into
      // the normal flow, whose bound writes go through strict commits.
      const toolGate = await gateStageToolCall({
        tool: "pipeline_verify",
        config,
        session: sessionCtx.session,
        meta,
        args,
        runtimeCtx: ctx,
      });
      if (toolGate.kind === "return") return toolGate.result;

      // Phase 3 (191): Design-review coordinator delegation
      // When design-review is active, delegate routing decisions to coordinator
      // 193 Phase 3 (task 1): shared safe builder — now carries the raw select
      // control and honest role evidence (the old literal omitted both, so a
      // tool entry could never present a decision even when eligible).
      const coordinatorCtx = createDesignReviewRuntimeContext({
        config,
        session: sessionCtx.session,
        interactionSource: "tool",
        roleCtx: ctx,
        rawUi: sessionCtx.ui,
        pi: (sessionCtx as any).pi,
        // 235 D10 (DR-1-1): shell capability for the code-deny baseline sample.
        ...(deps?.execFn ? { verificationOptions: { execFn: deps.execFn } } : {}),
      });
      const coordinatorResult = await coordinateDesignReview(coordinatorCtx, meta, "verify");
      if (coordinatorResult.status === "handled") {
        // 193 Phase 0 (task 5): ONE honest consumer. `verify_failed` records
        // exactly one retry-budget attempt through the shared fail path and the
        // result is reported honestly (an invalid report is NEVER success).
        const outcome = await consumeDesignReviewResult({
          result: coordinatorResult,
          meta: sessionCtx.session.getMeta() ?? meta,
          entry: "tool",
          ctx: {
            session: sessionCtx.session,
            ui: sessionCtx.ui,
            pi: (sessionCtx as { pi?: { sendUserMessage?: (m: string, o?: Record<string, unknown>) => void } }).pi,
            config,
          },
          config,
          runtimeCtx: ctx,
        });
        return outcome.toolResult ?? { success: false, action: coordinatorResult.action, message: outcome.message };
      }
      // coordinatorResult.status === "not-applicable" → continue with original flow

      const stageName = (args.stage as PipelineStage) || meta.currentStage;
      const stageConfig = config.stages[stageName];

      if (!stageConfig) {
        return { error: `Unknown stage: "${stageName}"` };
      }

      if (!stageConfig.verify?.require && !qualityGateApplies(config, stageName)) {
        return {
          error: `Stage "${stageName}" does not have verification enabled`,
        };
      }

      // Build verification options
      const verifyOptions: RunVerificationOptions = {};
      if (deps?.execFn) {
        verifyOptions.execFn = deps.execFn;
      }
      // 267: inject quality UI channels and session (tool mode same gate semantics).
      const qualityUi: QualityUi = {
        ...(typeof sessionCtx.ui?.notify === "function"
          ? { notify: (msg: string) => sessionCtx.ui!.notify(msg) }
          : {}),
        ...(typeof sessionCtx.pi?.sendUserMessage === "function"
          ? {
              wake: async (text: string) => {
                sessionCtx.pi!.sendUserMessage!(text, { deliverAs: "followUp" });
              },
            }
          : {}),
        ...(typeof sessionCtx.ui?.select === "function"
          ? {
              select: (message: string, options: string[]) =>
                sessionCtx.ui!.select!(message, options),
            }
          : {}),
        ...(typeof sessionCtx.ui?.confirm === "function"
          ? {
              confirm: (message: string, detail?: string) =>
                sessionCtx.ui!.confirm!(message, detail ?? ""),
            }
          : {}),
        ...(typeof sessionCtx.ui?.input === "function"
          ? {
              input: (message: string, placeholder?: string) =>
                sessionCtx.ui!.input!(message, placeholder),
            }
          : {}),
        hasInteractiveUi: hasInteractiveUI(sessionCtx),
      };
      if (qualityUi.notify || qualityUi.wake) {
        verifyOptions.qualityUi = qualityUi;
      }
      verifyOptions.session = sessionCtx.session;

      // Pass verifyFile override via options (no shared config mutation)
      if (args.verifyFile && typeof args.verifyFile === "string") {
        verifyOptions.verifyFile = args.verifyFile;
      }

      // Phase 4 (162): defer plan marker rule when confirm mode is non-auto (C2 fix).
      // 222 Phase 1: the rule targets the CONFIGURED design directory.
      const deferPatterns = shouldDeferPlanMarkerRule(stageName, stageConfig)
        ? [buildPlanConfirmMarkerRule(docsDirsOf(config).designDir)]
        : [];
      if (deferPatterns.length > 0) {
        verifyOptions.deferContentPatterns = deferPatterns;
      }

      // Extract assistant messages from session branch for verification
      const assistantMessages = extractAssistantMessages(sessionCtx._ctx as any);

      // P1: Pre-check required files before running full verification
      const precheck = await precheckRequiredFiles(config, { ...meta, currentStage: stageName });
      if (!precheck.passed) {
        // Required files not yet produced — return guidance without failure/freeze
        return {
          success: false,
          passed: false,
          message: `Required deliverables not yet produced. Please create: ${precheck.missing.join(", ")}`,
          precheck: true,
          missing: precheck.missing,
        };
      }

      // Phase 1 (172) G3: await-answer defer for clarify stage (tool mode consistency).
      // Same semantics as agent-settled: if awaiting user answer, return guidance without failure.
      if (stageName === "clarify") {
        try {
          const awaitCheck = await precheckClarifyAwaitAnswer(config, { ...meta, currentStage: stageName });
          if (awaitCheck.awaiting) {
            await safeWriteAuditLog("verify_await_answer_deferred", {
              pipelineId: meta.pipelineId,
              stage: stageName,
              round: String(awaitCheck.round ?? 0),
              source: "tool",
            });
            return {
              success: false,
              passed: false,
              deferred: true,
              message: `Clarify round ${awaitCheck.round} is awaiting your answer. Please write your answer in the requirement document first.`,
              round: awaitCheck.round,
            };
          }
        } catch {
          // Fail-open: defer check failure must not block verification
        }
      }

      const vr = await runVerification(
        config,
        { ...meta, currentStage: stageName },
        assistantMessages,
        verifyOptions,
      );

      // Build the shared result shape consumed by applyVerifyPass/applyVerifyFail
      const sharedResult = {
        structuredResult: vr.structuredResult,
        ruleMissing: vr.ruleMissing,
        verifyResult: vr.verifyResult ?? null,
      };

      // 148 Phase 3: Config-error skip → return skipped result (treat as pass for tool caller)
      if (vr.skipped) {
        const errorSummary = vr.configErrors?.join("; ") ?? "unknown config error";
        const notifyMsg = `Verification config error: ${errorSummary}. Verification skipped. See guide.md for correct rule syntax.`;
        ui.notify(sessionCtx, notifyMsg);
        await safeWriteAuditLog("verify_config_skip", {
          pipelineId: meta.pipelineId,
          stage: stageName,
          errorCount: String(vr.configErrors?.length ?? 0),
          errors: errorSummary,
        }, "warn");
        return {
          success: true,
          passed: false,
          skipped: true,
          message: notifyMsg,
          configErrors: vr.configErrors,
          structuredResult: vr.structuredResult,
          ruleMissing: vr.ruleMissing,
          verifyResult: vr.verifyResult ?? null,
        };
      }

      // S1: Verification passes only on structured rules (rulePassed)
      if (vr.rulePassed) {
        // Phase 4 (162): bypass prevention — confirm non-auto stages must go through
        // stage_advance tool, not pipeline_verify. This prevents agents from skipping
        // the confirm gate by calling pipeline_verify directly.
        if (stageConfig.confirm?.mode && stageConfig.confirm.mode !== "auto") {
          await safeWriteAuditLog("confirm_defer_to_stage_advance", {
            pipelineId: meta.pipelineId,
            stage: stageName,
            confirmMode: stageConfig.confirm.mode,
          });
          // 163 Goal 2: in review scenario, guide the agent to declare reviewConclusion
          const reviewGuidance = stageName === "review"
            ? ' Call stage_advance({ reviewConclusion: "pass" | "fail" }) to declare the review verdict and advance.'
            : "";
          return {
            success: false,
            passed: true,
            pending: true,
            message: `Stage "${stageName}" uses confirm gate (mode=${stageConfig.confirm.mode}). Call stage_advance to confirm and advance.${reviewGuidance}`,
          };
        }

        // SAFETY: applyVerifyPass returns a tool result object with string keys and unknown values,
        // 210 review issue 3 (Medium): tool-mode stage exits must produce the
        // same evidence chain (stage_usage / enriched stage_advance / terminal
        // aggregate) as the hook path — requirement 5.11 #10 holds for every
        // exit, so `emitExitEvidence` opts this path into the shared producer.
        const passResult = (await applyVerifyPass(sessionCtx, meta, stageName, stageConfig.nextStage, sharedResult, {
          method: "tool",
          handleTerminal: true,
          returnResult: true,
          ui,
          emitExitEvidence: true,
          // 227 Phase 5: the completion gate reconciles fix commits through git.
          ...(deps?.execFn ? { execFn: deps.execFn } : {}),
        })) as unknown as Record<string, unknown>;
        // 238 (W12/DR-2-3/DR-3-5): the `pipeline_verify` tool chain's ④
        // consumer (entry: "verify-tool") — the tool CANNOT route itself (the
        // main thread owns stage_advance), so it returns the EXECUTABLE
        // prompt with the `redirectStage` passed through.
        if (
          passResult.success === false
          && (passResult as { completionGate?: { redirectStage?: string; code?: string } }).completionGate?.redirectStage === "fix"
        ) {
          const gateFailure = (passResult as { completionGate: { code?: string } }).completionGate;
          await safeWriteAuditLog("completion_gate_fix_redirect", {
            pipelineId: meta.pipelineId,
            stage: stageName,
            entry: "verify-tool",
            code: gateFailure.code ?? "fix_commit_unproven",
          }, "warn");
          return {
            ...passResult,
            redirectStage: "fix",
            message:
              `${String(passResult.message)} The missing evidence is FIX-repairable: on the review stage, call ` +
              'stage_advance({ reviewConclusion: "fail" }) to route back to fix, supply the evidence (commit ids or a compliant **no-op**), then re-run the completion gate.',
          };
        }
        return passResult;
      }

      // SAFETY: applyVerifyFail returns a tool result object with string keys and unknown values,
      return (await applyVerifyFail(sessionCtx, meta, stageName, sharedResult, "tool", ui, config)) as unknown as Record<string, unknown>;
    },
  };
}
