/**
 * @module pipeline-auto
 * 219 Phase 4: `/pipeline-auto` —the ONLY discovery + execution entry for
 * automatic pipelines.
 *
 * Frozen decisions (219_Feat.md 6.5 #1/#2/#11/#13):
 * - No user-supplied path is ever accepted: the menu scans `docs/jobs/*_loop.(yaml|yml)`
 *   and `--job` takes a jobId only (a separator is rejected).
 * - 221 Phase 4: the chained continuation is ONE minimal `/pipeline-auto --next`
 *   (no `--job`, no `--token`); the job id + lock token live in `lock.json` only.
 *   `--token` is still PARSED for backward compatibility.
 * - The runner starts ONE document per invocation: stage progression is owned
 *   by the existing hook chain, never polled here.
 * - Ordering invariants: lock + "another job active" are checked BEFORE
 *   `applyOverlay`; `meta.autoJob` is written AFTER `startNewPipeline`
 *   (buildStartMeta would overwrite it); `docIndex` advances only when a doc
 *   starts.
 */

import * as fs from "node:fs";
import * as pathMod from "node:path";
import type { Command, PipelineConfig, PipelineJsonConfig, PipelineStage, SessionMeta } from "../types";
import { docsDirsOf } from "../docs-paths";
import { CONFIG_DIR_NAME } from "../constants";
import { createPipelineUI } from "../core/pipeline-ui";
import { getFlowState } from "../core/flow-state";
import { advanceConfirmedClarifyOnStartup } from "../core/clarify-startup-advance";
import { startNewPipeline } from "./pipeline-start";
import { safeWriteAuditLog } from "../utils/auditLog";
import { shouldRecordAutoDecision, auditAutoDecision } from "../core/auto-pipeline/auto-audit";
import { parseAutoJob, hashJobBytes, type AutoJobConfig } from "../core/auto-pipeline/job-schema";
// D-8/D-10: ONE enablement predicate shared with the overlay consumers.
import { isDesignReviewStageEnabled } from "../core/design-review/authorization";
import {
  clearPendingContinuation,
  createJobState,
  findJobFileCandidates,
  isValidJobId,
  listRunningJobs,
  markPendingContinuation,
  nextPendingDoc,
  noteDocStage,
  readJobState,
  resolveJobStatePath,
  resolveTrackedJobFile,
  stripJobFileExtension,
  writeJobState,
  type AutoJobState,
} from "../core/auto-pipeline/job-state";
import {
  acquireJobLock,
  applyOverlay,
  getActiveJobId,
  isAutoJobActive,
  readActiveJobContext,
  releaseJobLock,
  type AutoJobSnapshot,
} from "../core/auto-pipeline/config-overlay";
import { NEW_COMMIT_RE } from "../core/naming/doc-naming";
// 220 D5: start-stage resolution + the evidence gate in front of every start.
import { derivePlanDocPath, checkStartStageEvidence } from "../core/auto-pipeline/start-stage-evidence";
import { resolveStartStage } from "../core/auto-pipeline/resolve-start-stage";
// 233 Phase 3 (D12/D14): the ONE derivation point for the inherited review
// budget — the start stamp and the restart preflight share it.
import {
  collectDiskReviewRounds,
  deriveInheritedReviewRounds,
} from "../core/auto-pipeline/review-round-derivation";
// 233 Phase 4 (D6/D7/D11): the pointer-resume read path + the shared
// doc-start bookkeeping + the resumability predicate.
import { readRunMeta } from "../core/resume/run-lookup";
import {
  buildRunningDocEvidence,
  describeNotResumable,
  isResumableRun,
} from "../core/resume/resumability";
import { markDocStarted } from "../core/auto-pipeline/doc-start-bookkeeping";
import { resumePipeline, RESUME_GATE_SOURCES } from "./pipeline-start";
// 233 Phase 5 (D13/D14): `Restart job` behind the budget preflight — ONE
// implementation point shared by the completed, drift and failed entries.
import { restartJobWithPreflight, type RestartPreflightInput } from "../core/auto-pipeline/restart-preflight";
import { planDocHasConfirmMarker } from "../core/verify-path-resolver";
// 224 Phase 1: the auto track dispatches the start-stage executor itself (F1).
import { dispatchAfterResume } from "./pipeline-start";
import { resolveAgentMention } from "../utils/subagent-rpc";
import {
  checkStartDispatchable,
  describeStartDispatch,
  isFatalStartDispatchOutcome,
  isStartStageAlreadyDispatched,
  shouldDispatchStartStage,
  type StartDispatchOutcome,
} from "../core/auto-pipeline/start-stage-dispatch";
// 224 Phase 2: a running doc is never mistaken for "no work left".
import {
  classifyRunningDoc,
  describeAlreadyRunning,
  findRunningDoc,
} from "../core/auto-pipeline/running-doc-guard";
import { probeAgentState } from "../utils/subagents-introspect";
// 219 Phase 5: the ONE terminal transaction (release + audit + rollback + unlock).
import { finalizeJob, handleDocFailure } from "../core/auto-pipeline/finalize";
import { auditAutoDiagnostic, notifyAuto } from "../core/auto-pipeline/diagnostics";
import {
  buildAutoJobMeta,
  readJobFile,
  selectJobFromMenu,
  type JobMenuRow,
} from "./pipeline-auto-menu";

/** Result shape every entry returns (the registry prints `error`/`message`). */
export interface AutoPipelineResult {
  success: boolean;
  message?: string;
  error?: string;
  /**
   * B3 (chained continuation): which side of `acquireJobLock` a FAILED call
   * stopped on.
   * - `pre_lock`: no lock was acquired by THIS call → the pending continuation
   *   record must stay retryable.
   * - `post_lock`: the lock was adopted/acquired → the terminal transaction is
   *   valid (`session_fail`).
   * - `unknown`: the call THREW, so the runner cannot report the phase; the
   *   caller must re-check actual ownership (`readActiveJobContext`) instead of
   *   assuming a side.
   * Absent on success; never inferred from the process-wide lock flag.
   */
  failurePhase?: "pre_lock" | "post_lock" | "unknown";
}

/**
 * Menu choices (project language rule: user-facing copy is English, and the
 * caller compares against these constants instead of repeating literals).
 */
const RESTART_CHOICE = "Restart job";
const CANCEL_CHOICE = "Cancel";
const RESUME_WITH_NEW_JOB_CHOICE = "Resume with the new job file";

/** Parsed command arguments (`pipeline-auto` case in `command-args`). */
export interface PipelineAutoArgs {
  next?: boolean;
  job?: string;
  token?: string;
  raw?: string;
}

/** Minimal ctx surface the command needs (narrowed from ExtensionContext). */
export interface AutoPipelineCommandCtx {
  session?: {
    getMeta?: () => SessionMeta | undefined;
    updateMeta?: (patch: Partial<SessionMeta>) => SessionMeta | undefined;
  };
  ui?: {
    select?: (message: string, options: string[]) => Promise<string | undefined>;
    confirm?: (title: string, message: string) => Promise<boolean>;
    notify?: (message: string, level?: string) => void;
  };
  pi?: unknown;
  _ctx?: unknown;
  /** Present on hosts that can replace the session (used by Phase 5 chaining). */
  newSession?: (opts: { withSession: (replaced: unknown) => Promise<void> }) => Promise<unknown>;
}

