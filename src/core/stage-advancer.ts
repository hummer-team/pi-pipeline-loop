/**
 * @module stage-advancer
 * Factory for the `stage_advance` tool.
 * Transitions the pipeline from the current stage to the next stage
 * defined in the project's PipelineConfig.
 *
 * Phase 0 (121_PipelineFlow): embeds a verification gate — when the current
 * stage has `verify.require=true`, the tool runs `runVerification` before
 * advancing. Also supports an optional `nextStage` parameter for conditional
 * branching (e.g. review → fix vs review → completed).
 *
 * Phase 3 (162): adds the post-verify confirmation gate (confirm gate).
 * The confirm gate presents a TUI dialog after verify passes, allowing the user
 * to approve & advance, reject & rework, or cancel. Supports three modes:
 * - auto: plugin auto-writes bilingual marker, advance proceeds (current behavior)
 * - manual: TUI dialog presented, user chooses action
 * - smart: agent self-assesses complexity via `needConfirm` parameter
 *
 * Small helper functions are decomposed to prevent any single function from
 * growing too large (R3-Q2 implementation constraint).
 */

import * as fs from "node:fs/promises";
import * as fsPathSync from "node:fs";
import type { PipelineConfig, Tool, SessionMeta, PipelineStage, ExecFn, ConfirmMode, StageConfig } from "../types";
// 225 Phase 3: review executor liveness (shared with the settle-side exit gate).
import { isReviewExecutorLive } from "./review-exit-gate";
// review/fix-loop no-progress detection + freeze signaling.
import { noteReviewRoundOutcome, resolveReviewVerdict } from "./auto-pipeline/review-no-progress";
import { createPipelineUI, syncStageStatusBar } from "./pipeline-ui";
import { runVerification, precheckRequiredFiles, resolvePlanDocPath, planDocHasConfirmMarker } from "./auto-verifier";
import { autoAdvanceAfterVerify } from "./verify-advance";
// 210 Phase 4: single-point stage-exit / run-aggregate evidence for audit enrichment
import {
  collectStageExitEvidence,
  recordStageStats,
  serializeStageStats,
  collectRunAggregate,
} from "./stage-evidence";
// 210 Phase 7: stage-exit usage drain + `stage_usage` audit fields.
import { takeStageUsageAuditFields } from "./usage-recorder";
// 221 Phase 2: one-shot human completion release.
import { finalizeHumanPipelineCompletion } from "./human-completion";
import { extractAssistantMessages, extractToolCallRecords, strictCommitMeta, expectedFromCurrent } from "./session-state";
import { stageMigrationResetCounters } from "./stage-exit/migration-reset";
import { applyVerifyFail } from "./verify-advance";
import { protectedFixReportHash } from "./verifiers/fix-report-edit-verifier";
import { safeWriteAuditLog, safeWriteStageAudit, writeAuditLog, setAuditPipelineContext } from "../utils/auditLog";
// 194 Phase 3 (C5): caller gate + bound atomic commits
import { gateStageToolCall, applyDeclarationRelay } from "./stage-executor/tool-consumption";
import {
  boundActiveRun,
  commitBoundGateWrite,
  commitBoundStageExit,
} from "./stage-executor/transition-commit";
import { checkStageSummaryHash } from "../utils/summary-hash";
import { DEFAULT_CONFIRM_MAX_REJECTIONS, DEFAULT_SPAWN_WAIT_TIMEOUT_MS, DECISION_DISMISS_INTERRUPT_MS, AUDIT_THROTTLE_WINDOW_MS, DEFAULT_DESIGN_DIR } from "../constants";
import { buildPlanDocGlob, docsDirsOf, codeReviewDocFileName, reqBaseFromRequirementDoc } from "../docs-paths";
import { shouldEmitWithinWindow } from "../utils/audit-throttle";
import { findLatestReviewReport } from "../utils/review-conclusion";
import { spawnStageSubagent, resolveAgentMention } from "../utils/subagent-rpc";
// 240 Phase 1 (Goal 2): the shared live-executor exit guard (tool exit + the
// confirm-reject routing seam).
import { checkExecutorExitLiveness } from "./executor-exit-guard";
import { recordStageVisit, effectiveMax } from "../utils/stage-visit";
// 227 review fix (issue 2): rebind the review ROUND ledger on `reenter`.
import { ensureReviewRound, allocateReviewRoundForCommit } from "../utils/review-round";
// 219 Phase 5 (Seam A): auto-aware visits (loop brake). The `→ design-review`
// menu entry deliberately keeps the plain helper (it is NOT a loop edge).
import { recordAutoAwareStageVisit, finalizeOnSoftStop } from "./auto-pipeline/stop-policy";
import { isDormant, DORMANT_NO_PIPELINE_MESSAGE } from "./dormancy";
// 210 Phase 3: the confirm-stall convergence is gated on the decision policy
// (`isDecisionPolicyEnabled`), so an unconfigured project keeps baseline behaviour.
import { isDecisionPolicyEnabled } from "./decision-policy/policy-config";
// 210 Phase 2: re-arm the stage clocks on a successful advance (requirement 5.4).
import { armStageWatchdog, clearStageWatchdog } from "./stage-watchdog";
import { anyTopLevelRunning } from "../utils/subagents-introspect";
import { anyActiveSpawnEvidence, scanActiveSpawnEvidence } from "../utils/spawn-evidence";
import { detectSessionRole } from "./session-role";
// 212 Phase 0: provable owner-session resolution (no "" bindings).
import { resolveOwnerSessionFile } from "./design-review/owner-evidence";
import { coordinateDesignReview } from "./design-review/coordinator";
// 193 Phase 3 (task 1): shared safe coordinator-context builder
import { createDesignReviewRuntimeContext } from "./design-review/runtime-context";
// 193 Phase 3 (task 6): RECHECK barrier for ordinary forward releases
import { checkRecheckForwardRelease } from "./design-review/flow-decision-guard";
// 193 Phase 0: single honest consumer for design-review coordinator results
import { consumeDesignReviewResult } from "./design-review/entry-result";
import { createInitialState, computeHash } from "./design-review/state";
// 211 Phase 1: one-shot arm credential for the child-suppressed confirm gate
import { armConfirmGateEscalation, clearConfirmGateEscalation } from "./confirm-gate-escalation";
import { describeInvalidNextStage } from "../utils/guard-conflict-report";
import { buildStageSequence, resolveLegalNextStage } from "../utils/stage-sequence";
// 227 Phase 2 (D-8): every design-review entry/exit rides the domain seam.
import {
  authoriseDesignReviewEntry,
  designReviewEntryPatch,
  dispatchDesignReviewEntry,
  type DesignReviewEntryAuth,
} from "./design-review/entry-automation";
import { stopAutoDocOnHardFailure } from "./auto-pipeline/stop-policy";
// 238 (W9): the ONE shared fix-exit evidence guard (whitelist + dispositions
// + no-op + commits) — used by BOTH fix exits.
import { checkFixExitEvidence } from "./fix-exit-evidence";
// 238 (W4/W12): the review-declaration report gate + unified feedback emission.
// 238 (CR-2-2): `deriveGateDataFromLedger`/`extractGateDataLines` feed the
// one-shot V7 archive record written at the declaration gate.
import {
  validateCodeReviewReport,
  deriveGateDataFromLedger,
  extractGateDataLines,
  type CodeReviewViolation,
} from "./code-review/report-contract";
import {
  buildCodeReviewReportEnvelope,
  buildCodeReviewReportFeedback,
} from "./code-review/report-feedback";
import { emitFeedback, type FeedbackEnvelope } from "./feedback/envelope";
// 227 Phase 5 (D-11/D-12): the five-evidence completion gate.
import { enforceCompletionGate } from "./auto-pipeline/completion-gate";
// 262 Phase 1 (Q2-A): the shared ④ → fix redirect seam.
import { routeCompletionGateFixRedirect } from "./auto-pipeline/completion-gate-redirect";

/**
 * 227 Phase 3 (D-4): human-readable cause for a rejected forward target.
 * The caller always appends the configured sequence.
 */
function describeLegalNextStageFailure(
  reason: "unknown_stage" | "not_successor" | "same_stage" | "terminal_reserved" | "awaiting_human_in_auto",
): string {
  switch (reason) {
    case "same_stage":
      return "cannot advance to the same stage — use stage_advance({ reenter: true }) to re-enter it.";
    case "terminal_reserved":
      return '"completed" is written by the plugin after the completion gate.';
    case "awaiting_human_in_auto":
      return '"awaiting_human" is not available in an auto job.';
    case "not_successor":
      return "not the configured next stage.";
    case "unknown_stage":
      return "not defined in pipeline config.";
  }
}

// ─── Confirm Gate Types (Phase 3 — 162) ──────────────────────────────────────

/**
 * Result of the confirm gate check.
 * - "no-gate": gate not triggered (e.g. marker already present, auto mode, etc.)
 * - "handled": gate was triggered and handled (action disambiguates the outcome)
 */
export type ConfirmGateResult =
  | { result: "no-gate" }
  | { result: "handled"; action: "advanced" | "routed" | "pending" | "aborted"; toStage?: PipelineStage; deferred?: true };

/**
 * Build the plan-stage content-pattern rule used for the bilingual confirm
 * marker, for a given design directory (222 Phase 1).
 *
 * The rule must point at the CONFIGURED deliverables directory, otherwise a
 * customised `docs.designDir` leaves the real plan document un-guarded.
 *
 * @param designDir - Resolved design directory (project-relative)
 */
export function buildPlanConfirmMarkerRule(
  designDir: string = DEFAULT_DESIGN_DIR,
): { path: string; pattern: string } {
  return { path: buildPlanDocGlob(designDir), pattern: "^## (用户确认|User Confirmation)" };
}

/**
 * The plan-stage content-pattern rule used for the bilingual confirm marker
 * (default design directory).
 *
 * Exported for use by agent-settled.ts when constructing deferContentPatterns.
 *
 * @deprecated 222 Phase 1: kept for back-compat / default-directory callers.
 * Use `buildPlanConfirmMarkerRule(docsDirsOf(config).designDir)` instead.
 */
export const PLAN_CONFIRM_MARKER_RULE = buildPlanConfirmMarkerRule();

/**
 * Regex matching the plugin-written plan confirm marker (bilingual).
 *
 * Single source of truth shared by the confirm gate's no-gate check and the
 * pending-gate predicate (`detectPendingConfirmGate`) so their judgments cannot
 * drift. Not global — `.test()` stays stateless across calls.
 */
export const CONFIRM_MARKER_RE = /^## (?:用户确认：确认无误|User Confirmation: Confirmed)/m;

// ─── Confirm Gate Helper Functions (Phase 3 — 162) ───────────────────────────

/**
 * Determines whether the plan marker rule should be deferred for this stage.
 * Returns true when currentStage is "plan" AND confirm is configured AND mode is not "auto".
 * Used by callers (agent-settled, stage-advancer) to construct deferContentPatterns.
 *
 * The `currentStage` parameter ensures the deferral only applies during plan
 * stage verification — without it, the function would incorrectly return true
 * for review/manual (relying on path mismatch as a safety net).
 */
export function shouldDeferPlanMarkerRule(currentStage: PipelineStage, stageConfig: StageConfig): boolean {
  return currentStage === "plan"
    && stageConfig.confirm !== undefined
    && stageConfig.confirm.mode !== undefined
    && stageConfig.confirm.mode !== "auto";
}

/**
 * Resolves the effective max rejections cap for a stage's confirm gate.
 * Priority: stage-level maxRejections > global maxConfirmRejections > default (5).
 */
export function resolveConfirmMaxRejections(config: PipelineConfig, stageConfig: StageConfig): number {
  return stageConfig.confirm?.maxRejections ?? config.maxConfirmRejections ?? DEFAULT_CONFIRM_MAX_REJECTIONS;
}

/**
 * Resolves the stage document path for writing confirm markers.
 * - plan: uses resolvePlanDocPath
 * - review: returns the latest code review report path
 * Returns null if no path can be resolved.
 *
 * 238 (DR-2-2 口径标注): the `findLatestReviewReport` fallback here is ONLY
 * for confirm-marker writes and read-only display. It MUST NEVER be used for
 * evidence capture, whitelist baselines or ledger evaluation — those paths
 * resolve the CURRENT round's report by its identity
 * (`Code_Review_{reqBase}_{round}.md`), never by mtime.
 */
async function resolveStageDocPath(
  config: PipelineConfig,
  meta: SessionMeta,
  stage: PipelineStage,
): Promise<string | null> {
  if (stage === "plan") {
    return resolvePlanDocPath(config, meta);
  }
  if (stage === "review") {
    // Delegate to shared review report finder (DRY with review-conclusion.ts)
    // 222 Phase 1: the resolved review directory drives the scan.
    // 238 (DR-2-2): confirm-marker/display scope ONLY — never evidence capture,
    // never a whitelist baseline, never ledger evaluation.
    return findLatestReviewReport(config.projectRoot, docsDirsOf(config).reviewDir);
  }
  return null;
}

/**
 * 238 (W4/V14/DR-1-9): the review-declaration REPORT gate.
 *
 * Runs at `stage_advance` when the CURRENT call would declare a conclusion or
 * leave the review stage. Validates the CURRENT round's report
 * (`Code_Review_{reqBase}_{round}.md`) against the report contract; any
 * defect yields immediate executable feedback (`emitFeedback`) and a failed
 * result that produces NO round facts: no `reviewLedger` write, no round
 * allocation, no streak accounting, no freeze, no advance (I2).
 *
 * Identity rules (V14 / DR-3-9):
 * - `meta.reviewRound?.index === undefined` ⇒ `round_identity_mismatch`
 *   feedback — a missing round is NEVER mechanically completed (`?? 1` is
 *   forbidden);
 * - the expected path is the round-identity path; the on-disk report family
 *   is scanned for `siblingRoundIndices` so a round mis-identification
 *   (e.g. round 1 vs `_3.md` on disk) is reported as `round_identity_mismatch`.
 *
 * A missing report file yields a `review_report_missing` feedback (expected
 * path + minimal shape) — feedback, never a freeze.
 */
