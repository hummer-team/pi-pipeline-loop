/**
 * @module deferred-advance
 * 260 Phase 2 (S1 + S5b): the terminal consumption seam that repays deferred
 * stage-exit debts (`deferredAdvance` and the review `reviewPendingFail` debt).
 *
 * Why: the exit liveness guard defers an advance while the stage executor is
 * still live. Previously the re-trigger depended on a later settle/wake turn,
 * which the human track classifies as chat. Here the plugin itself replays
 * the shared verify+advance path when the deferred stage's executor reaches
 * terminal — independent of whether any wake turn is delivered.
 */

import type { PipelineConfig, SessionMeta, PipelineStage } from "../types";
import type { RuntimeCtx } from "./runtime-ctx";
import type { PipelineUI } from "./pipeline-ui";
import type { RunVerificationOptions } from "./auto-verifier";
import type { SubagentLifecycleEntry } from "../utils/subagent-lifecycle-registry";
import { resolveAgentMention } from "../utils/subagent-rpc";
import { checkExecutorExitLiveness } from "./executor-exit-guard";
import { isFrozen } from "./flow-state";
import { isDormant } from "./dormancy";
import { isReviewExecutorLive } from "./review-exit-gate";
import { runVerification } from "./auto-verifier";
import { applyVerifyFail, autoAdvanceAfterVerify } from "./verify-advance";
import {
  buildPlanConfirmMarkerRule,
  shouldDeferPlanMarkerRule,
  maybeHandleConfirmGate,
} from "./stage-advancer";
import { extractAssistantMessages, extractToolCallRecords } from "./session-state";
import { docsDirsOf } from "../docs-paths";

export type DeferredAdvanceRecord = NonNullable<SessionMeta["deferredAdvance"]>;

export interface DeferredAdvanceDeps {
  getMeta: () => SessionMeta | undefined;
  updateMeta: (patch: Partial<SessionMeta>) => void;
  getConfig: () => PipelineConfig;
  /** Replay shared verify+advance for a recorded stage; true on success. */
  retryAdvance: (record: DeferredAdvanceRecord, meta: SessionMeta) => Promise<boolean> | boolean;
  /** Route a matching review fail debt (owner rctx closure). */
  routeReviewFail: (meta: SessionMeta) => Promise<void> | void;
  /** TUI notify channel (used by the visibility work). */
  notify: (message: string) => void;
  audit: (event: string, payload: Record<string, unknown>) => void;
}

let _deferredAdvanceDeps: DeferredAdvanceDeps | null = null;
let _retryInFlight = false;

