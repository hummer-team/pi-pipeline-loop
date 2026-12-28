/**
 * @module types
 * Project-agnostic type definitions for the pi pipeline loop plugin.
 * These types define the stage-based orchestration model, session metadata,
 * and configuration interfaces that projects use to customize their pipeline.
 */

import type { ExtensionAPI, BeforeAgentStartEventResult, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
export type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { RuntimeCtx } from "./core/runtime-ctx";
// 193 Phase 1: design-review decision payloads are defined in the domain
// module (import-free); types.ts only bridges them into persisted shapes.
import type {
  SmartPlanRevisionDecision,
  HumanDecision,
  DesignReviewApprovalBasis,
  DesignReviewRecheckMarker,
} from "./core/design-review/decision-types";
// 194 Phase 0 (C1/C3/C5): update-receipt descriptor and bounded executor
// identity payloads live in their own modules; types.ts only bridges them
// into the persisted meta shapes (explicit re-exports, no implementation).
import type { StandaloneUpdateArtifact } from "./core/design-review/update-artifact";
import type { StageExecutorRun } from "./core/stage-executor/contracts";
// 267 Phase 0: declarative quality gate configuration shape (parsed by core/quality/config).
import type { QualityConfig } from "./core/quality/types";
export type {
  StandaloneUpdateArtifact,
} from "./core/design-review/update-artifact";
export type {
  StageExecutorBinding,
  StageExecutorRun,
  StageExecutorStatus,
  StageExecutorRecovery,
  StageExecutorStage,
  StageCompletionDeclaration,
  StageDeclarationRequester,
  StageOwnerConsumption,
  StageOwnerConsumptionState,
  StageExecutorExpectation,
} from "./core/stage-executor/contracts";
export type {
  SmartPlanRevisionAction,
  SmartPlanRevisionDecision,
  HumanDecision,
  HumanDecisionChoice,
  HumanDecisionReviewIdentity,
  HumanDecisionIssue,
  HumanDecisionRecordBase,
  DesignReviewApprovalBasis,
  DesignReviewActorRole,
  DesignReviewActorEvidence,
  DesignReviewActorInput,
  DesignReviewInteractionSource,
  DesignReviewRecheckMarker,
} from "./core/design-review/decision-types";

/**
 * Local structural equivalent of the SDK's ToolResultEventResult.
 * Defined locally because the SDK (v0.84.3) does not re-export this type
 * from its main entry point. The shape matches `dist/core/extensions/types.d.ts`.
 * When the SDK adds it to the public exports, this alias can be replaced by
 * a direct `import type`.
 */
export interface ToolResultEventResult {
  /** Replacement content for the tool result message */
  content?: unknown[];
  /** Replacement details for the tool result */
  details?: unknown;
  /** Override the error flag */
  isError?: boolean;
}

// ─── Audit Log Types ──────────────────────────────────────────────────────────

/**
 * Audit log severity levels.
 * - "info": Default level, no prefix in log line (backward compatible)
 * - "warn": Adds [WARN] prefix, used for auto_verify_fail and loop_break_fatal
 * - "error": Adds [ERROR] prefix, used for real-error catch blocks
 */
export type AuditLogLevel = "info" | "warn" | "error";

/**
 * Function signature for injecting audit logging into verifiers.
 * Used by Phase 1 to propagate error-level logging through the verifier chain.
 */
export type AuditLogFn = (
  stage: string,
  message?: Record<string, string>,
  level?: AuditLogLevel,
) => Promise<void>;

// ─── Execution Function Type (DI) ────────────────────────────────────────────

/**
 * Optional execution controls for {@link ExecFn}. Backward-compatible:
 * existing 3-argument callers omit it entirely.
 */
export interface ExecOptions {
  /** Kill the child process after this many milliseconds */
  timeoutMs?: number;
  /** External cancellation signal */
  signal?: AbortSignal;
}

/**
 * Dependency-injected shell execution function.
 * Wraps pi.exec() so verifiers never call child_process directly.
 *
 * @param cmd - The command to execute (e.g., "git", "npm")
 * @param args - Arguments array (e.g., ["log", "-1"])
 * @param cwd - Working directory for the command
 * @param opts - Optional timeout/cancellation controls
 * @returns Object with stdout, stderr, exit code, and optional killed flag
 */
export type ExecFn = (
  cmd: string,
  args: string[],
  cwd: string,
  opts?: ExecOptions
) => Promise<{ stdout: string; stderr: string; code: number; killed?: boolean }>;

// ─── Start Stage Mode ─────────────────────────────────────────────────────────

/**
 * Startup behavior mode for /pipeline-start command.
 * - "auto": Zero-interaction default (backward compatible with 142).
 *   Fresh → clarify; aborted → resume/new matrix unchanged.
 * - "confirm": Lightweight confirmation on resume. Resumable aborted
 *   pipelines prompt "Resume at {stage}? [Y/n]" before proceeding.
 * - "ask": Interactive TUI menu with new/resume/spec/cancel options.
 *   Supports jumping to a specific stage (spec mode).
 * Default: "auto" (backward compatible).
 */
export type StartStageMode = "auto" | "confirm" | "ask";

// ─── Pipeline Stages ─────────────────────────────────────────────────────────

/**
 * Union type of all pipeline stages.
 * Each stage represents a distinct phase in the agent's workflow loop.
 * 8-stage state machine: clarify → plan → [design-review →] develop → review → fix → completed
 * (awaiting_human is a fallback only, not in normal nextStage chain)
 * (design-review is optional, inserted between plan and develop when configured)
 */
export type PipelineStage =
  | "clarify"
  | "plan"
  | "design-review"
  | "develop"
  | "review"
  | "fix"
  | "awaiting_human"
  | "completed";

// ─── Stage Configuration ─────────────────────────────────────────────────────

/**
 * Verification configuration for a stage.  When `require` is true the
 * auto-verifier runs after the agent settles and may auto-advance.
 */
export interface VerifyConfig {
  /** Whether verification is required for this stage (default true) */
  require?: boolean;

  /** Path to the verify file (YAML frontmatter rules + Markdown body prompt) */
  verifyFile?: string;

  /**
   * Verification trigger mode (default "hook").
   * - "hook": auto-verification runs in agent_settled hook (existing behavior)
   * - "tool": agent calls pipeline_verify tool explicitly; agent_settled skips verification
   */
  mode?: "hook" | "tool";

  /**
   * Skip re-execution of requiredCommands when the model has already successfully
   * executed the same command via tool calls during the current stage.
   * Matching is based on tool call records (not textual claims), and invalidated
   * by write/edit operations after the matching call. Audit only when skipped.
   * Default: false.
   */
  selfVerifySkip?: boolean;

  /**
   * Interactive completion marker text (221 Phase 0: string or alias array).
   * When configured, agent_settled prechecks whether one of these markers has
   * been written to the requirement document before running verification. If no
   * marker is found on disk, verification is skipped, the stage is NOT advanced,
   * and verifyAttempts is NOT incremented (prevents freeze).
   *
   * Semantics are frozen: `undefined` / an empty array means "no precheck".
   * The first entry is the PRIMARY marker used by injectors and prompts.
   */
  completionMarker?: string | string[];

  /**
   * 225 Phase 1: resolve the commit-proof switch with the contract default.
   * Stage-level value wins over the global `config.verify.requireCommitProof`;
   * both absent → `requiresCommit` (commit-contract default ON, Q2-A).
   */
  requireCommitProof?: boolean;

  /**
   * 225 Phase 4: commit-contract opt-out switch (stage-level > global-level,
   * default true). When a stage's deployed verify spec carries `requiredGit`, the
   * plugin elevates the stage git capability UNLESS this switch explicitly turns
   * the contract off — in which case the prompt-injector entry gate freezes the
   * pipeline as `commit_contract_capability_disabled` instead of failing silently
   * at every git write.
   */
  requireCommitContract?: boolean;

  /**
   * 225 Phase 5 (T1/Q9-A→D8): branch+stash invariant assertion switch
   * (stage-level > global-level; the contract default feeds the fallback —
   * a commit-contract stage records and asserts R1/R2 unless explicitly off).
   */
  requireGitInvariants?: boolean;
}

/**
 * Confirmation gate mode for a stage (post-verify second gate).
 * - "auto": (default) Plugin auto-writes the bilingual confirmation marker
 *   after verify passes and advances automatically (current behavior).
 * - "manual": Plugin shows a TUI confirmation dialog after verify passes;
 *   user chooses Approve & Advance / Reject & Rework / Cancel.
 * - "smart": Agent self-assesses complexity and explicitly declares via
 *   stage_advance({ needConfirm: true }); non-complex skips with audit only.
 */
export type ConfirmMode = "auto" | "manual" | "smart";

/**
 * Per-stage confirmation gate config (post-verify).
 * Default { mode: "auto" } = current behavior (plugin auto-writes marker,
 * verify passes naturally, and advance continues without TUI dialog).
 */
export interface ConfirmConfig {
  /** Confirmation mode (default "auto" when omitted). */
  mode?: ConfirmMode;
  /**
   * Rejection cap for this stage; falls back to config.maxConfirmRejections
   * (default 5) when undefined. When exceeded, behavior is controlled by
   * config.confirmOverflow ("ask" | "terminate").
   */
  maxRejections?: number;
}

/**
 * Per-stage configuration that maps a pipeline stage to its agent, skill,
 * write scope restrictions, and transition rules.
 */
export interface StageConfig {
  /** Path to the agent definition file, relative to projectRoot (optional — no default fallback) */
  agentPath?: string;

  /** Path to the skill directory or file for this stage (relative to `.pi/skills/` directory, e.g. `"{stage}/SKILL.md"`) */
  skillPath: string;

  /** Whether this stage is disabled (set to true when require: false in JSON config) */
  disabled?: boolean;

  /**
   * Stage-level write whitelist (directory prefix matching).
   * - `"**"` = all paths allowed (full write access, global protect still applies)
   * - `[]` = no writes allowed (completely forbidden)
   * - `undefined` = fall back to stage-type default
   * - `["docs/", "src/"]` = only these directory prefixes allowed
   *
   * When whitelist is active (not containing "**"), stage whitelist takes priority:
   * - Paths matching whitelist are allowed (exempt from gitignore write protection)
   * - Hardcoded protected paths (.pi/, AGENTS.md, .git/) CANNOT be exempted
   * - git add/commit remains subject to global git content-level protection
   */
   allowedWritePaths?: string[];

  /**
   * Stage-level read-only path list (directory prefix / glob matching, same syntax
   * as allowedWritePaths). Paths matching this list are blocked from writes even if
   * they also match allowedWritePaths. When intersection exists: audit warning +
   * TUI English notification.
   *
   * Glob patterns (`*`, `**`) are supported and converted to regex for matching.
   * Read-only paths take priority over allowedWritePaths on intersection.
   */
  allowedReadOnlyPaths?: string[];

  /**
   * The next stage to transition to after this stage completes.
   * `null` indicates this is the terminal stage (pipeline ends).
   */
  nextStage: PipelineStage | null;

  /** Whether this stage requires a domain context to be loaded */
  requireDomain: boolean;

  /** Optional verification configuration for auto-verification */
  verify?: VerifyConfig;

  /** Optional post-verify confirmation gate configuration (default: { mode: "auto" }) */
  confirm?: ConfirmConfig;

  /**
   * Phase 2 (170): Resolved per-stage tool policy blocklist.
   * Mirrors StageJsonConfig.guard after JSON config loading/validation.
   */
  guard?: { blockedTools?: string[]; suppressDuplicateSpawn?: boolean };

  /**
   * Phase 0 (172): Per-stage protection overrides.
   * `gitModify` controls the git-native write policy; 218 F.2 adds
   * `whitelistMiss` — the single-value per-stage override that wins over the
   * global `protect.whitelistMiss` resolution (highest tier, D4).
   * Other ProtectConfig sub-fields (gitignore, paths, allow, ask) are NOT applied
   * at stage level — they remain global-only to avoid misconfiguration surprises.
   * Resolution (3-tier):
   *   stages[stage].protect?.gitModify ?? config.protect?.gitModify ?? matrix default.
   * Value domain is "allow" | "block" | "ask"; when the resolved policy is "block" the
   * global `protect.ask` acts as the block-state fallback gate (see Phase 1 truth table).
   */
  protect?: { gitModify?: "allow" | "block" | "ask"; whitelistMiss?: WhitelistMissMode };
}

// ─── Summary Metadata ────────────────────────────────────────────────────────

/**
 * Metadata for a stage's summary artifact, used to track completion
 * and enable incremental re-runs.
 */
export interface SummaryMeta {
  /** File path to the summary artifact */
  path: string;

  /** Content hash of the summary (for change detection) */
  hash: string;

  /** Validation status. "skipped" indicates the stage was skipped by user decision. */
  status: "pending" | "valid" | "invalid" | "skipped";

  /**
   * Version number for versioned summary artifacts.
   * First generation: 1 (or undefined, treated as 1).
   * Subsequent loop iterations: 2, 3, ... (file named `{stage}-{n}.md`).
   * Backward-compatible: missing field is treated as version 1.
   */
  version?: number;
}

// ─── Domain Configuration ────────────────────────────────────────────────────

/**
 * Configuration for a domain context that can be loaded into stages
 * that have `requireDomain: true`.
 */
export interface DomainConfig {
  /** Unique domain identifier */
  id: string;

  /** Semantic version of the domain definition */
  version: string;

  /** Path to the domain's skill directory or file */
  skillPath: string;
}

// ─── Verification Failure Tracking ───────────────────────────────────────────

/**
 * A single verification failure item stored in SessionMeta.
 * Tracks the rule type, detail, and when it was recorded.
 */
export interface VerifyFailureItem {
  /** The type of rule that failed (e.g., "requiredFiles", "requiredCommands") */
  ruleType: string;
  /** Human-readable failure detail */
  detail: string;
  /**
   * Owning verification group name (Phase 1 / 176). Optional and backward
   * compatible — present only for failures produced by the groups engine.
   */
  group?: string;
  /**
   * 203_Bug Phase 2 (RC3): true when this failure is ENVIRONMENTAL ONLY —
   * structurally unsatisfiable for the current stage (e.g. dirty tree
   * confined to pipeline-managed/ignored paths). Only environmental failures
   * carry this flag; when ALL failures are nonCountable, verify-advance
   * persists them WITHOUT incrementing verifyAttempts.
   */
  nonCountable?: boolean;
  /** Unix timestamp (ms) when the failure was recorded */
  timestamp: number;
}

/**
 * A single violation item stored in SessionMeta.
 * Records tool-call interceptions for feedback injection and overflow detection.
 */
export interface ViolationItem {
  /** The type of violation that was blocked */
  type: "write_protected" | "git_protected" | "bash_destructive";
  /** The tool name that was blocked (if applicable) */
  tool?: string;
  /** English correction detail (e.g., "Tool \"write\" not allowed in \"clarify\" stage.") */
  detail: string;
  /** Optional suggestion (allowed tools/prefixes, protected paths) */
  suggestion?: string;
  /** Unix timestamp (ms) when the violation was recorded */
  /** Phase 0 (195_Bug): Which guard layer produced this block (optional for backward compat) */
  guardSource?: "read_only_path" | "dynamic_write_scope" | "git_policy" | "bash_destructive" | "legacy";
  timestamp: number;
}

/**
 * A self-contained snapshot of the unified verification result.
 * Mirrors the full VerifyResult type from auto-verifier without importing it,
 * avoiding circular dependencies between types.ts and auto-verifier.ts.
 */
export interface VerifyResultSnapshot {
  /** Result from the structured rule engine */
  structured: { passed: boolean; failures: { ruleType: string; detail: string; group?: string }[] };
  /** Combined overall pass: structured.passed */
  overallPassed: boolean;
}

// ─── Flow State ──────────────────────────────────────────────────────────────

/**
 * Unified flow state for the pipeline lifecycle.
 * - "running": Pipeline is actively progressing through stages.
 * - "blocked": Pipeline is frozen due to a blocking condition; requires user decision.
 * - "aborted": Pipeline has been terminated by user action (terminal state).
 */
export type FlowState = "running" | "blocked" | "aborted";

// ─── Stage-Exit Refusal Accounting ──────────────────────────────────────────

/**
 * 216 P3: repeated stage-exit refusal / defer accounting (auto chain only).
 * Written exclusively by `recordStageExitRefusal` (src/core/stage-exit/
 * stage-exit-refusal.ts) — the single counting/escalation/fuse entry for the
 * AUTO advance chain. The tool path never touches this (216 §4 boundary).
 */
export interface StageExitRefusal {
  stage: PipelineStage;
  fromStage: PipelineStage;
  toStage: PipelineStage | null;
  /** Machine-readable refusal cause (e.g. `bound_exit_refused:*` / `bound_run_owner_mismatch`). */
  reason: string;
  /** Consecutive count for the CURRENT cause; a different cause restarts at 1. */
  count: number;
  lastAt: number;
  /** Freezes burned in the current stage visit (continue keeps it, new period clears it). */
  frozenCount: number;
  /** Escalation credential: equals the broadcast payload `at` (owner-side dedup). */
  escalatedAt?: number;
}

// ─── Session Metadata ────────────────────────────────────────────────────────

/**
 * 240 Phase 3 (Goal 6): a strategy-layer DRAIN intent for a frozen pipeline.
 *
 * Semantics: the in-flight stage may finish and be consumed (one verify pass +
 * feedback), the next stage is NEVER dispatched, and the pipeline stays frozen
 * waiting for the decision menu. Visit-bound and idempotent: `completedAt` /
 * `outcome` form a tombstone rather than a deletion.
 */
export interface DrainIntent {
  /** Freeze reason that started the drain (diagnostics). */
  reason: string;
  /** The stage being drained. */
  stage: PipelineStage;
  /** Visit identity — the drain only applies to this stage visit. */
  stageStartTime: number;
  /** When the intent was created. */
  requestedAt: number;
  /** Set once the drain consumed the stage (tombstone). */
  completedAt?: number;
  /**
   * The verification outcome the drain consumed. `verify_skipped` is the
   * CONFIG-ERROR third state (rule file unusable): the stage was never
   * verified, so it is NOT stage-failure evidence.
   */
  outcome?: "verified" | "verify_failed" | "verify_skipped";
}

/**
 * 218 Q23-A: One owner-routed pending-spawn queue entry (217 D4③ lineage).
 *
 * The authorization lifecycle (stall → one-shot manual dispatch) is OWNED BY
 * this entry: a same-target re-enqueue must carry the three fields through,
 * otherwise the stall watchdog's one-shot key (`requestedAt`) never re-fires
 * and the manual authorization is silently lost for the queue lifetime.
 */
export interface PendingSpawnEntry {
  /** Phase 8 (195 Bug): ownership binding — pipelineId pins the pending to its
   *  originating pipeline run. Optional for backwards compatibility: legacy
   *  entries without it are treated as ownership-compatible (see dequeue guard). */
  pipelineId?: string;
  /** Resolved agent mention the queue entry will dispatch. */
  agentName: string;
  /** Enqueue instant; the dedup key for redelivery bounds and the stall watchdog. */
  requestedAt: number;
  /** Failed-delivery counter bounded by PENDING_SPAWN_MAX_ATTEMPTS. */
  attempts: number;
  /** 189 Bug 1: breakpoint prompt carried for transient re-spawn. */
  extraArgs?: string;
  /** 192 Phase 0: operation identity carried with the request; dequeue must validate stage/operation/round before consuming. */
  operationContext?: SpawnOperationContext;
  /** 218 Q23-A: written by the stall watchdog when the wait window expires. */
  stalledAt?: number;
  /** 218 Q23-A: set together with stalledAt (audit-visible authorization instant). */
  dispatchAuthorizedAt?: number;
  /** 218 Q23-A: set by the one-shot manual dispatch gate; absent = unused. */
  dispatchConsumedAt?: number;
}

/**
 * 218 F.3-2: one queued owner approval. Discriminated by `kind`:
 * - command (or absent `kind` — legacy 217 entries): destructive command awaiting the owner menu.
 * - write: child whitelist-miss write targets awaiting the owner's BATCHED menu.
 */
export interface OwnerCommandApproval {
  kind?: "command";
  command: string;
  stage: PipelineStage;
  requestedAt: number;
  /** Escalation count (visibility only; never a bound — see 216 R6-2). */
  attempts: number;
  /**
   * 217 review issue 3: pipelineId of ORIGIN (stamped by enqueue). The
   * owner-side consumer only serves entries matching the CURRENT pipeline;
   * anything else is stale boundary residue and is dropped (audited).
   */
  pipelineId?: string;
}

/** 218 T2.4: queued write approval (targets fingerprinted, batch-consumed per stage). */
export interface OwnerWriteApproval {
  kind: "write";
  /** Distinct write targets (project-relative in-root, absolute out-of-root). */
  targets: string[];
  /** Coarse Deny-breaker class of the batch's first candidate. */
  pathClass: string;
  /**
   * 218 review #4: ALL coarse classes covered by the batch (deduped). The
   * breaker accumulates per class on Deny — the first class alone would
   * under-count the other paths' stage-scoped strikes. Legacy entries fall
   * back to `[pathClass]` at read time.
   */
  pathClasses?: string[];
  /** Protection categories covered (F.3-1 merged batch). */
  categories: Array<"protected" | "whitelist_miss">;
  stage: PipelineStage;
  requestedAt: number;
  attempts: number;
  pipelineId?: string;
}

export type OwnerApprovalRequest = OwnerCommandApproval | OwnerWriteApproval;

/**
 * 225 Phase 2 (T1): the persisted review round ledger entry.
 *
 * `stageStartTime` is the IDENTITY KEY of the review visit that the round was
 * allocated for; `enteredAt` is that round's true entry clock (a resume must
 * NEVER rebase it — the freshness baseline lives here). `index` is 1-based
 * and only ever advances via `allocateReviewRound`.
 */
export interface ReviewRoundState {
  /** 1-based review round index. */
  index: number;
  /** `meta.stageStartTime` snapshot at the latest review dispatch. */
  stageStartTime: number;
  /** True entry clock of the round (resume-immutable freshness baseline). */
  enteredAt: number;
  /** Pipeline the round belongs to (cross-pipeline isolation). */
  pipelineId: string;
}

/**
 * 225 Phase 5 (T1/D8): the recorded git state of a commit-contract stage visit
 * (R1 branch + R2 stash fingerprint + the HEAD anchor for the unobserved-write
 * warning). Recorded ONCE per visit (`stageStartTime` identity).
 */
export interface GitInvariantBaseline {
  /** `git branch --show-current` output (detached HEAD = empty string). */
  branch: string;
  /** `git rev-parse HEAD` at baseline time. */
  headSha: string;
  /** Line count of `git stash list` at baseline time. */
  stashCount: number;
  /**
   * 225 code-review fix (issue 4 / F7.2): the allowed-git-write counter value
   * captured AT the baseline sample. `gitAllowedWrites` on meta keeps
   * accumulating across the whole period, so the unobserved-write warning
   * must judge the DELTA `current - allowedWritesAtBaseline` — i.e. whether
   * THIS stage visit recorded zero allowed writes — never the period total.
   */
  allowedWritesAtBaseline: number;
  /** Stage the baseline was recorded for. */
  stage: PipelineStage;
  /** Visit identity (a re-entered stage samples a fresh baseline). */
  stageStartTime: number;
  /** Recording clock (observability). */
  recordedAt: number;
}

// ─── Review Loop Convergence Contracts (Phase 0) ─────────────────────────

/**
 * issue severity ladder. `Blocker`/`High` are BLOCKING
 * (they fail the design-review verdict); `Medium`/`Low` are informational.
 */
export type IssueSeverity = "Blocker" | "High" | "Medium" | "Low";

/**
 * issue lifecycle status inside the
 * cross-round ledger. Unknown/legacy status values are normalized to `open`
 * at the parsing seam and treated as open by `computeOpenSet`.
 */
export type IssueStatus = "open" | "fixed" | "accepted-risk" | "carry-over";

/**
 * one design-review issue parsed from a report's
 * `## Issues` / `## Issue Ledger` section, normalized for the cross-round
 * ledger and the closure check.
 */
export interface DesignReviewIssueRecord {
  /** Stable issue id (`DR-<round>-<n>`, or the id the report supplied). */
  id: string;
  /** Round that produced the issue (the id's round segment when parseable, else the parsed round). */
  origin: string;
  /** Severity when the report declared a legal one; missing/illegal values stay `undefined` (verifier rejects). */
  severity?: IssueSeverity;
  /** Lifecycle status; absent ⇒ treated as `open`. */
  status?: IssueStatus;
  /** Evidence citation (command / assertion / commit); required for blocking severities. */
  evidence?: string;
  /** Issue text (trimmed). */
  text: string;
}

/**
 * machine-readable exhaustion reasons that can authorize
 * a degraded (`advance`/loop-exit) release.
 */
export type DegradedPassReason =
  | "no_progress_detected"
  | "design_review_budget_exhausted"
  | "review_loop_budget_exhausted"
  | "max_loop_cycles";

/** Which degraded-pass scope a record belongs to (B5). */
export type DegradedPassScope = "loop-exit" | "completion";

/**
 * one open issue carried by a degraded-pass record.
 * `loop-exit` mechanically converts open items to `carry-over`;
 * `completion` requires zero blocking items and records `accepted-risk`.
 */
export interface DegradedPassIssue {
  /** Stable issue id from the ledger. */
  id: string;
  /** Resolved severity (fail-closed construction: unresolvable severity rejects the release). */
  severity: IssueSeverity;
  /** Mechanical status conversion applied by the releasing exit. */
  status: "accepted-risk" | "carry-over";
}

/**
 * persisted degraded-pass release record (the completion
 * gate's sixth-evidence candidate and the downstream carry-over source).
 */
export interface DegradedPassRecord {
  /** Release scope (B5): loop exit is NOT terminal evidence; completion may substitute gate evidence ①. */
  scope: DegradedPassScope;
  /** Exhaustion reason that authorized the release. */
  reason: DegradedPassReason;
  /** Owning pipeline id. */
  pipelineId: string;
  /** Requirement document path (completion-gate binding). */
  docPath: string;
  /** Stage the release left (design-review or review/fix). */
  stage: PipelineStage;
  /** Round the release happened in. */
  round: number;
  /** Open issues leaving the loop, with their mechanical status. */
  openIssues: DegradedPassIssue[];
  /** Severity histogram of `openIssues`. */
  severityCounts: Partial<Record<IssueSeverity, number>>;
  /** Auto job id, when the release happened inside an auto job. */
  jobId?: string;
  /** Unix ms of the record. */
  at: number;
}

/** Which loop a progress ledger / exhaustion record belongs to. */
export type ReviewProgressLoopKind = "reviewFix" | "designReview";

/**
 * Minimal round snapshot consumed by `evaluateNoProgress`.
 * `streak` is present only on STORED ledger entries (the persistence point).
 */
export interface ReviewProgressSnapshot {
  loop: ReviewProgressLoopKind;
  /**
   * Open issue ids of the round (open + carry-over + unknown statuses).
   * 238 (W5/DR-1-2): FULL semantics UNCHANGED — this stays the complete
   * open-debt view (Medium/Low included); the freeze decision reads the
   * BLOCKING view (`blockingOpenIds`) instead.
   */
  openIds: readonly string[];
  /**
   * 238 (W5/I4/DR-1-2): the BLOCKING-only view of the open set — only ids
   * whose severity is Blocker/High. Absent on legacy ledgers ⇒ consumers
   * fall back to `openIds` (design-review ledgers never carry it).
   */
  blockingOpenIds?: readonly string[];
  severityCounts: Partial<Record<IssueSeverity, number>>;
  /**
   * Per-issue severity map for the degraded-pass record construction; ids
   * absent from the map carry no declared severity
   * (treated non-blocking for the completion gate's `Blocker+High === 0`).
   */
  severityById?: Record<string, IssueSeverity>;
  /** Consecutive no-progress rounds so far (stored ledgers only). */
  streak?: number;
}

/** Review/fix loop no-progress ledger on `SessionMeta`. */
export interface ReviewFixProgressLedger extends ReviewProgressSnapshot {
  loop: "reviewFix";
  /** 1-based review round index this snapshot belongs to. */
  roundIndex: number;
  pipelineId: string;
  streak: number;
}

/** Design-review loop no-progress ledger on `DesignReviewState`. */
export interface DesignReviewProgressLedger extends ReviewProgressSnapshot {
  loop: "designReview";
  /** Design-review round this snapshot belongs to. */
  round: number;
  pipelineId?: string;
  streak: number;
}

/** One exhausted loop record (cleared per loop by `reset_loop_budget`). */
export interface ExhaustedLoopRecord {
  loop: ReviewProgressLoopKind;
  reason: DegradedPassReason;
  at: number;
}

/**
 * Runtime metadata stored in the pi session, tracking the pipeline's
 * current state across stage transitions and loop iterations.
 */
export interface SessionMeta {
  /** The stage currently being executed */
  currentStage: PipelineStage;

  /** The stage that was used before the current one (undefined on first stage) */
  previousStage?: PipelineStage;

  /** Unix timestamp (ms) when the current stage started */
  stageStartTime: number;

  /** Unique identifier for this pipeline run */
  pipelineId: string;

  /** Active domain configuration for the current pipeline run */
  domain: DomainConfig;

  /** Map of stage name to its summary metadata */
  summaries: Record<string, SummaryMeta>;

  /** Number of completed loop iterations within current step */
  loopCount: number;

  /** Index of the current step within the current stage */
  currentStepIndex: number;

  /** Maximum number of loop iterations before the pipeline halts */
  maxLoops: number;

  /** Context files passed between stages during handoff (stage -> file paths) */
  contextFiles?: Record<string, string[]>;

  /** Maximum number of full pipeline cycles allowed (default 3) */
  maxLoopCycles?: number;

  /** Current cycle count within a circular reference (e.g. fix→develop) */
  loopCycleCount?: number;

  /** Ordered list of stages visited (for cycle detection) */
  stageVisitOrder?: PipelineStage[];

  /**
   * Phase 1 / 200_Bug (G1-1): Terminal wake dedup record.
   * Records the last wake trigger (agentId + stage + visitOrder) to prevent
   * duplicate wake signals for the same terminal event.
   */
  terminalWake?: {
    agentId: string;
    stage: PipelineStage;
    visitOrder: number;
    at: number;
  };

  /** 218 F.3-4: +1 per OWNER `agent_settled` (the turn counter for wake dedupe). */
  ownerTurnSeq?: number;

  /**
   * 218 F.3-4: last SUCCESSFUL owner-wake delivery key
   * (`${pipelineId}:${stage}:${ownerTurnSeq}`). Written AFTER delivery (217 F2
   * contract) — a failed delivery never stamps, so the next hook retries.
   */
  ownerWakeStamp?: { key: string; at: number };

  /**
   * Phase 0 (195_Bug): Count of loop budget extensions via "set rounds" (question 24-B).
   * Incremented when the owner grants additional loop cycles after exhaustion.
   * Consumed by Phase 5/6 budget-extension gating.
   */
  loopBudgetExtensionCount?: number;

  /**
   * Phase 4 (task 4): Single-trigger flag for low-budget warning.
   * Set true when remainingRounds === 1 and warning emitted; prevents repeat warnings.
   */
  loopBudgetWarned?: boolean;

  /**
   * Phase 0 (195_Bug): Count of loop rewind operations (N8).
   * Symmetric with loopBudgetExtensionCount — rewind zeroes loopCycleCount,
   * so without a counter the max_loop_cycles breaker can be bypassed indefinitely.
   * Consumed by Phase 5/6 rewind gating.
   */
  loopRewindCount?: number;

  /**
   * Phase 0 (195_Bug): Owner-side flag indicating a pending menu escalation (question 15-B).
   * Set when the owner session needs to re-present the decision menu after a child-side
   * freeze. Consumed by Phase 5/6 escalation gating.
   */
  menuEscalationPending?: boolean;

  /**
   * 216 P3: repeated stage-exit refusal / defer accounting for the AUTO
   * advance chain (single writer: recordStageExitRefusal). Cleared on a real
   * transition, continue-resume restarts `count` but keeps `frozenCount`
   * (visit-scoped fuse); new period / quit / handoff clear the whole field.
   */
  stageExitRefusal?: StageExitRefusal;

  /**
   * @deprecated Use flowState instead. Kept for backward-compatible reading only.
   * Whether the pipeline has been terminated by the loop breaker.
   */
  terminated?: boolean;

  /**
   * @deprecated Use blockedReason instead. Kept for backward-compatible reading only.
   * Human-readable reason for termination.
   */
  terminateReason?: string;

  /**
   * Unified flow state for the pipeline lifecycle.
   * When absent, the pipeline is considered "running" (default).
   */
  flowState?: FlowState;

  /** Human-readable reason when the pipeline is in "blocked" flow state. */
  blockedReason?: string;

  /**
   * 240 Phase 3 (Goal 6): the ONE-shot drain intent of the current visit.
   *
   * Written by the freeze autopilot when the job policy resolves the freeze to
   * the `drain` action: the in-flight stage is allowed to finish and be
   * consumed (verify + feedback) while the pipeline STAYS frozen, and no
   * next-stage dispatch may happen. Visit-bound (`stage` + `stageStartTime`) so
   * it can never leak into another visit; a completed drain keeps the marker as
   * a TOMBSTONE (`completedAt`/`outcome`) so the same visit stays idempotent and
   * the audit trail can be replayed.
   */
  freezeDrain?: DrainIntent;

  /** Session-level allowed commands (user-approved for destructive command bypass) */
  sessionAllowedCommands?: string[];

  /**
   * 217 P2: destructive-command approvals waiting for an OWNER decision.
   * Written by a child (fail-closed), consumed by the owner on settle.
   * Keyed by a command fingerprint so re-escalating the same command is
   * idempotent (216 R6-2 boundary: `attempts` is visibility only, never a bound).
   * 218 F.3-2: gains a `kind:"write"` variant — batched write approvals from
   * child whitelist-miss denials, keyed by a targets fingerprint ("w:…").
   * Legacy entries without `kind` are command requests (217 verbatim).
   */
  pendingOwnerApprovals?: Record<string, OwnerApprovalRequest>;

  /**
   * 218 Q15-B / T2.7: explicit human Deny counts for whitelist-miss write
   * decisions, keyed by the CURRENT stage + coarse path class (`@outside`,
   * first directory segment, `@root`). Self-invalidating: reads for another
   * stage return 0, so a stage transition resets the breaker without touching
   * the stage-migration patch sites. Cleared by any Allow.
   * 218 review #2: `pipelineId` scopes the count to the period that collected
   * it — re-entering the same stage in a NEW period never resurrects the old
   * strikes (a `/pipeline-start` resume keeps both stage and pipelineId, so
   * its pressure intentionally survives); legacy records without pipelineId
   * fail closed to 0.
   */
  whitelistMissDenials?: {
    stage: PipelineStage;
    /** Pipeline period that collected these counts (review #2 scoping). */
    pipelineId?: string;
    counts: Record<string, number>;
    updatedAt: number;
  };

  /**
   * 235 D10 (ii-a): project-relative paths the design-review guard GRANTED
   * during the CURRENT operation. Self-invalidating on operationId+pipelineId
   * (see write-scope/denials.ts for the same discipline); capped and
   * de-duplicated so a chatty executor cannot grow meta without bound.
   * `recordedAt` is written by the dispatch-time reset even when `paths` is
   * empty — its PRESENCE is the proof that the recorder ran for this
   * operation ("no writes" vs "no evidence" must stay distinguishable).
   *
   * Default: absent (reset writes `paths: []` + `recordedAt` on every dispatch).
   * Scope: the current design-review operation only (owner session meta).
   * Read by: `collectCodeDenyEvidence` (channel ii-a) and `resetScopedWrites`.
   */
  designReviewScopedWrites?: {
    operationId: string;
    pipelineId?: string;
    paths: string[];
    truncated?: boolean;
    recordedAt: number;
    updatedAt: number;
  };

  /**
   * C2 flag: set true when stage_advance successfully advances within the current turn.
   * Consumed by agent_settled to skip redundant verification (idempotent guard).
   * Cleared after agent_settled processes it, or on stage transitions.
   */
  advancedThisTurn?: boolean;

  /**
   * 163 Goal 2: set true when stage_advance receives a reviewConclusion declaration
   * (pass or fail) in the review stage. Consumed by agent_settled to distinguish
   * "declared but not advanced" (verify fail / confirm gate pending / overflow pending)
   * from "genuinely not declared". Same per-turn lifecycle as advancedThisTurn:
   * cleared after consumption by agent_settled, on stage transitions, and on
   * pipeline start/restart/resume.
   */
  reviewConclusionDeclared?: boolean;

  /** Path to the requirement document loaded by /pipeline-start */
  requirementDoc?: string;

  /** Read-only record of the currently selected model (populated via model_select event) */
  currentModel?: { provider: string; modelId: string };

  /** Number of verification attempts within the current stage */
  verifyAttempts?: number;

  /** Verification failures for the current stage (populated on failed verification) */
  verifyFailures?: VerifyFailureItem[];

  /**
   * Persistent flag set when a verification config-class error is detected
   * (EISDIR, empty path, directory, unresolved requirementDoc placeholder).
   *
   * Lifecycle:
   * - Cleared on pipeline-start resume (full-und R2Q3=A-1): verify is re-run
   *   from scratch, so the skipVerify escape hatch is re-evaluated against
   *   the new run's config rather than carried over from the aborted run.
   * - Preserved on freeze → resume (decision-menu path, 141 semantics):
   *   the skipVerify escape hatch remains reachable across freeze boundaries.
   * - Cleared on stage transitions (skip/rollback/restart/advance).
   */
  verifyConfigError?: boolean;

  /** The most recent unified verification result (structured + LLM) */
  lastVerifyResult?: VerifyResultSnapshot;

  /**
   * Session-level file write allowance list (precise relative paths).
   * When a protected file is edited with the user choosing "Allow edits for this session",
   * the path is added here and subsequent edits to the same path bypass protection.
   * Cleared on pipeline quit/reset.
   */
  sessionAllowedWritePaths?: string[];

  /**
   * Tool-call violation history for the current stage.
   * Records all interception events (tool_not_allowed, bash_prefix, write_protected, git_protected).
   * Used for prompt feedback injection and overflow circuit-breaker detection.
   * Cleared on stage transitions (advance/skip/rollback/restart/resume).
   */
  violations?: ViolationItem[];

  /**
   * Phase 4 (173) C11: Count of fast-dismiss ask dialogs (elapsed < 1500ms).
   * Sub-session streaming output causing 0ms dismiss no longer counts as violation.
   * When dismissCount >= DEFAULT_MAX_DISMISS_COUNT (5), triggers freezeAndPrompt("dismiss_overflow")
   * to surface the issue on the owner side (via P1 owner-only menu gate).
   * NOT cleared on stage transitions (cumulative per pipeline lifecycle).
   * Cleared on restart (new pipelineId = fresh counter).
   */
  dismissCount?: number;

  /**
   * Confirm-rejection counter for the current confirm loop (per stage).
   * Incremented on gate rejection; reset on gate approval, smart non-complex
   * skip, pipeline start/restart/resume, and overflow "Continue". Preserved
   * across reject-route round trips (plan→clarify→plan, review→fix→review)
   * so the cap counts cumulative rejections within a single stage visit.
   */
  confirmRejections?: number;

  /**
   * Per-visit idempotency guard for subagent spawning (Phase 1 / 169).
   * Maps each spawned stage to the stageStartTime at which it was spawned.
   * When spawnedStages[stage] === meta.stageStartTime, a duplicate spawn is
   * detected and skipped (same visit = same stageStartTime). On re-visits
   * (stageStartTime changes), the guard naturally allows re-spawn.
   */
  spawnedStages?: Partial<Record<PipelineStage, number>>;

  /**
   * Phase 5 (170): Message ID of the last truncated-run audit emission.
   * Used for deduplication: when the same truncated message is processed multiple
   * times (e.g. repeated agent_settled calls), only the first emission is recorded.
   * Absent/undefined = no truncated run has been audited yet.
   */
  lastTruncatedAuditMsgId?: string;

  /**
   * Phase 1 (170): Unix timestamp (ms) of the last "unbound requirementDoc" notification.
   * Used by agent-settled throttle logic to avoid flooding the user with repeated
   * hints when the completion marker cannot be checked because requirementDoc
   * has not been bound. Absent/undefined = never notified.
   */
  lastUnboundNotifiedAt?: number;

  /**
   * Terminal context compaction status (Phase 4 / 169).
   * When this field is present, the pipeline has already attempted (or skipped)
   * terminal context compaction — no further attempts will be made.
   * Field existence = consumed (one-shot, regardless of outcome).
   */
  terminalCompact?: {
    outcome: "compacted" | "failed" | "skipped_below_threshold";
    at: number;
    tokensBefore?: number;
    tokensAfter?: number | null;
    error?: string;
  };

  /**
   * 221 Phase 2: Unix timestamp (ms) of the ONE-SHOT human completion cleanup.
   * Set BEFORE the shared release runs, so a concurrent settle cannot release
   * twice. Field existence = consumed (same convention as `terminalCompact`);
   * cleared by the new-period / quit / handoff meta resets.
   */
  terminalCleanupAt?: number;

  /**
   * Phase 4 (171): Active spawn tracking for duplicate-spawn suppression (Q5-B + Q7-A).
   * Maps stage name to spawn record (agentName, startedAt timestamp).
   * Used as secondary indicator when pi-subagents manager singleton is unavailable.
   *
   * Lifecycle:
   * - Written on spawnStageSubagent success (with agentId from RPC reply)
   * - Cleared on lifecycle settle callback (onSettle)
   * - Cleared on resume/restart (buildResumeMeta/buildStartMeta/buildRestartMeta)
   * - 30min stale entries treated as absent (fail-open)
   */
  activeSpawns?: Partial<Record<PipelineStage, {
    agentName: string;
    agentId?: string;
    startedAt: number;
    reserved?: boolean;
    /**
     * 218 R1/R2: how this entry entered the ledger.
     * Absent = legacy entry (pre-218): treat as "rpc" for display,
     * never as proof of liveness by itself.
     * `reserved` needs no extra marker: the existing boolean `reserved`
     * already means "dispatch in flight".
     */
    source?: "rpc" | "event";
    /** 192 Phase 0: operation identity attached when the spawn was dispatched as a design-review operation; absent for ordinary spawns (original fields unchanged). */
    operationContext?: SpawnOperationContext;
  }>>;

  /**
   * Phase 2 / 177 (D4③): Owner-routed pending spawn requests.
   *
   * A child/clone session has no owner `pi` handle or UI, so it must not spawn
   * subagents in place. Instead it enqueues `pendingSpawns[stage]`; the owner
   * session consumes the entry on `agent_settled` and performs the spawn with
   * its own `pi`.
   *
   * Lifecycle:
   * - Written by a child context via `enqueuePendingSpawn`
   * - Consumed (and cleared) by the owner session in `agent_settled`
   * - `attempts` bounds idempotent re-delivery (max 1 re-delivery per stage)
   */
  pendingSpawns?: Partial<Record<PipelineStage, PendingSpawnEntry>>;

  /**
   * Phase 3 / 177 (D5b): Bounded auto re-ask bookkeeping for an unresolved
   * confirm gate. When the owner session settles with a still-pending gate, it
   * re-asks at most once per stage; after that it only notifies (no popup) to
   * avoid a dialog storm. `stage` scopes the count to the current visit.
   */
  confirmGateReask?: { stage: PipelineStage; count: number };

  /**
   * Phase 4 / 179 (G5/G7): First-deferral timestamp for the confirm gate.
   * Set when the popup is postponed because a top-level subagent is still live;
   * used to bound the deferral (config.spawnWaitTimeoutMs) so the gate cannot
   * deadlock when an unrelated subagent hangs.
   */
  confirmGateDeferredAt?: { stage: PipelineStage; at: number };

  /**
   * 211 Phase 1: one-shot arm credential for the child-suppressed confirm gate.
   * Written by the child bypass (once per stage visit), consumed by the owner
   * (presentation / gate resolution) or cleared on a new period. `visitOrder`
   * mirrors `meta.stageVisitOrder.length` (same key as owner-wake dedup).
   */
  confirmGateEscalation?: { stage: PipelineStage; visitOrder: number; at: number };

  /**
   * Phase 8 (195 Bug): Consecutive probe deferral counter for advance liveness guard.
   * Tracks how many consecutive times the agent was detected as live and deferred.
   * After 2 consecutive deferrals, gives up and proceeds with dispatch/report.
   * Reset on stage transitions and when probe returns no live evidence.
   */
  probeDeferralCount?: number;
  /** Phase 8 (195 Bug T2): stage the reserved-basis deferral counter applies to;
   *  consecutive counting resets when currentStage differs from this value. */
  probeDeferralStage?: PipelineStage;

  /**
   * Phase 8 (195 Bug): Track dispatched probe deferrals for idempotent dedup.
   * Maps "pipelineId:stage" to timestamp when dispatch occurred after giving up on deferral.
   * Prevents double-dispatch from owner/child dual channels.
   */
  dispatchedProbeDeferrals?: Record<string, number>;

  /**
   * Phase 4 / 177 (D7③): The user's current-round clarify arguments, persisted
   * by prompt-injector each round (e.g. `"2 答"`). The plugin-owned clarify
   * spawn uses these verbatim for the subagent description/title; when absent
   * it falls back to document-state round derivation.
   */
  lastClarifyTurnArgs?: string;

  /**
   * 261 W3: dedupe backing store for the plugin-owned manual clarify trigger
   * (message-level). Same key inside the 30s window skips re-triggering.
   */
  lastManualClarifyTrigger?: { messageKey: string; at: number };

  /** 264: one-shot clarify doc-state fallback stamp (stage visit + doc hash double key). */
  clarifyDocFallback?: { stageStartTime: number; docHash: string; at: number };

  /**
   * Phase 2 / 186 task 6: Per-stage dedup flag for the allowedReadOnlyPaths ∩
   * allowedWritePaths overlap warning. Maps stage name → true once the warning
   * has been emitted for that stage in the current session.
   *
   * Lifecycle:
   * - Written by tool-guard on first overlap detection per stage
   * - Scoped to the session (survives stage transitions within one pipeline run)
   * - Cleared on pipeline reset / restart (new meta = fresh flags)
   */
  readOnlyIntersectionWarned?: Record<string, boolean>;

  /**
   * 189 Bug 3: hard-stop marker written when stage_advance precheck fails.
   *
   * Lifecycle:
   * - Written when precheckRequiredFiles fails in stage_advance tool
   * - Checked at entry of stage_advance: if set for current stage, re-run precheck
   *   and block again if still failing (closes the bypass path via skipVerify)
   * - Cleared when: precheck passes, stage transitions, or decision actions
   *   (resume/skip/rollback/restart)
   */
  precheckBlocked?: { stage: PipelineStage; missing: string[]; at: number };

  /**
   * 189 Bug 1: auto re-spawn attempts after transient run failures.
   * Cleared on stage transition/resume to grant fresh budget.
   */
  transientRetryCount?: number;

  /**
   * 189 Bug 1: message id of the last failed run handled for re-spawn (dedup).
   * Mirrors lastTruncatedAuditMsgId pattern.
   */
  lastTransientRespawnMsgId?: string;

  /**
   * Phase 0 / 191: Optional design-review state.
   * Present only when the design-review stage is active in the pipeline.
   * All fields are backward-compatible (optional) to preserve existing meta.
   */
  designReview?: DesignReviewState;
  /**
   * 193 Phase 3 (task 6): RECHECK barrier marker left when an upstream
   * rollback clears an unfinished design-review authorization. While this
   * marker belongs to the current pipeline and no active designReview state
   * exists, ordinary forward release (advance/verify/handoff/generic
   * decisions) toward develop/review/fix/awaiting_human/completed is refused
   * until a NEW review authorization atomically clears it.
   */
  designReviewRecheck?: DesignReviewRecheckMarker;
  /**
   * 212 Phase 1: the decisionId whose menu was already OPENED once in the
   * owner session (creation path or auto re-presentation). UX budget only —
   * never an authority. `resume` never reads or writes it.
   */
  designReviewDecisionReprompt?: { decisionId: string; at: number };
  /**
   * 194 Phase 0 (C3): the SINGLE latest closed-loop executor run
   * (design-review / plan / develop dispatches). Bounded by design — no
   * history array lives in meta; the JSON Lines audit is the history.
   *
   * Lifecycle:
   * - created ONLY from a trusted RPC reply (full agent id + owner evidence)
   * - superseded atomically by a new attempt / new stage visit
   * - NEVER erased by a plain whole-meta write (strict commits only, see
   *   stage-executor/commit-guard.ts)
   * - `terminalConsumed` flips true only after a reliable owner advance or
   *   legitimate pause (a PASS awaiting tool/confirmation stays unconsumed)
   */
  stageExecutorRun?: StageExecutorRun;

  /**
   * 210 Phase 0: Unix ms when the CURRENT pipeline period started
   * (restart / re-init rebases it; a resume PRESERVES it — 210 review round 2
   * issue 2). Reset with `buildNewPeriodResetFields`.
   */
  pipelineStartedAt?: number;

  /**
   * 210 review round 3 issue 1 (High): Unix ms of the LATEST `/pipeline-start`
   * resume INTO the current period (undefined until a resume happens; every
   * new period resets it via `buildNewPeriodResetFields`). A resume continues
   * the same run, but `buildResumeVisitOrder` flattens the earlier visits, so
   * commit-proof C2 cannot tell a re-entered develop visit (whose
   * `stageStartTime` the resume rebases to "now") from a genuine first visit —
   * this marker makes `resolveCommitProofClockBaseline` fall back to the
   * preserved period clock instead of rejecting the period's own pre-abort
   * commits.
   */
  periodResumedAt?: number;

  /**
   * 210 Phase 0: per-stage exit facts of the current period
   * (duration + verify/confirm counters). Reset with the new-period clears.
   */
  stageStats?: Partial<Record<PipelineStage, StageStatSnapshot>>;

  /**
   * 210 Phase 0: per-stage model + usage/cost snapshot of the current
   * period (R2). Reset with the new-period clears.
   */
  usageByStage?: Partial<Record<PipelineStage, StageUsageSnapshot>>;

  /**
   * 219 Phase 3/5: auto-pipeline context for the doc CURRENTLY executing.
   *
   * Facts:
   * - Written by the runner AFTER `startNewPipeline` (buildStartMeta would
   *   otherwise overwrite it), and cleared with every new doc period.
   * - Thresholds only: sidecar `.pi/auto_pipeline/{jobId}/state.json` is the
   *   single source of truth for progress, counters and the overlay snapshot —
   *   `overlaySnapshot` MUST NOT live here (meta is per-pipelineId).
   * - Absent ⇒ every auto judgement takes the "not active" branch (human-mode
   *   behaviour stays verbatim).
   */
  autoJob?: {
    jobId: string;
    jobPath: string;
    docIndex: number;
    totalDocs: number;
    /** Threshold written by the runner at doc startup; read by round-budget. */
    designReviewMaxRounds?: number;
    /** Dispatched review rounds of THIS doc (monotonic; never refunded). */
    designReviewRounds?: number;
    /** Last counted round number (dedupe for `noteDesignReviewDispatch`). */
    lastCountedDesignReviewRound?: number;
    /**
     * 219 Phase 6 §3: `stopConditions.maxTotalLoops` of the running job. Written
     * by the runner at doc startup so the prompt can render the REMAINING loop
     * budget without re-reading the user-maintained job file.
     */
    totalLoopsBudget?: number;
  };

  /**
   * 227 Phase 2 (D-8): a CHILD deferred the design-review entry; the OWNER
   * completes it on its next settle (`maybeEnterPendingDesignReview`). The child
   * cannot authorise (the gate rejects children on both tracks), and the
   * transition itself already committed — so the pending marker travels inside
   * the SAME commit and the owner builds the domain afterwards.
   */
  designReviewEntryPending?: { at: number; pipelineId?: string };

  /**
   * 227 Phase 2 (D-7): a child forwarded a hard stop. The in-process lock is
   * owner-only, so the child never finalizes — the owner performs the terminal
   * transaction on its next settle (`consumeAutoStopPending`).
   */
  autoJobStopPending?: { reason: string; at: number; pipelineId?: string };

  /**
   * 227 Phase 4 (D-3): bounded owner re-prompt budget for a silent
   * (no-advance) settle. Cleared with the meta period (meta-reset).
   * 232 Phase 2 (D1): `lastDeliveredAt` is stamped ONLY after a proven
   * delivery — it feeds the 1000ms same-visit merge window.
   */
  autoAskReprompt?: { stage: PipelineStage; fingerprint: string; count: number; lastDeliveredAt?: number };

  /**
   * 232 P1: per-DOC accepted hard-stop retries. `fingerprint` = String(docIndex)
   * so a new document starts a fresh budget (locked R4-Q2-A / R5-Q1-A).
   */
  autoHardStop?: { fingerprint: string; counts: Record<string, number> };

  /**
   * 219 Phase 6: the interrupt-continuity verdict written by `session_start`
   * (`decideContinuity`). Read by the prompt injector to render the
   * "task continuity" section; `undefined` means "no interruption context".
   */
  continuity?: "resume" | "restart-stage" | "none";

  /**
   * 225 Phase 0 (T6): cumulative count of ALLOWED git write commands in the
   * current period (recorded by git-write-observability on each allowed
   * write). Consumed by Phase 5's `git_write_unobserved` warning; cleared
   * with the new-period meta reset (declared ONCE here — later phases only
   * consume/clear it).
   */
  gitAllowedWrites?: number;

  /**
   * 225 Phase 2 (T1): the PERSISTED review round ledger entry.
   * Allocated/advanced only when a review executor is dispatched; `index` is
   * 1-based and never rewinds; `enteredAt` anchors the freshness baseline a
   * resume must NOT rebase. Phase 3's exit gate consumes the pair.
   */
  reviewRound?: ReviewRoundState;

  /**
   * 225 Phase 2 (T5): "the current round's review executor was JUST dispatched
   * in this turn" marker. Written by subagent-rpc's writeGuard for
   * `stage === "review"` (fallback channel included), cleared by the Phase 3
   * exit gate on first consumption. Absent = no same-turn dispatch pending.
   */
  reviewDispatchedAt?: { stageStartTime: number; at: number };

  /**
   * 225 Phase 3 (T4): PERSISTED declaration "review fail routed LATER".
   * Written by stage-advance when the executor declares fail; routing fires
   * at the next owner settle ONLY after the review executor is gone
   * (`reviewPendingFail.declaredAt` is audit observability, never a timer).
   * NOT the same flag as `reviewConclusionDeclared` (which also covers pass
   * and "declared fail but verify failed" states).
   */
  reviewPendingFail?: { stageStartTime: number; declaredAt: number };

  /**
   * 260 Phase 2 (S1): persisted "advance owed" record written when a stage
   * exit guard defers because the stage executor is still live. Visit-bound
   * (`fromStage` + `stageStartTime`): a stage change or restart makes it
   * stale. It is NOT a counter — one record per visit, overwritten
   * idempotently, and consumed at most once by the terminal seam.
   */
  deferredAdvance?: {
    fromStage: PipelineStage;
    stageStartTime: number;
    entry: string;
    basis: string;
    at: number;
  };

  /**
   * 225 Phase 5 (T1): R1/R2 baseline recorded at the commit-contract stage's
   * FIRST allowed git write of the visit (branch / HEAD / stash fingerprint).
   * Asserted by `reconcileGitInvariants` at verify time; RESET by the new
   * period clears. Absent = never sampled (e.g. no git write happened).
   */
  gitInvariantBaseline?: GitInvariantBaseline;

  /**
   * degraded-pass release record. `completion` scope may
   * substitute completion-gate evidence ① ONLY (B1); `loop-exit` scope is
   * carry-over visibility for the downstream develop dispatch.
   */
  degradedPass?: DegradedPassRecord;

  /**
   * review/fix loop no-progress ledger. Owned by the
   * review/fix loop only (never by design-review, which keeps its own ledger);
   * `loop` identity is what `evaluateNoProgress` pins (`no_progress_loop_mismatch`).
   */
  reviewLedger?: ReviewFixProgressLedger;

  /**
   * exhausted loop records of the current period. Cleared
   * per loop by `reset_loop_budget`; re-entry into an exhausted loop is banned.
   */
  exhaustedLoops?: ExhaustedLoopRecord[];

  /**
   * review report content hash captured
   * BEFORE a fix dispatch. Baseline for the fix-stage write-whitelist verifier
   * (only allowed fields may change afterwards).
   */
  reviewReportHashAtFixStart?: string;

  /**
   * 238 (W10/I1): per-visit feedback FACT — the last feedback envelope this
   * visit emitted. `stageStartTime` is the visit identity, so the marker is
   * self-invalidating on a new visit and survives resume/restart with meta.
   * Read by `hasFeedbackForVisit` (pure meta read, never in-process state);
   * the hard-stop observability audit (`hard_stop_without_feedback`) judges
   * the "hard stop without feedback" invariant from this fact.
   */
  lastFeedback?: { code: string; stage: PipelineStage; stageStartTime: number; at: number };

  /**
   * 267: persisted quality-gate filter selection for the current visit.
   * Keys are `rule|file|line` identifiers of the selected blocking subset;
   * invalidated when stage or stageStartTime no longer matches.
   */
  qualitySelection?: {
    stage: string;
    stageStartTime: number;
    keys: string[];
    reportRound: number;
  };

  /**
   * 268: HEAD commit at pipeline start; the git diff baseline for incremental
   * quality scans. Sampled only when the quality block is enabled.
   */
  qualityBaselineCommit?: string;

  /**
   * 268: persisted review-entry quality scan fact for the current visit.
   * `rendered` is the complete prompt section rendered at scan time so the
   * memo branch returns byte-identical content on repeated injections.
   */
  qualityReviewScan?: {
    stageStartTime: number;
    status: "clean" | "findings" | "degraded" | "skipped";
    blockingCount: number;
    totalCount: number;
    reportPath?: string;
    scannedAt: number;
    rendered: string;
  };

  /**
   * 238 (W9/DR-2-2): the review report PATH captured at the review→fix
   * routing — the round-identity file the fix baseline belongs to. The
   * fix-stage write-whitelist resolves its comparison against THIS path
   * (never an mtime-latest guess); the fix exit validates the round identity
   * against `meta.reviewRound.index` (I8).
   */
  reviewReportPathAtFixStart?: string;

  /**
   * 238 (CR-1-3 / plan Phase 4 task 5): the review report's PROTECTED BODY as
   * it was captured at the review→fix routing — the baseline TEXT
   * `describeFirstProtectedDifference` needs to name WHAT changed on a
   * whitelist refusal (a hash cannot be reversed into a line-level
   * difference). Captured and preserved PAIRED with
   * `reviewReportHashAtFixStart` / `reviewReportPathAtFixStart` (resume keeps
   * the trio together, DR-3-2); a fix visit without the body falls back to
   * the hash-only comparison (legacy baseline).
   */
  reviewReportBodyAtFixStart?: string;

  /**
   * 238 (W9/DR-2-6): the BLOCKING open ids injected into the CURRENT fix
   * dispatch, captured at the review→fix routing. Three-state semantics:
   * `undefined` = never captured (baseline missing — the fix exit reports
   * `fix_injected_ids_missing`); `[]` = captured and there is NO blocking
   * debt; non-empty = the ids the fix stage must resolve or re-disposition.
   */
  fixInjectedOpenIds?: string[];
}

// ─── Design Review State Types (Phase 0 / 191) ───────────────────────────────

/**
 * Authorization source for design-review operations.
 * - "menu": User selected auto-review-plan from TUI menu
 * - "direct-entry": User explicitly chose design-review stage via choose_stage
 */
export type DesignReviewAuthorizationSource = "menu" | "direct-entry" | "auto";

/**
 * Phase of the design-review lifecycle.
 * Discriminated union for type-safe state transitions.
 */
export type DesignReviewPhase =
  | "review_ready"      // Authorized, ready to dispatch review
  | "review_running"    // Review subagent dispatched, awaiting result
  | "update_ready"      // Review returned FAIL, ready to dispatch plan update
  | "update_running"    // Update subagent dispatched, awaiting result
  | "pass_ready"        // Review returned PASS, ready to advance to develop
  | "paused"            // Blocked: no-change, new-decision, drift, or unavailable
  | "finished";         // Terminal: review cycle complete

/**
 * Kind of design-review operation.
 */
export type DesignReviewOperationKind =
  | "review"            // Dispatching design-review-agent
  | "update"            // Dispatching feat-design-plan-agent with update mode
  | "develop-handoff";  // Advancing to develop after PASS

/**
 * Dispatch state for a design-review operation.
 */
export type DesignReviewDispatchState =
  | "pending"           // Intent written, not yet dispatched
  | "dispatched"        // RPC call made, agentId known
  | "completed"         // Agent settled with result
  | "failed"            // Agent failed or RPC error
  | "deferred"          // Waiting for live agent to settle
  | "cancelled";        // Operation cancelled (stale/invalidated)

/**
 * Single design-review operation record.
 * Tracks one review or update dispatch with identity and receipt.
 */
export interface DesignReviewOperation {
  /** Unique operation identifier (UUID v4) */
  operationId: string;
  /** Kind of operation */
  kind: DesignReviewOperationKind;
  /** Stage visit ID (stageStartTime at dispatch) for idempotency */
  stageVisitId: number;
  /** Attempt number within this round (retry does not increment round) */
  attempt: number;
  /** 192 Phase 1: design-review round this operation belongs to (identity component) */
  round?: number;
  /** Current dispatch state */
  dispatchState: DesignReviewDispatchState;
  /** Subagent ID from RPC reply (absent until dispatched) */
  agentId?: string;
  /** Hash of operation inputs (plan path + round for review; report path + issues for update) */
  inputHash?: string;
  /** Hash of operation outputs (report hash for review; new plan hash for update) */
  outputHash?: string;
  /**
   * 192 Phase 1: bounded dispatch evidence for this operation.
   * - "confirmed_not_sent": transport evidence proves NOTHING was dispatched; retry allowed.
   * - "send_intent": reliable intent marker written BEFORE an external call; after a
   *   restart this alone never permits an automatic RPC (unknown window).
   * - "trusted_id": dispatch succeeded with a real, returned agentId.
   * - "unknown": dispatched (or attempted) but outcome cannot be proven — pause & verify.
   */
  dispatchEvidence?: "confirmed_not_sent" | "send_intent" | "trusted_id" | "unknown";
  /** 192 Phase 1: machine-readable reason when evidence is confirmed_not_sent/unknown */
  dispatchReason?: string;
  /**
   * 193 Phase 1: confirmation mode PINNED at review-dispatch preparation time
   * (resolved from `stages["design-review"].confirm.mode`, default "auto").
   * Operations created before 193 carry no field; readers must fall back to
   * the stage-resolved config value — the field never FABRICATES authority.
   */
  reviewConfirmMode?: ConfirmMode;
  /**
   * 194 Phase 0 (C1): descriptor pinning the STANDALONE update receipt output
   * for a plan-revision operation. New update operations always carry it;
   * its ABSENCE is the only legacy-read compatibility signal (a malformed
   * value is rejected by `narrowUpdateArtifact`, never downgraded).
   * Never model-supplied: path and baseline hash are plugin-derived.
   */
  updateArtifact?: StandaloneUpdateArtifact;
  /** Timestamp when operation was created */
  createdAt: number;
  /** Timestamp when operation completed/failed (absent until settled) */
  settledAt?: number;
  /** Timestamp when operation was last updated */
  updatedAt: number;
}

/**
 * Outcome of a design-review operation.
 */
export interface DesignReviewOutcome {
  /** Hash of the review report (for review operations) */
  reportHash?: string;
  /**
   * 194 Phase 0 (C2): hash of the STANDALONE update receipt document, captured
   * from the same snapshot the verifier consumed. Present only for update
   * operations validated against a pinned C1 descriptor — the plan hash alone
   * no longer describes the update's full output.
   */
  receiptHash?: string;
  /** Verdict: pass, fail, or invalid */
  verdict?: "pass" | "fail" | "invalid";
  /** Reason for verdict (e.g., "no valid issues", "ambiguous tokens") */
  verdictReason?: string;
  /** Timestamp when outcome was recorded */
  recordedAt: number;
}

/**
 * Receipt for a design-review transition.
 * Records authorization consumption and advancement.
 */
export interface DesignReviewReceipt {
  /** Authorization ID consumed */
  authorizationId: string;
  /** Round number consumed */
  round: number;
  /** Operation ID that triggered the transition */
  operationId: string;
  /** Transition type */
  transition: "review-start" | "update-start" | "advance-develop" | "pause" | "finish";
  /** Timestamp */
  at: number;
}

/**
 * Reason for pausing design-review lifecycle.
 */
export type DesignReviewPauseReason =
  | "no-change"          // Plan hash unchanged after update
  | "new-decision"       // New clarification decision required
  | "drift"              // External plan modification detected
  | "unavailable"        // Develop stage disabled or no agent configured
  | "authorization-lost" // Authorization invalidated (quit/disable/manual choice)
  | "budget-exhausted"   // maxLoopCycles reached
  | "unknown-dispatch"   // 192 Phase 1: dispatch outcome unprovable (pause & verify)
  | "update-invalid"     // 192 Phase 2: structural update validation failed
  | "decision-pending"   // 193 Phase 2: a human plan-revision decision awaits a choice
  | "executor-failed";   // 194 Phase 0 (D4): a trusted executor terminal is failed/aborted or has no trustworthy delivery — owner must recover explicitly

/**
 * Phase 1 / 191: Design review report verdict result.
 */
export interface DesignReviewReportVerdict {
  /** Verdict: pass, fail, or invalid */
  verdict: "pass" | "fail" | "invalid";
  /** Hash of the report content */
  reportHash?: string;
  /** Reasoning for the verdict */
  reason: string;
}

/**
 * Phase 1 / 191: Plan update validation result.
 */
export interface DesignReviewPlanUpdateValidation {
  /** Whether the update is valid */
  valid: boolean;
  /** List of validation issues/reasons */
  reasons: string[];
  /** New hash of the updated plan */
  newHash?: string;
}

/**
 * 192 Phase 1 (DR192-01): approval milestone of a verified PASS.
 * Bound to the CONSUMED review identity plus the plan/report hashes it
 * certified. The later develop-handoff operation references this approval;
 * approval, handoff dispatch receipt and finished are three separate
 * milestones and must never be conflated.
 */
export interface DesignReviewApproval {
  /** Operation id of the consumed review that produced the PASS */
  reviewOperationId: string;
  /** Round of the consumed review */
  round: number;
  /** Plan hash that was reviewed (== review inputHash) */
  planHash: string;
  /** Hash of the PASS report content */
  reportHash: string;
  /** When the approval was recorded */
  authorizedAt: number;
  /**
   * 193 Phase 2: WHAT authorized this approval. Absent on pre-193 records —
   * legacy approvals are compatible ONLY as PASS certifications and must
   * never be used to authorize a FAIL release into develop.
   */
  basis?: DesignReviewApprovalBasis;
}

/**
 * Design-review lifecycle state.
 * Discriminated union keyed on phase for type-safe transitions.
 */
export type DesignReviewState = {
  /** Schema version for forward compatibility (currently 1) */
  schemaVersion: 1;

  /** Normalized plan document path (absolute) */
  planDoc: string;

  /** Authorization identity (UUID v4) */
  authorizationId: string;

  /** Source of authorization */
  authorizationSource: DesignReviewAuthorizationSource;

  /** Owner session file path (for cross-session recovery) */
  ownerSessionFile?: string;

  /** Current round number (starts at 1) */
  round: number;

  /** Normalized report document path (absolute) */
  reportDoc?: string;

  /** Hash of plan document at authorization time (for drift detection) */
  planHash?: string;

  /** Current phase */
  phase: DesignReviewPhase;

  /** Current or last operation */
  operation?: DesignReviewOperation;

  /** Outcome of last completed operation */
  outcome?: DesignReviewOutcome;

  /** Transition receipt (for audit and recovery) */
  receipt?: DesignReviewReceipt;

  /** Reason for pause (when phase === "paused") */
  pauseReason?: DesignReviewPauseReason;

  /**
   * 193 Phase 2: the pending/chosen human plan-revision decision bound to a
   * REAL FAIL review outcome. Present only while the loop waits for (or has
   * received) the human call; a new round clears it.
   */
  decision?: HumanDecision;

  /**
   * 192 Phase 1 (DR192-01): PASS approval milestone bound to the consumed
   * review identity. Written BEFORE the develop-handoff operation is created;
   * the handoff operation is linked through this record.
   */
  approval?: DesignReviewApproval;

  /**
   * 192 Phase 0: owning pipeline id (attribution).
   * Optional for backward-compatible reads of older meta; a state without a
   * pipelineId is treated as identity-incomplete at runtime, never assumed valid.
   */
  pipelineId?: string;

  /**
   * 192 Phase 0: owning requirement document path (attribution, resolved
   * against projectRoot). Optional for backward-compatible reads.
   */
  requirementDoc?: string;

  /**
   * 192 Phase 0: bounded receipt of the review report consumed by the current
   * update operation. Keeps the review identity/reportDoc/reportHash/input plan
   * hash and issue ids of the consumed report so the update operation does not
   * lose the attribution of its input FAIL report. Not a full report copy.
   */
  reviewInputReceipt?: DesignReviewInputReceipt;

  /**
   * design-review loop no-progress ledger. Distinct from the
   * review/fix ledger (`meta.reviewLedger`) so the two loops never mix data.
   */
  progressLedger?: DesignReviewProgressLedger;

  /**
   * read-synthesized legacy carry-over of the previous
   * round's report (reports without a `## Issue Ledger`). Synthesis is a pure
   * read-time function; only the coordinator persists it here, and history
   * reports are never rewritten.
   */
  legacyCarryOver?: DesignReviewIssueRecord[];

  /**
   * hashes of ALL top-level `##` plan sections captured
   * before an update operation. Baseline for the mechanical declared-scope
   * check; absent ⇒ the scope check degrades (legacy updates).
   */
  updateBaselineSectionHashes?: Record<string, string>;

  /**
   * declared update scope persisted by the coordinator after
   * a READY update validation. The next review round's findings directive
   * renders from it; absent ⇒ the directive falls back to "undeclared".
   */
  lastDeclaredScope?: { phases: number[]; sections: string[] };

  /**
   * 235 D10 (ii-b): code-deny git-status baseline sampled at update dispatch.
   * `codeDeny` pins the set that was sampled so the verification-time delta
   * compares like with like even if the config changed mid-operation; when
   * the CURRENT set differs (DR-2-5) the crosscheck is skipped +
   * `code_deny_crosscheck_skipped: code_deny_changed` is audited instead of
   * mixing two sets.
   *
   * Default: absent (no update dispatched yet, or `execFn` unavailable at
   * dispatch — then channel ii-b is unavailable and the audit says so).
   * Scope: the CURRENT update operation (cleared with the operation).
   * Read by: `collectCodeDenyEvidence` (channel ii-b) via `auto-verifier.ts`.
   */
  codeDenyBaseline?: { capturedAt: number; paths: string[]; codeDeny: string[] };

  /** Timestamp when authorization was granted */
  authorizedAt: number;

  /** Timestamp when state was last updated */
  updatedAt: number;
};

// ─── Design Review Contracts (192 Phase 0) ───────────────────────────────────

/**
 * 192 Phase 0: single business identity for one design-review operation.
 * Identity is the tuple (pipelineId, requirementDoc, planDoc, authorizationId,
 * round, operation.kind, operationId, stageVisitId, inputHash).
 * Document paths are canonical absolute paths resolved against projectRoot.
 * stageStartTime alone is NOT an operation identity; stageVisitId keeps its
 * existing visit-guard role only as one component of this tuple.
 */
export interface DesignReviewIdentity {
  /** Pipeline this identity belongs to */
  pipelineId: string;
  /** Requirement document (canonical absolute path); absent when not tracked by the run */
  requirementDoc?: string;
  /** Plan document (canonical absolute path) under review/update */
  planDoc: string;
  /** Authorization that established this closed loop */
  authorizationId: string;
  /** Round number (1-based; new round means new operations) */
  round: number;
  /** Operation kind — review/update/develop-handoff are distinct kinds */
  kind: DesignReviewOperationKind;
  /** Unique operation id (new kind or new round always means new id) */
  operationId: string;
  /** Stage visit id (stageStartTime at dispatch) */
  stageVisitId: number;
  /** Input hash: review = SHA-256 of the authorized plan content;
   * update = bound to baselinePlanHash/reportHash/issue ids */
  inputHash?: string;
}

/**
 * 192 Phase 0: one valid issue extracted from a review report.
 * `issueId` is a stable id when present in the report, otherwise the
 * 1-based ordinal within the CURRENT report snapshot.
 */
export interface ReviewIssue {
  /** Stable issue id or current-report ordinal as string */
  issueId: string;
  /** Issue text (trimmed, code fences/quotes/examples already excluded) */
  text: string;
}

/**
 * 192 Phase 0: trusted domain outcome returned alongside the shared
 * verification run result. Consumers must never generate approval from raw
 * `rulePassed`, skipped, model self-reported conclusion, summary or markers.
 *
 * - "report": a verified design-review report with a bound identity and verdict.
 * - "update": a verified authorized plan update (structure complete, plan changed).
 * - "invalid": contract/attribution/format failures (goes to the normal
 *   verification-failure budget).
 * - "paused": a domain pause (drift/no-change/new-decision/unknown dispatch).
 */
export type DesignReviewVerificationOutcome =
  | {
      kind: "report";
      verdict: "pass" | "fail";
      identity: DesignReviewIdentity;
      planHash: string;
      reportHash: string;
      issues: readonly ReviewIssue[];
      /**
       * 193 Phase 1: machine plan-revision decision verified from the SAME
       * report snapshot. Present only on a VALID FAIL under smart review mode
       * (the verifier rejects the report as `invalid` when it is missing or
       * malformed there); never present on PASS or in auto/manual modes.
       */
      smartDecision?: SmartPlanRevisionDecision;
    }
  | {
      kind: "update";
      status: "ready";
      identity: DesignReviewIdentity;
      reportHash: string;
      baselinePlanHash: string;
      newPlanHash: string;
      /**
       * 194 Phase 1 (C2): SHA-256 of the STANDALONE receipt bytes the verdict
       * consumed. Present only for post-194 operations; the plan hash alone no
       * longer describes the update's full output, so pre-advance revalidation
       * must compare this hash too. Legacy (embedded-section) updates omit it.
       */
      receiptHash?: string;
      /**
       * the MECHANICALLY-verified declared scope from the
       * receipt (`### Changes Made`). Present only when the baseline-section
       * run executed (F3); the coordinator persists it once as
       * `designReview.lastDeclaredScope` after the transition commits.
       */
      declaredScope?: { phases: number[]; sections: string[] };
    }
  | { kind: "invalid"; failures: readonly VerifyFailureItem[] }
  | { kind: "paused"; reason: DesignReviewPauseReason };

/**
 * 192 Phase 0: result of a strict (fail-closed) meta commit against the real
 * session-state adapter. `persisted` means the local AND shared writes were
 * verified by read-back. `conflict` means the expected identity/revision no
 * longer matches the current state. `unavailable` means shared storage is
 * missing/corrupt/stale or a write/read-back failed — callers must stop and
 * must NOT treat a local snapshot as shared success.
 */
export type ReliableMetaCommitResult =
  | { status: "persisted"; meta: SessionMeta }
  | { status: "conflict" | "unavailable"; reason: string };

/**
 * 192 Phase 0: bounded receipt of a consumed review report, stored on the
 * update operation's state. The update identity is NOT the review identity;
 * this receipt keeps the consumed review's attribution so the report's original
 * operationId/inputHash can still be validated against it while the update
 * operation fields are validated against the current update id.
 */
export interface DesignReviewInputReceipt {
  /** Full identity of the consumed review operation */
  reviewIdentity: DesignReviewIdentity;
  /** Canonical report document path that was consumed */
  reportDoc: string;
  /** Content hash of the consumed report */
  reportHash: string;
  /** Plan hash the consumed review was run against */
  inputPlanHash: string;
  /** Issue ids extracted from the consumed report (bounded, no full text) */
  issueIds: readonly string[];
}

/**
 * 192 Phase 0: operation identity carried by active/pending spawn entries.
 * Lets RPC reservations, queue consumption and late callbacks compare the
 * CURRENT operation instead of only the stage+timestamp, so a same-millisecond
 * new operation is never swallowed by the old stamp.
 */
export interface SpawnOperationContext {
  /** Owning pipeline id */
  pipelineId: string;
  /** Design-review authorization id */
  authorizationId: string;
  /** Design-review round */
  round: number;
  /** Design-review operation kind */
  kind: DesignReviewOperationKind;
  /** Design-review operation id */
  operationId: string;
  /** Stage visit id captured at dispatch */
  stageVisitId: number;
  /** Operation input hash (when computed) */
  inputHash?: string;
  /**
   * 194 Phase 3 (C3, task 2): plugin-issued run id bound at dispatch intent,
   * carried through the reserved entry, the lifecycle terminal event and the
   * trusted dispatch receipt. Absent for pre-194 entries — identity checks
   * then fall back to the remaining (full) components, never to guesses.
   */
  runId?: string;
}

// ─── Decision Policy Contracts (210 Phase 0) ─────────────────────────────────

/**
 * 210 Phase 0: who supplied the decision that was actually executed.
 * - "human": menu selection / command (existing default, all legacy callers).
 * - "policy": automatic decision applied by the decision-provider chain
 *   (`tryApplyPolicy`) when the frozen pipeline has no human responder.
 */
export type DecisionSource = "human" | "policy" | "auto";

/**
 * 210 Phase 0: canonical decision vocabulary consumed by the decision menu
 * and the decision-policy allowed sets. Single source of truth; flow-state
 * re-exports it for backward compatibility with existing importers.
 */
export type PipelineDecision =
  | "resume"
  | "skip"
  | "rollback"
  | "restart"
  | "abort"
  | "choose_stage"
  | "set_budget"
  | "rewind_last_round"
  /**
   * The loop-exhaustion exit — implemented as its OWN decision
   * because `skip` is rejected while the design-review domain is active and
   * must keep its legacy semantics untouched.
   */
  | "advance"
  | "reset_loop_budget";

/**
 * 210 Phase 0: one automatic decision rule for a given blocked reason
 * (requirement 5.2). `choose_stage` requires `targetStage`; `set_budget`
 * requires `budgetValue` as a positive integer.
 */
export interface DecisionPolicyRule {
  /** The automatic decision to apply when no human answers in time. */
  decision: PipelineDecision;
  /** Target stage (required when decision is "choose_stage"). */
  targetStage?: PipelineStage;
  /** New loop budget (required when decision is "set_budget"; must be a positive integer). */
  budgetValue?: number;
}

/**
 * 210 Phase 0: decision-provider policy configuration (requirement 5.2).
 * Configured-and-present implies effective: the loader normalizes a missing
 * `enabled` to `true` so "configured" never reads as "off".
 */
export interface DecisionPolicyConfig {
  /** Normalized by the loader: block present without explicit `false` → true. */
  enabled?: boolean;
  /** Decision-wait timer for the human slot in the provider chain (ms). Default 600_000. */
  decisionWaitTimeoutMs?: number;
  /** Global reason → rule mapping (stage overrides win). */
  byReason?: Record<string, DecisionPolicyRule>;
  /** Per-stage reason → rule overrides. */
  stages?: Partial<Record<PipelineStage, { byReason?: Record<string, DecisionPolicyRule> }>>;
}

/**
 * 210 Phase 0: dual stage watchdog configuration (requirement 5.2, opt-in).
 * `enabled` must be explicitly `true` — unlike `decisionPolicy`, a mere
 * block presence does NOT activate the watchdog.
 */
export interface WatchdogConfig {
  /** Opt-in switch; default false when the value is omitted. */
  enabled?: boolean;
  /** Stage wall-clock ceiling (ms). Default 5_400_000. */
  stageTimeoutMs?: number;
  /** No-progress idle ceiling (ms). Default 900_000. */
  stageIdleTimeoutMs?: number;
}

/**
 * 210 Phase 2: which of the two stage clocks fired (requirement 5.4, Q13=A).
 * - "wall": absolute stage ceiling (`stageStartTime + stageTimeoutMs`)
 * - "idle": no progress event within `stageIdleTimeoutMs`
 */
export type StageWatchdogKind = "wall" | "idle";

/**
 * 210 Phase 2: progress-event whitelist (requirement 5.4 / Q13=A).
 * Only these sources may renew the idle clock — anything else keeps the
 * watchdog strict so a silent hang cannot be masked by unrelated activity.
 * Named with the `Stage` prefix to stay unambiguous inside the shared
 * contract module (the design sketch called it `ProgressSource`).
 */
export type StageProgressSource =
  | "verify"
  | "spawn"
  | "settle"
  | "stage_advance"
  | "tool"
  | "menu";

/**
 * 210 Phase 0: per-stage exit facts of the current pipeline period.
 * Written once per stage exit (`recordStageStats`) — never partially amended.
 */
export interface StageStatSnapshot {
  /** Wall-clock duration of the stage visit in ms. */
  durationMs: number;
  /** Verification attempts consumed during the stage visit. */
  verifyAttempts: number;
  /** Confirm-gate rejections recorded during the stage visit. */
  confirmRejections: number;
  /**
   * 227 Phase 5 (D-15): the stage ENTRY clock of this visit. The completion
   * gate's fix-commit reconciliation uses it as the ONLY trustworthy baseline.
   */
  startedAt?: number;
}

/**
 * 210 Phase 0: per-stage model + usage/cost snapshot (requirement 5.9, R2).
 * Accumulated in-process from `message_end` events and flushed to meta.
 */
export interface StageUsageSnapshot {
  /** LLM provider id at message time. */
  provider: string;
  /** Model id at message time. */
  model: string;
  /** Number of assistant messages aggregated into this snapshot. */
  messages: number;
  /** Input tokens accumulated. */
  input: number;
  /** Output tokens accumulated. */
  output: number;
  /** Cache-read tokens accumulated. */
  cacheRead: number;
  /** Cache-write tokens accumulated. */
  cacheWrite: number;
  /** Total tokens accumulated (input + output + cache). */
  totalTokens: number;
  /** USD cost accumulated (float; tolerance 1e-6 when compared). */
  costUsd: number;
  /** Unix ms of the last contributing message. */
  updatedAt: number;
}

// ─── Protect Configuration ───────────────────────────────────────────────────

/**
 * 218 F.2: how the guard reacts when a write MISSES the stage write whitelist
 * (project-internal) or the out-of-root bash file-arg class.
 * - "ask" (default): ONE interactive decision per tool call (owner menu;
 *   child escalates to the owner approval queue; no-UI hosts degrade to a
 *   hard block with the HEAD violation bucket).
 * - "deny": the pre-218 behaviour — immediate block + `read_only_path` count.
 * - "allow": silent pass with a throttled audit (managed hosts only; NEVER
 *   relaxes readonly/protected/gitignore policy — see write-scope).
 */
export type WhitelistMissMode = "ask" | "deny" | "allow";

/**
 * 218 F.2 / D4: object form of `protect.whitelistMiss` (the string shorthand
 * is also accepted). `stages` is the global per-stage override table; the
 * stage-config block (`stages[stage].protect.whitelistMiss`) wins over it.
 */
export interface WhitelistMissConfig {
  /** Global mode (default "ask" when absent). */
  mode?: WhitelistMissMode;
  /** Global table of per-stage overrides (lower priority than the stage block). */
  stages?: Partial<Record<PipelineStage, WhitelistMissMode>>;
}

/**
 * File protection configuration for the pipeline plugin.
 * Controls which files are protected from modification and which can be exempted.
 *
 * Three-layer protection model:
 * 1. Hardcoded paths (`.pi/`, `AGENTS.md`, `.git/`) — always protected, cannot be exempted
 * 2. Dynamic gitignore protection — parsed from project `.gitignore` files
 * 3. Allow list — exempts specific paths from gitignore protection (edit only, git add/commit still blocked)
 */
export interface ProtectConfig {
  /**
   * Whether to parse `.gitignore` files for dynamic protection (default: true).
   * When enabled, files matching gitignore patterns are protected from modification.
   */
  gitignore?: boolean;

  /**
   * 235 D4: does gitignore participate in MODIFY protection?
   * - "protect" (default): a gitignored path is refused for write/edit/bash (pre-235).
   * - "allow": gitignored paths become writable/deletable; `git add`/`commit`
   *   interception is UNCHANGED (that chain never honours this key).
   *
   * Effective scope: the MODIFY channels only (`write` / `edit` / `bash`), in
   * EVERY session role (no child short-circuit).
   * Read by: `resolveProtectConfig` → `ProtectState.gitignoreModify`, then
   * `isGitignoreModifyProtected` (the ONE predicate the guard consumes) and
   * `auditGitignoreModifyAllowed` (throttled grant audit).
   */
  gitignoreModify?: "protect" | "allow";

  /**
   * Additional hardcoded protected paths (merged with built-in `.pi/`, `AGENTS.md`, `.git/`).
   * These paths cannot be exempted via the `allow` list.
   */
  paths?: string[];

  /**
   * Paths exempted from gitignore dynamic protection (edit permission only).
   * Directories are normalized with trailing `/` for boundary matching.
   * Note: `allow` does NOT exempt from git add/commit operations, and does NOT
   * affect hardcoded protection (`.pi/`, `AGENTS.md`, `.git/`).
   */
  allow?: string[];

  /**
   * Whether to prompt the user via TUI when a protected path is edited (default: false).
   * When true, write/edit/bash operations hitting hardcoded or gitignore protection
   * trigger a 3-choice dialog: follow plugin default / allow this edit / allow for session.
   */
  ask?: boolean;

  /**
   * Per-stage or global policy for git-native write operations (add, commit, merge, etc.).
   * - "allow": Git write subcommands are permitted in this stage (subject to blacklist).
   * - "block": Git write subcommands are hard-blocked unless `protect.ask` is true,
   *   in which case the user is asked first (block-state fallback gate).
   * - "ask": Git write subcommands always trigger a user prompt first, regardless of
   *   `protect.ask`.
   *
   * Resolution order (3-tier):
   *   stages[stage].protect?.gitModify ?? config.protect?.gitModify ?? matrix default
   * Matrix default: clarify/plan/review/completed/awaiting_human = "block"; develop/fix = "allow".
   *
   * NOTE: This field controls git-native operations ONLY. It does NOT interact with
   * protect.ask (file edit dialog) except as the block-state fallback gate described above,
   * nor with the hardcoded/gitalias write-target protection chain.
   * Dangerous subcommands (filter-branch, reset --hard, push --force, etc.) are always
   * rejected regardless of this setting (see GIT_FORBIDDEN_PATTERNS in tool-guard).
   */
  gitModify?: "allow" | "block" | "ask";

  /**
   * 218 F.2: writes that miss the stage whitelist (project-internal) or the
   * out-of-root bash file-arg class. NEVER relaxes hardcoded/gitignore
   * protection, git policy, destructive commands or read-only deliverables.
   * Accepts the string shorthand ("ask"|"deny"|"allow") or the object form
   * with a global per-stage override table.
   */
  whitelistMiss?: WhitelistMissMode | WhitelistMissConfig;

  /**
   * 219 Phase 0: fine-grained override for destructive bash commands.
   * - unset  : inherit `ask` (ask === true → "ask", else "deny")
   * - "deny" : hard block (no dialog, even when protect.ask is true)
   * - "ask"  : route to the existing 3-choice dialog (session allowlist still applies)
   * Invariant (234-rewritten): NEVER relaxes the system-path safety net
   * (`["rm","mv","chmod","chown"]` + `isSystemPath(absTarget)`) EXCEPT
   * `rm`/`mv` on STRICT subpaths of an allowed outside root
   * (`protect.allowOutsideRoot`; unset = the OS temp roots) — that single
   * exception is granted by the allow-outside-root channel BEFORE this
   * policy resolves, and never through `destructiveCommand` itself.
   * Invariant: NEVER participates in the `gitModify:"block"` fallback gate.
   * Read this value ONLY through `resolveDestructiveCommandPolicy` (defensive
   * normalization at the read point — never `config.protect?.xxx === "ask"`).
   */
  destructiveCommand?: "deny" | "ask";

  /**
   * 219 Phase 0: fine-grained override for hardcoded/gitignore-protected writes.
   * Same inheritance as `destructiveCommand` (unset → inherit `ask`).
   * Governs ONLY hardcoded + gitignore protection (`isPathProtectedForModify`).
   * Does NOT govern:
   *  - out-of-project targets (OUTSIDE_PATH_CLASS) — those keep `protect.ask`
   *  - the `gitModify:"block"` fallback gate — that keeps `protect.ask`
   * Read this value ONLY through `resolveProtectedPathPolicy`.
   */
  protectedPathPolicy?: "deny" | "ask";

  /**
   * 235 D6: what the violation breaker does when a WRITE-DOMAIN bucket
   * (`dynamic_write_scope` / `read_only_path`) reaches DEFAULT_MAX_VIOLATIONS.
   * - "notify" (default): keep counting, audit, and send a throttled hint; never freeze.
   * - "freeze": pre-235 behaviour (violation_overflow + decision menu).
   * Child sessions ALWAYS behave as "notify" for those two buckets (D7) —
   * the key cannot open a child freeze. `git_policy`/`legacy` are unaffected.
   *
   * Effective scope: the two WRITE-DOMAIN buckets only, owner sessions only.
   * Read by: `resolveBreakerAction` in `core/violation-tracker.ts` (the ONE
   * decision point — role is checked BEFORE the config read). `/pipeline-auto`
   * pins it to "notify" via the unattended overlay.
   */
  blockedWriteBreaker?: "notify" | "freeze";

  /**
   * 219 Phase 0: glob allowlist exempting project-internal writes from
   * `whitelist_miss`. DIFFERENT from `allow` (which only exempts gitignore
   * dynamic protection). Purely additive — never interacts with `ask`,
   * `destructiveCommand` or `protectedPathPolicy`; protected paths (hardcoded /
   * gitignore), git policy and out-of-root targets are NEVER exempted.
   * Only the plain `whitelist_miss` classification is exempted, and the check
   * runs BEFORE deny-mode classification so `whitelistMiss:"deny"` configs
   * still honour the exemption.
   */
  whitelistAllow?: string[];

  /**
   * 234: allowed OUTSIDE-project roots (absolute, canonicalized).
   * Unset/empty ⇒ the OS temp roots {os.tmpdir() realpath, /tmp, /private/tmp}.
   * Non-empty ⇒ REPLACEMENT (the temp roots are no longer implied).
   * Only STRICT subpaths are writable; the root itself, globs and chmod/chown stay refused.
   */
  allowOutsideRoot?: string[];
}

// ─── Pipeline Configuration ──────────────────────────────────────────────────

/**
 * 221 Phase 0: clarify protocol anchors declared by an OPTIONAL
 * `.pi/pipeline_loop_job.json`.
 *
 * Every key is optional and means "explicitly declared by the project" — an
 * absent key falls back to the deployed verify.md runtime anchors, then to the
 * bilingual defaults in `core/auto-pipeline/clarify-anchors.ts`.
 *
 * Literal keys (headings / markers / verdicts) are compared by
 * `String.prototype.includes` or exact line match. `*Patterns` keys are regex
 * sources evaluated with the `m`/`gm` flags.
 */
export interface ClarifyProtocolConfig {
  /** Requirement-assessment heading aliases (`## 需求评估`). */
  assessmentHeading?: string[];
  /** Goal section heading aliases (`## 目标`). */
  goalHeading?: string[];
  /** Scope section heading aliases (`## 范围`). */
  scopeHeading?: string[];
  /** Acceptance-criteria heading aliases (`## 验收标准`). */
  acceptanceHeading?: string[];
  /** Decision-ledger heading aliases (`## 组合决策台账`). */
  ledgerHeading?: string[];
  /** Ledger substrings that document elimination reasons. */
  eliminationMarkers?: string[];
  /** Ledger substrings that document a conflict matrix. */
  conflictMarkers?: string[];
  /** Regex sources that open one clarify question (`## 问题 1`). */
  questionPatterns?: string[];
  /** Regex sources that open one clarify round (`## 第 1 轮`). */
  roundPatterns?: string[];
  /** Answer field literals (`答：`). */
  answerMarkers?: string[];
  /** Answer field regex sources (`^\s*答\s*[:：]`). */
  answerPatterns?: string[];
  /** Assessment verdict literals meaning "ready". */
  verdictReady?: string[];
  /** Assessment verdict literals meaning "needs clarification". */
  verdictNeedsClarify?: string[];
  /** Model confirmation marker aliases (`## 模型确认`). */
  modelConfirm?: string[];
}

/**
 * Top-level configuration interface that projects provide to `createPipeline()`.
 * Maps each pipeline stage to its configuration and sets global pipeline options.
 */
export interface PipelineConfig {
  /** Stage-to-config mapping; all 8 stages must be defined */
  stages: Record<PipelineStage, StageConfig>;

  /** Absolute path to the project root directory */
  projectRoot: string;

  /** Optional directory for audit logs (relative to projectRoot); defaults to ".pi/audit" */
  auditDir?: string;

  /** Optional directory for domain definitions (relative to projectRoot); defaults to ".pi/domains" */
  domainDir?: string;

  /**
   * Plugin-owned asset directory (relative to projectRoot). Defaults to ".pi".
   * All configuration values prefixed with ".pi/" are rewritten to this directory
   * at resolve time, except the config-file anchor `.pi/pipeline_loop.json` which
   * is unaffected by this setting (see D4 in 184_Bug design decisions).
   */
  piWorkDir?: string;

  /** Maximum number of pipeline loop iterations; defaults to 3 */
  maxLoops?: number;

  /** Maximum number of full pipeline cycles (e.g. fix→develop loops); defaults to 3 */
  maxLoopCycles?: number;

  /**
   * Maximum number of verification attempts before the pipeline freezes (blocked).
   * When not set, defaults to `maxLoops` (or 3 if maxLoops is also unset).
   * Acts as a circuit-breaker for repeated verify failures within a single stage.
   */
  maxVerifyAttempts?: number;

  /**
   * 225 Phase 4 (T3): diagnostic record of the config paths the ACTIVE auto
   * job's overlay has written (memory only — never serialized). tool-guard's
   * git-write block reason uses it to attribute the policy source to the
   * live auto job (and suppress the stale /reload hint that no longer applies).
   */
  configOverlayKeys?: string[];

  /**
   * 210 Phase 6: global (cross-stage) verification defaults from the JSON
   * `verify` block. Attached ONLY when configured, so existing config-shape
   * assertions stay untouched. 225 Phase 0 adds `requireCommitContract` to
   * this level; the stage-level `stages[x].verify.*` values win.
   */
  verify?: VerifyJsonConfig;

  /**
   * Maximum time (ms) to wait for a live same-named subagent to settle before
   * the pipeline escalates to manual handling (single shared timeout source).
   *
   * Used by two deferral paths:
   * - G3: a new stage spawn waits for an older same-agent subagent to settle
   *   before it is dequeued (avoids same-agent cross-stage twin liveness).
   * - G5/G7: the confirm gate popup is deferred until no top-level subagent is
   *   running (avoids Esc-key collateral cancellation from a subagent window).
   *
   * Must be a positive integer; non-number / non-positive / non-integer / NaN
   * values warn and fall back to the default. Default: 120000 (2 minutes).
   */
  spawnWaitTimeoutMs?: number;

  /**
   * Phase 4 / 177 (D7): Stages whose subagent spawning is plugin-owned.
   *
   * When the model tries to invoke the stage executor directly (Agent/task tool
   * with the matching subagent_type) in one of these stages, tool-guard blocks
   * the call and routes the spawn through the plugin (owner `pendingSpawns`).
   * This makes the subagent title/description a plugin contract instead of
   * free-form model wording.
   *
   * Default: `["clarify"]` only. Extend to plan/develop/review/fix explicitly
   * once the takeover behavior is validated (all-stage takeover is off by default).
   */
  takeoverStages?: PipelineStage[];

  /**
   * 261 W2: inline stage-scoped SOP core rules derived single-source from the
   * deployed references (`{piWorkDir}/references/sop.md` and
   * `review-loop-contract.md`) as a `# SOP CORE RULES ({STAGE})` suffix
   * section. Default: true (enabled). Explicit `false` disables the section
   * and keeps the prompt byte-identical to the pre-feature baseline.
   */
  sopCoreInline?: boolean;

  /**
   * 261 W3: plugin-owned manual clarify trigger at settle. When enabled
   * (default), a human clarify pipeline-turn (`<n> 答` / `full-und?` / `<n>`)
   * is queued for dispatch by the plugin without requiring a model spawn call.
   * Explicit `false` keeps the pre-feature human-track behaviour byte-identical.
   */
  manualClarifyAutoDispatch?: boolean;

  /**
   * 265: plugin-driven design-review terminal auto-consume. When enabled
   * (default), the owner-side terminal handler consumes a trusted PASS review
   * outcome directly (routing develop via design-review handoff) instead of
   * waiting for the owner model turn. Explicit `false` keeps the pre-feature
   * writeback + wake behaviour byte-identical.
   */
  designReviewTerminalAutoConsume?: boolean;

  /**
   * 192 Phase 0: diagnostic record of the ORIGINAL configured nextStage targets
   * for the "plan" and "design-review" stages, captured by the JSON loader
   * BEFORE disabled-target reconnection rewrites them. Used to detect a
   * design-review activation target conflict (e.g. plan was originally meant to
   * advance somewhere else) without rewriting the configuration for display.
   * Code-configured callers may supply this from their existing targets;
   * old callers are not required to add the field.
   */
  designReviewOriginalTargets?: {
    plan?: PipelineStage;
    "design-review"?: PipelineStage;
  };

  /**
   * 221 Phase 0: clarify protocol anchors from the OPTIONAL
   * `.pi/pipeline_loop_job.json`. Attached ONLY when the file exists and
   * declares at least one key, so existing config-shape assertions on
   * configs without the file stay untouched.
   */
  clarifyProtocol?: ClarifyProtocolConfig;

  /**
   * TUI output configuration.
   * When pipelineStage is true, pipeline stage transitions are displayed via notify + setStatus.
   * Default: true (stage transitions displayed in TUI).
   */
  output?: { pipelineStage?: boolean };

  /**
   * Enable LLM-based delivery item extraction during verify generation.
   * When true, uses pi SDK LLM (createModels + ctx.modelRegistry) to extract items
   * from skill files alongside hardcoded marker extraction. Default: false.
   */
  llmExtract?: boolean;

  /**
   * File protection configuration.
   * Controls gitignore-based protection, hardcoded paths, and allow-list exemptions.
   * Default: { gitignore: true, paths: [], allow: [] }
   */
  protect?: ProtectConfig;

  /**
   * 267: declarative quality gate configuration. Attached only when the
   * project config declares a `quality` block (parsed by core/quality/config).
   */
  quality?: QualityConfig;

  /**
   * Startup behavior mode for /pipeline-start command.
   * Controls how the pipeline handles fresh starts and aborted resumes.
   * Default: "auto" (zero-interaction, backward compatible).
   */
  startStageMode?: StartStageMode;

  /**
   * Audit configuration for prompt snapshots.
   * Controls what is recorded in the prompt snapshot audit log.
   * Default: { promptSnapshot: "full" }.
   *   - "full": Record complete systemPrompt (base + pluginPromptFull).
   *   - "plugin": Record only the plugin segment (backward compatible).
   *   - "off": Do not write prompt snapshot (zero overhead).
   *
   * 219 Phase 0 (M3): controls the `pipeline_auto_decision` event ONLY (the
   * per-gate auto decision log; largest volume). Lifecycle / safety audit
   * events are ALWAYS written regardless of this flag. Default: true.
   */
  audit?: { promptSnapshot?: "full" | "plugin" | "off"; autoDecisions?: boolean };

  /**
   * Initialization behavior configuration for /pipeline-init command.
   * Phase 6 (146).
   */
  init?: {
    /**
     * Model-based conflict detection between SKILL and plugin prompts.
     * Default: "model" (run detection during /pipeline-init 1).
     *   - "model": Use LLM to detect conflicts/overlaps; TUI prompt for action.
     *   - "off": Skip conflict detection entirely.
     */
    conflictCheck?: "model" | "off";
  };

  /**
   * Default cap on confirm rejections per stage (default 5).
   * Stage-level `confirm.maxRejections` overrides this value.
   * When exceeded, behavior is controlled by `confirmOverflow`.
   */
  maxConfirmRejections?: number;

  /**
   * Overflow behavior when confirm rejections exceed the cap (default "ask").
   * - "ask": Prompt the user with Continue/Terminate TUI select.
   * - "terminate": Immediately abort the pipeline with flowState="aborted".
   */
  confirmOverflow?: "ask" | "terminate";

  /**
   * Terminal context compaction configuration (Phase 4 / 169).
   * When enabled, triggers ctx.compact once after pipeline reaches completed stage.
   * Default: { enabled: true, tokenThreshold: 100_000 }.
   */
  compact?: {
    /** Whether terminal compaction is enabled (default true) */
    enabled?: boolean;
    /** Minimum token count to trigger compaction (default 100_000) */
    tokenThreshold?: number;
    /** Custom instructions for the compaction (overrides DEFAULT_COMPACT_INSTRUCTIONS) */
    customInstructions?: string;
  };

  // ─── Phase 3 / 175: Config staleness tracking (internal fields) ───────────

  /**
   * 222 Phase 0: RESOLVED stage → candidate-document directory map.
   * Present only when `docs.stageDirs` in pipeline_loop.json is configured
   * and contains at least one valid entry; `undefined` when unconfigured
   * (runtime auto-matches `DEFAULT_STAGE_DOC_DIRS` per stage).
   * Consumed by the `/pipeline-start` doc menu and archive-scope derivation.
   *
   * Note: entries EQUAL to `DEFAULT_STAGE_DOC_DIRS[stage]` are template
   * boilerplate — the menu treats them as if unset, so an upgraded project keeps
   * following the resolved `docs.*Dir` layout.
   */
  docsStageDirs?: Partial<Record<PipelineStage, string>>;

  /**
   * 222 Phase 0: RESOLVED docs directories (`designDir` / `reviewDir` /
   * `jobsDir`, project-relative). Attached ONLY when at least one of the three
   * `docs.*Dir` keys is explicitly configured — unconfigured projects keep the
   * baseline config shape (deep-equality assertions stay untouched).
   *
   * Read it through `docsDirsOf(config)` (`src/docs-paths.ts`), which falls back
   * to `docs.stageDirs` derivation and then to the built-in defaults.
   */
  docsDirs?: DocsDirs;

  /**
   * 206 Phase 0: RESOLVED archive scan directories (project-relative).
   * Priority: `archive.dirs` (non-empty) → deduped values of
   * `docs.stageDirs` → `[designDir, reviewDir]` (the resolved 222 layout,
   * applied unconditionally so a default install scans the two doc
   * directories) → `DEFAULT_DOCS_FALLBACK_DIRS` (["docs"], unreachable from
   * `resolvePipelineConfig`).
   * The `jobsDir` is NEVER part of the scan scope.
   * The scanner ALSO always adds the constant `.pi/audit` directory.
   * Always filled by resolvePipelineConfig; optional so handcrafted configs stay valid.
   */
  archiveDirs?: string[];

  /**
   * Internal: absolute path to the pipeline_loop.json source file.
   * Set by createPipelineFromJson at load time. Used by config-staleness detection.
   * Not part of the user-facing config API.
   */
  configSourcePath?: string;

  /**
   * Internal: mtime (ms) of the pipeline_loop.json file at load time.
   * Set by createPipelineFromJson via statSync. Used by config-staleness detection.
   * Not part of the user-facing config API.
   */
  configLoadedMtimeMs?: number;

  /**
   * Internal — set by initPipeline when the on-disk config was absent and the
   * bundled template was resolved in memory. Phase 2 uses this to gate audit-log
   * initialisation (zero disk writes) and to surface a restart-after-init hint.
   * Not part of the user-facing config API.
   */
  isFallbackTemplate?: boolean;

  /**
   * 206 Phase 0: RESOLVED archive landing directory NAME (NOT project-root
   * relative). Resolved against the user's home directory at execution time:
   * relative values → `<os.homedir()>/<dest>`; `~`-prefixed → expanded;
   * absolute → used as-is. Default: `DEFAULT_ARCHIVE_DEST`
   * (`"pi-pipeline-archive"`). Always filled by resolvePipelineConfig.
   */
  archiveDest?: string;

  /**
   * 207: RESOLVED optional archive filename suffix (from `archive.namesuffix`).
   * Undefined when unconfigured — archive names keep the legacy shape
   * (`{timestamp}_pipeline.zip`).
   */
  archiveNameSuffix?: string;

  /**
   * 210 Phase 0: decision-provider policy block (requirement 5.2).
   * Attached ONLY when explicitly configured — unconfigured projects keep
   * baseline output equivalence (all new fields undefined / absent).
   */
  decisionPolicy?: DecisionPolicyConfig;

  /**
   * 210 Phase 0: opt-in dual stage watchdog block (requirement 5.2).
   * Attached ONLY when explicitly configured.
   */
  watchdog?: WatchdogConfig;

  /**
   * 212 Phase 1: design-review interaction policy.
   * - decisionAutoReprompt "once" (default): the owner's first settle after a
   *   pending human decision re-presents the menu exactly once per decisionId;
   * - "off": never auto re-present (notify + /pipeline-resume only).
   * Child sessions NEVER present a menu (they have no UI) — this switch
   * controls the OWNER side only.
   */
  designReview?: { decisionAutoReprompt?: "once" | "off" };
}

// ─── JSON Configuration Interfaces ────────────────────────────────────────────

/**
 * 206 Phase 0: stage → candidate-document directory mapping in pipeline_loop.json.
 *
 * Keys are pipeline stages (`clarify` / `plan` / `design-review` / `develop` /
 * `review` / `fix`). Values are project-relative directory paths scanned by
 * the `/pipeline-start` document-candidate menu.
 *
 * 222: a value EQUAL to `DEFAULT_STAGE_DOC_DIRS[stage]` is treated as template
 * boilerplate and ignored (it must not mask the resolved `docs.*Dir` layout);
 * an invalid value (absolute / `..` traversal) is ignored the same way.
 *
 * This mapping is used ONLY for menu candidate discovery and archive-scope
 * derivation — it does NOT interact with `protect` in any way.
 */
export interface DocsJsonConfig {
  /** Stage → project-relative doc directory (partial by design). */
  stageDirs?: Partial<Record<PipelineStage, string>>;

  /**
   * 222 Phase 0: project-relative directory holding design deliverables
   * (requirement / plan / develop-commit / design-review documents).
   *
   * Priority: this key → the directory derived from `docs.stageDirs`
   * (`plan`, then `develop`) → {@link DEFAULT_DESIGN_DIR} (`"docs/design"`).
   * Must be a non-empty relative path without `..` segments; invalid values
   * warn once and fall back to the derived/default directory.
   */
  designDir?: string;

  /**
   * 222 Phase 0: project-relative directory holding code-review reports.
   *
   * Priority: this key → the directory derived from `docs.stageDirs`
   * (`review`, then `fix`) → {@link DEFAULT_REVIEW_DIR} (`"docs/review"`).
   * Validation and fallback mirror {@link DocsJsonConfig.designDir}.
   */
  reviewDir?: string;

  /**
   * 222 Phase 0: project-relative directory holding `/pipeline-auto` job files.
   *
   * Priority: this key → {@link DEFAULT_JOBS_DIR} (`"docs/jobs"`). The job
   * directory is never derived from `docs.stageDirs` and is never archived.
   * Validation and fallback mirror {@link DocsJsonConfig.designDir}.
   */
  jobsDir?: string;
}

/**
 * 222 Phase 0: RESOLVED docs directories (project-relative, single source for
 * every runtime path consumer). Produced by `docsDirsOf(config)`.
 */
export interface DocsDirs {
  /** Design deliverables directory (default `"docs/design"`). */
  designDir: string;
  /** Code-review report directory (default `"docs/review"`). */
  reviewDir: string;
  /** `/pipeline-auto` job-file directory (default `"docs/jobs"`). */
  jobsDir: string;
}

/**
 * 206 Phase 0: archive behavior configuration in pipeline_loop.json.
 *
 * - `dirs`: project-relative scan scope for `/pipeline-archive` (the constant
 *   `.pi/audit` directory is ALWAYS added on top by the scanner).
 * - `dest`: archive landing directory resolved against `os.homedir()`
 *   (relative values) — see `resolveArchiveDestDir`; default
 *   `DEFAULT_ARCHIVE_DEST` (`"pi-pipeline-archive"`).
 */
export interface ArchiveJsonConfig {
  /** Project-relative scan directories (deduped; empty entries filtered). */
  dirs?: string[];
  /** Archive landing directory (relative → resolved under the user's home). */
  dest?: string;
  /**
   * 207: Optional project-name suffix appended to the archive zip file
   * (`{timestamp}_pipeline_{namesuffix}.zip`). Non-empty string only;
   * illegal filename characters are sanitized at naming time.
   */
  namesuffix?: string;
}

/**
 * Verification configuration in pipeline_loop.json.
 */
export interface VerifyJsonConfig {
  /** Whether verification is required (default true) */
  require?: boolean;

  /** Path to verify.md file (default .pi/references/{stage}_spec/verify.md) */
  verifyFile?: string;

  /** Verification trigger mode: "hook" (default) or "tool" */
  mode?: "hook" | "tool";

  /**
   * Skip re-execution of requiredCommands when the model already successfully
   * executed the same command via tool calls in the current stage. Default: false.
   */
  selfVerifySkip?: boolean;

  /**
   * Interactive completion marker text (221 Phase 0: string or alias array).
   * When configured, agent_settled prechecks whether one of these markers exists
   * in the requirement document before running verification. If none is found,
   * verification is skipped (no advance, no verifyAttempts increment).
   * An empty array normalizes to `undefined` (= no precheck).
   */
  completionMarker?: string | string[];

  /**
   * 210 Phase 0: global commit-proof reconciliation switch (verify level).
   * Stage-level `stages[stage].verify.requireCommitProof` overrides this value.
   * Default: undefined (= false).
   */
  requireCommitProof?: boolean;

  /**
   * 225 Phase 0: global commit-contract opt-out switch (verify level).
   * Stage-level `stages[stage].verify.requireCommitContract` overrides this
   * value; default true (contract stages elevate their git capability).
   */
  requireCommitContract?: boolean;

  /**
   * 225 Phase 5: global branch+stash invariant assertion switch (verify level).
   * Stage-level wins; the contract default (commit-contract stage) feeds the
   * fallback when both are unset.
   */
  requireGitInvariants?: boolean;
}

/**
 * Per-stage confirmation gate config as defined in pipeline_loop.json.
 * All fields are optional — defaults are filled by the JSON config loader.
 */
export interface ConfirmJsonConfig {
  /** Confirmation mode: "auto" (default), "manual", or "smart" */
  mode?: ConfirmMode;
  /** Rejection cap for this stage; falls back to config.maxConfirmRejections */
  maxRejections?: number;
}

/**
 * Per-stage configuration as defined in pipeline_loop.json.
 * All fields are optional — defaults are filled by the JSON config loader.
 */
export interface StageJsonConfig {
  /** Whether this stage is required; false removes it from the pipeline (default true) */
  require?: boolean;

  /** Path to agent definition file, relative to projectRoot (no default — must be configured explicitly) */
  agentPath?: string;

  /** Path to skill directory/file relative to `.pi/skills/` (default `{stage}/SKILL.md`) */
  skillPath?: string;

  /** Stage-level write whitelist (default depends on stage type) */
  allowedWritePaths?: string[];

  /** Stage-level read-only path list (glob / prefix matching, priority over allowedWritePaths) */
  allowedReadOnlyPaths?: string[];

  /** Next stage to transition to; null = terminal */
  nextStage?: PipelineStage | null;

  /** Whether domain context is required (default false) */
  requireDomain?: boolean;

  /** Optional verification configuration */
  verify?: VerifyJsonConfig;

  /** Optional post-verify confirmation gate configuration */
  confirm?: ConfirmJsonConfig;

  /**
   * Phase 2 (170): Per-stage tool policy blocklist.
   * Tools listed here are hard-blocked by tool-guard with a policy-specific reason.
   * Blocks are NOT counted as violations (do not contribute to circuit-breaker).
   * When absent or empty, behaviour is unchanged (zero impact on existing configs).
   */
  guard?: { blockedTools?: string[]; suppressDuplicateSpawn?: boolean };

  /**
   * Phase 0 (172): Per-stage protection overrides (JSON config).
   * `gitModify` + 218 F.2 `whitelistMiss` are the only effective stage-level fields.
   * Other ProtectConfig sub-fields are ignored at stage level.
   * Value domain is "allow" | "block" | "ask" (Phase 0 / 177 adds "ask");
   * whitelistMiss is "ask" | "deny" | "allow".
   */
  protect?: { gitModify?: "allow" | "block" | "ask"; whitelistMiss?: WhitelistMissMode };
}

/**
 * Top-level structure of a pipeline_loop.json file.
 * This replaces the full TypeScript PipelineConfig for simple use-cases.
 */
export interface PipelineJsonConfig {
  /** Stage definitions — only stages present in this map participate in the pipeline */
  stages: Partial<Record<PipelineStage, StageJsonConfig>>;

  /** Project root directory (default process.cwd()) */
  projectRoot?: string;

  /** Audit log directory relative to projectRoot (default ".pi/audit") */
  auditDir?: string;

  /** Domain definitions directory relative to projectRoot (default ".pi/domains") */
  domainDir?: string;

  /**
   * Plugin-owned asset directory (relative to projectRoot, default ".pi").
   * All ".pi/" prefixed values in the config are rewritten to this directory
   * at resolve time. Exception: the anchor file `.pi/pipeline_loop.json` is
   * never affected by this setting.
   * Constraints: non-empty string, relative path, no ".." segments.
   * Invalid values warn and fall back to ".pi".
   */
  piWorkDir?: string;

  /** Maximum loop iterations per stage (default 3) */
  maxLoops?: number;

  /** Maximum pipeline cycles (e.g. fix→develop) before termination (default 3) */
  maxLoopCycles?: number;

  /**
   * Maximum verification attempts before freezing (default: maxLoops or 3).
   * Circuit-breaker for repeated verify failures within a single stage.
   */
  maxVerifyAttempts?: number;

  /**
   * 210 Phase 6: global verify defaults. Currently only `requireCommitProof`
   * is consumed at this level; stage-level `stages[x].verify` wins.
   */
  verify?: VerifyJsonConfig;

  /**
   * 261 W2: inline stage-scoped SOP core rules (default true). Explicit
   * `false` restores the pre-feature prompt bytes. Non-boolean values warn
   * and are ignored.
   */
  sopCoreInline?: boolean;

  /**
   * 261 W3: settle-time manual clarify dispatch trigger (default true).
   * Explicit `false` restores the pre-feature human-track behaviour.
   * Non-boolean values warn and are ignored.
   */
  manualClarifyAutoDispatch?: boolean;

  /**
   * 265: design-review terminal auto-consume switch (default true). Explicit
   * `false` restores the pre-feature writeback + wake behaviour. Non-boolean
   * values warn and are ignored.
   */
  designReviewTerminalAutoConsume?: boolean;

  /**
   * Maximum time (ms) to wait for a live same-named subagent to settle before
   * escalating to manual handling. Shared by G3 spawn deferral and G5/G7
   * confirm-gate deferral. Positive integer; invalid values warn and fall back
   * to 120000 (default).
   */
  spawnWaitTimeoutMs?: number;

  /** TUI output configuration (default: { pipelineStage: true }) */
  output?: { pipelineStage?: boolean };

  /** Enable LLM-based delivery item extraction during verify generation (default false) */
  llmExtract?: boolean;

  /** File protection configuration (default: { gitignore: true, paths: [], allow: [] }) */
  protect?: ProtectConfig;

  /** 267: declarative quality gate block (validated by core/quality/config). */
  quality?: unknown;

  /**
   * Startup behavior mode for /pipeline-start command.
   * Controls how the pipeline handles fresh starts and aborted resumes.
   * Default: "auto" (zero-interaction, backward compatible).
   */
  startStageMode?: StartStageMode;

  /**
   * Audit configuration for prompt snapshots.
   * Controls what is recorded in the prompt snapshot audit log.
   * Default: { promptSnapshot: "full" }.
   *
   * 219 Phase 0: `autoDecisions` gates ONLY `pipeline_auto_decision`
   * (default true); lifecycle/safety events are always written.
   */
  audit?: { promptSnapshot?: "full" | "plugin" | "off"; autoDecisions?: boolean };

  /**
   * Initialization behavior configuration for /pipeline-init command.
   * Phase 6 (146).
   */
  init?: {
    /**
     * Model-based conflict detection between SKILL and plugin prompts.
     * Default: "model" (run detection during /pipeline-init 1).
     */
    conflictCheck?: "model" | "off";
  };

  /**
   * Default cap on confirm rejections per stage (default 5).
   * Stage-level `confirm.maxRejections` overrides this value.
   */
  maxConfirmRejections?: number;

  /**
   * Overflow behavior when confirm rejections exceed the cap (default "ask").
   * - "ask": Prompt the user with Continue/Terminate TUI select.
   * - "terminate": Immediately abort the pipeline with flowState="aborted".
   */
  confirmOverflow?: "ask" | "terminate";

  /**
   * Terminal context compaction configuration (Phase 4 / 169).
   * When enabled, triggers ctx.compact once after pipeline reaches completed stage.
   */
  compact?: {
    /** Whether terminal compaction is enabled (default true) */
    enabled?: boolean;
    /** Minimum token count to trigger compaction (default 100_000) */
    tokenThreshold?: number;
    /** Custom instructions for the compaction (overrides DEFAULT_COMPACT_INSTRUCTIONS) */
    customInstructions?: string;
  };

  /**
   * 206 Phase 0: stage → candidate-document directory mapping for the
   * `/pipeline-start` doc menu. See {@link DocsJsonConfig}.
   * Does NOT interact with `protect`.
   */
  docs?: DocsJsonConfig;

  /**
   * 206 Phase 0: archive scan scope and landing directory for
   * `/pipeline-archive`. See {@link ArchiveJsonConfig}.
   * The scanner ALWAYS adds the constant `.pi/audit` directory on top.
   */
  archive?: ArchiveJsonConfig;

  /**
   * 210 Phase 0: decision-provider policy block (requirement 5.2).
   * Block presence without explicit `enabled: false` is normalized to `true`
   * by the loader ("configured = effective").
   */
  decisionPolicy?: DecisionPolicyConfig;

  /**
   * 210 Phase 0: opt-in dual stage watchdog block (requirement 5.2).
   * `enabled` must be explicitly `true` to activate.
   */
  watchdog?: WatchdogConfig;

  /**
   * 212 Phase 1: raw design-review interaction-policy block. The parser
   * (`parseDesignReviewConfig`) validates `decisionAutoReprompt`; invalid
   * values warn and are ignored (block stays absent).
   */
  designReview?: { decisionAutoReprompt?: "once" | "off" };
}

// ─── Plugin Interfaces (Stubs) ───────────────────────────────────────────────

/**
 * Union of all hook event names handled by the pipeline plugin.
 * Each event maps to a specific SDK lifecycle point with a corresponding result type.
 */
export type HookEvent =
  | "session_start"
  | "before_agent_start"
  | "tool_call"
  | "tool_result"
  | "agent_settled"
  | "message_end"
  | "session_shutdown";

/**
 * Maps each HookEvent to its SDK event result type.
 * Events with no result value map to `void`; events with SDK result types
 * use `import type` from the SDK (or local structural equivalent).
 */
export type HookResultMap = {
  session_start: void;
  before_agent_start: BeforeAgentStartEventResult;
  tool_call: ToolCallEventResult;
  tool_result: ToolResultEventResult;
  agent_settled: void;
  /** 210 Phase 0 (R2): per-message usage aggregation hook (no result value). */
  message_end: void;
  session_shutdown: void;
};

/**
 * Internal hook interface for pi SDK lifecycle events.
 * Generic over the event type `E` so each factory can narrow the handler's
 * return type to the corresponding SDK result type.
 *
 * Default type parameter `HookEvent` keeps `Hook[]` arrays backward-compatible
 * (unions all event/result pairs).
 */
export interface Hook<E extends HookEvent = HookEvent> {
  /** The pi SDK event name to listen for */
  event: E;

  /** The handler function invoked when the event fires. Returns the event result or void. */
  handler: (ctx: RuntimeCtx) => Promise<HookResultMap[E] | void>;
}

/**
 * Internal tool interface for pi SDK custom tools.
 * The execute function receives typed args and a RuntimeCtx.
 */
export interface Tool {
  /** Unique tool name registered with pi */
  name: string;

  /** Human-readable description shown to the agent */
  description: string;

  /** JSON Schema-like parameter definition */
  parameters: Record<string, unknown>;

  /** The tool's execution function. Receives RuntimeCtx with session state adapter. */
  execute: (args: Record<string, unknown>, ctx?: RuntimeCtx) => Promise<unknown>;
}

/**
 * Internal command interface for pi SDK slash-commands.
 * The execute function receives parsed args and a RuntimeCtx.
 */
export interface Command {
  /** Unique command name (invoked as `/command`) */
  name: string;

  /** Human-readable description shown in help */
  description: string;

  /** The command's execution function */
  execute: (args: Record<string, unknown>, ctx?: RuntimeCtx) => Promise<unknown>;
}

/**
 * The pipeline plugin object returned by `createPipeline()`.
 * Contains all hooks, tools, and commands that the pi SDK should register.
 */
export interface PipelinePlugin {
  /** Event hooks for session lifecycle, prompt injection, and tool interception */
  hooks: Hook[];

  /** Custom tools registered with the pi agent */
  tools: Tool[];

  /** Custom slash-commands available to the user */
  commands: Command[];
}

// ─── Extension API (Pi SDK) ─────────────────────────────────────────────────
// ExtensionAPI is imported from @earendil-works/pi-coding-agent at the top of this file.

/**
 * Factory function signature for Pi Extension mode.
 * Receives the ExtensionAPI and registers all hooks, tools, and commands.
 */
export type ExtensionFactory = (pi: ExtensionAPI) => Promise<void>;