export function createPipelineAutoCommand(config: PipelineConfig): Command {
  return {
    name: "pipeline-auto",
    description:
      `Auto pipeline: pick a job from ${docsDirsOf(config).jobsDir}/*.yaml|*.yml and run clarify → plan → develop → review unattended`,
    execute: async (args: Record<string, unknown>, ctx?: unknown): Promise<unknown> =>
      runPipelineAuto(config, args as PipelineAutoArgs, ctx as AutoPipelineCommandCtx),
  };
}

/**
 * Command body: menu (no args) or `--next` resolution (internal).
 */
export async function runPipelineAuto(
  config: PipelineConfig,
  args: PipelineAutoArgs,
  ctx: AutoPipelineCommandCtx,
): Promise<AutoPipelineResult> {
  const jobArgRaw = typeof args.job === "string" ? args.job.trim() : "";
  const jobArg = stripJobFileExtension(jobArgRaw);
  if (jobArg && !isValidJobId(jobArg)) {
    return { success: false, error: `invalid job id "${jobArgRaw}" — pass a jobId, never a path` };
  }
  if (!args.next && !jobArg) {
    return runMenu(config, ctx);
  }
  const resolution = resolveInternalTarget(config, jobArg);
  if (!resolution.ok) {
    if (args.next) {
      // A dispatched continuation that cannot even resolve its target has no
      // owner left (review round 2 issue 3) — leave a receipt in the audit.
      auditAutoDiagnostic("chain_dispatch_unresolved", `Auto-job continuation target unresolved: ${resolution.error}`, {
        jobId: jobArg,
      });
    }
    return { success: false, error: resolution.error };
  }
  const result = await startAutoJob({
    config,
    ctx,
    jobId: resolution.jobId,
    ...(args.token ? { token: args.token } : {}),
    // Phase 5 §6.1: a dispatched `--next` is a CHAINED continuation — the
    // command host performs the session rotation first (`ctx.newSession`).
    ...(args.next ? { continuation: true } : {}),
  });
  if (args.next && !result.success) {
    // Review round 2 (issue 3): the chain has no callback, so the failure must
    // be closed HERE instead of leaving the job `running` with a held lock.
    await closeAbandonedContinuation(config, ctx, resolution.jobId, result.error);
  }
  return result;
}

/**
 * Close a dispatched continuation that could not start the next document
 * (review round 2, issue 3).
 *
 * Guards: only the lock OWNER (this process, this job) may close the job — a
 * dispatch that lost the lock to another terminal must never finalize it.
 */
async function closeAbandonedContinuation(
  config: PipelineConfig,
  ctx: AutoPipelineCommandCtx,
  jobId: string,
  error: string | undefined,
): Promise<void> {
  const active = readActiveJobContext(config.projectRoot, docsDirsOf(config).jobsDir);
  if (!active || active.jobId !== jobId || active.state.status !== "running") return;
  await safeWriteAuditLog(
    "pipeline_auto_chain",
    {
      jobId,
      result: "continuation_start_failed",
      channel: "dispatch",
      reason: error ?? "",
    },
    "warn",
  );
  notifyAuto(
    ctx,
    `Auto job "${jobId}": the continuation could not start the next document — stopping the job (session_fail).`,
  );
  await finalizeJob(ctx as never, config, { stopReason: "session_fail" });
}

/** B3: a failure before `acquireJobLock` leaves the pending record retryable. */
function preLockFailure(error: string): AutoPipelineResult {
  return { success: false, error, failurePhase: "pre_lock" };
}

/**
 * `--next` / `--job` target resolution (M1/M8, F8):
 * 1. `--job <jobId>` → the JOB FILE must exist (first start included; a
 *    missing sidecar is normal and is created by `startAutoJob`).
 * 2. no `--job` → scan: exactly one running job starts it, zero/many refuse.
 */
function resolveInternalTarget(
  config: PipelineConfig,
  jobId: string,
): { ok: true; jobId: string } | { ok: false; error: string } {
  if (jobId) {
    // 222 Phase 4: resolve through the SAME single resolver as the runtime
    // seams, so a job whose directory was moved is still startable by id.
    const jobsDir = docsDirsOf(config).jobsDir;
    const jobPath = resolveTrackedJobFile(
      config.projectRoot,
      jobsDir,
      jobId,
      readJobState(config.projectRoot, jobId)?.jobPath,
    );
    if (!jobId.endsWith("_loop") || !fs.existsSync(jobPath)) {
      // Phase 3 naming rule: only `<name>_loop.yaml` / `<name>_loop.yml` is a
      // startable job file.
      return {
        ok: false,
        error: `auto job "${jobId}" not found — job files must be named <name>_loop.yaml or <name>_loop.yml`,
      };
    }
    return { ok: true, jobId };
  }
  const running = listRunningJobs(config.projectRoot);
  if (running.length === 1) return { ok: true, jobId: running[0]!.jobId };
  if (running.length === 0) {
    return { ok: false, error: "no running auto job — run /pipeline-auto to pick a job file" };
  }
  return {
    ok: false,
    error: `multiple running auto jobs (${running.map((r) => r.jobId).join(", ")}) — clean up .pi/auto_pipeline before continuing`,
  };
}

