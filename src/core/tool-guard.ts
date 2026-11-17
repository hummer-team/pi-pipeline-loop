/**
 * @module tool-guard
 * Factory for the `tool_call` hook.
 * Enforces destructive command interception, file write protection
 * (hardcoded + gitignore + stage whitelist), and pipeline freeze state.
 *
 * Protection layers:
 * 1. Destructive command blacklist — sudo, rm -rf /, mkfs, etc. (with user confirmation dialog)
 * 2. Hardcoded paths (.pi/, .git/) - always protected
 * 3. Dynamic gitignore protection - parsed from .gitignore files
 * 4. Allow list - exempts from gitignore for edit only (not git add/commit)
 * 5. Stage write whitelist — restricts writable paths per stage
 *
 * Interception channels:
 * - bash: destructive command check → git protection → file modification protection
 * - write/edit: hardcoded + allow + gitignore + stage whitelist
 * - git add: hardcoded + gitignore (allow does NOT exempt)
 * - git commit: hardcoded + gitignore (allow does NOT exempt)
 *
 * Side effects (R4Q2): Protection blocks only return { block, reason } and
 * optionally notify via TUI. They do NOT update meta, freeze pipeline, or
 * increment loop counts.
 */

import path from "node:path";
import type { PipelineConfig, Hook, SessionMeta, ExecFn, ViolationItem, PipelineStage, WhitelistMissMode } from "../types";
import type { RuntimeCtx } from "./runtime-ctx";
import type { GuardSource } from "./violation-tracker";
import type { ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { getFileHash } from "../utils/hash";
import {
  resolveProtectConfig,
  isHardcodedProtected,
  isPathAllowed,
  isPathAllowedWrite,
  isPathReadOnly,
  isPathProtectedForModify,
  toProjectRelative,
  resolveSymlinkPathStrict,
  resolveProtectedPathPolicy,
  resolveDestructiveCommandPolicy,
  resolveWhitelistAllowGlobs,
  isPathWhitelistAllowHit,
  isGitignoreModifyProtected,
  type ProtectState,
} from "../utils/protect";
import {
  isPathWithinWriteDomain,
  describeWriteScope,
  describeWriteRefusal,
  type WriteDomainVerdict,
} from "./design-review/write-policy";
// 194 Phase 3 (C4, task 1): lifecycle access decision (runtime identity →
// dynamic scope → stage/global protect) lives in ONE small policy module.
import {
  resolveLifecycleWriteAccess,
  collectLifecycleEvidence,
  isFinishedReleaseProtectedPath,
  type LifecycleWriteAccess,
} from "./stage-executor/lifecycle-access";
import { ALLOWED_WRITE_ALL, AUDIT_THROTTLE_WINDOW_MS, DEFAULT_DESIGN_DIR, FROZEN_ABORT_EXEMPT_TOOLS, FROZEN_BLOCKED_READONLY_TOOLS, READ_ONLY_WRITE_DOMAIN_STAGES, SPAWN_TOOL_NAMES } from "../constants";
import { formatWriteRefusal, formatStageWriteDomain } from "./write-scope/refusal-copy";
import { matchCodeDeny } from "./write-scope/code-deny";
// 235 D10 (ii-a): granted-write ledger for the current design-review operation.
import { recordScopedWrites } from "./write-scope/scoped-writes";
import { resolveGitignoreSkipDirs } from "../utils/work-dir";
import { loadGitignoreInfo, type GitignoreInfo } from "../utils/gitignore";
import { splitShellSegments, extractBashFileTargets, tokenize, stripInlineQuotes } from "../utils/bash-parse";
import { createPipelineUI } from "./pipeline-ui";
import { isFrozen, getFlowState, formatFrozenReason, formatAbortedNotifyText, formatDecisionMenuHint } from "./flow-state";
import { safeWriteAuditLog, setAuditPipelineContext } from "../utils/auditLog";
import { shouldEmitWithinWindow } from "../utils/audit-throttle";
import { auditGitignoreModifyAllowed, isGitignoreModifyAllowedGrant } from "../utils/protect-audit";
import { getStageDeliverableExemptions } from "./verify-path-resolver";
// 222 Phase 2: resolved docs directories (design-dir deliverable exemptions).
import { docsDirsOf } from "../docs-paths";
import { describeReadOnlyWriteConflict } from "../utils/guard-conflict-report";
import { checkGitAdd, checkGitCommit, isGitWriteCommand, isGitForbidden } from "../utils/git-protect";
import { resolveGitModifyPolicy, describeGitModifySource } from "../utils/protect";
import { staleConfigNotice } from "../utils/config-staleness";
import { recordViolation, checkViolationBreaker, groupViolationsByGuardSource } from "./violation-tracker";
import { isDestructiveCommand, buildBlockedReason, isSystemPath } from "../utils/destructive-command";
// 234 Phase 3 (6-A/7-A): the allowed OUTSIDE-project root set (single module).
import {
  classifyOutsideRootTarget,
  describeAllowOutsideRoots,
  isScratchRelaxableTarget,
  matchAllowedOutsideRoot,
  resolveAllowOutsideRootsSafe,
  type SafeAllowRoots,
} from "../utils/allow-outside-root";
import { askCommandDecision } from "../utils/protect-ask";
// 225 Phase 0: positive audit for ALLOWED git writes (never intercepts).
import { recordAllowedGitWrite } from "./git-write-observability";
// 225 Phase 5: R1/R2 baseline sampling on allowed git writes (fail-open).
import { ensureGitInvariantBaseline } from "./git-invariants";
// 218 Phase 2 (T2.3): whitelist-miss mode resolution + merged write decision.
import { resolveWhitelistMissMode } from "./write-scope/mode";
import { applyCollectedWrites } from "./write-scope/decision";
import type { ApplyWriteDecisionDeps } from "./write-scope/decision";
import { createWriteCandidateCollector, inRootPathClass, OUTSIDE_PATH_CLASS } from "./write-scope/types";
import type { WriteCandidate, WriteCandidateCollector } from "./write-scope/types";
import { detectSessionRole } from "./session-role";
// 217 Phase 3 (T3.3): child destructive commands fail closed and escalate to
// the owner's approval queue (the host does not inherit the owner's select).
import { enqueueOwnerApproval } from "./owner-approval";
import { resolveAgentMention } from "../utils/subagent-rpc";
import { scanActiveSpawnEvidence } from "../utils/spawn-evidence";
// 218 Phase 1 (T1.2/T1.3): queue-ownership gate + the deduped owner-wake entry.
import { evaluateSpawnQueueOwnership, type QueueGateDecision } from "./spawn-queue-gate";
import { deliverOwnerWakeOnce } from "./owner-wake-dedupe";
// Phase 0 (182): secondary name-probe for manual/out-of-band agent detection
// 218 P0 (T0.6): `findLiveAgentByName` import dropped — the name-probe is gone;
// same-stage evidence comes exclusively from the event ledger.
import { isDormant, DORMANT_KEEP_PROTECTION } from "./dormancy";
// 193 Phase 3 (task 8): paused/decision-pending read-only enforcement
import { designReviewPendingWriteBlockReason } from "./design-review/decision-guard";

/** Dependencies for tool-guard (execFn for git dry-run) */
export interface ToolGuardDeps {
  execFn?: ExecFn;
}

/** Regex patterns for git command detection */
const GIT_ADD_PATTERN = /^\s*git\s+add\b/;
const GIT_COMMIT_PATTERN = /^\s*git\s+commit\b/;

/**
 * Checks whether the (currentStage → targetStage) pair is a legitimate manual
 * progression path that should be allowed by the 3e out-of-stage exception.
 *
 * Only the review→fix transition qualifies: when a reviewer manually triggers
 * the fix executor after a failed review, this is a normal human workflow that
 * the confirm-gate routing would otherwise impede. All other cross-stage spawns
 * (including plan→develop) must be blocked per Plan Phase 4 task 3 / G6.
 */
function isLegitimateManualProgression(currentStage: PipelineStage, targetStage: PipelineStage): boolean {
  return currentStage === "review" && targetStage === "fix";
}

/**
 * Phase 1 / 177 (D2): Builds the git-write block reason, including the policy
 * source (stage/global/matrix) and a stale-config notice. Shared by the
 * hard-block path and the ask-deny path to keep the message single-sourced.
 *
 * 225 Phase 4 (T3): when the ACTIVE auto job's overlay owns this config value
 * (`configOverlayKeys`), the policy comes from the RUNNING job — tell the user
 * so, and drop the stale /reload hint that cannot change anything.
 *
 * @param config - Pipeline configuration
 * @param currentStage - The stage being evaluated
 * @returns Human-readable block reason
 */
function buildGitWriteBlockReason(config: PipelineConfig, currentStage: PipelineStage): string {
  const policySource = describeGitModifySource(config, currentStage);
  // 225 Phase 4 (T3): attribution — the active auto job owns this value.
  if (config.configOverlayKeys?.includes("protect.gitModify")) {
    return `FORBIDDEN: git write command blocked in stage '${currentStage}'. Policy comes from the active auto job (writePolicy.gitModify); editing pipeline_loop.json will not change it.`;
  }
  const staleNotice = staleConfigNotice(config);
  const sourceHint = policySource === "stage"
    ? `stages.${currentStage}.protect.gitModify`
    : policySource === "global"
      ? "protect.gitModify"
      : `matrix default for "${currentStage}"`;
  return `FORBIDDEN: git write command blocked in stage '${currentStage}'. Policy source: ${sourceHint}. To permit git writes, set protect.gitModify="allow" or stages.${currentStage}.protect.gitModify="allow" in pipeline_loop.json (protect.allow does NOT exempt git commands).${staleNotice ? " " + staleNotice : ""}`;
}
/**
 * Result of the stage-level write whitelist check.
 * - "block": Path is denied by stage whitelist or hardcoded protection.
 * - "allow-whitelist": Path is allowed by stage whitelist (skip global chain).
 * - "continue": No stage-level decision (full mode / undefined) — caller should apply global chain.
 * - exempted?: boolean indicates the path was exempted from read-only check (195 Phase 1)
 * - whitelistAllowExempt?: 219 Phase 0 (H1): the path missed the stage whitelist
 *   but hit `protect.whitelistAllow` — treated as allow-whitelist. Callers write
 *   the throttled `whitelist_allow_exempt` audit when this flag is set.
 */
type StageWriteCheckResult =
  | {
      status: "block";
      reason: string;
      exempted?: boolean;
      /** 218 T2.2: coarse classification for the merged write decision.
       *  "whitelist_miss" is attached ONLY outside deny mode (byte-equivalence). */
      kind?: "readonly" | "protected" | "whitelist_miss";
    }
  | { status: "allow-whitelist"; exempted?: boolean; whitelistAllowExempt?: boolean }
  | { status: "continue"; exempted?: boolean };

/**
 * Test-only hook retained for backwards compatibility.
 * The intersection warning dedup is now stored in session meta
 * (per-session, per-stage), so there is no module-level state to clear.
 * Kept as a no-op so existing tests that call it before each case still compile.
 */
export function __resetReadOnlyIntersectionWarned(): void {
  // No-op: dedup state lives in session meta, not module scope.
}

/**
 * Detects overlap between allowedReadOnlyPaths and allowedWritePaths for a stage.
 * When overlap exists, writes an audit warning and emits a TUI notification.
 * One-time per stage per session (dedup via session meta flag).
 *
 * @param stageName - Current pipeline stage
 * @param allowedReadOnlyPaths - Read-only path patterns
 * @param allowedWritePaths - Write whitelist patterns
 * @param ui - Pipeline UI for notifications
 * @param ctx - Runtime context for UI calls and meta access
 * @param meta - Current session metadata (for per-stage dedup flag)
 */
function warnReadOnlyWriteIntersection(
  stageName: string,
  allowedReadOnlyPaths: string[] | undefined,
  allowedWritePaths: string[] | undefined,
  ui: ReturnType<typeof createPipelineUI>,
  ctx: RuntimeCtx,
  meta: SessionMeta,
): void {
  if (!allowedReadOnlyPaths?.length || !allowedWritePaths?.length) return;

  // Per-session, per-stage dedup: skip if the flag is already set in meta
  if (meta.readOnlyIntersectionWarned?.[stageName]) return;

  // 235 D5/DR-3-2: `["**"]` + a non-empty allowedReadOnlyPaths is the INTENDED
  // shape of the read-only stages (the deny set is the narrowing, not a
  // conflict), so it must never be reported as a configuration conflict.
  if (allowedWritePaths.includes(ALLOWED_WRITE_ALL)) return;

  // Check for overlap: any read-only pattern also covered by a write pattern
  const normalizedWrite = allowedWritePaths.includes(ALLOWED_WRITE_ALL)
    ? null
    : allowedWritePaths;

  let hasOverlap = false;
  if (normalizedWrite === null) {
    // "**" write-all overlaps with everything
    hasOverlap = true;
  } else {
    for (const roPattern of allowedReadOnlyPaths) {
      // Check if any write path covers the same area as the read-only pattern
      for (const wp of normalizedWrite) {
        // Simple overlap detection: one is prefix of the other, or they share a common directory
        if (roPattern.startsWith(wp) || wp.startsWith(roPattern) || roPattern === wp) {
          hasOverlap = true;
          break;
        }
      }
      if (hasOverlap) break;
    }
  }

  if (hasOverlap) {
    // Mark this stage as warned in session meta (per-session, per-stage dedup)
    ctx.session.updateMeta({
      readOnlyIntersectionWarned: {
        ...(meta.readOnlyIntersectionWarned ?? {}),
        [stageName]: true,
      },
    });
    const msg = describeReadOnlyWriteConflict(stageName, allowedReadOnlyPaths, allowedWritePaths);
    // Audit log (fail-open, fire-and-forget)
    safeWriteAuditLog("readonly_write_intersection_warning", {
      stage: stageName,
      allowedReadOnlyPaths: allowedReadOnlyPaths.join(","),
      allowedWritePaths: (allowedWritePaths || []).join(","),
    }, "warn").catch(() => {});
    ui.notify(ctx, msg);
  }
}

/**
 * Phase 2 (190) Fix-C: Build FORBIDDEN message for hardcoded protected paths.
 * When the path is under .pi/audit/, append guidance directing the model to use
 * generate_stage_summary tool instead of writing directly.
 */
function buildHardcodedForbiddenReason(
  relPath: string,
  _hardcoded: string[],
  designDir: string = DEFAULT_DESIGN_DIR,
): string {
  const base = `FORBIDDEN: Cannot modify protected path '${relPath}' (hardcoded protected).`;
  if (relPath.startsWith(".pi/audit/")) {
    // 222 Phase 5: the guidance names the CONFIGURED design directory.
    return (
      base +
      " To record commit IDs: call `generate_stage_summary(commitIds: [\"<hash>\", ...])` — the tool writes to .pi/audit/ internally." +
      ` To create a human-readable commit record: write to ${designDir}/ (e.g. {reqBase}_Develop_Commit.md).`
    );
  }
  return base;
}

/**
 * Phase 1 (190) Fix-A extension: Child session hard-block for protected paths.
 * Prevents child sessions from entering askProtectDecision, which would cause
 * dismissCount to be incorrectly accumulated when child inherits owner's ui.select.
 *
 * @param isChild - Whether the current session is a child session
 * @param relPath - Relative path being accessed
 * @param protectionType - Type of protection ("hardcoded" | "gitignore")
 * @param state - Protection state
 * @param toolName - Name of the tool being used
 * @param trackViolation - Violation tracking function (sync or async)
 * @param ui - Pipeline UI
 * @param ctx - Runtime context
 * @returns Block result if child session, undefined otherwise
 */
async function childHardBlockForProtectedPath(
  isChild: boolean,
  relPath: string,
  protectionType: "hardcoded" | "gitignore",
  state: ProtectState,
  toolName: string,
  trackViolation: (item: Omit<ViolationItem, "timestamp">, guardSource?: GuardSource) => void | Promise<void>,
  ui: ReturnType<typeof createPipelineUI>,
  ctx: RuntimeCtx,
  /** 222 Phase 5: resolved design directory used in the guidance copy. */
  designDir: string = DEFAULT_DESIGN_DIR,
): Promise<{ block: true; reason: string } | undefined> {
  if (!isChild) return undefined;

  const reason = protectionType === "hardcoded"
    ? buildHardcodedForbiddenReason(relPath, state.hardcoded, designDir)
    : `FORBIDDEN: Cannot modify protected path '${relPath}' (gitignore protected).`;

  const suggestion = protectionType === "hardcoded"
    ? `Hardcoded protected: ${state.hardcoded.join(", ")}.`
    : `Gitignore protected. Use protect.allow to exempt specific paths.`;

  await trackViolation({
    type: "write_protected",
    tool: toolName,
    detail: reason,
    suggestion,
  }, "git_policy");

  ui.notify(ctx, reason);
  return { block: true, reason };
}

/**
 * Checks if a write target is allowed by the stage write whitelist + hardcoded protection.
 *
 * Whitelist mode (allowedWritePaths does NOT contain "**"):
 *   1. Path must hit stage whitelist → otherwise block
 *   2. Path must NOT hit hardcoded protection → block (cannot be exempted)
 *   3. Otherwise → allow-whitelist (gitignore write protection is exempted by whitelist)
 *
 * Full mode (allowedWritePaths contains "**" or is undefined):
 *   Returns "continue" — caller applies global protection chain.
 *
 * @param relPath - Path relative to project root
 * @param allowedWritePaths - Stage write whitelist from StageConfig
 * @param stageName - Current pipeline stage (for error messages)
 * @param state - Protection state (for hardcoded check)
 * @returns StageWriteCheckResult indicating the decision
 */
function checkStageWriteBlock(
  relPath: string,
  allowedWritePaths: string[] | undefined,
  stageName: string,
  state: ProtectState,
  allowedReadOnlyPaths?: string[],
  exemptedPaths?: string[],
  whitelistMissMode?: WhitelistMissMode,
  /** 219 Phase 0 (H1): `protect.whitelistAllow` globs — pre-resolved by the caller. */
  whitelistAllowGlobs?: string[],
  /** 222 Phase 5: resolved design directory used in the guidance copy. */
  designDir: string = DEFAULT_DESIGN_DIR,
  /**
   * 235 D8/R3-1(c): the same-bucket rejection count BEFORE this one (from
   * `groupViolationsByGuardSource(meta.violations ?? [])`). Optional and
   * backward compatible; it only affects the `readonly` branch copy.
   */
  priorRejections?: number,
): StageWriteCheckResult {
  // 195 Phase 1: Check if path is in exempted list before read-only check.
  // Exempted paths skip read-only interception and return exempted: true.
  if (exemptedPaths && exemptedPaths.length > 0) {
    const normalizedPath = path.normalize(relPath);
    const isExempted = exemptedPaths.some(exempt => path.normalize(exempt) === normalizedPath);
    if (isExempted) {
      return { status: "continue", exempted: true };
    }
  }

  // Phase 0 (186): read-only path check BEFORE write whitelist.
  // Read-only paths take priority over allowedWritePaths on intersection.
  // 235 D5/D8: the refusal carries the actually-allowed domain, the deny
  // source, the hit entry and (when the caller injects the count) the
  // same-bucket throttle line.
  if (isPathReadOnly(relPath, allowedReadOnlyPaths)) {
    const hit = matchCodeDeny(relPath, allowedReadOnlyPaths ?? []) ?? (allowedReadOnlyPaths ?? [])[0] ?? "";
    return {
      status: "block",
      reason: formatWriteRefusal({
        summary: `FORBIDDEN: '${relPath}' is in read-only paths for '${stageName}' stage.`,
        allowed: formatStageWriteDomain({
          allowedWritePaths: allowedWritePaths,
          codeDeny: allowedReadOnlyPaths ?? [],
          outsideRootOpen: true,
        }),
        deniedSource: "allowedReadOnlyPaths",
        denied: [hit],
        priorRejections,
        nextStep:
          "write the stage deliverable under the project's non-code directories, or put scratch files under the allowed outside roots (protect.allowOutsideRoot)",
      }),
      kind: "readonly",
    };
  }

  // Determine if stage whitelist is active (whitelist mode)
  const isWhitelistMode =
    allowedWritePaths !== undefined &&
    !allowedWritePaths.includes(ALLOWED_WRITE_ALL);

  if (!isWhitelistMode) {
    // Full mode: no stage-level restriction, fall through to global chain
    return { status: "continue" };
  }

  // Whitelist mode: path must be in the stage write whitelist
  if (!isPathAllowedWrite(relPath, allowedWritePaths)) {
    // 219 Phase 0 (H1): `whitelistAllow` glob exemption — checked BEFORE the
    // deny classification, so a "deny"-mode config still honours the
    // exemption. Protection NEVER relaxes: hardcoded or gitignore-protected
    // paths (and anything outside the project root, which never reaches this
    // function) are never exempted.
    if (
      whitelistAllowGlobs !== undefined &&
      whitelistAllowGlobs.length > 0 &&
      !isPathProtectedForModify(relPath, state) &&
      isPathWhitelistAllowHit(relPath, whitelistAllowGlobs)
    ) {
      return { status: "allow-whitelist", whitelistAllowExempt: true };
    }
    return {
      status: "block",
      reason: `FORBIDDEN: '${relPath}' not in allowed write paths for '${stageName}' stage. Next step: write to [${(allowedWritePaths ?? []).join(", ")}].`,
      // 218 T2.2/T2.3: classified ONLY outside deny mode — deny keeps the
      // pre-218 untagged per-target flow byte-for-byte (global constraint 8).
      kind: whitelistMissMode !== undefined && whitelistMissMode !== "deny" ? "whitelist_miss" : undefined,
    };
  }

  // Whitelist hit: hardcoded protection cannot be exempted (even by whitelist)
  if (isHardcodedProtected(relPath, state.hardcoded)) {
    return {
      status: "block",
      reason: buildHardcodedForbiddenReason(relPath, state.hardcoded, designDir),
      kind: "protected",
    };
  }

  // Whitelist hit + not hardcoded → allowed (gitignore/allow exemptions are bypassed)
  return { status: "allow-whitelist" };
}

/**
 * 219 Phase 0 (H1): throttled audit for a `whitelistAllow` exemption.
 * One record per stage+pathClass within the throttle window, mirroring the
 * `whitelist_miss_allowed` style.
 */
async function auditWhitelistAllowExempt(
  relPath: string,
  stage: PipelineStage,
  pipelineId: string
): Promise<void> {
  if (!shouldEmitWithinWindow(`whitelist_allow_exempt:${stage}`, AUDIT_THROTTLE_WINDOW_MS)) return;
  try {
    await safeWriteAuditLog("whitelist_allow_exempt", {
      pipelineId,
      stage,
      path: relPath,
    });
  } catch (err) {
    // Review round 2 (issue 6): diagnostics go to the project audit log, never
    // to the process console. A failed audit write is itself audited.
    await safeWriteAuditLog(
      "tool_guard_diagnostic",
      {
        action: "whitelist_allow_exempt_audit_failed",
        stage,
        relPath,
        error: String(err),
      },
      "warn",
    );
  }
}

/**
 * 234 (P3/E2 single-source): the whitelist-mode predicate — stage declares a
 * write whitelist that does NOT include the full-access marker.
 *
 * 235 Phase 1 (DR-3-1 / I9) RETIRED its direct consumers: after D5 the
 * read-only stages are full-mode (`allowedWritePaths: ["**"]`), so this
 * predicate is FALSE for them and any out-of-root behaviour gated on it
 * would silently turn off. It now has exactly ONE consumer identity — the
 * first disjunct of `isOutsideRootGoverned` below — and must not be called
 * from any enforcement branch directly.
 */
function isWhitelistStage(stageConfig: { allowedWritePaths?: string[] }): boolean {
  return (
    stageConfig.allowedWritePaths !== undefined &&
    !stageConfig.allowedWritePaths.includes(ALLOWED_WRITE_ALL)
  );
}

/**
 * 235 DR-2-3 / DR-3-1: out-of-project governance is INDEPENDENT of whitelist
 * mode. A whitelist stage governs as before; the post-D5 read-only stages are
 * full-mode and MUST keep the allowed-outside-roots gate (pre-D5 they got it
 * through the whitelist branch). develop/fix stay legacy-unrestricted.
 * This predicate covers ALL FOUR consumers the retired `isWhitelistStage`
 * used to gate (out-of-root governance ×2, the destructive relaxer and the
 * chmod/chown operand synthesis); no branch may consult the old predicate
 * directly any more (I9).
 */
function isOutsideRootGoverned(
  stage: PipelineStage,
  stageConfig: { allowedWritePaths?: string[] },
): boolean {
  return isWhitelistStage(stageConfig) || READ_ONLY_WRITE_DOMAIN_STAGES.includes(stage);
}

/**
 * 234: the allowed outside roots for THIS config. A bad LIVE config degrades
 * to `[]` (every target denied — authorization identical to pre-234) while
 * the reason is carried by `describeAllowOutsideRoots` into the FORBIDDEN copy.
 */
function allowRootsOrEmpty(config: PipelineConfig): string[] {
  const safe = resolveAllowOutsideRootsSafe(config);
  return safe.ok ? safe.resolved.roots : [];
}

/**
 * 234 (R1): throttled audit for a write GRANTED by the scratch-root channel
 * (key = `scratch_write_allowed:${stage}` — one record per stage per window).
 */
async function auditScratchWriteAllowed(
  absPath: string,
  stage: PipelineStage,
  pipelineId: string,
  root: string,
): Promise<void> {
  if (!shouldEmitWithinWindow(`scratch_write_allowed:${stage}`, AUDIT_THROTTLE_WINDOW_MS)) return;
  try {
    await safeWriteAuditLog("scratch_write_allowed", { pipelineId, stage, path: absPath, root });
  } catch (err) {
    await safeWriteAuditLog(
      "tool_guard_diagnostic",
      { action: "scratch_write_allowed_audit_failed", stage, path: absPath, error: String(err) },
      "warn",
    );
  }
}

/** 234 (7-A): throttled audit for a destructive `rm`/`mv` granted on a scratch root subpath. */
async function auditScratchDestructiveAllowed(
  absTarget: string,
  stage: PipelineStage,
  pipelineId: string,
  root: string,
): Promise<void> {
  if (!shouldEmitWithinWindow(`scratch_destructive_allowed:${stage}`, AUDIT_THROTTLE_WINDOW_MS)) return;
  try {
    await safeWriteAuditLog("scratch_destructive_allowed", { pipelineId, stage, path: absTarget, root });
  } catch (err) {
    await safeWriteAuditLog(
      "tool_guard_diagnostic",
      { action: "scratch_destructive_allowed_audit_failed", stage, path: absTarget, error: String(err) },
      "warn",
    );
  }
}

/**
 * 234 (R1): the allowed-roots suffix for the three whitelist-miss FORBIDDEN
 * reasons. A bad config echoes the CONFIG ERROR (never a silent empty list).
 */
function describeAllowedRootsForReason(config: PipelineConfig): string {
  const safe: SafeAllowRoots = resolveAllowOutsideRootsSafe(config);
  return describeAllowOutsideRoots(safe);
}

// askProtectDecision is shared with pipeline-init (verify merge ask).
// Implementation moved to ../utils/protect-ask.ts — imported below.
import { askProtectDecision } from "../utils/protect-ask";

/**
 * Checks whether a relative path is a `.git/*.lock` file (e.g. `.git/index.lock`).
 * Used for the self-rescue exemption: lock files under `.git/` may be removed
 * in stages with gitPolicy="allow" (develop/fix) to recover from stale locks.
 *
 * @param relPath - Project-relative path
 * @returns true if the path matches `.git/<name>.lock`
 */
function isGitLockFile(relPath: string): boolean {
  return /^\.git\/[^/]+\.lock$/.test(relPath);
}

/**
 * Checks a single non-git bash segment for file-modification targets
 * against the protection chain: session allowance → stage whitelist →
 * global protection (hardcoded → allow → gitignore).
 *
 * @param segment - Single bash command segment
 * @param state - Protection state (pre-built by caller)
 * @param stageConfig - Current stage configuration (for whitelist)
 * @param meta - Current session metadata
 * @param config - Pipeline configuration
 * @param ctx - Runtime context (for TUI ask dialogs)
 * @param trackViolation - Violation recorder
 * @param ui - Pipeline UI for notifications
 * @param access - Resolved lifecycle write access for this bash call (194
 *   Phase 3 C4: runtime identity already folded in; single policy per call)
 * @param opts - Optional behavior modifiers
 * @param opts.skipGitDirTargets - When true, targets under `.git/` are skipped
 *   (used for git-native write commands in allow stages — `.git/` writes are expected)
 * @param opts.allowGitLockFiles - When true, `.git/*.lock` targets bypass hardcoded
 *   protection (used for non-git self-rescue commands like `rm -f .git/index.lock`)
 * @returns Block result if a target is denied, undefined if all targets pass
 */
async function checkBashFileTargets(
  segment: string,
  state: ProtectState,
  stageConfig: { allowedWritePaths?: string[]; allowedReadOnlyPaths?: string[] },
  meta: SessionMeta,
  config: PipelineConfig,
  ctx: RuntimeCtx,
  trackViolation: (item: Omit<ViolationItem, "timestamp">, guardSource?: GuardSource) => void,
  ui: ReturnType<typeof createPipelineUI>,
  access: LifecycleWriteAccess,
  /** 218 T2.3: resolved stage whitelist-miss mode (deny keeps HEAD flow). */
  whitelistMissMode: WhitelistMissMode,
  /** 218 T2.3: per-call candidate sink merged into ONE decision after the loop. */
  collector: WriteCandidateCollector,
  /** 219 Phase 0 (H1): `protect.whitelistAllow` globs for the stage-write exemption. */
  whitelistAllowGlobs: string[],
  opts?: { skipGitDirTargets?: boolean; allowGitLockFiles?: boolean },
): Promise<{ block: true; reason: string } | undefined> {
  const targets = extractBashFileTargets(segment);
  // 234 (7-A): chmod/chown are NOT in the generic FILE_ARG extractor, yet
  // their targets inside the outside-root governance domain must NEVER be
  // granted by the scratch channel (`chmod`/`chown` stay refused even on an
  // allowed-root subpath, on the root itself and on glob targets). In
  // whitelist mode such operands are synthesized as file-arg targets so the
  // SAME classification + whitelist-miss chain below denies them.
  // 234 CR-1-2: the synthesis is NARROWED to that governance domain —
  // operands on other out-of-project absolute paths keep the pre-234
  // pass-through (the generic extractor never produced a target for them),
  // so the refusal surface is NOT extended beyond the frozen decision.
  // Operand tokenization reuses bash-parse `tokenize` + `stripQuotes`, which
  // closes the `chmod 600 "/tmp/x"` quoted-operand bypass. 234 CR-2-1: the
  // operand normalization is full shell quote removal (`stripInlineQuotes`) —
  // quotes may straddle the root boundary INSIDE one token (`/tmp"/x"`,
  // `"/tmp/"/x`), and a wrapping-pair-only strip would classify them as `miss`
  // (outside the governance domain) instead of refusing them like their bare
  // form. Full mode is untouched (E2: byte-identical authorization there).
  // 235 DR-2-3/DR-3-1: the governance domain is `isOutsideRootGoverned` (a
  // whitelist stage OR a post-D5 read-only stage), NOT whitelist mode alone.
  //
  // EQUIVALENCE NOTE (④, must not be removed): pre-234 a `chmod`/`chown`
  // inside the governance domain was refused through exactly two paths —
  // (i) this synthesis feeding the whitelist-miss chain, and (ii) the
  // `["rm","mv","chmod","chown"] + isSystemPath` safety net below. Neither
  // command is in `FILE_ARG_COMMANDS`, so `extractBashFileTargets` produces
  // NO file-arg target for them ⇒ `isDestructiveCommand` Tier-2 never fires
  // for `chmod 600 /tmp/x` ⇒ if (i) were dropped, only (ii) would remain, and
  // (ii) runs BEFORE the governed branch and covers system paths only — `/tmp`
  // IS a system path, so the actual consequence would be an ALLOW. The
  // synthesis is therefore what keeps 234's 7-A refusal alive in the
  // post-D5 full-mode read-only stages.
  if (isOutsideRootGoverned(meta.currentStage, stageConfig)) {
    const baseCommand = segment.trim().split(/\s+/)[0] ?? "";
    if (baseCommand === "chmod" || baseCommand === "chown") {
      // A bad LIVE config degrades the root set to `[]`; fail closed by
      // synthesizing every absolute operand (the whitelist-miss chain then
      // denies with the config error carried in the FORBIDDEN copy).
      const safeRoots = resolveAllowOutsideRootsSafe(config);
      for (const token of tokenize(segment.trim()).slice(1)) {
        if (token.startsWith("-") || token === "--") continue;
        // 234 CR-2-1: remove quote characters at ANY token position so a
        // quote straddling the root boundary (`/tmp"/x"`, `"/tmp/"/x`)
        // canonicalizes to the same literal (`/tmp/x`) its bare form does.
        const operand = stripInlineQuotes(token);
        if (!operand || !path.isAbsolute(operand)) continue;
        if (targets.some((t) => t.target === operand)) continue;
        if (!safeRoots.ok) {
          targets.push({ kind: "file-arg", target: operand });
          continue;
        }
        // Inside the governance domain: an allowed-root strict subpath, the
        // root itself or a glob target — all three stay refused (7-A).
        const match = matchAllowedOutsideRoot(safeRoots.resolved.roots, operand);
        if (match.allowed || match.reason === "root_itself" || match.reason === "glob") {
          targets.push({ kind: "file-arg", target: operand });
        }
      }
    }
  }
  // 222 Phase 5: resolved design directory for the user-facing guidance copy.
  const designDir = docsDirsOf(config).designDir;

  // 193 Phase 3 (task 8): a PENDING design-review human decision puts the
  // session in READ-ONLY mode. The check runs right after the EXISTING bash
  // classification (no new shell parser) and BEFORE the git-scope exception
  // and every permission opening: any command with a file-mutation target
  // (redirect, tee, install, git file writes, ...) is refused while a
  // decision waits. Pure reads (no classified targets) continue to the
  // regular chain.
  if (targets.length > 0) {
    const pendingReason = designReviewPendingWriteBlockReason(meta);
    if (pendingReason) {
      await trackViolation({
        type: "write_protected",
        tool: "bash",
        detail: pendingReason,
        suggestion: "Resolve the pending human decision via /pipeline-resume (owner session) first.",
      }, "dynamic_write_scope");
      ui.notify(ctx, pendingReason);
      return { block: true, reason: pendingReason };
    }
  }

  // 194 Phase 3 (C4): a blocked/readonly lifecycle (fail-closed identity,
  // stale/unknown closed-loop child, paused loop, unproven finished release)
  // refuses every IN-ROOT mutating target BEFORE the session allowance, the
  // stage whitelist and any protection opening can pass.
  // 235 D11: the freeze is scoped to the PROJECT — out-of-root targets fall
  // through to the governed outside-root branch below (read-only stages keep
  // the allowed-roots gate via `isOutsideRootGoverned`; develop/fix keep the
  // legacy unrestricted behaviour), so `bash` and `write` agree on `/tmp`.
  if (targets.length > 0 && (access.policy.mode === "blocked" || access.policy.mode === "readonly")) {
    const inRootMutating = targets.some((t) => {
      // Bare shell operators leak through the file-arg extractor — they are
      // not filesystem targets.
      if (["<", ">", ">>", "|"].includes(t.target)) return false;
      const abs = path.isAbsolute(t.target) ? t.target : path.join(config.projectRoot, t.target);
      return toProjectRelative(config.projectRoot, abs) !== null;
    });
    if (inRootMutating) {
      const reason =
        `FORBIDDEN: Bash command mutates project files while the design-review lifecycle refuses writes ` +
        `(${access.policy.reason ?? access.policy.mode}). Writable now: ${describeWriteScope(access.policy)}`;
      await trackViolation({
        type: "write_protected",
        tool: "bash",
        detail: reason,
        suggestion: "Resolve the lifecycle state via the owner (decision / recovery) first.",
      }, "dynamic_write_scope");
      ui.notify(ctx, reason);
      return { block: true, reason };
    }
  }

  const sessionPaths = meta.sessionAllowedWritePaths || [];
  // Phase 1 (190) Fix-A extension: detect session role once for child hard-block checks
  const { isChild } = detectSessionRole(ctx);
  // 194 Phase 1 (C4) / Phase 3 (task 1): the scope comes from the lifecycle
  // access decision (runtime identity + shared write policy), so the guard
  // authorizes exactly what the lifecycle declares and nothing wider.
  const writePolicy = access.policy;
  const drState = meta.designReview;

  // 235 D10 (ii-a): accumulate the targets this call GRANTED, then write the
  // ledger ONCE after the loop. A blocked call records nothing (no write
  // happened), and a granted target is only ever recorded for the scoped
  // domain — out-of-root targets are not part of the code-directory set.
  const recordGrants = writePolicy.mode === "scoped" && drState?.operation !== undefined;
  const grantedRelPaths: string[] = [];
  const grant = (relPath: string | null): void => {
    if (recordGrants && relPath !== null) grantedRelPaths.push(relPath);
  };

  for (const t of targets) {
    // Phase 1 / 177 (D3): a "suspicious" target is source text captured by `>`
    // rather than a real path (e.g. `List<String> ids,`). Route it to the user
    // via ask instead of silently blocking or allowing it.
    if (t.suspicious) {
      const outcome = await askCommandDecision(ctx, meta, segment, config);
      if (outcome.decision === "block") {
        const reason = `FORBIDDEN: ambiguous write target '${t.target}' in bash command (looks like non-path text).`;
        // Phase 4 (173) C11: dismissed action does NOT count as violation
        if (outcome.action !== "dismissed") {
          await trackViolation({
            type: "write_protected", tool: "bash", detail: reason,
            suggestion: `Confirm the ambiguous write target or rewrite the command.`,
          }, "read_only_path");
        }
        ui.notify(ctx, reason);
        return { block: true, reason };
      }
      continue;
    }

    const absTarget = path.isAbsolute(t.target)
      ? t.target
      : path.join(config.projectRoot, t.target);
    const relPath = toProjectRelative(config.projectRoot, absTarget);

    if (relPath) {
      // Fix #2: git-native write in allow stage → skip .git/** targets only.
      // Non-.git/** working tree targets still go through the full protection chain.
      if (opts?.skipGitDirTargets && relPath.startsWith(".git/")) {
        grant(relPath);
        continue;
      }

      // Fix #1: `.git/*.lock` self-rescue exemption for non-git commands in allow stages.
      // Allows `rm -f .git/index.lock` etc. when gitPolicy="allow" (develop/fix).
      if (opts?.allowGitLockFiles && isGitLockFile(relPath)) {
        grant(relPath);
        continue;
      }

      // Phase 4 (191) + 192 Phase 4 (F07): Design-review dynamic scope
      // enforcement over the CANONICAL path (parent-directory links of
      // not-yet-existing leaves included). Resolution errors BLOCK — broken
      // links / ELOOP / permission problems are never "file does not exist"
      // pass-throughs.
      // 194 Phase 3 (task 1): the branch is keyed on the POLICY MODE, not on
      // the mere presence of an operation, so `blocked`/`readonly` decisions
      // above and the `finished` release below are never swallowed here.
      if (writePolicy.mode === "scoped" && drState && drState.operation) {
        const strictRes = await resolveSymlinkPathStrict(absTarget);
        if (!strictRes.ok) {
          const reason = `FORBIDDEN: cannot canonicalize bash target '${relPath}' (${strictRes.reason}); design-review scope requires a resolvable path.`;
          await trackViolation({
            type: "write_protected",
            tool: "bash",
            detail: reason,
            suggestion: "Resolve or remove the broken/looping symlink before writing.",
          }, "dynamic_write_scope");
          ui.notify(ctx, reason);
          return { block: true, reason };
        }
        const resolvedAbsTarget = strictRes.resolved;
        const resolvedRelPath = toProjectRelative(config.projectRoot, resolvedAbsTarget);
        // 192 fix (issue 4, plan Phase 4 task 9): verify SOURCE and REAL
        // TARGET both against the dynamic scope. A link that resolves
        // OUTSIDE the project root (resolvedRelPath === null) is
        // out-of-scope — fail closed, never fall back to the lexical path.
        // 235 D9: the enforced predicate is the write DOMAIN (in-root minus
        // codeDeny); deliverables are identity, not a whitelist.
        const sourceInScope = isPathWithinWriteDomain(writePolicy, config.projectRoot, absTarget);
        const realTargetInScope: WriteDomainVerdict = resolvedRelPath !== null
          ? isPathWithinWriteDomain(writePolicy, config.projectRoot, resolvedAbsTarget)
          : { allowed: false, reason: "outside_root" };
        if (!sourceInScope.allowed || !realTargetInScope.allowed) {
          const verdict = !sourceInScope.allowed ? sourceInScope : realTargetInScope;
          const reason = describeWriteRefusal(writePolicy, {
            reason: verdict.allowed ? "not_scoped" : verdict.reason,
            hit: verdict.allowed ? undefined : ("hit" in verdict ? verdict.hit : undefined),
            priorRejections: groupViolationsByGuardSource(meta.violations ?? []).dynamic_write_scope,
            nextStep: "write the deliverables named in the scope, or any project path outside the code write-deny set (allowedReadOnlyPaths); scratch files go under the allowed outside roots (protect.allowOutsideRoot)",
          });
          await trackViolation({
            type: "write_protected",
            tool: "bash",
            detail: reason,
            suggestion: `Design-review scope: operation=${drState.operation.kind}, phase=${drState.phase}.`,
          }, "dynamic_write_scope");
          ui.notify(ctx, reason);
          return { block: true, reason };
        }
      }

      // 194 Phase 3 (C4, task 1): the finished release keeps the cycle's own
      // documents closed — plan, every round's review report, update receipts.
      // This runs BEFORE the session allowance bypass below, because
      // sessionAllowedWritePaths must never reopen a finished artifact.
      if (writePolicy.finishedRelease && drState) {
        const strictRes = await resolveSymlinkPathStrict(absTarget);
        if (!strictRes.ok) {
          const reason = `FORBIDDEN: cannot canonicalize bash target '${relPath}' (${strictRes.reason}); the finished design-review cycle requires a resolvable path to check its read-only documents.`;
          await trackViolation({
            type: "write_protected",
            tool: "bash",
            detail: reason,
            suggestion: "Resolve or remove the broken/looping symlink before writing.",
          }, "dynamic_write_scope");
          ui.notify(ctx, reason);
          return { block: true, reason };
        }
        const artifactHit =
          isFinishedReleaseProtectedPath(config.projectRoot, absTarget, drState)
          || isFinishedReleaseProtectedPath(config.projectRoot, strictRes.resolved, drState);
        if (artifactHit) {
          const reason = `FORBIDDEN: Bash target '${relPath}' belongs to the finished design-review cycle (plan, review report or update receipt) and stays read-only. Writable now: ${describeWriteScope(writePolicy)}`;
          await trackViolation({
            type: "write_protected",
            tool: "bash",
            detail: reason,
            suggestion: "The design-review cycle is finished; its documents are closed. Write the develop deliverables instead.",
          }, "dynamic_write_scope");
          ui.notify(ctx, reason);
          return { block: true, reason };
        }
      }

      // Session allowance early bypass
      if (sessionPaths.includes(relPath)) {
        grant(relPath);
        continue;
      }

      // 195 Phase 1: Get stage deliverable exemptions for read-only path checks.
      // 222 Phase 2: the exemption path follows the CONFIGURED design directory.
      const exemptedPaths = getStageDeliverableExemptions(
        meta,
        meta.currentStage,
        docsDirsOf(config).designDir,
      );
      
      // Stage-level write whitelist check (with read-only path priority)
      // 235 D8/R3-1(c): inject the same-bucket count for the refusal copy
      const stageCheck = checkStageWriteBlock(relPath, stageConfig.allowedWritePaths, meta.currentStage, state, stageConfig.allowedReadOnlyPaths, exemptedPaths, whitelistMissMode, whitelistAllowGlobs, designDir, groupViolationsByGuardSource(meta.violations ?? []).read_only_path);
      // 219 Phase 0 (H1): throttled audit when `whitelistAllow` exempted this target
      if (stageCheck.status === "allow-whitelist" && stageCheck.whitelistAllowExempt) {
        await auditWhitelistAllowExempt(relPath, meta.currentStage, meta.pipelineId);
      }
      
      // 195 Phase 1: Audit log when path is exempted from read-only check
      if (stageCheck.exempted) {
        await safeWriteAuditLog(
          "readonly_exempt_applied",
          {
            stage: meta.currentStage,
            relPath,
            tool: "bash",
          },
          "info"
        );
      }
      // 218 Phase 2 (T2.3, F.3-1/2): merged per-call decision routing. deny
      // mode and read-only deliverables keep the pre-218 per-target flow
      // byte-for-byte (global constraint 8); protected / whitelist_miss
      // targets are collected for ONE decision per bash call (R6 fix).
      if (
        stageCheck.status === "block" &&
        whitelistMissMode !== "deny" &&
        (stageCheck.kind === "protected" || stageCheck.kind === "whitelist_miss")
      ) {
        // F.2: protection NEVER relaxes — a whitelist miss onto a protected
        // (hardcoded / gitignore) path is handled as PROTECTED, not as a miss.
        const isProtectedTarget =
          stageCheck.kind === "protected" || isPathProtectedForModify(relPath, state);
        if (isProtectedTarget) {
          const protectionType = isHardcodedProtected(relPath, state.hardcoded) ? "hardcoded" : "gitignore";
          // Child + protected is never delegated (D3/R9b): immediate hard
          // block for ANY protect.ask value (190 Fix-A extended per F.2).
          const childBlock = await childHardBlockForProtectedPath(
            isChild, relPath, protectionType, state, "bash", trackViolation, ui, ctx, designDir,
          );
          if (childBlock) return childBlock;
          // 219 Phase 0 (B1): policy from the fine-grained key, falling back to protect.ask
          if (resolveProtectedPathPolicy(config) === "ask") {
            // Owner protected-ask targets ride the merged batch (F.3-2:
            // protected wins the decision, but a mixed batch asks ONCE).
            collector.protectedBatch.push({
              path: relPath,
              category: "protected",
              source: "bash",
              pathClass: inRootPathClass(relPath),
              reason: stageCheck.reason,
            });
            continue;
          }
          // Owner without the protected-ask channel: HEAD hard block verbatim.
          await trackViolation({
            type: "write_protected", tool: "bash", detail: stageCheck.reason,
            suggestion: `Stage whitelist: [${(stageConfig.allowedWritePaths || []).join(", ")}].`,
          }, "read_only_path");
          ui.notify(ctx, stageCheck.reason);
          return { block: true, reason: stageCheck.reason };
        }
        // Pure whitelist miss → collected; ONE merged decision after the loop.
        collector.miss.push({
          path: relPath,
          category: "whitelist_miss",
          source: "bash",
          pathClass: inRootPathClass(relPath),
        });
        continue;
      }

      if (stageCheck.status === "block") {
        // 219 Phase 0 (B1): policy from the fine-grained key, falling back to protect.ask
        if (resolveProtectedPathPolicy(config) === "ask" && isPathProtectedForModify(relPath, state)) {
          // Phase 1 (190) Fix-A extension: child sessions hard-block immediately
          const protectionType = isHardcodedProtected(relPath, state.hardcoded) ? "hardcoded" : "gitignore";
          const childBlock = await childHardBlockForProtectedPath(
            isChild, relPath, protectionType, state, "bash", trackViolation, ui, ctx, designDir,
          );
          if (childBlock) return childBlock;
          
          const outcome = await askProtectDecision(ctx, meta, relPath, config);
          if (outcome.decision === "block") {
            // Phase 4 (173) C11: dismissed action does NOT count as violation
            if (outcome.action !== "dismissed") {
              await trackViolation({
                type: "write_protected", tool: "bash", detail: stageCheck.reason,
                suggestion: `Stage whitelist: [${(stageConfig.allowedWritePaths || []).join(", ")}].`,
              }, "read_only_path");
            }
            ui.notify(ctx, stageCheck.reason);
            return { block: true, reason: stageCheck.reason };
          }
          continue;
        }
        await trackViolation({
          type: "write_protected", tool: "bash", detail: stageCheck.reason,
          suggestion: `Stage whitelist: [${(stageConfig.allowedWritePaths || []).join(", ")}].`,
        }, "read_only_path");
        ui.notify(ctx, stageCheck.reason);
        return { block: true, reason: stageCheck.reason };
      }

      // Global protection chain (only when whitelist did not allow)
      if (stageCheck.status !== "allow-whitelist") {
        if (isPathProtectedForModify(relPath, state)) {
          // 219 Phase 0 (B1): policy from the fine-grained key, falling back to protect.ask
          if (resolveProtectedPathPolicy(config) === "ask") {
            // Phase 1 (190) Fix-A extension: child sessions hard-block immediately
            const protectionType = isHardcodedProtected(relPath, state.hardcoded) ? "hardcoded" : "gitignore";
            const childBlock = await childHardBlockForProtectedPath(
              isChild, relPath, protectionType, state, "bash", trackViolation, ui, ctx, designDir,
            );
            if (childBlock) return childBlock;
            
            const outcome = await askProtectDecision(ctx, meta, relPath, config);
            if (outcome.decision === "block") {
              const reason = `FORBIDDEN: Bash command modifies protected path '${relPath}'.`;
              // Phase 4 (173) C11: dismissed action does NOT count as violation
              if (outcome.action !== "dismissed") {
                await trackViolation({ type: "write_protected", tool: "bash", detail: reason, suggestion: `Protected paths: ${state.hardcoded.join(", ")} + gitignore patterns.` }, "git_policy");
              }
              ui.notify(ctx, reason);
              return { block: true, reason };
            }
            continue;
          }
          const reason = `FORBIDDEN: Bash command modifies protected path '${relPath}'.`;
          await trackViolation({ type: "write_protected", tool: "bash", detail: reason, suggestion: `Protected paths: ${state.hardcoded.join(", ")} + gitignore patterns.` }, "git_policy");
          ui.notify(ctx, reason);
          return { block: true, reason };
        }
      }
      // 235 D4: a bash target granted with the gitignore layer inert leaves a
      // trace (`gitignore_modify_allowed`) — the relaxation is observable.
      if (isGitignoreModifyAllowedGrant(state, relPath)) {
        await auditGitignoreModifyAllowed(relPath, meta.currentStage, meta.pipelineId);
      }
      // 235 D10 (ii-a): every check passed — this in-root target WAS granted.
      grant(relPath);
    } else {
      // Path outside project root
      // 194 Phase 3 (C4, task 1): a finished cycle's PINNED documents (plan
      // living outside the project root) stay read-only even as absolute
      // out-of-root targets — canonical exact match, no directory grants.
      if (writePolicy.finishedRelease && drState && isFinishedReleaseProtectedPath(config.projectRoot, absTarget, drState)) {
        const reason = `FORBIDDEN: Bash target '${t.target}' resolves to a finished design-review cycle document (plan, review report or update receipt) and stays read-only. Writable now: ${describeWriteScope(writePolicy)}`;
        await trackViolation({
          type: "write_protected",
          tool: "bash",
          detail: reason,
          suggestion: "The design-review cycle is finished; its documents are closed.",
        }, "dynamic_write_scope");
        ui.notify(ctx, reason);
        return { block: true, reason };
      }
      // 218 T2.4/T2.6 bookkeeping: a session-level Allow recorded the ABSOLUTE
      // target of out-of-root candidates; honour it here. No (ii-a) record:
      // out-of-root targets are outside the code-directory set.
      if (sessionPaths.includes(absTarget)) continue;

      // 235 DR-2-3/DR-3-1: governance is `isOutsideRootGoverned` — a whitelist
      // stage OR a post-D5 full-mode read-only stage (develop/fix stay legacy).
      const outsideRootGoverned = isOutsideRootGoverned(meta.currentStage, stageConfig);

      // Redirect-class out-of-project targets are always allowed
      if (t.kind === "redirect") continue;

      // file-arg class: block in a governed domain
      if (outsideRootGoverned) {
        // 234 (6-A/7-A): ONLY governed domains consult the allowed outside
        // roots here — legacy full mode (develop/fix) never enters this
        // branch (E2). The redirect grant above (E3) stays untouched and is
        // evaluated FIRST.
        const baseCmd = segment.trim().split(/\s+/)[0] ?? "";
        const scratchClass = classifyOutsideRootTarget(allowRootsOrEmpty(config), absTarget, baseCmd);
        if (scratchClass === "allow-destructive") {
          const scratch = matchAllowedOutsideRoot(allowRootsOrEmpty(config), absTarget);
          if (scratch.allowed) {
            await auditScratchDestructiveAllowed(absTarget, meta.currentStage, meta.pipelineId, scratch.root);
          }
          continue;
        }
        if (scratchClass === "allow-write") continue;
        // ── pre-234 whitelist-miss body (deny/ask) unchanged below ──
        // 218 Phase 2 (T2.6, Q24-B): an out-of-root file-arg miss is just a
        // whitelist miss with a coarse "@outside" breaker class — it joins
        // the ONE merged per-call decision. deny mode keeps the pre-218
        // askCommandDecision + hard-block flow byte-for-byte (constraint 8).
        if (whitelistMissMode !== "deny") {
          collector.miss.push({
            path: absTarget,
            category: "whitelist_miss",
            source: "bash",
            pathClass: OUTSIDE_PATH_CLASS,
          });
          continue;
        }
        // G5 (188): when protect.ask is enabled, prompt the user before blocking
        if (config.protect?.ask) {
          const outcome = await askCommandDecision(ctx, meta, absTarget, config);
          if (outcome.decision === "allow") {
            continue; // user allowed this out-of-project target
          }
        }
        // 234 (R1): the FORBIDDEN copy carries the allowed-roots summary so the
        // model knows which directory to switch to (a bad config echoes the error).
        const reason = `FORBIDDEN: Target '${absTarget}' is outside project root and not allowed by '${meta.currentStage}' stage whitelist (${describeAllowedRootsForReason(config)}).`;
        await trackViolation({
          type: "write_protected", tool: "bash", detail: reason,
          suggestion: `Stage whitelist: [${(stageConfig.allowedWritePaths || []).join(", ")}].`,
        }, "read_only_path");
        ui.notify(ctx, reason);
        return { block: true, reason };
      }

      // Full mode: safety net for destructive commands targeting system paths
      const baseCmd = segment.trim().split(/\s+/)[0];
      if (["rm", "mv", "chmod", "chown"].includes(baseCmd) && isSystemPath(absTarget)) {
        const reason = `FORBIDDEN: Destructive command '${baseCmd}' targets system path '${absTarget}' outside project root.`;
        await trackViolation({
          type: "bash_destructive", tool: "bash", detail: reason,
          suggestion: `Avoid destructive operations targeting system paths.`,
        }, "bash_destructive");
        ui.notify(ctx, reason);
        return { block: true, reason };
      }
    }
  }

  // 235 D10 (ii-a): ONE ledger write per bash call, after every target was
  // granted. A failure to record never re-blocks the call — the dropped record
  // is audited inside the recorder, and verification then degrades honestly.
  if (grantedRelPaths.length > 0 && drState?.operation) {
    await recordScopedWrites(ctx.session, drState.operation.operationId, grantedRelPaths);
  }
  return undefined;
}

/**
 * Creates the `tool_call` hook that intercepts and validates tool calls.
 *
 * @param config - The pipeline configuration
 * @param deps - Optional dependencies (execFn for git operations)
 * @returns A Hook object for the "tool_call" event
 */
export function createToolGuard(config: PipelineConfig, deps?: ToolGuardDeps): Hook<"tool_call"> {
  const ui = createPipelineUI(config);
  const execFn = deps?.execFn;

  // Cache for gitignore info
  let gitignoreCache: GitignoreInfo | null | undefined = undefined;

  // Lazy-load gitignore info
  async function getGitignore(): Promise<GitignoreInfo | null> {
    if (gitignoreCache === undefined) {
      if (config.protect?.gitignore === false) {
        gitignoreCache = null;
      } else {
        // When piWorkDir differs from default, also skip traversing into it
        const extraSkip = resolveGitignoreSkipDirs(config);
        gitignoreCache = await loadGitignoreInfo(config.projectRoot, extraSkip);
      }
    }
    return gitignoreCache;
  }

  // Build protection state
  async function getProtectState(): Promise<ProtectState> {
    const gitignore = await getGitignore();
    return resolveProtectConfig(config, gitignore);
  }

  // Build protection state for git operations (no allow, respects config)
  // Fixes: merges config.protect.paths (Problem 1), respects gitignore:false (Problem 3),
  // reuses resolveProtectConfig instead of duplicate implementation (Problem 14)
  async function getProtectStateForGit(): Promise<ProtectState> {
    const gitignore = await getGitignore();
    const state = resolveProtectConfig(config, gitignore);
    return { ...state, allow: [] }; // Allow does not exempt from git protection
  }

  return {
    event: "tool_call",
    handler: async (ctx: RuntimeCtx): Promise<ToolCallEventResult | void> => {
      const rawMeta = ctx.session.getMeta() as SessionMeta | undefined;
      // Phase 1 (197): refresh audit routing context on every hook entry
      setAuditPipelineContext(rawMeta?.pipelineId);
      // Phase 2b (173) C3: dormant guard — full pass-through (🔴-1)
      // Default (DORMANT_KEEP_PROTECTION=false): ALL checks bypassed
      // Switch=true: only silencing side bypassed; protection chain remains
      // When KEEP_PROTECTION=true: skip stage whitelist and frozen intercept,
      // fall through directly to protection chain (protect/gitignore/blacklist).
      const dormantKeepProtection = !!(rawMeta && isDormant(rawMeta) && DORMANT_KEEP_PROTECTION);
      if (rawMeta && isDormant(rawMeta)) {
        if (!DORMANT_KEEP_PROTECTION) return undefined;
        // DORMANT_KEEP_PROTECTION=true: fall through to protection chain only
        // Implementation: stage whitelist and frozen sections are skipped below
      }
      if (!rawMeta?.pipelineId) return undefined;
      const meta: SessionMeta = rawMeta;
      // Phase 2b (173) C3 fix: when dormant with KEEP_PROTECTION, disable stage whitelist
      // by treating allowedWritePaths as undefined (full mode). This ensures dormant
      // sessions bypass stage-aware checks while keeping the global protection chain.
      const stageConfig = dormantKeepProtection
        ? { ...config.stages[meta.currentStage], allowedWritePaths: undefined }
        : config.stages[meta.currentStage];
      // 222 Phase 5: the resolved design directory is needed by the user-facing
      // guidance copy (commit-record hint) at every block site.
      const designDir = docsDirsOf(config).designDir;
      // tool_call events always populate toolCall (buildRuntimeCtx guarantees it)
      const { name: toolName, arguments: args } = ctx.toolCall!;

      // Helper: record a violation and check the breaker (pure recording, no block side effects)
      async function trackViolation(item: Omit<ViolationItem, "timestamp">, guardSource?: GuardSource): Promise<void> {
        const full: ViolationItem = { ...item, timestamp: Date.now(), ...(guardSource !== undefined ? { guardSource } : {}) };
        await recordViolation(ctx, meta, full);
        // Re-read meta after updateMeta to get latest violations count
        const updatedMeta = ctx.session.getMeta() as SessionMeta;
        await checkViolationBreaker(ctx, updatedMeta, config);
      }

      // Phase 0 (186): intersection detection — warn once per stage per session when
      // allowedReadOnlyPaths and allowedWritePaths overlap.
      // Dedup uses session meta flag (per-session, per-stage) instead of module-level state.
      warnReadOnlyWriteIntersection(
        meta.currentStage,
        stageConfig.allowedReadOnlyPaths,
        stageConfig.allowedWritePaths,
        ui,
        ctx,
        meta,
      );

      // 1. Tool permission check — REMOVED in Phase 0 (D0)
      // Tools are no longer restricted by allowlist; protection relies on
      // write-path whitelist, git content check, and destructive command block.

      // 2. Bash command handling
      if (toolName === "bash") {
        const command = args.command as string;
        // 194 Phase 3 (C4, task 1): ONE lifecycle decision per bash call —
        // runtime identity first, then the dynamic write scope, then the
        // original stage/global protect chains (ordinary flow untouched).
        const bashAccess = resolveLifecycleWriteAccess(
          meta,
          collectLifecycleEvidence(ctx, meta, detectSessionRole(ctx).isChild),
          config,
        );

        // ── DESTRUCTIVE COMMAND CHECK (full command, pre-split) ──
        // 235 DR-2-3/DR-3-1: the relaxer is injected ONLY in a GOVERNED domain
        // (a whitelist stage OR a post-D5 read-only stage). A legacy full-mode
        // (`develop`/`fix`) `rm /tmp/x.ts` must keep its pre-234 block, so no
        // relaxer is ever built there.
        const relaxTarget = isOutsideRootGoverned(meta.currentStage, stageConfig)
          ? (t: string, base: string) => isScratchRelaxableTarget(base, t, allowRootsOrEmpty(config))
          : undefined;
        if (isDestructiveCommand(command, relaxTarget ? { relaxTarget } : undefined)) {
          const sessionCommands = meta.sessionAllowedCommands || [];
          if (!sessionCommands.includes(command)) {
            // 217 P2 (T3.3): a child must NOT depend on the host sharing the
            // owner's select (protect.ask needs a dialog a child cannot have).
            // Fail closed immediately AND escalate: the owner consumes the
            // queued request on its next settle (agent-settled).
            if (detectSessionRole(ctx).isChild) {
              const routed = enqueueOwnerApproval(ctx.session, meta.currentStage, command);
              await safeWriteAuditLog("destructive_command_escalated", {
                pipelineId: meta.pipelineId, stage: meta.currentStage,
                fingerprint: routed.fingerprint, queued: routed.queued,
              });
              const reason = `${buildBlockedReason(command)} Submitted to the owner session for approval; retry after it is granted.`;
              ui.notify(ctx, reason);
              return { block: true, reason };
            }
            // 219 Phase 0 (B1): destructive-command policy from the fine-grained
            // key, falling back to protect.ask (never relaxes the system-path
            // safety net or the gitModify fallback gate).
            if (resolveDestructiveCommandPolicy(config) === "ask") {
              const outcome = await askCommandDecision(ctx, meta, command, config);
              if (outcome.decision === "block") {
                const reason = buildBlockedReason(command);
                // Phase 4 (173) C11: dismissed action does NOT count as violation
                if (outcome.action !== "dismissed") {
                  await trackViolation({
                    type: "bash_destructive",
                    tool: "bash",
                    detail: reason,
                    suggestion: `Use protect.ask dialog to allow, or avoid dangerous commands.`,
                  }, "bash_destructive");
                }
                ui.notify(ctx, reason);
                return { block: true, reason };
              }
            } else {
              const reason = buildBlockedReason(command) + ". Enable protect.ask for user confirmation.";
              await trackViolation({
                type: "bash_destructive",
                tool: "bash",
                detail: reason,
                suggestion: `Avoid dangerous commands or enable protect.ask in config.`,
              }, "bash_destructive");
              ui.notify(ctx, reason);
              return { block: true, reason };
            }
          }
        }

        // 218 Phase 2 (T2.3, R6 fix): per-stage whitelist-miss mode + ONE
        // write-candidate collector shared by ALL bash segments of this call
        // ("one tool call → at most one human decision"). deny mode never
        // collects (HEAD flow inside checkBashFileTargets).
        const whitelistMissMode = resolveWhitelistMissMode(config, meta.currentStage);
        // 219 Phase 0 (H1): resolve once per bash call for the stage-write
        // check + exemption audit.
        const whitelistAllowGlobs = resolveWhitelistAllowGlobs(config);
        const writeCollector = createWriteCandidateCollector();
        const writeDecisionDeps: ApplyWriteDecisionDeps = {
          ctx,
          config,
          meta,
          stage: meta.currentStage,
          mode: whitelistMissMode,
          trackViolation,
          notify: (msg: string) => ui.notify(ctx, msg),
          formatProtectedReason: (c: { path: string }) =>
            `FORBIDDEN: Bash command modifies protected path '${c.path}'.`,
        };

        // ── SEGMENT-LEVEL PROTECTION (Bug 2: split compound commands) ──
        // Phase 4 (172): per-stage git modify policy + hard blacklist + .git exemption.
        const segments = splitShellSegments(command);
        const warnings: string[] = [];
        let bashFileState: ProtectState | undefined;
        const currentStage = meta.currentStage;
        const gitPolicy = resolveGitModifyPolicy(config, null, currentStage);

        for (const segment of segments) {
          const trimmedSegment = segment.trim();

          // Phase 4 (172): Check if segment is a git command (after rtk normalization)
          const isGitCmd = /^rtk\s+git\s/.test(trimmedSegment) || trimmedSegment.startsWith("git ");

          if (isGitCmd) {
            // 225 Phase 5 (T3): sample the branch/stash baseline BEFORE any
            // policy verdict — allowed writes need the entry watermark.
            // 225 code-review fix (issue 15-③): only WRITE segments sample —
            // the plan's `isGitCmd && isWrite` branch; every read no longer
            // pays an extra await for the idempotent no-op.
            // Contract + off-switch resolution live inside the module;
            // failures are fail-open there and never affect the guard.
            const isWrite = isGitWriteCommand(segment);
            if (isWrite) {
              await ensureGitInvariantBaseline(config, meta, ctx.session, currentStage, execFn);
            }
            // Hard blacklist: ALWAYS reject, even in allow stages
            if (isGitForbidden(segment)) {
              const reason = `FORBIDDEN: git command matches forbidden pattern in stage '${currentStage}' (stage git policy=${gitPolicy}).`;
              await trackViolation({
                type: "bash_destructive",
                tool: "bash",
                detail: reason,
                suggestion: `Forbidden git operations: filter-branch, reset --hard, clean -f, worktree remove, push --force.`,
              }, "bash_destructive");
              ui.notify(ctx, reason);
              return { block: true, reason };
            }

            // 194 Phase 3 (C4, task 1): the lifecycle refusal covers git
            // mutations as well. A blocked/readonly/scoped decision is never
            // bypassed through the stage git policy or an ask answer — only
            // the ordinary chain (no loop, or a trusted finished release)
            // consults the existing policy.
            if (isWrite && bashAccess.policy.mode !== "ordinary") {
              const reason =
                `FORBIDDEN: Git mutation refused by the design-review lifecycle ` +
                `(${bashAccess.policy.reason ?? bashAccess.policy.mode}). Writable now: ${describeWriteScope(bashAccess.policy)}`;
              await trackViolation({
                type: "git_protected",
                tool: "bash",
                detail: reason,
                suggestion: "Resolve the lifecycle state via the owner (decision / recovery) first.",
              }, "dynamic_write_scope");
              ui.notify(ctx, reason);
              return { block: true, reason };
            }

            if (isWrite && gitPolicy !== "allow") {
              // Phase 1 / 177 (D2) tri-state truth table:
              // - "ask": always ask first (allow_once/session → pass; deny/cancel → block+violation;
              //   dismissed → block without violation)
              // - "block" (or matrix default): ask only when protect.ask === true; else hard-block
              const shouldAsk =
                gitPolicy === "ask" || (gitPolicy === "block" && config.protect?.ask === true);
              if (shouldAsk) {
                // 225 Phase 4 (T2): the ask is attributable to the git policy
                // gate — auto answers with the gitModify policy and the
                // dialog title says "Git write command" (not destructive).
                const outcome = await askCommandDecision(ctx, meta, segment, config, {
                  gate: "git_modify",
                  label: "Git write command",
                });
                if (outcome.decision === "allow") {
                  // Allowed for this command → fall through to content validation below.
                } else {
                  const reason = buildGitWriteBlockReason(config, currentStage);
                  // Phase 4 (173) C11: dismissed action does NOT count as violation
                  if (outcome.action !== "dismissed") {
                    await trackViolation({
                      type: "git_protected",
                      tool: "bash",
                      detail: reason,
                      suggestion: `Git write operations are not allowed in the '${currentStage}' stage.`,
                    }, "git_policy");
                  }
                  ui.notify(ctx, reason);
                  return { block: true, reason };
                }
              } else {
                // Hard block (policy "block" with protect.ask disabled, or matrix default)
                const reason = buildGitWriteBlockReason(config, currentStage);
                await trackViolation({
                  type: "git_protected",
                  tool: "bash",
                  detail: reason,
                  suggestion: `Git write operations are not allowed in the '${currentStage}' stage.`,
                }, "git_policy");
                ui.notify(ctx, reason);
                return { block: true, reason };
              }
            }

            // git add / git commit content validation (always runs for these specific commands)
            if (GIT_ADD_PATTERN.test(segment)) {
              const gitState = await getProtectStateForGit();
              const result = await checkGitAdd(segment, gitState, config.projectRoot, execFn);
              if (result.block) {
                await trackViolation({
                  type: "git_protected",
                  tool: "bash",
                  detail: result.reason!,
                  suggestion: `git add cannot stage protected paths (${gitState.hardcoded.join(", ")}, gitignore).`,
                }, "git_policy");
                ui.notify(ctx, result.reason!);
                return { block: true, reason: result.reason! };
              }
              if (result.warn) warnings.push(result.warn);
              else {
                // 225 Phase 0 (T6a): positive audit for the allowed write.
                // 225 code-review fix (issue 9): a DEGRADED verdict (git
                // rejected the add — ignored paths / diff failure / no execFn)
                // is a WARN, not a recorded allowed write: nothing reached the
                // index, so `git_write_allowed` / `meta.gitAllowedWrites` must
                // stay untouched.
                await recordAllowedGitWrite(meta, ctx.session, segment, currentStage);
              }
              continue; // Skip the checkBashFileTargets for git add segments
            }

            if (GIT_COMMIT_PATTERN.test(segment)) {
              const gitState = await getProtectStateForGit();
              const result = await checkGitCommit(segment, gitState, config.projectRoot, execFn);
              if (result.block) {
                await trackViolation({
                  type: "git_protected",
                  tool: "bash",
                  detail: result.reason!,
                  suggestion: `git commit cannot include protected paths (${gitState.hardcoded.join(", ")}, gitignore).`,
                }, "git_policy");
                ui.notify(ctx, result.reason!);
                return { block: true, reason: result.reason! };
              }
              if (result.warn) warnings.push(result.warn);
              else {
                // 225 Phase 0 (T6b): positive audit for the allowed write
                // (degraded verdicts stay WARN-only — see the add branch).
                await recordAllowedGitWrite(meta, ctx.session, segment, currentStage);
              }
              continue; // Skip the checkBashFileTargets for git commit segments
            }

              // Phase 4 (172) fix #2: git native write in allow stage → only exempt .git/** targets.
            // Non-.git/** working tree targets (gitignore-protected, .pi/**, etc.) still go
            // through checkBashFileTargets per plan P4 task 2.
            if (isWrite && gitPolicy === "allow") {
              if (!bashFileState) bashFileState = await getProtectState();
              const blockResult = await checkBashFileTargets(
                segment, bashFileState, stageConfig, meta, config, ctx, trackViolation, ui,
                bashAccess,
                whitelistMissMode, writeCollector, whitelistAllowGlobs,
                { skipGitDirTargets: true },
              );
              if (blockResult) return blockResult;
              // 225 Phase 0 (T6c): positive audit for the allowed git write.
              await recordAllowedGitWrite(meta, ctx.session, segment, currentStage);
              continue;
            }

            // Git read-only commands: pass through without file target check
            // (git status, git log, etc. don't write to working tree)
            continue;
          }

          // Non-git segment: check bash file-modification targets
          // Fix #1: pass allowGitLockFiles when gitPolicy="allow" so that
          // `rm -f .git/index.lock` self-rescue works in develop/fix stages.
          if (!bashFileState) bashFileState = await getProtectState();
          const blockResult = await checkBashFileTargets(
            segment, bashFileState, stageConfig, meta, config, ctx, trackViolation, ui,
            bashAccess,
            whitelistMissMode, writeCollector, whitelistAllowGlobs,
            { allowGitLockFiles: gitPolicy === "allow" },
          );
          if (blockResult) return blockResult;
        }

        // 218 Phase 2 (T2.3): ONE merged decision for every collected write
        // candidate of this bash call (protected first, F.3-2 priority).
        // A block here is surfaced verbatim; the decision layer notified when
        // its own policy blocked (no double notify at this call site).
        const collectedWrites: WriteCandidate[] = [...writeCollector.protectedBatch, ...writeCollector.miss];
        if (collectedWrites.length > 0) {
          const outcome = await applyCollectedWrites(collectedWrites, writeDecisionDeps);
          if (outcome.action === "block") {
            return { block: true, reason: outcome.reason };
          }
        }

        // Aggregate warnings (non-blocking, not counted as violations)
        if (warnings.length > 0) {
          const warnMsg = `[git-protect warn] ${warnings.join("; ")}`;
          ui.notify(ctx, warnMsg);
          await safeWriteAuditLog("git_protect_warn", { warnings: warnings.join("|"), command }, "warn");
        }
      }

      // 3. Freeze state check (unified via isFrozen)
      // Phase 2b (173) C3 fix: dormant with KEEP_PROTECTION skips frozen intercept
      if (isFrozen(meta) && !dormantKeepProtection) {
        const fs = getFlowState(meta);

        // Phase 2 (171) Q2-B + Phase 4 (172) G6a: aborted/blocked-state exemption for
        // read-only probe tools. pipeline_state and get_subagent_result are safe (no write
        // side effects) and enable self-rescue / state inspection in frozen states.
        // E22: Exemption only applies when flowState ∈ {blocked, aborted}; awaiting_human has no producer, no valid combination.
        if ((fs === "aborted" || fs === "blocked") && FROZEN_ABORT_EXEMPT_TOOLS.includes(toolName)) {
          // Throttled audit for frozen probe (same 60s window pattern as rejection)
          const probeThrottleKey = `frozen-probe:${meta.pipelineId}:${toolName}`;
          if (shouldEmitWithinWindow(probeThrottleKey, AUDIT_THROTTLE_WINDOW_MS)) {
            await safeWriteAuditLog("tool_allowed_frozen_probe", {
              pipelineId: meta.pipelineId,
              stage: meta.currentStage,
              tool: toolName,
              flowState: fs,
            });
          }
          // Allow the tool call (return undefined = no block)
          return undefined;
        }

        // 218 Phase 3 (T3.4, Q20-A / R7): read-only probes are re-allowed ONLY
        // while `blocked` — the process is alive, and a pipeline that cannot
        // `read` its own state cannot self-diagnose the freeze. `aborted`
        // keeps the full block (173 Q2-B: "wait for resume", not investigate).
        if (fs === "blocked" && FROZEN_BLOCKED_READONLY_TOOLS.includes(toolName)) {
          // Throttled audit (same 60s window pattern as the probe exemption).
          const readThrottleKey = `frozen-read:${meta.pipelineId}:${toolName}`;
          if (shouldEmitWithinWindow(readThrottleKey, AUDIT_THROTTLE_WINDOW_MS)) {
            await safeWriteAuditLog("frozen_read_allowed", {
              pipelineId: meta.pipelineId,
              stage: meta.currentStage,
              tool: toolName,
              flowState: fs,
            });
          }
          // Allow the read-only tool call (return undefined = no block)
          return undefined;
        }

        let reason: string;
        if (fs === "aborted") {
          // Phase 1 (171): use shared abort text function for consistency across
          // markPipelineAborted notify / tool-guard rejection / resume notify (3 points, 1 source)
          reason = formatAbortedNotifyText(meta.currentStage, meta.terminateReason ?? "session_quit", meta.requirementDoc);
        } else if (meta.currentStage === "awaiting_human") {
          reason = "Pipeline frozen. Contact the user to resume the pipeline";
        } else {
          reason = `Pipeline frozen: ${formatFrozenReason(meta)}. ${formatDecisionMenuHint()}`;
        }
        // Phase 3 (170) ③: throttle audit for frozen rejection (60s window per pipelineId+tool+flowState)
        // Prevents audit flooding when the agent repeatedly hits frozen state.
        // Phase 0 (171): attach sessionFile to distinguish main vs zombie-subagent rejection streams.
        const sm = ((ctx._ctx as unknown) as Record<string, unknown>)?.sessionManager as
          | { getSessionFile?: () => string } | undefined;
        const sessionFile = sm?.getSessionFile?.() ?? "";
        const throttleKey = `frozen:${meta.pipelineId}:${toolName}:${fs}`;
        if (shouldEmitWithinWindow(throttleKey, AUDIT_THROTTLE_WINDOW_MS)) {
          await safeWriteAuditLog("tool_rejected_frozen", {
            pipelineId: meta.pipelineId,
            stage: meta.currentStage,
            tool: toolName,
            flowState: fs,
            reason: formatFrozenReason(meta),
            ...(sessionFile ? { sessionFile } : {}),
          });
        }
        return {
          block: true,
          reason,
        };
      }

      // 3b. Phase 2 (170): Policy tool blocklist — opt-in per-stage guard.
      // When stageConfig.guard.blockedTools contains the current toolName,
      // block with a policy-specific reason. NOT counted as a violation
      // (does not contribute to circuit-breaker).
      const blockedTools = stageConfig.guard?.blockedTools;
      if (blockedTools && blockedTools.length > 0 && blockedTools.includes(toolName)) {
        await safeWriteAuditLog("tool_blocked_by_policy", {
          pipelineId: meta.pipelineId,
          stage: meta.currentStage,
          tool: toolName,
        });
        return {
          block: true,
          reason: `Tool '${toolName}' is blocked for answer collection in stage '${meta.currentStage}'. Relay questions and wait for answers in the requirement document.`,
        };
      }

      // 3c. Phase 2 / 175 (R2Q5A): Default-on evidence-based duplicate-spawn suppression.
      // Enable: stageConfig.guard?.suppressDuplicateSpawn ?? true (default true, explicit false disables).
      // Block conditions (ALL must hold):
      //   - Owner session (not child/clone — user sovereignty)
      //   - toolName in SPAWN_TOOL_NAMES
      //   - subagent_type matches resolveAgentMention(stage)
      //   - Evidence: (agentId AND probeAgentState=live) OR (reserved in-flight <60s)
      // → block with reason (NOT counted as violation).
      // Removed: 30min time-window heuristic (was unreliable without hard evidence).
      const guard = stageConfig.guard;
      const suppressEnabled = guard?.suppressDuplicateSpawn ?? true;
      if (suppressEnabled && SPAWN_TOOL_NAMES.includes(toolName)) {
        const subagentType = args.subagent_type as string | undefined;
        if (subagentType) {
          const expectedAgent = resolveAgentMention(config, meta.currentStage);
          if (expectedAgent && subagentType === expectedAgent) {
            // Domain restriction: only evaluate for owner sessions (detectSessionRole)
            const { isChild } = detectSessionRole(ctx);
            if (!isChild) {
              // Phase 2 / 179 (G3): scan ALL stage keys, not just currentStage.
              // A still-live same-agent child left over from a previous stage was
              // invisible to the single-key read (cross-stage blind spot).
              const hit = scanActiveSpawnEvidence(meta.activeSpawns, expectedAgent);
              if (hit) {
                const crossStageSuffix = hit.stage !== meta.currentStage ? `, stage: ${hit.stage}` : "";
                const suppressReason = `Stage executor '${expectedAgent}' is already running${hit.agentId ? ` (id ${hit.agentId})` : ""} [evidence: ${hit.basis}${crossStageSuffix}]. Await its result; do not spawn a duplicate.`;
                await safeWriteAuditLog("spawn_suppressed", {
                  pipelineId: meta.pipelineId,
                  stage: meta.currentStage,
                  tool: toolName,
                  subagentType,
                  agentId: hit.agentId ?? "",
                  basis: hit.basis,
                  evidenceStage: hit.stage,
                });
                return { block: true, reason: suppressReason };
              }
              // 218 P0 (T0.6): the 182 secondary name-probe was DELETED. It
              // depended on `manager.listRecords` which 0.22.0 never exposed —
              // a constant-null probe that made every manual twin invisible
              // (incident 20261028). The event ledger is now the ONLY same-
              // stage "already live" truth: manual/Agent-tool dispatches feed
              // `activeSpawns` via `subagents:started` (source:"event"), and
              // `scanActiveSpawnEvidence` above covers them.
            }
          }
        }
      }

      // 3f. 218 Q12-A+C: pendingSpawns[stage] is ownership — the plugin WILL dispatch
      // it at the end of this turn. Blocking here is not a violation.
      // 218: takeover stages are EXCLUDED — 3d rewrites the entry
      // (fresh requestedAt, no stall/authorization fields) and returns its own
      // reserved-evidence block, so authorizing here would be a lie to the user.
      // (F.1: this gate is INDEPENDENT of 3c's `suppressDuplicateSpawn` switch.)
      const takeoverStages = config.takeoverStages ?? ["clarify"];
      const spawnType = args.subagent_type as string | undefined;
      if (spawnType && SPAWN_TOOL_NAMES.includes(toolName)) {
        const queueAgent = resolveAgentMention(config, meta.currentStage);
        const { isChild: queueIsChild } = detectSessionRole(ctx);
        if (queueAgent && spawnType === queueAgent && !queueIsChild) {
          const queueVerdict: QueueGateDecision = takeoverStages.includes(meta.currentStage)
            ? { action: "pass" }
            : evaluateSpawnQueueOwnership(meta, meta.currentStage, spawnType);
          if (queueVerdict.action === "block") {
            await safeWriteAuditLog("spawn_queued_blocked", {
              pipelineId: meta.pipelineId, stage: meta.currentStage, tool: toolName,
              subagentType: spawnType,
              requestedAt: String(queueVerdict.entry.requestedAt),
              ageMs: String(Date.now() - queueVerdict.entry.requestedAt),
            });
            deliverOwnerWakeOnce(ctx.session, meta,
              `The ${meta.currentStage} executor is already queued by the plugin; it will be dispatched automatically at the end of this turn. Do not spawn it manually.`,
              "queued_block");
            return { block: true, reason:
              `Plugin queue owns the ${meta.currentStage} executor: it is already queued and will be dispatched automatically at the end of this turn. Do not spawn a duplicate; only after a pending_spawn_stalled event may you dispatch it once.` };
          }
          if (queueVerdict.action === "authorize") {
            // Pessimistic consumption: the gate cannot observe dispatch success.
            // 218: re-read the CURRENT table (3d does the same at its entry) —
            // `meta` is the hook-entry snapshot and `updateMeta` merges the
            // TOP-LEVEL key only, so writing `{...meta.pendingSpawns}` would
            // erase an entry another session enqueued during this hook.
            const latest = (ctx.session.getMeta() as SessionMeta | undefined) ?? meta;
            ctx.session.updateMeta({ pendingSpawns: { ...(latest.pendingSpawns ?? {}),
              [meta.currentStage]: { ...queueVerdict.entry, dispatchConsumedAt: Date.now() } } });
            await safeWriteAuditLog("spawn_queue_authorization_consumed", {
              pipelineId: meta.pipelineId, stage: meta.currentStage, subagentType: spawnType,
              stalledAt: String(queueVerdict.entry.stalledAt ?? ""),
            });
            // Visible fallback: a failed manual dispatch will not be retried by the plugin.
            // 218: this notify is only reachable when every gate above the
            // dispatch PASSED (3c no live twin, 3f authorize, 3d skipped, 3e N/A) —
            // it must never be shown on a path that still blocks.
            ctx.ui?.notify?.(
              `One-shot manual dispatch authorized for stage "${meta.currentStage}". ` +
              `If it fails, run /pipeline-resume to re-dispatch.`,
            );
          }
        }
      }

      // 3d. Phase 4 / 177 (D7): plugin-owned spawn takeover.
      // Four conditions (ALL must hold):
      //   - owner session (child sessions never spawn in place)
      //   - currentStage ∈ config.takeoverStages (default: ["clarify"])
      //   - toolName ∈ SPAWN_TOOL_NAMES (Agent)
      //   - subagent_type === resolveAgentMention(config, stage)
      // On hit: write reserved evidence FIRST (side effect ①), then block and
      // route the spawn to the owner via pendingSpawns. NOT a violation (②).
      // 218 T1.2: `takeoverStages` is hoisted to the 3f block above (shared).
      if (SPAWN_TOOL_NAMES.includes(toolName) && takeoverStages.includes(meta.currentStage)) {
        const takeoverSubagentType = args.subagent_type as string | undefined;
        if (takeoverSubagentType) {
          const takeoverAgent = resolveAgentMention(config, meta.currentStage);
          if (takeoverAgent && takeoverSubagentType === takeoverAgent) {
            const { isChild: takeoverIsChild } = detectSessionRole(ctx);
            if (!takeoverIsChild) {
              const reservedId = `takeover-${meta.currentStage}-${Date.now()}`;
              const latest = ctx.session.getMeta() as SessionMeta;
              // Side effect ①: reserve evidence BEFORE returning block so an
              // immediate model retry is caught by the 3c duplicate-spawn guard.
              ctx.session.updateMeta({
                activeSpawns: {
                  ...(latest.activeSpawns ?? {}),
                  [meta.currentStage]: {
                    agentName: takeoverAgent,
                    agentId: reservedId,
                    startedAt: Date.now(),
                    reserved: true,
                  },
                },
                pendingSpawns: {
                  ...(latest.pendingSpawns ?? {}),
                  [meta.currentStage]: {
                    agentName: takeoverAgent,
                    requestedAt: Date.now(),
                    attempts: latest.pendingSpawns?.[meta.currentStage]?.attempts ?? 0,
                  },
                },
              });
              await safeWriteAuditLog("spawn_takeover_blocked", {
                pipelineId: meta.pipelineId,
                stage: meta.currentStage,
                tool: toolName,
                subagentType: takeoverSubagentType,
                reservedId,
              });
              // Side effect ②: takeover block is NOT counted as a violation.
              return {
                block: true,
                reason: `Plugin-owned spawn: the ${meta.currentStage} executor (id ${reservedId}) has been queued; await its result. Direct Agent/task calls are rewritten to the plugin spawn path.`,
              };
            }
          }
        }
      }

      // 3e. Phase 4 / 179 (G6): out-of-stage spawn block.
      // Spawning another stage's executor directly (e.g. develop during plan) is
      // blocked and routed to the normal confirm-gate progression. Owner-only;
      // NOT counted as a violation. The current-stage executor is handled by
      // 3c/3d above, which short-circuit first.
      // Legitimate manual progression exception (review→fix only): spawning
      // the fix executor during the review stage is allowed — this is a normal
      // human workflow after a failed review. All other cross-stage spawns
      // (including plan→develop) are blocked per Plan Phase 4 task 3 / G6.
      if (SPAWN_TOOL_NAMES.includes(toolName)) {
        const outOfStageType = args.subagent_type as string | undefined;
        if (outOfStageType) {
          const { isChild: oosIsChild } = detectSessionRole(ctx);
          if (!oosIsChild) {
            const currentAgent = resolveAgentMention(config, meta.currentStage);
            if (outOfStageType !== currentAgent) {
              let matchedStage: PipelineStage | null = null;
              for (const stageName of Object.keys(config.stages) as PipelineStage[]) {
                if (stageName === meta.currentStage) continue;
                if (!config.stages[stageName]?.agentPath) continue;
                if (resolveAgentMention(config, stageName) === outOfStageType) {
                  matchedStage = stageName;
                  break;
                }
              }
              if (matchedStage && isLegitimateManualProgression(meta.currentStage, matchedStage)) {
                // review→fix is a legitimate manual progression path — allow
                // the spawn. All other cross-stage spawns (e.g. plan→develop)
                // are blocked per Plan Phase 4 task 3 / G6.
                await safeWriteAuditLog("out_of_stage_spawn_allowed_review_fix", {
                  pipelineId: meta.pipelineId,
                  stage: meta.currentStage,
                  tool: toolName,
                  subagentType: outOfStageType,
                  targetStage: matchedStage,
                });
              } else if (matchedStage) {
                await safeWriteAuditLog("out_of_stage_spawn_blocked", {
                  pipelineId: meta.pipelineId,
                  stage: meta.currentStage,
                  tool: toolName,
                  subagentType: outOfStageType,
                  targetStage: matchedStage,
                });
                return {
                  block: true,
                  reason:
                    `Current stage is "${meta.currentStage}"; spawning the "${matchedStage}" executor ("${outOfStageType}") directly is not allowed. ` +
                    `Advance through the confirm gate (or exit/override) so the pipeline routes it correctly.`,
                };
              }
            }
          }
        }
      }

      // 4. File write protection for write/edit tools
      if (toolName === "write" || toolName === "edit") {
        // 193 Phase 3 (task 8): a PENDING design-review human decision makes
        // the session READ-ONLY — refuse mutating tools at the OPENING of the
        // permission chain (before any whitelist/scope "opening"), while the
        // corrective window of an INVALID running report (phase still
        // running) and every non-design-review flow keep working normally.
        const pendingReason = designReviewPendingWriteBlockReason(meta);
        if (pendingReason) {
          await trackViolation({
            type: "write_protected",
            tool: toolName,
            detail: pendingReason,
            suggestion: "Resolve the pending human decision via /pipeline-resume (owner session) first.",
          }, "dynamic_write_scope");
          ui.notify(ctx, pendingReason);
          return { block: true, reason: pendingReason };
        }

        const filePath = (args.file_path || args.path) as string;
        // Resolve relative paths against projectRoot to avoid cwd dependency (Problem 11)
        const absPath = path.isAbsolute(filePath)
          ? path.normalize(filePath)
          : path.resolve(config.projectRoot, filePath);
        const relPath = toProjectRelative(config.projectRoot, absPath);

        // Phase 4 (191): Design-review dynamic write scope enforcement.
        // 194 Phase 3 (C4, task 1): ONE lifecycle decision ordered runtime
        // identity → dynamic scope → the original stage/global protect chain.
        // `finished` releases writes ONLY on the trusted handoff receipt,
        // and even then the cycle's plan/report/receipt documents stay
        // read-only; a stale or unverifiable closed-loop child never
        // inherits the current operation's permissions. The decision runs
        // BEFORE the in/out-of-root split so a refused lifecycle cannot be
        // dodged with an absolute path.
        const { isChild } = detectSessionRole(ctx);
        const lifecycleAccess = resolveLifecycleWriteAccess(
          meta,
          collectLifecycleEvidence(ctx, meta, isChild),
          config,
        );
        const writePolicy = lifecycleAccess.policy;
        const drState = meta.designReview;

        // blocked/readonly lifecycle: refuse every IN-ROOT write attempt,
        // fail closed, before any whitelist/session-allowance opening can
        // pass. 235 D11: out-of-root targets fall through to the same
        // governed outside-root branch the in-root path uses below, so
        // `write /tmp/x.ts` and `bash … /tmp/x.ts` reach one verdict.
        if (writePolicy.mode === "blocked" || writePolicy.mode === "readonly") {
          if (relPath !== null) {
            const reason =
              `FORBIDDEN: Path '${relPath}' is refused by the design-review lifecycle ` +
              `(${writePolicy.reason ?? writePolicy.mode}). Writable now: ${describeWriteScope(writePolicy)}`;
            await trackViolation({
              type: "write_protected",
              tool: toolName,
              detail: reason,
              suggestion: "Resolve the lifecycle state via the owner (decision / recovery) first.",
            }, "dynamic_write_scope");
            ui.notify(ctx, reason);
            return { block: true, reason };
          }
        }

        // 218 Phase 2 (T2.6): the merged-decision inputs are needed by BOTH
        // branches of the in/out-of-root split. deny mode collects nothing and
        // keeps the pre-218 flow byte-for-byte (global constraint 8).
        const whitelistMissMode = resolveWhitelistMissMode(config, meta.currentStage);
        // 219 Phase 0 (H1): resolve once per write/edit call for the exemption.
        const whitelistAllowGlobs = resolveWhitelistAllowGlobs(config);
        const writeDecisionDeps: ApplyWriteDecisionDeps = {
          ctx,
          config,
          meta,
          stage: meta.currentStage,
          mode: whitelistMissMode,
          trackViolation,
          notify: (msg: string) => ui.notify(ctx, msg),
          formatProtectedReason: (c: { path: string }) =>
            `FORBIDDEN: Cannot modify protected path '${c.path}'.`,
        };
        const sessionPaths = meta.sessionAllowedWritePaths || [];

        if (relPath) {
          const state = await getProtectState();

          // scoped lifecycle: the EXACT writable list (shared with the prompt),
          // checked against BOTH the lexical source and the symlink-resolved
          // real target. ordinary + finishedRelease: the cycle's own documents
          // are closed; everything else falls through to the original chain.
          if (
            (writePolicy.mode === "scoped" && drState && drState.operation)
            || (writePolicy.mode === "ordinary" && writePolicy.finishedRelease && drState)
          ) {
            // 192 Phase 4 (F07): canonical resolution covering parent dirs of
            // not-yet-existing files; a resolution error BLOCKS (fail-closed).
            const strictRes = await resolveSymlinkPathStrict(absPath);
            if (!strictRes.ok) {
              const reason = `FORBIDDEN: cannot canonicalize '${relPath}' (${strictRes.reason}); refusing to guess scope from a lexical path.`;
              await trackViolation({
                type: "write_protected",
                tool: toolName,
                detail: reason,
                suggestion: "Resolve or remove the broken/looping symlink before writing.",
              }, "dynamic_write_scope");
              ui.notify(ctx, reason);
              return { block: true, reason };
            }
            const resolvedAbsPath = strictRes.resolved;
            const resolvedRelPath = toProjectRelative(config.projectRoot, resolvedAbsPath);

            if (writePolicy.mode === "scoped") {
              // 192 fix (issue 4, plan Phase 4 task 9): verify SOURCE and REAL
              // TARGET both against the dynamic scope. A link that resolves
              // OUTSIDE the project root (resolvedRelPath === null) is
              // out-of-scope — fail closed, never fall back to the lexical path.
              // 235 D9: the enforced predicate is the write DOMAIN (in-root
              // minus codeDeny); deliverables are identity, not a whitelist.
              const sourceInScope = isPathWithinWriteDomain(writePolicy, config.projectRoot, absPath);
              const realTargetInScope: WriteDomainVerdict = resolvedRelPath !== null
                ? isPathWithinWriteDomain(writePolicy, config.projectRoot, resolvedAbsPath)
                : { allowed: false, reason: "outside_root" };

              if (!sourceInScope.allowed || !realTargetInScope.allowed) {
                const verdict = !sourceInScope.allowed ? sourceInScope : realTargetInScope;
                const operationKind = writePolicy.operationKind ?? drState.operation?.kind ?? "design-review";
                const reason = describeWriteRefusal(writePolicy, {
                  reason: verdict.allowed ? "not_scoped" : verdict.reason,
                  hit: verdict.allowed ? undefined : ("hit" in verdict ? verdict.hit : undefined),
                  priorRejections: groupViolationsByGuardSource(meta.violations ?? []).dynamic_write_scope,
                  nextStep: "write the deliverables named in the scope, or any project path outside the code write-deny set (allowedReadOnlyPaths); scratch files go under the allowed outside roots (protect.allowOutsideRoot)",
                });
                await trackViolation({
                  type: "write_protected",
                  tool: toolName,
                  detail: reason,
                  suggestion: `Design-review scope: operation=${operationKind}, phase=${drState.phase}.`,
                }, "dynamic_write_scope");
                ui.notify(ctx, reason);
                return { block: true, reason };
              }
            } else {
              // finished release: the cycle's documents stay read-only. The
              // check runs BEFORE the session allowance bypass below, so
              // sessionAllowedWritePaths can never reopen a closed artifact.
              const artifactHit =
                isFinishedReleaseProtectedPath(config.projectRoot, absPath, drState)
                || isFinishedReleaseProtectedPath(config.projectRoot, resolvedAbsPath, drState);
              if (artifactHit) {
                const reason = `FORBIDDEN: Path '${relPath}' belongs to the finished design-review cycle (plan, review report or update receipt) and stays read-only. ` +
                  `Writable now: ${describeWriteScope(writePolicy)}`;
                await trackViolation({
                  type: "write_protected",
                  tool: toolName,
                  detail: reason,
                  suggestion: "The design-review cycle is finished; its documents are closed. Write the develop deliverables instead.",
                }, "dynamic_write_scope");
                ui.notify(ctx, reason);
                return { block: true, reason };
              }
            }
          }

          // Session-level file allowance: bypasses whitelist + global chain entirely.
          // Pre-evaluated once so downstream branches can skip redundant checks.
          const sessionAllowed = sessionPaths.includes(relPath);

          if (!sessionAllowed) {
            // 195 Phase 1: Get stage deliverable exemptions for read-only path checks.
            // 222 Phase 2: the exemption path follows the CONFIGURED design directory.
            const exemptedPaths = getStageDeliverableExemptions(
              meta,
              meta.currentStage,
              docsDirsOf(config).designDir,
            );
            
            // Stage-level write whitelist check (with read-only path priority)
            // 235 D8/R3-1(c): inject the same-bucket count for the refusal copy
      const stageCheck = checkStageWriteBlock(relPath, stageConfig.allowedWritePaths, meta.currentStage, state, stageConfig.allowedReadOnlyPaths, exemptedPaths, whitelistMissMode, whitelistAllowGlobs, designDir, groupViolationsByGuardSource(meta.violations ?? []).read_only_path);
            // 219 Phase 0 (H1): throttled audit when `whitelistAllow` exempted this target
            if (stageCheck.status === "allow-whitelist" && stageCheck.whitelistAllowExempt) {
              await auditWhitelistAllowExempt(relPath, meta.currentStage, meta.pipelineId);
            }

            // 195 Phase 1: Audit log when path is exempted from read-only check
            if (stageCheck.exempted) {
              await safeWriteAuditLog(
                "readonly_exempt_applied",
                {
                  stage: meta.currentStage,
                  relPath,
                  tool: toolName,
                },
                "info"
              );
            }

            // 218 Phase 2 (T2.3): merged decision routing for the single
            // candidate. deny mode / read-only / untagged keep the pre-218
            // chain byte-for-byte (global constraint 8). A routed PASS falls
            // through to hash recording exactly like the pre-218 ask-allow.
            if (
              stageCheck.status === "block" &&
              whitelistMissMode !== "deny" &&
              (stageCheck.kind === "protected" || stageCheck.kind === "whitelist_miss")
            ) {
              const candidateSource = toolName === "edit" ? "edit" : "write";
              // F.2: protection never relaxes — a whitelist miss onto a
              // protected (hardcoded / gitignore) path is PROTECTED.
              const isProtectedTarget =
                stageCheck.kind === "protected" || isPathProtectedForModify(relPath, state);
              if (isProtectedTarget) {
                const protectionType = isHardcodedProtected(relPath, state.hardcoded) ? "hardcoded" : "gitignore";
                // Child + protected is never delegated (D3/R9b): immediate
                // hard block for ANY protect.ask value.
                const childBlock = await childHardBlockForProtectedPath(
                  isChild, relPath, protectionType, state, toolName, trackViolation, ui, ctx, designDir,
                );
                if (childBlock) return childBlock;
                // 219 Phase 0 (B1): policy from the fine-grained key, falling back to protect.ask
                if (resolveProtectedPathPolicy(config) === "ask") {
                  const outcome = await applyCollectedWrites(
                    [{
                      path: relPath,
                      category: "protected",
                      source: candidateSource,
                      pathClass: inRootPathClass(relPath),
                      reason: stageCheck.reason,
                    }],
                    writeDecisionDeps,
                  );
                  if (outcome.action === "block") return { block: true, reason: outcome.reason };
                  // pass (HEAD askProtectDecision allowed) → fall through.
                } else {
                  // Owner without the protected-ask channel: HEAD hard block verbatim.
                  await trackViolation({
                    type: "write_protected", tool: toolName, detail: stageCheck.reason,
                    suggestion: `Stage whitelist: [${(stageConfig.allowedWritePaths || []).join(", ")}].`,
                  }, "read_only_path");
                  ui.notify(ctx, stageCheck.reason);
                  return { block: true, reason: stageCheck.reason };
                }
              } else {
                const outcome = await applyCollectedWrites(
                  [{
                    path: relPath,
                    category: "whitelist_miss",
                    source: candidateSource,
                    pathClass: inRootPathClass(relPath),
                  }],
                  writeDecisionDeps,
                );
                if (outcome.action === "block") return { block: true, reason: outcome.reason };
                // pass (allow mode / approved ask) → fall through to hash recording.
              }
            } else if (stageCheck.status === "block") {
              // Phase 1 (190) Fix-A: child sessions hard-block immediately on protected paths
              // without entering askProtectDecision (prevents dismissCount accumulation on child)
              // 219 Phase 0 (B1): policy from the fine-grained key, falling back to protect.ask
              if (resolveProtectedPathPolicy(config) === "ask" && isPathProtectedForModify(relPath, state)) {
                // Determine protection type for appropriate error message
                const protectionType = isHardcodedProtected(relPath, state.hardcoded) ? "hardcoded" : "gitignore";
                const childBlock = await childHardBlockForProtectedPath(
                  isChild, relPath, protectionType, state, toolName, trackViolation, ui, ctx, designDir,
                );
                if (childBlock) return childBlock;
                
                const outcome = await askProtectDecision(ctx, meta, relPath, config);
                if (outcome.decision === "block") {
                  // Phase 4 (173) C11: dismissed action does NOT count as violation
                  if (outcome.action !== "dismissed") {
                    await trackViolation({
                      type: "write_protected",
                      tool: toolName,
                      detail: stageCheck.reason,
                      suggestion: `Stage whitelist: [${(stageConfig.allowedWritePaths || []).join(", ")}].`,
                    }, "read_only_path");
                  }
                  ui.notify(ctx, stageCheck.reason);
                  return { block: true, reason: stageCheck.reason };
                }
                // "allow" → fall through to hash recording
              } else {
                // ask=false or non-protected path: keep original whitelist block behavior
                await trackViolation({
                  type: "write_protected",
                  tool: toolName,
                  detail: stageCheck.reason,
                  suggestion: `Stage whitelist: [${(stageConfig.allowedWritePaths || []).join(", ")}].`,
                }, "read_only_path");
                ui.notify(ctx, stageCheck.reason);
                return { block: true, reason: stageCheck.reason };
              }
            } else if (stageCheck.status !== "allow-whitelist") {
              // "continue" → global protection chain (hardcoded + allow + gitignore)
              // Hardcoded protection (allow cannot exempt)
              if (isHardcodedProtected(relPath, state.hardcoded)) {
                // 219 Phase 0 (B1): policy from the fine-grained key, falling back to protect.ask
                if (resolveProtectedPathPolicy(config) === "ask") {
                  // Phase 1 (190) Fix-A: child sessions hard-block immediately
                  // without entering askProtectDecision (prevents dismissCount accumulation on child)
                  const childBlock = await childHardBlockForProtectedPath(
                    isChild, relPath, "hardcoded", state, toolName, trackViolation, ui, ctx, designDir,
                  );
                  if (childBlock) return childBlock;
                  
                  const outcome = await askProtectDecision(ctx, meta, relPath, config);
                  if (outcome.decision === "block") {
                    const reason = buildHardcodedForbiddenReason(relPath, state.hardcoded, designDir);
                    // Phase 4 (173) C11: dismissed action does NOT count as violation
                    if (outcome.action !== "dismissed") {
                      await trackViolation({
                        type: "write_protected",
                        tool: toolName,
                        detail: reason,
                        suggestion: `Hardcoded protected: ${state.hardcoded.join(", ")}.`,
                      }, "git_policy");
                    }
                    ui.notify(ctx, reason);
                    return { block: true, reason };
                  }
                  // "allow" → proceed with hash recording
                } else {
                  const reason = buildHardcodedForbiddenReason(relPath, state.hardcoded, designDir);
                  await trackViolation({
                    type: "write_protected",
                    tool: toolName,
                    detail: reason,
                    suggestion: `Hardcoded protected: ${state.hardcoded.join(", ")}.`,
                  }, "git_policy");
                  ui.notify(ctx, reason);
                  return { block: true, reason };
                }
              } else {
                // Allow exemption check (only for gitignore protection)
                if (isPathAllowed(relPath, state.allow)) {
                  // Allowed - proceed with hash recording
                } else if (isGitignoreModifyProtected(relPath, state)) {
                  // 235 D4 (DR-2-1): the gitignore MODIFY layer is the SINGLE
                  // predicate `isGitignoreModifyProtected` — the same one the
                  // bash chain (`isPathProtectedForModify`) consults. When
                  // `protect.gitignoreModify === "allow"` this layer is inert,
                  // so reaching here means the path IS refused under the
                  // current config.
                  // 219 Phase 0 (B1): policy from the fine-grained key, falling back to protect.ask
                  if (resolveProtectedPathPolicy(config) === "ask") {
                    // Phase 1 (190) Fix-A extension: child sessions hard-block on gitignore paths
                    const childBlock = await childHardBlockForProtectedPath(
                      isChild, relPath, "gitignore", state, toolName, trackViolation, ui, ctx, designDir,
                    );
                    if (childBlock) return childBlock;
                    
                    const outcome = await askProtectDecision(ctx, meta, relPath, config);
                    if (outcome.decision === "block") {
                      const reason = `FORBIDDEN: Cannot modify protected path '${relPath}' (gitignore protected).`;
                      // Phase 4 (173) C11: dismissed action does NOT count as violation
                      if (outcome.action !== "dismissed") {
                        await trackViolation({
                          type: "write_protected",
                          tool: toolName,
                          detail: reason,
                          suggestion: `Gitignore protected. Use protect.allow to exempt specific paths.`,
                        }, "git_policy");
                      }
                      ui.notify(ctx, reason);
                      return { block: true, reason };
                    }
                    // "allow" → proceed with hash recording
                  } else {
                    const reason = `FORBIDDEN: Cannot modify protected path '${relPath}' (gitignore protected).`;
                    await trackViolation({
                      type: "write_protected",
                      tool: toolName,
                      detail: reason,
                      suggestion: `Gitignore protected. Use protect.allow to exempt specific paths.`,
                    }, "git_policy");
                    ui.notify(ctx, reason);
                    return { block: true, reason };
                  }
                } else if (isGitignoreModifyAllowedGrant(state, relPath)) {
                  // 235 D4: the gitignore layer WOULD have refused this path
                  // (not allow-listed, not hardcoded) and `gitignoreModify:
                  // "allow"` let it through — leave the throttled trace.
                  await auditGitignoreModifyAllowed(relPath, meta.currentStage, meta.pipelineId);
                }
              }
            }
            // 235 D4: the allow-whitelist grant also leaves a trace when the
            // gitignore layer is inert (`gitignoreModify === "allow"`).
            if (stageCheck.status === "allow-whitelist" && isGitignoreModifyAllowedGrant(state, relPath)) {
              await auditGitignoreModifyAllowed(relPath, meta.currentStage, meta.pipelineId);
            }
            // "allow-whitelist" → fall through to hash recording (gitignore exemption implicit)
          }

          // 235 D10 (ii-a): the write/edit call reached the hash-recording
          // stage, i.e. it was GRANTED — record the in-root target in the
          // operation ledger. A dropped record is audited inside the recorder;
          // it never re-blocks an already-granted write.
          if (writePolicy.mode === "scoped" && drState?.operation) {
            await recordScopedWrites(ctx.session, drState.operation.operationId, [relPath]);
          }
        } else {
          // Path outside project root
          // 194 Phase 3 (C4, task 1): a finished cycle's PINNED documents stay
          // read-only even when addressed as absolute out-of-root targets
          // (exact canonical match only — no directory grants).
          if (
            writePolicy.finishedRelease
            && drState
            && isFinishedReleaseProtectedPath(config.projectRoot, absPath, drState)
          ) {
            const reason = `FORBIDDEN: Path '${absPath}' is a document of the finished design-review cycle and stays read-only. ` +
              `Writable now: ${describeWriteScope(writePolicy)}`;
            await trackViolation({
              type: "write_protected",
              tool: toolName,
              detail: reason,
              suggestion: "The design-review cycle is finished; its documents are closed.",
            }, "dynamic_write_scope");
            ui.notify(ctx, reason);
            return { block: true, reason };
          }
          // 235 DR-2-3/DR-3-1: governance is `isOutsideRootGoverned` — a
          // whitelist stage OR a post-D5 full-mode read-only stage
          // (develop/fix stay legacy).
          const outsideRootGoverned = isOutsideRootGoverned(meta.currentStage, stageConfig);
          // 218 Phase 2 (T2.6): bash parity — a session-level Allow recorded
          // the ABSOLUTE path of out-of-root candidates; honour it here.
          const outOfRootSessionAllowed = sessionPaths.includes(absPath);
          if (outsideRootGoverned && !outOfRootSessionAllowed) {
            // 234 (6-A/7-A): ONLY governed domains (read-only stages + auto
            // jobs) consult the allowed outside roots here — legacy full mode
            // (develop/fix) never enters this branch, never resolves the
            // roots and never writes a `scratch_*` audit (E2). The
            // finished-release guard above already returned for pinned documents.
            const scratch = matchAllowedOutsideRoot(allowRootsOrEmpty(config), absPath);
            if (scratch.allowed) {
              await auditScratchWriteAllowed(absPath, meta.currentStage, meta.pipelineId, scratch.root);
            } else {
              // ── pre-234 whitelist-miss decision body (deny/ask + merged
              // write decision), byte-identical, only re-indented ──
              // 218 Phase 2 (T2.6, Q24-B): an out-of-root miss joins the ONE
              // merged per-call write decision with the coarse "@outside"
              // breaker class. deny mode keeps the pre-218 askCommandDecision +
              // hard-block flow byte-for-byte (global constraint 8).
              if (whitelistMissMode !== "deny") {
                const candidateSource = toolName === "edit" ? "edit" : "write";
                const outcome = await applyCollectedWrites(
                  [{
                    path: absPath,
                    category: "whitelist_miss",
                    source: candidateSource,
                    pathClass: OUTSIDE_PATH_CLASS,
                  }],
                  writeDecisionDeps,
                );
                if (outcome.action === "block") return { block: true, reason: outcome.reason };
                // pass (allow mode / approved ask) → fall through to hash recording.
              } else if (config.protect?.ask) {
                // G5 (188): when protect.ask is enabled, prompt the user before blocking
                const outcome = await askCommandDecision(ctx, meta, absPath, config);
                if (outcome.decision === "allow") {
                  // User allowed — skip the block, fall through to hash recording
                } else {
                  // 234 (R1): the FORBIDDEN copy carries the allowed-roots summary.
                  const reason = `FORBIDDEN: Target '${absPath}' is outside project root and not allowed by '${meta.currentStage}' stage whitelist (${describeAllowedRootsForReason(config)}).`;
                  await trackViolation({
                    type: "write_protected",
                    tool: toolName,
                    detail: reason,
                    suggestion: `Stage whitelist: [${(stageConfig.allowedWritePaths || []).join(", ")}].`,
                  }, "read_only_path");
                  ui.notify(ctx, reason);
                  return { block: true, reason };
                }
              } else {
                // 234 (R1): the FORBIDDEN copy carries the allowed-roots summary.
                const reason = `FORBIDDEN: Target '${absPath}' is outside project root and not allowed by '${meta.currentStage}' stage whitelist (${describeAllowedRootsForReason(config)}).`;
                await trackViolation({
                  type: "write_protected",
                  tool: toolName,
                  detail: reason,
                  suggestion: `Stage whitelist: [${(stageConfig.allowedWritePaths || []).join(", ")}].`,
                }, "read_only_path");
                ui.notify(ctx, reason);
                return { block: true, reason };
              }
            }
          }
          // Full mode: out-of-project paths bypass global chain (legacy behavior)
        }

        // Record oldHash for diff archiving in loop-breaker
        const hash = await getFileHash(filePath);
        (ctx.toolCall as Record<string, unknown>).oldHash = hash;
      }

      return undefined;
    },
  };
}

// Re-exported from the centralized auditLog module for backward compatibility.
export { getDateAuditFileName } from "../utils/auditLog";
