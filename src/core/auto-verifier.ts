/**
 * @module auto-verifier
 * Rule-based + model-based auto-verification engine.
 * Reads verify.md (YAML frontmatter rules + Markdown body prompt) and
 * checks whether the agent's stage output meets verification criteria.
 *
 * Phase 5 (161_Feat): Split into 3 companion modules:
 * - verify-frontmatter.ts: YAML parsing (parseFrontmatter, stripYamlQuotes, etc.)
 * - verify-path-resolver.ts: path resolution (resolvePlaceholders, resolvePlanDocPath, etc.)
 * - verify-config-diagnosis.ts: static config diagnosis (diagnoseVerifyConfig)
 *
 * Re-exports all moved symbols at file end for backward compatibility —
 * consumers (pipeline-verify, verify-advance, agent-settled, stage-advancer,
 * verify-generator) and tests require zero import changes.
 */

import fs from "node:fs/promises";
import path from "node:path";
import type { PipelineConfig, PipelineStage, SessionMeta, ExecFn, AuditLogFn } from "../types";
import { DEFAULT_VERIFY_PARSE_PROMPT, DEFAULT_VERIFY_JUDGE_PROMPT } from "../constants";
import { verifyRequiredFiles, verifyFileContentPattern, globMatchFiles } from "./verifiers/file-verifier";
import { verifyRequiredCommands } from "./verifiers/command-verifier";
import { verifyRequiredGit } from "./verifiers/git-verifier";
import { verifyRequiredKeywords } from "./verifiers/keyword-verifier";
import { evaluateGroups } from "./verifiers/group-verifier";
import { safeWriteAuditLog } from "../utils/auditLog";
// 210 Phase 2: idle-clock renewal at verification start (requirement 5.4 whitelist).
// `stage-watchdog` does not import this module, so the edge stays one-directional.
import { touchStageProgress } from "./stage-watchdog";
import { parseFrontmatter, type VerifyRules, type VerifyGroupRuleNode } from "./verify-frontmatter";
// 225 code-review fix (issue 5): verify.md file parsing lives in the
// verify-file-parser LEAF so commit-contract can consume it without a
// runtime edge back into this module (cycle-free by construction).
import { parseVerifyFile } from "./verify-file-parser";
import { resolvePlaceholders, resolvePlanDocPath, applyConcreteStageDocPaths, isPlanDocGlob } from "./verify-path-resolver";
// 210 Phase 6: commit-proof reconciliation. `commit-proof` imports auto-verifier
// only via `import type` (erased at compile), so this runtime edge stays acyclic.
import { reconcileCommitProof } from "./commit-proof";
// 225 Phase 1: contract-default judgement shared with Phase 0 (groups+flat).
// 225 code-review fix (issue 5): this edge used to CLOSE a runtime cycle
// (commit-contract ← auto-verifier ← commit-contract) via parseVerifyFile;
// the parser now lives in the `verify-file-parser` leaf and BOTH sides import
// from there — the chain stays acyclic: auto-verifier → verify-file-parser ← commit-contract.
import { hasCommitRequirement } from "./commit-contract";
// 225 Phase 5: branch/stash invariant assertion (same failure set as proof).
import { reconcileGitInvariants } from "./git-invariants";
// 267: quality gate runs as a post-hoc stage-exit gate after base verification.
import { docsDirsOf } from "../docs-paths";
import { qualityGateApplies } from "./quality/config";
import { mergeGateOutcome, runQualityGate } from "./quality/gate";
import type { QualityUi } from "./quality/types";
import {
  deriveDomainVerificationContext,
  resolveDesignReviewConfirmMode,
} from "./design-review/verification-context";
import type { TrustedDomainVerificationContext } from "./design-review/verification-context";
import {
  captureDesignReviewSnapshots,
  evaluateUpdateSnapshots,
} from "./design-review/verification-snapshot";
import type { DesignReviewSnapshotSet } from "./design-review/verification-snapshot";
import { buildDesignReviewIdentity } from "./design-review/state";
import { verifyDesignReviewReportSnapshot } from "./verifiers/design-review-verifier";
import {
  computeOpenSet,
} from "./design-review/issue-ledger";
import {
  resolvePreviousOpenFindings,
} from "./auto-pipeline/review-findings-directive";
import { validateDesignReviewUpdate } from "./verifiers/design-review-update-verifier";
import type { DesignReviewVerificationOutcome, DesignReviewState } from "../types";
import { toProjectRelative } from "../utils/protect";
// 235 D10: the code-directory evidence chain (ii-a guard ledger + ii-b git delta).
import { collectCodeDenyEvidence, selectWriteDrift } from "./write-scope/code-deny-evidence";
import { resolveStageCodeDeny } from "./write-scope/code-deny";
import { readScopedWrites } from "./write-scope/scoped-writes";
import { shouldEmitWithinWindow } from "../utils/audit-throttle";
import { AUDIT_THROTTLE_WINDOW_MS } from "../constants";
import { diagnoseVerifyConfig } from "./verify-config-diagnosis";
import { resolveVerifyFilePath, loadVerifyContractAnchors } from "../utils/contract-loader";
import { loadClarifyRuntimeAnchors } from "./auto-pipeline/clarify-runtime-anchors";
import { escapeRegExp } from "../utils/regex-utils";
import { normalizeMarkers } from "./auto-pipeline/clarify-anchors";

/**
 * A structured verification instruction generated by LLM parsing
 * of Markdown body content in verify.md.
 */
export interface VerificationInstruction {
  /** Type of check to perform */
  checkType: "fileExists" | "fileContent" | "command" | "gitStatus";
  /** Target of the check (file path, command, etc.) */
  target: string;
  /** Expected result (optional, depends on checkType) */
  expected?: string;
}

/**
 * Result of structured rule engine verification (Phase 1).
 */
export interface StructuredVerifyResult {
  /** Whether all structured rules passed */
  passed: boolean;
  /** List of failures with rule type and detail */
  failures: VerifyFailure[];
  /** Phase 9: rule set source file path (relative to projectRoot) */
  rulesSource?: string;
  /** Phase 9: whether rules were successfully parsed */
  rulesParsed?: boolean;
  /** Phase 9: whether self-verify skip is enabled */
  selfVerifySkip?: boolean;
}

/**
 * A single rule failure detail.
 */
export interface VerifyFailure {
  /** The type of rule that failed (e.g., "requiredFiles", "requiredCommands") */
  ruleType: string;
  /** Human-readable failure detail */
  detail: string;
  /**
   * Owning verification group name (Phase 1 / 176). Present only for failures
   * produced by the groups engine; surfaced as `[group:name][ruleType] detail`.
   */
  group?: string;
  /**
   * 203_Bug Phase 2 (RC3): true when the failure is ENVIRONMENTAL ONLY
   * (structurally unsatisfiable for the current stage, e.g. dirty tree
   * confined to pipeline-managed paths). Propagated to
   * StructuredVerifyResult.failures → VerifyFailureItem and consumed by
   * verify-advance's isEnvironmentalOnly downgrade.
   */
  nonCountable?: boolean;
}

/**
 * Unified verification result from structured rules.
 * LLM verification layer removed (Q6-B) — agent-native structured verification only.
 */
export interface VerifyResult {
  /** Result from the structured rule engine */
  structured: StructuredVerifyResult;
  /** Combined overall pass: structured.passed */
  overallPassed: boolean;
}