/** Menu path: scan → select → drift/completed/active guards → start. */
async function runMenu(config: PipelineConfig, ctx: AutoPipelineCommandCtx): Promise<AutoPipelineResult> {
  const selection = await selectJobFromMenu(ctx, config);
  if (selection.kind === "error") return { success: false, error: selection.error };
  if (selection.kind === "cancelled") return { success: true, message: "Auto pipeline cancelled" };

  const row = selection.row;
  if (row.corrupt) {
    return {
      success: false,
      error:
        `auto job "${row.jobId}" progress state is corrupt or uses an unknown schema — ` +
        `inspect/remove ${resolveJobStatePath(config.projectRoot, row.jobId)} before starting`,
    };
  }
  // B6: another job already owns the process-level lock — judged BEFORE the
  // overlay so `liveConfig` is never touched.
  if (isAutoJobActive() && getActiveJobId() !== row.jobId) {
    return { success: false, error: `another auto job is active: ${getActiveJobId()}` };
  }

  const jobFile = readJobFile(row.jobPath);
  if (!jobFile.ok) return { success: false, error: jobFile.error };

  let state = row.state;
  if (row.drifted && state) {
    // 233 Phase 5 (DR-2-6): the four drift outcomes are mapped HONESTLY —
    // only a real cancel (or unparseable bytes) says "cancelled"; a preflight
    // refusal and a rebuild failure are both `{success:false}` with their own
    // copy.
    const resolved = await resolveDrift(row, jobFile.raw, jobFile.hash, config, ctx);
    switch (resolved.kind) {
      case "cancelled":
        return { success: true, message: "Auto pipeline cancelled" };
      case "blocked":
      case "failed":
        return { success: false, error: resolved.message };
      case "rebuilt":
        state = resolved.state;
        break;
    }
  }
  // 233 Phase 5 (D13/D14): BOTH terminal labels get the SAME `Restart job`
  // entry behind the SAME preflight — two explicit branches (the prompt names
  // the terminal fact), one shared transaction, zero forked behavior.
  if (state?.status === "completed") {
    const choice = await ctx.ui?.select?.("This job is already completed.", [RESTART_CHOICE, CANCEL_CHOICE]);
    if (choice !== RESTART_CHOICE) return { success: true, message: "Auto pipeline cancelled" };
    // 219 Phase 4 §2 + review issue 3: the restart choice must REBUILD the sidecar.
    // Clearing a local variable changed nothing: `startAutoJob` re-reads the
    // same terminal sidecar, `pickNextDoc` finds no pending doc and the job
    // ends as `job_completed` ("already finished").
    const restarted = await restartJobWithPreflight(
      {
        // DR-2-6: a rebuild failure (throw from `writeJobState`) is an honest
        // `{ok:false}` outcome — never an "already cancelled" translation.
        rebuild: (raw, hash) =>
          rebuildJobState(config, row, raw, hash).catch((err: unknown) => ({
            ok: false as const,
            error: err instanceof Error ? err.message : String(err),
          })),
        audit: async (payload) => {
          await safeWriteAuditLog("auto_job_restart_blocked_budget", payload, "warn");
        },
        notify: async (message) => {
          ctx.ui?.notify?.(message);
        },
      },
      await terminalRestartPreflightInput(config, row, jobFile, state),
    );
    if (!restarted.ok) return { success: false, error: restarted.message };
  }
  if (state?.status === "failed") {
    // 233 Phase 5 (D13): `failed` had NO menu entry at all — the job fell to
    // `startAutoJob` and finalize skipped it as "already finished". Now the
    // same `Restart job` choice is offered, and the SAME preflight refuses a
    // necessarily-frozen rebuild BEFORE any sidecar write (D14).
    const failLabel =
      state?.stopReason ?? state?.docs.find((d) => d.failReason)?.failReason ?? "unknown";
    const choice = await ctx.ui?.select?.(
      `This job ended as failed (${failLabel}).`,
      [RESTART_CHOICE, CANCEL_CHOICE],
    );
    if (choice !== RESTART_CHOICE) return { success: true, message: "Auto pipeline cancelled" };
    const restarted = await restartJobWithPreflight(
      {
        // DR-2-6: a rebuild failure (throw from `writeJobState`) is an honest
        // `{ok:false}` outcome — never an "already cancelled" translation.
        rebuild: (raw, hash) =>
          rebuildJobState(config, row, raw, hash).catch((err: unknown) => ({
            ok: false as const,
            error: err instanceof Error ? err.message : String(err),
          })),
        audit: async (payload) => {
          await safeWriteAuditLog("auto_job_restart_blocked_budget", payload, "warn");
        },
        notify: async (message) => {
          ctx.ui?.notify?.(message);
        },
      },
      await terminalRestartPreflightInput(config, row, jobFile, state),
    );
    if (!restarted.ok) return { success: false, error: restarted.message };
  }
  return startAutoJob({ config, ctx, jobId: row.jobId });
}

/** 233 Phase 5: the preflight input shape (re-exported type alias for wiring). */
type RestartJobWithPreflightInput = RestartPreflightInput;

/**
 * 233 Phase 5 (D14): the preflight INPUT for the terminal-restart entries —
 * the parsed job facts; a job file that no longer parses degrades to a
 * `blocked:false` verdict path that keeps the honest rebuild failure (it was
 * never a budget question).
 */
async function terminalRestartPreflightInput(
  config: PipelineConfig,
  row: JobMenuRow,
  jobFile: { ok: true; raw: string; hash: string },
  state: AutoJobState | undefined,
): Promise<RestartJobWithPreflightInput> {
  const parsedForPreflight = parseAutoJob(jobFile.raw, row.jobPath);
  return {
    config,
    // A job config is REQUIRED by the preflight; unparseable bytes keep the
    // honest rebuild failure instead of inventing budget facts.
    job: parsedForPreflight.ok
      ? parsedForPreflight.job
      : // Unparseable bytes: a zero-budget config never blocks (the budget
        // predicate is inert at max 0) — the rebuild then reports the honest
        // parse errors instead of inventing budget facts.
        ({
          docs: { list: [], skipCompleted: false, onFailure: "stop" },
          defaults: { startStage: "clarify" },
          designReview: { maxRounds: 0 },
          stopConditions: {},
        } as unknown as AutoJobConfig),
    raw: jobFile.raw,
    hash: jobFile.hash,
    docs: state?.docs ?? [],
    jobId: row.jobId,
    doc: state?.docs[0]?.doc ?? "",
  };
}

/**
 * Replace the sidecar of `row.jobId` with a FRESH state built from the current
 * job bytes (the RESTART choice shared by the completed and drift branches).
 */
async function rebuildJobState(
  config: PipelineConfig,
  row: JobMenuRow,
  raw: string,
  hash: string,
): Promise<{ ok: true; state: AutoJobState } | { ok: false; error: string }> {
  const parsed = parseAutoJob(raw, row.jobPath);
  if (!parsed.ok) return { ok: false, error: parsed.errors.join("\n") };
  const fresh = createJobState({
    jobId: row.jobId,
    // The sidecar keeps the PROJECT-RELATIVE path (on-disk contract unchanged).
    jobPath: pathMod.join(docsDirsOf(config).jobsDir, row.fileName),
    jobHash: hash,
    docs: parsed.job.docs.list,
  });
  await writeJobState(config.projectRoot, fresh);
  return { ok: true, state: fresh };
}

/**
 * `jobHash` drift → three-way choice. 233 Phase 5 (DR-2-6): the return is a
 * DISCRIMINATED union — `cancelled` (user cancel / unparseable bytes, whose
 * user-visible result today is "cancelled" and stays that way), `blocked`
 * (the preflight refused), `failed` (the REBUILD itself failed — never again
 * silently translated into "cancelled"), and `rebuilt`.
 */
type DriftResolution =
  | { kind: "cancelled" }
  | { kind: "blocked"; message: string }
  | { kind: "failed"; message: string }
  | { kind: "rebuilt"; state: AutoJobState };

async function resolveDrift(
  row: JobMenuRow,
  raw: string,
  hash: string,
  config: PipelineConfig,
  ctx: AutoPipelineCommandCtx,
): Promise<DriftResolution> {
  const choice = await ctx.ui?.select?.("The job file changed since this run started.", [
    RESUME_WITH_NEW_JOB_CHOICE,
    RESTART_CHOICE,
    CANCEL_CHOICE,
  ]);
  if (shouldRecordAutoDecision(config)) {
    await safeWriteAuditLog("pipeline_auto_decision", {
      source: "manual",
      gate: "job_hash_drift",
      jobId: row.jobId,
      choice: choice ?? "cancelled",
    });
  }
  if (choice === CANCEL_CHOICE || choice === undefined) return { kind: "cancelled" };

  const parsed = parseAutoJob(raw, row.jobPath);
  if (!parsed.ok) return { kind: "cancelled" };
  if (choice === RESTART_CHOICE) {
    // 233 Phase 5 (D14): the drift `Restart job` runs the SAME preflight as
    // the completed/failed menu branches — one refusal implementation.
    const outcome = await restartJobWithPreflight(
      {
        // DR-2-6: same honest mapping here — a rebuild failure is `failed`,
        // never "cancelled".
        rebuild: (rawBytes, rawHash) =>
          rebuildJobState(config, row, rawBytes, rawHash).catch((err: unknown) => ({
            ok: false as const,
            error: err instanceof Error ? err.message : String(err),
          })),
        audit: async (payload) => {
          await safeWriteAuditLog("auto_job_restart_blocked_budget", payload, "warn");
        },
        notify: async (message) => {
          ctx.ui?.notify?.(message);
        },
      },
      {
        config,
        job: parsed.job,
        raw,
        hash,
        docs: row.state?.docs ?? [],
        jobId: row.jobId,
        doc: row.state?.docs[0]?.doc ?? "",
      },
    );
    if (!outcome.ok) return { kind: outcome.blocked ? "blocked" : "failed", message: outcome.message } as DriftResolution;
    return { kind: "rebuilt", state: outcome.state };
  }

  // "resume with the new job file": keep per-doc statuses aligned BY DOC PATH, then fall back
  // to the first pending doc when the current doc disappeared.
  const previous = row.state!;
  const byDoc = new Map(previous.docs.map((d) => [d.doc, d]));
  const docs = parsed.job.docs.list.map((entry) => {
    const old = byDoc.get(entry.doc);
    return old
      ? { ...old, doc: entry.doc }
      : { doc: entry.doc, status: "pending" as const, updatedAt: Date.now() };
  });
  const currentDoc = previous.docs[previous.docIndex]?.doc;
  const alignedIndex = docs.findIndex((d) => d.doc === currentDoc);
  const next = {
    ...previous,
    jobHash: hash,
    jobTotalDocs: docs.length,
    docs,
    docIndex: alignedIndex >= 0 ? alignedIndex : 0,
    updatedAt: Date.now(),
  };
  await writeJobState(config.projectRoot, next);
  return { kind: "rebuilt", state: next };
}

