/**
 * @module auto-pipeline/loop-exhaustion
 * loop-FIRST exhaustion routing — PURE policy.
 *
 * Facts (boundaries):
 * - Loop identity WINS over any stage guess: a `no_progress_detected`
 *   freeze raised by the review/fix loop must never be routed into the
 *   design-review loop and vice versa. `design_review_budget_exhausted` only
 *   routes when the design-review domain is ACTIVE; unknown reasons route
 *   nowhere (they keep their historical freeze-autopilot treatment).
 * - `resolveExhaustionTarget` maps the loop exit (B3): design-review → its
 *   configured `nextStage` (canonical `develop`), review/fix → the loop's
 *   ENTRY stage's configured `nextStage` — i.e. `review.nextStage`
 *   (canonical `completed`). 238 (W6/I7): taking `fix.nextStage` here was
 *   SELF-CONTRADICTORY — the shipped topology (`fix.nextStage === "review"`,
 *   fix MUST loop back into review) made the exit resolve to the loop's own
 *   entry stage and fail-closed on EVERY `advance`, so `onExhausted.reviewFix:
 *   advance` was unreachable. The exit semantics = the loop ENTRY stage's
 *   configured successor.
 * - Runtime topology check: the resolved target must not be the loop's own
 *   ENTRY stage; a violation fail-closes with `exhaustion_target_loops_back`
 *   (called with an error audit by the freeze-autopilot).
 */

import type { PipelineConfig, PipelineStage, SessionMeta } from "../../types";
import type { AutoJobConfig } from "./job-schema";

/** The two loops the exhaustion policy distinguishes (never mixes data). */
export type ExhaustionLoop = "designReview" | "reviewFix";

/** A resolved-exhaustion target: a pipeline stage or the parking stage. */
export type ExhaustionTarget = PipelineStage | "awaiting_human";

/** The machine reasons that authorize the exhaustion exit. */
export const EXHAUSTION_REASONS = new Set<string>([
  "no_progress_detected",
  "design_review_budget_exhausted",
  "max_loop_cycles",
  "review_loop_budget_exhausted",
]);

/** Reason → degraded-pass reason mapping (`max_loop_cycles` family). */
export const EXHAUSTION_REASON_TO_DEGRADED_REASON: Record<string, string> = {
  max_loop_cycles: "review_loop_budget_exhausted",
  review_loop_budget_exhausted: "review_loop_budget_exhausted",
  no_progress_detected: "no_progress_detected",
  design_review_budget_exhausted: "design_review_budget_exhausted",
};

/**
 * Reasons that mean a LOOP BUDGET (rounds/cycles) ran out. They share the
 * `loop_budget_exhausted` audit record (loop / round / maxRounds / reason) at
 * the freeze boundary; `no_progress_detected` is NOT a budget reason and keeps
 * its own audit.
 */
export const LOOP_BUDGET_REASONS = new Set<string>([
  "design_review_budget_exhausted",
  "review_loop_budget_exhausted",
  "max_loop_cycles",
]);

/** True when the design-review domain currently holds an ACTIVE loop. */
export function isDesignReviewDomainActive(meta: SessionMeta): boolean {
  const dr = meta.designReview;
  if (!dr) return false;
  return ["review_running", "update_running", "review_ready", "update_ready", "pass_ready"].includes(
    dr.phase,
  );
}

/** True when the running stage belongs to the review/fix loop. */
export function isReviewFixStage(meta: SessionMeta): boolean {
  return meta.currentStage === "review" || meta.currentStage === "fix";
}

/**
 * Loop-FIRST routing for an exhausted loop. Returns the loop the
 * reason belongs to, or `null` when the reason must NOT take the exhaustion
 * exit (falls back to `byReason`/`onFreeze` semantics).
 */
export function resolveExhaustionLoop(input: {
  meta: SessionMeta;
  job: AutoJobConfig;
  reason: string;
  config: PipelineConfig;
}): ExhaustionLoop | null {
  void input.config;
  void input.job;
  return resolveLoopOwnership(input.meta, input.reason);
}

/**
 * B16: an explicitly configured `onExhausted` value is honoured by the
 * freeze-autopilot precedence; the loop ROUTING itself is independent of the
 * action the policy then picks (`advance`/`await-human`/`stop`).
 */

/**
 * Canonical loop exit before topological validation (B3).
 * 238 (W6/I7 + CR-1-7): the review/fix exit semantics = the loop ENTRY
 * stage's configured successor (`review.nextStage`) — the loop ENTRY decides,
 * never `fix.nextStage` (the old fix-first order let `fix.nextStage=
 * "completed"` override an entry successor of `awaiting_human`, silently
 * dropping one human intervention). Resolution order:
 *   1. `review.nextStage` when it is a legal LOOP EXIT
 *      (`completed` / `awaiting_human` — the consumer guard refuses
 *      everything else);
 *   2. REGISTERED COMPAT BRANCH (plan Phase 5 unit test "the old config
 *      `fix.nextStage === "completed"` still exits `completed`" + the
 *      exhaustion-e2e zero-change fixtures): `fix.nextStage` when IT is a
 *      legal loop exit — covers topologies whose entry successor is not an
 *      exit (e.g. `review.nextStage === "fix"`, fix → completed);
 *   3. otherwise `completed`.
 */
