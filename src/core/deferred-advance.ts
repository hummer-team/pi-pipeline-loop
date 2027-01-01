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
  autoWriteConfirmMarker,
  buildPlanConfirmMarkerRule,
  shouldDeferPlanMarkerRule,
  maybeHandleConfirmGate,
} from "./stage-advancer";
import { extractAssistantMessages, extractToolCallRecords } from "./session-state";
import { classifyDesignReviewFlow } from "./design-review/state";
import { writeAuditLog } from "../utils/auditLog";
import { docsDirsOf } from "../docs-paths";
import { resolveDispatchFact, type DispatchFact } from "./executor-vanish";
import { takeCapturedDispatchFact } from "./dispatch-fact-capture";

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
  /**
   * Model-facing follow-up channel (`verify_fail_wake` style). Returns false
   * when no delivery channel exists (the caller degrades + audits).
   */
  sendFollowUp?: (message: string) => boolean;
  /** Whether the follow-up channel is currently available. */
  hasFollowUpChannel?: () => boolean;
  /**
   * Run-bound trusted wake boundary (DR-1-1 candidate A). The seam only calls
   * it for eligible run-bound metas; non-run-bound executors never reach it.
   */
  sendTrustedWake?: (meta: SessionMeta) => Promise<boolean> | boolean;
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

/**
 * 260 Phase 4 (S3, candidate A): one failed retry must be visible in the TUI
 * and reach the model. The primary channel is the existing `verify_fail_wake`
 * followUp sent by `applyVerifyFail`; an exception before that point sends the
 * same-shaped followUp here. Trusted wake issuance is reserved for eligible
 * run-bound metas only.
 */
async function reportRetryFailure(
  deps: DeferredAdvanceDeps,
  meta: SessionMeta,
  record: DeferredAdvanceRecord,
  reason: string,
  fromException: boolean,
): Promise<void> {
  try {
    deps.notify(
      `Advance retry failed for "${record.fromStage}": ${reason}. The plugin will not retry automatically; fix the failure and verify again.`,
    );
  } catch {
    // fail-open: TUI warning must not break the observer
  }
  const fresh = deps.getMeta() ?? meta;
  if (fromException) {
    const copy =
      `Verification failed for "${record.fromStage}": ${reason}. ` +
      `Please strictly follow the SKILL output format requirements.`;
    const sent = deps.sendFollowUp ? deps.sendFollowUp(copy) : false;
    if (!sent) {
      deps.audit("deferred_advance_feedback_undeliverable", {
        pipelineId: fresh.pipelineId ?? "",
        fromStage: record.fromStage,
        entry: record.entry,
        reason: "follow_up_channel_unavailable",
      });
    }
  } else {
    // Verify-fail path already went through applyVerifyFail's verify_fail_wake.
    const available = deps.hasFollowUpChannel ? deps.hasFollowUpChannel() : true;
    if (!available) {
      deps.audit("deferred_advance_feedback_undeliverable", {
        pipelineId: fresh.pipelineId ?? "",
        fromStage: record.fromStage,
        entry: record.entry,
        reason: "follow_up_channel_unavailable",
      });
    }
  }
  // DR-1-1 candidate A boundary: trusted wake only for run-bound operations
  // with a free pendingWakeId and not yet consumed; others never call it.
  const run = fresh.stageExecutorRun;
  if (run && !run.terminalConsumed && run.pendingWakeId === undefined && deps.sendTrustedWake) {
    try {
      await deps.sendTrustedWake(fresh);
    } catch {
      // fail-open: boundary wake is best-effort only
    }
  }
}

/**
 * 271 Phase 1 (H2): attribution for an ORPHAN (terminal-stamped) entry, which
 * carries the owner's current stage and must never be trusted by itself. Only
 * a persisted dispatch fact may attribute it: the ledger entry read live, or
 * the snapshot the capture observer took before the ledger cleared it. No fact
 * ⇒ null, so the caller keeps its original abandon semantics.
 */
function resolveOrphanAttribution(
  meta: SessionMeta,
  agentId: string | undefined,
): { fact: DispatchFact; source: "ledger" | "captured" } | null {
  if (!agentId) return null;
  const persisted = resolveDispatchFact(meta, agentId);
  if (persisted) return { fact: persisted, source: "ledger" };
  const captured = takeCapturedDispatchFact(agentId);
  return captured ? { fact: captured, source: "captured" } : null;
}