async function gateReviewDeclaration(
  config: PipelineConfig,
  ctx: Parameters<NonNullable<Tool["execute"]>>[1] extends infer C ? NonNullable<C> : never,
  meta: SessionMeta,
): Promise<{
  success: false;
  reviewReportInvalid: boolean;
  message: string;
  currentStage: PipelineStage;
  violations: CodeReviewViolation[];
} | undefined> {
  const round = meta.reviewRound?.index;
  const reqBase = reqBaseFromRequirementDoc(meta.requirementDoc ?? "");
  const reviewDir = docsDirsOf(config).reviewDir.replace(/\/+$/, "");

  // Scan the on-disk report family for sibling round indices (V14 evidence).
  const siblingRoundIndices: number[] = [];
  try {
    const prefix = `Code_Review_${reqBase}_Develop_Commit_`;
    for (const entry of await fs.readdir(`${config.projectRoot}/${reviewDir}`)) {
      const m = new RegExp(`^${prefix}(\\d+)\\.md$`).exec(entry);
      if (m && m[1] !== undefined) siblingRoundIndices.push(Number(m[1]));
    }
  } catch {
    // Directory absent ⇒ no siblings; the expected-path check below reports.
  }

  if (round === undefined) {
    // DR-3-9 + 238 CR-1-1: a missing round is an identity defect, never `?? 1`
    // and NEVER a pass-through: the refusal is UNCONDITIONAL — "no round and
    // no on-disk reports" is exactly the state where a review declaration
    // could previously leave the stage with zero validation and zero round
    // facts. The review executor must produce this round's compliant report
    // (which allocates the round) before declaring anything.
    const envelope: FeedbackEnvelope = {
      code: "round_identity_mismatch",
      expected:
        "a review round recorded for this visit — produce this round's compliant code-review report first so the round is allocated",
      actual: "no review round is recorded for the current visit (meta.reviewRound is absent)",
      location: "meta.reviewRound",
      fixTarget:
        "let the review executor write the compliant Code_Review_{reqBase}_{round}.md report for THIS visit, then declare the conclusion again",
      ownerStage: "review",
    };
    await emitFeedback({ envelope, meta, session: ctx.session });
    await safeWriteStageAudit(config, "review_report_gate_blocked", meta, {
      reason: "round_identity_mismatch",
    }, "warn");
    return {
      success: false,
      reviewReportInvalid: true,
      message:
        "Review declaration refused: no review round is recorded for this visit. " +
        "Produce the round's compliant code-review report first (the round is allocated with it), then declare again.",
      currentStage: meta.currentStage,
      violations: [],
    };
  }

  const expectedRelative = `${reviewDir}/${codeReviewDocFileName(reqBase, round)}`;
  const expectedPath = expectedRelative.startsWith("/") ? expectedRelative : `${config.projectRoot}/${expectedRelative}`;

  let content: string | null = null;
  try {
    content = await fs.readFile(expectedPath, "utf-8");
  } catch {
    content = null;
  }

  if (content === null) {
    // DR-1-6: the meta round is absent from the on-disk report family — the
    // ROOT defect is the round identity, not a missing file.
    if (siblingRoundIndices.length > 0 && !siblingRoundIndices.includes(round)) {
      const envelope: FeedbackEnvelope = {
        code: "round_identity_mismatch",
        expected: `this round's report at ${expectedRelative} (the meta round ${round} must be the one on disk)`,
        actual: `on-disk rounds: ${siblingRoundIndices.slice().sort((a, b) => a - b).join(", ")} — none matches round ${round}`,
        location: expectedRelative,
        fixTarget: `re-align the round identity (the round ledger vs the on-disk Code_Review_{reqBase}_{round}.md family), then write round ${round}'s report at ${expectedRelative}`,
        ownerStage: "review",
      };
      await emitFeedback({ envelope, meta, session: ctx.session });
      await safeWriteStageAudit(config, "review_report_gate_blocked", meta, {
        reason: "round_identity_mismatch",
        expectedPath: expectedRelative,
      }, "warn");
      return {
        success: false,
        reviewReportInvalid: true,
        message:
          `Review declaration refused: round identity mismatch. The recorded round is ${round}, but the on-disk report family is ` +
          `${siblingRoundIndices.slice().sort((a, b) => a - b).join(", ")}. Produce round ${round}'s report at ${expectedRelative}, then declare again.`,
        currentStage: meta.currentStage,
        violations: [],
      };
    }
    const envelope: FeedbackEnvelope = {
      code: "review_report_missing",
      expected: `this round's report at ${expectedRelative} (minimal shape: pipeline identity row, Summary with ` +
        "`Scope for this round`, Issues (or the exact sentinel `None`), `## Issue Ledger`, a parseable verdict line, " +
        "and the `Open blocking:` / `Open ids:` gate-data lines)",
      actual: `the expected report file does not exist (on-disk rounds: ${siblingRoundIndices.length > 0 ? siblingRoundIndices.join(", ") : "none"})`,
      location: expectedRelative,
      fixTarget: `create the report at ${expectedRelative} for round ${round}, then declare again`,
      ownerStage: "review",
    };
    await emitFeedback({ envelope, meta, session: ctx.session });
    await safeWriteStageAudit(config, "review_report_gate_blocked", meta, {
      reason: "review_report_missing",
      expectedPath: expectedRelative,
    }, "warn");
    return {
      success: false,
      reviewReportInvalid: true,
      message:
        `Review declaration refused: this round's report is missing. Create ${expectedRelative} ` +
        "(pipeline identity, Summary with `Scope for this round`, Issues or `None`, `## Issue Ledger`, a verdict line, " +
        "`Open blocking:` / `Open ids:`), then declare again.",
      currentStage: meta.currentStage,
      violations: [],
    };
  }

  const violations = validateCodeReviewReport({
    content,
    pipelineId: meta.pipelineId,
    round,
    injectedOpenIds: meta.reviewLedger?.openIds ?? [],
    ...(siblingRoundIndices.length > 0 ? { siblingRoundIndices } : {}),
    // 238 (CR-2-2): THIS is the only `gateData: "check"` call site — the
    // review-declaration gate is V7's single authoritative evaluation point.
    // Settle and every post-review consumer pass "skip" (a fixer's legal
    // ledger-cell edit must never re-condemn the report against its own
    // gate data).
    gateData: "check",
  });
  // 238 (CR-2-2): the V7 verdict is ARCHIVED exactly once per declaration —
  // ledger-derived values next to the report's declared raw lines. After the
  // round leaves review, V7 is never re-evaluated for this report.
  const derivedGate = deriveGateDataFromLedger(content, round);
  const declaredGate = extractGateDataLines(content);
  const gateOk = !violations.some((v) => v.code === "open_blocking_mismatch" || v.code === "open_ids_mismatch");
  await safeWriteStageAudit(config, gateOk ? "review_gate_data_verified" : "review_gate_data_mismatch", meta, {
    round: String(round),
    stageStartTime: String(meta.stageStartTime),
    ok: gateOk ? "true" : "false",
    derivedOpenBlocking: String(derivedGate.openBlocking),
    derivedOpenIds: derivedGate.openIds.length > 0 ? derivedGate.openIds.join(",") : "None",
    declaredOpenBlocking: declaredGate.openBlocking?.raw ?? "(missing)",
    declaredOpenIds: declaredGate.openIds?.raw ?? "(missing)",
  }, gateOk ? undefined : "warn");
  if (violations.length === 0) return undefined;

  const reportDoc = expectedRelative;
  const envelope = buildCodeReviewReportEnvelope({ reportDoc, violations });
  await emitFeedback({ envelope, meta, session: ctx.session });
  await safeWriteStageAudit(config, "review_report_gate_blocked", meta, {
    reason: "review_report_invalid",
    codes: violations.map((v) => v.code).join(","),
  }, "warn");
  return {
    success: false,
    reviewReportInvalid: true,
    message: buildCodeReviewReportFeedback({ reportDoc, violations }),
    currentStage: meta.currentStage,
    violations,
  };
}

/**
 * the review/fix loop's no-progress gate for
 * the stage-advancer declaration path (wraps `noteReviewRoundOutcome`).
 *
 * Reads the CURRENT round's report — the per-round `Code_Review_…_{index}`
 * name from the round ledger ONLY. 238 (W5/DR-1-9): the mtime-latest
 * `findLatestReviewReport` fallback is DELETED on this evidence path — when
 * the identity path does not exist this returns `undefined` (continue) and
 * the declaration gate (`gateReviewDeclaration`) has already emitted the
 * executable feedback. A report read here is always the round's own file.
 * Returns a frozen FAILURE result when `no_progress_detected` exhausted the
 * open set — the caller MUST return immediately (no debt write, no routing,
 * no commit). Returns `undefined` (continue) otherwise, regardless of job
 * presence (human mode counts too).
 */
async function noteReviewRoundOutcomeForStageAdvancer(
  config: PipelineConfig,
  ctx: Parameters<NonNullable<Tool["execute"]>>[1] extends infer C ? NonNullable<C> : never,
  meta: SessionMeta,
): Promise<{ success: boolean; message: string; currentStage: PipelineStage } | undefined> {
  const roundIndex = meta.reviewRound?.index;
  if (roundIndex === undefined) return undefined;
  let reportPath: string | null = null;
  const reqBase = reqBaseFromRequirementDoc(meta.requirementDoc ?? "");
  if (meta.reviewRound?.stageStartTime === meta.stageStartTime) {
    const relative = `${docsDirsOf(config).reviewDir.replace(/\/+$/, "")}/${codeReviewDocFileName(reqBase, roundIndex)}`;
    const abs = relative.startsWith("/") ? relative : `${config.projectRoot}/${relative}`;
    try {
      if (fsPathSync.existsSync(abs)) reportPath = abs;
    } catch {
      reportPath = null;
    }
  }
  // 238 (W5): NO latest-report fallback on the evidence path — the gate above
  // owns the missing/invalid feedback; without the round's own file there is
  // nothing to evaluate.
  if (reportPath === null) return undefined;

  // 238 (DR-3-6): the verdict is resolved HERE (the round's own report via
  // the verify.md verdict anchor) and passed in — PASS resets the streak and
  // never freezes; FAIL evaluates the blocking debt.
  const verdict = await resolveReviewVerdict(config, meta, reportPath);
  const outcome = await noteReviewRoundOutcome({
    config,
    meta,
    // stage-advancer's ctx session adapter shape matches the minimal contract
    session: ctx.session as never,
    reportPath,
    round: roundIndex,
    verdict,
  });
  if (outcome.frozen) {
    return {
      success: false,
      message:
        "Review made no progress: the open issue set did not shrink for the granted rounds. Pipeline frozen under no_progress_detected.",
      currentStage: (ctx.session.getMeta() as SessionMeta | undefined)?.currentStage ?? meta.currentStage,
    };
  }
  return undefined;
}

/**
 * Validates that a path is within the stage's allowedWritePaths.
 * Returns true if the path is allowed; false otherwise.
 */
function isWritePathAllowed(stageConfig: StageConfig, relPath: string, projectRoot: string): boolean {
  const allowed = stageConfig.allowedWritePaths ?? [];
  return allowed.some(
    (prefix) => prefix === "**" || relPath.startsWith(prefix),
  );
}

/**
 * Writes a confirmation marker to the stage document.
 * Validates the write path against allowedWritePaths before writing.
 * Returns true on success; false on failure (with audit + notify).
 */
