/**
 * @module agent-settled
 * Factory for the `agent_settled` hook.
 * Logs an audit entry when the agent reaches a stable/settled state,
 * and optionally runs auto-verification if the stage has a verify block.
 */

import type { PipelineConfig, Hook, SessionMeta } from "../types";
import { runVerification, precheckCompletionMarker, precheckRequiredFiles, precheckClarifyAwaitAnswer } from "./auto-verifier";
import type { RunVerificationOptions } from "./auto-verifier";
import { safeWriteAuditLog, writeAuditLog, setAuditPipelineContext } from "../utils/auditLog";
import { applyVerifyFail, autoAdvanceAfterVerify } from "./verify-advance";
import { createPipelineUI, syncStageStatusBar } from "./pipeline-ui";
import { extractAssistantMessages, extractToolCallRecords, detectLastRunHealth } from "./session-state";
import { isFrozen, getFlowState, formatFrozenReason, requestDecision, resolveDecisionReason, formatAbortedNotifyText, formatDecisionMenuHint, freezeAndPrompt } from "./flow-state";
import { isDormant } from "./dormancy";
// 210 Phase 7: settle-point usage drain (record-only, fail-open).
import { flushUsageToMetaSafely } from "./usage-recorder";
// 210 Phase 2: stage watchdog sync on every settle (requirement 5.4 whitelist).
import { armStageWatchdog, touchStageProgress } from "./stage-watchdog";
// 210 Phase 3: the confirm-stall convergence is gated on the decision policy
// (`isDecisionPolicyEnabled`), so an unconfigured project keeps baseline behaviour.
import { isDecisionPolicyEnabled } from "./decision-policy/policy-config";
import type { RuntimeCtx } from "./runtime-ctx";
import {
  buildPlanConfirmMarkerRule,
  shouldDeferPlanMarkerRule,
  autoWriteConfirmMarker,
  maybeHandleConfirmGate,
  recordConfirmGateOutcome,
  routeReviewFailAuto,
  formatConfirmGatePendingCopy,
} from "./stage-advancer";
// 211 Phase 0: owner-side re-presentation entry for a child-suppressed confirm gate
import { maybeRepromptOwnerConfirmGate } from "./confirm-gate-owner-reprompt";
import { parseReviewConclusion } from "../utils/review-conclusion";
// 225 Phase 3: review exit gate (freshness + round + liveness shared judgement).
import { evaluateReviewExitGate, isReviewExecutorLive } from "./review-exit-gate";
// 222 Phase 1: resolved docs directories (layer-neutral pure resolver).
import { docsDirsOf } from "../docs-paths";
import { qualityGateApplies } from "./quality/config";
import type { QualityUi } from "./quality/types";
import { hasInteractiveUI } from "./ui-capability";
import { maybeCompactOnPipelineCompleted } from "./terminal-compact";
import { shouldNotifyAndStamp, shouldEmitWithinWindow } from "../utils/audit-throttle";
import { loadVerifyContractAnchors } from "../utils/contract-loader";
import { normalizeMarkers, primaryMarker } from "./auto-pipeline/clarify-anchors";
import { AUDIT_THROTTLE_WINDOW_MS, CONFIRM_GATE_REASK_MAX, PIPELINE_TURN_SIGNATURES, TRANSIENT_RETRY_MAX } from "../constants";
import { parseRequirementDocPath } from "../utils/doc-path";
import { extractFirstUserMessageText, extractLastUserMessageText } from "./session-state";
import { isBarePipelineTurn } from "../utils/clarify-args";
import { resolveAgentMention, spawnStageSubagent, isChildRuntimeCtx } from "../utils/subagent-rpc";
// 240 Phase 1 (Goal 1/2/5): the settle-tail queue consumption lives in its own
// module (agent-settled is a >1000-line file — new logic must not land here).
import { consumePendingSpawnsAtSettleEnd } from "./settle-tail-consume";
// 240 Phase 3 (Goal 6): the strategy-layer drain sub-path of the frozen branch.
import { isDrainActive } from "./auto-pipeline/drain-policy";
import { consumeDrainedStage } from "./drain-consume";
import { scanActiveSpawnEvidence, hasQueuedExecutor } from "../utils/spawn-evidence";
// Phase 0 (182) G5: name-probe for advance liveness guard
// 218 P0 (T0.6): `findLiveAgentByName` import dropped — same-stage liveness
// comes from the event ledger only (`scanActiveSpawnEvidence`).
import { detectSessionRole } from "./session-role";
// 217 Phase 3 (T3.4): owner-side consumption of the child approval queue.
import { consumeOnePendingOwnerApproval, consumePendingOwnerApprovalDetailed } from "./owner-approval";
// Phase 0 (182): dispatch stage executor after choose_stage from frozen re-popup
import { dispatchAfterResume, buildOnStageChangedCallback } from "../commands/pipeline-start";
import type { SessionMeta as AgentSettledSessionMeta } from "../types";
import { coordinateDesignReview } from "./design-review/coordinator";
// 219 Phase 5 (Seam B): the settle-side auto transaction (completed wins over
// hard stop) + the clarify marker degrade/fail channel.
import { handleAutoSettle, handleAutoClarifyMarkerMiss } from "./auto-pipeline/settle-seam";
// 227 Phase 2 (D-7/D-8): owner-side consumption of child-forwarded stops and
// child-deferred design-review entries.
import { consumeAutoStopPending } from "./auto-pipeline/stop-policy";
import { maybeEnterPendingDesignReview } from "./design-review/entry-automation";
// 227 Phase 4 (D-3): bounded owner re-prompt for a silent (no-advance) settle.
import { maybeAutoAskReprompt } from "./auto-pipeline/ask-reprompt";
import type { FinalizeCtx } from "./auto-pipeline/finalize";
import { runAutoClarifyRound } from "./auto-pipeline/clarify-entry";
import { isAutoJobActive } from "./auto-pipeline/config-overlay";
// 221 Phase 2: one-shot human completion release (settle-side fallback).
import { finalizeHumanPipelineCompletion } from "./human-completion";
// 193 Phase 0: single honest consumer for design-review coordinator results
import { consumeDesignReviewResult } from "./design-review/entry-result";
// 193 Phase 3 (task 1): ONE safe builder for coordinator ctx at every entry
import { createDesignReviewRuntimeContext } from "./design-review/runtime-context";
// 192 Phase 3: flow classification for the shared verification wiring (K02)
import { classifyDesignReviewFlow } from "./design-review/state";
import { designReviewOperationIsLive } from "./design-review/operation-liveness";
import { auditOperationLiveDefer, auditOperationLivenessEscape } from "./design-review/liveness-audit";
// 194 Phase 3 (task 3): trusted wake-source gate + visible C5 waiting state
import { verifyOwnerWakeTurn, recordAwaitingOwnerConsumption } from "./stage-executor/turn-source";
// 194 Phase 3 (task 7): closed-loop executor ownership gate for the 189 bypass
import { hasLiveExecutorRun } from "./stage-executor/commit-guard";
// 216 P3 (T2.3): child settle must DEFER an owner-bound run (isChild && bound)
import { boundActiveRun } from "./stage-executor/transition-commit";
// 216 P3 (T2.3): single counting/escalation/fuse entry for the deferred refusal
// 261 W3: plugin-owned manual clarify trigger at settle.
import { maybeTriggerManualClarify } from "./manual-clarify-trigger";
// 264 Phase 1: clarify document-state fallback (new logic lives in its module).
import { maybeTriggerClarifyDocFallback } from "./clarify-doc-fallback";
// 264 Phase 2: visible misrouted-turn warning in child sessions.
import { maybeWarnMisroutedPipelineTurn } from "./misrouted-turn-warning";
import { recordStageExitRefusal } from "./stage-exit/stage-exit-refusal";

/**
 * 260 Phase 0 (S4/D1): owner-only cleanup of the turn-level flags on every
 * settle exit. `meta.json` is per-PIPELINE, shared by owner and child
 * sessions, so a child settle must never clear the owner's flags (doing so
 * would bypass the owner's same-turn C2 guard and allow a duplicate advance).
 * The hygiene re-read ensures only flags still present are written.
 */
async function clearOwnerTurnFlagsAtExit(ctx: RuntimeCtx): Promise<void> {
  if (detectSessionRole(ctx).isChild) return;
  const exitMeta = ctx.session.getMeta() as SessionMeta | undefined;
  if (!exitMeta) return;
  if (exitMeta.advancedThisTurn === undefined && exitMeta.reviewConclusionDeclared === undefined) return;
  const stageAtExit = exitMeta.currentStage;
  ctx.session.updateMeta({ advancedThisTurn: undefined, reviewConclusionDeclared: undefined });
  await safeWriteAuditLog("turn_flags_cleared_at_settle_exit", {
    pipelineId: exitMeta.pipelineId,
    stage: stageAtExit,
  });
}

/**
 * Creates the `agent_settled` hook that logs when the agent stabilizes
 * and optionally runs automatic verification for the current stage.
 *
 * 1. Writes a JSON-lines audit entry (action: "agent_settled")
 * 2. If the current stage has verify.require enabled:
 *    a. Reads verify.md (YAML frontmatter rules + Markdown body prompt)
 *    b. Runs structured rule verification + optional LLM verification
 *    c. If rules pass → auto-advance; if fail → write verifyFailures, do NOT advance
 *    d. Stores verification result in SessionMeta for the next agent cycle
 *
 * @param config - The pipeline configuration
 * @param verifyOptions - Optional LLM verification options
 * @returns A Hook object for the "agent_settled" event
 */