/**
 * Result of parsing a verify.md file — SUNK to `verify-file-parser.ts`
 * (225 code-review fix, issue 5): re-exported here for backward compatibility
 * only. The full contract lives in the leaf module.
 */
export type { ParsedVerifyFile } from "./verify-file-parser";

/**
 * Parses a verify.md file into rules — SUNK to `verify-file-parser.ts`
 * (225 code-review fix, issue 5). Re-exported so existing consumers
 * (verify-integration / auto-verifier tests) and callers keep importing from
 * this module with zero changes; the implementation is the leaf's.
 */
export { parseVerifyFile };

/**
 * Runs rule-based verification against the aggregated assistant messages.
 * Q5 Option C: aggregates ALL assistant messages from the current stage,
 * then checks against keyword rules (AND or OR mode).
 */
export function ruleVerify(
  rules: VerifyRules,
  assistantMessages: string[],
): { passed: boolean; missing: string[] } {
  const aggregated = assistantMessages.join("\n");

  if (rules.mode === "and") {
    const missing = rules.keywords.filter(
      (kw) => !aggregated.includes(kw),
    );
    return { passed: missing.length === 0, missing };
  }

  // mode "or" — any keyword match passes
  const found = rules.keywords.some((kw) => aggregated.includes(kw));
  if (found) {
    return { passed: true, missing: [] };
  }
  return { passed: false, missing: rules.keywords };
}

/**
 * Executes all structured rules from VerifyRules against the filesystem,
 * git state, and assistant messages. Each rule type is evaluated independently.
 *
 * @param rules - The parsed verification rules from verify.md
 * @param projectRoot - Absolute path to the project root directory
 * @param assistantMessages - Aggregated assistant messages for keyword checking
 * @param execFn - Injected shell execution function
 * @param logError - Optional audit log callback for recording errors
 * @param toolCallRecords - Tool call records for selfVerifySkip matching
 * @param selfVerifySkip - Whether selfVerifySkip is enabled for this stage
 * @param stageStartTime - Stage start time for file-change invalidation
 * @returns StructuredVerifyResult with per-rule-type pass/fail and failure details
 */
export async function executeStructuredRules(
  rules: VerifyRules,
  projectRoot: string,
  assistantMessages: string[],
  execFn?: ExecFn,
  logError?: AuditLogFn,
  toolCallRecords?: Array<{ name: string; command?: string; exitCode?: number; success?: boolean; ts: number }>,
  selfVerifySkip?: boolean,
  stageStartTime?: number,
  stageName?: string,
  snapshotLookup?: (absPath: string) => string | undefined,
  rulesSource?: string,
): Promise<StructuredVerifyResult> {
  const failures: VerifyFailure[] = [];

  // 0. Groups evaluation (Phase 1 / 176) — merged alongside flat failures.
  // Cross-group AND, group ruleMode, node mode, when/scope conditionals.
  if (rules.groups && rules.groups.length > 0) {
    const groupResult = await evaluateGroups(rules, projectRoot, assistantMessages, {
      execFn,
      logError,
      toolCallRecords,
      selfVerifySkip: selfVerifySkip === true,
      stageStartTime,
      stageName,
      // 192 Phase 3 (task 4): share the captured snapshot with groups rules.
      snapshotLookup,
    });
    failures.push(...groupResult.failures);
  }

  // 1. Required files check
  const fileResult = await verifyRequiredFiles(rules.requiredFiles, projectRoot);
  if (!fileResult.passed) {
    failures.push({ ruleType: "requiredFiles", detail: fileResult.detail });
  }

  // 2. Required commands check
  const cmdResult = await verifyRequiredCommands(
    rules.requiredCommands,
    projectRoot,
    execFn,
    logError,
    selfVerifySkip === true ? { toolCallRecords, stageStartTime, stageName } : undefined,
  );
  if (!cmdResult.passed) {
    failures.push({ ruleType: "requiredCommands", detail: cmdResult.detail });
  }

  // 3. Required git state check
  const gitResult = await verifyRequiredGit(rules.requiredGit, projectRoot, execFn, logError);
  if (!gitResult.passed) {
    // 203_Bug Phase 2 (RC3): pass through the environmental-only marker
    failures.push({
      ruleType: "requiredGit",
      detail: gitResult.detail,
      ...(gitResult.nonCountable ? { nonCountable: true as const } : {}),
    });
  }

  // 4. File content pattern check
  // 192 Phase 3 (task 4): split flat rules by exact-path snapshot coverage —
  // covered rules judge the SAME captured bytes as the domain verdict;
  // uncovered/disk rules keep the original read path.
  const flatRules = rules.fileContentPattern;
  if (flatRules && flatRules.length > 0 && snapshotLookup) {
    const diskRules: NonNullable<typeof flatRules> = [];
    for (const rule of flatRules) {
      const abs = path.isAbsolute(rule.path) ? rule.path : path.join(projectRoot, rule.path);
      const captured = !/[*?]/.test(rule.path) ? snapshotLookup(abs) : undefined;
      if (captured !== undefined) {
        const r = await verifyFileContentPattern([rule], projectRoot, logError, { textOverride: captured });
        if (!r.passed) {
          failures.push({ ruleType: "fileContentPattern", detail: r.detail });
        }
      } else {
        diskRules.push(rule);
      }
    }
    if (diskRules.length > 0) {
      const fcResult = await verifyFileContentPattern(diskRules, projectRoot, logError);
      if (!fcResult.passed) {
        failures.push({ ruleType: "fileContentPattern", detail: fcResult.detail });
      }
    }
  } else {
    const fcResult = await verifyFileContentPattern(flatRules, projectRoot, logError);
    if (!fcResult.passed) {
      failures.push({ ruleType: "fileContentPattern", detail: fcResult.detail });
    }
  }

  // 5. Keyword check (legacy)
  if (rules.keywords.length > 0) {
    const kwResult = verifyRequiredKeywords(rules.keywords, rules.mode, assistantMessages);
    if (!kwResult.passed) {
      failures.push({ ruleType: "keywords", detail: kwResult.detail });
    }
  }

  return {
    passed: failures.length === 0,
    failures,
  };
}

/**
 * Options for structured verification within runVerification.
 */
export interface RunVerificationOptions {
  /** Dependency-injected shell execution function (replaces child_process.execSync) */
  execFn?: ExecFn;
  /** Override verify.md path; takes precedence over stage config verifyFile */
  verifyFile?: string;
  /** Optional audit log callback override (defaults to auto-constructed closure from meta.pipelineId) */
  logError?: AuditLogFn;
  /** Tool call records for selfVerifySkip (extracted from session by agent-settled) */
  toolCallRecords?: Array<{ name: string; command?: string; exitCode?: number; success?: boolean; ts: number }>;
  /**
   * Content-pattern rules to defer (skip) for this single verify execution.
   * When a rule's { path, pattern } exactly matches an entry here, the rule is
   * excluded from execution. Used by confirm gate to prevent the plan marker
   * rule from blocking verification when the marker will be written later by
   * the confirm gate (C2 ordering fix). Does NOT modify verify.md or hasCustom.
   */
  deferContentPatterns?: { path: string; pattern: string }[];
  /**
   * 192 Phase 3 (task 4): optional exact-path snapshot lookup forwarded to
   * the groups engine and flat fileContentPattern evaluation. When the
   * lookup returns content for a rule's resolved absolute path, that captured
   * snapshot is judged instead of re-reading the file — domain verdict and
   * groups share ONE snapshot (no double-read window). Internally produced
   * by runVerification for active design-review contexts.
   */
  snapshotLookup?: (absPath: string) => string | undefined;
  /** 267: UI channels for the quality gate (notify + model wake). */
  qualityUi?: QualityUi;
  /** 267: session adapter used to persist feedback markers for quality outcomes. */
  session?: { updateMeta(patch: Partial<SessionMeta>): unknown };
}