async function writeConfirmMarker(
  config: PipelineConfig,
  ctx: { ui?: { notify: (msg: string) => void } },
  meta: SessionMeta,
  docPath: string,
  lines: string[],
  auditEvent: string,
): Promise<boolean> {
  const stageConfig = config.stages[meta.currentStage];
  const relDoc = docPath.startsWith(config.projectRoot)
    ? docPath.slice(config.projectRoot.length + 1)
    : docPath;

  if (!isWritePathAllowed(stageConfig, relDoc, config.projectRoot)) {
    await writeAuditLog("confirm_marker_write_failed", {
      pipelineId: meta.pipelineId,
      stage: meta.currentStage,
      docPath,
      reason: "write path not in allowedWritePaths",
    });
    ctx.ui?.notify(`Cannot write confirm marker: path "${relDoc}" not in allowedWritePaths.`);
    return false;
  }

  try {
    await fs.appendFile(docPath, lines.join("\n") + "\n", "utf-8");
    await writeAuditLog(auditEvent, {
      pipelineId: meta.pipelineId,
      stage: meta.currentStage,
      docPath,
    });
    return true;
  } catch (err) {
    await writeAuditLog("confirm_marker_write_failed", {
      pipelineId: meta.pipelineId,
      stage: meta.currentStage,
      docPath,
      error: err instanceof Error ? err.message : String(err),
    });
    ctx.ui?.notify(`Failed to write confirm marker: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/**
 * Auto-writes the bilingual confirm marker for the plan stage when:
 * - currentStage is "plan"
 * - confirm is not configured OR mode is "auto" (default behavior)
 * - marker is not already present in the plan document
 *
 * Idempotent: skips if marker already exists.
 * Returns true if marker was written or already exists; false on failure.
 */
export async function autoWriteConfirmMarker(
  config: PipelineConfig,
  ctx: { ui?: { notify: (msg: string) => void } },
  meta: SessionMeta,
  ui: { transition?: (ctx: unknown, from: string, to: string) => void },
): Promise<boolean> {
  if (meta.currentStage !== "plan") return true;

  const stageConfig = config.stages["plan"];
  const mode = stageConfig.confirm?.mode;
  // Only auto-write when confirm is not configured or mode is "auto"
  if (mode !== undefined && mode !== "auto") return true;

  const planDocPath = await resolvePlanDocPath(config, meta);
  if (!planDocPath) return true;

  // Check if marker already exists (idempotent)
  const hasMarker = await planDocHasConfirmMarker(planDocPath);
  if (hasMarker) return true;

  // Check if plan doc exists
  try {
    await fs.access(planDocPath);
  } catch {
    // Plan doc not yet written — skip auto-write (verify will catch missing requiredFiles)
    return true;
  }

  const timestamp = new Date().toISOString();
  const lines = [
    "",
    "## 用户确认：确认无误",
    "",
    `> Confirmation timestamp: ${timestamp}`,
    "",
    "## User Confirmation: Confirmed",
    "",
    `> Confirmation timestamp: ${timestamp}`,
    "",
  ];

  const ok = await writeConfirmMarker(config, ctx, meta, planDocPath, lines, "confirm_auto_write");
  return ok;
}

/**
 * Handles the overflow scenario when confirm rejections exceed the cap.
 * Returns "continue" (user chose to continue despite overflow) or "terminate" (abort pipeline).
 *
 * - confirmOverflow === "terminate": immediately returns "terminate"
 * - confirmOverflow === "ask": presents TUI select with Continue/Terminate options
 *   - No UI available: returns "pending" (caller handles)
 */
async function handleConfirmOverflow(
  config: PipelineConfig,
  ctx: { ui?: { notify: (msg: string) => void; select?: (message: string, options: string[]) => Promise<string | undefined> } },
  meta: SessionMeta,
): Promise<"continue" | "terminate" | "pending"> {
  const overflow = config.confirmOverflow ?? "ask";

  if (overflow === "terminate") {
    // Direct termination — no dialog
    await writeAuditLog("confirm_overflow_terminate", {
      pipelineId: meta.pipelineId,
      stage: meta.currentStage,
    });
    return "terminate";
  }

  // overflow === "ask": present dialog
  const rawSelect = ctx.ui?.select;
  if (!rawSelect) {
    // No UI available — pending (caller handles: notify + no advance)
    await writeAuditLog("confirm_overflow_pending", {
      pipelineId: meta.pipelineId,
      stage: meta.currentStage,
      reason: "no ui.select available",
    });
    return "pending";
  }

  const choice = await rawSelect(
    `Confirm rejection limit exceeded (${resolveConfirmMaxRejections(config, config.stages[meta.currentStage])}). Choose action:`,
    ["Continue", "Terminate"],
  );

  if (choice === undefined) {
    // Esc pressed — treat as pending (no advance, no count change)
    await writeAuditLog("confirm_overflow_esc", {
      pipelineId: meta.pipelineId,
      stage: meta.currentStage,
    });
    return "pending";
  }

  if (choice === "Continue") {
    await writeAuditLog("confirm_overflow_ask", {
      pipelineId: meta.pipelineId,
      stage: meta.currentStage,
      action: "continue",
    });
    return "continue";
  }

  // Terminate
  await writeAuditLog("confirm_overflow_terminate", {
    pipelineId: meta.pipelineId,
    stage: meta.currentStage,
    action: "user_terminate",
  });
  return "terminate";
}

/**
 * 210 Phase 3 (requirement 2.2 #4/#5): converges a CONFIRM STALL into the unified
 * freeze path, so the silent "awaiting human confirmation" state becomes a real
 * decision point that the 5.3 provider chain (human → policy → abort) can settle.
 *
 * This is the ONLY pipeline state that was neither a freeze nor a menu entry: the
 * confirm gate returns `pending` when no human is reachable, and nothing else ever
 * revisits it — a stage could then idle forever with a passing verification.
 *
 * Gate: the caller invokes this ONLY when `isDecisionPolicyEnabled(config)` holds,
 * which is what keeps an unconfigured project byte-for-byte on the baseline
 * behaviour (notify + stay pending, constraint 4). The reason is
 * `confirm_awaiting_human`, whose POLICY-side allowed set is `restart | abort`
 * only (Q15=A: resuming a confirm stall cannot produce the missing human
 * approval, so `resume` is rejected at load time); the human menu stays generic.
 *
 * `freezeAndPrompt` is itself idempotent (it only transitions running → blocked),
 * so a repeated stall cannot stack freezes, and `confirmGateReask` /
 * `confirmGateDeferredAt` are left untouched: `detectPendingConfirmGate` stays
 * re-enterable for the next human interaction.
 *
 * Cycle escape (established pattern, see `handleConfirmOverflow`'s caller above):
 * `flow-state` is imported dynamically because it statically imports this module.
 */
async function convergeConfirmStall(
  ctx: Parameters<typeof maybeHandleConfirmGate>[1],
  meta: SessionMeta,
  config: PipelineConfig,
): Promise<void> {
  const { freezeAndPrompt } = await import("./flow-state");
  await freezeAndPrompt(
    // SAFETY: this ctx carries `session` + `ui` (the gate's own contract), which
    // is exactly the surface `freezeAndPrompt` uses.
    ctx as unknown as Parameters<typeof freezeAndPrompt>[0],
    meta,
    "confirm_awaiting_human",
    config,
  );
}

/**
 * Routes a confirm rejection to the appropriate target stage.
 * Updates meta, writes audit, performs UI transition, and sends wake message.
 *
 * Routing matrix:
 * - plan → clarify (reject to re-clarify)
 * - review → fix (reject to re-fix)
 *
 * Also clears any existing confirmation markers from the source stage's document
 * to prevent the old marker from bypassing the confirm gate on re-entry (Medium #8 fix).
 *
 * @returns true if routing succeeded, false if aborted (e.g. maxLoopCycles freeze)
 */
/**
 * Routes review→fix on a confirmed rejection / declared FAIL / completion-gate
 * ④ redirect. Counting and overflow semantics per the callers.
 *
 * 238 (DR-2-3/DR-3-8): EXPORTED for the ④ `redirectStage === "fix"`
 * consumers (stage-advancer tool path, decision menu, pipeline_handoff,
 * pipeline_verify). MUST NOT be statically imported by `verify-advance`
 * (CJS circular-import hazard) — verify-advance passes the gate `failure`
 * through its return value and the CALLER routes instead.
 */
export async function routeConfirmReject(
  config: PipelineConfig,
  ctx: { session: { getMeta: () => SessionMeta | undefined; updateMeta: (patch: Partial<SessionMeta>) => SessionMeta | undefined }; ui?: { notify: (msg: string) => void; transition?: (ctx: unknown, from: string, to: string) => void }; pi?: { sendUserMessage?: (msg: string, opts?: Record<string, unknown>) => void } },
  meta: SessionMeta,
  fromStage: PipelineStage,
  toStage: PipelineStage,
  nextCount: number,
  opts?: { reason?: string; auditEvent?: string },
): Promise<boolean> {
  // 193 Phase 3 (task 6): RECHECK barrier — while an upstream rollback left
  // the recheck marker armed (and no active design-review state exists), a
  // reject routing toward develop/review/fix/awaiting_human/completed is a
  // forward release past the owed re-review: refuse BEFORE any side effect.
  const freshForBarrier = (ctx.session as { getMeta?: () => SessionMeta | undefined }).getMeta?.() ?? meta;
  const rejectBarrier = checkRecheckForwardRelease(freshForBarrier, toStage);
  if (rejectBarrier.blocked) {
    await writeAuditLog("design_review_recheck_forward_release_blocked", {
      pipelineId: meta.pipelineId ?? "unknown",
      stage: meta.currentStage,
      fromStage,
      toStage,
      entry: "confirm_reject_routing",
    }, "warn");
    ctx.ui?.notify?.(rejectBarrier.reason);
    return false;
  }

  // 240 Phase 1 (Goal 2, DR-1-2): the SHARED live-executor exit guard, sunk
  // into the ONLY commit seam of reject routing so ALL callers are covered
  // (`routeReviewFailAuto`, `pipeline-handoff`, flow-state, the tool exit, the
  // completion-gate redirect). The SOURCE stage's executor is the one that must
  // be gone: routing review→fix while the review child still runs creates the
  // two-concurrent-executors overlap this plan removes.
  //
  // Defer is ZERO side effect: no visit recorded, no `confirmRejections` bump,
  // no confirm-marker cleanup, no reject patch. The existing `false` return
  // ("not routed") is preserved, so callers need no change; the surviving
  // executor's terminal wake re-settles and re-routes naturally.
  const freshForLiveness = (ctx.session as { getMeta?: () => SessionMeta | undefined }).getMeta?.() ?? meta;
  const rejectLiveness = checkExecutorExitLiveness(config, freshForLiveness, fromStage);
  if (rejectLiveness.live) {
    await writeAuditLog("advance_deferred_stage_agent_live", {
      pipelineId: meta.pipelineId ?? "unknown",
      stage: fromStage,
      entry: "confirm_reject_routing",
      basis: rejectLiveness.basis ?? "unknown",
      toStage,
    });
    return false;
  }

  // Clear old confirmation markers from the source stage doc to prevent
  // bypass on re-entry (e.g. plan→clarify→plan round trip).
  const sourceDocPath = await resolveStageDocPath(config, meta, fromStage);
  if (sourceDocPath) {
    try {
      const content = await fs.readFile(sourceDocPath, "utf-8");
      // Remove only the exact markers written by the plugin, not user headings
      // that happen to share a prefix (e.g. "## 用户确认流程" must NOT be deleted).
      //
      // Plugin-written marker forms:
      //   plan  -> "## 用户确认：确认无误"  /  "## User Confirmation: Confirmed"
      //   review -> "## Confirmation: Approved"
      // Each is followed by a blank line, a "> Confirmation timestamp: <ISO>" line,
      // and optional trailing blank lines.
      const cleaned = content.replace(
        /^## (?:用户确认：确认无误|User Confirmation: Confirmed|Confirmation: Approved)\n\n> Confirmation timestamp: [^\n]+\n\n*/gm,
        "",
      );
      if (cleaned !== content) {
        await fs.writeFile(sourceDocPath, cleaned, "utf-8");
        await writeAuditLog("confirm_marker_cleared_on_reject", {
          pipelineId: meta.pipelineId,
          stage: fromStage,
          docPath: sourceDocPath,
        });
      }
    } catch {
      // File doesn't exist or unreadable — skip cleanup (not an error)
    }
  }

  // Record stage visit via shared helper (reject routing is a legitimate cycle,
  // SAFETY: ctx.session has getMeta/updateMeta at runtime but type signature is narrower
  // cycle count semantics match handoff)
  const sessionForSpawn = ctx.session as unknown as { getMeta?: () => SessionMeta | undefined; updateMeta: (patch: Partial<SessionMeta>) => SessionMeta | undefined };
  const freshMetaForVisit = sessionForSpawn.getMeta?.() ?? meta;
  const maxCycles = effectiveMax(freshMetaForVisit, config);
  // 219 Phase 5 (Seam A): a job-level loop brake is a SOFT stop of this doc.
  const autoVisit = recordAutoAwareStageVisit({ meta: freshMetaForVisit, nextStage: toStage, maxCycles, config });
  if (autoVisit.kind === "soft-stop") {
    await finalizeOnSoftStop(ctx, config, autoVisit.verdict);
    return false;
  }
  const visitResult = autoVisit.visit;

  // Nit 4 (reaudit): honor recordStageVisit().ok — when maxLoopCycles reached,
  // freeze the pipeline and abort routing (aligned with stage-advancer tool + verify-advance).
  // Without this, loopCycleCount could grow unbounded via manual Reject routing.
  if (!visitResult.ok) {
    ctx.session.updateMeta(visitResult.patch);
    await import("./flow-state").then(async ({ freezeAndPrompt }) => {
      const { buildOnStageChangedCallback } = await import("../commands/pipeline-start");
        // SAFETY: ctx has all required properties at runtime, matching freezeAndPrompt expected shape
      await freezeAndPrompt(
        ctx as unknown as Parameters<typeof freezeAndPrompt>[0],
        meta,
        "max_loop_cycles",
        config,
        { onStageChanged: buildOnStageChangedCallback(ctx, config) },
      );
    });
    return false;
  }

  // Update meta with routing + rejection count + visit patch.
  // Minor 2 (reaudit): clear advancedThisTurn (undefined) instead of setting it to true.
  // The route is triggered by an already-consumed settle (hook path), so no residual
  // settle needs guarding. Clearing before spawn prevents the spawned subagent's JOIN
  // from inheriting the flag — without this, the subagent's first settle would be
  // eaten by C2 (agent-settled.ts:90-99), stalling the pipeline.
  // 194 Phase 3 (C5): a bound reject-route is a legitimate owner pause/exit —
  // ONE strict atomic commit (routing + rejection count + consumption). A
  // refusal performs nothing: no routing, no counting, no dispatch.
  const rejectStageStart = Date.now();
  const rejectPatch: Partial<SessionMeta> = {
    ...visitResult.patch,
    previousStage: fromStage,
    currentStage: toStage,
    stageStartTime: rejectStageStart,
    loopCount: 0,
    currentStepIndex: 0,
    verifyFailures: [],
    // 216 P3 (T2.4): a COMMITTED reject-route IS a real stage boundary — the
    // per-stage attempt counter and the refusal accounting reset together
    // (R3-Q2-A single carrier; a same-NAME re-entry would otherwise be read as
    // a continuation of the previous visit).
    ...stageMigrationResetCounters(),
    violations: [],
    advancedThisTurn: undefined,
    deferredAdvance: undefined,
    confirmRejections: nextCount,
    // Phase 1 (180): clear any deferral stamp — the source stage visit is over,
    // so a leftover stamp must not leak into the target stage's deferral window.
    confirmGateDeferredAt: undefined,
  };
  // Review→fix routing captures the review report's IDENTITY-BOUND baseline
  // (238/DR-2-2): the round's OWN report path + protected-body hash — the fix
  // exit validates against THIS file, never an mtime-latest guess. A missing
  // round or an unreadable identity report captures NOTHING and feeds back
  // (`fix_baseline_not_captured`) — no guessing (I8).
  if (fromStage === "review" && toStage === "fix") {
    const round = meta.reviewRound?.index;
    if (round === undefined) {
      await safeWriteAuditLog("fix_baseline_not_captured", {
        pipelineId: meta.pipelineId,
        stage: "review",
        reason: "no review round recorded for this visit",
      }, "warn");
      await emitFeedback({
        envelope: {
          code: "fix_baseline_not_captured",
          expected: "a review round recorded for this visit so the fix baseline is identity-bound to the round report",
          actual: "no review round is recorded for the current visit — the fix baseline was NOT captured",
          location: "meta.reviewRound",
          fixTarget: "re-run this round's review (produce the round report) and route to fix again so the baseline is captured",
          ownerStage: "review",
        },
        meta,
        session: sessionForSpawn,
      });
    } else {
      const reqBase = reqBaseFromRequirementDoc(meta.requirementDoc ?? "");
      const reviewDir = docsDirsOf(config).reviewDir.replace(/\/+$/, "");
      const identityRelative = `${reviewDir}/${codeReviewDocFileName(reqBase, round)}`;
      const identityPath = identityRelative.startsWith("/") ? identityRelative : `${config.projectRoot}/${identityRelative}`;
      try {
        const content = await fs.readFile(identityPath, "utf-8");
        rejectPatch.reviewReportHashAtFixStart = protectedFixReportHash(content);
        rejectPatch.reviewReportPathAtFixStart = identityPath;
        // 238 (CR-1-3): the baseline BODY is persisted too — the whitelist
        // refusal must name the first protected difference (a hash alone
        // cannot be reversed into one).
        rejectPatch.reviewReportBodyAtFixStart = content;
      } catch {
        await safeWriteAuditLog("fix_baseline_not_captured", {
          pipelineId: meta.pipelineId,
          stage: "review",
          reason: "identity report unreadable",
          expectedPath: identityRelative,
        }, "warn");
        await emitFeedback({
          envelope: {
            code: "fix_baseline_not_captured",
            expected: `this round's report at ${identityRelative} to be readable so the fix baseline is identity-bound`,
            actual: `the round-${round} identity report is unreadable — the fix baseline was NOT captured`,
            location: identityRelative,
            fixTarget: `produce the round-${round} report at ${identityRelative}, then route to fix again`,
            ownerStage: "review",
          },
          meta,
          session: sessionForSpawn,
        });
      }
    }
    // 238 (DR-2-6): inject the blocking open ids INTO the fix dispatch —
    // three-state semantics: undefined = not captured (warn + feedback),
    // [] = captured with NO blocking debt, else the ids fix must resolve.
    const blocking = meta.reviewLedger?.blockingOpenIds ?? meta.reviewLedger?.openIds;
    if (blocking === undefined) {
      await safeWriteAuditLog("fix_injected_ids_missing", {
        pipelineId: meta.pipelineId,
        stage: "review",
        reason: "no review ledger snapshot to inject",
      }, "warn");
      await emitFeedback({
        envelope: {
          code: "fix_injected_ids_missing",
          expected: "a review ledger snapshot (reviewLedger) to inject the blocking open ids into the fix dispatch",
          actual: "no review ledger exists — the fix dispatch carries NO injected debt baseline",
          location: "meta.reviewLedger",
          fixTarget: "let this round's review complete its ledger evaluation, then route to fix again",
          ownerStage: "review",
        },
        meta,
        session: sessionForSpawn,
      });
    } else {
      rejectPatch.fixInjectedOpenIds = [...blocking];
    }
  }
  // 210 Phase 4: capture the rejected stage's entry clock BEFORE the commit —
  // the patch below rewrites `stageStartTime` (and under shared-store mocks the
  // caller's `meta` object itself), so reading it after would report ~0 duration.
  const rejectStageEnteredAt = meta.stageStartTime ?? 0;
  // 240 Phase 4 (Goal 5(3)): entering `review` via reject routing allocates the
  // round with the SAME visit clock the patch writes, atomically.
  const rejectReviewRound = toStage === "review"
    ? allocateReviewRoundForCommit(sessionForSpawn.getMeta?.() ?? meta, rejectStageStart)
    : undefined;
  if (rejectReviewRound !== undefined) {
    rejectPatch.reviewRound = rejectReviewRound.round;
  }
  const freshForAnchor = sessionForSpawn.getMeta?.() ?? meta;
  const boundExit = commitBoundStageExit({
    session: ctx.session as Parameters<typeof commitBoundStageExit>[0]["session"],
    meta: freshForAnchor,
    sourceStage: fromStage,
    transitionPatch: rejectPatch,
    runtimeCtx: ctx,
  });
  if (boundExit.status === "refused") {
    await safeWriteAuditLog("transition_commit", {
      action: "bound_exit_refused",
      pipelineId: meta.pipelineId ?? "unknown",
      fromStage,
      toStage,
      entry: "route_confirm_reject",
      reason: boundExit.reason,
    }, "warn");
    return false;
  }
  if (boundExit.status === "not-bound") {
    ctx.session.updateMeta(rejectPatch);
  }

  // 240 Phase 4 (DR-1-1): the round audit follows the COMMITTED patch only.
  if (rejectReviewRound?.auditPayload) {
    await safeWriteAuditLog("review_round_allocated", rejectReviewRound.auditPayload);
  }

  // 210 Phase 2: reject routing committed a NEW stage visit — re-arm the clocks
  // so the target stage gets its own ceiling instead of inheriting the old pair
  // (a stale pair would be dropped by the handler's `stageKey` guard anyway).
  armStageWatchdog(ctx, config, { progressSource: "stage_advance" });

  // Use custom audit event if provided (e.g. "review_auto_route_fix" to avoid double-writing)
  const auditEvent = opts?.auditEvent ?? "confirm_rejected";
  // 210 Phase 4: stage timing on the reject audit (entry clock frozen pre-commit above).
  await writeAuditLog(auditEvent, {
    pipelineId: meta.pipelineId,
    stage: fromStage,
    toStage,
    confirmRejections: String(nextCount),
    stageEnteredAt: String(rejectStageEnteredAt),
    durationMs: String(rejectStageEnteredAt > 0 ? Math.max(0, Date.now() - rejectStageEnteredAt) : 0),
    ...(opts?.reason ? { reason: opts.reason } : {}),
  });

  // UI transition
  if (ctx.ui?.transition) {
    ctx.ui.transition(ctx, fromStage, toStage);
  }

  // Minor 1 (reaudit): spawn first, then conditionally send wake.
  // Aligns with 169 autoAdvanceAfterVerify pattern: when spawn succeeds (RPC or fallback),
  // skip the generic wake to prevent dual execution (wake in current session + subagent).
  // When spawn fails entirely, fall back to wake + set C2 guard for the wake-triggered settle.
  const freshMetaForSpawn = sessionForSpawn.getMeta?.() ?? meta;
  const spawnResult = await spawnStageSubagent(ctx.pi, config, toStage, freshMetaForSpawn, {
    ui: { notify: (msg: string) => { ctx.ui?.notify?.(msg); } },
    session: sessionForSpawn.getMeta ? sessionForSpawn as { getMeta: () => SessionMeta | undefined; updateMeta: (patch: Partial<SessionMeta>) => SessionMeta | undefined } : undefined,
    runtimeCtx: ctx,
  });

  if (spawnResult.dispatchOutcome === "conflict_blocked") {
    // 195 Phase 2: configuration conflict — UI already notified, no wake/retry needed
    const { emitDispatchConflictBlocked } = await import("../utils/dispatch-conflict-audit");
    await emitDispatchConflictBlocked("confirm_reject", {
      pipelineId: meta.pipelineId,
      fromStage,
      toStage,
      reason: "configuration_conflict",
    });
  } else if (spawnResult.spawned || spawnResult.fallback || spawnResult.deferred) {
    // Subagent spawned or deferred — skip generic wake to prevent dual execution.
    // deferred means the spawn is queued and will execute once the old twin settles;
    // waking the owner now would cause dual execution with the pending dequeue.
    await writeAuditLog("confirm_reject_wake_skipped", {
      pipelineId: meta.pipelineId,
      fromStage,
      toStage,
      reason: spawnResult.deferred ? "subagent_deferred" : "subagent_spawned",
    });
  } else {
    // Spawn did not fire — send wake and set C2 guard for the wake-triggered settle.
    // The guard prevents the settle triggered by sendUserMessage from running redundant verification.
    ctx.session.updateMeta({ advancedThisTurn: true });
    if (ctx.pi?.sendUserMessage) {
      const reason = opts?.reason ?? "rejected by confirm gate";
      ctx.pi.sendUserMessage(
        `Stage "${fromStage}" ${reason}. Routing to "${toStage}" for rework.`,
        { deliverAs: "followUp" },
      );
    }
  }
  return true;
}

/**
 * Routes review→fix automatically (no counting, no overflow, no select).
 * Reuses routeConfirmReject but passes current confirmRejections value (no +1).
 *
 * Used by agent-settled auto mode when review report parsing concludes "fail".
 *
 * @param config - Pipeline configuration
 * @param ctx - Runtime context
 * @param meta - Current session metadata
 * @param ui - Pipeline UI for transition
 * @param opts - Optional reason for audit
 */
export async function routeReviewFailAuto(
  config: PipelineConfig,
  ctx: { session: { getMeta: () => SessionMeta | undefined; updateMeta: (patch: Partial<SessionMeta>) => SessionMeta | undefined }; ui?: { notify: (msg: string) => void; transition?: (ctx: unknown, from: string, to: string) => void }; pi?: { sendUserMessage?: (msg: string, opts?: Record<string, unknown>) => void } },
  meta: SessionMeta,
  ui: { notify: (ctx: unknown, msg: string) => void; transition?: (ctx: unknown, from: string, to: string) => void },
  opts?: { reason?: string },
): Promise<void> {
  // Pass current confirmRejections value (no +1) → no overflow trigger
  const currentCount = meta.confirmRejections ?? 0;
  const routed = await routeConfirmReject(config, ctx, meta, "review", "fix", currentCount, {
    auditEvent: "review_auto_route_fix",
    reason: opts?.reason ?? "review report parsed as fail (auto)",
  });
  // UI transition only if routing succeeded (not frozen by maxLoopCycles)
  if (routed && ui.transition) {
    ui.transition(ctx, "review", "fix");
  }
  // Phase 2 / 200_Bug: immediate status bar refresh at routing point (main path)
  syncStageStatusBar(createPipelineUI(config), ctx);
}

/**
 * Handles the "approved" outcome of the confirm gate.
 * Writes bilingual confirmation marker, resets rejection counter, advances to next stage.
 * Returns "advanced" when the transition committed, "routed" when a completion
 * gate ④ failure was routed back to fix, "pending" otherwise.
 */
