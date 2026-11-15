/**
 * @module auto-pipeline/stop-policy
 * 219 Phase 5 §3 (H3 round 2): the two stop judgements are SEPARATE functions
 * with separate seams — a single `evaluateStop` reused in both places silently
 * turned a soft loop brake into a hard stop (and vice versa).
 *
 * - `evaluateHardStop` — evaluated wherever a settle/freeze happens (inside or
 *   outside a loop). Covers wall clock, blocked reasons, consecutive verify
 *   failures, unresolvable freezes and the historical freeze budget.
 * - `evaluateLoopBrake` — evaluated ONLY where a NEW develop/fix loop is about
 *   to be initiated. Grants `finalLoopGrace` (per doc) before it stops.
 * - `recordAutoAwareStageVisit` — the ±3-line wrapper the five loop-initiating
 *   `recordStageVisit` call sites use. Non-auto contexts pass through verbatim
 *   and `visit.ok` is NEVER rewritten (the max-loop-cycle semantics stay owned
 *   by `recordStageVisit`).
 *
 * `recordStageVisit` stays a pure utility — all sidecar writes happen here.
 */

import type { PipelineConfig, PipelineStage, SessionMeta, ExecFn } from "../../types";
import { docsDirsOf } from "../../docs-paths";
import type { StageVisitResult } from "../../utils/stage-visit";
import { recordStageVisit } from "../../utils/stage-visit";
import type { AutoJobConfig } from "./job-schema";
import type { AutoJobState, AutoJobStopReason } from "./job-state";
import { writeJobState } from "./job-state";
import { readActiveJobContext, readStateForActiveLock } from "./config-overlay";
import { isAutoDocLive } from "./job-liveness";
import { isUnresolvableFreeze } from "./freeze-autopilot";
import { auditAutoDiagnostic } from "./diagnostics";
import { safeWriteAuditLog } from "../../utils/auditLog";
import { detectSessionRole } from "../session-role";
import type { RuntimeCtx } from "../runtime-ctx";
import { deliverOwnerMessage, readOwnerSender } from "../../utils/subagent-rpc";

export type HardStopVerdict =
  | { kind: "continue" }
  /**
   * 226 Phase 3 (review 8f): optional cause detail — the concrete freeze
   * reason (`blockedReason`) behind `freeze_unresolvable`, so the DOC-level
   * `failReason` can carry `freeze_unresolvable(<reason>)`. The JOB-level
   * `stopReason` stays clean (`freeze_unresolvable`), no new stop reason.
   */
  | { kind: "hard"; stopReason: AutoJobStopReason; detail?: string };

export type LoopBrakeVerdict =
  | { kind: "continue"; reason: "within_budget" }
  | { kind: "grace"; reason: "grace_granted" }
  | { kind: "soft"; stopReason: AutoJobStopReason };

/**
 * The verify-failure cap the VERIFY CHAIN itself applies: the LIVE config value
 * (`json.maxVerifyAttempts`, defaulted from `maxLoops`) wins, because
 * `verify.maxAttempts` is inherit-not-overlay — an unconfigured job keeps the
 * JSON value. The job value is the fallback for contexts that have no config.
 *
 * Hard stop #3 and `verify-advance` must share this single expression,
 * otherwise one side freezes before the other can ever judge (220 D7/Q15).
 */
export function resolveVerifyMaxAttempts(
  config: Pick<PipelineConfig, "maxVerifyAttempts" | "maxLoops">,
  job: AutoJobConfig,
): number {
  return config.maxVerifyAttempts ?? config.maxLoops ?? job.verify.maxAttempts;
}

/**
 * Hard stop — callable from settle AND from freeze handling. Order matters:
 * the concrete on-site cause (unresolvable freeze) is reported before the
 * historical budget (`maxTotalFreezes`).
 */