/**
 * Pattern to match VERIFIED_COMMANDS protocol in task result text.
 * Format: `VERIFIED_COMMANDS: cmd1,cmd2,cmd3`
 * Each command token is trimmed and non-empty entries are kept.
 */
const VERIFIED_COMMANDS_PATTERN = /^VERIFIED_COMMANDS:\s*(.+)$/m;

/**
 * A verified command record parsed from VERIFIED_COMMANDS protocol.
 * Extends the standard tool call record shape with a selfReported flag.
 */
export interface VerifiedCommandRecord {
  name: string;
  command?: string;
  exitCode?: number;
  success?: boolean;
  /**
   * Timestamp is set to 0 for self-reported commands so that the file-change
   * invalidation rule in command-verifier (matchTs comparison) always works:
   * any write/edit with ts > 0 will invalidate the self-reported match.
   * Using Date.now() would make invalidation impossible (no record can be
   * later than "now").
   */
  ts: number;
  /** True when the command was self-reported via VERIFIED_COMMANDS protocol (not from actual tool call) */
  selfReported: true;
}

/**
 * Parses VERIFIED_COMMANDS protocol lines from assistant messages.
 * Phase 6 (139): Recognizes sub-agent self-verification commands
 * reported via task result text.
 *
 * Security: ts is set to 0 (not Date.now()) so that file-change invalidation
 * in command-verifier (matchTs comparison) correctly invalidates self-reported
 * commands when any subsequent write/edit occurs in the session.
 *
 * @param messages - Array of assistant message strings
 * @returns Array of parsed command records with selfReported=true flag
 */
export function parseVerifiedCommands(
  messages: string[],
): VerifiedCommandRecord[] {
  const records: VerifiedCommandRecord[] = [];

  for (const msg of messages) {
    const match = msg.match(VERIFIED_COMMANDS_PATTERN);
    if (match && match[1]) {
      const cmds = match[1].split(",").map(c => c.trim()).filter(Boolean);
      for (const cmd of cmds) {
        records.push({
          name: "bash",
          command: cmd,
          exitCode: 0,
          success: true,
          // ts=0 ensures file-change invalidation always triggers for self-reported commands
          ts: 0,
          selfReported: true,
        });
      }
    }
  }

  return records;
}

/**
 * Runs the full verification pipeline for a stage:
 * 1. Parse verify.md
 * 2. Run structured rule verification (if new rule types present) or legacy keyword verification
 * 3. Combine structured results into a unified VerifyResult
 *
 * @param config - Pipeline configuration
 * @param meta - Session metadata
 * @param assistantMessages - Aggregated assistant messages
 * @param options - Optional LLM verification options
 */
/**
 * 192 Phase 3: shared verification run result. The domain outcome is produced
 * by the SAME normal entry (agent-settled → runVerification → verifiers);
 * consumers route on `designReviewOutcome`, NEVER on raw `rulePassed`.
 */
export interface VerificationRunResult {
  rulePassed: boolean;
  ruleMissing: string[];
  structuredResult?: StructuredVerifyResult;
  verifyResult?: VerifyResult;
  /** 148 Phase 2: true when verification was skipped due to config errors */
  skipped?: boolean;
  /** 148 Phase 2: human-readable config error details (present when skipped=true) */
  configErrors?: string[];
  /**
   * 192 Phase 3: trusted design-review/update domain outcome, present ONLY
   * when an active design-review context is running for the current stage.
   * Produced from a single content snapshot per consumed deliverable.
   */
  designReviewOutcome?: DesignReviewVerificationOutcome;
  /** Phase 9: rule set source file path (relative to projectRoot) */
  rulesSource?: string;
  /** Phase 9: whether rules were successfully parsed */
  rulesParsed?: boolean;
  /** Phase 9: whether self-verify skip is enabled */
  selfVerifySkip?: boolean;
  /** Phase 9: parse failure reason (present when rules is null due to parse error) */
  parseError?: string;
}

/**
 * Normal verification entry (192 Phase 3 wiring): runs the ordinary rule
 * engine exactly as before, then — when meta carries an ACTIVE running
 * design-review context — produces the trusted domain outcome from the
 * canonical snapshot. A `verify.require=false`, a config-error skip, or a
 * verify override may relax ORDINARY rules but can NEVER skip or replace
 * the trusted domain contract (acceptance: skip cannot fabricate PASS).
 */
export async function runVerification(
  config: PipelineConfig,
  meta: SessionMeta,
  assistantMessages: string[],
  options?: RunVerificationOptions,
): Promise<VerificationRunResult> {
  // 210 Phase 2 (requirement 5.4 whitelist): starting a verification run is a
  // stage progress event — renews the idle clock, never the wall clock.
  touchStageProgress(meta.pipelineId, "verify");
  // 194 Phase 1: the context is derived ONCE and the snapshot set captures
  // every consumed deliverable exactly once (review: report; update: plan +
  // consumed report + standalone receipt). The same bytes are shared with the
  // groups/flat rule engine through an exact-path lookup — no double-read
  // window in which the domain verdict and a rule judge different content.
  const ctx = deriveDomainVerificationContext(meta);
  const capture = ctx ? await captureDesignReviewSnapshots(ctx) : undefined;
  const baseOptions: RunVerificationOptions | undefined = capture
    ? {
        ...options,
        snapshotLookup: options?.snapshotLookup
          ? (p: string) => options.snapshotLookup!(p) ?? capture.lookup(p)
          : capture.lookup,
      }
    : options;
  const base = await runVerificationBase(config, meta, assistantMessages, baseOptions);
  const designReviewOutcome = ctx
    ? await computeDesignReviewDomainOutcome(config, meta, ctx, capture, baseOptions?.execFn)
    : undefined;
  let result: VerificationRunResult = designReviewOutcome
    ? { ...base, designReviewOutcome }
    : base;

  if (qualityGateApplies(config, meta.currentStage) && config.quality) {
    const execFn = baseOptions?.execFn ?? options?.execFn;
    const qualityUi = options?.qualityUi;
    const outcome = await runQualityGate(
      config.quality,
      {
        projectRoot: config.projectRoot,
        reviewDir: docsDirsOf(config).reviewDir,
        round: (meta.verifyAttempts ?? 0) + 1,
        meta,
        workDir: config.piWorkDir,
      },
      {
        ...(execFn ? { execFn } : {}),
        ...(options?.logError ? { logError: options.logError } : {}),
        ...(qualityUi ? { ui: qualityUi } : {}),
        ...(qualityUi?.notify ? { notify: qualityUi.notify } : {}),
        ...(qualityUi?.wake ? { wake: qualityUi.wake } : {}),
        ...(qualityUi?.hasInteractiveUi !== undefined
          ? { hasInteractiveUi: qualityUi.hasInteractiveUi }
          : {}),
        ...(options?.session ? { session: options.session } : {}),
      },
    );
    result = mergeGateOutcome(result, outcome);
  }
  return result;
}

/**
 * 192 Phase 3 / 194 Phase 1: trusted domain outcome over the CURRENT running
 * context. Purely read-only: no meta writes, no dispatch, no stage changes —
 * the owner consumer decides transitions.
 */