async function advanceConfirmApproved(
  config: PipelineConfig,
  ctx: { session: { getMeta: () => SessionMeta | undefined; updateMeta: (patch: Partial<SessionMeta>) => SessionMeta | undefined }; ui?: { notify: (msg: string) => void; clearStage?: (ctx: unknown) => void; transition?: (ctx: unknown, from: string, to: string) => void }; pi?: { sendUserMessage?: (msg: string, opts?: Record<string, unknown>) => void } },
  meta: SessionMeta,
  fromStage: PipelineStage,
  toStage: PipelineStage,
  pipelineUI: { notify: (ctx: unknown, msg: string) => void; transition?: (ctx: unknown, from: string, to: string) => void },
): Promise<"advanced" | "routed" | "pending"> {
  // Resolve the stage document for writing marker
  const docPath = await resolveStageDocPath(config, meta, fromStage);
  if (docPath) {
    const timestamp = new Date().toISOString();
    const lines: string[] = fromStage === "plan"
      ? [
          "",
          "## 用户确认：确认无误",
          "",
          `> Confirmation timestamp: ${timestamp}`,
          "",
          "## User Confirmation: Confirmed",
          "",
          `> Confirmation timestamp: ${timestamp}`,
          "",
        ]
      : [
          "",
          "## Confirmation: Approved",
          "",
          `> Confirmation timestamp: ${timestamp}`,
          "",
        ];

    const writeOk = await writeConfirmMarker(config, ctx, meta, docPath, lines, "confirm_approved");
    if (!writeOk) {
      // Marker write failed (e.g. write path not in allowedWritePaths) — do not advance.
      // writeConfirmMarker has already written audit + notified the user.
      // Counter is NOT reset — rejection count stays intact so the next attempt
      // continues from the current value (consistent with "reset only on success").
      return "pending";
    }
  }

  // Reset rejection counter on approval (after marker write succeeds).
  // Phase 1 (180): also clear the deferral stamp — the stage visit is complete.
  // 194 C5: a bound reset is a strict-anchored gate write (no consumption —
  // the advance below commits it); refusal performs nothing at all.
  {
    const fresh = ctx.session.getMeta?.() ?? meta;
      // SAFETY: ctx.session has getMeta/updateMeta at runtime, matching commitBoundGateWrite expected session shape
    const boundWrite = commitBoundGateWrite({
      session: ctx.session as unknown as Parameters<typeof commitBoundGateWrite>[0]["session"],
      meta: fresh,
      sourceStage: fromStage,
      patch: { confirmRejections: undefined, confirmGateDeferredAt: undefined },
      runtimeCtx: ctx,
    });
    if (boundWrite.status === "refused") {
      await safeWriteAuditLog("transition_commit", {
        action: "bound_gate_write_refused",
        pipelineId: meta.pipelineId ?? "unknown",
        stage: fromStage,
        entry: "advance_confirm_approved",
        reason: boundWrite.reason,
      }, "warn");
      return "pending";
    }
    if (boundWrite.status === "not-bound") {
      ctx.session.updateMeta({ confirmRejections: undefined, confirmGateDeferredAt: undefined });
    }
  }

  // Audit the approval
  await writeAuditLog("confirm_approved", {
    pipelineId: meta.pipelineId,
    stage: fromStage,
    toStage,
  });

  // Advance using shared logic (same as autoAdvanceAfterVerify)
  const syntheticResult = {
    structuredResult: { failures: [] },
    ruleMissing: [],
    verifyResult: null,
  };

  // Use the imported autoAdvanceAfterVerify for consistent advance behavior
  // Cast ctx to match VerifyAdvanceCtx shape (compatible at runtime)
  const outcome = await autoAdvanceAfterVerify(
    config,
    // 227 Phase 2: `VerifyAdvanceCtx.config` is a REQUIRED member (the entry
    // authorisation reads it) — carry the caller's config explicitly instead of
    // relying on the cast.
    { ...ctx, config } as unknown as Parameters<typeof autoAdvanceAfterVerify>[1],
    meta,
    fromStage,
    toStage,
    syntheticResult,
    // SAFETY: pipelineUI has required notify/transition methods at runtime, matching autoAdvanceAfterVerify expected shape
    pipelineUI as unknown as Parameters<typeof autoAdvanceAfterVerify>[6],
    { skipPassAudit: true, caller: "confirm_approve" },
  );

  if (!outcome.advanced) {
    // 262 Phase 1 (Q2-A): a completion gate ④ failure is repairable by FIX —
    // route review → fix (entry: "confirm_approve") instead of dead-ending the
    // approved confirmation.
    if (outcome.completionGate?.redirectStage === "fix" && fromStage === "review") {
      const routed = await routeCompletionGateFixRedirect(config, ctx, meta, {
        entry: "confirm_approve",
        code: outcome.completionGate.code,
        ui: pipelineUI,
      });
      return routed ? "routed" : "pending";
    }
    // 216 P1 (F3 / review R6-10): a refused bound exit did NOT advance — report
    // it as pending and do NOT clear the status bar (the old unconditional
    // `return true` + clearStage was the confirm-gate twin of the hook's lie).
    return "pending";
  }

  // Phase 3 (162): when advancing to completed, clear the stage display
  // (mirrors stage-advancer.ts terminal branch at line 867).
  if (toStage === "completed" && ctx.ui?.clearStage) {
    ctx.ui.clearStage(ctx);
  }

  // Phase 1 (169): spawn removed from here — autoAdvanceAfterVerify (called above)
  // now handles spawn centrally, preventing double-trigger with confirm approve path.

  return "advanced";
}

/**
 * Phase 3 / 180 (C3 / D5a): actionable copy for a pending confirm gate.
 *
 * The previous text pointed at the `/pipeline-resume` command (formerly a decision shortcut) and an
 * "Approve & Advance" menu item that does not exist in the running-state menu
 * (running = [restart, abort]) — an unexecutable instruction. The deterministic
 * re-entry path is `/pipeline-resume`, which re-opens the existing confirm
 * dialog; alternatively the user can write the direct-pass marker in the stage
 * document and retry.
 *
 * @param config - Pipeline configuration (retained for signature compatibility)
 * @param stage - The stage awaiting confirmation
 * @returns Human-readable guidance string
 */
export function formatConfirmGatePendingCopy(config: PipelineConfig, stage: PipelineStage): string {
  return (
    `Stage "${stage}" awaits human confirmation and was not advanced. ` +
    `Run /pipeline-resume to reopen the confirmation dialog, ` +
    `or write "## 用户确认：确认无误" in the stage document and retry.`
  );
}

/** Outcome of the confirm-gate deferral probe (Phase 4 / 179, G5/G7). */
type ConfirmGateDeferralDecision = "present" | "defer" | "timeout";

/**
 * Phase 1 (180): Reads the confirm-gate deferral stamp only when it belongs to
 * the current stage visit.
 *
 * A stamp from a previous visit to the same stage is stale — its `at` predates
 * the current `stageStartTime`. Treating it as absent prevents the leftover
 * stamp from immediately satisfying the deferral timeout (which would pop the
 * dialog while a subagent is still live — the collateral-Esc failure mode).
 *
 * Defensive: a missing `stageStartTime` makes the stamp invalid (fail-closed).
 *
 * @param meta - Current session metadata
 * @returns The effective stamp, or undefined when absent/stale/stage-mismatched
 */
function getEffectiveDeferredStamp(
  meta: SessionMeta,
): { stage: PipelineStage; at: number } | undefined {
  const stamp = meta.confirmGateDeferredAt;
  if (!stamp || stamp.stage !== meta.currentStage) return undefined;
  if (meta.stageStartTime === undefined) return undefined;
  if (stamp.at < meta.stageStartTime) return undefined;
  return stamp;
}

/**
 * Phase 4 / 179 (G5/G7): decides whether the confirm-gate popup must be
 * deferred because a top-level subagent is still live.
 *
 * An Esc pressed in a subagent window can collateral-cancel the owner's
 * `ui.select`, so the dialog is only presented once no subagent is running.
 * A bounded timeout (`config.spawnWaitTimeoutMs`) prevents a permanent
 * "never pop" deadlock when an unrelated subagent hangs.
 *
 * Probe order (218 P0 / T0.6 — name-probe retired, the event ledger is truth):
 * 1. G3 (188): When `expectedAgentName` is provided, `scanActiveSpawnEvidence`
 *    checks only the expected stage agent against the ledger (narrow probe).
 * 2. Fallback: `anyTopLevelRunning()` — global coarse probe (when expectedAgentName
 *    is undefined or the manager singleton is unavailable).
 * 3. `anyActiveSpawnEvidence()` — per-stage scan + probe + reserved window (degrade)
 *
 * @param expectedAgentName - The expected agent name for the current stage (narrow probe)
 * @returns "present" (safe to pop), "defer" (keep pending), "timeout" (pop anyway)
 */
function evaluateConfirmGateDeferral(
  config: PipelineConfig,
  meta: SessionMeta,
  expectedAgentName?: string,
): ConfirmGateDeferralDecision {
  // G3 (188) → 218 P0 (T0.6): narrow defer for the expected stage agent now
  // reads the EVENT LEDGER (`scanActiveSpawnEvidence`), not the deleted
  // `findLiveAgentByName` name-probe (fake `listRecords` contract — constant
  // null on 0.22.0, so manual twins looked "not live" here and the confirm
  // gate popped over a running executor).
  //
  // Decision table:
  //   - ledger hit for the expected name           → live (defer)
  //   - no hit + manager unavailable (probe null)  → degrade to global evidence
  //   - no hit + manager available                 → "present" (same as the
  //     old "manager confirmed no such agent" branch — but now backed by real
  //     ledger evidence, since `subagents:started` records manual dispatches)
  let anyLive: boolean;
  if (expectedAgentName) {
    const ledgerHit = scanActiveSpawnEvidence(meta.activeSpawns, expectedAgentName);
    if (ledgerHit) {
      anyLive = true;
    } else {
      const globalProbe = anyTopLevelRunning();
      if (globalProbe === null) {
        // Manager singleton unavailable → degrade to global evidence scan.
        anyLive = anyActiveSpawnEvidence(meta.activeSpawns) !== null;
      } else {
        // Expected agent has no live ledger evidence → safe to present.
        return "present";
      }
    }
  } else {
    // No expected agent name → use global probe (legacy behavior)
    const probe = anyTopLevelRunning();
    anyLive = probe === null
      ? anyActiveSpawnEvidence(meta.activeSpawns) !== null
      : probe;
  }
  if (!anyLive) return "present";

  // Phase 1 (180): only a stamp from the current stage visit counts. A stale
  // stamp is treated as absent, so the deferral restarts instead of timing out.
  const deferredAt = getEffectiveDeferredStamp(meta);
  if (deferredAt) {
    const timeoutMs = config.spawnWaitTimeoutMs ?? DEFAULT_SPAWN_WAIT_TIMEOUT_MS;
    if (Date.now() - deferredAt.at >= timeoutMs) return "timeout";
  }
  return "defer";
}

/**
 * Main confirm gate orchestrator.
 * Called after verify passes when the stage has a non-auto confirm mode.
 *
 * Behavior by mode:
 * - "manual": always presents TUI dialog
 * - "smart" + needConfirm=true: writes "## 智能确认：复杂" marker, then presents dialog
 * - "smart" + needConfirm=false: returns "no-gate" (caller handles non-complex skip)
 *
 * Dialog options:
 * - plan: ["Approve & Advance", "Reject & Rework (back to clarify)", "Cancel"]
 * - review: ["Approve & Complete", "Reject & Send to Fix", "Cancel"]
 *
 * Returns ConfirmGateResult indicating whether the gate was triggered and the outcome.
 */
