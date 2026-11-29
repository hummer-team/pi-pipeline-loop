/**
 * @module resume/resume-continuity
 * 238 (W7): the resume CONTINUITY contract — a resume CONTINUES the run.
 *
 * Three facts it owns:
 * 1. FIELD LISTS: what a resume preserves verbatim (stage-continuity state,
 *    including the fix-loop evidence trio) and what it resets (the
 *    freeze-limit counters ONLY — the run continues, so loop budgets re-arm;
 *    `stageVisitOrder` is NOT here: the visit chain is a visit FACT and stays
 *    monotonically REBUILT by `buildResumeVisitOrder`, while the ROUND
 *    identity travels in `reviewRound`).
 * 2. THE ROUND REBASE: the rebased round MUST share the resume clock with
 *    `meta.stageStartTime` (ONE variable — a second `Date.now()` would break
 *    the `reviewRound.stageStartTime === meta.stageStartTime` identity
 *    invariant, DR-3-1), and the freshness baseline (`enteredAt`) moves UP to
 *    the round report's mtime when that report predates the original entry
 *    (R3-Q1 B: resume continues the round at the moment its evidence exists).
 * 3. THE RESUME MODE: auto / human / refused — decided in the EXECUTION UNIT
 *    (`resumePipeline`) before ANY write, overlay or dispatch (DR-3-3). A job
 *    whose sidecar is dead (`failed`/`completed`/`skipped`) refuses a silent
 *    human downgrade; `meta.autoJob` without a sidecar refuses too. Only an
 *    explicit `--human` degrades deliberately.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { PipelineConfig, ReviewRoundState, SessionMeta } from "../../types";
import type { AutoJobState } from "../auto-pipeline/job-state";
import { codeReviewDocFileName, docsDirsOf, reqBaseFromRequirementDoc } from "../../docs-paths";

/**
 * Fields a resume PRESERVES verbatim (the stage-continuity state). The fix
 * evidence set (`fixInjectedOpenIds` / `reviewReportPathAtFixStart` /
 * `reviewReportHashAtFixStart` / `reviewReportBodyAtFixStart`) must survive
 * PAIRED so a fix-stage resume can still judge the exit (DR-3-2); the body is
 * the whitelist-refusal difference baseline (238 CR-1-3). `reviewRound` is
 * preserved WITH a rebase (see {@link rebaseReviewRoundForResume}).
 */
export const RESUME_PRESERVED_FIELDS: readonly (keyof SessionMeta)[] = [
  "autoJob",
  "continuity",
  "reviewRound",
  "designReview",
  "summaries",
  "reviewLedger",
  "gitInvariantBaseline",
  "fixInjectedOpenIds",
  "reviewReportPathAtFixStart",
  "reviewReportHashAtFixStart",
  "reviewReportBodyAtFixStart",
];

/**
 * Fields a resume RESETS — the freeze-limit counters ONLY. The run continues,
 * so the exhausted-loop ban and the loop/confirm budgets re-arm; the sidecar's
 * `autoResumes` / `noProgressGraceUsed` are reset by `writeJobState`'s resume
 * path (not here).
 */
export const RESUME_RESET_FIELDS: readonly (keyof SessionMeta)[] = [
  "exhaustedLoops",
  "loopCycleCount",
  "loopBudgetExtensionCount",
  "loopBudgetWarned",
  "loopRewindCount",
  "confirmGateDeferredAt",
  "confirmGateReask",
  "confirmGateEscalation",
];

/**
 * Rebase ONE review round onto the resume clock (DR-3-1):
 * - `stageStartTime` = `resumeClock` — the CALLER MUST pass the SAME variable
 *   it writes into `meta.stageStartTime` (a second `Date.now()` breaks the
 *   strict identity equality);
 * - `enteredAt` moves UP to the round report's mtime when the report was
 *   written BEFORE the original entry clock (R3-Q1 B — the report is the
 *   freshness baseline now); otherwise `enteredAt` is unchanged.
 * `index` / `pipelineId` are untouched (the round identity).
 */
export function rebaseReviewRoundForResume(
  round: ReviewRoundState,
  resumeClock: number,
  latestRoundReportMtime: number | null,
): ReviewRoundState {
  return {
    ...round,
    stageStartTime: resumeClock,
    enteredAt: Math.min(round.enteredAt, latestRoundReportMtime ?? round.enteredAt),
  };
}

/** The resolved resume MODE (decided in the execution unit, DR-3-3). */
export type ResumeModeDecision =
  | { kind: "auto" }
  | { kind: "human" }
  | { kind: "refused"; reason: string };

/**
 * The resume MODE decision — the ORDER IS THE CONTRACT:
 * 1. an explicit `--human` wins (deliberate human continuation);
 * 2. a sidecar that is `running` (or the not-yet-started `idle` family) ⇒
 *    `auto` (the job continues — a crashed runner is EXACTLY the case the
 *    resume must pick back up, stale pid or not);
 * 3. a sidecar in a DEAD state (`failed`/`stopped`/`completed`) ⇒ REFUSED
 *    when the resumed run is THAT job's run (`meta.autoJob.jobId` matches) —
 *    no silent human downgrade of a dead job (V15). A stale/foreign sidecar
 *    for a run with NO matching `meta.autoJob` is IGNORED (a plain human run
 *    must not be held hostage by an old finished job's leftovers);
 * 4. `meta.autoJob` with NO sidecar at all ⇒ REFUSED (a zombie job context —
 *    the job must be re-run with `/pipeline-auto` or explicitly continued
 *    with `--human`);
 * 5. otherwise ⇒ `human` (a plain human run resume).
 */
export function resolveResumeMode(input: {
  meta: SessionMeta;
  jobState: AutoJobState | null;
  opts?: { human?: boolean };
}): ResumeModeDecision {
  if (input.opts?.human === true) return { kind: "human" };
  const state = input.jobState;
  if (state !== null) {
    if (state.status === "running" || state.status === "idle") return { kind: "auto" };
    const ownJob = input.meta.autoJob?.jobId === state.jobId;
    if (ownJob) {
      return {
        kind: "refused",
        reason:
          `the auto job sidecar is '${state.status}' (jobId ${state.jobId}) — a finished or failed job must not silently resume as a human run`,
      };
    }
    // A dead sidecar this run does NOT claim: stale leftovers — ignore it.
  }
  if (input.meta.autoJob !== undefined) {
    return {
      kind: "refused",
      reason:
        `the session names auto job '${input.meta.autoJob.jobId}' but no active job sidecar exists — re-run /pipeline-auto, or resume with --human to continue deliberately as a human run`,
    };
  }
  return { kind: "human" };
}

/**
 * The CURRENT round report's mtime (the freshness rebase input), or `null`
 * when no round is recorded or the file is absent.
 */
export function readRoundReportMtime(
  config: Pick<PipelineConfig, "docsDirs" | "docsStageDirs"> & { projectRoot: string },
  meta: SessionMeta,
): number | null {
  const round = meta.reviewRound;
  if (!round) return null;
  const reviewDir = docsDirsOf(config).reviewDir;
  const reportPath = path.join(
    config.projectRoot,
    reviewDir,
    codeReviewDocFileName(reqBaseFromRequirementDoc(meta.requirementDoc ?? ""), round.index),
  );
  try {
    return fs.statSync(reportPath).mtimeMs;
  } catch {
    return null;
  }
}
