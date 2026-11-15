/**
 * @module auto-pipeline/restart-preflight
 * 233 Phase 5 (D14 / R-4.1 / R-4.3): a PURE preflight before `rebuildJobState`.
 *
 * Facts:
 * - A restart rebuilds the sidecar (`counters.designReviewRounds = 0`, docs all
 *   `pending`), so "how many rounds will this job consume before its first
 *   review?" must be derived from the ON-DISK reports via the SAME derivation
 *   function the start/resume stamp uses — never a second `max(...)` copy and
 *   never the pre-rebuild sidecar counter.
 * - Scope: the FIRST doc only (R-4.1) — `createJobState` restarts at
 *   `docs[0]`; later docs still end at the design-review entry where the
 *   runtime budget owns the freeze.
 * - The refusal is advisory-precise (R-4.3): it describes the design-review
 *   ROUND budget only — never "the job will always freeze".
 */

import type { PipelineConfig, PipelineStage } from "../../types";
import type { AutoJobConfig } from "./job-schema";
import type { AutoJobState } from "./job-state";
import { resolveStartStage } from "./resolve-start-stage";
import { derivePlanDocPath } from "./start-stage-evidence";
import { planDocHasConfirmMarker } from "../verify-path-resolver";
import { isDesignReviewStageEnabled } from "../design-review/authorization";
import {
  collectDiskReviewRounds,
  deriveInheritedReviewRounds,
  isReviewBudgetExhausted,
} from "./review-round-derivation";
import { docsDirsOf } from "../../docs-paths";
import * as pathMod from "node:path";
import * as fsMod from "node:fs";

/** Everything the pure verdict needs — collected separately for unit tests. */
export interface RestartPreflightFacts {
  derivedStartStage: PipelineStage;
  designReviewBranchEnabled: boolean;
  derivedConsumedRounds: number;
  maxRounds?: number;
  firstDoc: string;
}

export type RestartPreflightVerdict =
  | { blocked: false }
  | { blocked: true; reason: "budget_exhausted"; message: string };

/**
 * D14: `blocked ⇔ derivedStartStage ∈ {clarify, plan} ∧ designReviewBranchEnabled
 * ∧ isReviewBudgetExhausted(derivedConsumedRounds, maxRounds)`. Later start
 * stages (develop/review/fix) and a disabled design-review branch are NEVER
 * blocked — they would not run the entry at all.
 */
export function evaluateRestartPreflight(facts: RestartPreflightFacts): RestartPreflightVerdict {
  const earlyStart = facts.derivedStartStage === "clarify" || facts.derivedStartStage === "plan";
  if (
    earlyStart
    && facts.designReviewBranchEnabled
    && isReviewBudgetExhausted(facts.derivedConsumedRounds, facts.maxRounds)
  ) {
    return {
      blocked: true,
      reason: "budget_exhausted",
      message: describeRestartBlock(facts),
    };
  }
  return { blocked: false };
}

/**
 * The ONE refusal copy (R-4.3): facts first, both exits, and the "would freeze
 * before dispatching its first review" scoping — the preflight covers the
 * design-review ROUND budget, nothing else (`checkBudget` / `stopConditions` /
 * `hardStop` keep their own runtime semantics).
 */
export function describeRestartBlock(facts: RestartPreflightFacts): string {
  const max = facts.maxRounds ?? 0;
  return (
    `Restart refused: the first document (${facts.firstDoc}) already has ${facts.derivedConsumedRounds} `
    + `design-review report(s) on disk and the job's designReview.maxRounds is ${max} — rebuilding the job `
    + `would reset the round counter, so entering design-review from "${facts.derivedStartStage}" `
    + `would freeze before dispatching its first review. `
    + `Raise designReview.maxRounds above ${max}, or change the job's start stage.`
  );
}