async function computeDesignReviewDomainOutcome(
  config: PipelineConfig,
  meta: SessionMeta,
  ctx: TrustedDomainVerificationContext,
  capture?: DesignReviewSnapshotSet,
  /** 235 D10: injected shell execution for the (ii-b) git crosscheck. */
  execFn?: ExecFn,
): Promise<DesignReviewVerificationOutcome | undefined> {
  const state = meta.designReview!;
  const operation = state.operation!;

  if (ctx.kind === "review") {
    // Prefer the shared capture (ONE snapshot for domain + groups).
    let content: string | undefined = capture?.lookup(ctx.reportPath);
    if (content === undefined) {
      try {
        content = await fs.readFile(ctx.reportPath, "utf-8");
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        return {
          kind: "invalid",
          failures: [{ ruleType: "designReviewReport", detail: `current report snapshot unreadable: ${ctx.reportPath} (${detail})`, timestamp: Date.now() }],
        };
      }
    }
    // Contract anchors (single source): verdict/issue shapes are DECLARED in
    // the deployed verify.md; unusable anchors fall back to built-in defaults
    // mirroring the shipped template. Invalid regex is fail-closed downstream.
    const anchors = await loadVerifyContractAnchors(config, "design-review");
    // 193 Phase 1 (task 6): the confirmation mode governing THIS run is
    // resolved once (operation-pinned first) and drives the smart decision
    // gate over the SAME snapshot; the decision is handed to consumers
    // through this outcome so the coordinator never re-reads the report.
    const reviewConfirmMode = resolveDesignReviewConfirmMode(meta, config);
    // a readable PREVIOUS round is the ONLY condition for
    // the ledger requirement — a round whose predecessor left no open items
    // still owes the (empty) restatement ledger. Only a first round / an
    // unreadable predecessor skips the closure, and that skip is audited.
    // Read ONCE (B9): the closure gate consumes the open projection, the
    // coordinator renders the same records into the per-round directive.
    const previous = resolvePreviousOpenFindings({
      planDoc: ctx.planDoc,
      round: ctx.round,
    });
    if (previous === null) {
      // first round OR no readable previous report ⇒ the ledger
      // closure is skipped (audited once per verification, never fail-closed).
      await safeWriteAuditLog("issue_ledger_closure_skipped", {
        pipelineId: ctx.pipelineId,
        stage: "design-review",
        round: String(ctx.round),
        reason: ctx.round <= 1 ? "first_round" : "previous_report_unreadable",
      }, "info");
    }
    const requireIssueLedger = previous !== null;
    const carryOver = previous !== null ? computeOpenSet(previous.records) : [];
    const v = verifyDesignReviewReportSnapshot(content, {
      pipelineId: ctx.pipelineId,
      planDoc: ctx.planDoc,
      round: ctx.round,
      operationId: ctx.operationId,
      inputHash: ctx.inputHash,
    }, {
      verdictPatterns: anchors.anchors.verdict?.patterns,
      issueHeadingPattern: anchors.anchors.issueHeading?.patterns[0],
      smartDecisionMode: reviewConfirmMode === "smart",
      // `requireIssueLedger = previous !== null`; the
      // closure SET is what the open filter decides (an empty set is a legal
      // "no outstanding debt" baseline, not an absent one).
      requireIssueLedger,
      ...(carryOver.length > 0 ? { previousOpenIssues: carryOver } : {}),
    });
    if (v.verdict === "invalid") {
      return {
        kind: "invalid",
        failures: v.failures.map((detail) => ({ ruleType: "designReviewReport", detail, timestamp: Date.now() })),
      };
    }
    const identity = buildDesignReviewIdentity(meta, state, operation);
    if (!identity) {
      return { kind: "invalid", failures: [{ ruleType: "designReviewReport", detail: "current review identity is unresolvable", timestamp: Date.now() }] };
    }
    return {
      kind: "report",
      verdict: v.verdict,
      identity,
      planHash: state.planHash ?? "",
      reportHash: v.reportHash,
      issues: v.issues,
      // 193 Phase 1: smart plan-revision decision verified from the SAME
      // reportHash snapshot (present only on a valid FAIL under smart mode).
      ...(v.verdict === "fail" && v.smartDecision !== undefined ? { smartDecision: v.smartDecision } : {}),
    };
  }

  // kind === "update" — 194 Phase 1: ONE snapshot set supplies the plan bytes,
  // the consumed report bytes and (standalone only) the receipt bytes. Building
  // the validator input from that set is the single place where the OUTPUT
  // binding is interpreted, so "missing receipt" can never degrade into
  // "back-fill the receipt from the plan body".
  const set = capture ?? (await captureDesignReviewSnapshots(ctx));
  // the preparation-time section-hash baseline drives the
  // mechanical scope check; absent (legacy update) ⇒ aggregate check only.
  const evaluated = evaluateUpdateSnapshots(ctx, set, {
    baselineSectionHashes: meta.designReview?.updateBaselineSectionHashes,
  });
  if (!evaluated.ok) {
    return {
      kind: "invalid",
      failures: evaluated.failures.map((detail) => ({ ruleType: "designReviewUpdate", detail, timestamp: Date.now() })),
    };
  }
  // 192 issue 8: the consumed-report snapshot handed to the validator is the
  // SAME bytes the capture bound inputs to (no second file read), so report
  // attribution (snapshot hash vs receipt reportHash + declared **operation**
  // vs the consumed review identity) is enforced inside the evaluator.
  const verdict = validateDesignReviewUpdate(evaluated.input);
  // A `paused` verdict carries no scope evidence (no mechanical check ran), so
  // every consumer reads the scope through this one narrowing.
  const scope = verdict.status === "paused" ? undefined : verdict.scope;
  // a LEGACY receipt aggregates instead of binding
  // per issue — that mode is audited ONCE regardless of the verdict outcome
  // (ready and invalid both consumed a legacy receipt).
  if (scope?.legacy === true) {
    await safeWriteAuditLog("update_receipt_legacy_binding", {
      pipelineId: ctx.pipelineId,
      stage: "design-review",
      round: String(ctx.round),
      status: verdict.status,
      reason: "baseline_section_hashes_missing",
    }, "info");
  }
  if ((scope?.undeclared.length ?? 0) > 0) {
    await safeWriteAuditLog("scope_violation", {
      pipelineId: ctx.pipelineId,
      stage: "design-review",
      round: String(ctx.round),
      declaredPhases: scope !== undefined ? scope.declared.phases.map(String).join(",") : "",
      changedSections: scope !== undefined ? scope.changed.join(",") : "",
      undeclared: scope !== undefined ? scope.undeclared.join(",") : "",
    });
  }
  if (verdict.status === "invalid") {
    return {
      kind: "invalid",
      failures: verdict.failures.map((detail) => ({ ruleType: "designReviewUpdate", detail, timestamp: Date.now() })),
    };
  }
  if (verdict.status === "paused") {
    return { kind: "paused", reason: verdict.reason };
  }
  const identity = buildDesignReviewIdentity(meta, state, operation);
  if (!identity) {
    return { kind: "invalid", failures: [{ ruleType: "designReviewUpdate", detail: "current update identity is unresolvable", timestamp: Date.now() }] };
  }

  // ── 235 D10: the code-directory evidence chain ────────────────────────────
  // `ready` must mean "deliverable changed ∧ code directories unchanged ∧
  // receipt binding holds". The first and third are proven above; this is the
  // second, from two independent channels (guard ledger + git delta).
  const codeDeny = resolveStageCodeDeny(config, meta.currentStage);
  const evidence = await collectCodeDenyEvidence({
    projectRoot: config.projectRoot,
    codeDeny,
    ...(state.codeDenyBaseline !== undefined ? { baseline: state.codeDenyBaseline } : {}),
    granted: readScopedWrites(meta, operation.operationId, meta.pipelineId),
    ...(execFn !== undefined ? { execFn } : {}),
  });
  if (evidence.violations.length > 0) {
    const shown = evidence.violations.slice(0, 20);
    await safeWriteAuditLog("design_review_code_deny_violation", {
      pipelineId: ctx.pipelineId,
      stage: "design-review",
      round: String(ctx.round),
      operationId: operation.operationId,
      evidence: evidence.evidence,
      source: evidence.source,
      paths: shown.join(","),
      truncated: String(evidence.violations.length > shown.length),
    }, "warn");
    return {
      kind: "invalid",
      failures: [{
        ruleType: "designReviewUpdate",
        detail:
          `code_deny_violation — the update wrote inside the code write-deny set (allowedReadOnlyPaths): ${shown.join(", ")}`
          + (evidence.violations.length > shown.length ? ` …+${evidence.violations.length - shown.length}` : ""),
        timestamp: Date.now(),
      }],
    };
  }
  if (evidence.evidence === "none") {
    // 235 DR-1-5: NO evidence is NOT "clean". Certification requires at least
    // one available source; this rides the EXISTING verify_failed semantics
    // (one honest retry-budget attempt, never a false `ready`).
    await safeWriteAuditLog("code_deny_evidence_unavailable", {
      pipelineId: ctx.pipelineId,
      stage: "design-review",
      round: String(ctx.round),
      operationId: operation.operationId,
      crosscheckSkipped: evidence.crosscheckSkipped ?? "-",
    }, "warn");
    return {
      kind: "invalid",
      failures: [{
        ruleType: "designReviewUpdate",
        detail: "code_deny_evidence_unavailable — neither the guard ledger nor the git crosscheck could prove the code directories, so this update cannot be certified",
        timestamp: Date.now(),
      }],
    };
  }
  if (evidence.crosscheckSkipped !== undefined) {
    await safeWriteAuditLog("code_deny_crosscheck_skipped", {
      pipelineId: ctx.pipelineId,
      stage: "design-review",
      round: String(ctx.round),
      operationId: operation.operationId,
      reason: evidence.crosscheckSkipped,
    }, "warn");
  }
  // 235 D10-(iii): the file-set extension of the declared-scope audit. A
  // granted write that is neither a deliverable nor inside the deny set is NOT
  // a failure — it is recorded (throttled) as input for the next review round.
  // `scopeEvidence` passes through unchanged to the coordinator.
  await auditScopedWriteDrift(config, meta, state, codeDeny);

  return {
    kind: "update",
    status: "ready",
    identity,
    reportHash: ctx.reportHash,
    baselinePlanHash: ctx.baselinePlanHash,
    newPlanHash: verdict.newPlanHash,
    // 194 C2: the plan hash alone no longer describes the update's output —
    // the standalone receipt hash rides along for pre-advance revalidation.
    ...(verdict.receiptHash !== undefined ? { receiptHash: verdict.receiptHash } : {}),
    // the declared set for the coordinator's
    // `lastDeclaredScope` persistence (the next review round's directive).
    ...(verdict.scope !== undefined ? { declaredScope: { phases: verdict.scope.declared.phases, sections: verdict.scope.declared.sections } } : {}),
  };
}

