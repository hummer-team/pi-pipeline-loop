/**
 * @module flow-state
 * Unified flow-state helpers for the pipeline blocking/freeze model.
 *
 * Provides a single source of truth for:
 * - Reading normalized flow state (getFlowState)
 * - Checking if the pipeline is frozen (isFrozen)
 * - Building the decision menu for the TUI (buildDecisionMenu)
 * - Executing a user decision (executeDecision)
 * - Freezing + prompting the user (freezeAndPrompt)
 *
 * All blocking entries (loop-breaker, verify-advance, loop-checker, handoff)
 * converge on freezeAndPrompt, ensuring consistent state transitions and audit.
 */

import type { PipelineConfig, SessionMeta, FlowState, PipelineStage, PipelineDecision, ExecFn } from "../types";
import { safeWriteAuditLog, prepareAuditPipelineLog } from "../utils/auditLog";
import { effectiveMax, deriveReworkLoopGate, remainingRoundsOf } from "../utils/stage-visit";
import { maybeCompactOnPipelineCompleted } from "./terminal-compact";
import type { TerminalCompactCtx } from "./terminal-compact";
import { DECISION_DISMISS_INTERRUPT_MS, CANONICAL_STAGE_ORDER, DEFAULT_DECISION_WAIT_TIMEOUT_MS, HUMAN_ONLY_DECISION_REASONS } from "../constants";
import { stageMigrationResetCounters } from "./stage-exit/migration-reset";
import { registerSession } from "../utils/session-registry";
import { detectSessionRole } from "./session-role";
import type { RuntimeCtx } from "./runtime-ctx";
import { createPipelineUI, syncStageStatusBar } from "./pipeline-ui";
import { designReviewAuthorisationGate } from "./design-review/authorization";
// 219 Phase 3 (G3/B3): auto-pipeline authorisation channel (job = authoriser).
import { autoPipelineAuthOpts, isAutoJobActive } from "./auto-pipeline/config-overlay";
import { runFreezeAutopilot } from "./auto-pipeline/freeze-autopilot";
// F7 attribution: the budget-exhaustion audit resolves the loop identity with
// the SAME loop-first helper the routing uses (type-only module ⇒ no cycle).
import { LOOP_BUDGET_REASONS, resolveLoopOwnership } from "./auto-pipeline/loop-exhaustion";
import { auditAutoDecision } from "./auto-pipeline/auto-audit";
import { guardGenericFlowDecision } from "./design-review/flow-decision-guard";
import { strictCommitMeta, expectedFromCurrent } from "./session-state";
import { isAuthorizationValid } from "./design-review/state";
import { broadcastEscalation } from "../utils/escalation-bus";
import type { EscalationPayload } from "../utils/escalation-bus";
import { deliverOwnerWakeOnce } from "./owner-wake-dedupe";
// 238 (I1/W13): the hard-stop feedback-gap observer (freeze stop point).
import { auditHardStopFeedbackGap } from "./feedback/hard-stop-audit";
import { buildContinueResetFields, buildNewPeriodResetFields } from "./meta-reset";
// 210 Phase 7: usage ledger drain (abort aggregate) + restart clear.
import { flushUsageToMetaSafely, resetUsage } from "./usage-recorder";
// 210 Phase 4: run aggregate appended to the aborted terminal audit (requirement 5.5)
import { collectRunAggregate } from "./stage-evidence";
import { clearStageSpawnResidue } from "../utils/spawn-cleanup";
import { probeAgentState } from "../utils/subagents-introspect";
// 218 Phase 3 (T3.5): the resume dispatch seam (composition root wires the
// real `dispatchAfterResume`; core must not import commands directly).
import { invokeResumeDispatch } from "./resume-dispatch";
import { isFrozenMeta } from "./dormancy";
// 217 Phase 2 (T2.2): declared capability read for BOTH menu gates (the main
// presenter and requestDecision); flow-state did not need ui-capability before.
import { resolveDeclaredHasUI } from "./ui-capability";
// 210 Phase 2: opt-in dual stage watchdog (requirement 5.4). This module is the
// ONLY static consumer of `stage-watchdog`; the reverse direction (freeze
// hand-off) is a dynamic import inside that module, so no value cycle exists.
import { armStageWatchdog, clearStageWatchdog, touchStageProgress } from "./stage-watchdog";
// 208: explicit imports create LOCAL bindings — `export { … } from "…"` alone
// would not make these names visible inside this module (TS2304).
import {
  markInputUnavailable,
  isInputUnavailable,
  markReasonChangeAudited,
  clearDecisionDeadline,
} from "./decision-menu-runtime";
import type {
  EnsureDecisionMenuOpts,
  EnsureDecisionMenuResult,
  MenuAttemptDetail,
  DecisionMenuCapabilities,
  DecisionMenuRuntimeDeps,
} from "./decision-menu-runtime";
// 210 Phase 1: decision-provider chain (I3) — policy resolution lives in the
// decision-policy module; arithmetic-free type-only import for ctx shapes.
import { isDecisionPolicyEnabled } from "./decision-policy/policy-config";
import { tryApplyPolicy } from "./decision-policy/policy-provider";
import type { DecisionSource } from "../types";
import type { PromptDecisionOutcome as RuntimePromptDecisionOutcome } from "./decision-menu-runtime";

// 208: PromptDecisionOutcome moved down into decision-menu-runtime (Design J4);
// re-exported here so callers keep importing from flow-state unchanged.
export type {
  PromptDecisionOutcome,
  EnsureDecisionMenuOpts,
  EnsureDecisionMenuResult,
  MenuAttemptDetail,
  DecisionMenuCapabilities,
  DecisionMenuFailureReason,
  DecisionMenuUnavailableReason,
} from "./decision-menu-runtime";

/** Local alias for internal signatures (public type is re-exported above). */
type PromptDecisionOutcome = RuntimePromptDecisionOutcome;

// ─── Role Detection Helper ──────────────────────────────────────────────────

/**
 * Phase 1 (173) C7: Build a minimal RuntimeCtx-like shape from FlowStateCtx
 * for session-role detection. FlowStateCtx._ctx is typed as a TerminalCompactCtx
 * subset but at runtime carries the full ExtensionContext (sessionManager etc.).
 *
 * The event field is not available in FlowStateCtx; fork detection is not
 * relevant for the decision-menu gate (fork is a session_start concept).
 *
 * Degradation: when _ctx or sessionManager is unavailable, detectSessionRole
 * returns isChild=false (conservative — treats as owner), matching the
 * established convention in session-role.ts:14-15.
 *
 * Fix for Issue #2: Include ui property to enable authorization gate TUI interaction.
 */
function buildRoleCtxForGate(ctx: FlowStateCtx): RuntimeCtx {
  // SAFETY: FlowStateCtx contains a subset of RuntimeCtx fields (_ctx, ui, session).
  // This cast is safe because we only use role-detection APIs that don't access
  // other RuntimeCtx properties (toolCall, etc.). Verified by session-role.ts contract.
  // 232 Phase 6 (P1-c): `pi` is forwarded too — `FlowStateCtx.pi` is documented
  // as structurally compatible with `RuntimeCtx.pi`, and dropping it made the
  // `skip` / `advance → completed` gate paths' `completion_gate_unsatisfied`
  // retry permanently unreachable (no delivery channel ⇒ always `stopped`).
  return {
    _ctx: ctx._ctx,
    ui: ctx.ui,
    session: ctx.session,
    ...(ctx.pi !== undefined ? { pi: ctx.pi } : {})
  } as unknown as RuntimeCtx;
}

/**
 * 227 review fix (issue 3): `executeDecision` has no exec parameter, but the
 * completion gate reconciles fix commits through the DI shell. Every runtime
 * context forwards the host API as `pi`, so the capability is resolved from
 * `FlowStateCtx.pi` with the SAME wrapper the composition root uses for the
 * tool layer. Absent `pi.exec` → undefined (the gate reports the gap instead
 * of guessing).
 */
function resolveFlowExecFn(ctx: FlowStateCtx): ExecFn | undefined {
  interface ExecCapablePi {
    exec?: (
      cmd: string,
      args: string[],
      opts?: { cwd?: string },
    ) => Promise<{ stdout: string; stderr: string; code: number }>;
  }
  const pi = ctx.pi as ExecCapablePi | undefined;
  const exec = pi?.exec;
  if (typeof exec !== "function") return undefined;
  return async (cmd, args, cwd) => {
    const result = await exec(cmd, args, { cwd });
    return { stdout: result.stdout, stderr: result.stderr, code: result.code };
  };
}

// ─── Context Interface ──────────────────────────────────────────────────────

/**
 * Minimal context interface required by flow-state helpers.
 * Compatible with RuntimeCtx and test mock contexts.
 * Phase 4 (169): _ctx added for terminal compact wiring (W3).
 *
 * Note: _ctx type is re-exported from TerminalCompactCtx["_ctx"] (type-only import)
 * to avoid structural duplication and eliminate strict-invariance incompatibilities
 * between `onComplete: (r: unknown) => void` (here) and `(result: CompactResult) => void`
 * (terminal-compact). The type-only import has zero runtime cost and does not introduce
 * a circular dependency.
 */
export interface FlowStateCtx {
  session: {
    getMeta: () => SessionMeta | undefined;
    updateMeta: (patch: Partial<SessionMeta>) => SessionMeta | undefined;
  };
  ui?: {
    select?: (message: string, options: string[]) => Promise<string | undefined>;
    /** 208 (J1/J3): host input dialog — collects the `set_budget` loop budget. */
    input?: (message: string) => Promise<string | undefined>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    notify?: (msg: string, ...args: any[]) => void;
  };
  /** @internal ExtensionContext for terminal compact (W3 wiring). Optional for backward compat. */
  _ctx?: TerminalCompactCtx["_ctx"];
  /**
   * 203_Bug Phase 0 (RC1): Raw pi ExtensionAPI for event-bus broadcast.
   * Optional for backward compat; structurally compatible with RuntimeCtx.pi.
   * Used to broadcast child-side freeze escalation (see escalation-bus).
   */
  pi?: unknown;
  /**
   * 217 P4 (T2.2): declared capability forwarded from RuntimeCtx (absent →
   * legacy fallback). Declared `false` WINS over a present `ui.select`.
   */
  hasUI?: boolean | (() => boolean);
}

// ─── Decision Types ─────────────────────────────────────────────────────────

/** User decision identifiers for the pipeline decision menu. */
// 210 Phase 0: single source of truth moved to types.ts (required by the
// decision-policy contract); this re-export keeps existing importers intact.
export type { PipelineDecision } from "../types";

/** Decision menu labels (English, matching TUI display). */
const DECISION_LABELS: Record<PipelineDecision, string> = {
  resume: "Resume",
  skip: "Skip",
  rollback: "Rollback",
  restart: "Restart & New",
  abort: "Abort & Exit",
  choose_stage: "Choose stage…",
  set_budget: "Set round budget",
  rewind_last_round: "Rewind last_round",
  // Both exhaustion decisions are rendered by the exhaustion branches of
  // `buildDecisionMenu` (see `EXHAUSTION_MENU_REASONS`).
  advance: "Degraded pass (advance)",
  reset_loop_budget: "Reset loop budget (raises the cap)",
};

// ─── getFlowState ───────────────────────────────────────────────────────────

/**
 * Returns the normalized FlowState for the given SessionMeta.
 *
 * Resolution order:
 * 1. If `meta.flowState` is explicitly set → use it.
 * 2. If `meta.terminated === true` (legacy) → map to "blocked".
 * 3. Otherwise → "running" (default).
 */
export function getFlowState(meta: SessionMeta): FlowState {
  if (meta.flowState) return meta.flowState;
  if (meta.terminated === true) return "blocked";
  return "running";
}

// ─── isFrozen ───────────────────────────────────────────────────────────────

/**
 * Returns true if the pipeline is in a frozen state where agent tools
 * should be blocked and verification should be short-circuited.
 *
 * Frozen conditions:
 * - flowState === "blocked"
 * - flowState === "aborted"
 * - currentStage === "awaiting_human" (legacy freeze point)
 *
 * 210 Phase 2: the predicate moved to `dormancy.isFrozenMeta` (single source of
 * truth) so `stage-watchdog` can test frozen-ness without importing this module
 * backwards. Behaviour is identical, including the legacy `terminated` mapping.
 */
export function isFrozen(meta: SessionMeta): boolean {
  return isFrozenMeta(meta);
}

/**
 * 210 Phase 1: whether this meta is still a FROZEN DECISION POINT with an
 * unpaid decision debt — `blocked`, or the legacy `awaiting_human` freeze
 * point — and has NOT already been aborted.
 *
 * Shared by the B-2 stale-selection guard (`presentDecisionMenuCore`) and the
 * decision-wait deadline convergence (`buildDeps.onDecisionDeadline`) so the
 * two never diverge. Note `terminated === true` maps to `blocked` through
 * {@link getFlowState}, so legacy frozen metas stay compatible.
 */
function isDecisionPending(meta: SessionMeta): boolean {
  const flowState = getFlowState(meta);
  if (flowState === "aborted") return false;
  return flowState === "blocked" || meta.currentStage === "awaiting_human";
}

/**
 * Blocked reasons whose generic menu carries the loop-exhaustion exits.
 * `review_loop_budget_exhausted` is a production reason (`EXHAUSTION_REASONS` /
 * finalize attribution) and MUST offer them too.
 */
const EXHAUSTION_MENU_REASONS: ReadonlySet<string> = new Set([
  "no_progress_detected",
  "design_review_budget_exhausted",
  "review_loop_budget_exhausted",
  "max_loop_cycles",
]);

// ─── buildDecisionMenu ──────────────────────────────────────────────────────

/**
 * Builds the decision menu items for the TUI select dialog.
 *
 * Phase 6 (195): Now accepts blockedReason and config to dynamically adjust menu items.
 *
 * - aborted → null (do not show menu)
 * - blockedReason === "max_loop_cycles" → [set_budget/Rewind last_round/restart/abort/resume] (203_Bug Phase 1: all always offered)
 *   - rewind only when deriveReworkLoopGate(meta, config) !== null (structural gate)
 *   - 208 (J1): `set_budget` is offered only when `capabilities.input === true`
 *     (menu degradation when the host has no usable `ui.input`)
 * - Other blocked / awaiting_human → 6 items (resume/skip/rollback/restart/abort/choose_stage)
 * - running → 2 items (restart/abort)
 */
export function buildDecisionMenu(
  meta: SessionMeta,
  blockedReason?: string,
  config?: PipelineConfig,
  capabilities: DecisionMenuCapabilities = { input: true },
): string[] | null {
  const fs = getFlowState(meta);

  if (fs === "aborted") return null;

  if (fs === "blocked" || meta.currentStage === "awaiting_human") {
    // Phase 6 (195): max_loop_cycles gets a specialized 4-item menu
    // 203_Bug Phase 1: menu gating relaxed — set_budget / rewind / resume are always
    // offered (the one-shot "extension/rewind already used" guards were
    // removed; only the structural rework-loop-gate condition remains).
    if (blockedReason === "max_loop_cycles") {
      const items: string[] = [];

      // Plan menu order: [set_budget, rewind, restart, abort, resume].
      // 208 (J1): `set_budget` requires a usable `ui.input` — degrade (hide the
      // item) when the host input capability is unavailable. All other item
      // counts/order unchanged; the final item count therefore varies with the
      // rework gate (4 items with a back-edge, 3 without).
      if (capabilities.input) {
        items.push(DECISION_LABELS.set_budget);
      }

      // the exhaustion menu grows the degraded-pass
      // advance (the manual track's degraded release) and the reset door (R5-Q2 A).
      // `reset_loop_budget` collects a NUMBER just like
      // `set_budget`, so a host without `ui.input` must not be offered it.
      items.push(DECISION_LABELS.advance);
      if (capabilities.input) {
        items.push(DECISION_LABELS.reset_loop_budget);
      }

      // rewind_last_round offered whenever the rework gate can be derived
      const rewindGate = deriveReworkLoopGate(meta, config);
      if (rewindGate !== null) {
        items.push(DECISION_LABELS.rewind_last_round);
      }

      // restart and abort always present
      items.push(DECISION_LABELS.restart);
      items.push(DECISION_LABELS.abort);

      // Resume always available (budget extension via set_budget)
      items.push(DECISION_LABELS.resume);

      return items;
    }

    // Other blocked reasons: standard 6-item menu (E17)
    const generic: string[] = [
      DECISION_LABELS.resume,
      DECISION_LABELS.skip,
      DECISION_LABELS.rollback,
      DECISION_LABELS.restart,
      DECISION_LABELS.abort,
      DECISION_LABELS.choose_stage,
    ];
    // the exhaustible loop reasons offer the degraded-pass
    // advance + the budget reset door (R4-Q4 A / R5-Q2 A). the
    // `review_loop_budget_exhausted` family is a loop reason too, and the reset
    // door needs `ui.input` exactly like `set_budget`.
    if (EXHAUSTION_MENU_REASONS.has(blockedReason ?? "")) {
      generic.push(DECISION_LABELS.advance);
      if (capabilities.input) {
        generic.push(DECISION_LABELS.reset_loop_budget);
      }
    }
    return generic;
  }

  // running
  return [
    DECISION_LABELS.restart,
    DECISION_LABELS.abort,
  ];
}