/**
 * 221 Phase 4: rotate into a NEW session for the chained continuation.
 *
 * The settle seam runs on a hook ctx (`RuntimeCtx`/`ExtensionContext`) which
 * has no `newSession`, so it dispatches the minimal `/pipeline-auto --next`;
 * THIS handler is the only place that can replace the session. Guards:
 * - only a session that ALREADY ran a document rotates (`meta.autoJob` or a
 *   `completed` stage) — the fresh session must start the doc, otherwise the
 *   chain would rotate forever;
 * - the new session starts the pending doc on `session_start` (sidecar pending
 *   record + lock ownership), so this helper injects NO command: it only marks
 *   the pending continuation, opens the session and audits;
 * - a cancelled/failed hop clears the pending record and lets the caller fall
 *   back to the same-session serial (or `session_fail` with
 *   `onSessionFail: "stop"`).
 *
 * @returns the final result when the call is DONE (rotated, or stopped), or
 *   `null` when the caller must continue starting the doc in THIS session.
 */
async function rotateSessionForContinuation(input: {
  config: PipelineConfig;
  ctx: AutoPipelineCommandCtx;
  job: AutoJobConfig;
  jobId: string;
}): Promise<AutoPipelineResult | null> {
  const { config, ctx, job, jobId } = input;
  if (typeof ctx.newSession !== "function") return null;
  if (!job.chain.newSession) return null;

  const meta = ctx.session?.getMeta?.();
  const ranADocument = meta?.autoJob !== undefined || meta?.currentStage === "completed";
  if (!ranADocument) return null;

  // No sidecar → nothing to hand over; let the caller start in this session.
  const state = readJobState(config.projectRoot, jobId);
  if (!state) return null;

  markPendingContinuation(state, "session_start", Date.now());
  try {
    await writeJobState(config.projectRoot, state);
  } catch (err) {
    auditAutoDiagnostic("chain_pending_persist_failed", `Auto job "${jobId}": continuation record could not be written.`, {
      jobId,
      error: String(err),
    }, "error");
    // The sidecar is the ONLY hand-over channel to the new session: rotating
    // without it strands the job `running` (no pending record ⇒ `session_start`
    // does nothing and `reconcilePendingContinuation` is inert). Stay in THIS
    // session instead — the documented same-session serial.
    clearPendingContinuation(state);
    notifyAuto(
      ctx,
      `Auto job "${jobId}": the continuation record could not be written — continuing in this session.`,
      "warning",
    );
    return null;
  }

  const clearPending = async (): Promise<void> => {
    const fresh = readJobState(config.projectRoot, jobId);
    if (!fresh || !clearPendingContinuation(fresh)) return;
    try {
      await writeJobState(config.projectRoot, fresh);
    } catch {
      // The hop already failed; a stale record is reconciled later.
    }
    await safeWriteAuditLog(
      "pipeline_auto_chain",
      { jobId, result: "pending_cleared_on_cancel" },
      "warn",
    );
  };

  let cancelled = false;
  try {
    const result = (await ctx.newSession({
      withSession: async () => {
        // 221: audit-only. The fresh `session_start` starts the doc.
        await safeWriteAuditLog("pipeline_auto_chain", {
          jobId,
          result: "new_session",
          channel: "session_start",
        });
      },
    })) as { cancelled?: boolean } | undefined;
    cancelled = result?.cancelled === true;
  } catch (err) {
    await clearPending();
    auditAutoDiagnostic("chain_new_session_failed", `Auto job "${jobId}": session rotation failed in the command host.`, {
      jobId,
      error: String(err),
    }, "error");
    cancelled = true;
  }

  if (!cancelled) {
    await safeWriteAuditLog("pipeline_auto_chain", {
      jobId,
      result: "new_session",
      channel: "command_new_session",
    });
    return { success: true, message: `Auto job "${jobId}": next doc continued in a new session.` };
  }

  await clearPending();
  await safeWriteAuditLog(
    "pipeline_auto_chain",
    { jobId, result: "cancelled", channel: "command_new_session" },
    "warn",
  );
  if (job.chain.onSessionFail === "stop") {
    await safeWriteAuditLog("pipeline_auto_chain", { jobId, result: "stopped" }, "warn");
    const done = await finalizeJob(ctx as never, config, { stopReason: "session_fail" });
    // The lock is held and the job is terminal now: this is NOT a pre-lock
    // failure. Report the phase honestly (B3) so a future caller cannot retry a
    // job that already reached its terminal transaction.
    return {
      success: false,
      error: done.summary ?? `Auto job "${jobId}" stopped: session_fail`,
      failurePhase: "post_lock",
    };
  }
  // Documented same-session fallback: start the next doc HERE.
  return null;
}

/**
 * Start (or continue) the job: the ONLY place that acquires the lock, applies
 * the overlay and dispatches the first/next document.
 */