export function evaluateHardStop(input: {
  state: AutoJobState;
  meta: SessionMeta;
  job: AutoJobConfig;
  now: number;
  /**
   * Effective cap from the live config (`resolveVerifyMaxAttempts`). Omitted →
   * `job.verify.maxAttempts` (the schema default), kept for callers without a
   * config so the predicate stays total.
   */
  verifyMaxAttempts?: number;
  /**
   * the live pipeline config lets the hard-stop predicate share
   * the loop-exhaustion resolution — a freeze that the loop policy can
   * ADVANCE past is NOT unresolvable, so it must not hard-stop the doc
   * before the freeze-autopilot runs.
   */
  config?: PipelineConfig;
}): HardStopVerdict {
  const { state, meta, job, now, config } = input;
  const stop = job.stopConditions;

  if (stop.wallClockMs > 0 && now - state.startedAt > stop.wallClockMs) {
    return { kind: "hard", stopReason: "wall_clock" };
  }
  const blockedReason = meta.blockedReason;
  if (blockedReason && stop.stopOnBlockedReasons.includes(blockedReason)) {
    return { kind: "hard", stopReason: "blocked_reason" };
  }
  // 220 D7/Q15: the verify-failure streak is judged on the LIVE meta counter
  // (`meta.verifyAttempts`, reset on stage advance) against the EFFECTIVE cap
  // (`verify.maxAttempts` inherits the JSON value when unconfigured).
  // The old cross-stage sidecar streak is gone — a stale sidecar number could
  // freeze a document that had already recovered.
  const verifyMaxAttempts = input.verifyMaxAttempts ?? job.verify.maxAttempts;
  if (meta.verifyAttempts !== undefined && meta.verifyAttempts >= verifyMaxAttempts) {
    return { kind: "hard", stopReason: "verify_failures" };
  }
  if (
    meta.flowState === "blocked" &&
    blockedReason &&
    isUnresolvableFreeze({ meta, job, state, reason: blockedReason, ...(config !== undefined ? { config } : {}) })
  ) {
    // 226 Phase 3: preserve the SOURCE cause on the verdict — the doc-level
    // failReason needs `freeze_unresolvable(<blockedReason>)`.
    return { kind: "hard", stopReason: "freeze_unresolvable", detail: blockedReason };
  }
  // 0 / unset = unlimited (same convention as wallClockMs).
  if (stop.maxTotalFreezes > 0 && state.counters.totalFreezes >= stop.maxTotalFreezes) {
    return { kind: "hard", stopReason: "freeze_budget_exhausted" };
  }
  return { kind: "continue" };
}

/**
 * Loop brake — only at a NEW develop/fix loop. Once `totalLoops` reaches the
 * budget the CURRENT doc gets `finalLoopGrace` extra loops (default 1) so it
 * can still reach completion; afterwards the loop stops (soft).
 */
export function evaluateLoopBrake(input: {
  state: AutoJobState;
  meta: SessionMeta;
  job: AutoJobConfig;
  docKey: string;
  now: number;
}): LoopBrakeVerdict {
  const { state, job, docKey } = input;
  const maxTotalLoops = job.stopConditions.maxTotalLoops;
  if (state.counters.totalLoops < maxTotalLoops) {
    return { kind: "continue", reason: "within_budget" };
  }
  const docCompleted = state.docs.some((d) => d.doc === docKey && d.status === "completed");
  const graceUsed = state.counters.finalGraceUsed[docKey] ?? 0;
  if (!docCompleted && graceUsed < job.stopConditions.finalLoopGrace) {
    state.counters.finalGraceUsed[docKey] = graceUsed + 1;
    return { kind: "grace", reason: "grace_granted" };
  }
  return { kind: "soft", stopReason: "budget_exhausted" };
}

export type AutoAwareVisitResult =
  | { kind: "visit"; visit: StageVisitResult }
  | { kind: "soft-stop"; verdict: LoopBrakeVerdict };

/**
 * Apply a soft stop at a loop-initiating call site.
 *
 * Review round 2 (issue 1, Medium): the soft stop used to call
 * `finalizeCurrentDoc` only. `finalizeCurrentDoc` writes the doc receipt but
 * NEVER schedules: the sidecar stayed `running`, the process lock stayed held,
 * no `pipeline_auto_stop`/summary was produced, and the very same doc could
 * still land a SECOND `:completed` receipt later (the brake refuses to advance,
 * so the agent may finish the file anyway). `stopConditions.maxTotalLoops`
 * (decision 14, the "completion chance" budget) was therefore almost inert at run time.
 *
 * Phase 5 §4 makes `handleDocFailure` the ONE failure-scheduling implementation
 * (receipt → hard stop → `onFailure` stop → `onFailure` continue). A soft stop
 * is exactly a doc failure with `stopReason: budget_exhausted`, so it must go
 * through that transaction, preserving the verdict so the audit keeps the
 * concrete reason.
 *
 * When the job file is unreadable no budget can be judged (same rule as the
 * settle seam): the doc is receipted and the job is stopped as
 * `budget_exhausted` instead of idling.
 */