/**
 * 235 D10-(iii): record granted writes that are neither a deliverable nor
 * inside the code write-deny set.
 *
 * Deliberately NOT a verdict input: the update's write domain legitimately
 * spans the whole project minus the deny set, so such a write is authorized.
 * It is still the interesting signal for the next review round, so it is
 * recorded (throttled per operation — verification can run many times for the
 * same operation) while `scopeEvidence` passes through unchanged.
 */
async function auditScopedWriteDrift(
  config: PipelineConfig,
  meta: SessionMeta,
  state: DesignReviewState,
  codeDeny: readonly string[],
): Promise<void> {
  const operation = state.operation;
  if (!operation) return;
  const drift = selectWriteDrift({
    granted: readScopedWrites(meta, operation.operationId, meta.pipelineId),
    codeDeny,
    // Deliverables are EXPECTED writes — plan, review report and (standalone
    // updates) the pinned receipt. Relative form matches the ledger's paths.
    deliverables: [
      ...(state.planDoc ? [state.planDoc] : []),
      ...(state.reportDoc ? [state.reportDoc] : []),
      ...(state.reviewInputReceipt?.reportDoc ? [state.reviewInputReceipt.reportDoc] : []),
      ...(operation.updateArtifact?.receiptDoc ? [operation.updateArtifact.receiptDoc] : []),
    ]
      .map((abs) => toProjectRelative(config.projectRoot, abs))
      .filter((rel): rel is string => rel !== null),
  });
  if (drift.length === 0) return;
  // Throttled: one line per operation per window, so N verifications of the
  // same operation never flood the log.
  if (!shouldEmitWithinWindow(`write-drift:${operation.operationId}`, AUDIT_THROTTLE_WINDOW_MS)) return;
  const shown = drift.slice(0, 20);
  await safeWriteAuditLog("design_review_write_drift", {
    stage: "design-review",
    round: String(state.round),
    operationId: operation.operationId,
    paths: shown.join(","),
    truncated: String(drift.length > shown.length),
  }, "info");
}