export async function startAutoJob(input: {
  config: PipelineConfig;
  ctx: AutoPipelineCommandCtx;
  jobId: string;
  token?: string;
  /**
   * Internal (chained continuation): report the failure to the caller instead
   * of running the terminal transaction, so `session_fail` stays write-once on
   * the chain side (219 Phase 5 §6.2).
   */
  deferFailure?: boolean;
  /**
   * Internal (chained continuation, Phase 5 §6.1): TRUE only for a dispatched
   * `--next`. The command host owns the session rotation, so this call first
   * hops to a new session and lets the fresh session start the document.
   */
  continuation?: boolean;
}): Promise<AutoPipelineResult> {
  const { config, ctx, jobId, token } = input;
  const projectRoot = config.projectRoot;

  if (!isValidJobId(jobId)) {
    return preLockFailure(`invalid job id "${jobId}" — job files must be named <name>_loop.yaml or <name>_loop.yml`);
  }
  if (isAutoJobActive() && getActiveJobId() !== jobId) {
    return preLockFailure(`another auto job is active: ${getActiveJobId()}`);
  }

  // 221 Phase 3: jobId is the FULL stem of `<name>_loop.(yaml|yml)` — never
  // normalized. 223 Phase 3: `.yaml` and `.yml` are peers with `.yaml` winning.
  // 222 Phase 4: the directory comes from `docs.jobsDir`. A job whose directory
  // was moved still resolves through the persisted `state.jobPath`, and the
  // sidecar then records the file that was ACTUALLY read (project-relative when
  // it lives under the project root — the on-disk contract is unchanged).
  const jobsDir = docsDirsOf(config).jobsDir;
  const jobFileCandidates = findJobFileCandidates(projectRoot, jobsDir, jobId);
  if (jobFileCandidates.length > 1) {
    // Both suffixes exist: start the `.yaml` one (resolver order) but leave a
    // visible, non-blocking warning so the duplicate can be cleaned up.
    auditAutoDiagnostic(
      "job_file_suffix_ambiguous",
      `Auto-job "${jobId}" exists as both .yaml and .yml; using ${pathMod.basename(jobFileCandidates[0]!)}.`,
      { jobId },
      "warn",
    );
  }
  const trackedJobPath = resolveTrackedJobFile(
    projectRoot,
    jobsDir,
    jobId,
    readJobState(projectRoot, jobId)?.jobPath,
  );
  // 222 review issue 6: `state.jobPath` stays PROJECT-RELATIVE on disk. A
  // tracked file outside the project root is expressed with a `..`-prefixed
  // relative path (the same convention `listDocCandidates` uses) rather than
  // writing its absolute path back — an absolute sidecar value would silently
  // pin the job to one machine, and a bare absolute path is not the documented
  // on-disk contract.
  const jobRelPath = pathMod.isAbsolute(trackedJobPath)
    ? pathMod.relative(projectRoot, trackedJobPath).split(pathMod.sep).join("/")
    : trackedJobPath;
  const jobFile = readJobFile(trackedJobPath);
  if (!jobFile.ok) {
    // Missing OR unreadable: both mean "no such `<name>_loop.(yaml|yml)` job".
    return preLockFailure(`${jobFile.error} — job files must be named <name>_loop.yaml or <name>_loop.yml`);
  }

  const parsed = parseAutoJob(jobFile.raw, jobRelPath);
  if (!parsed.ok) return preLockFailure(parsed.errors.join("\n"));
  const job = parsed.job;
  if (!job.enabled) {
    return preLockFailure(`auto job "${jobId}" is disabled (enabled: false)`);
  }

  // 220 C-2/B15: `tier: "assisted"` promises the full comparison, which only the
  // design-review verification stage can enforce. Judged at the COMMAND layer
  // (never in `parseAutoJob`, which stays a pure parser) and BEFORE the
  // lock/sidecar, so a misconfigured job leaves no state behind. The overlay
  // only maps decision keys and never enables a stage, so this is equivalent to
  // judging it right after `applyOverlay` — and strictly earlier is safer.
  // D-8/D-10: one shared predicate — a second equivalent check must never exist.
  const drEnabled = isDesignReviewStageEnabled(config);
  if (job.tier === "assisted" && !drEnabled) {
    await safeWriteAuditLog("pipeline_auto_tier_rejected", {
      jobId,
      tier: job.tier,
      reason: "design_review_stage_not_enabled",
    }, "warn");
    return preLockFailure(
      `auto job "${jobId}" rejected: tier "assisted" requires the design-review stage to be enabled`,
    );
  }

  // D-9: the overlay never invents a stage, and a disabled stage is silently
  // reconnected by resolve — an EXPLICIT enablement that cannot happen is a
  // configuration conflict, never a silent skip.
  if (job.designReview.enabled === true && !drEnabled) {
    await safeWriteAuditLog("pipeline_auto_design_review_rejected", {
      jobId,
      reason: "design_review_stage_not_enabled",
    }, "warn");
    return preLockFailure(
      `auto job "${jobId}" rejected: designReview.enabled requires an enabled stages["design-review"] ` +
        "(agentPath, not disabled, verify.require !== false)",
    );
  }
  if (job.tier === "assisted" && job.designReview.enabled === false) {
    await safeWriteAuditLog("pipeline_auto_design_review_rejected", {
      jobId,
      reason: "tier_assisted_cannot_disable_design_review",
    }, "warn");
    return preLockFailure(`auto job "${jobId}" rejected: tier "assisted" cannot disable design-review`);
  }

  if (input.continuation === true) {
    const outcome = await rotateSessionForContinuation({ config, ctx, job, jobId });
    if (outcome) return outcome;
  }

  // 221 Phase 4: no token is required any more — a same-process lock is
  // adopted, another live process is busy, a dead holder is reclaimed.
  const lock = acquireJobLock({
    projectRoot,
    jobId,
    ...(token ? { token, takeover: true } : {}),
  });
  if (!lock.ok) {
    // Error copy is split by CAUSE (F8): a live holder is actionable, a token/
    // lock mismatch points at the lock file. Neither mentions a token to paste.
    // Either way no lock was acquired by THIS call → retryable (B3).
    if (lock.reason === "busy") {
      return preLockFailure(
        `auto job "${jobId}" is held by another process (pid ${lock.holder.pid}); ` +
          "wait or continue there",
      );
    }
    return preLockFailure("auto job lock could not be acquired; check .pi/auto_pipeline/lock.json");
  }

  const state = readJobState(projectRoot, jobId) ?? createJobState({
    jobId,
    jobPath: jobRelPath,
    jobHash: parsed.hash,
    docs: job.docs.list,
  });
  state.status = "running";
  state.jobHash = parsed.hash;
  state.jobPath = jobRelPath;
  state.updatedAt = Date.now();
  await writeJobState(projectRoot, state);

  const started = await startPendingDoc({
    config,
    ctx,
    jobId,
    job,
    state,
    token: lock.token,
    projectRoot,
    deferFailure: input.deferFailure === true,
  });
  // The lock was acquired above: any failure from here on is a POST-lock
  // failure (B3) — the continuation may run the terminal transaction.
  return started.success ? started : { ...started, failurePhase: "post_lock" };
}