export async function finalizeOnSoftStop(
  ctx: unknown,
  config: PipelineConfig,
  verdict: LoopBrakeVerdict,
): Promise<void> {
  const finalize = await import("./finalize");
  const stopReason = verdict.kind === "soft" ? verdict.stopReason : "budget_exhausted";
  const active = readActiveJobContext(config.projectRoot, docsDirsOf(config).jobsDir);
  if (active) {
    await finalize.handleDocFailure(ctx as never, config, active.state, active.job, {
      outcome: "failed",
      reason: stopReason,
      verdict,
    });
    return;
  }

  const state = readStateForActiveLock(config.projectRoot);
  if (!state) return; // No sidecar → nothing to receipt (non-auto context).
  auditAutoDiagnostic("loop_brake_job_unreadable", "Auto-job soft stop: job file unreadable — stopping the job.", {
    jobId: state.jobId,
    stopReason,
  }, "error");
  await finalize.finalizeCurrentDoc(ctx as never, config, { outcome: "failed", verdict, reason: stopReason });
  await finalize.finalizeJob(ctx as never, config, { stopReason });
}

/**
 * 227 Phase 2 (D-7/D-12): the only failure-scheduling seam for every 227 hard
 * stop. The verdict is ALWAYS `{ kind: "hard" }` — `onFailure` never rewrites a
 * 227 stop.
 *
 * - owner: `readActiveJobContext` → `handleDocFailure` (single transaction);
 *   no readable job context but a sidecar exists → `finalizeCurrentDoc` +
 *   `finalizeJob`; no sidecar at all → nothing to stop (`no_auto_context`).
 * - child: NEVER finalizes (the in-process lock is owner-only). The stop is
 *   written into the SHARED meta (`autoJobStopPending`) and audited with
 *   `result: forwarded_to_owner`; the owner consumes it on its next settle.
 */
export type AutoDocFailureStopReason =
  | "design_review_entry_failed"
  | "design_review_manual_fail"
  | "ask_reprompt_exhausted"
  | "completion_gate_unsatisfied";

/** The reasons `consumeAutoStopPending` will accept from a forwarded record. */
const FORWARDABLE_STOP_REASONS: readonly string[] = [
  "design_review_entry_failed",
  "design_review_manual_fail",
  "ask_reprompt_exhausted",
  "completion_gate_unsatisfied",
];

/**
 * 234 Phase 4 (8b-B, E6): the authoritative stop result union. The new
 * `deferred_to_owner` member means: a CHILD hit `completion_gate_unsatisfied`
 * and handed the evaluation back to the owner WITHOUT persisting a hard-stop
 * marker (the owner owns the gate evidence and re-evaluates on its settle).
 */
export type AutoDocStopResult =
  | "stopped"
  | "forwarded_to_owner"
  | "deferred_to_owner"
  | "no_auto_context"
  | "retried";