export function createAgentSettled(
  config: PipelineConfig,
  verifyOptions?: RunVerificationOptions,
): Hook<"agent_settled"> {
  const ui = createPipelineUI(config);
  return {
    event: "agent_settled",
    handler: async (ctx: RuntimeCtx): Promise<void> => {
      const rawMeta = ctx.session.getMeta() as SessionMeta | undefined;
      // 227 Phase 4 (D-3): the pre-settle fingerprint decides whether THIS
      // settle was silent (no advance, no gate, no dispatch).
      const repromptBefore = {
        stage: rawMeta?.currentStage ?? "clarify",
        stageStartTime: rawMeta?.stageStartTime ?? 0,
        visitCount: rawMeta?.stageVisitOrder?.length ?? 0,
      };
      // 227 review fix (issues 1/2): job liveness is NO LONGER sampled here —
      // `maybeAutoAskReprompt` judges it against the sidecar on every settle, so
      // a job that was already stopped before this turn stays silent too.
      // Phase 1 (197): refresh audit routing context on every hook entry
      setAuditPipelineContext(rawMeta?.pipelineId);

      // Phase 2b (173) C3: Terminal compaction exemption runs BEFORE dormant guard.
      // Completed (dormant) T1 settle must still trigger compact — the helper's
      // internal isIdle/consumed guards ensure it fires exactly once.
      // For aborted dormant, the helper's internal guard self-exempts (no compact needed).
      await maybeCompactOnPipelineCompleted(
        { session: ctx.session, ui: ctx.ui, _ctx: ctx._ctx } as Parameters<typeof maybeCompactOnPipelineCompleted>[0],
        config,
      );

      // Phase 2b (173) C3: dormant guard — short-circuit
      // Covers: no meta, aborted (user_quit/abort/stale_startup), completed
      // No agent_settled audit, no notify, no frozen block, no verify
      // 219 Phase 5 (Seam B): BEFORE the dormant guard — a completed document is
      // dormant, yet the auto job must finalize it exactly once (completed wins
      // over any hard-stop judgement inside the seam). Non-auto → no-op.
      // 227 Phase 2 (D-7): a CHILD-forwarded hard stop is consumed first — it is
      // the owner's terminal transaction and must win over ordinary seams.
      if (rawMeta && (await consumeAutoStopPending(ctx, config, rawMeta, { ...(verifyOptions?.execFn ? { execFn: verifyOptions.execFn } : {}) }))) {
        await clearOwnerTurnFlagsAtExit(ctx);
        return;
      }
      // 227 Phase 2 (D-8): complete a child-deferred design-review entry — the
      // owner is the ONLY session that can authorise the domain.
      if (rawMeta && (await maybeEnterPendingDesignReview(ctx, config, rawMeta, { ...(verifyOptions?.execFn ? { execFn: verifyOptions.execFn } : {}) }))) {
        await clearOwnerTurnFlagsAtExit(ctx);
        return;
      }
      if (rawMeta && (await handleAutoSettle(ctx, config, rawMeta))) {
        await clearOwnerTurnFlagsAtExit(ctx);
        return;
      }

      // 227 review fix (issue 1): the re-prompt wrapper starts HERE — after
      // every terminal seam above. Those seams can finalize the document/job
      // (or hand it to the owner); wrapping them would send "keep going" after
      // a stop-and-report. Hard stops raised INSIDE the body are additionally
      // short-circuited by the job-liveness snapshot in the `finally`.
      try {
      // 221 Phase 2: a HUMAN pipeline that reached `completed` releases its
      // session resources once (auto jobs are excluded inside the helper). This
      // is the fallback for flow-state skip/choose_stage paths that bypass the
      // tool-advance / hook-advance emitters.
      if (rawMeta) {
        await finalizeHumanPipelineCompletion(ctx as never, config);
      }

      // 264 Phase 2 (R1-Q2-A): visible misrouted-turn warning for child
      // sessions — placed BEFORE the dormant short-circuit so an already-
      // dormant old child session still surfaces the misplaced reply. No meta
      // write, no cross-session forwarding. Fail-open.
      if (rawMeta) {
        try {
          await maybeWarnMisroutedPipelineTurn(ctx, config, rawMeta, ui);
        } catch (err) {
          await writeAuditLog("misrouted_turn_warning_error", {
            pipelineId: rawMeta.pipelineId,
            stage: rawMeta.currentStage,
            error: err instanceof Error ? err.message : String(err),
          }, "error");
        }
      }

      if (!rawMeta || isDormant(rawMeta)) return;
      const meta: SessionMeta = rawMeta;

      // 210 Phase 2 (requirement 5.4 whitelist): a settle is stage progress, and
      // it is the natural place to correct clock ownership. `armStageWatchdog`
      // is idempotent per stage visit, and CLEARS instead of arming while the
      // pipeline is dormant/frozen or `watchdog` is not enabled (constraint 4:
      // zero timers for unconfigured projects).
      touchStageProgress(meta.pipelineId, "settle");
      armStageWatchdog(ctx, config);

      // 210 Phase 7: persist usage accumulated in-process since the last drain
      // (idempotent; an empty delta performs no meta write).
      // 210 review issue 7: the safe wrapper keeps the fail-open contract AND
      // records an `usage_flush_error` audit instead of swallowing the throw.
      await flushUsageToMetaSafely(ctx.session, meta.pipelineId, meta.currentStage);

      // 192 Phase 3 (K02/F05): the design-review coordinator delegation is NO
      // LONGER executed before the ordinary guards. It now runs AFTER the
      // frozen/pending-spawn/source/health/liveness guards and BEFORE the
      // confirm-marker/menu/ordinary-advance branches, consuming the SAME
      // shared runVerification service (no pre-hook report bypass).

      // 1. Write audit log
      await writeAuditLog("agent_settled", {
        pipelineId: meta.pipelineId,
        stage: meta.currentStage,
      });

      ui.notify(ctx, `Agent settled in "${meta.currentStage}" stage`);

      // 220 D2: an auto job must never idle in awaiting_human. It is a FROZEN
      // state (`dormancy.isFrozenMeta`), so the later verify block is
      // unreachable — the gate has to run before the frozen short-circuit.
      if (meta.autoJob && meta.currentStage === "awaiting_human") {
        await freezeAndPrompt(ctx, meta, "awaiting_human_in_auto", config, { ui: ctx.ui });
        return;
      }

      // 1b. Frozen short-circuit: skip verification when pipeline is frozen
      if (isFrozen(meta)) {
        // 218 Phase 3 (T3.3, Q17-A): ONE interaction per settle. Pending write/
        // destructive approvals come FIRST — they are the upstream cause of the
        // freeze; the frozen decision menu slides to the NEXT settle. The
        // `menuEscalationPending` flag stays armed (only `requestDecision`
        // consumes it), so the menu is not lost.
        if (!detectSessionRole(ctx).isChild && Object.keys(meta.pendingOwnerApprovals ?? {}).length > 0) {
          try {
            const consumed = await consumePendingOwnerApprovalDetailed(ctx, config);
            // ONLY a REAL consumption takes the slot. "no_ui" means the request
            // STAYS QUEUED for a UI-capable turn, "dismissed" means the menu was
            // shown but no human choice landed (218 round-3 review #1 — also
            // STAYS QUEUED, no count, no freeze) and "none" means nothing was
            // consumable — all three fall through to `requestDecision`, whose no-UI
            // convergence (policy → `decision_provider_absent` abort) is the
            // ONLY exit for a headless host. Treating "no_ui" as consumed would
            // leave the pipeline + `menuEscalationPending` stuck forever while
            // the T3.2 self-heal re-wakes every hook.
            if (consumed.outcome === "approved" || consumed.outcome === "denied") {
              await safeWriteAuditLog("decision_menu_deferred_for_approval", {
                pipelineId: meta.pipelineId ?? "unknown",
                stage: meta.currentStage,
                kind: consumed.kind,
                outcome: consumed.outcome,
              });
              return;
            }
          } catch (err) {
            // Fail-open (same discipline as the non-frozen consume site): a
            // throwing approval must not swallow the frozen menu.
            await safeWriteAuditLog("owner_approval_consume_error", {
              pipelineId: meta.pipelineId ?? "unknown",
              stage: meta.currentStage,
              error: err instanceof Error ? err.message : String(err),
            }, "warn");
          }
        }
        // 240 Phase 3 (Goal 6, R2-Q4=A): the DRAIN strategy sub-path. When the
        // job policy resolved this freeze to `drain`, the in-flight stage is
        // allowed to finish and be consumed (verify + feedback) while the
        // pipeline STAYS frozen; the decision menu follows. With NO drain marker
        // this insertion is a zero-effect no-op: the frozen audit, notify,
        // requestDecision and `isFrozen` semantics below are byte-identical.
        if (isDrainActive(meta)) {
          await consumeDrainedStage(ctx, config, meta);
          return;
        }
        // Phase 3 (170) ②: enriched frozen audit with flowState + frozenReason
        const flowState = getFlowState(meta);
        await writeAuditLog("agent_settled_skipped_frozen", {
          pipelineId: meta.pipelineId,
          stage: meta.currentStage,
          flowState,
          frozenReason: formatFrozenReason(meta),
        });
        // Phase 3 (170) ④: distinct notify text for aborted vs blocked
        if (flowState === "aborted") {
          ui.notify(ctx, formatAbortedNotifyText(
            meta.currentStage,
            meta.terminateReason ?? "session_quit",
            meta.requirementDoc,
          ));
        } else {
          ui.notify(ctx, `Pipeline frozen: ${formatFrozenReason(meta)}. ${formatDecisionMenuHint()}`);
        }
        // 168 Phase 2: auto re-popup decision menu while frozen
        // Phase 4 (169) P2-5 fix: pass `_ctx` so W3 skip→completed decisions
        // triggered from the frozen menu can invoke terminal compaction. Without
        // _ctx, the skip→completed path in flow-state.ts:224 early-returns
        // (short-cut key entry remains unaffected — it passes _ctx directly).
        // Fix #1: if prompt returns "interrupted" (streaming dismiss), arm retry scheduler.
        // Phase 0 (182): inject onStageChanged callback so choose_stage dispatches the
        // stage executor automatically (parity with shortcut / pipeline-resume paths).
        const onStageChangedForSettled = async (freshMeta: AgentSettledSessionMeta): Promise<void> => {
          const doc = freshMeta.requirementDoc ?? "";
          await dispatchAfterResume(
            // 217 review issue 1 (High): declared capability follows the ctx —
            // dispatchAfterResume can reach freezeAndPrompt through the
            // design-review coordinator freeze, whose T2.2 gate reads ctx.hasUI.
            { session: ctx.session, ui, pi: ctx.pi, _ctx: ctx._ctx, hasUI: ctx.hasUI } as Parameters<typeof dispatchAfterResume>[0],
            config,
            ui,
            freshMeta,
            doc,
          );
        };
        // 208 Phase 2: single scheduler entry — interrupted re-prompting (with
        // backoff) is owned by ensureDecisionMenu inside requestDecision; the
        // settle entry no longer arms scheduleDecisionRetry itself.
        // 210 review issue 3: routed through the provider chain, so a freeze
        // whose decision-wait timers were lost with a previous process gets the
        // deadline re-armed (and a headless host converges policy → abort)
        // instead of re-presenting a menu nobody is waiting on.
        await requestDecision(
          // 217 review issue 1 (High): forward the declared capability — the
          // T2.2/T2.3 gates read `ctx.hasUI`; dropping it here silently
          // degrades "declared hasUI=false" to "undeclared" and re-opens the
          // frozen settle menu (the highest-frequency presentation path).
          { session: ctx.session, ui: ctx.ui, _ctx: ctx._ctx, hasUI: ctx.hasUI } as Parameters<typeof requestDecision>[0],
          meta,
          config,
          resolveDecisionReason(meta),
          { source: "settle", onStageChanged: onStageChangedForSettled },
        );
        return;
      }

      // 240 Phase 1 (Goal 1/2, R2-Q3=B + R3-Q1=A): pending-spawn consumption is
      // a SETTLE-TAIL action. It used to run here (before the liveness/verify
      // judgements), which let one settle dispatch an executor and then judge
      // the stage as if it did not exist yet. It now runs in the `finally` at
      // the bottom of this handler, so every early-return path reaches it —
      // preserving the original intent ("child-routed spawns are dispatched even
      // on non-pipeline turns") while the judgements above see the fresh state.

      // 217 P2 (T3.4): approve queued child destructive commands (owner-only;
      // ONE per settle — oldest first). No extra wake surface: visibility and
      // wake-up are owned by Phase 0 delivery and the Phase 1 stall watchdog.
      try {
        if (!detectSessionRole(ctx).isChild) {
          await consumeOnePendingOwnerApproval(ctx, config);
        }
      } catch (err) {
        await writeAuditLog("owner_approval_consume_error", {
          pipelineId: meta.pipelineId,
          stage: meta.currentStage,
          error: err instanceof Error ? err.message : String(err),
        }, "warn");
      }

      // Phase 0 (186): refresh TUI status bar on every owner settle.
      // Covers the child-session UI isolation gap (Bug 5).
      try {
        const { isChild } = detectSessionRole(ctx);
        if (!isChild) {
          syncStageStatusBar(ui, ctx);
        }
      } catch (err) {
        // Fail-open: status bar sync must never block the settle flow
        const errMsg = err instanceof Error ? err.message : String(err);
        await writeAuditLog("sync_stage_status_bar_error", {
          pipelineId: meta.pipelineId,
          stage: meta.currentStage,
          error: errMsg,
        }, "warn");
      }

      // Phase 2 (172) G2: Pipeline-turn source gate.
      // Pure chat settle (non-pipeline user turn) must NOT trigger verify/wake/counting/freeze.
      // Checks the last user message against known pipeline turn signatures.
      // Fail-open: extraction failure or empty message → treat as pipeline turn (conservative).
      try {
        const lastUserMsg = extractLastUserMessageText(ctx._ctx as Parameters<typeof extractLastUserMessageText>[0]);
        if (lastUserMsg.length > 0) {
          // 194 Phase 3 (task 3): the trusted WAKE SOURCE is verified BEFORE
          // the ordinary-chat signature gate. A marker that does not equal
          // the current run's persisted pendingWakeId is a replay of an
          // already-consumed or superseded wake — zero side effects, exactly
          // once per binding.
          const wakeVerdict = verifyOwnerWakeTurn(lastUserMsg, meta);
          if (wakeVerdict.matched && !wakeVerdict.trusted) {
            // Safe wrapper: a replay rejection must never be downgraded to
            // "fall through as pipeline turn" by a failing diagnostic write.
            await safeWriteAuditLog("agent_settled_owner_wake_replay_skipped", {
              pipelineId: meta.pipelineId,
              stage: meta.currentStage,
              wakeId: wakeVerdict.wakeId ?? "malformed",
            }, "warn");
            return;
          }
          const isPipelineTurn = wakeVerdict.trusted || PIPELINE_TURN_SIGNATURES.some((sig) => {
            if (typeof sig === "string") {
              return lastUserMsg.startsWith(sig);
            }
            return sig.test(lastUserMsg);
          });
          if (!isPipelineTurn) {
            // Phase 1 / 179 (G2 layer ①): dynamic bare-form relaxation.
            // The static signatures require an "@agent" prefix, but under
            // agentMentions:"model" the mention is rewritten and the on-disk user
            // message loses the prefix (bare "docs/x.md 2 答"). Only relax when
            // requirementDoc is bound and the message starts with that exact path —
            // precise prefix matching keeps pure chat from false-hitting.
            if (!isBarePipelineTurn(lastUserMsg, meta.requirementDoc, !!meta.autoJob, meta.pipelineId)) {
              // 211 Phase 0: owner-side re-presentation of a gate suppressed in
              // a child session. Runs BEFORE the non-pipeline audit so a
              // presented gate is never mislabelled as ordinary chat (mutually
              // exclusive audit attribution). Fail-open: any error here must
              // not block the settle flow — audited (warn) + fallback below.
              try {
                const reprompt = await maybeRepromptOwnerConfirmGate(ctx, config, meta, ui);
                if (reprompt.consumed) {
                  if (reprompt.action === "advanced") await compactIfTerminal(ctx, config);
                  return;
                }
              } catch (err) {
                await writeAuditLog("confirm_gate_owner_reprompt_error", {
                  pipelineId: meta.pipelineId,
                  stage: meta.currentStage,
                  error: err instanceof Error ? err.message : String(err),
                }, "warn");
              }
              // 264 Phase 1 (R1-Q1-A): clarify document-state fallback. Placed
              // AFTER the confirm-gate reprompt attempt and BEFORE the
              // ordinary-chat early return; a triggered fallback falls through
              // to the existing verify path without the bare-turn audit.
              let fallbackTriggered = false;
              try {
                const fallback = await maybeTriggerClarifyDocFallback(ctx, config, meta);
                fallbackTriggered = fallback.triggered;
              } catch (err) {
                await writeAuditLog("clarify_doc_fallback_error", {
                  pipelineId: meta.pipelineId,
                  stage: meta.currentStage,
                  operation: "settle_wiring",
                  error: err instanceof Error ? err.message : String(err),
                }, "error");
              }
              if (!fallbackTriggered) {
                await writeAuditLog("agent_settled_non_pipeline_turn", {
                  pipelineId: meta.pipelineId,
                  stage: meta.currentStage,
                  messagePreview: lastUserMsg.substring(0, 100),
                });
                return;
              }
            } else {
              await writeAuditLog("agent_settled_bare_turn_matched", {
                pipelineId: meta.pipelineId,
                stage: meta.currentStage,
                messagePreview: lastUserMsg.substring(0, 100),
              });
            }
          }
        }
        // Empty message or extraction failure → fail-open (treat as pipeline turn)
      } catch (err) {
        // Fail-open: gate error must not block settle flow
        const errMsg = err instanceof Error ? err.message : String(err);
        await writeAuditLog("agent_settled_gate_error", {
          pipelineId: meta.pipelineId,
          stage: meta.currentStage,
          error: errMsg,
        }, "warn");
      }

      // 261 W3: plugin-owned manual clarify trigger. Placed AFTER the G2 source
      // gate (turn classification is done) and BEFORE the verify/confirm/
      // precheck exits so the trigger is orthogonal to those configurations.
      // Fail-open: a trigger error must never block the settle flow.
      if (
        meta.currentStage === "clarify" &&
        !meta.autoJob &&
        config.manualClarifyAutoDispatch !== false
      ) {
        try {
          const triggerResult = await maybeTriggerManualClarify(ctx, config, meta);
          if (triggerResult === "queued") return;
        } catch (err) {
          await safeWriteAuditLog(
            "manual_clarify_trigger_error",
            {
              pipelineId: meta.pipelineId,
              stage: meta.currentStage,
              error: err instanceof Error ? err.message : String(err),
            },
            "error",
          );
        }
      }

      // Phase 5 (170): Detect and audit run truncation / transient failure.
      // Single shared implementation (detectLastRunHealth) consumed here for audit
      // and by prompt_injector for next-turn warning injection (DRY).
      try {
        const health = detectLastRunHealth(ctx._ctx as Parameters<typeof detectLastRunHealth>[0]);
        if (health.kind === "truncated" && health.messageId && health.messageId !== meta.lastTruncatedAuditMsgId) {
          await writeAuditLog("run_truncated", {
            pipelineId: meta.pipelineId,
            stage: meta.currentStage,
            messageId: health.messageId,
          }, "warn");
          ctx.session.updateMeta({ lastTruncatedAuditMsgId: health.messageId });
        } else if (health.kind === "failed_transient" && health.messageId) {
          await writeAuditLog("run_failed_transient", {
            pipelineId: meta.pipelineId,
            stage: meta.currentStage,
            messageId: health.messageId,
          }, "warn");
          // 189 Bug 1: auto re-spawn on transient failure for develop/fix stages
          await maybeRespawnAfterTransientFailure(ctx, config, meta, health, ui);
        }
      } catch (err) {
        // Fail-open: truncation detection must never block the settle flow
        const errMsg = err instanceof Error ? err.message : String(err);
        await writeAuditLog("run_health_detect_error", {
          pipelineId: meta.pipelineId,
          stage: meta.currentStage,
          error: errMsg,
        }, "warn");
      }

      // 260 Phase 1 (S5a/D2): the C2 flag only suppresses the ordinary
      // stage-exit verify below; domain consumption (design-review coordinator
      // and the review decision chain) always runs.
      const skipExitVerify = meta.advancedThisTurn === true;
      if (skipExitVerify) {
        await writeAuditLog("hook_skip_after_manual_advance", {
          pipelineId: meta.pipelineId,
          stage: meta.currentStage,
          reason: "advancedThisTurn=true, stage_advance already verified this turn",
        });
      }

      // Phase 0 (182) G5: Advance liveness guard.
      // While the expected stage executor (any source — plugin-dispatched or
      // manual/out-of-band) is live, the owner settle must NOT trigger auto-advance.
      // This prevents the race condition where the owner settle fires before the
      // child executor has finished, causing premature stage advancement.
      //
      // Fail-open: when both probes return null/miss (unknown), advance is allowed
      // to proceed (preserves existing automation behavior).
      // Child sessions skip this guard (they have their own settle semantics).
      try {
        const { isChild } = detectSessionRole(ctx);
        // 260 Phase 1 (S5a/D2): G5's deferred return must not swallow domain consumption.
        if (!isChild && !skipExitVerify) {
          // 240 Phase 0: hygiene re-read at the judgement point (same precedent
          // as the design-review block below) — the settle-tail consume gate may
          // have dispatched or cleared queue entries after this handler captured
          // `meta`, so liveness must be judged on the freshest read.
          const gateMeta = (ctx.session.getMeta() as SessionMeta | undefined) ?? meta;
          const expectedAgent = resolveAgentMention(config, meta.currentStage);
          const notifyDeferredAdvance = (): void => {
            const key = `deferred_advance:${gateMeta.pipelineId}:${gateMeta.stageStartTime}`;
            if (!shouldEmitWithinWindow(key, AUDIT_THROTTLE_WINDOW_MS)) return;
            try {
              ui.notify(
                ctx,
                `Advance of "${gateMeta.currentStage}" is deferred: the stage executor is still running. ` +
                  `The plugin will retry automatically after the executor reaches terminal state.`,
              );
            } catch {
              // fail-open: visibility errors must not break the settle flow
            }
          };
          if (expectedAgent) {
            // 240 Phase 0 (Goal 1/2): a QUEUED executor for the current stage is
            // first-class defer evidence — never advance while a dispatch is
            // owed. NOT counted (no probeDeferralCount mutation): boundedness
            // comes from the settle-tail consume, PENDING_SPAWN_MAX_ATTEMPTS and
            // the stall watchdog, so a counter cap here would only strand it.
            // A stage without a configured executor has nobody to wait for.
            if (hasQueuedExecutor(gateMeta, gateMeta.currentStage)) {
              // 260 Phase 2 (S1): persist the deferred advance for the terminal seam.
              ctx.session.updateMeta({
                deferredAdvance: {
                  fromStage: gateMeta.currentStage,
                  stageStartTime: gateMeta.stageStartTime,
                  entry: "settle_g5",
                  basis: "queued",
                  at: Date.now(),
                },
              });
              await writeAuditLog("deferred_advance_recorded", {
                pipelineId: gateMeta.pipelineId,
                fromStage: gateMeta.currentStage,
                stageStartTime: String(gateMeta.stageStartTime),
                entry: "settle_g5",
                basis: "queued",
              });
              await writeAuditLog("advance_deferred_stage_agent_live", {
                pipelineId: gateMeta.pipelineId,
                stage: gateMeta.currentStage,
                basis: "queued",
                agentName: gateMeta.pendingSpawns?.[gateMeta.currentStage]?.agentName ?? "",
              });
              notifyDeferredAdvance();
              return;
            }
            // 218 P0 (T0.6): the 182 name-probe is deleted. The event ledger
            // covers manual dispatches (`subagents:started` → source:"event"),
            // so `scanActiveSpawnEvidence` alone is authoritative and `basis`
            // converges to `probe_live` / `reserved`.
            const liveEvidence = scanActiveSpawnEvidence(gateMeta.activeSpawns, expectedAgent);
            if (liveEvidence) {
              // Phase 8 (195 Bug T2): the deferral cap applies ONLY to
              // probe-unavailable deferrals. A "reserved" basis means the spawn
              // registry holds a reservation the probe could not confirm as a
              // live executor — deferring on it forever would strand the
              // pipeline on a stale entry (issue-20-D). Positive evidence
              // ("probe_live") keeps G5's unbounded
              // deferral: the owner MUST wait while the executor verifiably
              // runs (194 handoff-ledger contract depends on this).
              if (liveEvidence.basis !== "reserved") {
                if (meta.probeDeferralCount !== undefined || meta.probeDeferralStage !== undefined) {
                  ctx.session.updateMeta({ probeDeferralCount: undefined, probeDeferralStage: undefined });
                }
                ctx.session.updateMeta({
                  deferredAdvance: {
                    fromStage: gateMeta.currentStage,
                    stageStartTime: gateMeta.stageStartTime,
                    entry: "settle_g5",
                    basis: liveEvidence.basis,
                    at: Date.now(),
                  },
                });
                await writeAuditLog("deferred_advance_recorded", {
                  pipelineId: meta.pipelineId,
                  fromStage: gateMeta.currentStage,
                  stageStartTime: String(gateMeta.stageStartTime),
                  entry: "settle_g5",
                  basis: liveEvidence.basis,
                });
                await writeAuditLog("advance_deferred_stage_agent_live", {
                  pipelineId: meta.pipelineId,
                  stage: meta.currentStage,
                  expectedAgent,
                  basis: liveEvidence.basis,
                  ...(liveEvidence.agentId ? { agentId: liveEvidence.agentId } : {}),
                });
                notifyDeferredAdvance();
                return;
              }
              // Reserved-basis deferral: count consecutively per stage
              // (counter resets when currentStage changes — plan Phase 8 boundary).
              const baseCount = meta.probeDeferralStage === meta.currentStage ? (meta.probeDeferralCount ?? 0) : 0;
              const deferralCount = baseCount + 1;
              if (deferralCount >= 2) {
                // Phase 8 (195 Bug): idempotent dedup — check if this pipelineId+stage has already been dispatched
                const dedupeKey = `${meta.pipelineId}:${meta.currentStage}`;
                const alreadyDispatched = meta.dispatchedProbeDeferrals?.[dedupeKey];
                
                if (alreadyDispatched) {
                  // Already dispatched — skip to prevent double-dispatch (N1 closure: reuses the sanctioned replay-skip event; path distinguished by reason=duplicate_dispatch_prevented)
                  await writeAuditLog("agent_settled_owner_wake_replay_skipped", {
                    pipelineId: meta.pipelineId,
                    stage: meta.currentStage,
                    expectedAgent,
                    basis: liveEvidence.basis,
                    deferralCount: String(deferralCount),
                    reason: "duplicate_dispatch_prevented",
                    previousDispatchAt: String(alreadyDispatched),
                    ...(liveEvidence.agentId ? { agentId: liveEvidence.agentId } : {}),
                  });
                  // Reset the counter and return (skip dispatch)
                  ctx.session.updateMeta({ probeDeferralCount: 0, probeDeferralStage: undefined });
                  return;
                }
                
                // Give up deferring after 2 consecutive deferrals
                await writeAuditLog("probe_gave_up_after_delay", {
                  pipelineId: meta.pipelineId,
                  stage: meta.currentStage,
                  expectedAgent,
                  basis: liveEvidence.basis,
                  deferralCount: String(deferralCount),
                  reason: "max_deferral_cap_reached",
                  ...(liveEvidence.agentId ? { agentId: liveEvidence.agentId } : {}),
                });
                // Mark as dispatched and reset the counter
                ctx.session.updateMeta({
                  probeDeferralCount: 0,
                  probeDeferralStage: undefined,
                  dispatchedProbeDeferrals: {
                    ...(meta.dispatchedProbeDeferrals ?? {}),
                    [dedupeKey]: Date.now(),
                  },
                });
                // Proceed with dispatch/report (don't return, let the flow continue)
              } else {
                // Defer as usual, increment counter
                await writeAuditLog("advance_deferred_stage_agent_live", {
                  pipelineId: meta.pipelineId,
                  stage: meta.currentStage,
                  expectedAgent,
                  basis: liveEvidence.basis,
                  deferralCount: String(deferralCount),
                  ...(liveEvidence.agentId ? { agentId: liveEvidence.agentId } : {}),
                });
                ctx.session.updateMeta({
                  probeDeferralCount: deferralCount,
                  probeDeferralStage: meta.currentStage,
                  deferredAdvance: {
                    fromStage: gateMeta.currentStage,
                    stageStartTime: gateMeta.stageStartTime,
                    entry: "settle_g5",
                    basis: liveEvidence.basis,
                    at: Date.now(),
                  },
                });
                await writeAuditLog("deferred_advance_recorded", {
                  pipelineId: meta.pipelineId,
                  fromStage: gateMeta.currentStage,
                  stageStartTime: String(gateMeta.stageStartTime),
                  entry: "settle_g5",
                  basis: liveEvidence.basis,
                });
                notifyDeferredAdvance();
                return;
              }
            } else {
              // No live evidence — reset the deferral counter
              if (meta.probeDeferralCount !== undefined || meta.probeDeferralStage !== undefined) {
                ctx.session.updateMeta({ probeDeferralCount: undefined, probeDeferralStage: undefined });
              }
            }
          }
        }
      } catch (err) {
        // Fail-open: liveness guard error must not block the settle flow
        const errMsg = err instanceof Error ? err.message : String(err);
        await writeAuditLog("advance_guard_error", {
          pipelineId: meta.pipelineId,
          stage: meta.currentStage,
          error: errMsg,
        }, "warn");
      }

      // ─── 192 Phase 3: authorized design-review flow — shared verification
      // then domain consumption. ready/running/pass_ready/paused are ALL
      // handled here (never fall back to ordinary branches, F05). Ordinary
      // flows continue untouched below (K06).
      try {
        const freshMeta = (ctx.session.getMeta() as SessionMeta | undefined) ?? meta;
        const drFlow = classifyDesignReviewFlow(freshMeta);
        if (drFlow.kind === "blocked") {
          // Feature present but identity invalid → pending takeover, never ordinary.
          await writeAuditLog("design_review_blocked_takeover", {
            pipelineId: freshMeta.pipelineId,
            stage: freshMeta.currentStage,
            reason: drFlow.reason ?? "identity_incomplete",
          }, "warn");
          ui.notify(ctx, `Design-review loop identity incomplete — awaiting owner takeover.`);
          return;
        }
        if (drFlow.kind === "authorized") {
          // child sessions NEVER consume reports or change phases (D11/F05)
          const { isChild } = detectSessionRole(ctx);
          if (isChild) {
            await writeAuditLog("design_review_child_settle_deferred", {
              pipelineId: freshMeta.pipelineId,
              stage: freshMeta.currentStage,
              round: String(drFlow.state?.round ?? 0),
            });
            return;
          }
          const coordinatorCtx = createDesignReviewRuntimeContext({
            config,
            session: ctx.session,
            // 193 Phase 3 (task 1): UI/actor assembly lives in ONE builder —
            // receiver-preserving notify/select binding + role evidence.
            interactionSource: "auto",
            roleCtx: ctx,
            rawUi: ctx.ui,
            pi: ctx.pi,
            // 235 D10 (DR-1-1): forward the shell capability so update
            // dispatch can sample the code-deny git baseline; without it the
            // sample degrades to an audited `exec_fn_unavailable` skip.
            ...(verifyOptions !== undefined ? { verificationOptions: { ...verifyOptions } } : {}),
          });
          const runningPhase = drFlow.state?.phase === "review_running" || drFlow.state?.phase === "update_running";
          // 235 D1: do NOT consume a running phase while the bound operation is
          // still live — the executor may be mid-write, so a plan-byte check
          // would produce a FALSE `no-change` pause. The terminal writeback +
          // owner wake drive the real consumption.
          if (runningPhase) {
            const liveness = designReviewOperationIsLive(freshMeta, config);
            if (liveness.live) {
              await auditOperationLiveDefer({
                pipelineId: freshMeta.pipelineId,
                stage: freshMeta.currentStage,
                round: drFlow.state?.round,
                operationId: drFlow.state?.operation?.operationId ?? "-",
                trigger: "settle",
              }, liveness);
              return; // terminal writeback + owner wake re-drive the settle
            }
            if (liveness.escapedByTimeout) {
              // 235 DR-1-2 / DR-2-2: NEVER silent — a stale live fact must be
              // visible with the basis that produced it (`executor_run`
              // included), so a lost terminal writeback is diagnosable instead
              // of hanging forever.
              await auditOperationLivenessEscape({
                pipelineId: freshMeta.pipelineId,
                stage: freshMeta.currentStage,
                round: drFlow.state?.round,
                operationId: drFlow.state?.operation?.operationId ?? "-",
                trigger: "settle",
              }, liveness);
              // The escape only RELEASES the deferral: this settle proceeds to
              // runVerification normally; a `no-change` verdict then hands
              // over to the Phase 5 self-heal branch (B half).
            }
          }
          let vrForCoordinator: Awaited<ReturnType<typeof runVerification>> | undefined;
          if (runningPhase) {
            // Hook-level shared verification: agent-settled → runVerification
            // → domain consumption (the ONLY consumption path).
            const assistantMessages = extractAssistantMessages(ctx._ctx);
            const toolCallRecords = extractToolCallRecords(ctx._ctx);
            vrForCoordinator = await runVerification(config, freshMeta, assistantMessages, {
              ...verifyOptions,
              toolCallRecords,
            });
          }
          const coordinatorResult = await coordinateDesignReview(
            { ...coordinatorCtx, ...(vrForCoordinator ? { verificationResult: vrForCoordinator } : {}) },
            freshMeta,
            "settle",
          );
          if (coordinatorResult.status === "handled") {
            if (coordinatorResult.action === "frozen") {
              // 192 Phase 4 (task 8): budget exhaustion must ACTUALLY freeze
              // the pipeline (flowState blocked + decision menu) — a returned
              // "frozen" string alone leaves the loop running.
              await freezeAndPrompt(
                // 217 review issue 1 (High): forward the declared capability —
                // the T2.2 frozen-menu gate reads `ctx.hasUI` on every
                // freezeAndPrompt → requestDecision path.
                { session: ctx.session, ui: ctx.ui, pi: ctx.pi, _ctx: ctx._ctx, hasUI: ctx.hasUI } as Parameters<typeof freezeAndPrompt>[0],
                ctx.session.getMeta() ?? freshMeta,
                coordinatorResult.reason,
                config,
                { ui: ctx.ui },
              );
            }
            if (coordinatorResult.action === "verify_failed" && runningPhase) {
              // 193 Phase 0 (task 5): ONE shared, honest consumer. The hook entry
              // consumes with method="rule" (ordinary retry budget + wake policy)
              // and never reports success for a non-advanced action. Report-domain
              // failures carry the complete corrective template; every other
              // failure keeps its existing feedback text.
              await consumeDesignReviewResult({
                result: coordinatorResult,
                meta: ctx.session.getMeta() ?? freshMeta,
                entry: "hook",
                ctx: {
                  session: ctx.session,
                  ui: ctx.ui,
                  pi: ctx.pi,
                  _ctx: ctx._ctx,
                  // 217 review issue 1 (High): the consume ctx is forwarded
                  // verbatim into applyVerifyFail → freezeAndPrompt; the
                  // declared capability must survive that chain.
                  hasUI: ctx.hasUI,
                  config,
                } as Parameters<typeof applyVerifyFail>[0],
                config,
                ui,
                runtimeCtx: ctx,
              });
            }
            return;
          }
          // not-applicable (identity released/terminal) → continue ordinary path
        }
      } catch (err) {
        // 193 Phase 3 (task 3): the error is audited against the taken-over
        // domain first; then the ownership of the CURRENT authoritative
        // state decides the boundary:
        // - domain still owns the flow (active/blocked design-review loop):
        //   FAIL CLOSED — fall through to the ordinary settle could advance
        //   or re-verify stages the loop owes, so the handler RETURNS.
        // - no domain involvement: keep the historical fail-open boundary
        //   (an unexpected wiring error must not kill ordinary settles;
        //   frozen decisions for other features stay unchanged).
        const errMsg = err instanceof Error ? err.message : String(err);
        await writeAuditLog("design_review_hook_flow_error", {
          pipelineId: meta.pipelineId,
          stage: meta.currentStage,
          error: errMsg,
          stack: err instanceof Error && err.stack !== undefined ? err.stack : "",
        }, "error");
        let domainOwnsFlow = false;
        try {
          const latestMeta = (ctx.session.getMeta() as SessionMeta | undefined) ?? meta;
          domainOwnsFlow = classifyDesignReviewFlow(latestMeta).kind !== "ordinary";
        } catch {
          // Unreadable state: preserve the pre-existing fail-open boundary.
          domainOwnsFlow = false;
        }
        if (domainOwnsFlow) {
          return;
        }
      }

      // 163 Goal 2: audit when review stage settles without a reviewConclusion declaration.
      // The model should have called stage_advance({ reviewConclusion }) explicitly.
      // Falling back to verify + manual confirm gate is safe (no deadlock) but suboptimal.
      // When reviewConclusionDeclared=true, the declaration was made but the stage did not
      // advance (verify fail / confirm gate pending / overflow pending) — skip the
      // false-positive "missing" audit and clear the flag.
      // Bug 4: Review decision chain — parse review report for auto/manual routing
      let reviewDefaultReject: boolean | undefined;
      if (meta.currentStage === "review") {
        const reviewStageConfig = config.stages[meta.currentStage];
        // 240 Phase 0: hygiene re-read — the review judgement (liveness + round
        // identity) must run against the freshest meta, never the entry snapshot.
        const reviewGateMeta = (ctx.session.getMeta() as SessionMeta | undefined) ?? meta;

        // 225 Phase 3 (T4a): explicit fail declaration deferred by the
        // stage-advancer (executor was still live). Route ONCE, only after the
        // review executor is gone — never concurrently with it.
        // 225 code-review fix (issue 7): the debt is OWNED by the visit it was
        // declared in (`reviewPendingFail.stageStartTime`). A debt from an
        // earlier visit (same period) must not override THIS visit's fresher
        // outcome — it is invalidated (audited `stale-debt`) and the ordinary
        // exit gate below decides.
        if (meta.reviewPendingFail) {
          if (meta.reviewPendingFail.stageStartTime !== meta.stageStartTime) {
            const debtStageStartTime = meta.reviewPendingFail.stageStartTime;
            ctx.session.updateMeta({ reviewPendingFail: undefined, deferredAdvance: undefined });
            await writeAuditLog("review_pending_fail_stale", {
              pipelineId: meta.pipelineId,
              stage: "review",
              reason: "stale-debt",
              debtStageStartTime: String(debtStageStartTime),
              currentStageStartTime: String(meta.stageStartTime),
            });
            // fall through to the normal exit-gate chain below
          } else if (isReviewExecutorLive(config, reviewGateMeta)) {
            await writeAuditLog("review_verdict_deferred_live_executor", {
              pipelineId: meta.pipelineId,
              stage: "review",
              reason: "pending-fail",
            });
            return; // keep waiting for the executor to settle
          } else {
            ctx.session.updateMeta({
              reviewPendingFail: undefined,
              reviewConclusionDeclared: undefined,
              deferredAdvance: undefined,
            });
            await routeReviewFailAuto(config, ctx, meta, ui, {
              reason: "reviewConclusion declared fail (deferred, routed at settle)",
            });
            return;
          }
        }

        if (meta.reviewConclusionDeclared === true) {
          // Declaration was made but stage did not advance — clear the consumed flag
          ctx.session.updateMeta({ reviewConclusionDeclared: undefined });
        } else {
          const confirmMode = reviewStageConfig?.confirm?.mode ?? "auto";

          // 225 Phase 3 (T3): freshness+round+liveness gate — "今轮 + 新鲜" is
          // the ONLY report that constitutes a conclusion.
          const gate = await evaluateReviewExitGate(config, reviewGateMeta);
          // Same-turn dispatch marker: first consumption clears it (scoped to
          // the current stageStart — a cross-stage settle never wipes it).
          if (meta.reviewDispatchedAt?.stageStartTime === meta.stageStartTime) {
            ctx.session.updateMeta({ reviewDispatchedAt: undefined });
          }
          if (gate.state === "live-executor") {
            await writeAuditLog("review_verdict_deferred_live_executor", {
              pipelineId: meta.pipelineId,
              stage: "review",
              reason: "live",
              expectedPath: gate.expectedPath ?? "",
            });
            if (shouldEmitWithinWindow(`review_gate:${meta.pipelineId}:${meta.stageStartTime}`, AUDIT_THROTTLE_WINDOW_MS)) {
              ui.notify(ctx, "A review executor is still running; waiting for it to settle before drawing a verdict.");
            }
            return; // no verify, no routing, no count
          }
          if (gate.state === "no-conclusion") {
            await writeAuditLog("review_verdict_no_fresh_report", {
              pipelineId: meta.pipelineId,
              stage: "review",
              // state "no-conclusion" always carries a defined reason.
              reason: gate.reason as "live" | "missing" | "stale" | "round_identity_mismatch",
              expectedPath: gate.expectedPath ?? "",
            });
            if (gate.reason === "round_identity_mismatch") {
              // 238 (DR-3-7): a ledger round from ANOTHER visit is a round-
              // IDENTITY defect — executable feedback through the verify-
              // failures channel (Phase 3's `codeReviewReport` group), then
              // stop this settle: no verify, no routing, no round facts.
              ctx.session.updateMeta({
                verifyFailures: [
                  ...(ctx.session.getMeta()?.verifyFailures ?? []),
                  {
                    ruleType: "codeReviewReport",
                    group: "review-report-contract",
                    detail:
                      `round_identity_mismatch: the recorded review round does not belong to this visit ` +
                      `(expected report ${gate.expectedPath ?? "?"}) — produce THIS round's compliant report at that path, then settle again.`,
                    timestamp: Date.now(),
                  },
                ],
              });
              return;
            }
            if (gate.reason === "missing") {
              // No return: fall through to precheckRequiredFiles below (225
              // Phase 2 T6 narrowed the review requiredFiles to the exact
              // `_N.md`), whose verify_precheck_deferred names that path.
              // Manual keeps its conservative preselect (missing ⇒ reject)
              // for when the precheck does NOT pin the missing report and
              // the flow reaches the confirm gate.
              if (confirmMode === "manual") reviewDefaultReject = true;
            } else {
              // stale: expected file exists but is older than this round's
              // entry clock — continuing would advance on a stale report. Use
              // the existing precheckBlocked entry gate (stage-advancer
              // re-checks it and stage advance is blocked until it clears).
              ctx.session.updateMeta({
                precheckBlocked: { stage: "review", missing: [gate.expectedPath ?? ""], at: Date.now() },
              });
              if (shouldEmitWithinWindow(`review_gate:${meta.pipelineId}:${meta.stageStartTime}`, AUDIT_THROTTLE_WINDOW_MS)) {
                ui.notify(ctx, `Review report for this round is stale (${gate.expectedPath}); wait for the executor or rewrite that exact file.`);
              }
              return;
            }
          } else {
            // conclusion ⇒ gate.verdict drives the existing auto/manual routing
            const reviewVerdict = gate.verdict;
            if (reviewVerdict?.source === "contract-unavailable") {
              // Fail-open: verdict anchor unavailable → fall back to the undeclared
              // branch (audit + notify), then continue to verify + confirm gate.
              await writeAuditLog("contract_anchor_unavailable", {
                pipelineId: meta.pipelineId,
                stage: "review",
                missingKeys: "verdict",
                issues: reviewVerdict.warn ?? "",
              }, "error");
              await writeAuditLog("review_declaration_missing", {
                pipelineId: meta.pipelineId,
                stage: "review",
                reason: "contract_anchor_unavailable",
              }, "warn");
              if (shouldEmitWithinWindow(`contract_anchor_unavailable:review:${meta.pipelineId}`, AUDIT_THROTTLE_WINDOW_MS)) {
                ui.notify(ctx, "Review verdict runtime contract anchor unavailable in verify.md. Falling back to the undeclared reviewConclusion branch. Run /pipeline-init to restore the default declarations.");
              }
              if (confirmMode === "manual") {
                reviewDefaultReject = true;
              }
            } else if (confirmMode !== "manual") {
              // Auto mode (or unconfigured): parse report → route directly
              if (reviewVerdict && reviewVerdict.verdict === "fail") {
                await routeReviewFailAuto(config, ctx, meta, ui, {
                  reason: `review report parsed as fail (source: ${reviewVerdict.source})`,
                });
                if (reviewVerdict.warn) {
                  await writeAuditLog("review_auto_route_warn", {
                    pipelineId: meta.pipelineId,
                    stage: "review",
                    warn: reviewVerdict.warn,
                  }, "warn");
                }
                return;
              }
              // pass or null→already covered by fail → fall through to verify + autoAdvance
            } else {
              // Manual mode: parse report for preselect
              // preselect: fail → defaultReject=true, pass → defaultReject=false, null → defaultReject=true
              reviewDefaultReject = reviewVerdict
                ? reviewVerdict.verdict === "fail"
                : true; // No report → conservative reject default
            }
          }
        }
      }

      // 260 Phase 1 (S5a/D2): after a manual advance this turn, the ordinary
      // stage-exit verify is suppressed (C2); domain consumption above has
      // already run unconditionally.
      if (skipExitVerify) return;

      // Phase 4 (162): confirm gate wiring.
      const ctxWithPi = { ...ctx, pi: ctx.pi, config };

      // 2. Auto-verification
      const stageConfig = config.stages[meta.currentStage];
      // 267: the quality gate is a parallel trigger — a verify.require=false
      // develop/fix stage with quality enabled still enters verification. A
      // passing gate then auto-advances through the ordinary verify-pass path
      // (intentional: the quality gate is the stage-exit gate).
      if (!stageConfig.verify?.require && !qualityGateApplies(config, meta.currentStage)) {
        return;
      }

      // Tool mode: skip hook-based verification — agent calls pipeline_verify tool explicitly
      if (stageConfig.verify?.mode === "tool") {
        // 194 Phase 3 (task 3): a bound closed-loop run records its VISIBLE
        // waiting state before the skip, so "deferred to the owner tool" is
        // persisted truth instead of silence.
        await recordBoundConsumptionWait(ctx, meta, "awaiting-owner-tool");
        await writeAuditLog("verify_mode_tool_skip", {
          pipelineId: meta.pipelineId,
          stage: meta.currentStage,
          reason: "verify.mode=tool, verification deferred to pipeline_verify tool",
        });
        return;
      }

      // Phase 4 (162): Smart confirm short-circuit — defer to stage_advance tool.
      // Smart mode uses the stage_advance tool's needConfirm parameter to declare complexity,
      // so the hook should not run verification or auto-advance.
      if (stageConfig.confirm?.mode === "smart") {
        // 194 Phase 3 (task 3): record the visible waiting state BEFORE the
        // skip — a bound run awaiting the owner's confirm path must never
        // settle into silence (the exact "silent running" this plan removes).
        await recordBoundConsumptionWait(ctx, meta, "awaiting-confirmation");
        await writeAuditLog("confirm_smart_defer_to_tool", {
          pipelineId: meta.pipelineId,
          stage: meta.currentStage,
          reason: "smart confirm defers verification+advance to stage_advance tool",
        });
        return;
      }

      // 168 Phase 0: Pre-check required files before running full verification.
      // If required deliverables are not yet produced, skip verification silently
      // (no counting, no freezing, no notify — same semantic as completionMarker pending).
      // Aligns with pipeline-verify.ts L120 and stage-advancer.ts L849 precheck pattern.
      const precheck = await precheckRequiredFiles(config, meta);
      if (!precheck.passed) {
        await writeAuditLog("verify_precheck_deferred", {
          pipelineId: meta.pipelineId,
          stage: meta.currentStage,
          missing: precheck.missing.join(", "),
        });
        // Lightweight hint via ui.notify — does NOT count, freeze, or wake;
        // only surfaces to the in-turn context so the model knows why verification
        // was skipped and is nudged to produce the missing deliverable first.
        ui.notify(ctx, `Required deliverables not yet produced (${precheck.missing.join(", ")}). Please generate them before the pipeline can verify this stage.`);
        return;
      }

      // Phase 1 (172) G3: await-answer defer for clarify stage.
      // If the latest clarification round is waiting for a user answer, defer verification
      // entirely — no counting, no freezing, no wake. This prevents the 88_Feat accident
      // where the model settles before the user has written the answer, triggering
      // auto_verify_fail cascading to verify_attempt_overflow freeze.
      if (meta.currentStage === "clarify") {
        // 220 D1/D2: auto job owns clarify rounds (job-gated; human track
        // untouched). 226 Phase 1: the round outcome is three-state —
        // `defer-to-marker` must reach the marker gate, so the await-answer
        // precheck below is skipped only in that case (the human path and
        // every other outcome keep the precheck, 226 review B-#3).
        let deferToMarker = false;
        if (meta.autoJob) {
          const round = await runAutoClarifyRound(ctx, config, meta);
          if (round === "consumed") return;
          deferToMarker = round === "defer-to-marker";
        }
        if (!deferToMarker) {
          try {
            const awaitCheck = await precheckClarifyAwaitAnswer(config, meta);
            if (awaitCheck.awaiting) {
              await writeAuditLog("verify_await_answer_deferred", {
                pipelineId: meta.pipelineId,
                stage: meta.currentStage,
                round: String(awaitCheck.round ?? 0),
              });
              // Phase 1 / 179 (G2 layer ②): interpolate the real document path and
              // agent name so the hint is a copy-pasteable command line (the old text
              // emitted the literal "{file}" placeholder and a generic "@agent").
              const clarifyAgent = resolveAgentMention(config, "clarify") ?? "agent";
              const clarifyDoc = meta.requirementDoc ?? "<requirement-doc>";
              // 221 Phase 1: the answer-field literal follows the resolved protocol
              // anchors (default stays `答：`, so the human text is unchanged).
              const answerMarker = primaryMarker(
                config.clarifyProtocol?.answerMarkers ?? ["答："],
              );
              ui.notify(
                ctx,
                `Clarify round ${awaitCheck.round} is awaiting your answer. ` +
                  `Please write your answer in the requirement document (${answerMarker}...) then re-mention ` +
                  `@${clarifyAgent} ${clarifyDoc} ${awaitCheck.round} 答 ` +
                  `(or @${clarifyAgent} ${clarifyDoc} full-und? to finalize).`,
              );
              return;
            }
          } catch {
            // Fail-open: defer check failure must not block the settle flow
          }
        }
      }

      // CompletionMarker precheck: if configured, verify the marker has been
      // written to the requirement doc before running verification.
      // Phase 1 (170): Distinguish "doc unbound" from "doc bound but marker not yet written".
      // - Unbound: audit `verify_completion_marker_unbound` + throttled ui.notify with escape hatch.
      // - Bound but pending: maintain existing silent semantics (168 decision).
      const marker = stageConfig.verify?.completionMarker;
      // 221 Phase 0: `completionMarker` may be a bilingual alias array; an empty
      // array is equivalent to "no precheck" (never truthy on its own).
      const markerAliases = normalizeMarkers(marker);
      if (markerAliases.length > 0 && !await precheckCompletionMarker(meta, markerAliases, config.projectRoot)) {
        if (!meta.requirementDoc) {
          // Phase 3 (171): settle-retry binding — at settle time, first user message
          // must be on disk. Try to extract and bind the requirement doc path.
          // This recovers from JOIN bind-miss (Phase 0 audit) without user intervention.
          try {
            const firstUserMsg = extractFirstUserMessageText(ctx._ctx as Parameters<typeof extractFirstUserMessageText>[0]);
            const parsedPath = parseRequirementDocPath(firstUserMsg);
            if (parsedPath) {
              ctx.session.updateMeta({ requirementDoc: parsedPath });
              await writeAuditLog("requirement_doc_bound", {
                pipelineId: meta.pipelineId,
                stage: meta.currentStage,
                requirementDoc: parsedPath,
                source: "settle_retry",
              });
              // Doc now bound — continue to marker check below (do not return)
              // Fall through to the normal verification flow
            } else {
              // Still no doc — audit + notify as before
              await writeAuditLog("verify_completion_marker_unbound", {
                pipelineId: meta.pipelineId,
                stage: meta.currentStage,
                marker: markerAliases.join(", "),
              });
              if (shouldNotifyAndStamp(meta, "lastUnboundNotifiedAt", AUDIT_THROTTLE_WINDOW_MS)) {
                ctx.session.updateMeta({ lastUnboundNotifiedAt: Date.now() });
                ui.notify(ctx, `Requirement document not bound. Run /pipeline-start <requirement-doc> to bind and resume.`);
              }
              return;
            }
          } catch {
            // Fail-open: binding error must not block settle
            await writeAuditLog("verify_completion_marker_unbound", {
              pipelineId: meta.pipelineId,
              stage: meta.currentStage,
              marker: markerAliases.join(", "),
            });
            return;
          }
        } else {
          // Doc is bound but marker not yet written — silent skip (existing semantics)
          // 220 Phase 0 (D1): unattended clarify never stalls silently —
          // `onExhausted: "self-confirm"` forces ONE `full-und?` round, while
          // `"stop"` fails the document with `clarify_marker_missing`.
          if (await handleAutoClarifyMarkerMiss(ctx, config, meta)) return;
          await writeAuditLog("verify_completion_marker_pending", {
            pipelineId: meta.pipelineId,
            stage: meta.currentStage,
            marker: markerAliases.join(", "),
          });
        }
        return;
      }

      // Phase 4 (162): auto-write confirm marker for plan stage (auto mode).
      // This writes the bilingual marker before verify runs, so the verify rule
      // passes naturally without needing deferral.
      await autoWriteConfirmMarker(config, ctxWithPi, meta, ui);

      // Extract assistant messages from session branch for verification
      const assistantMessages = extractAssistantMessages(ctx._ctx);
      // Extract tool call records for selfVerifySkip (model self-verified commands)
      const toolCallRecords = extractToolCallRecords(ctx._ctx);

      // Phase 4 (162): defer plan marker rule when confirm mode is manual (C2 fix).
      // Smart mode is already handled above (returns early).
      const deferPatterns = shouldDeferPlanMarkerRule(meta.currentStage, stageConfig)
        ? [buildPlanConfirmMarkerRule(docsDirsOf(config).designDir)]
        : [];

      const qualityUi: QualityUi = {
        notify: (msg: string) => ui.notify(ctx, msg),
        ...(typeof ctx.pi?.sendUserMessage === "function"
          ? {
              wake: async (text: string) => {
                ctx.pi!.sendUserMessage(text, { deliverAs: "followUp" });
              },
            }
          : {}),
        ...(typeof ctx.ui?.select === "function"
          ? { select: (message: string, options: string[]) => ctx.ui.select(message, options) }
          : {}),
        ...(typeof ctx.ui?.confirm === "function"
          ? {
              confirm: (message: string, detail?: string) =>
                ctx.ui.confirm(message, detail ?? ""),
            }
          : {}),
        ...(typeof ctx.ui?.input === "function"
          ? {
              input: (message: string, placeholder?: string) =>
                ctx.ui.input(message, placeholder),
            }
          : {}),
        hasInteractiveUi: hasInteractiveUI(ctx),
      };

      const vr = await runVerification(
        config,
        meta,
        assistantMessages,
        {
          ...verifyOptions,
          toolCallRecords,
          deferContentPatterns: deferPatterns,
          qualityUi,
          session: ctx.session,
        },
      );

      // Build the shared result shape consumed by applyVerifyPass/applyVerifyFail
      const sharedResult = {
        structuredResult: vr.structuredResult,
        ruleMissing: vr.ruleMissing,
        verifyResult: vr.verifyResult ?? null,
        // Phase 9: pass rule set identity fields for audit and owner-visible messages
        rulesSource: vr.rulesSource,
        rulesParsed: vr.rulesParsed,
        selfVerifySkip: vr.selfVerifySkip,
        parseError: vr.parseError,
      };

      // 148 Phase 3: Config-error skip → treat as pass with notify/audit
      if (vr.skipped) {
        const errorSummary = vr.configErrors?.join("; ") ?? "unknown config error";
        ui.notify(ctx, `Verification config error: ${errorSummary}. Verification skipped. See guide.md for correct rule syntax.`);
        await writeAuditLog("verify_config_skip", {
          pipelineId: meta.pipelineId,
          stage: meta.currentStage,
          errorCount: String(vr.configErrors?.length ?? 0),
          errors: errorSummary,
        }, "warn");
        // Treat as pass → auto-advance (reuse pass channel with ctxWithPi for wake)
        // M1 fix: skipPassAudit=true — skipped must NOT write auto_verify_pass audit
        const fromStage = meta.currentStage;
        const toStage = stageConfig.nextStage;
        // 216 P1 (F3): a refused/blocked commit must not fall through to the
        // terminal-compact check — the advance did NOT happen (truthfulness).
        const outcome = await autoAdvanceAfterVerify(config, ctxWithPi, meta, fromStage, toStage, sharedResult, ui, {
          skipPassAudit: true,
          caller: "auto_advance",
          // 227 Phase 5: the completion gate reconciles fix commits through git.
          ...(verifyOptions?.execFn ? { execFn: verifyOptions.execFn } : {}),
        });
        if (!outcome.advanced) {
          // 262 Phase 2 (Q2-B): the completion-gate ④ redirect (and its UI
          // parity) is handled by the autoAdvanceAfterVerify sink.
          return;
        }
        // Phase 4 (169) P2-6 fix: after autoAdvance, if we landed on completed, invoke
        // terminal compact helper. Covers the verify_config_skip→completed path where
        // neither W1 (pre-advance) nor W2 (gate-handled) fires. Without this, compaction
        // is deferred until the next user interaction (or never, if the session idles).
        await compactIfTerminal(ctx, config);
        return;
      }

      if (vr.rulePassed) {
        // Phase 4 (162): manual confirm gate — intercept verify-pass to show TUI dialog.
        if (stageConfig.confirm?.mode === "manual") {
          // Phase 1 / 181: capture the role once; sessionFile feeds the child
          // suppression audit, isChild drives the zero-side-effect bypass.
          const { isChild, sessionFile } = detectSessionRole(ctx);
          const reask = meta.confirmGateReask;
          // Phase 4 / 179 (G5/G7): bounded re-ask raised 1 → 3 so a collateral
          // Esc from a subagent window does not deadlock the gate on first miss.
          const reaskExhausted = reask?.stage === meta.currentStage && reask.count >= CONFIRM_GATE_REASK_MAX;
          // Phase 3 / 177 (D5b): owner-only bounded auto re-ask. After the cap,
          // only notify (no popup) to avoid a dialog storm (173-C11 semantics).
          if (!isChild && reaskExhausted) {
            ui.notify(ctx, formatConfirmGatePendingCopy(config, meta.currentStage));
            // 210 Phase 3 (requirement 2.2 #4/#5): the re-ask budget is spent, so
            // this settle can no longer re-pop the gate and nothing else revisits
            // the stall. With the decision-provider chain configured, converge it
            // into `confirm_awaiting_human` so the policy can settle it instead of
            // idling forever on a passing verification. The notify above is kept
            // for stage-context parity with the baseline message; a disabled
            // policy stays notify-only, verbatim (constraint 4).
            if (isDecisionPolicyEnabled(config)) {
              await freezeAndPrompt(
                // 217 review issue 1 (High): forward the declared capability —
                // this is the owner settle's highest-frequency freeze path
                // (confirm-gate re-ask budget exhausted → confirm_awaiting_human).
                // `ctxWithPi` is a spread of the full RuntimeCtx, so hasUI rides on it.
                { session: ctxWithPi.session, ui: ctxWithPi.ui, pi: ctxWithPi.pi, _ctx: ctxWithPi._ctx, hasUI: ctxWithPi.hasUI } as Parameters<typeof freezeAndPrompt>[0],
                meta,
                "confirm_awaiting_human",
                config,
              );
            }
            return;
          }
          const gate = await maybeHandleConfirmGate(config, ctxWithPi, meta, ui, {
            mode: "manual",
            isChild,
            sessionFile,
            ...(reviewDefaultReject !== undefined ? { defaultReject: reviewDefaultReject } : {}),
          });
          if (gate.result === "handled") {
            // Phase 3 / 180: shared accounting helper (extracted from this block).
            // Phase 4 / 179 fix semantics preserved: only real dismisses (Esc / no UI)
            // count towards the re-ask budget. System deferrals (subagent still live)
            // must NOT consume the bounded re-arm count — otherwise the timeout
            // fallback ("pop anyway + hint" after spawnWaitTimeoutMs) becomes
            // unreachable (fb9822d).
            recordConfirmGateOutcome(ctx.session, meta, gate, isChild, ctx);
            // Phase 4 (169) W2: After confirm gate handled, re-read meta and check if completed.
            // Covers T2 (hook path with no subsequent settle) — same dispatch, idle-safe.
            // P2-6 fix: also covers the "routed" action defensively (routeConfirmReject
            // currently targets clarify/fix, not completed, but the helper is a no-op
            // on non-completed meta, so including it is safe and future-proof).
            if (gate.action === "advanced") {
              await compactIfTerminal(ctx, config);
            }
            // advanced / routed / pending / aborted — all handled by confirm gate, skip autoAdvance
            return;
          }
          // no-gate (marker already present) — fall through to autoAdvanceAfterVerify
        }

        // 216 P3 (review R6-5): a CHILD session must not consume/advance an
        // OWNER-bound run. Placed AFTER the confirm gate so the gate keeps its
        // child-suppression / owner-reprompt semantics untouched; this judgement
        // only replaces the AUTO advance of a verified pass.
        // JUDGEMENT = `isChild && boundActiveRun(...)`: never simplify to `isChild`
        // (that would block every legitimate child-driven advance, 216 R2-Q1-B).
        // NOTE (honest semantics): verification ALREADY ran above (runVerification
        // writes no meta) — the defer promise is "no usage / no advance / no spawn /
        // no wake / no verifyAttempts", not "zero verify".
        const freshForDefer = ctx.session.getMeta() ?? meta;
        const boundRunForDefer = boundActiveRun(freshForDefer, freshForDefer.currentStage);
        const childRoleForDefer = detectSessionRole(ctx).isChild;
        // 227 Phase 1 (D-7): the OWNER alone evaluates a non-auto gate. A child
        // that fell through `no-gate` must not advance the job itself.
        // A MISSING confirm block means the documented default `auto` mode, so
        // the ordinary verify-pass advance keeps working — blocking it would
        // stall every auto job on a stage without an explicit confirm block.
        const confirmModeForDefer = stageConfig.confirm?.mode ?? "auto";
        const autoChildGate =
          childRoleForDefer && !!freshForDefer.autoJob && confirmModeForDefer !== "auto";
        if (autoChildGate || (childRoleForDefer && boundRunForDefer)) {
          const reason = boundRunForDefer ? "bound_run_owner_mismatch" : "auto_job_owner_advances";
          await writeAuditLog("stage_settle_child_deferred", {
            pipelineId: freshForDefer.pipelineId,
            stage: freshForDefer.currentStage,
            reason,
            ...(boundRunForDefer ? { runId: boundRunForDefer.binding.runId } : {}),
          }, "warn");
          if (boundRunForDefer) {
            await recordStageExitRefusal(
              // 217 review issue 1 (High): forward the declared capability — the
              // refusal overflow freeze (recordStageExitRefusal → toFlowCtx →
              // freezeAndPrompt) reads `ctx.hasUI` at the T2.2 gate.
              { session: ctxWithPi.session, ui: ctxWithPi.ui, pi: ctxWithPi.pi, _ctx: ctxWithPi._ctx, hasUI: ctxWithPi.hasUI } as Parameters<typeof recordStageExitRefusal>[0],
              config,
              {
                stage: freshForDefer.currentStage,
                fromStage: freshForDefer.currentStage,
                toStage: stageConfig.nextStage,
                reason: "bound_run_owner_mismatch",
                source: "hook_settle",
              },
              { onStageChanged: buildOnStageChangedCallback(ctx, config) },
            );
          }
          return;
        }

        // Capture stage names BEFORE advance mutates meta.currentStage
        const fromStage = meta.currentStage;
        const toStage = stageConfig.nextStage;

        // Reuse ctxWithPi (declared above for gate) for autoAdvanceAfterVerify wake message
        // 216 P1 (F3): consume the outcome — an uncommitted transition (bound
        // exit refused / recheck / budget) must not fall through, keeping the
        // false "advanced" claim and the self-exciting wake out of the hook.
        const outcome = await autoAdvanceAfterVerify(config, ctxWithPi, meta, fromStage, toStage, sharedResult, ui, {
          caller: "auto_advance",
          // 227 Phase 5: the completion gate reconciles fix commits through git.
          ...(verifyOptions?.execFn ? { execFn: verifyOptions.execFn } : {}),
        });
        if (!outcome.advanced) {
          // 262 Phase 2 (Q2-B): the settle-side ④ redirect is handled by the
          // autoAdvanceAfterVerify sink (entry: "settle").
          return;
        }
        // Phase 4 (169) P2-6 fix: after autoAdvance, if we landed on completed, invoke
        // terminal compact helper. Covers the no-gate→completed path where neither
        // W1 (pre-advance) nor W2 (gate-handled) fires.
        await compactIfTerminal(ctx, config);
      } else {
        // 148 Phase 4: pass ctxWithPi so applyVerifyFail can send wake message via pi.sendUserMessage
        await applyVerifyFail(ctxWithPi, meta, meta.currentStage, sharedResult, "rule", ui, config);
      }
      } finally {
        // 260 Phase 0 (S4/D1): every try-body exit clears the owner turn-level
        // flags — early returns included — restoring "this turn" semantics.
        await clearOwnerTurnFlagsAtExit(ctx);
        // 240 Phase 1 (Goal 1/2/5): the settle-tail queue consumption — every
        // exit path above (chat turn, wake replay, G5/review deferral, precheck,
        // ordinary advance) passes through here, so "queued but never consumed"
        // can no longer survive a settle. Runs BEFORE the re-prompt so the
        // re-prompt's silence fingerprint sees the real dispatch.
        await consumePendingSpawnsAtSettleEnd(ctx, config);
        // 227 Phase 4 (D-3): bounded owner re-prompt for a silent settle. The
        // helper is fail-open (audited) and inert on the human track.
        // 227 review fix (issues 1/2): the helper judges job liveness from the
        // sidecar on EVERY settle, so a stopped/finalized job never re-prompts.
        await maybeAutoAskReprompt({
          ctx: ctx as unknown as FinalizeCtx,
          config,
          before: repromptBefore,
        }).catch(async (err: unknown) => {
          await writeAuditLog("auto_ask_reprompt_error", {
            pipelineId: rawMeta?.pipelineId ?? "",
            reason: String(err),
          }, "error");
        });
      }
    },
  };
}