/** Pick the next doc (honouring `skipCompleted`) and start it. */
async function startPendingDoc(input: {
  config: PipelineConfig;
  ctx: AutoPipelineCommandCtx;
  jobId: string;
  job: AutoJobConfig;
  state: AutoJobState;
  token: string;
  projectRoot: string;
  deferFailure?: boolean;
}): Promise<AutoPipelineResult> {
  const { config, ctx, jobId, job, state, token, projectRoot } = input;

  // 224 Phase 2 (G2): the FIRST segment — a doc already `running` is never
  // treated as "no work left" (no fake `job_completed`) and no SECOND doc may
  // start either. The guard precedes `pickNextDoc` AND `applyOverlay`, so a
  // refused invocation performs ZERO writes (sidecar baseline: the `updatedAt`
  // ramp `startAutoJob` made before it, nothing else).
  const running = findRunningDoc(state);
  if (running) {
    const meta = ctx.session?.getMeta?.();
    const stage = running.stage;
    const outcome = describeAlreadyRunning({
      jobId,
      totalDocs: state.jobTotalDocs,
      hit: running,
      mode: classifyRunningDoc(running, {
        metaPipelineId: meta?.pipelineId,
        metaStage: meta?.currentStage,
        activeSpawn: stage ? meta?.activeSpawns?.[stage] : undefined,
        hasPendingSpawn: Boolean(stage && meta?.pendingSpawns?.[stage]),
        probeAgent: probeAgentState,
        now: Date.now(),
      }),
    });
    await safeWriteAuditLog("pipeline_auto_already_running", outcome.audit);
    return { success: true, message: outcome.message };
  }

  const target = pickNextDoc(state, job);
  if (!target) {
    await writeJobState(projectRoot, state);
    const done = await finalizeJob(ctx as never, config, { stopReason: "job_completed" });
    return done.skipped
      ? { success: true, message: `Auto job "${jobId}" already finished.` }
      : { success: true, message: done.summary };
  }

  // Sidecar first: persist the overlay snapshot. `docIndex` / doc status are
  // NOT touched yet — they advance only when the doc actually starts (M3).
  const overlay = readOverlayBase(config);
  if (!overlay.ok) {
    return failDoc(input, target.index, overlay.error);
  }
  const existing: AutoJobSnapshot | undefined = state.overlaySnapshot
    ? {
        jobId,
        jobPath: state.jobPath,
        jobHash: state.overlaySnapshot.jobHash,
        appliedAt: state.overlaySnapshot.appliedAt,
        before: state.overlaySnapshot.before,
        entries: state.overlaySnapshot.entries,
      }
    : undefined;
  const snapshot = applyOverlay(
    config,
    overlay.json,
    { ...job, jobHash: state.jobHash, jobId, jobPath: state.jobPath },
    existing,
  );
  state.overlaySnapshot = {
    appliedAt: snapshot.appliedAt,
    jobHash: snapshot.jobHash,
    before: snapshot.before,
    entries: snapshot.entries,
  };
  await writeJobState(projectRoot, state);

  // 233 Phase 4 (D6/D7/D11): the sidecar pointer decides RESUME vs NEW. A doc
  // that already ran once carries its pipelineId — the run it points at is
  // read back from disk and judged by the ONE resumability predicate:
  // resumable ⇒ resume THAT run (budget rides the resume commit); not
  // resumable ⇒ explicit failure (never a silent rebuild); unreadable
  // pointer ⇒ fall through to the existing new-start path (zero drift).
  const ui = createPipelineUI(config);
  const pointerId = state.docs[target.index]?.pipelineId;
  if (pointerId) {
    const lookup = readRunMeta(config, pointerId);
    if (!lookup.meta) {
      await auditAutoDecision(config, {
        gate: "pointer_unreadable",
        jobId,
        doc: target.doc.doc,
        choice: "fallback_new_start",
      });
      // fall through to the new-start path below (3.c)
    } else {
      const diskMeta = lookup.meta;
      const verdict = isResumableRun(diskMeta, {
        flowState: getFlowState(diskMeta),
        stalledEvidence: buildRunningDocEvidence(diskMeta, {
          probeAgent: probeAgentState,
          now: Date.now(),
        }),
        // D7 auto-track lock evidence: the run lock is judged against THIS
        // job (a different job holding the lock ⇒ `run_active`).
        autoLockHeldElsewhere: isAutoJobActive() && getActiveJobId() !== jobId,
      });
      if (!verdict.resumable) {
        // 3.b explicit failure: never rebuild over a run the job still owns.
        const reason = verdict.reason ?? "stage_not_resumable";
        return failDoc(
          input,
          target.index,
          `pointer_run_not_resumable:${reason} — ${describeNotResumable(reason, diskMeta)}`,
        );
      }

      // 3.a resume — the derived budget rides the SAME resume commit (§2.1):
      // `buildResumeMeta` clears `autoJob`, and `dispatchAfterResume` inside
      // the shared unit dispatches design-review from the COMMITTED meta, so
      // the fold MUST be part of that one patch, never a post-call write.
      const resumeDocKey = state.docs[target.index]?.doc ?? String(target.index);
      const resumeDiskRounds = target.doc.doc.endsWith(".md")
        ? collectDiskReviewRounds(config, derivePlanDocPath(target.doc.doc))
        : [];
      const resumeInheritedRounds = deriveInheritedReviewRounds({
        sidecarCounter: state.counters.designReviewRounds?.[resumeDocKey],
        diskRounds: resumeDiskRounds,
      });
      const resumed = await resumePipeline(
        ctx,
        diskMeta,
        config,
        ui,
        target.doc.doc,
        "pipeline_resume_auto",
        undefined,
        {
          gateSource: RESUME_GATE_SOURCES.pipelineResumeAuto,
          autoJobId: jobId,
          autoJob: buildAutoJobMeta({
            jobId,
            jobPath: state.jobPath,
            docIndex: target.index,
            totalDocs: state.jobTotalDocs,
            designReviewMaxRounds: job.designReview.maxRounds,
            totalLoopsBudget: job.stopConditions.maxTotalLoops,
            inheritedDesignReviewRounds: resumeInheritedRounds,
            inheritedLastCountedDesignReviewRound: resumeInheritedRounds,
          }),
        },
      );
      if (resumed.success === false) {
        // D10 (auto side): the shared unit said no — the doc fails with the
        // unit's reason. NEVER fall back to a new start over a live run.
        return failDoc(input, target.index, resumed.error ?? "resume_failed");
      }

      // Bookkeeping == the SAME transaction the new-start path uses (R3's
      // other half: without it the job would re-pick this doc next round).
      // The historical "how this doc first started" evidence is preserved; a
      // doc without one gets its CURRENT stage evidence re-proven (same
      // production primitive as the start gate).
      let resumeEvidence: { basis: string; derivation: "auto" } | undefined;
      if (!state.docs[target.index]!.startStageBasis) {
        const pointerEvidence = await checkStartStageEvidence({
          config,
          meta: { requirementDoc: target.doc.doc },
          startStage: diskMeta.currentStage,
          projectRoot,
          derivation: "auto",
        });
        resumeEvidence = pointerEvidence.ok
          ? { basis: pointerEvidence.basis, derivation: "auto" }
          : undefined;
      }
      markDocStarted(state, {
        index: target.index,
        pipelineId: pointerId,
        stage: diskMeta.currentStage,
        now: Date.now(),
        evidence: resumeEvidence,
      });
      try {
        await writeJobState(projectRoot, state);
      } catch {
        // 233 Phase 4 (D10): a failed sidecar write must NEVER report success —
        // the job does not know the doc is running. No second `failDoc` write
        // on top of a failed disk.
        auditAutoDiagnostic("sidecar_write_failed", "Pointer-resume bookkeeping could not be written.", {});
        return { success: false, error: "pointer_resume_bookkeeping_failed" };
      }
      return {
        success: true,
        message:
          `Auto pipeline resumed: job ${jobId}, doc ${target.index + 1}/${state.jobTotalDocs} ` +
          `(${target.doc.doc}) at stage "${diskMeta.currentStage}" (sidecar pointer).`,
      };
    }
  }

  // D-13 hard rule 4: `enabled: false` is a DELIBERATE topology change — make
  // the branch removal visible in the audit trail (applyOverlay stays a pure
  // write path and never audits).
  const disabledEntry = snapshot.entries.find((e) => e.configPath === "stages.plan.nextStage");
  if (job.designReview.enabled === false && disabledEntry) {
    await safeWriteAuditLog("design_review_disabled_by_job", {
      jobId,
      from: String(disabledEntry.from),
      to: String(disabledEntry.to),
    }, "warn");
  }

  await safeWriteAuditLog("pipeline_auto_start", {
    jobId,
    doc: target.doc.doc,
    docIndex: String(target.index),
    totalDocs: String(state.jobTotalDocs),
  });
  await safeWriteAuditLog("pipeline_auto_job_overlay", {
    jobId,
    jobHash: state.jobHash.substring(0, 12),
    entries: String(snapshot.entries.length),
    reused: String(existing !== undefined),
  });

  // 220 D5: the evidence gate runs BEFORE `startNewPipeline`, so a document can
  // never be attached to another document's plan/commit/report (no fallback to
  // an earlier stage is ever attempted).
  const derivedPlan = target.doc.doc.endsWith(".md") ? derivePlanDocPath(target.doc.doc) : null;
  // A plan path only exists as a FACT when the file does: an absent plan must
  // derive `clarify`, not "a plan without a confirmation marker" (= `plan`).
  const planExists = derivedPlan !== null && fs.existsSync(pathMod.resolve(projectRoot, derivedPlan));
  const facts = {
    planPath: planExists ? derivedPlan : null,
    planConfirmed:
      derivedPlan !== null &&
      planExists &&
      (await planDocHasConfirmMarker(pathMod.resolve(projectRoot, derivedPlan))),
  };
  const requestedStage = target.doc.startStage ?? job.defaults.startStage;
  const { stage, derivation } = resolveStartStage(requestedStage, facts);

  // 227 Phase 6 (D-18): a late start stage BYPASSES the design-review branch.
  // That is allowed (startStage stays honoured), but it must be visible: an
  // `assisted` job that promised the full comparison never runs the loop.
  // "The JSON can actually run design-review" — the shipped template reaches
  // the stage through the menu (`plan.nextStage` stays `develop`), so presence
  // + enablement is the truthful predicate (NOT a plan→design-review edge).
  const drBranchInJson =
    overlay.json.stages?.["design-review"] !== undefined && isDesignReviewStageEnabled(config);
  if (
    job.tier === "assisted"
    && (stage === "develop" || stage === "review" || stage === "fix")
    && drBranchInJson
  ) {
    await safeWriteAuditLog("design_review_skipped_by_start_stage", {
      jobId,
      doc: target.doc.doc,
      startStage: stage,
      derivation,
    }, "warn");
  }
  const evidence = await checkStartStageEvidence({
    config,
    meta: { requirementDoc: target.doc.doc },
    startStage: stage,
    projectRoot,
    derivation,
  });
  if (!evidence.ok) {
    const hint =
      evidence.missing === "plan-confirmed"
        ? "the plan is already confirmed — start from \"develop\" or \"auto\" instead of \"plan\"."
        : evidence.missing === "clarify-confirmation"
          ? "the requirement document has no clarification confirmation yet — start from \"clarify\" (or add the marker) before starting at \"plan\"."
          : null;
    if (hint) {
      ui.notify(ctx as never, `Doc ${target.doc.doc}: ${hint}`);
    }
    await safeWriteAuditLog("pipeline_auto_start_stage_rejected", {
      jobId,
      doc: target.doc.doc,
      startStage: stage,
      missing: evidence.missing,
      onFailure: job.docs.onFailure,
    }, "warn");
    // B8: the missing evidence kind is encoded in `reason` — the shared failure
    // transaction's signature is NOT extended.
    return failDoc(input, target.index, `start_stage_evidence_missing:${evidence.missing}`);
  }

  // 224 Phase 1 (P-A): prove the start stage CAN be dispatched BEFORE the
  // pipeline is created — a failure here never writes meta/sidecar stage
  // fields (no half-started job). The "no live twin" half of the pre-check is
  // an empty set by construction: `buildStartMeta` resets
  // `activeSpawns`/`pendingSpawns`/`spawnedStages`, so the twin judgment is
  // deliberately YAGNI here (the post-start branch still re-checks).
  const dispatchable = shouldDispatchStartStage({ stage, clarifyAdvanceHandled: false })
    ? checkStartDispatchable({ config, stage, pi: (ctx as { pi?: unknown }).pi })
    : ({ ok: true as const });
  if (!dispatchable.ok) {
    await safeWriteAuditLog("pipeline_auto_start_stage_unexecutable", {
      jobId,
      doc: target.doc.doc,
      stage,
      reason: dispatchable.reason,
    }, "warn");
    return failDoc(input, target.index, "start_stage_unexecutable");
  }

  // 233 Phase 3 (R3/D9/D12): the inherited design-review budget is the DISK
  // FLOOR — `max(sidecar counter, on-disk report max round)` — evaluated
  // BEFORE the start so it can ride the SAME meta commit as the start itself
  // (§2.1: the entry freeze predicate reads committed meta, pre-dispatch).
  // A rebuilt sidecar zeroes the counter; the on-disk reports are the only
  // unfalsifiable record of what this document already reviewed.
  const inheritedDocKey = state.docs[target.index]?.doc ?? String(target.index);
  const inheritedDesignReviewRounds = deriveInheritedReviewRounds({
    sidecarCounter: state.counters.designReviewRounds?.[inheritedDocKey],
    diskRounds: derivedPlan !== null ? collectDiskReviewRounds(config, derivedPlan) : [],
  });

  const started = await startNewPipeline(ctx, config, ui, target.doc.doc, stage, undefined, undefined, "auto_job", {
    // 233 Phase 2/3 (D8/F2/D12): `buildStartMeta` clears `meta.autoJob`, so the
    // start point CANNOT read the job id or the budget from meta — the runner
    // passes BOTH explicitly and they enter meta in the ONE start commit
    // (never a post-start backfill; §2.1 contract 1).
    autoJobId: jobId,
    autoJob: buildAutoJobMeta({
      jobId,
      jobPath: state.jobPath,
      docIndex: target.index,
      totalDocs: state.jobTotalDocs,
      designReviewMaxRounds: job.designReview.maxRounds,
      totalLoopsBudget: job.stopConditions.maxTotalLoops,
      inheritedDesignReviewRounds,
      inheritedLastCountedDesignReviewRound: inheritedDesignReviewRounds,
    }),
  });
  if (!started.success) {
    return failDoc(input, target.index, started.error ?? "start_failed");
  }

  // 226 review #1 (High): the startup clarify round — and its failure
  // accounting — writes the sidecar DURING `startNewPipeline`
  // (`noteClarifyStartupDispatch` / `noteClarifyStartupChannelFailure`). The
  // `state` read before the start is therefore STALE: writing it back would
  // clobber `clarifyRounds` / `clarifyStalls` / freeze counters, and could even
  // resurrect a job the accounting already finalised. Re-read the sidecar,
  // adopt its facts, and never overwrite a state that left `running`.
  const persisted = readJobState(projectRoot, jobId);
  // 226 review round 2 (issue 1): a failure that kept the JOB `running`
  // (`docs.onFailure: continue`) still took THIS document away from the start:
  // the shared transaction finalised it (`docs[index].status = "failed"`), may
  // have scheduled the next hop (`pendingContinuation`) or even started the next
  // doc in this very process (`docIndex` advanced). Writing the pre-start state
  // back would then resurrect a failed doc, produce TWO `running` docs, or clear
  // a hop that was just queued. Any of those facts means this start lost the doc.
  const persistedDoc = persisted?.docs[target.index];
  const supersededByFailureAccounting =
    persisted !== null &&
    (persistedDoc === undefined ||
      persistedDoc.status !== "pending" ||
      persisted.docIndex !== state.docIndex ||
      (persisted.pendingContinuation !== undefined && state.pendingContinuation === undefined));
  if (persisted && (persisted.status !== "running" || supersededByFailureAccounting)) {
    await safeWriteAuditLog("pipeline_auto_start_terminated", {
      jobId,
      doc: target.doc.doc,
      status: persisted.status,
      stopReason: persisted.stopReason ?? "",
      ...(supersededByFailureAccounting ? { reason: "superseded_by_failure_accounting" } : {}),
    }, "warn");
    return {
      success: false,
      error:
        persisted.stopReason ??
        persistedDoc?.failReason ??
        "job_terminated_during_start",
    };
  }
  if (persisted) Object.assign(state, persisted);

  // 233 Phase 4 (R3): the ONE doc-start bookkeeping transaction — shared with
  // the pointer-resume path below; a second divergent copy is forbidden.
  markDocStarted(state, {
    index: target.index,
    pipelineId: started.pipelineId!,
    stage,
    now: Date.now(),
    // 220 D5: the evidence the start stage was verified against (B7) — same
    // resolved value that was handed to `startNewPipeline` (H4 consistency).
    evidence: { basis: evidence.basis, derivation },
  });
  await writeJobState(projectRoot, state);

  // 223 Phase 2: the document already carried a model-confirmation marker, so the clarify
  // executor was NOT spawned — the advance was deferred until the autoJob
  // contract (above) holds. Now run it in this same command round.
  let advanceSuffix = "";
  if (started.clarifyAdvancePending === true) {
    const freshMeta = ctx.session?.getMeta?.();
    if (freshMeta) {
      const advanceOutcome = await advanceConfirmedClarifyOnStartup(
        {
          session: {
            getMeta: () => ctx.session?.getMeta?.(),
            updateMeta: (patch) => ctx.session?.updateMeta?.(patch),
          },
          ...(ctx.pi !== undefined ? { pi: ctx.pi } : {}),
        },
        config,
        freshMeta,
        createPipelineUI(config),
      );
      advanceSuffix = advanceOutcome.advanced && advanceOutcome.toStage
        ? `; clarify confirmed → advanced to ${advanceOutcome.toStage}`
        // A refused advance never rolls the started doc back: the existing
        // settle semantics own the refusal.
        : `; clarify advance skipped (${advanceOutcome.reason ?? "not_advanced"})`;
    } else {
      advanceSuffix = "; clarify advance skipped (session_meta_unavailable)";
    }
  }

  // 224 Phase 1 (F1): the auto job must dispatch THIS start stage's executor
  // in the same command round. The judgment basis is the START stage (never a
  // re-read of `meta.currentStage` — the 223 clarify→plan advance would then be
  // dispatched twice). A stage the startup advance already dispatched is skipped.
  let dispatchSuffix = "";
  if (started.clarifyAdvancePending !== true && shouldDispatchStartStage({ stage, clarifyAdvanceHandled: false })) {
    const freshMeta = ctx.session?.getMeta?.();
    if (freshMeta) {
      // Defensive pre-check (pure): a visit stamp for THIS stage/visit time
      // means the executor was already dispatched in this visit (unreachable
      // right after buildStartMeta's reset) — never a twin.
      const outcome: StartDispatchOutcome =
        isStartStageAlreadyDispatched(freshMeta, stage)
          ? "already_running"
          : await dispatchAfterResume(
              ctx, config, ui, freshMeta, target.doc.doc, undefined, { startedBy: "auto_job" },
            );
      if (isFatalStartDispatchOutcome(outcome)) {
        await safeWriteAuditLog("pipeline_auto_start_stage_unexecutable", {
          jobId,
          doc: target.doc.doc,
          stage,
          outcome,
          pipelineId: started.pipelineId ?? "unknown",
        }, "warn");
        return failDoc(input, target.index, "start_stage_unexecutable");
      }
      const agentName = resolveAgentMention(config, stage) ?? "(unconfigured agent)";
      dispatchSuffix = `; ${describeStartDispatch(outcome, { stage, agentName })}`;
    } else {
      // Fail-open (224 F1, code_spec §3): the session truth vanished between
      // start and dispatch, so no executor can be proven dispatched. Record ONE
      // audit and say so in the message — a silent "Auto pipeline started"
      // would be exactly the false success this bug is about. Never fatal: the
      // pipeline already exists and `/pipeline-resume` can recover it.
      await safeWriteAuditLog("pipeline_auto_start_stage_unexecutable", {
        jobId,
        doc: target.doc.doc,
        stage,
        reason: "no_meta",
        pipelineId: started.pipelineId ?? "unknown",
      }, "warn");
      dispatchSuffix = "; start-stage dispatch skipped (session_meta_unavailable)";
    }
  }

  return {
    success: true,
    message: `Auto pipeline started: job ${jobId}, doc ${target.index + 1}/${state.jobTotalDocs} (${target.doc.doc})${advanceSuffix}${dispatchSuffix}`,
  };
}