export async function stopAutoDocOnHardFailure(args: {
  ctx: unknown;
  config: PipelineConfig;
  meta: SessionMeta;
  reason: AutoDocFailureStopReason;
  auditEvent: string;
  /** Extra audit fields (all values are already `k=v` scalars). */
  auditExtras?: Record<string, string>;
  /**
   * 227 review fix (issue 2): explicit role evidence for callers whose ctx no
   * longer carries `_ctx` (e.g. `CoordinatorContext`). `true` = child (forward
   * the stop through the shared meta), `false` = owner, `undefined` = detect
   * from `ctx` as before.
   */
  isChild?: boolean;
}): Promise<AutoDocStopResult> {
  const { config, meta, reason, auditEvent } = args;
  const verdict: HardStopVerdict = { kind: "hard", stopReason: reason };
  const auditBase: Record<string, string> = {
    pipelineId: meta.pipelineId ?? "",
    stage: meta.currentStage ?? "",
    reason,
    ...(args.auditExtras ?? {}),
  };

  const isChild = args.isChild ?? isChildContext(args.ctx);
  if (!isChild) {
    // 232 Phase 6 (P1-b, R3-Q3-A): the owner gets ONE last wake before the
    // 227 terminal when the job's `hardStop` matrix authorizes a retry for
    // this reason. `false` (no rule, dead sidecar, spent budget, delivery
    // failure, missing channel) falls through to the ORIGINAL terminal path
    // unchanged — the default never changes behaviour.
    if (await maybeHardStopRetry({ ctx: args.ctx, config, meta, reason })) {
      await safeWriteAuditLog(auditEvent, { ...auditBase, result: "retried" }, "warn");
      return "retried";
    }
  }
  if (isChild) {
    if (reason === "completion_gate_unsatisfied") {
      // 234 (8b-B): the owner owns evidence ⑤ (it generates the stage
      // summaries), so a child-side negative verdict is deferred, never
      // persisted as a hard stop. No `autoJobStopPending` marker is written;
      // the one-line audit keeps the deferral diagnosable.
      await safeWriteAuditLog("completion_gate_deferred", { ...auditBase, result: "deferred_to_owner" }, "warn");
      return "deferred_to_owner";
    }
    writeStopPending(args.ctx, meta, reason);
    await safeWriteAuditLog(auditEvent, { ...auditBase, result: "forwarded_to_owner" }, "warn");
    return "forwarded_to_owner";
  }

  const active = readActiveJobContext(config.projectRoot, docsDirsOf(config).jobsDir);
  if (active) {
    const finalize = await import("./finalize");
    await finalize.handleDocFailure(args.ctx as never, config, active.state, active.job, {
      outcome: "failed",
      reason,
      verdict,
    });
    await safeWriteAuditLog(auditEvent, { ...auditBase, result: "stopped" }, "warn");
    return "stopped";
  }

  const state = readStateForActiveLock(config.projectRoot);
  if (!state) {
    // Non-auto context: there is no document to receipt and no job to stop.
    await safeWriteAuditLog(auditEvent, { ...auditBase, result: "no_auto_context" }, "warn");
    return "no_auto_context";
  }
  const finalize = await import("./finalize");
  auditAutoDiagnostic(
    "auto_hard_stop_job_unreadable",
    "Auto-job hard stop: job file unreadable — stopping the job.",
    { jobId: state.jobId, stopReason: reason },
    "error",
  );
  await finalize.finalizeCurrentDoc(args.ctx as never, config, { outcome: "failed", verdict, reason });
  await finalize.finalizeJob(args.ctx as never, config, { stopReason: reason });
  await safeWriteAuditLog(auditEvent, { ...auditBase, result: "stopped" }, "warn");
  return "stopped";
}

/**
 * 232 Phase 6 (P1-b): the owner-side "one more wake" before a 227 hard stop.
 *
 * Decision order = gate order (each gate returns `false` = keep the terminal):
 * 1. job context readable (`readActiveJobContext`);
 * 2. `hardStop.byReason[reason]` authorizes retry with a positive budget
 *    (the DEFAULT matrix authorizes nothing — today's behaviour);
 * 3. SIDECAR liveness gate (R4-Q3-A) — `isAutoDocLive`, the shared predicate;
 * 4. per-DOC budget (R4-Q2-A / R5-Q1-A) — fingerprint = String(docIndex), so a
 *    new document starts a fresh budget;
 * 5. channel capability pre-checks — "can deliver AND can book" are proven
 *    BEFORE the delivery (a wake that cannot be counted must never be sent,
 *    otherwise the budget silently leaks and the job is woken forever);
 * 6. delivery through the shared `deliverOwnerMessage` verdict — a failed
 *    delivery does NOT count (R2-Q4-A: fall straight to the terminal);
 * 7. reset + book + audit — `autoHardStop.counts[reason] += 1` (per doc), and
 *    an `ask_reprompt_exhausted` retry also clears the spent ASK budget so a
 *    fresh visit starts at 0.
 */