/** Reverse lookup: label → decision key. */
export function labelToDecision(label: string): PipelineDecision | undefined {
  for (const [key, val] of Object.entries(DECISION_LABELS)) {
    if (val === label) return key as PipelineDecision;
  }
  return undefined;
}

/**
 * 208 (F2): Numeric legality for `set_budget` (shared by menu input and
 * executeDecision). Frozen-state and `budgetValue` presence guards remain in
 * `executeDecision`: they are not numeric checks and are protected by
 * dedicated tests.
 */
export function validateBudgetValue(
  value: number,
  currentCycleCount: number,
): { ok: true } | { ok: false; message: string } {
  if (!Number.isFinite(value) || value <= 0) {
    return { ok: false, message: "Cannot set budget: budgetValue must be a positive number." };
  }
  if (value <= currentCycleCount) {
    return { ok: false, message: `Cannot set budget: value (${value}) must be greater than current loopCycleCount (${currentCycleCount}).` };
  }
  return { ok: true };
}

/**
 * numeric legality for `reset_loop_budget` — SEPARATE from
 * `validateBudgetValue` because its baseline is the ACTUAL round access
 * count (`designReviewRounds`), never the loop cycle count. Only RAISES the
 * cap: the current count is never refunded.
 */
export function validateDesignReviewBudgetValue(
  value: number,
  currentRounds: number,
): { ok: true } | { ok: false; message: string } {
  if (!Number.isFinite(value) || value <= 0) {
    return { ok: false, message: "Cannot reset loop budget: budgetValue must be a positive number." };
  }
  if (value <= currentRounds) {
    return { ok: false, message: `Cannot reset loop budget: value (${value}) must be greater than the current designReviewRounds (${currentRounds}).` };
  }
  return { ok: true };
}

/**
 * TRUE when the review/fix loop's stored ledger still carries a Blocker/High
 * open item. Such a set can NEVER become a `completion` degraded
 * pass (B5), so the `advance` exit degrades its target to `awaiting_human`.
 */
function hasBlockingReviewDebt(meta: SessionMeta): boolean {
  const counts = meta.reviewLedger?.severityCounts;
  if (counts === undefined) return false;
  return (counts["Blocker"] ?? 0) + (counts["High"] ?? 0) > 0;
}

// ─── executeDecision ────────────────────────────────────────────────────────

/**
 * Executes a user decision against the pipeline state.
 *
 * Each decision mutates SessionMeta via ctx.session.updateMeta and writes
 * a `pipeline_decision` audit log entry.
 *
 * @param ctx - FlowStateCtx with session access
 * @param meta - Current SessionMeta snapshot
 * @param decision - The decision to execute
 * @param config - PipelineConfig for stage lookups
 * @param opts - Optional overrides (source tag for audit differentiation)
 * @returns Result object with success flag and message
 */