export async function maybeHandleConfirmGate(
  config: PipelineConfig,
  ctx: { session: { getMeta: () => SessionMeta | undefined; updateMeta: (patch: Partial<SessionMeta>) => SessionMeta | undefined }; ui?: { notify: (msg: string) => void; select?: (message: string, options: string[]) => Promise<string | undefined>; transition?: (ctx: unknown, from: string, to: string) => void; clearStage?: (ctx: unknown) => void }; pi?: { sendUserMessage?: (msg: string, opts?: Record<string, unknown>) => void }; spawnOverride?: (config: PipelineConfig, stage: string, meta: SessionMeta, extraArgs?: string) => Promise<{ spawned: boolean; fallback: boolean; deferred: boolean }> },
  meta: SessionMeta,
  ui: { notify: (ctx: unknown, msg: string) => void; transition?: (ctx: unknown, from: string, to: string) => void },
  opts: {
    mode: ConfirmMode;
    needConfirm?: boolean;
    defaultReject?: boolean;
    /**
     * Phase 2 / 180: attribution source for the dismiss/deferral audit events.
     * Defaults to "owner_settled" so existing callers (agent-settled, tool path,
     * pipeline-handoff) keep their current semantics without changes. The
     * vocabulary intentionally excludes "menu" (no menu carrier exists in 180).
     * 211 Phase 0: "owner_reprompt" = the settle-side re-presentation entry for
     * a gate a child session suppressed (owner only ever passes isChild:false).
     */
    source?: "owner_settled" | "resume" | "owner_reprompt";
    /**
     * Phase 1 / 181: true when the caller is a child/subagent session.
     *
     * Child sessions must never present the owner dialog or mutate gate state.
     * They return `no-gate` for the non-gate preconditions (non plan/review
     * stage, smart non-complex, marker already present) WITHOUT clearing any
     * deferral stamp, and for a real gate they return
     * `handled + pending + deferred` after writing a single
     * `confirm_gate_suppressed_child` audit — zero `updateMeta`, zero
     * `ui.select`, zero marker writes.
     *
     * Defaults to false so owner callers keep the 180 behavior unchanged.
     */
    isChild?: boolean;
    /** Phase 1 / 181: child session file, recorded in the suppression audit. */
    sessionFile?: string;
    /**
     * 235 D10 (DR-1-1): injected shell execution forwarded into the
     * design-review entry dispatch so the code-deny baseline can be sampled.
     * Absent ⇒ audited `exec_fn_unavailable` degradation.
     */
    execFn?: ExecFn;
  },
): Promise<ConfirmGateResult> {
  const { mode, needConfirm, defaultReject, isChild = false, sessionFile, execFn } = opts;
  const source = opts.source ?? "owner_settled";
  const currentStage = meta.currentStage;
  const stageConfig = config.stages[currentStage];

  // 227 Phase 1 (D-7): an auto-job CHILD never evaluates a gate — the owner
  // alone decides. Zero side effects: no deferral stamp, no re-ask count, no
  // marker write, no dialog.
  if (isChild && meta.autoJob) return { result: "no-gate" };

  // Precondition: only plan and review stages support confirm gate
  if (currentStage !== "plan" && currentStage !== "review") {
    // Phase 1 / 181: child sessions are read-only — never clear the owner's
    // deferral stamp, even on the non-gate path.
    if (isChild) return { result: "no-gate" };
    // Clear stale deferral timestamp so the timeout fallback only applies to
    // the current deferral window, not a leftover from a previous stage visit.
    if (meta.confirmGateDeferredAt) {
      ctx.session.updateMeta({ confirmGateDeferredAt: undefined });
    }
    return { result: "no-gate" };
  }

  // Smart mode: if needConfirm is not true, skip the gate (non-complex)
  if (mode === "smart" && needConfirm !== true) {
    if (isChild) return { result: "no-gate" };
    if (meta.confirmGateDeferredAt) {
      ctx.session.updateMeta({ confirmGateDeferredAt: undefined });
    }
    return { result: "no-gate" };
  }

  // Check if marker already present (manual mode legacy check)
  const docPath = await resolveStageDocPath(config, meta, currentStage);
  if (docPath) {
    try {
      await fs.access(docPath);
      const content = await fs.readFile(docPath, "utf-8");
      // Check for an exact plugin-written confirm marker (bilingual).
      // Uses precise anchor text to avoid false positives on user-authored
      // headings that share a prefix (e.g. "## 用户确认流程", "## User Confirmation Guide").
      if (CONFIRM_MARKER_RE.test(content)) {
        if (isChild) return { result: "no-gate" };
        if (meta.confirmGateDeferredAt) {
          ctx.session.updateMeta({ confirmGateDeferredAt: undefined });
        }
        return { result: "no-gate" };
      }
    } catch {
      // File doesn't exist — proceed with gate
    }
  }

  // Phase 1 / 181: child/subagent bypass. Reaching this point means the real
  // confirm-gate condition holds (plan/review + manual, or smart+needConfirm).
  // A child must never present the owner dialog or mutate gate state: it stays
  // pending with zero side effects, before the smart-complex marker write, the
  // deferral stamp, the present-time stamp refresh, ui.select and ui.notify.
  if (isChild) {
    // Phase 2 (190) Fix-E: write deferred stamp to shared meta.json so owner's detectPendingConfirmGate can see it
    const deferredAt = Date.now();
    ctx.session.updateMeta({ confirmGateDeferredAt: { stage: currentStage, at: deferredAt } });
    await writeAuditLog("confirm_gate_suppressed_child", {
      pipelineId: meta.pipelineId,
      stage: currentStage,
      source,
      sessionFile: sessionFile ?? "",
      deferredAt: String(deferredAt),
    });
    // 211 Phase 1: arm a one-shot owner wake — a suppressed gate must not be
    // silent. Review #3: arm AFTER the suppression audit so the incident chain
    // reads suppressed_child → escalation_armed (audit lines append in write
    // order; the Phase 3 sequence assertion depends on it).
    // 238 (W13): the host UI (when present) shows the USER-VISIBLE escalation
    // notice at the arm point — the incident died silently after this arm.
    await armConfirmGateEscalation({ pi: ctx.pi, session: ctx.session, meta, stage: currentStage, ...(ctx.ui?.notify ? { ui: { notify: (msg: string) => ctx.ui!.notify!(msg) } } : {}) });
    return { result: "handled", action: "pending", deferred: true };
  }

  // Smart mode + needConfirm=true: write "## 智能确认：复杂" marker first
  if (mode === "smart" && needConfirm === true && docPath) {
    const timestamp = new Date().toISOString();
    const lines = [
      "",
      "## 智能确认：复杂",
      "",
      `> Complexity assessment timestamp: ${timestamp}`,
      "",
    ];
    await writeConfirmMarker(config, ctx, meta, docPath, lines, "confirm_smart_complex");
  }

  // Phase 2 fix / 181 (review #1→#2): clear a stale deferral stamp when the
  // user has already been presented the dialog (reask exists for the current
  // stage). This restores the 180 defer-timeout semantics: the timeout is
  // measured from the current deferral start, not from a stale presentation-
  // time anchor. Without this, a presentation followed by a long idle and a
  // subagent start would immediately trigger "timeout" and pop the dialog
  // while the subagent is live — the 179 G5/G7 collateral-Esc failure mode.
  //
  // Re-read meta after updateMeta: production createSessionState.updateMeta()
  // returns a new object via spread ({ ...current, ...patch }) without mutating
  // the caller's reference (session-state.ts:174), and getMeta() returns a
  // fresh JSON.parse on every call. Without the re-read, the local `meta`
  // snapshot still carries the stale stamp and evaluateConfirmGateDeferral
  // would still compute "timeout" (review round-2 finding).
  {
    const staleStamp = getEffectiveDeferredStamp(meta);
    const deferTimeoutMs = config.spawnWaitTimeoutMs ?? DEFAULT_SPAWN_WAIT_TIMEOUT_MS;
    if (
      staleStamp &&
      meta.confirmGateReask?.stage === currentStage &&
      Date.now() - staleStamp.at >= deferTimeoutMs
    ) {
      ctx.session.updateMeta({ confirmGateDeferredAt: undefined });
      meta = (ctx.session.getMeta() ?? meta) as SessionMeta;
    }
  }

  // Phase 4 / 179 (G5/G7): defer the popup while any top-level subagent is live.
  // A subagent-window Esc collateral-cancels the owner dialog; presenting only
  // when no subagent runs removes that failure mode entirely. The bounded
  // timeout guarantees the gate still pops under a hanging unrelated subagent.
  const deferral = evaluateConfirmGateDeferral(config, meta, resolveAgentMention(config, currentStage) ?? undefined);
  if (deferral === "defer") {
    // Phase 1 (180): read the effective stamp (current visit only). A stale
    // stamp from a previous visit is treated as absent, so the first deferral
    // of the new visit re-stamps and re-emits the audit/notify (visibility).
    const existing = getEffectiveDeferredStamp(meta);
    // Audit and notify only the FIRST deferral of this deferral window (plan G5/G7);
    // subsequent settles stay silent to avoid audit noise and repeated UI notifications.
    if (!existing) {
      ctx.session.updateMeta({ confirmGateDeferredAt: { stage: currentStage, at: Date.now() } });
      await writeAuditLog("confirm_gate_deferred", {
        pipelineId: meta.pipelineId,
        stage: currentStage,
        reason: "top_level_subagent_live",
      });
      ui.notify(ctx, `${currentStage} confirmation deferred until running subagents settle.`);
    } else if (
      shouldEmitWithinWindow(
        `confirm_gate_defer_repeat:${meta.pipelineId}:${currentStage}`,
        AUDIT_THROTTLE_WINDOW_MS,
      )
    ) {
      // Phase 2 / 180: a repeat deferral within the same window stays silent for
      // notifications (bd0886a noise reduction), but a throttled audit keeps the
      // number of deferral rounds observable (F2 blind-spot).
      await writeAuditLog("confirm_gate_defer_repeat", {
        pipelineId: meta.pipelineId,
        stage: currentStage,
        waitedMs: String(Date.now() - existing.at),
        source,
      });
    }
    return { result: "handled", action: "pending", deferred: true };
  }
  if (deferral === "timeout") {
    const timeoutMs = config.spawnWaitTimeoutMs ?? DEFAULT_SPAWN_WAIT_TIMEOUT_MS;
    await writeAuditLog("confirm_gate_defer_timeout", {
      pipelineId: meta.pipelineId,
      stage: currentStage,
      waitedMs: String(timeoutMs),
    }, "warn");
    ui.notify(
      ctx,
      `${currentStage} confirmation gate timeout: a subagent is still running. ` +
        formatConfirmGatePendingCopy(config, currentStage),
    );
  }
  // Phase 2 / 181: ensure a durable trace exists for `/pipeline-resume` across
  // reloads, but only when no effective stamp is already present. Refreshing
  // the anchor at every presentation would shift the defer-timeout window away
  // from the actual deferral start, re-opening the 179 G5/G7 collateral-Esc
  // failure (review #1 fix). When an effective stamp already exists (set by a
  // prior deferral of this visit) it is preserved as the defer-window anchor;
  // its presence is sufficient for `detectPendingConfirmGate` to identify the
  // pending gate on reload. Approve/Reject still clear it when the gate resolves.
  if (!getEffectiveDeferredStamp(meta)) {
    ctx.session.updateMeta({
      confirmGateDeferredAt: {
        stage: currentStage,
        at: Date.now(),
      },
    });
  }

  // 211 Phase 1: "presentation consumes the wake" — the credential must be
  // cleared BEFORE the dialog is shown so the same stage visit cannot wake the
  // owner again (defer branch above does NOT consume: stamp semantics keep the
  // 179 deferral window intact). Re-read meta after updateMeta: production
  // updateMeta() returns a NEW object without mutating the caller's reference
  // (session-state.ts:174, same re-read precedent as the stale-stamp block
  // above), so a stale snapshot here would miss the credential.
  clearConfirmGateEscalation(ctx.session, ctx.session.getMeta() ?? meta);

  // Present TUI dialog
  const rawSelect = ctx.ui?.select;
  if (!rawSelect) {
    // No UI available — pending (notify + no advance, no count change).
    // Phase 2 / 180: this is now the ONLY `confirm_pending` emitter; Esc/dismiss
    // is attributed via confirm_gate_dismissed / _interrupted above.
    await writeAuditLog("confirm_pending", {
      pipelineId: meta.pipelineId,
      stage: currentStage,
      reason: "no ui.select available",
    });
    ui.notify(ctx, `${currentStage} stage requires human confirmation. Awaiting UI interaction.`);
    // 210 Phase 3 (requirement 2.2 #4): a headless session can NEVER answer this
    // gate, so the stall is converged into the decision-provider chain instead of
    // waiting for a UI that does not exist. Disabled policy → baseline notify-only
    // behaviour, verbatim (constraint 4).
    if (isDecisionPolicyEnabled(config)) {
      await convergeConfirmStall(ctx, meta, config);
    }
    return { result: "handled", action: "pending" };
  }

  // Build dialog options based on stage
  // When defaultReject is true for review, reorder to put Reject first (simulates default selection)
  // Phase 5 / 191: Add "Auto Review Plan" option for design-review stage when enabled
  const options = currentStage === "plan"
    ? [
        "Approve & Advance",
        "Reject & Rework (back to clarify)",
        ...(config.stages["design-review"]?.verify?.require ? ["Auto Review Plan"] : []),
        "Cancel"
      ]
    : defaultReject
      ? ["Reject & Send to Fix", "Approve & Complete"]
      : ["Approve & Complete", "Reject & Send to Fix"];

  const selectStartedAt = Date.now();
  const choice = await rawSelect(
    `${currentStage} confirmation gate: please select an action`,
    options,
  );

  // Handle Esc / undefined.
  // Phase 2 / 180: split the dismiss into a genuine user Esc vs a fast
  // collateral cancel, using the shared DECISION_DISMISS_INTERRUPT_MS threshold
  // (aligned with flow-state.ts's decision-menu precedent). Return value and
  // notify text are unchanged — only the audit attribution is enriched.
  if (choice === undefined) {
    const elapsedMs = Date.now() - selectStartedAt;
    const reaskCount = meta.confirmGateReask?.stage === currentStage
      ? meta.confirmGateReask.count
      : 0;
    const interrupted = elapsedMs < DECISION_DISMISS_INTERRUPT_MS;
    await writeAuditLog(
      interrupted ? "confirm_gate_dismiss_interrupted" : "confirm_gate_dismissed",
      {
        pipelineId: meta.pipelineId,
        stage: currentStage,
        mode,
        action: interrupted ? "collateral_suspect" : "user_esc",
        elapsedMs: String(elapsedMs),
        reaskCount: String(reaskCount),
        source,
      },
    );
    ui.notify(ctx, `${currentStage} confirmation cancelled. Awaiting marker or re-trigger.`);
    return { result: "handled", action: "pending" };
  }

  // Dispatch based on choice
  if (choice.startsWith("Approve")) {
    // Determine target stage
    const toStage = currentStage === "plan"
      ? (stageConfig.nextStage ?? "develop")
      : "completed";

    const outcome = await advanceConfirmApproved(config, ctx, meta, currentStage, toStage, ui);
    if (outcome === "advanced") {
      return { result: "handled", action: "advanced", toStage };
    }
    if (outcome === "routed") {
      // 262 (DR-1-3): carry toStage so downstream hints never degrade to "rework".
      return { result: "handled", action: "routed", toStage: "fix" };
    }
    // Advance failed — fall through to pending
    return { result: "handled", action: "pending" };
  }

  // Fix for Issue #1 (Round 4): Handle "Auto Review Plan" option with complete loop
  // This handler creates authorization AND switches stage AND triggers dispatch
  // D02 compliance: does NOT write human confirmation markers
  if (choice === "Auto Review Plan") {
    // 192 Phase 4 (task 1/2): menu enablement uses the STAGE disabled flag plus
    // the ORIGINAL require:false→disabled mapping (F06) — NOT "verify.require
    // must be truthy" as an enablement switch. The JSON loader maps
    // require:false → disabled; code configs keep the explicit false meaning.
    const drStage = config.stages["design-review"];
    if (!drStage || drStage.disabled || drStage.verify?.require === false) {
      ui.notify(ctx, `Auto Review Plan is not available: design-review stage is not enabled.`);
      return { result: "handled", action: "pending" };
    }
    if (!drStage.agentPath || !drStage.skillPath) {
      ui.notify(ctx, `Auto Review Plan is not available: design-review stage configuration is invalid (stages["design-review"].agentPath/skillPath).`);
      return { result: "handled", action: "pending" };
    }

    // Activation only accepts a dispatchable develop target (DR192-01 chain).
    // A reconnected/foreign nextStage (diagnosed via original targets) or a
    // disabled/agentless develop stage BLOCKS instead of silently advancing
    // somewhere else.
    const configuredTarget = config.designReviewOriginalTargets?.["design-review"] ?? drStage.nextStage;
    const developStage = config.stages["develop"];
    if (
      (configuredTarget && configuredTarget !== "develop")
      || !developStage
      || developStage.disabled
      || !developStage.agentPath
    ) {
      const detail = configuredTarget && configuredTarget !== "develop"
        ? `stages["design-review"].nextStage resolves to "${configuredTarget}" (develop required)`
        : `stages["develop"] is missing/disabled/agentless`;
      ui.notify(ctx, `Auto Review Plan is not available: ${detail}.`);
      await writeAuditLog("auto_review_plan_blocked", {
        pipelineId: meta.pipelineId,
        reason: detail,
      });
      return { result: "handled", action: "pending" };
    }

    // Resolve plan document path
    const planDocPath = await resolvePlanDocPath(config, meta);
    if (!planDocPath) {
      ui.notify(ctx, `Auto Review Plan failed: plan document not found.`);
      return { result: "handled", action: "pending" };
    }

    // Compute plan hash
    try {
      const planContent = await fs.readFile(planDocPath, "utf-8");
      const planHash = computeHash(planContent);
      
      // 212 Phase 0: bind the authorization to the PROVABLE owner session
      // file — never a literal "" (absent evidence stays absent so the
      // read-side fallback can no longer be masked). A child never reaches
      // this branch (confirm-gate child early-return above), so isChild is
      // false here and this resolves to THIS session's file.
      const ownerSessionFile = resolveOwnerSessionFile({ isChild, sessionFile });
      // May be undefined: createInitialState omits the field (never ""); the
      // audit below keeps `|| "unknown"` purely for display.
      
      // Create initial authorization state with source="menu" (NOT "direct-entry")
      // 192 Phase 0/4: attribution recorded; round allocation scans the STRICT
      // historical report names of this plan so a new authorization never
      // re-occupies an existing report path (F02/K07).
      const { pickSafeNextRound } = await import("./design-review/entry");
      const safeRound = pickSafeNextRound(planDocPath);
      const initialState = createInitialState(planDocPath, "menu", planHash, ownerSessionFile, {
        pipelineId: meta.pipelineId,
        requirementDoc: meta.requirementDoc,
        round: safeRound,
      });
      
      // Record stage visit to design-review (without writing confirmation markers)
      const visitResult = recordStageVisit(meta, "design-review", effectiveMax(meta, config), config);
      if (!visitResult.ok) {
        ui.notify(ctx, `Auto Review Plan failed: max loop cycle limit reached`);
        return { result: "handled", action: "pending" };
      }
      
      // Fix #1 (Round 4): Complete the loop - switch stage AND set metadata.
      // 192 fix (issue 7, plan Phase 4 task 3): authorization establishment
      // uses a RELIABLE commit (strict dual-write + read-back + expectation
      // anchor). On conflict/unavailability the entry reports pending and
      // dispatches NOTHING — a shared-write failure can never leave the loop
      // running on unpersisted authorization.
      // 192 fix (issue 5 chain): the popup durable-trace stamp
      // (confirmGateDeferredAt) is cleared here exactly like the Approve
      // path does — the menu choice resolved the gate. Leaving it would make
      // the later authorized FAIL→plan update dispatch bounce off the G2
      // confirm-gate deferral guard (stage_spawn_skipped).
      const freshForExpect = ctx.session.getMeta() ?? meta;
      const authCommit = strictCommitMeta(
        ctx.session,
        {
          designReview: initialState,
          // 193 Phase 3 (task 6): a NEW design-review authorization ALWAYS
          // takes over — the pending RECHECK marker (if any) is cleared in
          // this SAME strict commit.
          designReviewRecheck: undefined,
          previousStage: currentStage,
          currentStage: "design-review" as PipelineStage,
          stageStartTime: Date.now(),
          // Reset verify/loop counters for the new stage — including the
          // 216 P3 stage-exit refusal accounting (T2.4).
          ...stageMigrationResetCounters(),
          verifyFailures: [],
          verifyConfigError: undefined,
          violations: [],
          loopCycleCount: visitResult.patch.loopCycleCount,
          stageVisitOrder: visitResult.patch.stageVisitOrder,
          confirmGateDeferredAt: undefined,
        },
        expectedFromCurrent(freshForExpect),
      );
      if (authCommit.status !== "persisted") {
        ui.notify(
          ctx,
          `Auto Review Plan failed: authorization commit ${authCommit.status} (${authCommit.reason}); nothing was dispatched.`,
        );
        await writeAuditLog("auto_review_plan_commit_failed", {
          pipelineId: meta.pipelineId,
          status: authCommit.status,
          reason: authCommit.reason,
          authorizationId: initialState.authorizationId,
        }, "error");
        return { result: "handled", action: "pending" };
      }
      
      // Audit log
      await writeAuditLog("auto_review_plan_authorised", {
        pipelineId: meta.pipelineId,
        fromStage: currentStage,
        toStage: "design-review",
        authorizationId: initialState.authorizationId,
        planDoc: planDocPath,
        planHash: planHash.substring(0, 12),
        sessionFile: ownerSessionFile || "unknown",
        action: "stage_switched",
      });
      
      // Fix #1 (Round 4): Dispatch review agent via coordinator
      // Since dispatchAfterResume now skips design-review (N-3 fix),
      // we must explicitly call coordinator to dispatch the review agent
      // 227 Phase 2 (D-8): the dispatch seam is shared with every other entry
      // (`dispatchDesignReviewEntry`) — one dispatch, one audit, one watchdog.
      const freshMeta = ctx.session.getMeta();
      if (freshMeta) {
        const dispatched = await dispatchDesignReviewEntry({
          ctx: ctx as unknown as Parameters<typeof dispatchDesignReviewEntry>[0]["ctx"],
          config,
          meta: freshMeta,
          state: initialState,
          // 235 D10 (DR-1-1): shell capability for the code-deny baseline.
          ...(execFn ? { execFn } : {}),
        });
        ui.notify(
          ctx,
          dispatched.ok
            ? `Design review agent dispatched successfully.`
            : `Design review dispatch pending: ${dispatched.message}`,
        );
      }
      
      ui.notify(ctx, `Auto Review Plan authorised. Entering design-review stage.`);
      // 210 Phase 2: the authorization commit switched to `design-review` (a new
      // visit with a fresh `stageStartTime`) — re-arm the stage clocks.
      armStageWatchdog(ctx, config, { progressSource: "stage_advance" });
      return { result: "handled", action: "advanced", toStage: "design-review" };
    } catch (err) {
      ui.notify(ctx, `Auto Review Plan failed: ${(err as Error).message}`);
      return { result: "handled", action: "pending" };
    }
  }

  if (choice.startsWith("Reject")) {
    // Determine reject target stage
    const toStage = currentStage === "plan" ? "clarify" : "fix";

    // Increment rejection counter
    const nextCount = (meta.confirmRejections ?? 0) + 1;
    const maxRejections = resolveConfirmMaxRejections(config, stageConfig);

    if (nextCount > maxRejections) {
      // Overflow — handle according to config
      const overflowResult = await handleConfirmOverflow(config, ctx, meta);
      if (overflowResult === "terminate") {
        // Abort pipeline
        ctx.session.updateMeta({
          flowState: "aborted",
          terminateReason: "confirm_overflow",
        });
        ui.notify(ctx, `Pipeline aborted: ${currentStage} confirm rejection limit exceeded.`);
        return { result: "handled", action: "aborted" };
      }
      if (overflowResult === "pending") {
        // No UI / Esc — pending (no advance, no count change). The rejection cap
        // is already exhausted here, so nothing can move this stage forward on
        // its own: unlike a plain gate dismiss (re-ask budget / deferral still
        // apply), this IS the terminal silent stall of requirement 2.2 #5.
        ui.notify(ctx, `${currentStage} confirm overflow. Awaiting UI interaction.`);
        // 210 Phase 3: converge it when the decision-provider chain is configured;
        // an unconfigured project keeps the baseline pending behaviour verbatim.
        if (isDecisionPolicyEnabled(config)) {
          await convergeConfirmStall(ctx, meta, config);
        }
        return { result: "handled", action: "pending" };
      }
      // overflowResult === "continue": reset counter to 0 and route
      const routedContinue = await routeConfirmReject(config, ctx, meta, currentStage, toStage, 0);
      if (!routedContinue) {
        // Routing aborted (maxLoopCycles freeze) — gate handled but frozen
        return { result: "handled", action: "aborted" as const };
      }
      return { result: "handled", action: "routed", toStage };
    }

    // Not exceeded — route with incremented counter
    const routed = await routeConfirmReject(config, ctx, meta, currentStage, toStage, nextCount);
    if (!routed) {
      // Routing aborted (maxLoopCycles freeze) — gate handled but frozen
      return { result: "handled", action: "aborted" as const };
    }
    return { result: "handled", action: "routed", toStage };
  }

  // Cancel
  await writeAuditLog("confirm_cancelled", {
    pipelineId: meta.pipelineId,
    stage: currentStage,
    action: "user_cancelled",
  });
  ui.notify(ctx, `${currentStage} confirmation cancelled.`);
  return { result: "handled", action: "pending" };
}