async function maybeHardStopRetry(args: {
  ctx: unknown;
  config: PipelineConfig;
  meta: SessionMeta;
  reason: AutoDocFailureStopReason;
}): Promise<boolean> {
  const { config, meta, reason } = args;
  // 1. Job context — no readable job means nothing to wake.
  const active = readActiveJobContext(config.projectRoot, docsDirsOf(config).jobsDir);
  if (!active) return false;

  // 2. The reason's rule — default (no hardStop / action "stop" / budget 0) never retries.
  const rule = active.job.hardStop.byReason[reason];
  if (!rule || rule.action !== "retry" || rule.budget <= 0) return false;

  // 3. Sidecar gate (R4-Q3-A): the shared four-way liveness predicate.
  if (!isAutoDocLive(readStateForActiveLock(config.projectRoot), meta)) {
    await safeWriteAuditLog("auto_hard_stop_retry_skipped", {
      pipelineId: meta.pipelineId ?? "",
      stage: meta.currentStage ?? "",
      reason: "sidecar_not_running",
    }, "warn");
    return false;
  }

  // 4. Per-doc budget (R4-Q2-A / R5-Q1-A): a new docIndex resets the counts.
  const fingerprint = String(active.state.docIndex);
  const counts = meta.autoHardStop?.fingerprint === fingerprint ? meta.autoHardStop.counts : {};
  const used = counts[reason] ?? 0;
  if (used >= rule.budget) {
    await safeWriteAuditLog("auto_hard_stop_retry_exhausted", {
      pipelineId: meta.pipelineId ?? "",
      stage: meta.currentStage ?? "",
      reason,
      used: String(used),
      budget: String(rule.budget),
    }, "warn");
    return false;
  }

  // 5. Channel capability pre-checks — prove "can deliver AND can book" first.
  const sender = readOwnerSender(args.ctx);
  const session = asStopCtx(args.ctx).session;
  if (typeof sender !== "function") {
    await safeWriteAuditLog("auto_hard_stop_retry_delivery_failed", {
      pipelineId: meta.pipelineId ?? "",
      stage: meta.currentStage ?? "",
      reason,
      error: "send_user_message_unavailable",
    }, "error");
    return false;
  }
  if (!session?.updateMeta) {
    await safeWriteAuditLog("auto_hard_stop_retry_delivery_failed", {
      pipelineId: meta.pipelineId ?? "",
      stage: meta.currentStage ?? "",
      reason,
      error: "meta_unavailable",
    }, "error");
    return false;
  }

  // 6. Deliver — a rejected/absent delivery is NOT counted (R2-Q4-A).
  const delivery = await deliverOwnerMessage(sender, hardStopRetryText(reason, meta), { deliverAs: "followUp" });
  if (!delivery.delivered) {
    await safeWriteAuditLog("auto_hard_stop_retry_delivery_failed", {
      pipelineId: meta.pipelineId ?? "",
      stage: meta.currentStage ?? "",
      reason,
      error: delivery.error ?? "agent_busy",
    }, "error");
    return false;
  }

  // 7. Reset + book + audit. `ask_reprompt_exhausted` also clears the spent
  // ASK budget so the woken owner starts a fresh stage visit at 0.
  session.updateMeta({
    autoHardStop: { fingerprint, counts: { ...counts, [reason]: used + 1 } },
    ...(reason === "ask_reprompt_exhausted" ? { autoAskReprompt: undefined } : {}),
  });
  await safeWriteAuditLog("auto_hard_stop_retry", {
    pipelineId: meta.pipelineId ?? "",
    stage: meta.currentStage ?? "",
    reason,
    attempt: String(used + 1),
    budget: String(rule.budget),
    docIndex: String(active.state.docIndex),
  });
  return true;
}

/**
 * The retry wake copy. Opaque to every consumer (the contract is structural):
 * the text MUST tell the model that the job is still running, that it is the
 * OWNER, that it must continue from the CURRENT stage's evidence, and that
 * nobody will answer a question.
 */