/**
 * First doc still pending, honouring `skipCompleted`: a doc whose file name
 * matches `NEW_COMMIT_RE` counts as already shipped and is marked `skipped`.
 */
function pickNextDoc(
  state: AutoJobState,
  job: AutoJobConfig,
): { index: number; doc: AutoJobConfig["docs"]["list"][number] } | null {
  if (job.docs.skipCompleted) {
    for (const [index, progress] of state.docs.entries()) {
      if (progress.status !== "pending") continue;
      if (NEW_COMMIT_RE.test(progress.doc)) {
        progress.status = "skipped";
        progress.updatedAt = Date.now();
      }
    }
  }
  const next = nextPendingDoc(state);
  if (!next) return null;
  const doc = job.docs.list[next.index];
  if (!doc) return null;
  return { index: next.index, doc };
}

/** Read the JSON document the live config was resolved from. */
function readOverlayBase(
  config: PipelineConfig,
): { ok: true; json: PipelineJsonConfig } | { ok: false; error: string } {
  const jsonPath = config.configSourcePath ?? pathMod.join(config.projectRoot, CONFIG_DIR_NAME, "pipeline_loop.json");
  try {
    const raw = fs.readFileSync(jsonPath, "utf8");
    return { ok: true, json: JSON.parse(raw) as PipelineJsonConfig };
  } catch (err) {
    return { ok: false, error: `config source unreadable for overlay: ${jsonPath} (${String(err)})` };
  }
}