/**
 * Collect the preflight facts from REAL primitives (D14's input contract):
 * the derived start stage of the FIRST doc, whether the design-review branch
 * is enabled, and `derivedConsumedRounds` computed as
 * `deriveInheritedReviewRounds({ sidecarCounter: 0, diskRounds })` — the
 * rebuild zeroes the counter, so the disk floor is the ONLY input (never the
 * pre-rebuild sidecar count).
 */
export async function collectRestartPreflightFacts(
  config: PipelineConfig,
  job: AutoJobConfig,
  raw: string,
  docs: AutoJobState["docs"],
): Promise<RestartPreflightFacts> {
  // R-4.1: the restart restarts at docs[0] — ONLY that doc is evaluated.
  const firstDoc = docs[0]?.doc ?? job.docs.list[0]?.doc ?? "";
  const projectRoot = config.projectRoot;
  const derivedPlan = firstDoc.endsWith(".md") ? derivePlanDocPath(firstDoc) : null;
  const planAbs = derivedPlan !== null ? pathMod.resolve(projectRoot, derivedPlan) : null;
  const planExists = planAbs !== null && fsMod.existsSync(planAbs);
  const planConfirmed = planAbs !== null && planExists && (await planDocHasConfirmMarker(planAbs));
  const { stage } = resolveStartStage(job.defaults.startStage, {
    planPath: planExists && derivedPlan !== null ? derivedPlan : null,
    planConfirmed,
  });
  return {
    derivedStartStage: stage,
    designReviewBranchEnabled: isDesignReviewStageEnabled(config),
    // The rebuild resets `counters.designReviewRounds` to 0 — that is the
    // counter this preflight must assume (never the pre-rebuild sidecar value).
    derivedConsumedRounds: deriveInheritedReviewRounds({
      sidecarCounter: 0,
      diskRounds:
        derivedPlan !== null ? collectDiskReviewRounds(config, derivedPlan) : [],
    }),
    maxRounds: job.designReview.maxRounds,
    firstDoc,
  };
}

/** Injectable seams for `restartJobWithPreflight` (pipeline-auto wiring). */
export interface RestartPreflightInput {
  config: PipelineConfig;
  job: AutoJobConfig;
  raw: string;
  hash: string;
  docs: AutoJobState["docs"];
  jobId: string;
  doc: string;
}

/** Injectable seams for `restartJobWithPreflight` (pipeline-auto wiring). */
export interface RestartJobDeps {
  rebuild: (raw: string, hash: string) => Promise<{ ok: true; state: AutoJobState } | { ok: false; error: string }>;
  audit: (payload: Record<string, string | boolean>) => Promise<void>;
  notify: (message: string) => Promise<void>;
}

export type RestartJobOutcome =
  | { ok: true; state: AutoJobState }
  | { ok: false; blocked: boolean; message: string };

/**
 * The single implementation point all THREE restart entries share (completed
 * branch, drift→`Restart job`, the new `failed` branch): collect → evaluate →
 * blocked ? (audit + refusal, zero writes) : rebuild. The blocked path never
 * touches the sidecar.
 */
export async function restartJobWithPreflight(
  deps: RestartJobDeps,
  input: RestartPreflightInput,
): Promise<RestartJobOutcome> {
  const facts = await collectRestartPreflightFacts(input.config, input.job, input.raw, input.docs);
  const verdict = evaluateRestartPreflight(facts);
  if (verdict.blocked) {
    await deps.audit({
      jobId: input.jobId,
      doc: input.doc,
      derivedRounds: String(facts.derivedConsumedRounds),
      maxRounds: String(facts.maxRounds ?? 0),
      startStage: facts.derivedStartStage,
    });
    await deps.notify(verdict.message);
    return { ok: false, blocked: true, message: verdict.message };
  }
  const rebuilt = await deps.rebuild(input.raw, input.hash);
  if (!rebuilt.ok) return { ok: false, blocked: false, message: rebuilt.error };
  return { ok: true, state: rebuilt.state };
}