function hardStopRetryText(reason: AutoDocFailureStopReason, meta: SessionMeta): string {
  const base = [
    `Auto job "${meta.autoJob?.jobId ?? "unknown"}" hit the hard-stop reason "${reason}".`,
    "The job is still running and you are the OWNER — nobody will answer a question in this unattended run.",
    "Continue from the evidence of the current stage: decide autonomously and record the decision in the stage deliverable; do not ask.",
  ];
  switch (reason) {
    case "design_review_entry_failed":
      return [
        ...base,
        "Re-enter the design review only through a verified, non-interactive entry path; if the entry cannot be authorized from evidence, stop-and-report.",
      ].join("\n");
    case "design_review_manual_fail":
      return [
        ...base,
        "The design review reported a manual FAIL: apply the configured onFail decision from the evidence instead of waiting for a human.",
      ].join("\n");
    case "ask_reprompt_exhausted":
      return [
        ...base,
        "The bounded re-prompt budget was exhausted because every settle was silent: on this settle either advance or stop-and-report.",
      ].join("\n");
    case "completion_gate_unsatisfied":
      return [
        ...base,
        "The completion gate is unsatisfied: gather the missing evidence and re-run the gate instead of asking.",
      ].join("\n");
  }
}

/** Minimal structural view of the session adapter inside `ctx: unknown`. */
interface StopCtxLike {
  session?: {
    getMeta?: () => SessionMeta | undefined;
    updateMeta?: (patch: Partial<SessionMeta>) => unknown;
  };
  _ctx?: unknown;
}

function asStopCtx(ctx: unknown): StopCtxLike {
  return typeof ctx === "object" && ctx !== null ? (ctx as StopCtxLike) : {};
}

function isChildContext(ctx: unknown): boolean {
  try {
    return detectSessionRole(ctx as RuntimeCtx).isChild;
  } catch {
    // Unreadable role evidence degrades to owner (the conservative default
    // everywhere else in the plugin).
    return false;
  }
}

function writeStopPending(ctx: unknown, meta: SessionMeta, reason: string): void {
  const session = asStopCtx(ctx).session;
  if (!session?.updateMeta) return;
  // The child's updateMeta dual-writes the owner's meta.json, so the owner sees
  // this record on its next settle. No TTL: the owner attempts consumption on
  // EVERY settle (same rule as `designReviewEntryPending`).
  session.updateMeta({
    autoJobStopPending: {
      reason,
      at: Date.now(),
      ...(meta.pipelineId !== undefined ? { pipelineId: meta.pipelineId } : {}),
    },
  });
}

/**
 * Owner settle: consume a child-forwarded stop BEFORE the ordinary seams.
 *
 * The marker is cleared FIRST (one read, one write) so a re-entrant settle can
 * never apply the same transaction twice; the forwarded record must name this
 * pipeline (a stale marker from another run is discarded and audited).
 */
export async function consumeAutoStopPending(
  ctx: unknown,
  config: PipelineConfig,
  meta: SessionMeta,
  opts?: { execFn?: ExecFn },
): Promise<boolean> {
  if (isChildContext(ctx)) return false;
  const session = asStopCtx(ctx).session;
  const fresh = session?.getMeta?.() ?? meta;
  const pending = fresh.autoJobStopPending;
  if (!pending) return false;

  session?.updateMeta?.({ autoJobStopPending: undefined });

  if (
    pending.pipelineId !== undefined
    && fresh.pipelineId !== undefined
    && pending.pipelineId !== fresh.pipelineId
  ) {
    await safeWriteAuditLog("auto_stop_pending_stale", {
      pipelineId: fresh.pipelineId,
      pendingPipelineId: pending.pipelineId,
      reason: pending.reason,
    }, "warn");
    return false;
  }
  if (!FORWARDABLE_STOP_REASONS.includes(pending.reason)) {
    await safeWriteAuditLog("auto_stop_pending_stale", {
      pipelineId: fresh.pipelineId ?? "",
      reason: pending.reason,
      result: "unknown_reason",
    }, "warn");
    return false;
  }

  // 234 (8a-A): an EXPIRED negative verdict must never be retro-fitted onto a
  // pipeline that has since satisfied the evidence (`completion_gate_unsatisfied`
  // is judged on evidence that the owner produces later).
  if (fresh.currentStage === "completed") {
    await safeWriteAuditLog("auto_stop_pending_obsolete", {
      pipelineId: fresh.pipelineId ?? "",
      reason: pending.reason,
      result: "completed",
    }, "warn");
    return false;
  }
  // 234 (8a-A, DR-1-9): the gate needs a LIVE session (it re-reads meta) while
  // `asStopCtx(ctx).session` is OPTIONAL and structurally weaker than the
  // gate's `CompletionGateInput.session` (optional methods vs required). Narrow
  // BEFORE the call — both the presence check and the required-method adapter —
  // so the re-evaluation is type-safe without `any`. Without a live session the
  // gate cannot be re-evaluated, so keep the pre-234 behaviour (apply the stop)
  // instead of guessing.
  if (session?.getMeta && session.updateMeta && pending.reason === "completion_gate_unsatisfied") {
    const { evaluateCompletionGate } = await import("./completion-gate");
    const gate = await evaluateCompletionGate({
      config,
      meta: fresh,
      session: {
        getMeta: () => session.getMeta?.(),
        updateMeta: (p) => {
          session.updateMeta?.(p);
          return session.getMeta?.();
        },
      },
      ...(opts?.execFn ? { execFn: opts.execFn } : {}),
    });
    if (gate.ok) {
      await safeWriteAuditLog("auto_stop_pending_obsolete", {
        pipelineId: fresh.pipelineId ?? "",
        reason: pending.reason,
        result: "gate_satisfied",
      }, "warn");
      return false;
    }
  }

  await safeWriteAuditLog("auto_stop_pending_consumed", {
    pipelineId: fresh.pipelineId ?? "",
    reason: pending.reason,
    forwardedAt: String(pending.at),
  }, "warn");

  await stopAutoDocOnHardFailure({
    ctx,
    config,
    meta: fresh,
    reason: pending.reason as AutoDocFailureStopReason,
    auditEvent: "auto_stop_pending_applied",
  });
  return true;
}