async function runVerificationBase(
  config: PipelineConfig,
  meta: SessionMeta,
  assistantMessages: string[],
  options?: RunVerificationOptions,
): Promise<VerificationRunResult> {
  const stageConfig = config.stages[meta.currentStage];
  const verifyConfig = stageConfig.verify;

  if (!verifyConfig || !verifyConfig.require) {
    return {
      rulePassed: true,
      ruleMissing: [],
    };
  }

  // Override from options takes precedence over stage config.
  // Path resolution is a single source (resolveVerifyFilePath) shared with the
  // contract loader (Phase 2 / 176, DRY).
  const verifyPath = resolveVerifyFilePath(config, meta.currentStage, options?.verifyFile);

  // 148 Phase 2: diagnose verify.md config AFTER parsing (M4 fix).
  // Previously diagnose ran before parseVerifyFile causing:
  // - double fs.readFile + parseFrontmatter (performance)
  // - TOCTOU window between diagnose and parse (correctness)
  // Now parse first, then diagnose — single-read path (see raw content reuse below).
  const { rules, parseError } = await parseVerifyFile(verifyPath);

  // M4 fix: diagnose using the same file. When parseVerifyFile has already read
  // the file, we still call diagnoseVerifyConfig (which re-reads — acceptable
  // for small config files). The key fix is ordering: diagnose AFTER parse
  // eliminates the TOCTOU window.
  const diagnosis = await diagnoseVerifyConfig(verifyPath);
  if (!diagnosis.ok) {
    return {
      rulePassed: false,
      ruleMissing: [],
      skipped: true,
      configErrors: diagnosis.errors.map(e => e.detail),
    };
  }

  // Build audit log closure: injects pipelineId into every error-level audit entry
  const logError: AuditLogFn = options?.logError ??
    ((stage, msg) => safeWriteAuditLog(stage, { pipelineId: meta.pipelineId, ...msg }, "error"));

  // Default structured result when no structured rules exist
  let structuredResult: StructuredVerifyResult = { passed: true, failures: [] };

  // Phase 9: compute rule set identity fields
  const rulesSource = path.relative(config.projectRoot, verifyPath);
  const rulesParsed = rules !== null;
  const selfVerifySkip = verifyConfig.selfVerifySkip === true;

  // Task 3: When parse fails, write verify_config_skip audit event
  if (!rules && parseError) {
    await safeWriteAuditLog("verify_config_skip", {
      pipelineId: meta.pipelineId,
      stage: meta.currentStage,
      reason: parseError,
      rulesSource,
    });
  }

  if (!rules) {
    // No rules defined — structured-only path, no LLM fallback (Q6-B)
    const verifyResult: VerifyResult = { structured: structuredResult, overallPassed: false };

    return {
      rulePassed: false,
      ruleMissing: [],
      verifyResult,
      rulesSource,
      rulesParsed,
      selfVerifySkip,
      parseError,
    };
  }

  // Resolve {requirementDoc} placeholders in rule paths using session metadata
  let resolvedRules = resolvePlaceholders(rules, meta);

  // Replace plan doc glob with concrete path (only for plan stage)
  resolvedRules = await applyConcreteStageDocPaths(resolvedRules, config, meta);

  // Defer content-pattern rules that match the caller's deferContentPatterns list.
  // This is a per-execution skip — does not touch verify.md or hasCustom state.
  // Used by confirm gate to prevent the plan marker rule from blocking verification
  // when the marker will be written later by the confirm gate (C2 ordering fix).
  //
  // Glob-aware matching: `applyConcreteStageDocPaths` above replaces plan doc globs
  // (e.g. `docs/design/*_Plan.md`) with the concrete relative path (e.g.
  // `docs/design/162_Confirm_Plan.md`). The caller's defer entries may still use the
  // glob form. We resolve globs in the defer list using the same concrete path
  // derivation so that pattern equality comparison works on both glob and non-glob inputs.
  const deferList = options?.deferContentPatterns;
  let deferredCount = 0;
  if (deferList && deferList.length > 0) {
    // Resolve plan doc globs in defer entries so they match resolvedRules paths
    let resolvedDeferList = deferList;
    if (meta.currentStage === "plan") {
      const planDocPath = await resolvePlanDocPath(config, meta);
      if (planDocPath) {
        const relPlanDoc = path.relative(config.projectRoot, planDocPath);
        resolvedDeferList = deferList.map((d) => ({
          ...d,
          path: isPlanDocGlob(d.path) ? relPlanDoc : d.path,
        }));
      }
    }

    const matchesDefer = (rulePath: string, pattern: string): boolean =>
      resolvedDeferList.some((d) => d.path === rulePath && d.pattern === pattern);

    // Flat fileContentPattern (legacy path) — behavior unchanged.
    if (resolvedRules.fileContentPattern) {
      const original = resolvedRules.fileContentPattern;
      const filtered = original.filter((r) => !matchesDefer(r.path, r.pattern));
      deferredCount += original.length - filtered.length;
      if (filtered.length !== original.length) {
        resolvedRules = { ...resolvedRules, fileContentPattern: filtered };
      }
    }

    // Phase 1 / 176: penetrate groups — remove matching patterns from nodes;
    // drop emptied nodes; keep emptied groups (always-pass semantics).
    if (resolvedRules.groups) {
      const nextGroups = resolvedRules.groups.map((group) => ({
        ...group,
        rules: group.rules
          .map((node): VerifyGroupRuleNode | null => {
            if (!node.patterns || node.patterns.length === 0) return node;
            const effectivePath = node.path ?? resolvedRules.path ?? "";
            const kept = node.patterns.filter((p) => !matchesDefer(effectivePath, p));
            deferredCount += node.patterns.length - kept.length;
            if (kept.length === 0) return null;
            return { ...node, patterns: kept };
          })
          .filter((node): node is VerifyGroupRuleNode => node !== null),
      }));
      resolvedRules = { ...resolvedRules, groups: nextGroups };
    }

    if (deferredCount > 0) {
      await safeWriteAuditLog("verify_rule_deferred", {
        pipelineId: meta.pipelineId,
        stage: meta.currentStage,
        deferredCount: String(deferredCount),
      }, "info");
    }
  }

  // Detect unresolved {requirementDoc} placeholders (L2-A: explicit failure instead of EISDIR)
  const unresolvedPlaceholder = /\{requirementDoc\}/;
  const groupsContainPlaceholder = (re: RegExp): boolean =>
    !!resolvedRules.groups?.some((group) =>
      (group.when !== undefined && re.test(group.when)) ||
      (resolvedRules.path !== undefined && re.test(resolvedRules.path)) ||
      group.rules.some((node) =>
        (node.path !== undefined && re.test(node.path)) ||
        (node.patterns?.some((p) => re.test(p)) ?? false),
      ),
    );
  const unresolvedRuleType =
    (resolvedRules.requiredFiles?.some(p => unresolvedPlaceholder.test(p)) ? "requiredFiles" : null) ??
    (resolvedRules.fileContentPattern?.some(r => unresolvedPlaceholder.test(r.path)) ? "fileContentPattern" : null) ??
    (resolvedRules.path && unresolvedPlaceholder.test(resolvedRules.path) ? "fileContentPattern" : null) ??
    (groupsContainPlaceholder(unresolvedPlaceholder) ? "fileContentPattern" : null);
  if (unresolvedRuleType) {
    const structuredResult: StructuredVerifyResult = {
      passed: false,
      failures: [{
        ruleType: unresolvedRuleType,
        // Phase 4 (Bug 4-A): append remediation hint — run /pipeline-start with doc_file
        detail: `requirementDoc not set, cannot resolve {requirementDoc} verify rule path. Run /pipeline-start <doc_file> to set requirementDoc`,
      }],
    };
    const verifyResult: VerifyResult = { structured: structuredResult, overallPassed: false };
    return {
      rulePassed: false,
      ruleMissing: [],
      structuredResult,
      verifyResult,
    };
  }

  // Detect unresolved {pipelineId} placeholder — symmetric guard with requirementDoc.
  // When pipelineId is missing, the verify rule pattern would otherwise fail with
  // a cryptic "pattern not found" error instead of a clear remediation message.
  const unresolvedPipelineId = /\{pipelineId\}/;
  const unresolvedPipelineIdRuleType =
    (resolvedRules.requiredFiles?.some(p => unresolvedPipelineId.test(p)) ? "requiredFiles" : null) ??
    (resolvedRules.fileContentPattern?.some(r => unresolvedPipelineId.test(r.path) || unresolvedPipelineId.test(r.pattern)) ? "fileContentPattern" : null) ??
    (resolvedRules.path && unresolvedPipelineId.test(resolvedRules.path) ? "fileContentPattern" : null) ??
    (groupsContainPlaceholder(unresolvedPipelineId) ? "fileContentPattern" : null);
  if (unresolvedPipelineIdRuleType) {
    const structuredResult: StructuredVerifyResult = {
      passed: false,
      failures: [{
        ruleType: unresolvedPipelineIdRuleType,
        detail: `pipelineId not set, cannot resolve {pipelineId} verify rule. Run /pipeline-start to initialize a pipeline and generate pipelineId`,
      }],
    };
    const verifyResult: VerifyResult = { structured: structuredResult, overallPassed: false };
    return {
      rulePassed: false,
      ruleMissing: [],
      structuredResult,
      verifyResult,
    };
  }

  // 192 Phase 3 (task 4, issue-2 fix): fail-closed identity-placeholder guard
  // for design-review. Identity patterns are substituted from the AUTHORITATIVE
  // narrowed meta state (see substituteDesignReviewIdentityPlaceholders); a
  // leftover {planDoc}/{round}/{operationId}/{inputHash} means the state cannot
  // provide that value — explicit verification failure (missing contract →
  // invalid), never a silently-matching-as-literal non-match.
  if (meta.currentStage === "design-review" && meta.designReview) {
    const unresolvedDr = /\{(?:planDoc|round|operationId|inputHash)\}/;
    const drPlaceholderHit =
      (resolvedRules.requiredFiles?.some((p) => unresolvedDr.test(p)) ? "requiredFiles" : null) ??
      (resolvedRules.fileContentPattern?.some((r) => unresolvedDr.test(r.pattern) || unresolvedDr.test(r.path)) ? "fileContentPattern" : null) ??
      (resolvedRules.groups?.some((g) =>
        (g.when !== undefined && unresolvedDr.test(g.when)) ||
        g.rules.some((n) =>
          (n.path !== undefined && unresolvedDr.test(n.path)) ||
          (n.patterns?.some((p) => unresolvedDr.test(p)) ?? false),
        ),
      ) ? "fileContentPattern" : null);
    if (drPlaceholderHit) {
      const structuredResult: StructuredVerifyResult = {
        passed: false,
        failures: [{
          ruleType: drPlaceholderHit,
          detail: "design-review identity placeholder unresolvable from authoritative session state (fail-closed)",
        }],
      };
      const verifyResult: VerifyResult = { structured: structuredResult, overallPassed: false };
      return {
        rulePassed: false,
        ruleMissing: [],
        structuredResult,
        verifyResult,
        rulesSource,
        rulesParsed,
        selfVerifySkip,
      };
    }
  }

  // Check if any structured (non-keyword) rules are defined
  const hasStructuredRules =
    (resolvedRules.requiredFiles && resolvedRules.requiredFiles.length > 0) ||
    (resolvedRules.requiredCommands && resolvedRules.requiredCommands.length > 0) ||
    !!resolvedRules.requiredGit ||
    (resolvedRules.fileContentPattern && resolvedRules.fileContentPattern.length > 0) ||
    (resolvedRules.groups && resolvedRules.groups.length > 0);

  if (hasStructuredRules) {
    // Phase 6 (139): merge VERIFIED_COMMANDS from task result text with toolCallRecords
    const verifiedCmds = parseVerifiedCommands(assistantMessages);
    const mergedRecords = [
      ...(options?.toolCallRecords ?? []),
      ...verifiedCmds,
    ];

    // Use the structured rule engine
    structuredResult = await executeStructuredRules(
      resolvedRules,
      config.projectRoot,
      assistantMessages,
      options?.execFn,
      logError,
      mergedRecords.length > 0 ? mergedRecords : undefined,
      verifyConfig.selfVerifySkip === true,
      meta.stageStartTime,
      meta.currentStage,
      // 192 Phase 3 (task 4): shared exact-path snapshot for groups/flat rules
      options?.snapshotLookup,
      rulesSource,
    );
  } else {
    // Legacy path: keyword-only rules
    const ruleResult = ruleVerify(resolvedRules, assistantMessages);
    if (!ruleResult.passed) {
      structuredResult = {
        passed: false,
        failures: [{ ruleType: "keywords", detail: `Missing keywords: ${ruleResult.missing.join(", ")}` }],
      };
    }
  }

  // 210 Phase 6: reconcile the DECLARED commit evidence (the develop-commit doc)
  // against git facts AFTER the structured rules, BEFORE the verdict combine.
  // Switch OFF (default): violations are warn-audited only — the verdict stays
  // on the baseline. Switch ON: violations fold into the failure set and ride
  // the existing retry / circuit-breaker machinery. Absent evidence never
  // false-blocks (see commit-proof.ts fail-open rules).
  //
  // 225 Phase 1 (T2/Q2-A): the switch default binds to the COMMIT CONTRACT
  // (same Phase 0 judgement, covers both flat and groups schemas) — a stage
  // whose verify spec requires a commit now enforces proof by default.
  const proofFailures = await reconcileCommitProof(config, meta, verifyConfig, options?.execFn, {
    requiresCommit: hasCommitRequirement(resolvedRules),
  });
  if (proofFailures.length > 0) {
    structuredResult = {
      ...structuredResult,
      passed: false,
      failures: [...structuredResult.failures, ...proofFailures],
    };
  }

  // 225 Phase 5 (T4/Q9-A): assert the branch/stash baselines folded into the
  // SAME failure set (rides the existing retry / circuit-breaker machinery).
  const invariantFailures = await reconcileGitInvariants(config, meta, verifyConfig, options?.execFn);
  if (invariantFailures.length > 0) {
    structuredResult = {
      ...structuredResult,
      passed: false,
      failures: [...structuredResult.failures, ...invariantFailures],
    };
  }

  // Combine results: structured-only path (Q6-B: LLM layer removed)
  const overallPassed = structuredResult.passed;
  const verifyResult: VerifyResult = { structured: structuredResult, overallPassed };

  if (overallPassed) {
    return {
      rulePassed: true,
      ruleMissing: [],
      structuredResult,
      verifyResult,
      rulesSource,
      rulesParsed,
      selfVerifySkip,
    };
  }

  // Collect missing keyword info for backward compat
  const keywordFailures = structuredResult.failures.filter(f => f.ruleType === "keywords");
  const ruleMissing = keywordFailures.length > 0
    ? resolvedRules.keywords.filter(kw => !assistantMessages.join("\n").includes(kw))
    : [];

  return {
    rulePassed: false,
    ruleMissing,
    structuredResult,
    verifyResult,
    rulesSource,
    rulesParsed,
    selfVerifySkip,
  };
}