/**
 * Phase 3 / 180: Detects a pending manual confirm gate that `/pipeline-resume`
 * can re-enter.
 *
 * The predicate mirrors the gate's own preconditions:
 * - current stage is plan or review
 * - the stage's confirm mode is "manual"
 * - a persisted trace of a prior gate interaction exists for this stage —
 *   either `confirmGateReask` scoped to the stage, or an *effective*
 *   `confirmGateDeferredAt` (Phase 1 valid-window stamp)
 * - the stage document does not already carry the confirm marker
 *
 * The re-ask count is intentionally NOT part of the predicate: `/pipeline-resume`
 * stays a deterministic entry point even after the bounded auto re-ask budget is
 * exhausted (V4). The gate itself remains the idempotency authority (stage guard,
 * marker check, deferral check) — the predicate only decides whether to call it.
 *
 * Fail-open: an unresolvable or unreadable stage document is treated as
 * "no marker" (consistent with the gate's own read guard).
 *
 * @param config - Pipeline configuration
 * @param meta - Current session metadata
 * @returns true when a pending manual confirm gate should be re-presented
 */
export async function detectPendingConfirmGate(
  config: PipelineConfig,
  meta: SessionMeta,
): Promise<boolean> {
  const stage = meta.currentStage;
  if (stage !== "plan" && stage !== "review") return false;

  const stageConfig = config.stages[stage];
  if (stageConfig?.confirm?.mode !== "manual") return false;

  // A prior gate interaction must have left a durable trace for this stage.
  const reaskHit = meta.confirmGateReask?.stage === stage;
  const deferredHit = getEffectiveDeferredStamp(meta) !== undefined;
  if (!reaskHit && !deferredHit) return false;

  const docPath = await resolveStageDocPath(config, meta, stage);
  if (!docPath) return true;
  try {
    await fs.access(docPath);
    const content = await fs.readFile(docPath, "utf-8");
    if (CONFIRM_MARKER_RE.test(content)) return false;
  } catch {
    // File missing/unreadable → treat as no marker (fail-open, same as the gate)
  }
  return true;
}

/**
 * Phase 3 / 180: Shared confirm-gate accounting.
 *
 * Extracted verbatim from agent-settled's post-gate bookkeeping so the
 * `/pipeline-resume` re-entry path and the owner auto re-ask chain share exactly
 * the same re-ask semantics (DRY).
 *
 * Semantics:
 * - owner + pending + NOT a system deferral → increment the stage-scoped re-ask count
 * - owner + advanced/routed → clear the re-ask bookkeeping
 * - everything else (aborted / no-gate / deferred / child) → no accounting
 *
 * A system deferral (`gate.deferred`) must NOT consume the re-ask budget,
 * otherwise the bounded timeout fallback becomes unreachable (fb9822d).
 *
 * @param session - Session state writer (updateMeta)
 * @param meta - Current session metadata (stage + prior re-ask count)
 * @param gate - Result returned by maybeHandleConfirmGate
 * @param isChild - Whether the calling session is a child/subagent
 */
export function recordConfirmGateOutcome(
  session: {
    updateMeta: (patch: Partial<SessionMeta>) => SessionMeta | undefined;
    getMeta?: () => SessionMeta | undefined;
    updateMetaVerified?: Parameters<typeof strictCommitMeta>[0]["updateMetaVerified"];
  },
  meta: SessionMeta,
  gate: ConfirmGateResult,
  isChild: boolean,
  /** 194 C5: raw entry ctx for owner evidence on bound strict writes. */
  runtimeCtx?: unknown,
): void {
  if (gate.result !== "handled") return;

  const write = (patch: Partial<SessionMeta>) => {
    // 194 C5: a bound confirm count is a strict-anchored gate write — with a
    // participating run it NEVER falls back to a plain updateMeta; refusal
    // performs zero counting (the caller then reports honestly).
    if (runtimeCtx !== undefined && boundActiveRun(meta, meta.currentStage)) {
      const res = commitBoundGateWrite({
        session,
        meta,
        sourceStage: meta.currentStage,
        patch,
        runtimeCtx,
      });
      if (res.status === "refused") {
        void safeWriteAuditLog("transition_commit", {
          action: "bound_confirm_count_refused",
          pipelineId: meta.pipelineId ?? "unknown",
          stage: meta.currentStage,
          reason: res.reason,
        }, "warn");
      }
      return;
    }
    session.updateMeta(patch);
  };

  if (!isChild && gate.action === "pending" && !gate.deferred) {
    const reask = meta.confirmGateReask;
    write({
      confirmGateReask: {
        stage: meta.currentStage,
        count: (reask?.stage === meta.currentStage ? reask.count : 0) + 1,
      },
    });
  } else if (!isChild && (gate.action === "advanced" || gate.action === "routed")) {
    // 211 Phase 1: the gate RESOLVED — clear the escalation credential together
    // with the re-ask bookkeeping. This single point serves agent-settled,
    // /pipeline-resume and the chat-turn re-presentation (no second cleaner).
    write({ confirmGateReask: undefined, confirmGateEscalation: undefined });
  }
}

/**
 * Type alias for the context shape expected by confirm gate functions.
 * Matches the RuntimeCtx shape used by callers (agent-settled, stage-advancer).
 */
export type ConfirmGateCtx = {
  session: {
    getMeta: () => SessionMeta | undefined;
    updateMeta: (patch: Partial<SessionMeta>) => SessionMeta | undefined;
  };
  ui?: {
    notify: (msg: string) => void;
    select?: (message: string, options: string[]) => Promise<string | undefined>;
    transition?: (ctx: unknown, from: string, to: string) => void;
    clearStage?: (ctx: unknown) => void;
  };
  pi?: { sendUserMessage?: (msg: string, opts?: Record<string, unknown>) => void };
};

/**
 * Dependencies injected into the stage advancer for verification execution.
 */
export interface StageAdvancerDeps {
  /** Dependency-injected shell execution function (replaces child_process.execSync) */
  execFn?: ExecFn;
}

/**
 * Creates the `stage_advance` tool.
 *
 * When invoked by the agent:
 * 1. Reads the current stage from SessionMeta.
 * 2. Determines the target stage (optional `nextStage` arg overrides config default).
 * 3. Validates the target stage exists and differs from the current stage.
 * 4. If the current stage requires verification (`verify.require=true`), runs
 *    `runVerification` first — advances only on success.
 * 5. Updates metadata and performs the UI stage transition.
 *
 * @param config - The pipeline configuration
 * @param deps - Optional dependencies (execFn for shell execution in verifiers)
 * @returns A Tool object for the "stage_advance" tool
 */