/**
 * Persist a sidecar change made by a synchronous seam. Fire-and-forget with an
 * audit diagnostic: the loop-brake decision must not become async (every call
 * site is a synchronous transition helper), and a failed write is surfaced,
 * never swallowed.
 */
function persistStateAsync(projectRoot: string, state: AutoJobState): void {
  void writeJobState(projectRoot, state).catch((err: unknown) => {
    auditAutoDiagnostic("loop_brake_persist_failed", "Auto-job loop-brake sidecar write failed.", {
      jobId: state.jobId,
      error: String(err),
    }, "error");
  });
}

/**
 * Auto-aware wrapper for the five LOOP-INITIATING `recordStageVisit` sites.
 *
 * Properties:
 * 1. Non-auto (`resolveContext()` → null) → verbatim passthrough.
 * 2. Only a COUNTED edge into develop/fix evaluates the loop brake.
 * 3. `visit.ok` is never rewritten — max-loop-cycle freezing stays owned by
 *    `recordStageVisit`; a soft stop is a distinct `soft-stop` result.
 */
export function recordAutoAwareStageVisit(input: {
  meta: SessionMeta;
  nextStage: PipelineStage;
  maxCycles: number;
  /** Undefined in legacy/partial test contexts → treated as "not auto". */
  config: PipelineConfig | undefined;
  /** Test seam; defaults to the process-level lock + sidecar. */
  resolveContext?: () => { state: AutoJobState; job: AutoJobConfig } | null;
}): AutoAwareVisitResult {
  const visit = recordStageVisit(input.meta, input.nextStage, input.maxCycles, input.config);
  if (!input.config) return { kind: "visit", visit };
  const config = input.config;
  const context = input.resolveContext
    ? input.resolveContext()
    : readActiveJobContext(config.projectRoot, docsDirsOf(config).jobsDir);
  if (!context) return { kind: "visit", visit };

  const isLoopTarget = input.nextStage === "develop" || input.nextStage === "fix";
  if (!visit.counted || !isLoopTarget) return { kind: "visit", visit };

  const docKey =
    context.state.docs[context.state.docIndex]?.doc ?? String(context.state.docIndex);
  const verdict = evaluateLoopBrake({
    state: context.state,
    meta: input.meta,
    job: context.job,
    docKey,
    now: Date.now(),
  });
  // A grace grant mutates `finalGraceUsed`; a soft stop also mutates nothing
  // but the state is written once for both (single write point).
  if (verdict.kind === "grace") {
    persistStateAsync(config.projectRoot, context.state);
    return { kind: "visit", visit };
  }
  if (verdict.kind === "soft") {
    persistStateAsync(config.projectRoot, context.state);
    return { kind: "soft-stop", verdict };
  }
  return { kind: "visit", visit };
}