/**
 * P1: Pre-check required files before running full verification.
 * Returns early if requiredFiles are not yet produced, avoiding
 * false-negative verification failures and freeze triggers.
 *
 * @param config - Pipeline configuration
 * @param meta - Current session metadata
 * @returns Object with passed flag and missing file list
 */
export async function precheckRequiredFiles(
  config: PipelineConfig,
  meta: SessionMeta,
): Promise<{ passed: boolean; missing: string[] }> {
  const stageConfig = config.stages[meta.currentStage];
  const verifyConfig = stageConfig.verify;

  // No verify config or verify not required → precheck passes
  if (!verifyConfig || !verifyConfig.require) {
    return { passed: true, missing: [] };
  }

  const verifyPath = resolveVerifyFilePath(config, meta.currentStage);

  // Parse verify.md to extract requiredFiles rules
  const { rules, parseError } = await parseVerifyFile(verifyPath);

  // No rules → precheck passes
  if (!rules) {
    return { passed: true, missing: [] };
  }

  // Resolve {requirementDoc} placeholders before checking files
  // This ensures precheck behavior is consistent with runVerification
  let resolvedRules = resolvePlaceholders(rules, meta);

  // Replace plan doc glob with concrete path (only for plan stage)
  resolvedRules = await applyConcreteStageDocPaths(resolvedRules, config, meta);

  // Collect required file paths from both flat requiredFiles and groups.
  // Phase 0/176 fix: v6 templates place requiredFile nodes inside groups,
  // inheriting the file-level `path` when the node has no explicit path.
  const allRequiredPaths: string[] = [];

  // Flat requiredFiles (legacy templates)
  if (resolvedRules.requiredFiles && resolvedRules.requiredFiles.length > 0) {
    allRequiredPaths.push(...resolvedRules.requiredFiles);
  }

  // Groups-based requiredFile nodes (v6 templates)
  if (resolvedRules.groups) {
    for (const group of resolvedRules.groups) {
      for (const node of group.rules) {
        if (node.type === "requiredFile") {
          // Node path inherits from file-level rules.path when absent
          const effectivePath = node.path ?? resolvedRules.path;
          if (effectivePath) {
            allRequiredPaths.push(effectivePath);
          }
        }
      }
    }
  }

  // No required files found → precheck passes
  if (allRequiredPaths.length === 0) {
    return { passed: true, missing: [] };
  }

  // Check if required files exist
  const result = await verifyRequiredFiles(allRequiredPaths, config.projectRoot);

  if (result.passed) {
    return { passed: true, missing: [] };
  }

  // Extract missing files from detail message
  // verifyRequiredFiles returns detail like "Missing files: file1, file2"
  const missingMatch = result.detail.match(/Missing files:\s*(.+)/);
  const missing = missingMatch
    ? missingMatch[1].split(",").map(s => s.trim())
    : allRequiredPaths;

  return { passed: false, missing };
}