/**
 * 194 Phase 3 (task 3): record the VISIBLE C5 waiting state on the current
 * closed-loop run BEFORE a tool/smart skip returns. Applies only when the
 * session's CURRENT stage is the one bound to an un-consumed run; every
 * failure is audited and never blocks the settle flow (the skip itself is
 * the pre-existing behavior).
 */
async function recordBoundConsumptionWait(
  ctx: RuntimeCtx,
  meta: SessionMeta,
  state: "awaiting-owner-tool" | "awaiting-confirmation",
): Promise<void> {
  const run = meta.stageExecutorRun;
  if (!run || run.terminalConsumed || run.binding.stage !== meta.currentStage) return;
  try {
    await recordAwaitingOwnerConsumption({ session: ctx.session, run, state });
  } catch (err) {
    // The wait record is a diagnostic C5 convenience: its failure must never
    // convert the benign skip below into an error path.
    await safeWriteAuditLog("owner_consumption_wait_error", {
      pipelineId: meta.pipelineId,
      stage: meta.currentStage,
      state,
      error: err instanceof Error ? err.message : String(err),
    }, "warn");
  }
}

/**
 * Phase 4 (169) P2-6 helper: re-read fresh meta and, if the pipeline is now
 * at "completed", invoke the terminal compaction helper exactly once.
 *
 * Shared across the vr.skipped / no-gate / gate-advanced paths so that every
 * "autoAdvance landed on completed" scenario is covered (W2 generalization).
 * The helper's internal consumed-flag guard ensures no double-compact even if
 * W1 or an earlier invocation already ran.
 */