async function handleTerminalEntry(entry: SubagentLifecycleEntry): Promise<void> {
  const deps = _deferredAdvanceDeps;
  if (!deps) return;
  if (_retryInFlight) return;

  const meta = deps.getMeta();
  if (!meta) return;
  // (DR-1-9/DR-2-1) dispatch-time snapshot entries are trusted as before; an
  // orphan terminal entry is accepted ONLY when a persisted dispatch fact
  // attributes it (271 H2), otherwise it is ignored exactly as before.
  const orphan = entry.stageAt === "dispatch" ? null : resolveOrphanAttribution(meta, entry.agentId);
  if (entry.stageAt !== "dispatch" && orphan === null) return;
  if (orphan) {
    deps.audit("deferred_advance_attribution_from_ledger", {
      agentId: entry.agentId ?? "",
      stage: orphan.fact.stage,
      entryStage: entry.stage ?? "",
      source: orphan.source,
    });
  }
  // Attribution comes from the ledger fact, never from the entry's own stage
  // snapshot (first-match-wins across stages sharing one agent file).
  const agentType = orphan?.fact.agentName ?? entry.agentType;

  // Guard d: never repay while frozen or dormant.
  if (isFrozen(meta) || isDormant(meta)) return;

  // Guard e (CR-2-1): design-review domain boundary. While the domain owns the
  // flow (any non-ordinary classification: review/update/pass_ready/paused),
  // the coordinator exclusively drives progress. Yield WITHOUT repaying,
  // consuming the record, or counting an attempt. The record is reclaimed by
  // the existing invalidation paths (visit move / restart / stale visit).
  if (classifyDesignReviewFlow(meta).kind !== "ordinary") {
    deps.audit("deferred_advance_yielded_to_domain", {
      pipelineId: meta.pipelineId ?? "",
      fromStage: meta.deferredAdvance?.fromStage ?? meta.currentStage,
      phase: meta.designReview?.phase ?? "",
      operationKind: meta.designReview?.operation?.kind ?? "",
    });
    return;
  }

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
    if (mention && agentType === mention && pipelineMatches) {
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
            agentType,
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
              await reportRetryFailure(deps, meta, record, "retry_not_successful", false);
            }
          } catch (err) {
            const message = errorMessage(err);
            deps.audit("deferred_advance_retry_failed", {
              pipelineId: meta.pipelineId ?? "",
              fromStage: record.fromStage,
              entry: record.entry,
              error: message,
            });
            await reportRetryFailure(deps, meta, record, message, true);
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
  if (!reviewMention || agentType !== reviewMention || !pipelineMatches) return;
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
 * 271 Phase 1 (H1): terminal-equivalent report for an executor that vanished
 * without any lifecycle terminal event. It replays the SAME guard chain as a
 * dispatch-time terminal entry — frozen/dormant, design-review domain yield,
 * visit binding, executor identity, exit liveness, one attempt per debt and the
 * single-flight flag all stay in force; nothing here writes meta on its own.
 *
 * The report is re-checked against the persisted ledger BEFORE the guards: a
 * report whose fact is gone or now belongs to another stage is ignored, the
 * same "no fact ⇒ no attribution" rule H2 applies to orphan entries.
 */
export async function reportExecutorVanished(fact: DispatchFact): Promise<void> {
  const deps = _deferredAdvanceDeps;
  if (!deps) return;
  const meta = deps.getMeta();
  const persisted = resolveDispatchFact(meta, fact.agentId);
  if (!persisted || persisted.stage !== fact.stage) {
    deps.audit("executor_vanish_ignored_no_fact", {
      pipelineId: meta?.pipelineId ?? "",
      stage: fact.stage,
      agentId: fact.agentId,
    });
    return;
  }
  const at = new Date().toISOString();
  await handleTerminalEntry({
    agentType: fact.agentName,
    agentId: fact.agentId,
    stage: fact.stage,
    stageAt: "dispatch",
    status: "terminal",
    startedAt: new Date(fact.startedAt).toISOString(),
    terminalAt: at,
    reason: "executor_vanished",
    pipelineId: undefined,
  });
}

/**
 * Replays the shared verify+advance path for a deferred stage. Used by the
 * owner hook-bridge closure as its `retryAdvance` implementation.
 *
 * - verify PASS → respect `confirm.mode` (manual/smart present the existing
 *   confirm gate instead of deciding for the human) → autoAdvanceAfterVerify
 *   with the dedicated `deferred_advance` caller identity (262 Q2-B: the
 *   outcome reports a completion-gate ④ redirect as handled);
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
  // Guard e recheck (CR-2-1): fresh-meta defense in depth for the window in
  // which the design-review domain became active after the observer check.
  // This is a no-op yield, not a failed attempt: no verify, no attempt count.
  if (classifyDesignReviewFlow(meta).kind !== "ordinary") {
    await writeAuditLog("deferred_advance_yielded_to_domain", {
      pipelineId: meta.pipelineId ?? "",
      fromStage: record.fromStage,
      phase: meta.designReview?.phase ?? "",
      operationKind: meta.designReview?.operation?.kind ?? "",
    });
    return true;
  }
  if (meta.currentStage !== record.fromStage || meta.stageStartTime !== record.stageStartTime) {
    return true; // visit moved on — nothing to replay
  }
  const stageConfig = config.stages[record.fromStage];
  if (!stageConfig) return false;

  const ctxForVerify = { ...ctx, pi: ctx.pi, config } as Parameters<typeof autoAdvanceAfterVerify>[1];
  // CR-1-1 (260 fix round 1): mirror the shared verify entry's plan auto-confirm
  // marker precondition (agent-settled.ts:1243 / stage-advancer.ts:2585) so a
  // plan auto-mode G5 deferral is not misjudged as verify-fail when the plan doc
  // has no marker yet. Respects confirm.mode: only auto/undefined writes.
  const markerCtx = { ui: { notify: (msg: string) => ui.notify(ctx, msg) } };
  await autoWriteConfirmMarker(config, markerCtx, meta, ui);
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
        caller: "deferred_advance",
        ...(args.verificationOptions?.execFn ? { execFn: args.verificationOptions.execFn } : {}),
      },
    );
    return outcome.redirectedToFix === true ? true : outcome.advanced === true;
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
      caller: "deferred_advance",
      ...(args.verificationOptions?.execFn ? { execFn: args.verificationOptions.execFn } : {}),
    },
  );
  return outcome.redirectedToFix === true ? true : outcome.advanced === true;
}
