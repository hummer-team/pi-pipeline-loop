/**
 * @module meta-reset
 * 203_Bug Phase 1 (RC2 + 复位统合): Single-source reset checklists for the
 * two "fresh start" cyclic scopes of the pipeline.
 *
 * There are THREE entry points sharing these lists (口径统一, no drift):
 *
 * 1. "Continue" (same pipelineId, same stage) — decision-menu `Resume`
 *    (executeDecision in flow-state.ts) and `/pipeline-resume --force-resume`
 *    route through the same decision. Uses {@link buildContinueResetFields}.
 *
 * 2. "New period" (menu restart / start fresh / resume-to-new) —
 *    `executeDecision("restart")`, `buildRestartMeta` / `buildStartMeta`
 *    (pipeline-start.ts). Uses {@link buildNewPeriodResetFields}.
 *
 * 3. `/pipeline-start` resume (same pipeline preserved) — `buildResumeMeta`
 *    merges the new-period clears while PRESERVING pipelineId / currentStage /
 *    designReview (recovery semantics unchanged).
 *
 * collider note: `updateMeta` merges patches by spread, so a field only lands
 * as "reset" when the patch carries it. Cyclic counters not present here
 * would survive a resume and disable the next threshold freeze
 * (the RC1-class defect this module closes).
 */

import type { SessionMeta, PipelineConfig, PipelineStage } from "../types";
import { DEFAULT_MAX_LOOP_CYCLES } from "../constants";

/**
 * Fields reset when the human chooses "continue" (same pipelineId, same stage).
 * Covers all per-cycle/per-stage computation counters so the pipeline can hit
 * its thresholds again cleanly after resuming (acceptance: 回归初始值).
 *
 * @param meta - Current SessionMeta snapshot (216 P3: the stage-exit refusal
 *               counter is conditionally reset — `count` restarts but the
 *               visit-scoped `frozenCount` budget SURVIVES a continue, so a
 *               second same-visit overflow aborts instead of re-opening the
 *               menu forever; a new period clears the whole field)
 * @param config - PipelineConfig for maxLoopCycles derivation
 */
export function buildContinueResetFields(
  meta: SessionMeta | undefined,
  config: PipelineConfig,
): Partial<SessionMeta> {
  return {
    // Flow gate
    flowState: "running",
    blockedReason: undefined,

    // Per-step / per-stage counters
    loopCount: 0,
    verifyAttempts: 0,
    verifyFailures: [],
    violations: [],
    precheckBlocked: undefined,
    transientRetryCount: undefined,
    dismissCount: 0,
    confirmRejections: undefined,

    // Loop-cycle budget scope (per-period; must re-arm thresholds)
    loopCycleCount: 0,
    loopBudgetExtensionCount: 0,
    loopRewindCount: 0,
    loopBudgetWarned: false,
    maxLoopCycles: config.maxLoopCycles ?? DEFAULT_MAX_LOOP_CYCLES,

    // Escalation / wake one-shot flags
    menuEscalationPending: false,
    terminalWake: undefined,

    // Verification bookkeeping
    lastVerifyResult: undefined,

    // 216 P3: continue grants a fresh attempt window but keeps the visit's
    // freeze history (frozenCount drives "same visit, second overflow →
    // abort"). The one-shot escalatedAt credential is consumed on resume.
    ...(meta?.stageExitRefusal
      ? { stageExitRefusal: { ...meta.stageExitRefusal, count: 0, escalatedAt: undefined } }
      : {}),
  };
}

/**
 * Fields reset when a NEW period starts (menu restart / start fresh /
 * resume-to-new). Superset of {@link buildContinueResetFields} plus stage-chain
 * /spawn-residue /design-review clears. Does NOT touch pipelineId (assigned by
 * the caller), requirementDoc, domain, or currentModel.
 *
 * @param meta - Current SessionMeta snapshot (signature symmetric)
 * @param config - PipelineConfig for maxLoopCycles derivation
 */