async function compactIfTerminal(
  ctx: { session: { getMeta: () => SessionMeta | undefined }; ui: { notify?: (msg: string) => void }; _ctx?: Parameters<typeof maybeCompactOnPipelineCompleted>[0]["_ctx"] },
  config: PipelineConfig,
): Promise<void> {
  const freshMeta = ctx.session.getMeta() as SessionMeta | undefined;
  if (freshMeta?.currentStage === "completed") {
    await maybeCompactOnPipelineCompleted(
      { session: ctx.session, ui: ctx.ui, _ctx: ctx._ctx } as Parameters<typeof maybeCompactOnPipelineCompleted>[0],
      config,
    );
    // 219 Phase 5: an auto doc that landed on `completed` in THIS turn is
    // finalized immediately instead of waiting for the next settle.
    if (isAutoJobActive()) await handleAutoSettle(ctx as never, config, freshMeta);
  }
}

/**
 * 189 Bug 1: Auto re-spawn stage executor after transient failure.
 *
 * Guards (all must pass):
 * - Stage is develop or fix (re-spawn timing)
 * - 194 Phase 3 task 7: no UNCONSUMED closed-loop executor run (a live run
 *   must never be re-dispatched; a failed run parks on the owner's explicit
 *   D4 recovery instead of the automatic respawn)
 * - Pipeline not aborted and user did not quit
 * - Dedup: messageId !== lastTransientRespawnMsgId
 * - Precheck fails (stage genuinely incomplete)
 *
 * Retry budget: transientRetryCount <= TRANSIENT_RETRY_MAX (2).
 * Over limit → freezeAndPrompt with reason "transient_retry_overflow".
 * Otherwise: increment count, clear stale spawns, spawn with breakpoint prompt.
 *
 * Fail-open: all logic wrapped in try/catch to never block settle flow.
 *
 * @internal Exported for unit testing
 */