export async function executeDecision(
  ctx: FlowStateCtx,
  meta: SessionMeta,
  decision: PipelineDecision,
  config: PipelineConfig,
  opts?: {
    source?: string;
    targetStage?: PipelineStage;
    basis?: string;
    /** Phase 0 (182): DI callback invoked after choose_stage succeeds. Callers inject dispatchAfterResume. */
    onStageChanged?: (freshMeta: SessionMeta) => Promise<void>;
    /** Phase 5 (195): Budget value for set_budget decision (new maxLoopCycles absolute value) */
    budgetValue?: number;
    /**
     * 210 Phase 1 (I4): who supplied this decision. Absent ⇒ normalized to
     * `"human"`, so EVERY `pipeline_decision` row carries the attribution
     * (210 review issue 6): an unmarked row can no longer be confused with a
     * legacy / unknown-source call.
     */
    decisionSource?: DecisionSource;
    /**
     * 210 Phase 1 (I4): trigger channel ("timeout" | "no_ui" | "menu"); written
     * to `pipeline_decision` when provided. Menu presentations pass "menu".
     */
    trigger?: string;
  },
): Promise<{ success: boolean; message: string }> {
  const fromStage = meta.currentStage;
  // 210 review issue 6 (requirement 5.3 / I4): attribution is NEVER omitted —
  // every call that does not name a source is a human decision, so the audit
  // row reads `decisionSource=human` instead of carrying no marker at all.
  const decisionSource: DecisionSource = opts?.decisionSource ?? "human";

  // 193 Phase 3 (task 5): SINGLE executor-level barrier — consulted BEFORE
  // any state touch (invalidate / updateMeta / onStageChanged) and against
  // the AUTHORITATIVE re-read. The first menu, a re-prompt, shortcut keys,
  // replay and --force-resume all funnel through this one guard, so no entry
  // can smuggle a skip/forward-jump past an unfinished design-review loop —
  // and a stale menu snapshot cannot override fresher shared state.
  const authoritative = (ctx.session.getMeta() as SessionMeta | undefined) ?? meta;
  const guardVerdict = guardGenericFlowDecision({
    decision,
    meta: authoritative,
    config,
    ...(opts?.targetStage !== undefined ? { targetStage: opts.targetStage } : {}),
  });
  if (!guardVerdict.ok) {
    await safeWriteAuditLog("design_review_flow_decision_guard", {
      pipelineId: authoritative.pipelineId ?? "unknown",
      stage: authoritative.currentStage,
      decision,
      ...(opts?.targetStage !== undefined ? { targetStage: opts.targetStage } : {}),
      code: guardVerdict.code,
      ...(opts?.source !== undefined ? { source: opts.source } : {}),
    }, "warn");
    return { success: false, message: guardVerdict.message };
  }

  switch (decision) {
    case "resume": {
      const toStage = meta.currentStage === "awaiting_human"
        ? (meta.previousStage ?? "clarify")
        : meta.currentStage;

      // 203_Bug Phase 1 (RC2): resolve the spawn-ledger residue target and
      // liveness evidence from the CALLER SNAPSHOT *before* updateMeta.
      // - The cleanup target is the stage the pipeline resumes INTO (`toStage`):
      //   resuming from `awaiting_human` goes back to `previousStage`, so
      //   cleaning `meta.currentStage` (awaiting_human) would leave the real
      //   stage's spawnedStages/pendingSpawns residue behind and
      //   duplicate_spawn_guarded would still block re-dispatch.
      // - Reading after updateMeta would depend on whether the session adapter
      //   mutates the snapshot in place (test mock) or replaces it (production).
      const spawn = meta.activeSpawns?.[toStage];
      const executorAgentId = spawn?.agentId ?? spawn?.agentName;
      const executorLive = (() => {
        if (!executorAgentId) return false;
        try {
          return probeAgentState(executorAgentId) === "live";
        } catch {
          return false;
        }
      })();

      // 203_Bug Phase 1: single-source continue-reset checklist replaces the
      // hardcoded patch — all cyclic counters (loopCycleCount / budget
      // extensions / rewinds / warned flag / escalation + wake one-shots)
      // return to initial values so the next threshold can freeze again.
      ctx.session.updateMeta({
        ...buildContinueResetFields(meta, config),
        ...(meta.currentStage === "awaiting_human"
          ? {
              currentStage: meta.previousStage ?? "clarify",
              previousStage: undefined,
              // Phase 1 (180): a stage change ends the confirm-gate deferral
              // window; clear the stamp. Same-stage resume keeps it (continuity).
              confirmGateDeferredAt: undefined,
            }
          : {}),
      });

      // 203_Bug Phase 1 (RC2): clear the resumed stage's spawn ledger residue
      // (activeSpawns/spawnedStages/pendingSpawns) so a re-dispatch after
      // unfreeze is not blocked by duplicate_spawn_guarded. Live-protect:
      // when the stage executor is still actually live, keep the record.
      if (!executorLive) {
        clearStageSpawnResidue(ctx.session, toStage);

        // 218 Phase 3 (T3.5, Q13-A / R8 / R12): dispatch the stage executor
        // from EVERY resume entry. The decision menu, the policy unfreeze and
        // `--force-resume` all funnel through this one branch, so exactly one
        // dispatch happens per resume decision — the command layer must NOT
        // re-dispatch after `executeDecision`. Owner role only: a child
        // session must never spawn a stage executor.
        if (detectHostRole(ctx) === "owner") {
          // RE-READ AFTER the residue clear — the caller snapshot is stale:
          // the dispatch must see cleared `activeSpawns`/`spawnedStages` or
          // duplicate_spawn_guarded swallows the fresh spawn.
          const fresh = (ctx.session.getMeta() as SessionMeta | undefined) ?? meta;
          const missHint =
            `Pipeline resumed at "${fresh.currentStage}", but no stage executor could be dispatched — ` +
            "run /pipeline-resume again in the plugin-owned session.";
          try {
            const outcome = await invokeResumeDispatch(ctx, config, fresh);
            if (outcome === "dispatched") {
              await safeWriteAuditLog("resume_dispatch_invoked", {
                pipelineId: fresh.pipelineId ?? "unknown",
                stage: fresh.currentStage,
                ...(opts?.source ? { source: opts.source } : {}),
              });
            } else {
              // Un-wired composition root (unit tests / partial plugin): the
              // resume succeeded but nothing will spawn — record the miss at
              // warn level and make it VISIBLE exactly once.
              await safeWriteAuditLog("resume_dispatch_unavailable", {
                pipelineId: fresh.pipelineId ?? "unknown",
                stage: fresh.currentStage,
                ...(opts?.source ? { source: opts.source } : {}),
              }, "warn");
              ctx.ui?.notify?.(missHint);
            }
          } catch (err) {
            // Fail-safe: a throwing dispatch must not undo the completed
            // resume. Same audited convergence as "unavailable", with the
            // error attributed for diagnosis.
            await safeWriteAuditLog("resume_dispatch_unavailable", {
              pipelineId: fresh.pipelineId ?? "unknown",
              stage: fresh.currentStage,
              ...(opts?.source ? { source: opts.source } : {}),
              error: err instanceof Error ? err.message : String(err),
            }, "warn");
            ctx.ui?.notify?.(missHint);
          }
        }
      } else {
        ctx.ui?.notify?.(
          `Stage "${toStage}" executor still live — spawn residue kept.`,
        );
        // 218 Phase 3 (T3.5): the skipped dispatch is now auditable too —
        // the incident replay must be able to tell "live twin" apart from
        // "silent miss" without guessing from timestamps.
        await safeWriteAuditLog("resume_dispatch_skipped_live", {
          pipelineId: meta.pipelineId ?? "unknown",
          stage: toStage,
        });
      }

      await safeWriteAuditLog("pipeline_decision", {
        pipelineId: meta.pipelineId,
        decision,
        fromStage,
        toStage,
        reason: meta.blockedReason ?? "",
        ...(opts?.source ? { source: opts.source } : {}),
        decisionSource,
        ...(opts?.trigger ? { trigger: opts.trigger } : {}),
      });

      // 210 Phase 1 (B-3): resume resolved the frozen state — the pending
      // decision-wait deadline must never fire the policy/abort convergence.
      clearDecisionDeadline(meta.pipelineId);
      // 210 Phase 2: the stage is working again — re-arm the clocks (idempotent
      // per stage visit; `watchdog` not enabled → clears and returns).
      armStageWatchdog(ctx, config);

      return { success: true, message: `Pipeline resumed at stage "${toStage}".` };
    }

    case "skip": {
      if (!isFrozen(meta)) {
        return { success: false, message: "Cannot skip: pipeline is not frozen." };
      }

      const stageConfig = config.stages[meta.currentStage];
      const toStage: PipelineStage = stageConfig?.nextStage ?? "completed";

      // 227 Phase 2 (D-8): entering design-review must run the authorisation
      // gate (which builds the domain). A bare skip would half-enter the stage,
      // so it is refused BEFORE any invalidation/side effect.
      if (toStage === "design-review") {
        await safeWriteAuditLog("design_review_flow_decision_guard", {
          pipelineId: meta.pipelineId,
          stage: meta.currentStage,
          decision: "skip",
          code: "skip_into_design_review_refused",
        }, "warn");
        return {
          success: false,
          message: `"skip" cannot enter design-review — use choose stage "design-review" (it runs the authorisation gate).`,
        };
      }

      // 227 Phase 5 (D-11/D-12) review fix (issue 3): the decision `skip` is a
      // FOURTH `completed` write point (plan/decisionPolicy/configurable
      // `nextStage`). It must pass the SAME five-evidence gate as stage_advance,
      // verify forward and pipeline_handoff — otherwise a `skip` rule silently
      // ends the pipeline without evidence. Unsatisfied ⇒ refuse (human) or
      // hard stop (auto, executed inside the gate).
      if (toStage === "completed") {
        const { enforceCompletionGate } = await import("./auto-pipeline/completion-gate");
        const execFn = resolveFlowExecFn(ctx);
        const gate = await enforceCompletionGate({
          config,
          meta: (ctx.session.getMeta() as SessionMeta | undefined) ?? meta,
          session: ctx.session,
          ...(execFn ? { execFn } : {}),
          runtimeCtx: buildRoleCtxForGate(ctx),
        });
        if (!gate.allowed) {
          // 238 (W12/DR-2-3): ④ is repairable by FIX — the decision menu
          // routes back (entry: "menu") via the dynamically imported
          // routeConfirmReject (no static cycle).
          if (gate.failure.redirectStage === "fix" && meta.currentStage === "review") {
            await safeWriteAuditLog("completion_gate_fix_redirect", {
              pipelineId: meta.pipelineId,
              stage: meta.currentStage,
              entry: "menu",
              code: gate.failure.code,
            }, "warn");
            const { routeConfirmReject } = await import("./stage-advancer");
            const routed = await routeConfirmReject(
              config,
              ctx as never,
              (ctx.session.getMeta() as SessionMeta | undefined) ?? meta,
              "review",
              "fix",
              ((ctx.session.getMeta() as SessionMeta | undefined) ?? meta).confirmRejections ?? 0,
              { reason: `completion gate: ${gate.failure.code}`, auditEvent: "completion_gate_fix_redirect" },
            );
            return routed
              ? { success: true, message: "Routed back to fix to supply the missing evidence." }
              : { success: false, message: gate.message };
          }
          const frozenHint = meta.flowState === "blocked"
            ? ' A frozen pipeline cannot be skipped into "completed" — resume or roll back first.'
            : "";
          return { success: false, message: `${gate.message}${frozenHint}` };
        }
      }

      // Phase 4 (191): invalidate design-review authorization on skip
      await invalidateDesignReviewAuthorization(ctx, "decision_skip");

      const prevStage = meta.currentStage;
      // the forward migration patch is built by the
      // SAME shared helper the `advance` exit and the degraded release use —
      // a local copy would drift away from the canonical field list.
      const { buildForwardStagePatch: buildSkipPatch } = await import("./stage-migration");
      ctx.session.updateMeta(
        buildSkipPatch({ meta, prevStage, toStage }),
      );

      await safeWriteAuditLog("pipeline_decision", {
        pipelineId: meta.pipelineId,
        decision,
        fromStage: prevStage,
        toStage,
        reason: meta.blockedReason ?? "",
        // Phase 3 (173) §3.3-④: unified source field across all executeDecision branches
        ...(opts?.source ? { source: opts.source } : {}),
        decisionSource,
        ...(opts?.trigger ? { trigger: opts.trigger } : {}),
      });

      // Phase 4 (169) W3: When skip targets completed, trigger terminal compaction.
      // The helper's internal isIdle guard handles the shortcut-key scenario.
      // FlowStateCtx._ctx and TerminalCompactCtx._ctx share the same type
      // (re-exported via type-only import), so no cast is required.
      if (toStage === "completed" && ctx._ctx) {
        await maybeCompactOnPipelineCompleted(
          { session: ctx.session, ui: ctx.ui, _ctx: ctx._ctx },
          config,
        );
      }

      // 210 Phase 2: forward exit — the new stage visit is re-armed (the clock
      // key changes with `stageStartTime`, so the old pair is replaced).
      // Targeting `completed` leaves the pipeline dormant → clears instead.
      armStageWatchdog(ctx, config, { progressSource: "stage_advance" });

      return { success: true, message: `Skipped "${prevStage}", advanced to "${toStage}".` };
    }

    case "rollback": {
      if (!isFrozen(meta)) {
        return { success: false, message: "Cannot rollback: pipeline is not frozen." };
      }

      // Phase 4 (191): invalidate design-review authorization on rollback
      // 193 Phase 3 (task 6): rollback is an upstream exit — the same strict
      // transaction leaves the RECHECK marker armed; forward release stays
      // refused until a NEW review authorization takes over and clears it.
      await invalidateDesignReviewAuthorization(ctx, "decision_rollback", { leaveRecheck: true });

      const toStage: PipelineStage = meta.previousStage ?? "clarify";
      const prevStage = meta.currentStage;

      const summariesPatch = meta.summaries[toStage]
        ? {
            summaries: {
              ...meta.summaries,
              [toStage]: { ...meta.summaries[toStage], status: "invalid" as const },
            },
          }
        : {};

      ctx.session.updateMeta({
        currentStage: toStage,
        previousStage: undefined,
        stageStartTime: Date.now(),
        flowState: "running",
        blockedReason: undefined,
        loopCount: 0,
        currentStepIndex: 0,
        ...stageMigrationResetCounters(),
        verifyFailures: [],
        verifyConfigError: undefined,
        violations: [],
        precheckBlocked: undefined, // 189 Bug 3: clear hard-stop flag on decision
        transientRetryCount: undefined, // 189 Phase 2: clear retry counter on decision
        // Phase 1 (180): new stage visit — clear any stale confirm-gate deferral stamp.
        confirmGateDeferredAt: undefined,
        // 218 review #2: a rollback upstream exit starts fresh human-Deny
        // pressure; the stage-scoped self-invalidation alone would let the
        // breaker survive if a later stage transition returned to the stage.
        whitelistMissDenials: undefined,
        ...summariesPatch,
      });

      await safeWriteAuditLog("pipeline_decision", {
        pipelineId: meta.pipelineId,
        decision,
        fromStage: prevStage,
        toStage,
        reason: meta.blockedReason ?? "",
        // Phase 3 (173) §3.3-④: unified source field across all executeDecision branches
        ...(opts?.source ? { source: opts.source } : {}),
        decisionSource,
        ...(opts?.trigger ? { trigger: opts.trigger } : {}),
      });

      // 210 Phase 2: upstream exit — re-arm for the target stage visit.
      armStageWatchdog(ctx, config, { progressSource: "stage_advance" });

      return { success: true, message: `Rolled back from "${prevStage}" to "${toStage}".` };
    }

    case "restart": {
      const newPipelineId = `pipe-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      // Phase 0 (173) C1: capture old pipelineId BEFORE updateMeta. Test mocks
      // mutate `meta` in place via Object.assign, so reading meta.pipelineId
      // after updateMeta would yield newPipelineId. Production updateMeta
      // (session-state) returns a fresh merged object and does not mutate the
      // input, but we normalize on the safe capture-before-mutation form so
      // clearDecisionTimer always targets the superseded pipeline.
      const oldPipelineId = meta.pipelineId;

      // 203_Bug Phase 1: single-source new-period reset checklist replaces the
      // handwritten clears — the loop-budget counters (loopCycleCount /
      // loopBudgetExtensionCount / loopRewindCount / loopBudgetWarned / maxLoopCycles
      // → config default), dismiss/confirm counters, escalation + wake one-shots,
      // lastVerifyResult, designReview authorization. No cross-period residue.
      ctx.session.updateMeta({
        ...buildNewPeriodResetFields(meta, config),
        pipelineId: newPipelineId,
        currentStage: "clarify",
        // 218 review #2: new pipeline period — Deny pressure never crosses the
        // restart boundary. Cleared explicitly here (NOT inside
        // buildNewPeriodResetFields, which /pipeline-start resume also shares —
        // plan guide.md: resume deliberately keeps this record, the
        // pipelineId self-invalidation in readDenialCount covers it).
        whitelistMissDenials: undefined,
      });

      // 210 Phase 7: the superseded pipeline's pending usage must not leak into
      // the new period (`usageByStage` meta was cleared by the reset checklist;
      // this clears the in-process ledger of the OLD pipelineId).
      resetUsage(oldPipelineId);

      // Phase 1 (197): bind audit routing to new pipeline identity (3rd birth point)
      await prepareAuditPipelineLog(newPipelineId);

      await safeWriteAuditLog("pipeline_decision", {
        pipelineId: newPipelineId,
        decision,
        // Phase 3 (173) C10④: fromStage is the actual frozen stage, not hardcoded "restart"
        fromStage: fromStage,
        toStage: "clarify",
        newPipelineId,
        reason: meta.blockedReason ?? "",
        ...(opts?.source ? { source: opts.source } : {}),
        decisionSource,
        ...(opts?.trigger ? { trigger: opts.trigger } : {}),
      }, undefined, newPipelineId);

      // ─── Phase 0 (173) C1: restart rebind + stale timer cleanup ──────────
      // V5/V7 root fix — executeDecision is the ONLY channel that swaps
      // pipelineId without rebinding the session registry or clearing the
      // decision retry timer. All other pipelineId-changing sites already
      // handle this correctly:
      //   - /pipeline-start fresh      → pipeline-start.ts:679 registerSession
      //   - /pipeline-start adopt      → pipeline-start.ts:1063 registerSession
      //   - resume/skip/rollback/abort → no pipelineId swap, no rebind needed
      // Failure to rebind caused the 22:20:19 accident: new pipeline runs but
      // the owner session's registry entry still points at the superseded
      // (frozen) pipeline, so subagent JOINs resolve to the frozen flow and
      // every tool call is blocked. Failure to clear the timer caused orphaned
      // retries to keep firing against the old pipelineId (V7).
      clearDecisionTimer(oldPipelineId);
      // 210 Phase 1: also drop the superseded pipeline's decision deadline —
      // the old chain must never fire the policy/abort convergence again.
      clearDecisionDeadline(oldPipelineId);
      // 210 Phase 2: same for the superseded pipeline's stage clocks.
      clearStageWatchdog(oldPipelineId);
      // FlowStateCtx._ctx is a minimal TerminalCompactCtx subset (no sessionManager
      // typed); at runtime, when invoked from the plugin hooks, it IS the full
      // RuntimeCtx ExtensionContext which carries sessionManager. Mirror the
      // established cast pattern from tool-guard.ts:570-572 / session-starter.ts:315.
      const sm = ((ctx._ctx as unknown) as Record<string, unknown> | undefined)?.sessionManager as
        | { getSessionFile?: () => string } | undefined;
      const sessionFile = sm?.getSessionFile?.() ?? "";
      if (sessionFile) {
        await registerSession(config, sessionFile, newPipelineId);
      }
      // ─── end Phase 0 (173) C1 ────────────────────────────────────────────

      // 210 Phase 2: the NEW period starts at `clarify` — arm its clocks with
      // the fresh pipelineId/stageStartTime identity (no-op when disabled).
      armStageWatchdog(ctx, config, { progressSource: "stage_advance" });

      // Phase 3 (173) §3.3-④: restart result message includes old pipeline id
      // and hint that previous progress is not inherited (use Choose stage for resume).
      return {
        success: true,
        message:
          `Pipeline restarted as "${newPipelineId}" at stage "clarify". ` +
          `Previous pipeline "${oldPipelineId}" progress is not inherited — use Choose stage for resume.`,
      };
    }

    case "abort": {
      // Phase 4 (191): invalidate design-review authorization on abort
      await invalidateDesignReviewAuthorization(ctx, "decision_abort");

      ctx.session.updateMeta({
        flowState: "aborted",
        terminateReason: "user_abort",
      });

      // Phase 1 (171) C14/C15: abort decision nextStage derived from config chain
      // (consistent with markPipelineAborted and freezeAndPrompt)
      const abortNextStage = config.stages[fromStage]?.nextStage ?? null;
      const abortDocHint = meta.requirementDoc ?? "<requirement-doc>";
      // Phase 1 (171) C14: enriched audit with terminateReason, nextStage, nextAction
      // (Menu Abort = user-initiated, no notify needed — command layer echoes result)
      await safeWriteAuditLog("pipeline_decision", {
        pipelineId: meta.pipelineId,
        decision,
        fromStage,
        toStage: "aborted",
        reason: meta.blockedReason ?? "",
        terminateReason: "user_abort",
        nextStage: abortNextStage ?? "null",
        nextAction: `run /pipeline-start ${abortDocHint} to resume at "${fromStage}"`,
        // Phase 3 (173) §3.3-④: unified source field across all executeDecision branches
        ...(opts?.source ? { source: opts.source } : {}),
        decisionSource,
        ...(opts?.trigger ? { trigger: opts.trigger } : {}),
      });

      // 210 Phase 1: abort resolved the chain — drop the decision deadline.
      clearDecisionDeadline(meta.pipelineId);
      // 210 Phase 2: a terminal abort must not leave a stage clock running.
      clearStageWatchdog(meta.pipelineId);

      return { success: true, message: "Pipeline aborted. Use /pipeline-start to begin a new run." };
    }

    case "choose_stage": {
      if (!isFrozen(meta)) {
        return { success: false, message: "Cannot choose stage: pipeline is not frozen." };
      }

      const target = opts?.targetStage;
      if (!target) {
        return { success: false, message: "choose_stage requires targetStage option." };
      }

      // Phase 4 (191) + 192 Phase 4 (task 1/F05): human direct entry ALWAYS
      // runs the owner gate. A pre-existing authorization — even a "valid"
      // one — is FIRST invalidated: manual re-entry must not silently reuse
      // an earlier closed loop (the old loop keeps its takeover duties).
      if (target === "design-review") {
        if (meta.designReview && isAuthorizationValid(meta.designReview)) {
          await invalidateDesignReviewAuthorization(ctx, "decision_choose_stage_reentry");
        }
        const refreshedMeta = (ctx.session.getMeta() as SessionMeta | undefined) ?? meta;
        const gateResult = await designReviewAuthorisationGate(
          buildRoleCtxForGate(ctx),
          config,
          refreshedMeta,
          // 219 Phase 3 (G3): auto job ⇒ skip TUI/confirm (child rejection and
          // prerequisite validation still run inside the gate).
          autoPipelineAuthOpts(),
        );
        if (gateResult.ok) {
          // Authorization granted - persist the new state.
          // 192 fix (issue 7, plan Phase 4 task 3): RELIABLE commit — if the
          // strict path conflicts or is unavailable, entry FAILS closed with
          // the new authorization unpersisted; the loop never runs on a
          // silently-dropped write.
          const authCommit = strictCommitMeta(
            ctx.session,
            // 193 Phase 3 (task 6): a NEW review authorization takes over the
            // loop — the recheck barrier clears in the SAME atomic commit.
            { designReview: gateResult.state, designReviewRecheck: undefined },
            expectedFromCurrent(refreshedMeta),
          );
          if (authCommit.status !== "persisted") {
            await safeWriteAuditLog("design_review_authorisation", {
              pipelineId: refreshedMeta.pipelineId,
              action: "gate_commit_failed",
              status: authCommit.status,
              reason: authCommit.reason,
              authorizationId: gateResult.state.authorizationId,
              source: "choose_stage",
            }, "error");
            return {
              success: false,
              message:
                `Design-review authorization commit failed: ${authCommit.status} (${authCommit.reason}). ` +
                `The pipeline stays frozen; no authorization was persisted.`,
            };
          }
          await safeWriteAuditLog("design_review_authorisation", {
            pipelineId: refreshedMeta.pipelineId,
            action: "gate_passed",
            authorizationId: gateResult.state.authorizationId,
            source: "choose_stage",
          });
        } else {
          // Authorization denied - don't proceed
          return { success: false, message: `Design-review authorization failed: ${gateResult.reason}` };
        }
      } else {
        // Phase 4 (191): invalidate design-review authorization when choosing a non-design-review stage.
        // Choosing any other stage clears stale authorization to prevent reuse attacks.
        // 193 Phase 3 (task 6): a jump to an UPSTREAM stage (before design-review)
        // is an upstream rollback with the loop UNFINISHED — the SAME strict
        // transaction that clears the authorization arms the RECHECK barrier so
        // no ordinary forward release can bypass the owed re-review. Any other
        // target keeps the plain clear (marker dropped too).
        const upstreamTarget =
          CANONICAL_STAGE_ORDER.indexOf(target) !== -1 &&
          CANONICAL_STAGE_ORDER.indexOf(target) < CANONICAL_STAGE_ORDER.indexOf("design-review");
        await invalidateDesignReviewAuthorization(
          ctx,
          "decision_choose_stage",
          upstreamTarget ? { leaveRecheck: true } : undefined,
        );
      }

      // 194 Phase 3 (task 7, review issue 3): a manual stage jump is a
      // boundary — the executor run belongs to the ABANDONED stage visit and
      // must be invalidated BEFORE the new-stage meta is written (a plain
      // merge would otherwise carry the stale binding into the new visit).
      // Loaded dynamically: stage-executor/recovery statically depends on
      // this module, and a static import here would form a cycle.
      const { invalidateExecutorRunOnBoundary } = await import("./stage-executor/recovery");
      await invalidateExecutorRunOnBoundary({
        session: ctx.session,
        reason: "decision_choose_stage",
      });

      const frozenStage = meta.currentStage;
      const fromIdx = CANONICAL_STAGE_ORDER.indexOf(frozenStage);
      const toIdx = CANONICAL_STAGE_ORDER.indexOf(target);

      // Clear counters and violations (same as resume/skip/rollback)
      const clearFields: Partial<SessionMeta> = {
        flowState: "running",
        blockedReason: undefined,
        loopCount: 0,
        currentStepIndex: 0,
        ...stageMigrationResetCounters(),
        verifyFailures: [],
        verifyConfigError: undefined,
        violations: [],
        currentStage: target,
        stageStartTime: Date.now(),
        // Phase 1 (180): new stage visit — clear any stale confirm-gate deferral stamp.
        confirmGateDeferredAt: undefined,
        // Phase 1 (190) Fix-B: reset dismiss count on manual stage selection
        dismissCount: 0,
        // Phase 3 (190) Fix-F: reset cycle count on manual stage selection
        loopCycleCount: 0,
      };

      // Build summaries patch based on jump direction
      const summariesPatch: Partial<SessionMeta> = {};
      if (toIdx > fromIdx && fromIdx >= 0) {
        // Forward jump: mark skipped stages between frozen and target
        const skippedSummaries = { ...meta.summaries };
        for (let i = fromIdx + 1; i < toIdx; i++) {
          const stageName = CANONICAL_STAGE_ORDER[i] as PipelineStage;
          if (meta.summaries[stageName]) {
            skippedSummaries[stageName] = { ...meta.summaries[stageName], status: "skipped" as const };
          }
        }
        summariesPatch.summaries = skippedSummaries;
      } else if (toIdx < fromIdx && fromIdx >= 0) {
        // Backward jump: mark target stage as invalid
        if (meta.summaries[target]) {
          summariesPatch.summaries = {
            ...meta.summaries,
            [target]: { ...meta.summaries[target], status: "invalid" as const },
          };
        }
      }

      // Append target to stageVisitOrder
      const visitOrder = [...(meta.stageVisitOrder ?? []), target];
      clearFields.stageVisitOrder = visitOrder;

      // Preserve sessionAllowedWritePaths/Commands (same freeze event, continued run)
      ctx.session.updateMeta({ ...clearFields, ...summariesPatch });

      // Infer basis for audit — prefer the inference basis from the caller
      // (currentStage / stageVisitOrder / summaries / none), fall back to source-based heuristic
      const basis = opts?.basis ?? (opts?.source === "replay" ? "replay_inference" : "user_choice");

      await safeWriteAuditLog("pipeline_decision", {
        pipelineId: meta.pipelineId,
        decision,
        fromStage: frozenStage,
        toStage: target,
        reason: meta.blockedReason ?? "",
        basis,
        ...(opts?.source ? { source: opts.source } : {}),
        decisionSource,
        ...(opts?.trigger ? { trigger: opts.trigger } : {}),
      });

      // If target is completed, trigger terminal compaction
      if (target === "completed" && ctx._ctx) {
        await maybeCompactOnPipelineCompleted(
          { session: ctx.session, ui: ctx.ui, _ctx: ctx._ctx },
          config,
        );
      }

      // Phase 0 (182): sync status bar immediately after choose_stage so the TUI
      // reflects the new stage → nextStage pointer without waiting for the next
      // stageEntry call. Uses the shared syncStageStatusBar helper (same format
      // as pipeline-start / pipeline-resume).
      syncStageStatusBar(createPipelineUI(config), ctx);

      // Phase 0 (182): invoke the DI callback (if provided) so the caller can
      // dispatch the stage executor agent. The callback receives the freshest
      // meta snapshot (post-updateMeta) to avoid stale-stage dispatch.
      const freshMetaForCallback = ctx.session.getMeta();
      if (freshMetaForCallback && opts?.onStageChanged) {
        try {
          await opts.onStageChanged(freshMetaForCallback);
        } catch (err) {
          // Fail-open: dispatch failure must not break the choose_stage result
          const errMsg = err instanceof Error ? err.message : String(err);
          await safeWriteAuditLog("on_stage_changed_error", {
            pipelineId: meta.pipelineId,
            stage: target,
            error: errMsg,
          }, "error");
        }
      }

      // 210 Phase 2: manual stage selection is a new visit — re-arm the clocks.
      armStageWatchdog(ctx, config, { progressSource: "stage_advance" });

      return { success: true, message: `Pipeline resumed at stage "${target}" (chosen from "${frozenStage}").` };
    }

    case "set_budget": {
      if (!isFrozen(meta)) {
        return { success: false, message: "Cannot set budget: pipeline is not frozen." };
      }

      const budgetValue = opts?.budgetValue;
      if (budgetValue === undefined || budgetValue === null) {
        return { success: false, message: "Cannot set budget: budgetValue is required." };
      }

      // 208 (F2): numeric legality lives in the shared helper (menu input and
      // executeDecision both validate through validateBudgetValue).
      const verdict = validateBudgetValue(budgetValue, meta.loopCycleCount ?? 0);
      if (!verdict.ok) return { success: false, message: verdict.message };

      // 203_Bug Phase 1: one-shot "already extended once" guard removed —
      // the budget gate is no longer capped; a later set_budget simply
      // overwrites maxLoopCycles (value must exceed current cycles).

      ctx.session.updateMeta({
        maxLoopCycles: budgetValue,
        loopBudgetExtensionCount: (meta.loopBudgetExtensionCount ?? 0) + 1,
        flowState: "running",
        blockedReason: undefined,
      });

      await safeWriteAuditLog("pipeline_decision", {
        pipelineId: meta.pipelineId,
        decision,
        fromStage,
        toStage: meta.currentStage,
        reason: meta.blockedReason ?? "",
        budgetValue: String(budgetValue),
        previousMaxLoopCycles: String(meta.maxLoopCycles ?? 0),
        ...(opts?.source ? { source: opts.source } : {}),
        decisionSource,
        ...(opts?.trigger ? { trigger: opts.trigger } : {}),
      });

      // 210 Phase 2: the budget extension unfroze the stage — re-arm the clocks
      // (a spent ceiling gets a fresh window, see `armStageWatchdog`).
      armStageWatchdog(ctx, config);

      return { success: true, message: `Budget extended to ${budgetValue} cycles.` };
    }

    case "reset_loop_budget": {
      // the re-entry-ban reset door. ONLY
      // RAISES the cap — the current count is never refunded (monotonic; the
      // next dispatch is not immediately exhausted) — and clears the loop's
      // `exhaustedLoops` entry so re-entry becomes possible.
      if (!isFrozen(meta)) {
        return { success: false, message: "Cannot reset loop budget: pipeline is not frozen." };
      }
      const budgetValue = opts?.budgetValue;
      if (budgetValue === undefined || budgetValue === null) {
        return { success: false, message: "Cannot reset loop budget: budgetValue is required." };
      }
      const reason = meta.blockedReason ?? "";
      // resolve the loop from its OWN identity — the
      // shared loop-first predicate (`meta.reviewLedger` / the current stage,
      // then the design-review domain). Deriving it from the reason alone
      // would file a review/fix no-progress freeze under designReview: the
      // WRONG counter would be raised and the WRONG `exhaustedLoops` entry
      // cleared, leaving the review/fix loop re-entry-banned forever.
      const { resolveLoopOwnership } = await import("./auto-pipeline/loop-exhaustion");
      const routed = resolveLoopOwnership(meta, reason);
      const loop: "designReview" | "reviewFix" = routed
        ?? (meta.reviewLedger?.loop === "reviewFix" ? "reviewFix" : "designReview");
      if (loop === "designReview") {
        const currentRounds = meta.autoJob?.designReviewRounds ?? 0;
        const verdict = validateDesignReviewBudgetValue(budgetValue, currentRounds);
        if (!verdict.ok) return { success: false, message: verdict.message };
        ctx.session.updateMeta({
          ...(meta.autoJob ? { autoJob: { ...meta.autoJob, designReviewMaxRounds: budgetValue } } : {}),
          maxLoopCycles: budgetValue,
          exhaustedLoops: (meta.exhaustedLoops ?? []).filter((e) => e.loop !== "designReview"),
          flowState: "running",
          blockedReason: undefined,
        });
      } else {
        const verdict = validateBudgetValue(budgetValue, meta.loopCycleCount ?? 0);
        if (!verdict.ok) return { success: false, message: verdict.message };
        ctx.session.updateMeta({
          maxLoopCycles: budgetValue,
          exhaustedLoops: (meta.exhaustedLoops ?? []).filter((e) => e.loop !== "reviewFix"),
          flowState: "running",
          blockedReason: undefined,
        });
      }

      await safeWriteAuditLog("loop_budget_reset", {
        pipelineId: meta.pipelineId,
        stage: meta.currentStage,
        reason,
        loop,
        budgetValue: String(budgetValue),
        previousDesignReviewMaxRounds: String(meta.autoJob?.designReviewMaxRounds ?? 0),
        ...(opts?.source ? { source: opts.source } : {}),
        decisionSource,
        ...(opts?.trigger ? { trigger: opts.trigger } : {}),
      });
      armStageWatchdog(ctx, config);
      return { success: true, message: `Loop budget reset to ${budgetValue} (cap raised; counts kept monotonic).` };
    }

    case "rewind_last_round": {
      if (!isFrozen(meta)) {
        return { success: false, message: "Cannot rewind: pipeline is not frozen." };
      }

      // 203_Bug Phase 1: one-shot "already rewound once" guard removed —
      // repeated rewinds are permitted (calculator reset via continue does
      // restore the guard anyway); rewind itself keeps baseline continuity.

      const gate = deriveReworkLoopGate(meta, config);

      if (gate === null) {
        await safeWriteAuditLog("rewind_target_unresolved", {
          pipelineId: meta.pipelineId,
          decision,
          stage: meta.currentStage,
          reason: "No valid rework loop gate found in stageVisitOrder",
          ...(opts?.source ? { source: opts.source } : {}),
          decisionSource,
          ...(opts?.trigger ? { trigger: opts.trigger } : {}),
        });
        return { success: false, message: "Failed to locate the starting point of previous rework" };
      }

      if (gate === "completed" || gate === "awaiting_human") {
        return { success: false, message: `Cannot rewind to terminal/non-rework stage: ${gate}` };
      }

      const prevStage = meta.currentStage;
      const visitOrder = [...(meta.stageVisitOrder ?? []), gate];

      ctx.session.updateMeta({
        currentStage: gate,
        previousStage: prevStage,
        loopCycleCount: 0,
        loopRewindCount: (meta.loopRewindCount ?? 0) + 1,
        flowState: "running",
        blockedReason: undefined,
        stageVisitOrder: visitOrder,
        // 218 review #2: rework rewind starts fresh human-Deny pressure —
        // explicit clear instead of relying on the target stage differing.
        whitelistMissDenials: undefined,
      });

      await safeWriteAuditLog("pipeline_decision", {
        pipelineId: meta.pipelineId,
        decision,
        fromStage: prevStage,
        toStage: gate,
        reason: meta.blockedReason ?? "",
        rewindGate: gate,
        ...(opts?.source ? { source: opts.source } : {}),
        decisionSource,
        ...(opts?.trigger ? { trigger: opts.trigger } : {}),
      });

      // 210 Phase 2: rewind unfreezes into the rework gate — re-arm the clocks.
      // `rewind_last_round` keeps `stageStartTime`, so an already-spent ceiling
      // is given a fresh window by the grace rule of `armStageWatchdog`.
      armStageWatchdog(ctx, config);

      return { success: true, message: `Rewound from "${prevStage}" to rework loop gate "${gate}".` };
    }

    case "advance": {
      // the review/fix LOOP exit — the degraded-pass
      // release from review into completing the pipeline. `skip` semantics
      // stay untouched; this branch own-count the release.
      if (!isFrozen(meta)) {
        return { success: false, message: "Cannot advance: the pipeline is not frozen." };
      }
      const { resolveExhaustionTarget } = await import("./auto-pipeline/loop-exhaustion");
      const { parseAutoJob } = await import("./auto-pipeline/job-schema");
      const { readActiveJobContext } = await import("./auto-pipeline/config-overlay");
      const { docsDirsOf } = await import("../docs-paths");
      const { buildForwardStagePatch } = await import("./stage-migration");
      const { buildDegradedPassFromReviewLedger, isDegradedPassDuplicate, mirrorDegradedPassToJobDoc } = await import("./auto-pipeline/degraded-pass");
      const { EXHAUSTION_REASON_TO_DEGRADED_REASON } = await import("./auto-pipeline/loop-exhaustion");

      const fromStage = meta.currentStage;
      const activeJob = readActiveJobContext(config.projectRoot, docsDirsOf(config).jobsDir);
      // human track: a synthetic DEFAULTS-ONLY job (onExhausted keys absent ⇒
      // loop defaults; the docs list is a non-entry placeholder the policy
      // never consumes because nothing is running).
      const parseResult = parseAutoJob(
        ["version: 1", "enabled: false", "tier: rule", "docs:", "  list:", "    - doc: docs/design/placeholder.md"].join("\n"),
        "manual-default",
      );
      const job = activeJob?.job ?? (parseResult.ok ? parseResult.job : null);
      if (job === null) {
        return { success: false, message: "Cannot advance: the loop-exhaustion job defaults are unavailable." };
      }
      const reason = meta.blockedReason ?? "";
      // loop identity is resolved by the SHARED
      // loop-first routing (never a local stage guess) so design-review and
      // review/fix can never swap their ledgers or exits.
      const { resolveExhaustionLoop } = await import("./auto-pipeline/loop-exhaustion");
      const loop = resolveExhaustionLoop({ meta, job, reason, config });
      if (loop === null) {
        return { success: false, message: `Cannot advance: no exhausted loop is armed at "${fromStage}" (reason "${reason}").` };
      }
      const configured = loop === "designReview" ? job.onExhausted?.designReview : job.onExhausted?.reviewFix;
      if (configured === "stop") {
        return { success: false, message: `Cannot advance for "${reason}": the loop policy is stop.` };
      }
      const targetResolution = resolveExhaustionTarget({
        loop,
        token: (loop === "designReview" ? job.onExhaustedTarget?.designReview : job.onExhaustedTarget?.reviewFix) ?? "nextStage",
        config,
        job,
      });
      if (!targetResolution.ok) {
        await safeWriteAuditLog("exhaustion_target_loops_back", {
          pipelineId: meta.pipelineId,
          stage: fromStage,
          decision: "advance",
          reason,
        }, "error");
        return { success: false, message: "Cannot advance: the target loops back into the same loop (fail-closed/exhaustion_target_loops_back)." };
      }
      const toStage: PipelineStage = targetResolution.target;

      // ── design-review loop (B2 path A): the coordinator-owned release ─────
      if (loop === "designReview" && fromStage === "design-review") {
        const degradedReason = EXHAUSTION_REASON_TO_DEGRADED_REASON[reason] ?? reason;
        const { prepareDegradedRelease } = await import("./design-review/degraded-release");
        const drState = meta.designReview;
        if (drState === undefined) {
          return { success: false, message: "Cannot advance: the design-review state is missing." };
        }
        const release = await prepareDegradedRelease({
          session: ctx.session as unknown as Parameters<typeof prepareDegradedRelease>[0]["session"],
          config,
          meta,
          drState,
          reason: degradedReason,
          targetStage: toStage,
        });
        if (!release.ok) {
          return { success: false, message: `Cannot advance: ${release.detail} (${release.code}).` };
        }
        // B9/B5: the fresh develop visit is dispatched by the flow side on the
        // owner role only; the frozen reason is consumed by this release.
        const { invokeResumeDispatch: invoke } = await import("./resume-dispatch");
        await invoke(ctx, config, release.freshMeta);
        await safeWriteAuditLog("pipeline_decision", {
          pipelineId: meta.pipelineId,
          decision,
          fromStage,
          toStage,
          reason,
          decisionSource,
          ...(opts?.source ? { source: opts.source } : {}),
          ...(opts?.trigger ? { trigger: opts.trigger } : {}),
        });
        return { success: true, message: `Advanced from "design-review" to "${toStage}" (degraded release: exhausted "${reason}").` };
      }
      if (loop !== "reviewFix") {
        return { success: false, message: `Cannot advance: loop "${loop}" is not armed at "${fromStage}".` };
      }
      if (toStage !== "completed" && toStage !== "awaiting_human") {
        // The review/fix loop exits ONLY to completed/awaiting_human (B3).
        return { success: false, message: `Cannot advance: reviewFix exit target "${toStage}" is not a loop exit.` };
      }
      if (toStage === "awaiting_human") {
        // await-human exit: unfreeze + migrate, NO degradedPass record.
        ctx.session.updateMeta({
          ...buildForwardStagePatch({ meta, prevStage: fromStage, toStage }),
          deferredAdvance: undefined,
        });
        await safeWriteAuditLog("loop_exhausted_await_human", {
          pipelineId: meta.pipelineId,
          stage: fromStage,
          decision: "advance",
          reason,
        }, "warn");
        return { success: true, message: `Advanced from "${fromStage}" to "${toStage}" (await-human exit)` };
      }

      // completed exit: build the candidate WITHOUT touching state, gate it
      // (B13), and commit ONCE after the gate allows.
      const degradedReason = EXHAUSTION_REASON_TO_DEGRADED_REASON[reason] ?? reason;
      const builtCandidate = buildDegradedPassFromReviewLedger(meta, degradedReason, activeJob?.jobId);
      // Phase 6 task 2: a repeat advance for the SAME (pipelineId, round, reason)
      // never re-stamps the record — the duplicate is audited and the existing
      // record is reused verbatim.
      const isDuplicate = builtCandidate !== undefined && isDegradedPassDuplicate(meta.degradedPass, builtCandidate);
      if (isDuplicate) {
        await safeWriteAuditLog("degraded_pass_duplicate", {
          pipelineId: meta.pipelineId,
          stage: fromStage,
          reason: degradedReason,
          round: String(meta.degradedPass?.round ?? 0),
        }, "info");
      }
      const degradedPassCandidate = isDuplicate ? meta.degradedPass : builtCandidate;
      // a carry-over set that STILL holds a
      // Blocker/High may not be accepted as a `completion` degraded pass —
      // the target DEGRADES to `awaiting_human` and the refusal is audited.
      if (degradedPassCandidate === undefined && hasBlockingReviewDebt(meta)) {
        await safeWriteAuditLog("degraded_pass_blocked_by_severity", {
          pipelineId: meta.pipelineId,
          stage: fromStage,
          reason,
          openIds: (meta.reviewLedger?.openIds ?? []).join(","),
          severityCounts: JSON.stringify(meta.reviewLedger?.severityCounts ?? {}),
        }, "warn");
        await safeWriteAuditLog("loop_exhausted_await_human", {
          pipelineId: meta.pipelineId,
          stage: fromStage,
          decision: "advance",
          reason,
          degradedBy: "blocking_severity",
        }, "warn");
        ctx.session.updateMeta({
          ...buildForwardStagePatch({ meta, prevStage: fromStage, toStage: "awaiting_human" }),
          deferredAdvance: undefined,
        });
        return {
          success: true,
          message:
            `Advanced from "${fromStage}" to "awaiting_human" — the carried open set still holds Blocker/High ` +
            `items (degraded pass blocked by severity).`,
        };
      }
      const candidate: SessionMeta = {
        ...meta,
        ...buildForwardStagePatch({ meta, prevStage: fromStage, toStage: "completed" as PipelineStage }),
        reviewPendingFail: undefined,
        deferredAdvance: undefined,
        ...(degradedPassCandidate !== undefined ? { degradedPass: degradedPassCandidate } : {}),
      };
      const { enforceCompletionGate } = await import("./auto-pipeline/completion-gate");
      const execFn = resolveFlowExecFn(ctx);
      const gate = await enforceCompletionGate({
        config,
        meta: candidate,
        session: ctx.session,
        ...(execFn ? { execFn } : {}),
        runtimeCtx: buildRoleCtxForGate(ctx),
        ...(degradedPassCandidate !== undefined ? { pendingDegradedPass: degradedPassCandidate } : {}),
      });
      if (!gate.allowed) {
        // 238 (W12/DR-2-3): the `advance` decision's ④ consumer — route back
        // to fix (entry: "menu") when the gate failure is fix-repairable.
        if (gate.failure.redirectStage === "fix" && fromStage === "review") {
          await safeWriteAuditLog("completion_gate_fix_redirect", {
            pipelineId: meta.pipelineId,
            stage: fromStage,
            entry: "menu",
            code: gate.failure.code,
          }, "warn");
          const { routeConfirmReject } = await import("./stage-advancer");
          const routed = await routeConfirmReject(
            config,
            ctx as never,
            (ctx.session.getMeta() as SessionMeta | undefined) ?? meta,
            "review",
            "fix",
            ((ctx.session.getMeta() as SessionMeta | undefined) ?? meta).confirmRejections ?? 0,
            { reason: `completion gate: ${gate.failure.code}`, auditEvent: "completion_gate_fix_redirect" },
          );
          return routed
            ? { success: true, message: "Routed back to fix to supply the missing evidence." }
            : { success: false, message: gate.message };
        }
        return { success: false, message: gate.message };
      }
      // ONE commit carries migration + the (unblocked) reviewPendingFail clear.
      const { strictCommitMeta, expectedFromCurrent } = await import("./session-state");
      const committed = strictCommitMeta(ctx.session, candidate, expectedFromCurrent(meta));
      if (committed.status !== "persisted") {
        return { success: false, message: `Cannot advance: state commit failed (${committed.status}).` };
      }
      if (meta.reviewPendingFail !== undefined) {
        await safeWriteAuditLog("review_pending_fail_released_by_advance", {
          pipelineId: meta.pipelineId,
          stage: fromStage,
          reason,
        });
      }
      if (degradedPassCandidate !== undefined) {
        if (!isDuplicate) {
          await safeWriteAuditLog("degraded_pass_written", {
            pipelineId: meta.pipelineId,
            stage: fromStage,
            reason,
            scope: degradedPassCandidate.scope,
          });
          // Phase 6 task 4: the doc progress mirror (display only).
          mirrorDegradedPassToJobDoc(config.projectRoot, degradedPassCandidate);
        }
      }
      // skip's terminal semantics preserved (B12): compact + invalidate.
      if (ctx._ctx) {
        await maybeCompactOnPipelineCompleted(
          { session: ctx.session, ui: ctx.ui, _ctx: ctx._ctx },
          config,
        );
      }
      await invalidateDesignReviewAuthorization(ctx, "decision_advance");
      await safeWriteAuditLog("pipeline_decision", {
        pipelineId: meta.pipelineId,
        decision,
        fromStage,
        toStage,
        reason,
        ...(opts?.source ? { source: opts.source } : {}),
        decisionSource,
        ...(opts?.trigger ? { trigger: opts.trigger } : {}),
      });
      const freshMeta = (ctx.session.getMeta() as SessionMeta | undefined) ?? meta;
      return { success: true, message: `Advanced from "${fromStage}" to "completed" (degraded pass${degradedPassCandidate !== undefined ? ", zero blocking" : ""}).`, ...(freshMeta ? {} : {}) };
    }

    default:
      return { success: false, message: `Unknown decision: "${String(decision)}".` };
  }
}
// ─── invalidateDesignReviewAuthorization ────────────────────────────────────

/**
 * Phase 4 (191): Invalidates design-review authorization on quit/shutdown/stage change.
 *
 * Clears the designReview field from SessionMeta to ensure stale authorization
 * does not pollute new runs or stage transitions. This is a safety measure to
 * prevent authorization reuse attacks and ensure each design-review session
 * requires fresh owner authorization.
 *
 * Called by:
 * - pipeline-quit (on explicit quit)
 * - session-shutdown (on session end)
 * - executeDecision (on skip/rollback/abort/choose_stage to non-design-review)
 *
 * @param ctx - FlowStateCtx with session access
 * @param reason - Machine-readable reason for audit (e.g., "user_quit", "session_shutdown")
 * @param opts - 193 Phase 3 (task 6): `leaveRecheck` ARM the RECHECK barrier —
 *   the marker is written in the SAME exclusive strict transaction that clears
 *   the authorization (never a separate clear-then-write step), so an upstream
 *   rollback can never leave a half-state that releases develop/review/fix
 *   forward. Without it, any existing marker is cleared too (abort/quit/new
 *   runs are explicit exits; old markers never survive into a new pipeline).
 */
export async function invalidateDesignReviewAuthorization(
  ctx: FlowStateCtx,
  reason: string,
  opts?: { leaveRecheck?: boolean },
): Promise<void> {
  const meta = ctx.session.getMeta();
  if (!meta?.designReview) {
    return; // No authorization to invalidate
  }

  const authorizationId = meta.designReview.authorizationId;
  const phase = meta.designReview.phase;

  // Build the clear patch for ONE strict commit: either arm the recheck
  // marker from the state being dropped (upstream rollback), or clear both
  // the authorization and any stale marker (explicit exits).
  const clearPatch = (base: SessionMeta): Partial<SessionMeta> => {
    if (opts?.leaveRecheck && base.designReview) {
      return {
        designReview: undefined,
        designReviewRecheck: {
          pipelineId: base.pipelineId ?? "unknown",
          planDoc: base.designReview.planDoc,
        },
      };
    }
    return { designReview: undefined, designReviewRecheck: undefined };
  };

  // 193 Phase 2 (task 2): an authorization CLEAR is a protected-field patch
  // and must go through the exclusive strict commit with an expectation —
  // never a plain whole-object overwrite that could race a newer shared
  // state (e.g. a just-committed human decision). One fresh retry on
  // conflict; adapters WITHOUT the strict interface keep the legacy plain
  // write (existing fallback, no new authority).
  const attemptClear = (base: SessionMeta): "persisted" | "retry" | "legacy" => {
    const expected = expectedFromCurrent(base);
    const res = strictCommitMeta(ctx.session, clearPatch(base), expected);
    if (res.status === "persisted") return "persisted";
    if (res.status === "conflict") return "retry";
    if (res.reason === "adapter_lacks_strict_interface") return "legacy";
    return "retry";
  };

  const outcome = attemptClear(meta);
  if (outcome === "retry") {
    const fresh = ctx.session.getMeta();
    if (fresh?.designReview) {
      const second = attemptClear(fresh);
      if (second === "retry") {
        // Fail-closed honesty: a commit that cannot be confirmed leaves the
        // authorization in place and is audited — the user can retry quit.
        await safeWriteAuditLog("design_review_authorization_invalidate_failed", {
          pipelineId: fresh.pipelineId ?? "unknown",
          authorizationId,
          reason,
        }, "error");
        return;
      }
    }
  }
  if (outcome === "legacy") {
    ctx.session.updateMeta(clearPatch(meta));
  }

  await safeWriteAuditLog("design_review_authorization_invalidated", {
    pipelineId: meta.pipelineId ?? "unknown",
    stage: meta.currentStage ?? "unknown",
    authorizationId,
    phase,
    reason,
    // 193 Phase 3 (task 6): honest barrier bookkeeping for audits.
    recheck: opts?.leaveRecheck ? "armed" : "cleared",
  });
}

// ─── isTerminalCompleted ────────────────────────────────────────────────────

/**
 * Returns true when the pipeline has reached the completed terminal state.
 * Used as a central guard to protect completed pipelines from being overwritten
 * by abort/reset logic (e.g. session_shutdown quit/new, session_start stale recovery).
 *
 * @param meta - Current session metadata (may be undefined)
 * @returns true if currentStage === "completed"
 */
export function isTerminalCompleted(meta: SessionMeta | undefined): boolean {
  return meta?.currentStage === "completed";
}

// ─── formatAbortedNotifyText ────────────────────────────────────────────────

/**
 * Builds the user-visible notification text for an aborted pipeline.
 * Shared across markPipelineAborted (notify on transition), tool-guard
 * (frozen rejection reason for aborted state), and session-starter
 * (resume notify). Ensures text consistency across all abort-related outputs.
 *
 * @param currentStage - The stage at which the pipeline was aborted
 * @param reason - Machine-readable abort reason (e.g. "session_quit")
 * @param requirementDoc - Bound requirement doc path (or undefined)
 */
export function formatAbortedNotifyText(
  currentStage: string,
  reason: string,
  requirementDoc?: string,
): string {
  const docHint = requirementDoc ?? "<requirement-doc>";
  return `Pipeline aborted at "${currentStage}" (${reason}). Run /pipeline-start ${docHint} to resume.`;
}

// ─── markPipelineAborted ────────────────────────────────────────────────────

/**
 * Optional parameters for markPipelineAborted.
 * Phase 1 (171): C14-C16 frozen audit integrity.
 */
export interface MarkAbortedOpts {
  /** Trigger identity fields for audit (which session/event caused the abort) */
  trigger?: {
    sessionFile?: string;
    isSubagent?: boolean;
    eventReason?: string;
  };
  /** Pipeline config for nextStage computation (information field) */
  config?: PipelineConfig;
}

/**
 * Resets the pipeline flowState to "aborted" and writes an audit log.
 *
 * Shared by session_shutdown (on quit/new) and session_start (stale startup recovery)
 * to ensure flowState never remains "running" after the process exits or restarts.
 *
 * Convention: only mutates flowState and terminateReason; preserves pipelineId,
 * currentStage, summaries, domain, requirementDoc for audit and restart hint.
 *
 * Terminal guard: when the pipeline is already completed, this function skips
 * the flowState/terminateReason mutation and writes a skip audit instead,
 * preventing the completed terminal state from being overwritten.
 *
 * Phase 1 (171): Enriched audit with nextStage/nextAction/trigger fields.
 * On real transition (not idempotent skip or completed guard), emits ui.notify
 * with stage/reason/resume hint (C16).
 *
 * @param ctx - FlowStateCtx with session access
 * @param reason - Machine-readable abort reason (e.g. "session_quit", "stale_startup")
 * @param opts - Optional trigger identity and config for audit enrichment
 */
export async function markPipelineAborted(
  ctx: FlowStateCtx,
  reason: string,
  opts?: MarkAbortedOpts,
): Promise<void> {
  const meta = ctx.session.getMeta();

  // Terminal guard: completed pipelines must not be overwritten
  if (isTerminalCompleted(meta)) {
    await safeWriteAuditLog("pipeline_abort_skipped_completed", {
      pipelineId: meta?.pipelineId ?? "unknown",
      reason,
    });
    return;
  }

  // Phase 3 (170) ⑦: Idempotent abort — skip when already aborted with the same reason.
  // Eliminates duplicate audits from parent+child double-trigger and repeated quit events.
  if (meta && getFlowState(meta) === "aborted" && meta.terminateReason === reason) {
    await safeWriteAuditLog("pipeline_abort_skipped_idempotent", {
      pipelineId: meta.pipelineId ?? "unknown",
      reason,
    });
    return;
  }

  // Phase 1 (171): compute nextStage (information field, does NOT advance) and nextAction
  const stage = meta?.currentStage ?? "unknown";
  const nextStage = opts?.config?.stages[meta?.currentStage as PipelineStage]?.nextStage ?? null;
  const docHint = meta?.requirementDoc ?? "<requirement-doc>";
  const nextAction = `run /pipeline-start ${docHint} to resume at "${stage}"`;

  ctx.session.updateMeta({
    flowState: "aborted",
    terminateReason: reason,
    pendingSpawns: {},
  });

  // Enriched audit with full frozen-transition fields (C14-C15)
  const auditFields: Record<string, string> = {
    pipelineId: meta?.pipelineId ?? "unknown",
    stage,
    currentStage: stage,
    nextStage: nextStage ?? "null",
    nextAction,
    reason,
  };

  // 210 Phase 4: same run aggregate as pipeline_completed (requirement 5.5).
  // `meta` is the snapshot at abort time, so `finalStageStartedAt` is the
  // aborted stage's own entry clock; the completed guard / idempotent branches
  // above stay untouched.
  if (meta) {
    // 210 Phase 7: drain the in-process usage BEFORE the terminal aggregate so
    // `costUsdTotal` / `modelsByStage` include the final stage's usage. The
    // flush may have written meta — re-read it as the aggregate base.
    // 210 review issue 7: fail-open through the SHARED safe wrapper, which
    // records an `usage_flush_error` audit instead of swallowing the throw.
    await flushUsageToMetaSafely(ctx.session, meta.pipelineId, stage);
    const freshMeta = (ctx.session.getMeta() as SessionMeta | undefined) ?? meta;
    // 210 review issue 9: config enables the canonical plan-doc resolution
    // (requirement 5.5) inside the aggregate.
    const aggregate = await collectRunAggregate(freshMeta, stage as PipelineStage, meta.stageStartTime ?? 0, opts?.config);
    Object.assign(auditFields, aggregate);
  }

  // Trigger identity (only include when present — fail-open)
  if (opts?.trigger) {
    if (opts.trigger.sessionFile) auditFields.triggerSessionFile = opts.trigger.sessionFile;
    if (opts.trigger.isSubagent !== undefined) auditFields.triggerIsSubagent = String(opts.trigger.isSubagent);
    if (opts.trigger.eventReason) auditFields.triggerEventReason = opts.trigger.eventReason;
  }

  await safeWriteAuditLog("pipeline_session_aborted", auditFields);

  // 210 Phase 1: the chain converged to abort — a pending decision-wait
  // deadline (policy enabled) must never fire against an aborted pipeline.
  if (meta?.pipelineId) clearDecisionDeadline(meta.pipelineId);
  // 210 Phase 2: terminal state — a stage clock must never fire after abort
  // (the guard in the timeout handler would drop it anyway; clear for hygiene).
  clearStageWatchdog(meta?.pipelineId);

  // Phase 1 (171) C16: notify user on real abort transition (not skip/guard)
  const notifyText = formatAbortedNotifyText(stage, reason, meta?.requirementDoc);
  ctx.ui?.notify?.(notifyText);
}

// ─── formatFrozenReason ──────────────────────────────────────────────────────

/**
 * Formats a human-readable frozen reason string from SessionMeta.
 * Combines blockedReason/terminateReason with the first 2 verifyFailures
 * (formatted as "[ruleType] detail") for diagnostic context.
 *
 * Truncates to maxLen characters and appends "…" when exceeded.
 *
 * @param meta - Current session metadata
 * @param maxLen - Maximum output length (default 200)
 * @returns Formatted reason string
 */
export function formatFrozenReason(meta: SessionMeta, maxLen = 200): string {
  const baseReason = meta.blockedReason ?? meta.terminateReason ?? "unknown";

  const failures = meta.verifyFailures ?? [];
  const failureParts: string[] = [];
  for (let i = 0; i < Math.min(failures.length, 2); i++) {
    const f = failures[i];
    failureParts.push(`[${f.ruleType}] ${f.detail}`);
  }

  let result = baseReason;
  if (failureParts.length > 0) {
    result = `${baseReason} (${failureParts.join("; ")})`;
  }

  if (result.length > maxLen) {
    // Respect maxLen as hard upper bound: slice to (maxLen-1) + "…" gives total = maxLen.
    // Use Array.from to avoid splitting multi-byte characters.
    const chars = Array.from(result);
    result = chars.slice(0, maxLen - 1).join("") + "…";
  }

  return result;
}

// ─── inferResumeStage (Phase 3 / 173 C9) ────────────────────────────────────

/**
 * Infers the most likely resume stage from frozen pipeline metadata.
 *
 * Inference chain (first match wins):
 * 1. currentStage (if awaiting_human → use previousStage) — basis: "currentStage"
 * 2. stageVisitOrder last entry — basis: "stageVisitOrder"
 * 3. Highest valid summary's nextStage (via config chain) — basis: "summaries"
 * 4. null (no inference possible — caller should prompt user) — basis: "none"
 *
 * @param meta - Current session metadata
 * @param config - Pipeline configuration for stage chain lookup
 * @returns Object with inferred stage (or null) and the inference basis
 */
export function inferResumeStage(
  meta: SessionMeta,
  config: PipelineConfig,
): { stage: PipelineStage | null; basis: string } {
  // 1. currentStage (awaiting_human → previousStage)
  if (meta.currentStage === "awaiting_human" && meta.previousStage) {
    return { stage: meta.previousStage, basis: "currentStage" };
  }
  if (meta.currentStage && meta.currentStage !== "awaiting_human" && meta.currentStage !== "completed") {
    return { stage: meta.currentStage, basis: "currentStage" };
  }

  // 2. stageVisitOrder last entry
  if (meta.stageVisitOrder && meta.stageVisitOrder.length > 0) {
    const last = meta.stageVisitOrder[meta.stageVisitOrder.length - 1];
    if (last && last !== "completed") {
      return { stage: last, basis: "stageVisitOrder" };
    }
  }

  // 3. Highest valid summary's nextStage
  const stageOrder = CANONICAL_STAGE_ORDER;
  let highestValidIdx = -1;
  let highestValidStage: PipelineStage | null = null;
  for (const [stageName, summary] of Object.entries(meta.summaries)) {
    if (summary.status === "valid") {
      const idx = stageOrder.indexOf(stageName);
      if (idx > highestValidIdx) {
        highestValidIdx = idx;
        highestValidStage = stageName as PipelineStage;
      }
    }
  }
  if (highestValidStage && config.stages[highestValidStage]?.nextStage) {
    return { stage: config.stages[highestValidStage].nextStage, basis: "summaries" };
  }

  // 4. No inference possible
  return { stage: null, basis: "none" };
}

// ─── promptDecisionMenu ─────────────────────────────────────────────────────

/**
 * Prompts the user with the decision menu via TUI select.
 * Extracted from freezeAndPrompt so it can be reused by agent-settled
 * for re-prompting while the pipeline is already frozen (168 Phase 2).
 *
 * Behavior:
 * - Builds decision menu via buildDecisionMenu
 * - If UI available → shows select → executeDecision on choice / audit + notify on Esc
 * - If no UI → notify with frozen reason
 * - If aborted → no prompt
 *
 * @param ctx - FlowStateCtx with session and optional UI
 * @param meta - Current SessionMeta snapshot
 * @param config - PipelineConfig for stage lookups
 * @param opts - Optional overrides (ui for external callers)
 */
/**
 * Formats a hint message directing the user to the /pipeline-resume command
 * for opening the decision menu or bypassing it with --force-resume.
 * Single source for all consumers: frozen notify, prompt-injector, and pipeline_blocked audit.
 *
 * @returns Human-readable hint string
 */
export function formatDecisionMenuHint(): string {
  return "Run /pipeline-resume to open the decision menu, or /pipeline-resume --force-resume to resume directly.";
}

// (208: PromptDecisionOutcome type moved to decision-menu-runtime.ts and
// re-exported near the imports above — no inline definition here anymore.)

/**
 * 208 (J1/J3): collect an absolute loop budget from the host input dialog.
 * Cancel → cancelled (respect Esc, never retried); invalid → invalid (retried
 * by the caller as `interrupted`); throw → error (no retry, capability drops).
 *
 * Discretionary resolution (Design_Review_1 #5): an EMPTY input string is
 * treated as a cancel (per requirement J1), not as an invalid value.
 */
async function promptBudgetValue(
  ui: NonNullable<FlowStateCtx["ui"]>,
  meta: SessionMeta,
  config: PipelineConfig,
): Promise<BudgetInputResult> {
  if (typeof ui.input !== "function") return { kind: "unavailable" };
  const current = meta.loopCycleCount ?? 0;
  const configured = effectiveMax(meta, config);
  try {
    const raw = await ui.input(
      `Set loop budget (current cycle ${current}, configured max ${configured}; enter an absolute value > ${current}):`,
    );
    if (raw === undefined || raw.trim().length === 0) return { kind: "cancelled" };
    const parsed = Number(raw.trim());
    const verdict = validateBudgetValue(parsed, current);
    if (!verdict.ok) return { kind: "invalid", reason: verdict.message };
    return { kind: "value", value: parsed };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    await safeWriteAuditLog(
      "pipeline_decision_error",
      { pipelineId: meta.pipelineId, stage: meta.currentStage, context: "input", error: reason },
      "error",
    );
    return { kind: "error", reason };
  }
}

/** Result of one host-input dialog collection for `set_budget`. */
type BudgetInputResult =
  | { kind: "value"; value: number }
  | { kind: "cancelled" }
  | { kind: "invalid"; reason: string }
  | { kind: "unavailable" }
  | { kind: "error"; reason: string };

/**
 * Phase 3 (173) C9: Secondary stage-selection menu helper (208 detailed form).
 *
 * Extracted so that shortcut/start/replay/re-popup entries can bypass the
 * first-level 6-item menu when the user's intent is already "choose stage"
 * (e.g. shortcut → Choose stage… should go straight to the stage list
 * instead of re-prompting the entire first-level menu).
 *
 * 208 (F1/F2): returns a full {@link MenuAttemptDetail} instead of a bare
 * outcome — `interrupted` carries `interruptedStage: "secondary"`, a missed
 * target stage carries `failureReason: "stage_not_found"`, and the
 * `executeDecision` success flag is propagated as `applied`.
 */
async function promptStageSelectionDetailed(
  ctx: FlowStateCtx,
  meta: SessionMeta,
  config: PipelineConfig,
  opts: {
    ui: NonNullable<FlowStateCtx["ui"]>;
    source: string;
    tuiEnabled: boolean;
    /** Phase 0 (182): forwarded to executeDecision for choose_stage aftermath. */
    onStageChanged?: (freshMeta: SessionMeta) => Promise<void>;
    /** Phase 5 (195): forwarded to executeDecision (208 F3: no longer dropped). */
    budgetValue?: number;
    /** 208 G5: presentation attempt index for the `decision_menu_presented` audit. */
    attempt?: number;
    /**
     * 208: command entries pass `false` — they own the single user-facing
     * message, so the runtime must not notify on Esc/cancel.
     */
    notifyOnCancel?: boolean;
  },
): Promise<MenuAttemptDetail> {
  const { ui, source, tuiEnabled } = opts;
  const inferenceResult = inferResumeStage(meta, config);
  const inferred = inferenceResult.stage;
  const inferenceBasis = inferenceResult.basis;
  // Phase 0 (182) R-c: when frozen at fix, filter out "completed" from the
  // secondary stage menu — fix must route through review before reaching terminal.
  // awaiting_human is not in the list by default (existing behavior at line 838).
  const baseChoices: PipelineStage[] = ["clarify", "plan", "develop", "review", "fix", "completed"];
  const stageChoices: PipelineStage[] = meta.currentStage === "fix"
    ? baseChoices.filter(s => s !== "completed")
    : baseChoices;
  // Also filter inferred default if it happens to be completed while at fix
  const effectiveInferred = (meta.currentStage === "fix" && inferred === "completed") ? null : inferred;

  // Build secondary menu items with inferred stage first (if available)
  const menuItems: string[] = [];
  const orderedChoices: PipelineStage[] = [];
  if (effectiveInferred) {
    menuItems.push(`${effectiveInferred} (default)`);
    orderedChoices.push(effectiveInferred);
  }
  for (const s of stageChoices) {
    if (s !== effectiveInferred) {
      menuItems.push(s);
      orderedChoices.push(s);
    }
  }

  // 208 G5: the secondary dialog counts as a real presentation — write the
  // audit BEFORE `ui.select` so secondary appearances pair with retry events.
  // Direct retry entries (directStageSelect, e.g. post-secondary interrupt)
  // hit this write on their first call (menuKind is "secondary" there too).
  await safeWriteAuditLog("decision_menu_presented", {
    pipelineId: meta.pipelineId,
    stage: meta.currentStage,
    source,
    attempt: String(opts.attempt ?? 1),
    blockedReason: meta.blockedReason ?? "unknown",
    menuSize: String(menuItems.length),
    menuKind: "secondary",
  });

  const attemptAt = Date.now();
  const stageSelection = await ui.select!(
    effectiveInferred
      ? `Choose stage to resume from (inferred: ${effectiveInferred}):`
      : "Choose stage to resume from (cannot infer — select manually):",
    menuItems,
  );

  if (stageSelection === undefined) {
    // Phase 3 (173) §3.2 + 172-G5 precedent: distinguish streaming dismiss (<1500ms)
    // from real user Esc. Fast dismiss = system interrupt → return "interrupted" so
    // the scheduler arms a directly targeted secondary retry. Slow dismiss = user Esc
    // → audit cancelled and return "cancelled".
    const elapsed = Date.now() - attemptAt;
    if (elapsed < DECISION_DISMISS_INTERRUPT_MS) {
      await safeWriteAuditLog("pipeline_decision_interrupted", {
        pipelineId: meta.pipelineId,
        stage: meta.currentStage,
        elapsedMs: String(elapsed),
        context: "choose_stage_secondary",
      });
      return { outcome: "interrupted", applied: false, interruptedStage: "secondary" };
    }

    // User pressed Esc in secondary menu: audit + notify, consistent with primary Esc path.
    clearDecisionTimer(meta.pipelineId);
    await safeWriteAuditLog("pipeline_decision_cancelled", {
      pipelineId: meta.pipelineId,
      stage: meta.currentStage,
      context: "choose_stage_secondary",
    });
    if (tuiEnabled && opts.notifyOnCancel !== false) {
      ui.notify?.(
        `Pipeline frozen: ${formatFrozenReason(meta)}. ${formatDecisionMenuHint()}`,
      );
    }
    return { outcome: "cancelled", applied: false };
  }

  // Find the selected stage
  const selectedIdx = menuItems.indexOf(stageSelection);
  const targetStage = orderedChoices[selectedIdx];
  if (!targetStage) {
    // 208 (F4): a picked label that resolves to no stage is a real failure —
    // surface it instead of silently reporting "decided".
    const message = `Selected stage not found: ${stageSelection}`;
    ui.notify?.(message);
    return {
      outcome: "decided",
      applied: false,
      decision: "choose_stage",
      message,
      failureReason: "stage_not_found",
    };
  }
  const res = await executeDecision(ctx, meta, "choose_stage", config, {
    source,
    targetStage,
    basis: inferenceBasis,
    onStageChanged: opts.onStageChanged,
    budgetValue: opts.budgetValue,
    // 210 review issue 6: the secondary stage picker is a menu presentation,
    // so its `pipeline_decision` row carries the same attribution as the
    // primary menu path (`trigger=menu`, default `decisionSource=human`).
    trigger: "menu",
  });
  if (res.success) {
    return { outcome: "decided", applied: true, decision: "choose_stage", message: res.message };
  }
  return {
    outcome: "decided",
    applied: false,
    decision: "choose_stage",
    message: res.message,
    failureReason: "guard_rejected",
  };
}

/**
 * 208: single presentation implementation. Keeps the legacy
 * `promptDecisionMenu` behaviour and adds outcome/attribution detail:
 * - unavailable reasons (`aborted` / `child_session` / `no_ui` / `select_error`)
 * - `applied` propagation from `executeDecision` (F1/F2)
 * - capability-aware menu composition (no `ui.input` → no `set_budget` item)
 * - `decision_menu_presented` audit before every `ui.select` (G5)
 * - `notifyOnUnavailable: false` suppresses the no-UI notify (commands own the message)
 */
async function presentDecisionMenuCore(
  ctx: FlowStateCtx,
  meta: SessionMeta,
  config: PipelineConfig,
  opts: EnsureDecisionMenuOpts & { ui?: FlowStateCtx["ui"] },
  attempt: number,
): Promise<MenuAttemptDetail> {
  const ui = opts.ui ?? ctx.ui;
  const tuiEnabled = config.output?.pipelineStage !== false;
  const source = opts.source ?? "menu";

  // 208: capability-aware menu build — `set_budget` disappears when the host
  // has no usable `ui.input` (or the capability was dropped after a thrown dialog).
  const capabilities: DecisionMenuCapabilities = {
    input: typeof ui?.input === "function" && !isInputUnavailable(meta.pipelineId),
  };
  const menu = buildDecisionMenu(meta, meta.blockedReason, config, capabilities);

  if (!menu) {
    // aborted → do not prompt
    // Phase 6 (195) Task 4: audit no-menu exit for aborted state
    await safeWriteAuditLog("pipeline_decision_interrupted", {
      pipelineId: meta.pipelineId,
      stage: meta.currentStage,
      context: "aborted",
    });
    return { outcome: "no-menu", applied: false, unavailableReason: "aborted" };
  }

  // Phase 1 (173) C7: Owner-only menu gate.
  // Child sessions must not present the decision menu — the owner side is
  // responsible for rendering (via settle re-popup, shortcut, replay, or start).
  // Detection degradation: missing _ctx/sessionManager → treat as owner (conservative).
  try {
    const { isChild } = detectSessionRole(buildRoleCtxForGate(ctx));
    if (isChild) {
      await safeWriteAuditLog("pipeline_menu_suppressed_child", {
        pipelineId: meta.pipelineId,
        stage: meta.currentStage,
        ...(opts.source ? { source: opts.source } : {}),
      });
      return { outcome: "no-menu", applied: false, unavailableReason: "child_session" };
    }
  } catch {
    // Fail-open: role detection error → treat as owner (conservative, same as session-role.ts:14-15)
  }

  // Phase 6 (195): Owner session checks for pending escalation from child (15-B/C)
  // If menuEscalationPending is true, clear it and proceed to show menu (one-time)
  // Moved after !menu and child session gates: aborted and child sessions must not consume the flag
  if (meta.menuEscalationPending) {
    ctx.session.updateMeta({ menuEscalationPending: false });
    await safeWriteAuditLog("menu_escalation_consumed", {
      pipelineId: meta.pipelineId,
      stage: meta.currentStage,
    });
  }

  // 217 P4 (T2.2): the "may this session open a menu" judgment now reads the
  // HOST-DECLARED capability first (declare-vs-infer unification). A declared
  // `false` WINS over a present `ui.select`; a declared `true` host still needs
  // a real select control (213 D18: a host may declare a UI without a select).
  // `select` locals keep the type narrowing the old truthy check provided
  // (menuCapable already requires a real select — the conjunction is
  // unreachable with a missing select).
  const select = ui?.select;
  const declared = resolveDeclaredHasUI({ hasUI: ctx.hasUI });
  const menuCapable = declared !== false && typeof select === "function";
  // The truthy `ui?.select` check (not a bare `menuCapable`) preserves the
  // engine's non-null narrowing of `ui`/`select` inside the branch — identical
  // predicate, pre-217 body untouched.
  if (menuCapable && ui?.select) {
    try {
      // Phase 3 (173) C9 fix (review round 2): directStageSelect bypasses the
      // first-level 6-item menu and goes straight to the secondary stage list.
      // Used by shortcut routing and post-secondary-interrupt retries (208 G5).
      if (opts.directStageSelect) {
        const freshMeta = ctx.session.getMeta() ?? meta;
        return await promptStageSelectionDetailed(ctx, freshMeta, config, {
          ui,
          source,
          tuiEnabled,
          onStageChanged: opts.onStageChanged,
          budgetValue: opts.budgetValue,
          attempt,
          notifyOnCancel: opts.notifyOnCancel,
        });
      }

      const reason = meta.blockedReason ?? meta.terminateReason ?? "unknown";
      // 208 G5: audit BEFORE the real `ui.select` so primary appearances pair
      // with `decision_menu_retry_*` sequences.
      await safeWriteAuditLog("decision_menu_presented", {
        pipelineId: meta.pipelineId,
        stage: meta.currentStage,
        source,
        attempt: String(attempt),
        blockedReason: reason,
        menuSize: String(menu.length),
        menuKind: "primary",
      });
      // 210 Phase 2 (requirement 5.4 whitelist): presenting the menu is itself a
      // stage event. No-op while the clocks are not armed (they are cleared by
      // the fired handler / a frozen re-arm), so a disabled watchdog pays
      // nothing beyond one map lookup.
      touchStageProgress(meta.pipelineId, "menu");
      const attemptAt = Date.now();
      const selection = await ui.select(
        `Pipeline blocked: ${reason}. Choose an action:`,
        menu,
      );

      if (selection === undefined) {
        const elapsed = Date.now() - attemptAt;

        // Phase 6 (172) G5: interrupt detection — if select resolved very quickly,
        // it was likely dismissed by streaming output (system interrupt), not user Esc.
        if (elapsed < DECISION_DISMISS_INTERRUPT_MS) {
          await safeWriteAuditLog("pipeline_decision_interrupted", {
            pipelineId: meta.pipelineId,
            stage: meta.currentStage,
            elapsedMs: String(elapsed),
          });
          return { outcome: "interrupted", applied: false, interruptedStage: "primary" };
        }

        // User pressed Esc — keep blocked, notify with reason
        // Fix: Esc (active cancel) stops the retry scheduler per plan P6 task 2.
        clearDecisionTimer(meta.pipelineId);
        await safeWriteAuditLog("pipeline_decision_cancelled", {
          pipelineId: meta.pipelineId,
          stage: meta.currentStage,
        });

        if (tuiEnabled && opts.notifyOnCancel !== false) {
          const freshMeta = ctx.session.getMeta() ?? meta;
          ui.notify?.(
            `Pipeline frozen: ${formatFrozenReason(freshMeta)}. ${formatDecisionMenuHint()}`,
          );
        }
        return { outcome: "cancelled", applied: false };
      }

      // 210 Phase 2: a human answer is progress too — the arm hooks of the
      // resulting decision branch own the clocks afterwards.
      touchStageProgress(meta.pipelineId, "menu");

      const decision = labelToDecision(selection);
      if (decision) {
        // 210 Phase 1 (B-2 stale-state guard): re-read the authoritative meta
        // BEFORE applying any human option. If the pipelineId changed
        // (restart race) or the pipeline is no longer a frozen decision point
        // (policy applied / aborted while the dialog was open), bail out with
        // ZERO side effects — no updateMeta, no spawn, no marker.
        const guardMeta = (ctx.session.getMeta() as SessionMeta | undefined) ?? meta;
        const guardStale =
          guardMeta.pipelineId !== meta.pipelineId || !isDecisionPending(guardMeta);
        if (guardStale) {
          await safeWriteAuditLog("decision_menu_stale_selection", {
            pipelineId: meta.pipelineId,
            stage: meta.currentStage,
            decision,
            failureReason: "stale_state",
          }, "warn");
          return { outcome: "no-menu", applied: false, unavailableReason: "stale_pipeline", failureReason: "stale_state" };
        }

        // Re-read meta after potential UI delay
        const freshMeta = guardMeta;

        // Phase 3 (173) C9: choose_stage → secondary menu (via shared helper)
        if (decision === "choose_stage") {
          return await promptStageSelectionDetailed(ctx, freshMeta, config, {
            ui,
            source,
            tuiEnabled,
            onStageChanged: opts.onStageChanged,
            budgetValue: opts.budgetValue,
            attempt,
            notifyOnCancel: opts.notifyOnCancel,
          });
        }

        // 208 (J1/J3): set_budget collects the absolute value through `ui.input`.
        if (decision === "set_budget") {
          // 219 Phase 3 (G6): auto mode never extends a budget interactively —
          // there is no human to type a value. Return the cancel-equivalent
          // shape (the pipeline stays frozen) and record the answer.
          if (isAutoJobActive()) {
            await auditAutoDecision(config, {
              gate: "set_budget",
              decision: "block",
              reason: "auto_mode_no_interactive_budget",
            });
            return { outcome: "cancelled", applied: false, decision };
          }
          const input = await promptBudgetValue(ui, freshMeta, config);
          if (input.kind === "cancelled") {
            // 208: same cancel semantics as Esc — keep frozen and (unless the
            // command owns the message) tell the user why nothing changed.
            if (tuiEnabled && opts.notifyOnCancel !== false) {
              ui.notify?.(
                `Pipeline frozen: ${formatFrozenReason(freshMeta)}. ${formatDecisionMenuHint()}`,
              );
            }
            return { outcome: "cancelled", applied: false, decision };
          }
          if (input.kind === "unavailable") {
            markInputUnavailable(meta.pipelineId);
            return { outcome: "interrupted", applied: false, decision, message: "ui.input unavailable" };
          }
          if (input.kind === "invalid") {
            // Retryable invalid input: notify the concrete legality failure and
            // let the scheduler re-prompt. Not audited (input_invalid is
            // deliberately absent from the audit code table).
            ui.notify?.(input.reason);
            return {
              outcome: "interrupted",
              applied: false,
              decision,
              message: input.reason,
              failureReason: "input_invalid",
            };
          }
          if (input.kind === "error") {
            // Non-recoverable: the input dialog itself threw — drop capability
            // and stop retrying for this presentation chain (J3/D2).
            markInputUnavailable(meta.pipelineId);
            ui.notify?.(input.reason);
            return {
              outcome: "decided",
              applied: false,
              decision,
              retryable: false,
              message: input.reason,
              failureReason: "input_error",
            };
          }
          // 210 review issue 6: human menu selections are attributed explicitly —
          // `decisionSource` normalizes to "human" inside executeDecision, the
          // trigger names the channel that collected the choice.
          const res = await executeDecision(ctx, freshMeta, decision, config, {
            source,
            budgetValue: input.value,
            trigger: "menu",
          });
          if (res.success) {
            return { outcome: "decided", applied: true, decision, message: res.message };
          }
          return {
            outcome: "decided",
            applied: false,
            decision,
            message: res.message,
            failureReason: "guard_rejected",
          };
        }

        // 208 (F2): propagate the actual application result — "user picked" no
        // longer implies "state changed".
        // 210 review issue 6: human menu selection — attributed via the
        // normalized `decisionSource` inside executeDecision + trigger channel.
        const res = await executeDecision(ctx, freshMeta, decision, config, { source, trigger: "menu" });
        if (res.success) {
          return { outcome: "decided", applied: true, decision, message: res.message };
        }
        return {
          outcome: "decided",
          applied: false,
          decision,
          message: res.message,
          failureReason: "guard_rejected",
        };
      }

      // 208 (F4): unknown labels were previously swallowed as decided.
      const message = `Unrecognized menu option: ${selection}`;
      ui.notify?.(message);
      return {
        outcome: "decided",
        applied: false,
        message,
        failureReason: "unknown_option",
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      await safeWriteAuditLog("pipeline_decision_error", {
        pipelineId: meta.pipelineId,
        stage: meta.currentStage,
        error: errMsg,
      }, "error");
      // 208: the interrupted audit gains a machine-readable context so the
      // no-menu event can be attributed (select/execute threw).
      await safeWriteAuditLog("pipeline_decision_interrupted", {
        pipelineId: meta.pipelineId,
        stage: meta.currentStage,
        context: "select_error",
        error: errMsg,
      });
      return { outcome: "no-menu", applied: false, unavailableReason: "select_error" };
    }
  } else {
    // 217 P4 (T2.2): the host DECLARED no interactive UI — the suppression is
    // made visible instead of silently indistinguishable from "select absent".
    if (declared === false) {
      await safeWriteAuditLog("decision_menu_suppressed_declared_no_ui", {
        pipelineId: meta.pipelineId,
        stage: meta.currentStage,
        source,
      });
      if (tuiEnabled && opts.notifyOnUnavailable !== false) {
        const frozenMeta = ctx.session.getMeta() ?? meta;
        ui?.notify?.(
          `Pipeline frozen: ${formatFrozenReason(frozenMeta)} ${formatDecisionMenuHint()}`,
        );
      }
      // Same `unavailableReason` literal as the legacy branch — the difference
      // lives in the audit event name only (frozen plan constraint).
      return { outcome: "no-menu", applied: false, unavailableReason: "no_ui" };
    }
    // No UI available — notify via available channel (gated by pipelineStage).
    // 208: command entries pass `notifyOnUnavailable: false` and own the single
    // user-facing message.
    if (tuiEnabled && opts.notifyOnUnavailable !== false) {
      const frozenMeta = ctx.session.getMeta() ?? meta;
      ui?.notify?.(
        `Pipeline frozen: ${formatFrozenReason(frozenMeta)} ${formatDecisionMenuHint()}`,
      );
    }
    // Phase 6 (195) Task 4: audit no-menu exit for no-UI scenario
    await safeWriteAuditLog("pipeline_decision_interrupted", {
      pipelineId: meta.pipelineId,
      stage: meta.currentStage,
      context: "no_ui",
    });
    return { outcome: "no-menu", applied: false, unavailableReason: "no_ui" };
  }
}

/**
 * 208: the original `promptDecisionMenu` entry keeps its legacy signature and
 * `PromptDecisionOutcome` return type (all existing call sites/tests intact),
 * while the audit-attributed detailed result is routed through
 * {@link presentDecisionMenuCore} plus the `decision_not_applied` audit.
 */
export async function promptDecisionMenu(
  ctx: FlowStateCtx,
  meta: SessionMeta,
  config: PipelineConfig,
  opts?: {
    ui?: FlowStateCtx["ui"];
    source?: string;
    directStageSelect?: boolean;
    /** Phase 0 (182): forwarded to executeDecision via promptStageSelection for choose_stage aftermath. */
    onStageChanged?: (freshMeta: SessionMeta) => Promise<void>;
    /** Phase 5 (195): Budget value for set_budget decision (new maxLoopCycles absolute value) */
    budgetValue?: number;
  },
): Promise<PromptDecisionOutcome> {
  return (await promptDecisionMenuDetailed(ctx, meta, config, opts ?? {}, 1)).outcome;
}

/**
 * 208: detailed presentation core. Writes the `decision_not_applied` audit
 * for every `decided && !applied` result (cancelled / interrupted / no-menu
 * are deliberately NOT audited as failures).
 */
export async function promptDecisionMenuDetailed(
  ctx: FlowStateCtx,
  meta: SessionMeta,
  config: PipelineConfig,
  opts: EnsureDecisionMenuOpts & { ui?: FlowStateCtx["ui"] } = {},
  attempt = 1,
): Promise<MenuAttemptDetail> {
  const detail = await presentDecisionMenuCore(ctx, meta, config, opts, attempt);
  if (detail.outcome === "decided" && detail.applied === false) {
    await safeWriteAuditLog("decision_not_applied", {
      pipelineId: meta.pipelineId,
      stage: meta.currentStage,
      decision: detail.decision ?? "unknown",
      source: opts.source ?? "menu",
      attempt: String(attempt),
      reason: detail.failureReason ?? "guard_rejected",
      ...(detail.message !== undefined ? { message: detail.message } : {}),
    });
  }
  return detail;
}

// ─── 208 Phase 1: ensureDecisionMenu binding + legacy scheduler wrapper ──────

// Explicit imports create LOCAL bindings: `export { … } from "…"` alone would
// not make these names visible inside this module (used below by the legacy
// wrapper and the re-export surface).
import {
  runDecisionMenu,
  scheduleMenuRetry,
  clearDecisionTimer,
  clearAllDecisionTimers,
  __decisionTimerCount,
  __hasDecisionTimer,
} from "./decision-menu-runtime";

// Re-export the runtime surface (callers keep importing from flow-state).
export {
  clearDecisionTimer,
  clearAllDecisionTimers,
  __decisionTimerCount,
  __hasDecisionTimer,
};

/** 208: runtime deps closure — the presentation implementation stays local. */
function buildDeps(
  ctx: FlowStateCtx,
  config: PipelineConfig,
): DecisionMenuRuntimeDeps {
  return {
    readMeta: () => ctx.session.getMeta() as SessionMeta | undefined,
    isFrozen,
    present: (live, presentOpts, attempt) =>
      promptDecisionMenuDetailed(ctx, live, config, presentOpts, attempt),
    // 210 Phase 1: decision-wait deadline convergence (B-3).
    // Triple guards: meta presence, pipelineId consistency, still a frozen
    // decision point (aborted counts as resolved — see isDecisionPending).
    onDecisionDeadline: async (pipelineId) => {
      const fresh = ctx.session.getMeta() as SessionMeta | undefined;
      if (!fresh || fresh.pipelineId !== pipelineId) return;
      if (!isDecisionPending(fresh)) return; // already resolved/aborted
      const reason = fresh.blockedReason ?? "unknown";
      try {
        const result = await tryApplyPolicy(ctx, fresh, config, reason, "timeout");
        if (result.applied) return;
        // Miss (no rule) or B-3 rejection: single-shot convergence to abort.
        await markPipelineAborted(
          ctx,
          result.rejected ? "policy_decision_rejected" : "decision_unresolved_timeout",
          { config },
        );
      } catch (err) {
        // Fail-open with error audit: a broken provider closure must never
        // leave the pipeline frozen-but-unobserved.
        const errMsg = err instanceof Error ? err.message : String(err);
        await safeWriteAuditLog("decision_deadline_error", {
          pipelineId,
          stage: fresh.currentStage,
          reason,
          error: errMsg,
        }, "error");
      }
    },
  };
}

/** 208: single entry for every decision-menu presentation. */
export async function ensureDecisionMenu(
  ctx: FlowStateCtx,
  meta: SessionMeta,
  config: PipelineConfig,
  opts: EnsureDecisionMenuOpts = {},
): Promise<EnsureDecisionMenuResult> {
  return runDecisionMenu(buildDeps(ctx, config), meta.pipelineId, opts);
}

/**
 * Legacy signature preserved (tests + `freezeAndPrompt` extras): arms a
 * direct backoff retry without an immediate presentation.
 */
export function scheduleDecisionRetry(
  ctx: FlowStateCtx,
  meta: SessionMeta,
  config: PipelineConfig,
  attempt: number = 1,
  opts?: {
    /** Phase 0 (182): forwarded to the presentation for choose_stage aftermath. */
    onStageChanged?: (freshMeta: SessionMeta) => Promise<void>;
    /** Phase 5 (195) / 208 F3: budget value survives the retry (was dropped before). */
    budgetValue?: number;
  },
): void {
  scheduleMenuRetry(buildDeps(ctx, config), meta.pipelineId, attempt, {
    onStageChanged: opts?.onStageChanged,
    budgetValue: opts?.budgetValue,
  });
}

// ─── freezeAndPrompt ────────────────────────────────────────────────────────

/**
 * Phase 1 (173) C7: Detects the session role for freeze-time attribution.
 * Child sessions still freeze (the blocked state is a fact) but do NOT
 * present the menu or schedule retries — the owner side is responsible
 * for rendering the decision menu (via settle re-popup, shortcut, replay,
 * or /pipeline-start). Degradation: missing _ctx or detection error → owner.
 *
 * 216 P3 (review R6-7): EXPORTED — `stage-exit-refusal` reuses this single
 * role judgement (same fallback semantics) instead of a second degraded copy.
 */
export function detectHostRole(ctx: FlowStateCtx): "owner" | "child" {
  try {
    const { isChild } = detectSessionRole(buildRoleCtxForGate(ctx));
    return isChild ? "child" : "owner";
  } catch {
    // Fail-open: role detection error → treat as owner (conservative)
    return "owner";
  }
}

/**
 * Phase 6 (195) + 218 Phase 3 (T3.1, Q11-B): arms the child-side escalation.
 * Flags the owner via `menuEscalationPending`, writes the
 * `menu_escalation_armed` audit, then — as the ONLY trusted channel — delivers
 * the wake DIRECTLY through the deduped owner-wake entry (the 217 registry
 * resolves the owner handle from a child session; cross-session `pi.events`
 * may be a separate bus for the child, 4.6-1). The broadcast stays for
 * in-process observers but is NOT a delivery dependency. Wake ≠ popup: the
 * decision menu remains the single popup entry (owner consumes
 * `menuEscalationPending` at end of turn). Fail-safe: broadcast never throws.
 */
async function armChildEscalation(
  ctx: FlowStateCtx,
  meta: SessionMeta,
  reason: string,
): Promise<void> {
  ctx.session.updateMeta({ menuEscalationPending: true });
  await safeWriteAuditLog("menu_escalation_armed", {
    pipelineId: meta.pipelineId,
    stage: meta.currentStage,
    reason,
  });

  // 218 Q11-B: direct in-process delivery is the ONLY trusted channel.
  // NOTE: no `fallback` argument here — the fallback sender belongs to the
  // CALLING session, and a child falling back would wake ITSELF (217 incident).
  // Delivery failure stays retryable via the settle menu / owner self-heal.
  const wake = deliverOwnerWakeOnce(
    ctx.session,
    meta,
    `Pipeline blocked (${reason}) at stage "${meta.currentStage}". The decision menu will appear when this turn ends.`,
    "blocked_escalation",
  );
  if (wake.deduped) {
    // The wake was already delivered this owner turn — the deduped entry
    // itself audited `owner_wake_deduped` (owner-wake-dedupe.ts); no second
    // stamp for the same event.
  } else if (wake.outcome.delivered) {
    // 218 T3.1: `owner_wake_escalation` semantics = DIRECT DELIVERY SUCCEEDED
    // (was: "the observer received the broadcast"). Fields per plan.
    await safeWriteAuditLog("owner_wake_escalation", {
      pipelineId: meta.pipelineId ?? "",
      stage: meta.currentStage,
      reason,
      delivered: "true",
      via: wake.outcome.via,
      targetSessionFile: wake.outcome.targetSessionFile ?? "",
      actualSessionFile: wake.outcome.actualSessionFile ?? "",
    });
  } else {
    // Not delivered — keep the EXISTING event name (no new vocabulary), the
    // persistent-undeliverable signal stays `owner_wake_undeliverable`.
    await safeWriteAuditLog("owner_wake_escalation_skipped", {
      pipelineId: meta.pipelineId ?? "",
      stage: meta.currentStage,
      reason: "delivery_failed",
      detail: wake.outcome.reason ?? "",
    });
  }

  // Kept for in-process observers (owner-escalation listener on the same
  // bus); NOT a dependency — the direct delivery above already ran.
  const escalationPayload: EscalationPayload = {
    pipelineId: meta.pipelineId,
    stage: meta.currentStage,
    reason,
    at: Date.now(),
  };
  broadcastEscalation(ctx.pi, escalationPayload);
  await safeWriteAuditLog("menu_escalation_broadcast", {
    pipelineId: meta.pipelineId,
    stage: meta.currentStage,
    reason,
  });
}

/**
 * Audit `pipeline_blocked` (warn level).
 * Phase 1 (171) C14: enriched with nextStage (information field) and nextAction.
 * Phase 1 (173) C7: hostRole field for attribution (owner vs child).
 * Phase 0 (195_Bug): blockedNextStage is display-only — it never influences
 * stage transitions (flowState=blocked is the single source of truth).
 */
function writePipelineBlockedAudit(
  meta: SessionMeta,
  reason: string,
  config: PipelineConfig,
  hostRole: "owner" | "child",
): Promise<void> {
  const blockedNextStage = config.stages[meta.currentStage]?.nextStage ?? null;
  return safeWriteAuditLog("pipeline_blocked", {
    pipelineId: meta.pipelineId,
    stage: meta.currentStage,
    reason,
    nextStage: blockedNextStage ?? "null",
    nextAction: formatDecisionMenuHint(),
    hostRole,
    loopCycleCount: String(meta.loopCycleCount ?? 0),
    maxLoopCycles: String(effectiveMax(meta, config)),
    remainingRounds: String(remainingRoundsOf(meta, config)),
    ...buildDecisionPolicyAuditFields(config),
  }, "warn");
}

/**
 * F7 audit table: the BUDGET-exhaustion record (loop / round / maxRounds /
 * reason) is emitted ONCE at the freeze boundary. `no_progress_detected` is an
 * observation-based freeze, not a budget one, and keeps its own audit.
 */
async function writeLoopBudgetExhaustedAudit(
  meta: SessionMeta,
  reason: string,
  config: PipelineConfig,
): Promise<void> {
  if (!LOOP_BUDGET_REASONS.has(reason)) return;
  const loop = resolveLoopOwnership(meta, reason);
  const round = loop === "designReview"
    ? (meta.designReview?.round ?? 0)
    : (meta.reviewRound?.index ?? 0);
  const maxRounds = loop === "designReview"
    ? (meta.autoJob?.designReviewMaxRounds ?? 0)
    : effectiveMax(meta, config);
  await safeWriteAuditLog("loop_budget_exhausted", {
    pipelineId: meta.pipelineId,
    stage: meta.currentStage,
    loop: loop ?? "unknown",
    round: String(round),
    maxRounds: String(maxRounds),
    reason,
    loopCycleCount: String(meta.loopCycleCount ?? 0),
  }, "warn");
}

/**
 * 210 Phase 1 (requirement 5.3 audit): visibility fields for the
 * decision-provider chain. Written ONLY when the policy is enabled —
 * unconfigured projects keep the baseline audit shape verbatim (constraint 4).
 */
function buildDecisionPolicyAuditFields(config: PipelineConfig): Record<string, string> {
  if (!isDecisionPolicyEnabled(config)) return {};
  return {
    decisionWaitMs: String(
      config.decisionPolicy?.decisionWaitTimeoutMs ?? DEFAULT_DECISION_WAIT_TIMEOUT_MS,
    ),
    policyEnabled: String(isDecisionPolicyEnabled(config)),
  };
}

// ─── 210 Phase 1: decision-provider chain entry (requestDecision) ───────────

/**
 * Options for {@link requestDecision}; mirrors the freezeAndPrompt extras.
 */
export interface RequestDecisionOpts {
  /** UI override for external callers (same as freezeAndPrompt). */
  ui?: FlowStateCtx["ui"];
  /** Phase 0 (182): forwarded for the choose_stage aftermath. */
  onStageChanged?: (freshMeta: SessionMeta) => Promise<void>;
  /** Phase 5 (195): set_budget value forwarded to the menu. */
  budgetValue?: number;
  /**
   * 210 review issue 3: presentation source tag (`freeze` / `replay` /
   * `command` / `settle`). Defaults to `freeze` (the historical behavior);
   * replay & command entries pass their own source so audit attribution and
   * the menu retry semantics stay unchanged.
   */
  source?: string;
  /** 210 review issue 3: forwarded to the runtime no-UI notify gate. */
  notifyOnUnavailable?: boolean;
  /** 210 review issue 3: forwarded to the runtime cancel notify gate. */
  notifyOnCancel?: boolean;
}

/**
 * 210 review issue 3: derives the provider-chain reason key for an ALREADY
 * frozen pipeline (replay / command / settle re-presentation entries), where
 * the freeze itself happened in an earlier process and only the persisted
 * `blockedReason` survives.
 *
 * `awaiting_human` without a `blockedReason` is the confirm-gate freeze (the
 * stage transition does not write one), so it maps to the Phase 3 vocabulary
 * `confirm_awaiting_human` — otherwise a policy rule filed under that reason
 * would never match after a reload.
 */
export function resolveDecisionReason(meta: SessionMeta): string {
  if (meta.blockedReason) return meta.blockedReason;
  if (meta.currentStage === "awaiting_human") return "confirm_awaiting_human";
  return "unknown";
}

/**
 * 210 Phase 1: the SINGLE decision-provider chain entry — human first, then policy,
 * then abort (requirement 5.3, I2).
 *
 * - Policy disabled (`B-1` gate): verbatim passthrough to `ensureDecisionMenu`
 *   — the chain and the decision-wait timer exist ONLY when decisionPolicy
 *   is enabled; watchdog-only projects keep baseline freeze semantics.
 * - Policy enabled + no `ui.select` (CI/headless): skip the human slot, apply
 *   the policy IMMEDIATELY (no timers); no rule → abort `decision_provider_absent`.
 * - Policy enabled + UI: present the menu to the human and arm the
 *   decision-wait deadline; on deadline expiry the injected
 *   `onDecisionDeadline` closure runs the policy → abort convergence.
 *
 * Child sessions never reach this function — `freezeAndPrompt` routes the
 * child branch to `armChildEscalation` before calling it.
 *
 * 210 review issue 3: the function is the ONLY decision presentation entry.
 * Replay (`session-starter`), command (`/pipeline-resume`, `/pipeline-start`)
 * and settle re-presentation paths call it as well, so a pipeline that froze
 * in a previous process can never end up "blocked with nobody armed": with
 * `decisionPolicy` enabled the decision-wait deadline is (re-)armed here even
 * when the menu is opened from a command, and a headless host converges to
 * policy → abort instead of waiting forever. 210 review issue 4: the no-UI
 * policy convergence re-reads the LIVE meta behind the same triple guard the
 * human slot and the deadline closure use — a stale snapshot produces ONE
 * `decision_policy_stale_state` warn audit and ZERO state side effects.
 *
 * @returns The menu presentation result, or `null` when the chain resolved the
 *   freeze WITHOUT a menu (policy applied, the pipeline converged to abort,
 *   or a stale snapshot bailed out at the no-UI guard).
 *   Callers that render a user message must handle the `null` case.
 */
export async function requestDecision(
  ctx: FlowStateCtx,
  meta: SessionMeta,
  config: PipelineConfig,
  reason: string,
  opts?: RequestDecisionOpts,
): Promise<EnsureDecisionMenuResult | null> {
  const source = opts?.source ?? "freeze";

  // ─── G6 auto seam (219 Phase 3) ──────────────────────────────────────────
  // The ONLY freeze authority while an auto job is active: resolve the job's
  // action (byReason → onFreeze → stop-and-report) and return BEFORE the human
  // menu and BEFORE the 210 provider chain. A "stop-and-report" decision must
  // never be auto-resumed by a provider rule.
  if (isAutoJobActive()) {
    const freshMeta = (ctx.session.getMeta() as SessionMeta | undefined) ?? meta;
    const routed = await runFreezeAutopilot(ctx, freshMeta, config, reason, opts);
    if (routed) return routed;
  }

  // Shared presentation options (policy-disabled passthrough and the human
  // slot use the same shape, so replay/command semantics stay baseline-exact).
  const menuOpts: EnsureDecisionMenuOpts = {
    source,
    onStageChanged: opts?.onStageChanged,
    ...(opts?.budgetValue !== undefined ? { budgetValue: opts.budgetValue } : {}),
    ...(opts?.notifyOnUnavailable !== undefined
      ? { notifyOnUnavailable: opts.notifyOnUnavailable }
      : {}),
    ...(opts?.notifyOnCancel !== undefined ? { notifyOnCancel: opts.notifyOnCancel } : {}),
  };

  // B-1 hard gate: no policy → zero new behavior.
  if (!isDecisionPolicyEnabled(config)) {
    return ensureDecisionMenu(ctx, meta, config, menuOpts);
  }

  const menuCtx: FlowStateCtx = opts?.ui ? { ...ctx, ui: opts.ui } : ctx;

  // No-UI branch (CI/headless): no waiting object exists — never arm timers.
  // 217 P4 (T2.3): the judgment now reads the declared capability first — a
  // declared `false` routes to the policy channel without entering the human
  // menu slot (R2-Q3=A); undeclared keeps the legacy `typeof ui.select` check.
  const declared = resolveDeclaredHasUI({ hasUI: menuCtx.hasUI });
  const menuCapable = declared !== false && typeof menuCtx.ui?.select === "function";
  if (!menuCapable) {
    // 210 review issue 4 (Medium): stale-snapshot guard for the policy path —
    // the SAME triple guard the human slot (B-2, `decision_menu_stale_selection`)
    // and the deadline closure apply: re-read the LIVE meta and require
    // presence, pipelineId consistency and a still-frozen decision point
    // BEFORE any side effect. Replay (`session-starter`), settle
    // (`agent-settled`) and command (`/pipeline-start`, `/pipeline-resume`)
    // entries snapshot meta first and await several times before reaching
    // here, so a restart or another decision may have superseded the snapshot:
    // applying the policy off the stale `meta.currentStage` (whose
    // `isFrozen(meta)` guards would then also run on stale data) or aborting
    // "decision_provider_absent" against a NEW pipeline is a cross-pipeline
    // misfire that headless nobody sees. Bail out with ONE stale-state audit
    // and ZERO state side effects instead.
    const fresh = (menuCtx.session.getMeta() as SessionMeta | undefined);
    if (!fresh || fresh.pipelineId !== meta.pipelineId || !isDecisionPending(fresh)) {
      await safeWriteAuditLog("decision_policy_stale_state", {
        pipelineId: meta.pipelineId,
        stage: meta.currentStage,
        reason,
        failureReason: "stale_state",
      }, "warn");
      return null;
    }
    // Re-anchor the policy lookup to the LIVE freeze reason: a J6 re-freeze
    // updates `blockedReason` after the snapshot was taken; the caller-supplied
    // reason stays as fallback for freezes that persist none (confirm-gate
    // `awaiting_human`, mirroring `resolveDecisionReason`).
    const policyReason = fresh.blockedReason ?? reason;
    const policyResult = await tryApplyPolicy(menuCtx, fresh, config, policyReason, "no_ui");
    if (policyResult.applied) return null;
    if (policyResult.rejected) {
      // B-3: single-shot abort after a guard-rejected policy decision.
      await markPipelineAborted(menuCtx, "policy_decision_rejected", { config });
      return null;
    }
    // No matching rule: the "provider occupied" slot resolved absent.
    await markPipelineAborted(menuCtx, "decision_provider_absent", { config });
    return null;
  }

  // Human slot first (Q12=A): present the menu; the deadline arms inside
  // runDecisionMenu and converges via the injected onDecisionDeadline closure.
  // 216 P3 (R5-Q4-A): a human-only reason keeps the menu until a human decides
  // (no decisionWaitTimeoutMs → no deadline-policy/abort while the menu is up).
  // The no-UI branch above stays untouched: `decision_provider_absent` remains
  // the headless convergence for the same reason.
  const humanOnly = HUMAN_ONLY_DECISION_REASONS.includes(reason);
  return ensureDecisionMenu(menuCtx, meta, config, {
    ...menuOpts,
    ...(humanOnly ? {} : {
      decisionDeadlineMs:
        config.decisionPolicy?.decisionWaitTimeoutMs ?? DEFAULT_DECISION_WAIT_TIMEOUT_MS,
    }),
  });
}

/**
 * Freezes the pipeline and prompts the user for a decision via TUI select.
 *
 * Idempotent baseline: only transitions from "running" → "blocked" on the
 * first call; subsequent calls (already blocked/aborted) skip the state
 * mutation and do NOT re-audit or re-prompt. J6 exception: an already
 * blocked pipeline whose freeze reason CHANGED re-raises the menu for the
 * new cause.
 *
 * Behavior:
 * 1. Detect hostRole (owner/child) first — needed by both branches
 * 2. If flowState is "running" → set flowState="blocked" + blockedReason=reason,
 *    audit `pipeline_blocked`, notify, then owner → `ensureDecisionMenu`
 *    (single-flight scheduler) / child → `armChildEscalation` (no menu/timer)
 * 3. If flowState is "blocked" with a different reason → update blockedReason,
 *    audit `pipeline_block_reason_changed`, then the same owner/child split
 * 4. If flowState is "aborted" → return early (no re-freeze, no re-popup)
 *
 * 208 Phase 2: the owner prompt is delegated to `ensureDecisionMenu`; this
 * function no longer calls `scheduleDecisionRetry` directly. An interrupted
 * first prompt (streaming dismiss < 1500ms) is re-armed by the scheduler's
 * backoff retry instead of a local post-prompt timer.
 *
 * Phase 0 (195_Bug): blockedNextStage (line 1472) is display-only — it reads
 * config.stages[currentStage].nextStage for audit/UI context, but does NOT
 * influence stage transitions (flowState=blocked is the single source of truth).
 *
 * @param ctx - FlowStateCtx with session and optional UI
 * @param meta - Current SessionMeta snapshot
 * @param reason - Machine-readable freeze reason (e.g. "loop_overflow")
 * @param config - PipelineConfig for stage lookups
 * @param opts - Optional overrides (ui for external callers)
 */
export async function freezeAndPrompt(
  ctx: FlowStateCtx,
  meta: SessionMeta,
  reason: string,
  config: PipelineConfig,
  opts?: {
    ui?: FlowStateCtx["ui"];
    /** Phase 0 (182): forwarded to the decision menu for choose_stage aftermath. */
    onStageChanged?: (freshMeta: SessionMeta) => Promise<void>;
    /** Phase 5 (195): Budget value for set_budget decision (new maxLoopCycles absolute value) */
    budgetValue?: number;
  },
): Promise<void> {
  // Role detection first: needed by both the running and the blocked branches
  // (J6 reason-change must escalate/popup even while already frozen).
  const hostRole = detectHostRole(ctx);
  const menuCtx = opts?.ui ? { ...ctx, ui: opts.ui } : ctx;

  // ── 238 (I1/W13): the hard-stop feedback-gap OBSERVER — BEFORE any branch.
  // Pure observability (never changes the stop path): a model-repairable
  // freeze whose CURRENT visit has NO persisted feedback marker warns
  // `hard_stop_without_feedback`. The read is `meta.lastFeedback` (the
  // persisted per-visit fact), never in-process state (DR-2-7).
  await auditHardStopFeedbackGap({ meta: (ctx.session.getMeta() as SessionMeta | undefined) ?? meta, reason });

  const liveMeta = (ctx.session.getMeta() as SessionMeta | undefined) ?? meta;
  const currentState = getFlowState(liveMeta);

  if (currentState !== "running") {
    // Already blocked/aborted — no re-freeze, no re-audit, no re-popup.
    // J6: the sole exception is a "blocked" state whose reason just changed.
    const reasonChanged = currentState === "blocked" && liveMeta.blockedReason !== reason;
    if (!reasonChanged) {
      return;
    }

    // J6 (208 Phase 2, fixes R6): the old freeze reason is stale — refresh it
    // and re-raise the menu so the user decides against the new cause.
    // Snapshot BEFORE the update: getMeta() may return the live object, and
    // the in-place mutation would otherwise shadow the previous reason.
    const previousReason = liveMeta.blockedReason ?? "unknown";
    ctx.session.updateMeta({ blockedReason: reason });
    await safeWriteAuditLog("pipeline_block_reason_changed", {
      pipelineId: liveMeta.pipelineId,
      stage: liveMeta.currentStage,
      previousReason,
      reason,
      // 210 Phase 1 (requirement 5.3): decision-provider visibility on BOTH
      // freeze audits; empty when the policy is not configured.
      ...buildDecisionPolicyAuditFields(config),
    }, "warn");
    // Single write point (J6): tell the scheduler that this transition is
    // already recorded, so the next presentation does not duplicate it.
    markReasonChangeAudited(liveMeta.pipelineId, previousReason, reason);

    if (hostRole === "child") {
      await armChildEscalation(ctx, liveMeta, reason);
      return;
    }
    // In-flight menu: runDecisionMenu joins it (no second select) and the new
    // reason takes effect on the next attempt/backoff re-read of the meta.
    // 210 Phase 1: the owner entry goes through the decision-provider chain.
    await requestDecision(menuCtx, { ...liveMeta, blockedReason: reason }, config, reason, {
      ui: opts?.ui,
      onStageChanged: opts?.onStageChanged,
      budgetValue: opts?.budgetValue,
    });
    return;
  }

  ctx.session.updateMeta({
    flowState: "blocked",
    blockedReason: reason,
  });
  const frozenMeta = { ...liveMeta, flowState: "blocked" as const, blockedReason: reason };

  // Audit: pipeline blocked (warn level)
  await writePipelineBlockedAudit(meta, reason, config, hostRole);
  // F7: the budget-exhaustion record (loop / round / maxRounds / reason) —
  // emitted once per freeze, next to the blocked record it explains.
  await writeLoopBudgetExhaustedAudit(frozenMeta, reason, config);

  // Phase 4 (189): Notify regardless of hostRole — child TUI shows the block,
  // owner TUI shows both notify and menu (notify complements the menu).
  // Zero token cost, no prompt channel.
  // Respect output.pipelineStage setting (default true, explicit false disables TUI output)
  if (config.output?.pipelineStage !== false) {
    const notifyMsg = `Pipeline blocked: ${reason} at stage '${meta.currentStage}'. ${formatDecisionMenuHint()}`;
    ctx.ui?.notify?.(notifyMsg);
  }

  // Phase 1 (173) C7: Child sessions skip menu prompt and retry scheduling.
  // The freeze state is recorded (owner will see it on next settle/shortcut/replay).
  if (hostRole === "child") {
    await armChildEscalation(ctx, frozenMeta, reason);
    return;
  }

  // 208 Phase 2: delegate to the owner decision entry for the UI interaction.
  // 210 Phase 1: this now routes through requestDecision — the decision-provider
  // chain (human → policy → abort). Do NOT pre-schedule a local timer — the
  // single-flight scheduler owns the timer mutex and backoff retries; an
  // "interrupted" first prompt (streaming dismiss < 1500ms) is re-armed there
  // instead of via scheduleDecisionRetry.
  await requestDecision(menuCtx, frozenMeta, config, reason, {
    ui: opts?.ui,
    onStageChanged: opts?.onStageChanged,
    budgetValue: opts?.budgetValue,
  });
}