/** Installs (or clears) the owner-scoped deps; refreshed on every owner hook. */
export function setDeferredAdvanceDeps(deps: DeferredAdvanceDeps | null): void {
  _deferredAdvanceDeps = deps;
  if (deps === null) _retryInFlight = false;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function handleTerminalEntry(entry: SubagentLifecycleEntry): Promise<void> {
  const deps = _deferredAdvanceDeps;
  if (!deps) return;
  if (_retryInFlight) return;
  // (DR-1-9/DR-2-1) only dispatch-time snapshot entries are trusted; orphan
  // terminal entries carry the owner's current stage and must not trigger.
  if (entry.stageAt !== "dispatch") return;

  const meta = deps.getMeta();
  if (!meta) return;
  // Guard d: never repay while frozen or dormant.
  if (isFrozen(meta) || isDormant(meta)) return;

  const config = deps.getConfig();
  const record = meta.deferredAdvance;

  // Visit-bound: a record from another visit is stale and consumed here.
  if (
    record
    && (record.fromStage !== meta.currentStage || record.stageStartTime !== meta.stageStartTime)
  ) {
    deps.updateMeta({ deferredAdvance: undefined });
    deps.audit("deferred_advance_stale", {
      pipelineId: meta.pipelineId ?? "",
      fromStage: record.fromStage,
      stage: meta.currentStage,
      recordStageStartTime: String(record.stageStartTime),
      currentStageStartTime: String(meta.stageStartTime),
    });
  }

  const visitMatches = !!record
    && record.fromStage === meta.currentStage
    && record.stageStartTime === meta.stageStartTime;

  // Guard a/b: executor-identity trigger source (NOT entry.stage — that key
  // is first-match-wins and collapses stages sharing one agent file).
  if (visitMatches && record) {
    const mention = resolveAgentMention(config, record.fromStage); // null ⇒ fail-closed
    const pipelineMatches = !entry.pipelineId || entry.pipelineId === meta.pipelineId;
    if (mention && entry.agentType === mention && pipelineMatches) {
      // Guard c: the ledger evidence must be clean (executor terminal applied).
      if (!checkExecutorExitLiveness(config, meta, record.fromStage).live) {
        _retryInFlight = true;
        try {
          // One attempt per record: consume BEFORE the attempt (DR-1-3).
          deps.updateMeta({ deferredAdvance: undefined });
          deps.audit("deferred_advance_retried", {
            pipelineId: meta.pipelineId ?? "",
            fromStage: record.fromStage,
            stageStartTime: String(record.stageStartTime),
            entry: record.entry,
            basis: record.basis,
            agentId: entry.agentId,
            agentType: entry.agentType,
          });
          try {
            const ok = (await deps.retryAdvance(record, meta)) !== false;
            if (!ok) {
              deps.audit("deferred_advance_retry_failed", {
                pipelineId: meta.pipelineId ?? "",
                fromStage: record.fromStage,
                entry: record.entry,
                reason: "retry_not_successful",
              });
            }
          } catch (err) {
            deps.audit("deferred_advance_retry_failed", {
              pipelineId: meta.pipelineId ?? "",
              fromStage: record.fromStage,
              entry: record.entry,
              error: errorMessage(err),
            });
          }
        } finally {
          _retryInFlight = false;
        }
        return;
      }
    }
  }

  // S5b: review fail debt rides the same terminal seam. Trigger source is the
  // review executor identity (same DR-2-1 corrected key).
  const freshMeta = deps.getMeta() ?? meta;
  const debt = freshMeta.reviewPendingFail;
  if (!debt) return;
  if (freshMeta.currentStage !== "review") return;
  if (debt.stageStartTime !== freshMeta.stageStartTime) return;
  const reviewMention = resolveAgentMention(config, "review");
  const pipelineMatches = !entry.pipelineId || entry.pipelineId === freshMeta.pipelineId;
  if (!reviewMention || entry.agentType !== reviewMention || !pipelineMatches) return;
  if (isReviewExecutorLive(config, freshMeta)) return;

  _retryInFlight = true;
  try {
    deps.updateMeta({ reviewPendingFail: undefined });
    deps.audit("review_pending_fail_routed_at_terminal", {
      pipelineId: freshMeta.pipelineId ?? "",
      stage: "review",
      debtStageStartTime: String(debt.stageStartTime),
      agentId: entry.agentId,
      agentType: entry.agentType,
    });
    await deps.routeReviewFail(freshMeta);
  } catch (err) {
    deps.audit("deferred_advance_retry_failed", {
      pipelineId: freshMeta.pipelineId ?? "",
      fromStage: "review",
      entry: "review_pending_fail",
      error: errorMessage(err),
    });
  } finally {
    _retryInFlight = false;
  }
}

/**
 * Terminal observer for the deferred-advance seam. Registered in the
 * composition root AFTER the spawn-ledger observer so the ledger has already
 * cleared the liveness evidence (`checkExecutorExitLiveness().live === false`).
 */
export function createDeferredAdvanceTerminalObserver(): (
  entry: SubagentLifecycleEntry,
) => Promise<void> {
  return async (entry: SubagentLifecycleEntry): Promise<void> => {
    try {
      await handleTerminalEntry(entry);
    } catch (err) {
      try {
        _deferredAdvanceDeps?.audit("deferred_advance_retry_failed", {
          agentId: entry.agentId ?? "",
          error: errorMessage(err),
        });
      } catch {
        // Fail-safe: observer errors must never break lifecycle registration.
      }
    }
  };
}

/**
 * Replays the shared verify+advance path for a deferred stage. Used by the
 * owner hook-bridge closure as its `retryAdvance` implementation.
 *
 * - verify PASS → respect `confirm.mode` (manual/smart present the existing
 *   confirm gate instead of deciding for the human) → autoAdvanceAfterVerify
 *   with the existing `auto_advance` caller identity (DR-1-5);
 * - verify FAIL → `applyVerifyFail` (the shared failure + wake channel);
 * - returns true only when the stage actually advanced or the gate handled it.
 */
export async function retryDeferredAdvance(args: {
  config: PipelineConfig;
  ctx: RuntimeCtx;
  record: DeferredAdvanceRecord;
  ui: PipelineUI;
  verificationOptions?: RunVerificationOptions;
}): Promise<boolean> {
  const { config, ctx, record, ui } = args;
  const meta = ctx.session.getMeta();
  if (!meta) return true;
  if (meta.currentStage !== record.fromStage || meta.stageStartTime !== record.stageStartTime) {
    return true; // visit moved on — nothing to replay
  }
  const stageConfig = config.stages[record.fromStage];
  if (!stageConfig) return false;

  const ctxForVerify = { ...ctx, pi: ctx.pi, config } as Parameters<typeof autoAdvanceAfterVerify>[1];
  const assistantMessages = extractAssistantMessages(ctx._ctx);
  const toolCallRecords = extractToolCallRecords(ctx._ctx);
  const deferPatterns = shouldDeferPlanMarkerRule(record.fromStage, stageConfig)
    ? [buildPlanConfirmMarkerRule(docsDirsOf(config).designDir)]
    : [];
  const vr = await runVerification(config, meta, assistantMessages, {
    ...(args.verificationOptions ?? {}),
    toolCallRecords,
    deferContentPatterns: deferPatterns,
  });
  const sharedResult = {
    structuredResult: vr.structuredResult,
    ruleMissing: vr.ruleMissing,
    verifyResult: vr.verifyResult ?? null,
    rulesSource: vr.rulesSource,
    rulesParsed: vr.rulesParsed,
    selfVerifySkip: vr.selfVerifySkip,
    parseError: vr.parseError,
  };

  if (vr.skipped) {
    // Config-class error: mirror the settle path's skip-as-pass channel.
    const outcome = await autoAdvanceAfterVerify(
      config,
      ctxForVerify,
      meta,
      record.fromStage,
      stageConfig.nextStage,
      sharedResult,
      ui,
      {
        skipPassAudit: true,
        caller: "auto_advance",
        ...(args.verificationOptions?.execFn ? { execFn: args.verificationOptions.execFn } : {}),
      },
    );
    return outcome.advanced === true;
  }

  if (!vr.rulePassed) {
    await applyVerifyFail(
      ctxForVerify,
      meta,
      record.fromStage,
      sharedResult,
      "rule",
      ui,
      config,
    );
    return false;
  }

  const confirmMode = stageConfig.confirm?.mode ?? "auto";
  if (confirmMode === "manual" || confirmMode === "smart") {
    // Never decide a human decision point on the human's behalf.
    const gate = await maybeHandleConfirmGate(
      config,
      ctxForVerify,
      meta,
      ui,
      {
        mode: confirmMode,
        ...(confirmMode === "smart" ? { needConfirm: true } : {}),
      },
    );
    if (gate.result === "handled") return true;
  }

  const outcome = await autoAdvanceAfterVerify(
    config,
    ctxForVerify,
    meta,
    record.fromStage,
    stageConfig.nextStage,
    sharedResult,
    ui,
    {
      caller: "auto_advance",
      ...(args.verificationOptions?.execFn ? { execFn: args.verificationOptions.execFn } : {}),
    },
  );
  return outcome.advanced === true;
}