export async function maybeRespawnAfterTransientFailure(
  ctx: RuntimeCtx,
  config: PipelineConfig,
  meta: SessionMeta,
  health: { messageId?: string },
  ui: ReturnType<typeof createPipelineUI>,
): Promise<void> {
  try {
    const stage = meta.currentStage;

    // Guard 1: only develop/fix stages
    if (stage !== "develop" && stage !== "fix") {
      return;
    }

    // Guard 1.5 (194 Phase 3 task 7, C3/D4): closed-loop executor ownership
    // takes precedence over the 189 auto-respawn bypass. While the latest
    // executor run is live (running/unknown) any re-dispatch is forbidden;
    // while a terminal run still awaits owner consumption or recovery
    // (terminalConsumed=false) the owner-side C5/D4 paths decide the next
    // step. Auto-respawning here would clear spawn records and bypass the
    // failure budget. Ordinary develop/fix without an executor run is
    // unchanged.
    const executorRun = meta.stageExecutorRun;
    if (executorRun && !executorRun.terminalConsumed) {
      await writeAuditLog("transient_respawn_closed_loop_gated", {
        pipelineId: meta.pipelineId,
        stage,
        runId: executorRun.binding.runId,
        runStage: executorRun.binding.stage,
        status: executorRun.status,
        recovery: executorRun.recovery,
        live: String(hasLiveExecutorRun(meta)),
      }, "warn");
      return;
    }

    // Guard 2: not aborted and user did not quit
    const flowState = getFlowState(meta);
    if (flowState === "aborted" || meta.terminateReason === "user_quit") {
      return;
    }

    // Guard 3: dedup by messageId
    if (!health.messageId || health.messageId === meta.lastTransientRespawnMsgId) {
      return;
    }

    // Guard 4: precheck must fail (stage genuinely incomplete)
    const precheck = await precheckRequiredFiles(config, meta);
    if (precheck.passed) {
      // Stage is complete, let normal verification flow continue
      return;
    }

    // Check retry budget
    const retryCount = meta.transientRetryCount ?? 0;
    if (retryCount >= TRANSIENT_RETRY_MAX) {
      // Over limit → freeze pipeline via freezeAndPrompt (reuses blocked machinery)
      await writeAuditLog("transient_retry_overflow_frozen", {
        pipelineId: meta.pipelineId,
        stage,
        attempt: String(retryCount),
      }, "warn");
      await freezeAndPrompt(ctx, meta, "transient_retry_overflow", config, {
        onStageChanged: buildOnStageChangedCallback(ctx, config),
      });
      return;
    }

    // Increment retry count and stamp messageId
    const newCount = retryCount + 1;
    ctx.session.updateMeta({
      transientRetryCount: newCount,
      lastTransientRespawnMsgId: health.messageId,
    });

    // Clear stale spawn guards so re-spawn is not blocked by duplicate guard
    ctx.session.updateMeta({
      spawnedStages: { ...meta.spawnedStages, [stage]: undefined },
      activeSpawns: { ...meta.activeSpawns, [stage]: undefined },
    });

    // Compose breakpoint prompt from missing files
    const missingList = precheck.missing.join(", ");
    const extraArgs = `\n\n[plugin auto-respawn] Previous run terminated unexpectedly (transient failure). Read ${missingList} first: phases whose commit ids are already registered are DONE — resume from the first unregistered phase; never re-execute completed phases.`;

    // Spawn the stage executor with breakpoint prompt
    const freshMeta = ctx.session.getMeta() as SessionMeta;
    const spawnResult = await spawnStageSubagent(
      (ctx as { pi?: unknown }).pi,
      config,
      stage,
      freshMeta,
      {
        ui: { notify: (msg: string) => ui.notify(ctx, msg) },
        session: ctx.session,
        runtimeCtx: ctx,
        extraArgs,
      },
    );

    // Determine basis for audit: rpc (normal spawn), fallback (followUp), or pending_queued (child→owner route)
    const basis = isChildRuntimeCtx(ctx)
      ? "pending_queued"
      : spawnResult.fallback
        ? "fallback"
        : "rpc";

    // Audit the re-spawn
    await writeAuditLog("transient_auto_respawn", {
      pipelineId: meta.pipelineId,
      stage,
      attempt: String(newCount),
      basis,
      missing: missingList,
    });
  } catch (err) {
    // Fail-open: re-spawn error must never block settle flow
    const errMsg = err instanceof Error ? err.message : String(err);
    await writeAuditLog("transient_respawn_error", {
      pipelineId: meta.pipelineId,
      stage: meta.currentStage,
      error: errMsg,
    }, "warn");
  }
}