/**
 * Checks whether a line at the given index is inside a fenced code block.
 * Lightweight scan: toggles inCode state on ``` fences encountered before
 * the target line. Does not distinguish language-tagged fences.
 *
 * @param content - Full file content
 * @param lineIndex - Character offset of the line to check
 * @returns true if the line is inside a fenced code block
 */
function isInsideFencedCodeBlock(content: string, lineIndex: number): boolean {
  // Scan from start to lineIndex, counting ``` occurrences
  const before = content.substring(0, lineIndex);
  const fenceMatches = before.match(/^```/gm);
  // Odd number of fences = inside a code block
  return (fenceMatches?.length ?? 0) % 2 === 1;
}

/** TRUE when `marker` occurs at a line start outside any fenced code block. */
function hasMarkerAtLineStart(content: string, marker: string): boolean {
  // Build regex: escape marker, anchor to line start, multiline flag
  const escapedMarker = escapeRegExp(marker);
  const regex = new RegExp(`^${escapedMarker}`, "mg");
  let match: RegExpExecArray | null;
  while ((match = regex.exec(content)) !== null) {
    // If this match is outside a fenced code block, marker is present
    if (!isInsideFencedCodeBlock(content, match.index)) {
      return true;
    }
  }
  return false;
}

/**
 * Prechecks whether the interactive completion marker has been written
 * to the requirement document. Returns true if ANY configured alias is found
 * as a **line-start heading** (anchored to `^` in multiline mode) and is NOT
 * inside a fenced code block.
 *
 * This fixes the 88_Feat accident where inline backtick references to the
 * marker (e.g., the shipped model-confirmation marker) triggered a false positive via
 * `content.includes(marker)`.
 *
 * Returns false (treated as "not yet complete") when:
 * - requirementDoc is not set in session meta
 * - The file cannot be read (missing, permission error, etc.)
 * - No marker alias is found at any line start
 * - The marker is only found inside a fenced code block
 *
 * @param meta - Current session metadata
 * @param marker - The completion marker text (or bilingual alias array) to search for
 * @param projectRoot - Project root for resolving relative requirementDoc paths
 */
export async function precheckCompletionMarker(
  meta: Pick<SessionMeta, "requirementDoc">,
  marker: string | string[],
  projectRoot: string,
): Promise<boolean> {
  const markers = normalizeMarkers(marker);
  if (!meta.requirementDoc || markers.length === 0) {
    return false;
  }

  const docPath = path.isAbsolute(meta.requirementDoc)
    ? meta.requirementDoc
    : path.join(projectRoot, meta.requirementDoc);

  try {
    const content = await fs.readFile(docPath, "utf-8");
    return markers.some((m) => hasMarkerAtLineStart(content, m));
  } catch {
    return false;
  }
}

/**
 * Prechecks whether the clarify stage is in "await-answer" state.
 * Only effective for the clarify stage; returns { awaiting: false } for all other stages.
 *
 * Reads the requirement document and reuses deriveClarifyForwardArgs to determine
 * whether the latest round is waiting for a user answer. If so, verification
 * should be deferred (the user needs to write the answer in the document first).
 *
 * @param config - Pipeline configuration (used for projectRoot)
 * @param meta - Current session metadata
 * @returns Object with awaiting flag and optional round number
 */
export async function precheckClarifyAwaitAnswer(
  config: PipelineConfig,
  meta: SessionMeta,
): Promise<{ awaiting: boolean; round?: number }> {
  // Only effective for clarify stage
  if (meta.currentStage !== "clarify") {
    return { awaiting: false };
  }

  if (!meta.requirementDoc) {
    return { awaiting: false };
  }

  const docPath = path.isAbsolute(meta.requirementDoc)
    ? meta.requirementDoc
    : path.join(config.projectRoot, meta.requirementDoc);

  try {
    const content = await fs.readFile(docPath, "utf-8");

    // Phase 2 / 176 + 221 (INV-4): the clarify anchors are resolved from the
    // job JSON → deployed verify.md → defaults, exactly like the auto chain.
    // A job that only declares custom rounds/answers used to be ignored here,
    // so the injector asked for A while this precheck parsed B.
    const runtime = await loadClarifyRuntimeAnchors(config);
    if (!runtime.anchorsConfigured) {
      await safeWriteAuditLog("contract_anchor_unavailable", {
        pipelineId: meta.pipelineId,
        stage: "clarify",
        missingKeys: "roundHeading",
        issues: runtime.issues.join("; "),
      }, "error");
      return { awaiting: false };
    }
    // Log non-roundHeading issues for audit without changing behavior
    if (runtime.issues.length > 0) {
      await safeWriteAuditLog("contract_anchor_issues", {
        pipelineId: meta.pipelineId,
        stage: "clarify",
        issues: runtime.issues.join("; "),
      }, "warn");
    }

    // Lazy import to avoid circular dependency at module level
    const { deriveClarifyForwardArgs } = await import("../utils/clarify-args");
    const result = deriveClarifyForwardArgs(content, runtime.forward);
    if (result.kind === "await-answer") {
      return { awaiting: true, round: result.round };
    }
    return { awaiting: false };
  } catch {
    // Fail-open: if we can't read the doc, don't defer (proceed to verify)
    return { awaiting: false };
  }
}

// ─── Re-export compatibility layer (Phase 5 / 161_Feat) ──────────────────────
// Consumers and tests import these symbols from auto-verifier; re-exporting
// here avoids breaking any existing import paths.
export {
  parseFrontmatter,
  stripYamlQuotes,
  unescapeYamlString,
  KNOWN_FRONTMATTER_KEYS,
  type VerifyRules,
  type VerifyGroup,
  type VerifyGroupRuleNode,
  type VerifyRuleNodeType,
  type RequiredCommand,
  type RequiredGitRules,
  type FileContentRule,
} from "./verify-frontmatter";

export {
  resolvePlaceholders,
  resolvePlanDocPath,
  planDocHasConfirmMarker,
  applyConcreteStageDocPaths,
  substituteDesignReviewIdentityPlaceholders,
  isPlanDocGlob,
  isCommitDocGlob,
  isReviewDocGlob,
} from "./verify-path-resolver";

export {
  diagnoseVerifyConfig,
  type VerifyConfigErrorCode,
  type VerifyConfigError,
  type VerifyConfigDiagnosis,
} from "./verify-config-diagnosis";