export function buildNewPeriodResetFields(
  meta: SessionMeta | undefined,
  config: PipelineConfig,
): Partial<SessionMeta> {
  // ── 238 (W7) reset-table semantic groups (new period clears ALL of these) ──
  // ① Per-stage/turn bookkeeping ……… loopCount, currentStepIndex, verifyAttempts,
  //                                      verifyFailures, violations, precheckBlocked,
  //                                      transientRetryCount, dismissCount, confirmRejections
  // ② Loop-cycle budget re-arm ……… loopCycleCount, loopBudgetExtensionCount,
  //                                      loopRewindCount, loopBudgetWarned, maxLoopCycles
  // ③ Escalation / wake one-shots … menuEscalationPending, terminalWake, lastVerifyResult
  // ④ Terminal + deferral markers … terminated, terminateReason, terminalCompact,
  //                                      terminalCleanupAt, confirmGateDeferredAt,
  //                                      confirmGateReask, confirmGateEscalation
  // ⑤ Stage-chain / spawn residue … stageVisitOrder, stageExitRefusal, pendingSpawns,
  //                                      spawnedStages, activeSpawns
  // ⑥ Review-round period facts …… reviewRound, reviewDispatchedAt, reviewPendingFail,
  //                                      gitInvariantBaseline, gitAllowedWrites
  // ⑦ Auto-job / continuity facts … autoJob, continuity
  // ⑧ Design-review session state … designReview, designReviewRecheck, designReviewDecisionReprompt
  // (the comments below keep the per-field rationale; a resume RESETS ONLY the
  // freeze-limit counters — see `resume-continuity.ts` RESUME_RESET_FIELDS.)
  return {
    ...buildContinueResetFields(meta, config),

    // Fresh stage chain
    currentStage: "clarify" as PipelineStage,
    previousStage: undefined,
    stageStartTime: Date.now(),
    currentStepIndex: 0,
    summaries: {},
    verifyConfigError: undefined,

    // Legacy terminal markers
    terminated: undefined,
    terminateReason: undefined,
    terminalCompact: undefined,
    // 221 Phase 2: the human-completion release is one-shot per period.
    terminalCleanupAt: undefined,

    // Confirm-gate deferral window
    confirmGateDeferredAt: undefined,
    // 211 Phase 2: per-visit gate bookkeeping must not leak into the next period
    // (`stageVisitOrder` resets too, so a stale arm could otherwise re-wake on a
    // numeric visitOrder collision). Continue-resume keeps both by design.
    confirmGateReask: undefined,
    confirmGateEscalation: undefined,

    // 216 P3: a NEW period is a fresh visit chain — the refusal counter clears
    // COMPLETELY (continue above only zeroes `count`; here even the visit-scoped
    // `frozenCount` budget is no longer relevant to the new stage visits).
    stageExitRefusal: undefined,

    // Spawn residue (RC2: cross-period residue breaks re-dispatch)
    pendingSpawns: {},
    spawnedStages: undefined,
    activeSpawns: undefined,

    // 217 review issue 3 (Medium): a NEW period is a pipeline boundary — the
    // child approval queue belongs to the previous period and must not pop an
    // unrelated destructive-command approval on the new period's first settle.
    pendingOwnerApprovals: undefined,

    // Design-review session state
    designReview: undefined,
    designReviewRecheck: undefined,
    // 212 Phase 1: the automatic-presentation budget is scoped to ONE
    // decisionId; a new period starts a fresh chain, so the UX stamp must
    // not leak (a numeric decisionId collision is impossible, but leaking
    // would let the FIRST settle of a new period silently skip the menu).
    // Continue-resume keeps it on purpose (same pending decision).
    designReviewDecisionReprompt: undefined,

    // Stage visit chain
    stageVisitOrder: ["clarify"] as PipelineStage[],

    // Handoff artifacts
    contextFiles: undefined,

    // Per-turn idempotency flags
    advancedThisTurn: undefined,
    reviewConclusionDeclared: undefined,

    // 260 Phase 2 (S1): a deferred advance belongs to the previous visit chain.
    deferredAdvance: undefined,

    // 225 Phase 2: the review round ledger is a PERIOD fact — a new period
    // starts at round 1 and no same-turn dispatch marker may survive it.
    reviewRound: undefined,
    reviewDispatchedAt: undefined,
    // 225 Phase 3: a deferred fail declaration belongs to the period's review
    // visit — a new period must not carry a routing debt into round 1.
    reviewPendingFail: undefined,
    // 225 Phase 5: the git parity baseline is a PERIOD fact (R1/R2 must be
    // re-sampled every stage visit; unobserved-write counting restarts).
    gitInvariantBaseline: undefined,
    gitAllowedWrites: 0,

    // 219 review issue 4 (High): the auto-job context and the continuity verdict
    // are PER-DOC facts. They must be cleared with every new period, otherwise
    // a human `/pipeline-start` in the same session inherits the previous job's
    // `designReviewMaxRounds` (the first design-review dispatch would freeze as
    // `design_review_budget_exhausted`), keeps writing `autoJob` counters, and a
    // stale `continuity: "resume"` renders the TASK CONTINUITY section forever.
    autoJob: undefined,
    continuity: undefined,
    // 227 Phase 4 (D-3): the bounded ASK re-prompt budget is a PER-VISIT fact.
    autoAskReprompt: undefined,
    // 232 P1: the per-doc hard-stop retry budget is a PER-DOC fact (same
    // lifecycle as `autoAskReprompt`) — a new period starts a fresh budget.
    autoHardStop: undefined,
    // 227 Phase 2 (D-7/D-8): cross-session hand-off markers belong to the doc
    // that produced them — a new period must never inherit them.
    autoJobStopPending: undefined,
    designReviewEntryPending: undefined,

    // 210 Phase 0: per-period evidence snapshots. These fields are set
    // ONLY here (single construction point) — buildStartMeta / buildRestartMeta /
    // buildResumeMeta all spread this function, so no separate writes exist.
    // DOCUMENTED EXCEPTIONS (210 review round 2 issue 2 + round 3 issues 1/2):
    // buildResumeMeta re-overrides `pipelineStartedAt` / `stageStats` /
    // `usageByStage` back to the preserved period snapshots — a resume
    // CONTINUES the same run, so rebasing the clock would let commit-proof C2
    // reject its own pre-abort commits and splitting the evidence scope would
    // make the terminal aggregate mix periods. It also stamps
    // `periodResumedAt`, the marker commit-proof C2 uses to recognise a
    // resume-rebased develop visit as a re-entry of the same period.
    stageStats: undefined,
    usageByStage: undefined,
    pipelineStartedAt: Date.now(),
    periodResumedAt: undefined,
  };
}