export function createStageAdvancer(config: PipelineConfig, deps?: StageAdvancerDeps): Tool {
  const ui = createPipelineUI(config);
  return {
    name: "stage_advance",
    description:
      "Advance the pipeline to the next stage. Reads the current stage from session metadata, " +
      "looks up the configured next stage, and updates the session state. " +
      "If the current stage has verification enabled, runs the verification gate first — " +
      "advances only when verification passes. " +
      "Optionally accepts a `nextStage` parameter to override the default transition target " +
      "(e.g. review → fix instead of review → completed). " +
      "Supports `skipVerify: true` as an escape hatch for verification configuration errors " +
      "(EISDIR/empty path/directory/unresolved placeholder) — will be rejected when no " +
      "config-class error is present. " +
      "Call this when the current stage's work is complete and validated.",
    parameters: {
      type: "object",
      properties: {
        nextStage: {
          type: "string",
          description:
            "Override the default next stage target. Must be a valid stage name " +
            "defined in the pipeline config and different from the current stage. " +
            "When omitted, uses the stage's configured nextStage.",
        },
        skipVerify: {
          type: "boolean",
          description:
            "Skip the verification gate and advance directly. " +
            "Only allowed when the current verification failure is a config-class error " +
            "(EISDIR, empty path, directory path, or unresolved requirementDoc placeholder). " +
            "Will be rejected if no config-class error is detected.",
        },
        needConfirm: {
          type: "boolean",
          description:
            "Smart-confirm mode only: set true when the stage work is complex and requires " +
            "human confirmation before advancing. Omit/false advances automatically " +
            "(recorded as confirm_smart_skip in the audit log).",
        },
        reenter: {
          type: "boolean",
          description:
            "Re-enter the CURRENT stage (e.g. after a summary hash mismatch). Clears this " +
            "visit's summary/verify/spawn artifacts and restarts the stage clock; the stage " +
            "does not change. Cannot be combined with nextStage.",
        },
        reviewConclusion: {
          type: "string",
          enum: ["pass", "fail"],
          description:
            "Review verdict declaration (review stage only). " +
            "\"fail\" auto-routes to fix stage without going through the confirm gate. " +
            "\"pass\" proceeds to the original verify + confirm gate flow. " +
            "Omit to fall back to the default verify + manual confirm gate behavior.",
        },
      },
      required: [],
    },
    execute: async (args: Record<string, unknown>, ctx?: any): Promise<unknown> => {
      if (!ctx?.session) {
        return { error: "No session context available" };
      }

      const rawMeta = ctx.session.getMeta() as SessionMeta | undefined;
      // Phase 1 (197): refresh audit routing context on every tool entry
      setAuditPipelineContext(rawMeta?.pipelineId);
      // Phase 2b (173) C3: dormant guard — guidance message
      if (!rawMeta || isDormant(rawMeta)) {
        return { message: DORMANT_NO_PIPELINE_MESSAGE };
      }
      const meta: SessionMeta = rawMeta;
      const currentStage: PipelineStage = meta.currentStage;

      // 194 Phase 3 (C5): the caller gate runs BEFORE the coordinator and any
      // verification/confirmation/counting. A current child only registers its
      // declaration; stale/unknown callers get zero side effects; the owner
      // continues with bound strict commits downstream.
      const toolGate = await gateStageToolCall({
        tool: "stage_advance",
        config,
        session: ctx.session,
        meta,
        args,
        runtimeCtx: ctx,
      });
      if (toolGate.kind === "return") return toolGate.result;
      if (toolGate.kind === "owner-bound") {
        // Relay: a stored `needConfirm: true` is never downgraded by omitted
        // args, and a stored target fills an omitted one (C5 rule 3).
        args = applyDeclarationRelay(args, toolGate.run.declaration);
      }

      // Phase 3 (191): Design-review coordinator delegation
      // When design-review is active, delegate routing decisions to coordinator
      // 193 Phase 3 (task 1): shared safe builder — UI bound receiver-preserving,
      // role evidence recorded honestly (unknown/child fail closed inside the
      // coordinator), provenance = "tool" (never a model parameter).
      const coordinatorCtx = createDesignReviewRuntimeContext({
        config,
        session: ctx.session,
        interactionSource: "tool",
        roleCtx: ctx,
        rawUi: ctx.ui,
        pi: ctx.pi,
        // 235 D10 (DR-1-1): shell capability for the code-deny baseline sample.
        ...(deps?.execFn ? { verificationOptions: { execFn: deps.execFn } } : {}),
      });
      const coordinatorResult = await coordinateDesignReview(coordinatorCtx, meta, "advance");
      if (coordinatorResult.status === "handled" && coordinatorResult.action === "frozen") {
        // 192 Phase 4 (task 8): budget freeze must be real (idempotent helper)
        const { freezeAndPrompt: freezePrompt } = await import("./flow-state");
        await freezePrompt(
          // 217 review issue 1 (High): forward the declared capability — the
          // T2.2 frozen-menu gate reads `ctx.hasUI` on the advance-time
          // design-review budget freeze path.
          { session: ctx.session, ui: ctx.ui, _ctx: ctx._ctx, hasUI: ctx.hasUI } as Parameters<typeof freezePrompt>[0],
          ctx.session.getMeta() ?? meta,
          coordinatorResult.reason,
          config,
          { ui: ctx.ui },
        );
      }
      if (coordinatorResult.status === "handled") {
        // 193 Phase 0 (task 5): ONE honest consumer shared with the hook and the
        // other tool entries. `verify_failed` records exactly one retry-budget
        // attempt (and never reports success); a child subagent defers to its
        // owner with zero budget.
        const outcome = await consumeDesignReviewResult({
          result: coordinatorResult,
          meta: ctx.session.getMeta() ?? meta,
          entry: "tool",
          ctx: {
            session: ctx.session,
            ui: ctx.ui
              ? {
                  notify: (msg: string) => { ctx.ui?.notify?.(msg); },
                  ...(typeof (ctx.ui as { select?: unknown }).select === "function"
                    ? {
                        select: (msg: string, options: string[]) =>
                          (ctx.ui as { select: (m: string, o: string[]) => Promise<string | undefined> }).select(msg, options),
                      }
                    : {}),
                }
              : undefined,
            pi: ctx.pi,
            // 217 review issue 1 (High): the consume ctx is forwarded verbatim
            // into applyVerifyFail → freezeAndPrompt; the declared capability
            // must survive that chain.
            hasUI: ctx.hasUI,
            config,
          },
          config,
          ui,
          runtimeCtx: ctx,
        });
        return outcome.toolResult ?? { success: false, action: coordinatorResult.action, message: outcome.message };
      }
      // coordinatorResult.status === "not-applicable" → continue with original flow

      // 227 Phase 3 (D-5): explicit same-stage re-entry. Clears the CURRENT
      // visit's artifacts so the executor is re-dispatched with a fresh clock;
      // no stage change (the old `nextStage=<current>` form is now rejected).
      if (args.reenter === true) {
        if (typeof args.nextStage === "string" && args.nextStage.trim().length > 0) {
          return { success: false, message: "reenter does not accept nextStage", currentStage };
        }
        const { [currentStage]: _dropped, ...restSummaries } = meta.summaries ?? {};
        const nextStageStart = Date.now();
        ctx.session.updateMeta({
          summaries: restSummaries,
          verifyAttempts: 0,
          verifyFailures: [],
          violations: [],
          precheckBlocked: undefined,
          confirmGateDeferredAt: undefined,
          confirmGateReask: undefined,
          stageStartTime: nextStageStart,
          spawnedStages: { ...(meta.spawnedStages ?? {}), [currentStage]: undefined },
        });
        // 227 review fix (issue 2): the review ROUND ledger is bound to the
        // visit clock (`reviewRound.stageStartTime === meta.stageStartTime` is
        // completion-gate evidence ⑤). Rebasing the clock without rebinding the
        // round left a re-entered review permanently rejected. Rebinding through
        // the shared allocator keeps the round monotonic (rule 4: a genuinely
        // new visit advances the index) and the `review_round_allocated` audit.
        // 227 review fix (issue 1, round 4): `reenter` MUST be a genuinely new
        // visit — inside a `/pipeline-start` resumed period the resume-continuity
        // rule would otherwise keep the old `index`/`enteredAt`, so a PASS report
        // written before the re-entry could still satisfy the freshness baseline.
        if (currentStage === "review") {
          // the exhausted-loop RE-ENTRY ban — an
          // explicit re-entry into a banned review loop freezes (audited).
          const { loopBinding, guardLoopReentry } = await import("./auto-pipeline/loop-reentry-guard");
          const loop = loopBinding(config, meta, currentStage);
          if (loop !== null) {
            const banned = await guardLoopReentry(ctx as never, meta, config, loop);
            if (banned) {
              return {
                success: false,
                message: `Stage "${currentStage}" re-entry is blocked: the loop is exhausted (loop_reentry_blocked). Reset the loop budget to continue.`,
                currentStage,
              };
            }
          }
          ensureReviewRound(
            { ...meta, stageStartTime: nextStageStart, summaries: restSummaries },
            ctx.session,
            nextStageStart,
            "reenter",
          );
        }
        await safeWriteStageAudit(config, "stage_reenter", meta, { stage: currentStage });
        return {
          success: true,
          message: `Stage "${currentStage}" re-entered. Regenerate its deliverables and summary.`,
          currentStage,
        };
      }

      // G7: Block advance when develop/fix stage has uncommitted changes.
      // Fail-open: skip check when execFn is unavailable.
      if ((currentStage === "develop" || currentStage === "fix") && deps?.execFn) {
        try {
          const gitStatus = await deps.execFn("git", ["status", "--porcelain"], config.projectRoot);
          if (gitStatus && gitStatus.stdout.trim().length > 0) {
            await safeWriteStageAudit(config, "stage_advance_blocked_uncommitted", meta, {
              fromStage: currentStage,
              reason: "uncommitted_changes",
            }, "warn");
            return {
              success: false,
              message: "Uncommitted changes detected. Please commit all changes before advancing.",
              currentStage,
            };
          }
        } catch {
          // Fail-open: git command failure should not block advance
        }
      }

      // Phase 4 (143): Hash integrity check — if current stage has a summary
      // with a hash mismatch, block advance and prompt for re-entry.
      // Only check the current stage's summary (not all stages).
      if (meta.summaries[currentStage]) {
        const currentCheck = checkStageSummaryHash(meta, currentStage);
        if (currentCheck && !currentCheck.match) {
          const mismatchedStage = currentCheck.stage;
          return {
            success: false,
            message:
              `Summary '${mismatchedStage}' has been modified manually (hash mismatch). ` +
              `Cannot advance. Re-enter stage '${mismatchedStage}' to regenerate summary.`,
            mismatchedStage,
            hint: `stage_advance({ reenter: true })`,
          };
        }
      }

      // (a) Intercept completed stage
      if (currentStage === "completed") {
        await safeWriteStageAudit(config, "stage_advance_failed", meta, {
          fromStage: "completed",
          reason: "already_completed",
        }, "warn");
        return {
          success: false,
          message: "Pipeline is already completed",
          currentStage: "completed",
        };
      }

      const stageConfig = config.stages[currentStage];

      // 227 Phase 2 (D-8): the domain is the ONLY authorization to leave
      // design-review. A child-deferred entry must be completed by the owner
      // first (its transition already happened, but no domain exists yet).
      if (currentStage === "design-review" && !(ctx.session.getMeta()?.designReview)) {
        await safeWriteStageAudit(config, "stage_advance_failed", meta, {
          fromStage: "design-review",
          reason: "design_review_entry_required",
        }, "warn");
        return {
          success: false,
          message:
            "design-review has no authorisation domain yet — the owner completes the pending entry on its next settle.",
          currentStage,
        };
      }

      // (b)/(c) 227 Phase 3 (D-4): the ONLY legal forward target is the
      // configured `nextStage`. `completed` is plugin-exclusive and
      // `awaiting_human` exists on the human track only (D-17).
      const argNextStage = typeof args.nextStage === "string" ? args.nextStage.trim() : "";
      // 227 review fix (issue 3): a declared review FAIL routes through the
      // dedicated early branch below, which deliberately IGNORES `nextStage`.
      // The whitelist runs first, so the natural
      // `{ nextStage: "fix", reviewConclusion: "fail" }` spelling must not be
      // rejected as `not_successor` before that branch can run.
      const argReviewConclusion = typeof args.reviewConclusion === "string" ? args.reviewConclusion.trim() : "";
      const declaredReviewFail = currentStage === "review" && argReviewConclusion === "fail";
      const legalNext = resolveLegalNextStage({
        config,
        currentStage,
        ...(argNextStage && !declaredReviewFail ? { requested: argNextStage } : {}),
        isAutoJob: Boolean((ctx.session.getMeta() ?? meta).autoJob),
      });
      if (!legalNext.ok) {
        await safeWriteStageAudit(config, "stage_advance_failed", meta, {
          fromStage: currentStage,
          reason: legalNext.reason,
          target: argNextStage,
        }, "warn");
        // 238 (W8/I6): the natural `nextStage:"fix"` spelling from review is
        // rejected by the successor whitelist — the feedback must NAME the
        // one legal spelling so the model can act on it.
        const reviewFixHint =
          legalNext.reason === "not_successor" && currentStage === "review" && argNextStage === "fix"
            ? ' Use stage_advance({ reviewConclusion: "fail" }) to route review → fix.'
            : "";
        return {
          success: false,
          message: `Invalid nextStage "${argNextStage}": ${describeLegalNextStageFailure(legalNext.reason)} ${describeInvalidNextStage(legalNext.legal)}${reviewFixHint}`,
          currentStage,
          ...(legalNext.reason === "same_stage" ? { hint: "stage_advance({ reenter: true })" } : {}),
        };
      }
      const resolvedTarget: PipelineStage | null = legalNext.target;

      // Phase 0 (182) G5: Fix stage must route through review — block direct
      // advancement to terminal states (completed/awaiting_human) from fix.
      // This enforces the quality loop: fix → review → (confirm) → completed.
      if (currentStage === "fix" && (resolvedTarget === "completed" || resolvedTarget === "awaiting_human")) {
        await safeWriteStageAudit(config, "stage_advance_failed", meta, {
          fromStage: currentStage,
          reason: "fix_terminal_blocked",
          target: String(resolvedTarget),
        }, "warn");
        return {
          success: false,
          message: `Fix stage must route back to "review" for re-review. nextStage "${resolvedTarget}" is not allowed from "fix". ${describeInvalidNextStage(buildStageSequence(config, currentStage))}`,
          currentStage,
        };
      }

      // 238 (W4/I2/V14/DR-1-9): the review-declaration REPORT gate.
      // ANY stage_advance from review that will DECLARE A CONCLUSION OR LEAVE
      // (explicit `reviewConclusion`, explicit `nextStage`, or the configured
      // successor) validates the CURRENT round's report contract FIRST —
      // decoupled from `argReviewConclusion` (a bare `stage_advance({})` that
      // advances via the configured successor is gated too). An invalid or
      // missing report yields immediate executable feedback and produces NO
      // round facts: no `reviewLedger` write, no round allocation, no streak
      // accounting, no freeze, no advance (I2).
      if (currentStage === "review" && (argReviewConclusion !== "" || argNextStage !== "" || resolvedTarget !== null)) {
        const reportGate = await gateReviewDeclaration(config, ctx, meta);
        if (reportGate !== undefined) return reportGate;
      }

      // (c2) Review conclusion declaration handling (163 Goal 2)
      // `argReviewConclusion` / `declaredReviewFail` were computed before the
      // sequence whitelist (227 review fix, issue 3).
      // Track declaration so agent-settled can distinguish "declared but not advanced"
      // (verify fail / confirm gate pending / overflow pending) from "not declared".
      //
      // 225 code-review fix (issue 7): a NEW declaration invalidates any
      // pending fail-route debt of THIS visit — "declared fail then declared
      // pass in the same visit" (or any other path) leaves no routing debt to
      // be consumed at settle. The fail branch below re-writes the debt after
      // this clear, so an actual fail declaration keeps its deferral semantics.
      //
      // the review/fix loop's no-progress ledger
      // is evaluated AT DECLARATION TIME. `frozen` ⇒ IMMEDIATE return — no
      // debt write, no routing, no commit (the module already froze the flow
      // and audited `no_progress_detected`).
      if (currentStage === "review" && argReviewConclusion) {
        const outcome = await noteReviewRoundOutcomeForStageAdvancer(config, ctx, meta);
        if (outcome !== undefined) return outcome;
        ctx.session.updateMeta({
          reviewConclusionDeclared: true,
          reviewPendingFail: undefined,
          deferredAdvance: undefined,
        });
      }
      if (argReviewConclusion && currentStage !== "review") {
        // reviewConclusion passed in non-review stage — ignore and audit
        await writeAuditLog("review_conclusion_ignored", {
          pipelineId: meta.pipelineId,
          stage: currentStage,
          reviewConclusion: argReviewConclusion,
          reason: "reviewConclusion only applies to review stage",
        }, "warn");
        // Fall through to original flow (do not return)
      } else if (currentStage === "review" && argReviewConclusion === "fail") {
        // Review declared fail → auto-route to fix (no counting, no overflow)
        // Bug 4 fix: explicit declaration also does not count, matching auto-route behavior
        //
        // 225 Phase 3 (T4, 22:18:04 replay): when the review EXECUTOR is still
        // alive, routing to fix in the same turn created TWO concurrent
        // executors. The declaration is persisted (`reviewPendingFail`) and the
        // next owner settle routes ONCE after the executor is gone. The
        // same-turn dispatch marker is CONSUMED first: an observed
        // stage_advance call proves the executor is acting, so "dispatch in
        // flight" no longer describes reality.
        ctx.session.updateMeta({
          reviewPendingFail: { stageStartTime: meta.stageStartTime, declaredAt: Date.now() },
          ...(meta.reviewDispatchedAt?.stageStartTime === meta.stageStartTime
            ? { reviewDispatchedAt: undefined }
            : {}),
        });
        if (isReviewExecutorLive(config, meta)) {
          await safeWriteStageAudit(config, "review_verdict_deferred_live_executor", meta, {
            reason: "explicit-declaration",
          });
          return {
            success: true,
            message: "Review declared fail. Routing to fix is deferred until this review executor settles.",
            currentStage: "review",
          };
        }
        ctx.session.updateMeta({ reviewPendingFail: undefined, deferredAdvance: undefined });
        const routed = await routeConfirmReject(config, ctx, meta, "review", "fix", meta.confirmRejections ?? 0, {
          reason: "reviewConclusion declared fail (explicit, no count)",
          auditEvent: "review_auto_route_fix",
        });
        if (!routed) {
          // Routing aborted (e.g. maxLoopCycles freeze) — return failure
          const frozenMeta = ctx.session.getMeta() as SessionMeta;
          return {
            success: false,
            message: `Max loop cycles reached. Cannot route to "fix". Pipeline frozen. Use the decision menu to continue.`,
            currentStage: frozenMeta.currentStage,
          };
        }
        const updatedMeta = ctx.session.getMeta() as SessionMeta;
        // Phase 2 / 200_Bug: immediate status bar refresh at routing point (main path)
        syncStageStatusBar(createPipelineUI(config), ctx);
        return { success: true, message: "Review declared fail. Routed to fix.", currentStage: updatedMeta.currentStage };
      }
      // reviewConclusion === "pass" or not provided → fall through to original verify + confirm gate flow

      // 189 Bug 3: Entry check — if precheckBlocked flag is set for current stage,
      // re-run precheck and block again if still failing (closes bypass path via skipVerify)
      if (meta.precheckBlocked?.stage === currentStage) {
        const precheckRetry = await precheckRequiredFiles(config, meta);
        if (!precheckRetry.passed) {
          // Still failing — return identical block + audit hardstop
          await safeWriteStageAudit(config, "stage_advance_precheck_hardstop", meta, {
            stage: currentStage,
            missing: precheckRetry.missing.join(","),
          }, "warn");
          return {
            success: false,
            message: `Required deliverables not yet produced. Please create: ${precheckRetry.missing.join(", ")}`,
            precheck: true,
            missing: precheckRetry.missing,
          };
        }
        // Precheck now passes — clear the flag and continue
        ctx.session.updateMeta({ precheckBlocked: undefined });
      }

      // (d) Verification gate: run when stage requires it (unless skipVerify is valid)
      const argSkipVerify = args.skipVerify === true;
      if (stageConfig.verify?.require && !argSkipVerify) {
        // P1: Pre-check required files before running full verification
        const precheck = await precheckRequiredFiles(config, meta);
        if (!precheck.passed) {
          // 189 Bug 3: persist hard-stop flag to prevent bypass via skipVerify
          ctx.session.updateMeta({
            precheckBlocked: {
              stage: currentStage,
              missing: precheck.missing,
              at: Date.now(),
            },
          });
          // Required files not yet produced — return guidance without failure/freeze
          return {
            success: false,
            message: `Required deliverables not yet produced. Please create: ${precheck.missing.join(", ")}. Verify whether ALL phases planned in the plan doc are registered under '**dev commit id**' in the commit doc. Append missing commit ids, commit them, then call stage_advance again.`,
            precheck: true,
            missing: precheck.missing,
          };
        }

        // Phase 4 (162): auto-write confirm marker for plan stage (auto mode).
        const ctxForAutoWrite = { ui: { notify: (msg: string) => ui.notify(ctx, msg) } };
        await autoWriteConfirmMarker(config, ctxForAutoWrite, meta, ui);

        const messages = extractAssistantMessages(ctx._ctx);
        // Extract tool call records for selfVerifySkip (same as agent-settled hook path)
        const toolCallRecords = extractToolCallRecords(ctx._ctx);

        // Phase 4 (162): defer plan marker rule when confirm mode is manual/smart (C2 fix).
        // 222 Phase 1: the rule targets the CONFIGURED design directory.
        const deferPatterns = shouldDeferPlanMarkerRule(currentStage, stageConfig)
          ? [buildPlanConfirmMarkerRule(docsDirsOf(config).designDir)]
          : [];

        const vr = await runVerification(config, meta, messages, {
          execFn: deps?.execFn,
          toolCallRecords,
          deferContentPatterns: deferPatterns,
        });

        // 148 Phase 3: Config-error skip → treat as pass with notify/audit
        if (vr.skipped) {
          const errorSummary = vr.configErrors?.join("; ") ?? "unknown config error";
          ui.notify(ctx, `Verification config error: ${errorSummary}. Verification skipped. See guide.md for correct rule syntax.`);
          await safeWriteStageAudit(config, "verify_config_skip", meta, {
            fromStage: currentStage,
            errorCount: String(vr.configErrors?.length ?? 0),
            errors: errorSummary,
          }, "warn");
          // Skip verify-fail branch, continue to advance below
        } else {
          // S1: Verification passes only on structured rules (rulePassed)
          const verifyPassed = vr.rulePassed;
          if (!verifyPassed) {
            // Audit verify-gate failure
            await safeWriteStageAudit(config, "stage_advance_failed", meta, {
              fromStage: currentStage,
              reason: "verify_failed",
            }, "warn");
            // Build shared result shape for applyVerifyFail
            const sharedResult = {
              structuredResult: vr.verifyResult?.structured,
              ruleMissing: vr.ruleMissing,
              verifyResult: vr.verifyResult,
              // Phase 9: pass rule set identity fields for audit and owner-visible messages
              rulesSource: vr.rulesSource,
              rulesParsed: vr.rulesParsed,
              selfVerifySkip: vr.selfVerifySkip,
              parseError: vr.parseError,
            };
            const failResult = await applyVerifyFail(ctx, meta, currentStage, sharedResult, "tool", ui, config);
            return {
              success: false,
              message: failResult.message,
              failures: failResult.failures,
            };
          }
        }

        // Phase 4 (162): confirm gate after verify passes.
        const confirmMode = stageConfig.confirm?.mode ?? "auto";
        if (confirmMode !== "auto") {
          const ctxForGate = {
            session: ctx.session,
            ui: ctx.ui,
            pi: (ctx as { pi?: { sendUserMessage?: (msg: string, opts?: Record<string, unknown>) => void } }).pi,
          };
          // Phase 1 / 181: pass the real session role so child sessions take the
          // zero-side-effect bypass instead of presenting the owner dialog.
          const role = detectSessionRole(ctx);
          const gate = await maybeHandleConfirmGate(config, ctxForGate, meta, ui, {
            mode: confirmMode,
            needConfirm: args.needConfirm === true,
            isChild: role.isChild,
            sessionFile: role.sessionFile,
            // 235 D10 (DR-1-1): shell capability for the code-deny baseline.
            ...(deps?.execFn ? { execFn: deps.execFn } : {}),
          });
          if (gate.result === "handled") {
            if (gate.action === "advanced" || gate.action === "routed") {
              const updatedMeta = ctx.session.getMeta() as SessionMeta;
              return {
                success: true,
                message: gate.action === "advanced"
                  ? `Confirm approved. Stage advanced to ${gate.toStage ?? "next"}.`
                  : `Confirm rejected. Stage routed to ${gate.toStage ?? "rework"}.`,
                currentStage: updatedMeta.currentStage,
              };
            }
            if (gate.action === "aborted") {
              // Distinguish abort source: maybeHandleConfirmGate returns "aborted" for both
              // confirm_overflow (flowState="aborted") and maxLoopCycles freeze (flowState="blocked"
              // via freezeAndPrompt in routeConfirmReject). Use fresh meta to pick the right message.
              const abortedMeta = ctx.session.getMeta() as SessionMeta;
              const isMaxLoopCycles = abortedMeta.flowState === "blocked";
              return {
                success: false,
                message: isMaxLoopCycles
                  ? "Max loop cycles reached — stage visit would exceed loop limit. Pipeline frozen."
                  : "Pipeline aborted: confirm rejection limit reached.",
              };
            }
            // pending
            return {
              success: false,
              pending: true,
              message: formatConfirmGatePendingCopy(config, currentStage),
            };
          }
          // no-gate (smart + non-complex): audit skip + clear counter + proceed to advance
          if (confirmMode === "smart" && args.needConfirm !== true) {
            await safeWriteStageAudit(config, "confirm_smart_skip", meta, {
              fromStage: currentStage,
              reason: "not complex",
            }, "info");
            ctx.session.updateMeta({ confirmRejections: undefined });
          }
        }
        // Verification passed — continue to advance
      } else if (stageConfig.verify?.require && argSkipVerify) {
        // skipVerify=true: abuse guard — only allowed when config-class error present
        // Use persistent verifyConfigError marker (survives resume) instead of
        // checking verifyFailures which are cleared by resume decision.
        if (!meta.verifyConfigError) {
          await safeWriteStageAudit(config, "stage_advance_failed", meta, {
            fromStage: currentStage,
            reason: "skipVerify_rejected",
          }, "warn");
          return {
            success: false,
            message: "skipVerify is only allowed when a verification config-class error is detected (EISDIR/empty path/directory/unresolved requirementDoc placeholder)",
          };
        }
        // Config error confirmed — skip verification and proceed to advance
      }

      // (e) Advance to target stage
      // Record stage visit via shared helper (DRY with handoff, routeConfirmReject, verify-advance)
      const advanceTarget = resolvedTarget ?? "completed";

      // 240 Phase 1 (Goal 2, R2-Q6=A): the SHARED live-executor exit guard —
      // same layer as the fix-exit evidence guard below and BEFORE any visit is
      // recorded. A live/queued executor defers with ZERO accounting (no
      // verifyAttempts, no stageExitRefusal, no loop cycle): this is a wait,
      // not a refusal.
      const exitLivenessMeta = ctx.session.getMeta() ?? meta;
      const exitLiveness = checkExecutorExitLiveness(
        config,
        exitLivenessMeta,
        currentStage,
      );
      if (exitLiveness.live) {
        // 260 Phase 2 (S1): persist the deferred advance for the terminal seam.
        const deferredBasis = exitLiveness.basis ?? "unknown";
        ctx.session.updateMeta({
          deferredAdvance: {
            fromStage: currentStage,
            stageStartTime: exitLivenessMeta.stageStartTime,
            entry: "stage_advance",
            basis: deferredBasis,
            at: Date.now(),
          },
        });
        await safeWriteAuditLog("deferred_advance_recorded", {
          pipelineId: meta.pipelineId ?? "",
          fromStage: currentStage,
          stageStartTime: String(exitLivenessMeta.stageStartTime),
          entry: "stage_advance",
          basis: deferredBasis,
        });
        // 260 Phase 4 (S3): throttled TUI visibility for the deferred advance.
        const deferredNotifyKey = `deferred_advance:${meta.pipelineId ?? "unknown"}:${exitLivenessMeta.stageStartTime}`;
        if (shouldEmitWithinWindow(deferredNotifyKey, AUDIT_THROTTLE_WINDOW_MS)) {
          try {
            ui.notify(
              ctx,
              `Advance of "${currentStage}" is deferred: the stage executor is still running. ` +
                `The plugin will retry automatically after the executor reaches terminal state.`,
            );
          } catch {
            // fail-open: visibility errors must not break the exit path
          }
        }
        await safeWriteStageAudit(config, "advance_deferred_stage_agent_live", meta, {
          entry: "stage_advance_tool",
          basis: deferredBasis,
        });
        return {
          success: false,
          message: `Advance deferred: the ${currentStage} executor is still running — wait for it to settle, then advance again.`,
          currentStage,
        };
      }

      // The fix stage's exit-evidence guard runs FIRST and is SHARED with the
      // verify-pass exit (DR-1-5): a direct `stage_advance` exit never passes
      // through `applyVerifyPass`, so both entries run the SAME
      // `checkFixExitEvidence` (whitelist + dispositions + no-op + commits).
      // A refusal audits `fix_report_edit_violation`/`fix_exit_invalid` and
      // advances nothing.
      if (currentStage === "fix") {
        const exitViolations = await checkFixExitEvidence(config, meta, {
          ...(deps?.execFn ? { execFn: deps.execFn } : {}),
          session: ctx.session,
        });
        const blocking = exitViolations.filter((v) => v.blocking);
        if (blocking.length > 0) {
          return {
            success: false,
            message: blocking.map((v) => `${v.detail}`).join(" | "),
            currentStage,
          };
        }
      }

      // 227 Phase 2 (D-8): design-review is DOMAIN-owned. Authorise BEFORE the
      // transition and let the state ride the SAME strict commit — no entry can
      // half-enter the stage, and a failed authorisation leaves meta untouched.
      let drEntry: DesignReviewEntryAuth | undefined;
      if (advanceTarget === "design-review" && !(ctx.session.getMeta()?.designReview)) {
        const freshForAuth = ctx.session.getMeta() ?? meta;
        drEntry = await authoriseDesignReviewEntry({ ctx, config, meta: freshForAuth });
        if (drEntry.kind === "failed") {
          if (freshForAuth.autoJob) {
            await stopAutoDocOnHardFailure({
              ctx,
              config,
              meta: freshForAuth,
              reason: "design_review_entry_failed",
              auditEvent: "design_review_auto_entry_failed",
            });
          }
          return { success: false, message: drEntry.message, currentStage };
        }
      }
      const skipSpawn = drEntry !== undefined;

      // 227 Phase 5 (D-11/D-12): the terminal write is gated on FIVE hard
      // evidence items. A refused exit consumes no loop budget (checked before
      // the visit is recorded).
      if (advanceTarget === "completed") {
        const gate = await enforceCompletionGate({
          config,
          meta: ctx.session.getMeta() ?? meta,
          session: ctx.session,
          ...(deps?.execFn ? { execFn: deps.execFn } : {}),
          runtimeCtx: ctx,
        });
        if (!gate.allowed) {
          // 238 (W12/DR-2-3): ④ `fix_commit_unproven` is REPAIRABLE BY FIX —
          // route back (review → fix) instead of dead-ending (entry: "tool").
          if (gate.failure.redirectStage === "fix" && currentStage === "review") {
            await safeWriteAuditLog("completion_gate_fix_redirect", {
              pipelineId: meta.pipelineId,
              stage: currentStage,
              entry: "tool",
              code: gate.failure.code,
            }, "warn");
            const routed = await routeConfirmReject(config, ctx, meta, "review", "fix", meta.confirmRejections ?? 0, {
              reason: `completion gate: ${gate.failure.code}`,
              auditEvent: "completion_gate_fix_redirect",
            });
            if (!routed) {
              return { success: false, message: gate.message, currentStage };
            }
            const updatedMeta = ctx.session.getMeta() as SessionMeta;
            return {
              success: true,
              message: "Routed back to fix to supply the missing evidence.",
              currentStage: updatedMeta.currentStage,
            };
          }
          return { success: false, message: gate.message, currentStage };
        }
      }

      const maxCycles = effectiveMax(meta, config);
      // 219 Phase 5 (Seam A): a job-level loop brake is a SOFT stop of this doc.
      const autoVisit = recordAutoAwareStageVisit({ meta, nextStage: advanceTarget, maxCycles, config });
      if (autoVisit.kind === "soft-stop") {
        await finalizeOnSoftStop(ctx, config, autoVisit.verdict);
        return { success: false, message: "Auto job loop budget exhausted — the current document was stopped." };
      }
      const visitResult = autoVisit.visit;

      if (!visitResult.ok) {
        // Max loop cycles reached — freeze and return error (aligned with handoff)
        ctx.session.updateMeta(visitResult.patch);
        await import("./flow-state").then(async ({ freezeAndPrompt }) => {
          const { buildOnStageChangedCallback } = await import("../commands/pipeline-start");
          await freezeAndPrompt(ctx, meta, "max_loop_cycles", config, {
            onStageChanged: buildOnStageChangedCallback(ctx, config),
          });
        });
        return {
          success: false,
          message:
            `Max loop cycles (${maxCycles}) reached. ` +
            `Pipeline cannot cycle back to "${advanceTarget}". ` +
            `Pipeline frozen. Use the decision menu to continue.`,
        };
      }

      // C2: Clear advancedThisTurn (set undefined) BEFORE spawn so the subagent's JOIN
      // does not inherit the flag. If the subagent inherited advancedThisTurn=true, its
      // first settle would be eaten by C2 (agent-settled.ts:90-99), stalling the pipeline.
      // Same pattern as routeConfirmReject (line ~378) — see reaudit Minor 2 fix.
      // If spawn fails entirely, the flag is re-set after spawn returns (see below) to
      // preserve the parent-session wake settle guard.
      // Pass only the delta (not a full snapshot) to avoid overwriting concurrent
      // writes from shared source during async operations (e.g., runVerification).
      // 194 Phase 3 (C5): bound exits are ONE strict atomic commit —
      // transition + consumption (terminalConsumed/applied, wake cleared)
      // together; nothing is reported or spawned unless it persisted.
      const advanceStageStart = Date.now();
      // 240 Phase 4 (Goal 5(3)): entering `review` through the tool exit
      // allocates the round with the SAME visit clock the patch writes.
      const toolReviewRound = advanceTarget === "review"
        ? allocateReviewRoundForCommit(ctx.session.getMeta() ?? meta, advanceStageStart)
        : undefined;
      const transitionPatch: Partial<SessionMeta> = {
        ...visitResult.patch,
        previousStage: currentStage,
        currentStage: advanceTarget,
        stageStartTime: advanceStageStart,
        ...(toolReviewRound !== undefined ? { reviewRound: toolReviewRound.round } : {}),
        loopCount: 0,
        currentStepIndex: 0,
        verifyFailures: [],
        // 216 P3 (T2.4): `stage_advance` is THE owner recovery path named by the
        // stage-exit escalation copy (owner-escalation.ts) — the per-stage
        // counter and the refusal accounting reset together.
        ...stageMigrationResetCounters(),
        verifyConfigError: undefined,
        violations: [],
        advancedThisTurn: undefined,
        deferredAdvance: undefined,
        precheckBlocked: undefined, // 189 Bug 3: clear hard-stop flag on stage transition
        transientRetryCount: undefined, // 189 Bug 1: clear retry counter on stage transition
        // 227 Phase 2 (D-8): the design-review domain state (or the child's
        // owner hand-off marker) commits ATOMICALLY with the transition.
        ...designReviewEntryPatch(drEntry, meta),
      };
      // 210 Phase 4: freeze the PRE-advance values BEFORE the commit below.
      // Production `getMeta` returns a snapshot, but mock/shared-store sessions
      // mutate the same object in place — the copy makes the exit evidence and
      // the terminal duration correct under BOTH semantics.
      const preAdvanceSnap: SessionMeta = { ...meta };
      const freshForAnchor = ctx.session.getMeta() ?? meta;
      const boundExit = commitBoundStageExit({
        session: ctx.session,
        meta: freshForAnchor,
        sourceStage: currentStage,
        transitionPatch,
        runtimeCtx: ctx,
      });
      if (boundExit.status === "refused") {
        await safeWriteAuditLog("transition_commit", {
          action: "bound_exit_refused",
          pipelineId: meta.pipelineId,
          fromStage: currentStage,
          toStage: advanceTarget,
          entry: "stage_advance_tool",
          reason: boundExit.reason,
        }, "warn");
        return {
          success: false,
          message: `Bound stage exit refused (${boundExit.reason}). Nothing was consumed or advanced — the run stays pending for a reliable retry.`,
          currentStage: freshForAnchor.currentStage,
        };
      }
      if (boundExit.status === "not-bound") {
        ctx.session.updateMeta(transitionPatch);
      }

      // 240 Phase 4 (DR-1-1): the round audit follows the COMMITTED patch.
      if (toolReviewRound?.auditPayload) {
        await safeWriteAuditLog("review_round_allocated", toolReviewRound.auditPayload);
      }

      // 210 Phase 4: single-point exit evidence, captured from the frozen
      // PRE-advance snapshot (its `stageStartTime` is the exiting stage's entry
      // clock; the committed patch already rewrote the session-side clock).
      const exitEvidence = await collectStageExitEvidence(preAdvanceSnap);
      // 210 Phase 7: drain the in-process usage store into meta AT the exit
      // (the flush inside also guarantees the terminal aggregate read below
      // sees the final `usageByStage`) and render the exiting stage's
      // cumulative snapshot for the `stage_usage` audit.
      const usageFields = takeStageUsageAuditFields(ctx.session, meta.pipelineId, currentStage);

      // 227 Phase 2 (D-8): the entry COMMITTED — dispatch the domain EXACTLY
      // once. A `deferred` entry belongs to the owner's next settle; a pending
      // coordinator result is audited, never treated as an entry failure.
      if (drEntry?.kind === "authorized") {
        const dispatched = await dispatchDesignReviewEntry({
          ctx,
          config,
          meta: ctx.session.getMeta() ?? meta,
          state: drEntry.state,
          // 235 D10 (DR-1-1): shell capability for the code-deny baseline.
          ...(deps?.execFn ? { execFn: deps.execFn } : {}),
        });
        if (!dispatched.ok) {
          await safeWriteStageAudit(config, "design_review_dispatch_pending", meta, {
            stage: "design-review",
            message: dispatched.message,
          }, "warn");
        }
      } else if (drEntry?.kind === "deferred") {
        await safeWriteStageAudit(config, "design_review_entry_deferred_to_owner", meta, {
          fromStage: currentStage,
        }, "warn");
      }

      if (resolvedTarget === null || resolvedTarget === "completed") {
        ui.clearStage(ctx);
        // Phase 4 (169) P2-4 fix: re-read fresh meta for terminal audit event.
        // The local `meta` snapshot predates updateMeta above (which appended "completed"
        // to stageVisitOrder), so using it would produce audit fields that disagree with
        // the meta.json that was just written. Fresh meta keeps audit/data consistent.
        const freshMetaForAudit = ctx.session.getMeta() as SessionMeta;
        // 210 Phase 4: full run aggregate — counters / visit order / summaries come
        // from fresh meta, the last stage's entry clock from the pre-advance snapshot
        // (third arg), so the final stage's durationMs is computed correctly.
        const terminalAggregate = await collectRunAggregate(
          freshMetaForAudit,
          currentStage,
          preAdvanceSnap.stageStartTime ?? 0,
          // 210 review issue 9: canonical plan-doc resolution (requirement 5.5)
          config,
        );
        await safeWriteStageAudit(config, "pipeline_completed", freshMetaForAudit, {
          finalStage: currentStage,
          loopCycleCount: String(freshMetaForAudit.loopCycleCount ?? 0),
          stageVisitOrder: (freshMetaForAudit.stageVisitOrder ?? []).join(","),
          ...terminalAggregate,
        });
        // 210 Phase 7: the completed exit is also a stage exit — one
        // `stage_usage` for the final stage (null when nothing was recorded).
        if (usageFields) {
          await safeWriteStageAudit(config, "stage_usage", freshMetaForAudit, usageFields);
        }
        // 221 Phase 2: terminal human completion releases the session resources
        // exactly once (auto jobs are excluded inside the helper).
        await finalizeHumanPipelineCompletion(ctx as never, config);
        // 210 Phase 2: `completed` is dormant — no stage clock may survive it.
        clearStageWatchdog(freshMetaForAudit.pipelineId);
        return {
          success: true,
          message: resolvedTarget === null
            ? "Pipeline completed — no further stages. Next round: run /pipeline-start <doc> in this session, or use /new first for a clean context."
            : `Advanced from "${currentStage}" to "completed". Next round: run /pipeline-start <doc> in this session, or use /new first for a clean context.`,
          currentStage: "completed",
        };
      }

      // G6 (188): Spawn subagent BEFORE audit writes to close the race window where
      // owner settle fires between currentStage update and pendingSpawns write.
      // freshMetaForSpawn reads AFTER the clear above, so the subagent JOIN sees
      // advancedThisTurn=undefined (C2 safe — see reaudit Minor 2 alignment).
      const freshMetaForSpawn = ctx.session.getMeta() as SessionMeta;
      const toolSpawnResult = skipSpawn
        ? { spawned: false, fallback: false, deferred: false, dispatchOutcome: undefined }
        : await spawnStageSubagent(
            (ctx as { pi?: unknown }).pi,
            config,
            resolvedTarget,
            freshMetaForSpawn,
            {
              ui: { notify: (msg: string) => { ui.notify(ctx, msg); } },
              session: ctx.session,
              runtimeCtx: ctx,
            },
          );

      // Success audit for non-terminal advance (after spawn to maintain ordering)
      // 210 Phase 4: persist the exited stage's stats first (post-advance meta as
      // base so stageStats accumulates across the run), then enrich the advance
      // audit with the exit evidence (195 §5.1). Terminal `completed` exits keep
      // their stats in the aggregate instead (plan Phase 4, task 2).
      recordStageStats(ctx.session, freshMetaForSpawn, currentStage, exitEvidence);
      const metaAfterRecord = (ctx.session.getMeta() ?? freshMetaForSpawn) as SessionMeta;
      await safeWriteStageAudit(config, "stage_advance", meta, {
        fromStage: currentStage,
        toStage: resolvedTarget,
        override: argNextStage ? "yes" : "no",
        stageEnteredAt: String(exitEvidence.stageEnteredAt),
        durationMs: String(exitEvidence.durationMs),
        verifyAttempts: String(exitEvidence.verifyAttempts),
        confirmRejections: String(exitEvidence.confirmRejections),
        loopCycleCount: String(exitEvidence.loopCycleCount),
        summaryPath: exitEvidence.summaryPath,
        commitIds: exitEvidence.commitIds.join(","),
        evidenceUnavailable: exitEvidence.evidenceUnavailable ? "true" : "false",
        stageStats: serializeStageStats(metaAfterRecord.stageStats),
      });

      // 210 Phase 7: exactly one `stage_usage` per tool-path stage exit — the
      // exiting stage's cumulative snapshot, written after the advance audit to
      // keep the "spawn first, audit after" ordering (G6) intact.
      if (usageFields) {
        await safeWriteStageAudit(config, "stage_usage", metaAfterRecord, usageFields);
      }

      // 210 Phase 2: the advance committed a NEW stage visit (`stageStartTime`
      // was rewritten above) — the old pair is replaced by a fresh arm, and the
      // spawned child's own events renew the idle clock from now on.
      armStageWatchdog(ctx, config, { progressSource: "stage_advance" });

      ui.transition(ctx, currentStage, resolvedTarget);

      // Tool-path C2 guard (aligned with routeConfirmReject, line ~416-418):
      // If the full spawn chain failed (no RPC, no fallback, no deferred), re-set
      // advancedThisTurn=true so the parent session's wake-triggered settle is still
      // guarded by C2. When spawn succeeded or was deferred, the flag stays cleared —
      // subagent JOIN inherits undefined, its first settle runs verification normally.
      // deferred: spawn is queued; the eventual dequeue will run verification.
      // 195 Phase 2: conflict_blocked is a configuration error (already reported to user),
      // not a retryable failure — skip C2 guard to prevent misleading wake behavior.
      if (toolSpawnResult.dispatchOutcome !== "conflict_blocked" &&
          !toolSpawnResult.spawned && !toolSpawnResult.fallback && !toolSpawnResult.deferred) {
        ctx.session.updateMeta({ advancedThisTurn: true });
      }

      return {
        success: true,
        message: `Advanced from "${currentStage}" to "${resolvedTarget}"`,
        previousStage: currentStage,
        currentStage: resolvedTarget,
      };
    },
  };
}