/**
 * Doc-level failure → the shared `handleDocFailure` (Phase 5): receipt +
 * release + `onFailure` scheduling. `docIndex` stays where it was (M3); the
 * attempted doc is passed explicitly so the receipt is correct.
 */
async function failDoc(
  input: Parameters<typeof startPendingDoc>[0],
  docIndex: number,
  reason: string,
): Promise<AutoPipelineResult> {
  const { config, ctx, job, state } = input;
  if (input.deferFailure) {
    // Record the attempt, hand the decision back to the caller (chain side).
    const progress = state.docs[docIndex];
    if (progress) {
      progress.status = "failed";
      progress.failReason = reason;
      progress.updatedAt = Date.now();
    }
    state.updatedAt = Date.now();
    await writeJobState(config.projectRoot, state);
    return { success: false, error: reason };
  }
  const result = await handleDocFailure(ctx as never, config, state, job, {
    outcome: "failed",
    reason,
    docIndex,
  });
  if (result.skipped) {
    return { success: false, error: `Auto job doc failed: ${reason}` };
  }
  // The job is still running only when `onFailure:continue` started the next
  // doc; any other outcome is terminal for this invocation.
  const live = readJobState(config.projectRoot, input.jobId);
  const continued = live?.status === "running";
  return {
    success: continued,
    message: result.summary,
    ...(continued ? {} : { error: result.summary }),
  };
}

/** Hashes a job file's bytes (re-exported for the menu/tests). */
export function hashJobFile(jobPath: string): string | null {
  try {
    return hashJobBytes(fs.readFileSync(jobPath, "utf8"));
  } catch {
    return null;
  }
}