export function canonicalLoopExit(config: PipelineConfig, loop: ExhaustionLoop): ExhaustionTarget {
  if (loop === "designReview") {
    return config.stages["design-review"]?.nextStage ?? "develop";
  }
  const isLoopExit = (t: PipelineStage | null | undefined): t is "completed" | "awaiting_human" =>
    t === "completed" || t === "awaiting_human";
  const reviewNext = config.stages["review"]?.nextStage;
  if (isLoopExit(reviewNext)) return reviewNext;
  const fixNext = config.stages["fix"]?.nextStage;
  if (isLoopExit(fixNext)) return fixNext;
  return "completed";
}

/** The stage that OPENS this loop (the topological guard's anchor). */
function loopEntryStage(config: PipelineConfig, loop: ExhaustionLoop): ExhaustionTarget {
  void config;
  return loop === "designReview" ? "design-review" : "review";
}

/**
 * Resolve ONE exhaustion target for the loop from the job/defaults + the
 * explicit token; then run the TOPOLOGY check (B3/R4-Q5 B) — the target must
 * not be the loop's own entry stage, and the review/fix exit must never be
 * `review`. 238 (CR-1-7): the guard is REACHABLE again via a CONSTRUCTIBLE
 * misconfiguration — an entry successor that points straight back at the
 * entry stage (`review.nextStage === "review"`, a self-loop) fail-closes with
 * `exhaustion_target_loops_back` instead of silently exiting.
 */
export function resolveExhaustionTarget(input: {
  loop: ExhaustionLoop;
  token: "nextStage" | "awaiting_human";
  config: PipelineConfig;
  job: AutoJobConfig;
}): { ok: true; target: ExhaustionTarget } | { ok: false; code: "exhaustion_target_loops_back"; detail: string } {
  const { config, job } = input;
  if (input.token === "awaiting_human") {
    return { ok: true, target: "awaiting_human" };
  }
  const explicit = input.loop === "designReview"
    ? job.onExhaustedTarget?.designReview
    : job.onExhaustedTarget?.reviewFix;
  const raw = explicit ?? "nextStage";
  if (raw === "awaiting_human") return { ok: true, target: "awaiting_human" };
  // 238 (CR-1-7): a self-loop-shaped ENTRY successor is a topology defect —
  // canonicalLoopExit's compat fallback would mask it, so it is asserted
  // BEFORE the canonical resolution.
  if (input.loop === "reviewFix" && config.stages["review"]?.nextStage === "review") {
    return {
      ok: false,
      code: "exhaustion_target_loops_back",
      detail: `loop ${input.loop} entry successor "review.nextStage" resolves to the loop's own entry stage ("review") which loops back into the loop itself`,
    };
  }
  const target = canonicalLoopExit(config, input.loop);
  if (target === loopEntryStage(config, input.loop) || (input.loop === "reviewFix" && target === "review")) {
    return {
      ok: false,
      code: "exhaustion_target_loops_back",
      detail: `loop ${input.loop} resolved target "${target}" which loops back into the loop itself`,
    };
  }
  return { ok: true, target };
}

/**
 * Loop ownership for a frozen reason WITHOUT requiring a live job/config —
 * the identity-only projection of {@link resolveExhaustionLoop}.
 *
 * Used by the decision executor where a job may be absent (human track): the
 * review/fix loop is identified by its LEDGER identity or the current stage,
 * the design-review loop by its ACTIVE domain. `null` when neither owns the
 * reason (the caller then keeps its previous default).
 */
export function resolveLoopOwnership(
  meta: SessionMeta,
  reason: string,
): ExhaustionLoop | null {
  if (!EXHAUSTION_REASONS.has(reason)) return null;
  switch (reason) {
    case "design_review_budget_exhausted":
      return isDesignReviewDomainActive(meta) ? "designReview" : null;
    case "no_progress_detected":
    case "max_loop_cycles":
    case "review_loop_budget_exhausted": {
      if (meta.reviewLedger?.loop === "reviewFix" || isReviewFixStage(meta)) return "reviewFix";
      if (isDesignReviewDomainActive(meta)) return "designReview";
      return null;
    }
    default:
      return null;
  }
}

/**
 * The CREATIVE override the decision menu resolves (B16): `?? advance`.
 * An explicit `await-human` keeps the pipeline parked; `stop` is consumed by
 * the routing arm upstream. Returns `null` when the loop policy says `stop`
 * (the caller must then keep the freeze and report, never advance).
 */
export function resolveExhaustedAction(
  job: AutoJobConfig,
  loop: ExhaustionLoop,
): "advance" | "await-human" | "drain" | null {
  const configured = loop === "designReview" ? job.onExhausted?.designReview : job.onExhausted?.reviewFix;
  if (configured === "stop") return null;
  if (configured === "await-human") return "await-human";
  // 240 Phase 3 (Goal 6, DR-1-6): vocabulary alignment with the approved
  // decision set. NOTE (honest scope): `resolveExhaustedAction` has NO consumer
  // in `src/` today — the live drain seam is the freeze-autopilot, so this
  // branch is a parser/menu vocabulary alignment, NOT a second exit.
  if (configured === "drain") return "drain";
  const explicitTarget = loop === "designReview"
    ? job.onExhaustedTarget?.designReview
    : job.onExhaustedTarget?.reviewFix;
  return explicitTarget === "awaiting_human" ? "await-human" : "advance";
}
