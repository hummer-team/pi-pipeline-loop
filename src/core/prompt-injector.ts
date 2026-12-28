/**
 * @module prompt-injector
 * Factory for the `before_agent_start` hook.
 * Composes an 11-part system prompt appended after the pi base system prompt,
 * providing context references, domain skills, stage skills, loop status,
 * pipeline status, verification failures, verify tool guidance, write scope,
 * stage executor scheduling, plugin default deliverables, and smart confirm
 * guidance (Phase 5: 162, plan/review smart mode only).
 *
 * Injection method (D3): Plugin prompt is appended after `ctx.getSystemPrompt()`
 * (pi base + prior plugin modifications), separated by `\n\n---\n\n`.
 * When ctx.getSystemPrompt is unavailable, returns plugin prompt directly.
 *
 * 194 Phase 2 (C4): the base is first stripped of plugin-owned regions
 * (`pipeline-prompt-boundary`) and the final plugin content is wrapped in
 * paired runtime-context markers before appending — repeated injections and
 * prompt-inheriting child sessions never stack or keep stale instructions.
 *
 * Requirement document (D1/D2): Full-text injection removed. When in clarify stage
 * and meta.requirementDoc exists, the document path is included in context_reference
 * (REQUIRED CONTEXT FILES) for the agent to read via the read tool.
 */

import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import type { ExecFn, PipelineConfig, Hook, SessionMeta, StageConfig, PipelineStage } from "../types";
import type { BeforeAgentStartEventResult } from "@earendil-works/pi-coding-agent";
import { ALLOWED_WRITE_ALL, AUDIT_THROTTLE_WINDOW_MS, ACTIVE_SPAWN_TTL_MS, COMMIT_DOC_NAMING_CONSTRAINT, PLAN_DOC_NAMING_CONSTRAINT, DEFAULT_BASH_DESTRUCTIVE_PROMPT_MAX } from "../constants";
import { docsDirsOf, renderDocsPathTokens } from "../docs-paths";
import {
  resolveClarifyPromptMarkers,
  substituteClarifyMarkerPlaceholders,
} from "./auto-pipeline/clarify-prompt-markers";
import { planDocRelPathFromRequirementDoc } from "./naming/doc-naming";
import { loadGitignoreInfo } from "../utils/gitignore";
import { safeWriteAuditLog, safeWritePromptSnapshot, setAuditPipelineContext } from "../utils/auditLog";
import { shouldEmitWithinWindow } from "../utils/audit-throttle";
import { computeStringHash } from "../utils/hash";
import { isFrozen, getFlowState, formatFrozenReason, formatDecisionMenuHint, freezeAndPrompt } from "./flow-state";
import { isDormant } from "./dormancy";
import { probeAgentState } from "../utils/subagents-introspect";
import { detectLastRunHealth, extractLastUserMessageText } from "./session-state";
import { parseClarifyTurnArgs } from "../utils/clarify-args";
import { resolveAgentMention } from "../utils/subagent-rpc";
import { getStagePrompt, renderStageTemplate, loadPromptConfig } from "./prompt-config";
// 210 Phase 6: deterministic review change evidence (review stage only).
import { buildReviewChangeEvidence } from "./review-change-evidence";
// 268: review-entry quality scan findings section (review stage only).
import { buildQualityScanContext } from "./quality/review-scan";
// 193 Phase 1 (task 4): the smart decision guidance builder is the SAME one
// the review-dispatch exact prompt uses — one protocol source of truth.
import { buildDesignReviewSmartGuidanceSection } from "./design-review/smart-prompt";
// 219 Phase 6: "task continuity" section (plugin hard judgement, prompt only states it).
import { decideContinuity } from "./auto-pipeline/continuity";
import { resolveContinuityState } from "./auto-pipeline/config-overlay";
// 193 Phase 3 (task 8): ONE read-only view for the decision-pending pause,
// shared with pipeline-state / pipeline-status / pipeline-ui displays.
import {
  buildDesignReviewPendingDecisionView,
  formatDesignReviewPendingDecision,
  DESIGN_REVIEW_PENDING_READONLY_NOTICE,
  DESIGN_REVIEW_PENDING_RESUME_INSTRUCTION,
} from "./design-review/decision-display";
import { resolvePiWorkDir, resolveDomainSkillCandidates, resolveGitignoreSkipDirs } from "../utils/work-dir";
import { buildProtectedPaths, resolveGitModifyPolicy } from "../utils/protect";
// 225 Phase 0: commit-contract elevation (idempotent per config object) +
// the frozen gate when the contract stage explicitly opted out.
import { ensureCommitContractElevation } from "./commit-contract";
// 194 Phase 2 (task 4 / C4): plugin-owned prompt boundary shared by the yml,
// fallback, and default rendering paths.
import {
  stripPluginPromptContent,
  wrapPluginRuntimeContext,
  PLUGIN_PROMPT_SEPARATOR,
} from "./pipeline-prompt-boundary";
import {
  resolveDesignReviewWritePolicy,
  describeWriteScope,
} from "./design-review/write-policy";
import type { RuntimeCtx } from "./runtime-ctx";
import { effectiveMax, remainingRoundsOf } from "../utils/stage-visit";
// 227 Phase 4 (D-3): the unattended auto-job contract section.
import { buildUnattendedSection } from "./auto-pipeline/unattended-guidance";
// 261 W2: stage-scoped SOP core rules derived single-source from references.
import { buildSopCoreSection } from "./sop-core-rules";

/**
 * Builds Part 1: Context Reference.
 * Includes the previous stage's summary (both "valid" and "pending" status),
 * any context files associated with the current stage, and (for clarify stage)
 * the requirement document path for the agent to read via the read tool (D2).
 *
 * Bug 3.1 fix: "pending" summaries are also included so the review stage
 * can access the develop deliverable even when the summary has not yet been
 * validated (e.g., during the first review cycle).
 *
 * @param config - Pipeline configuration (for projectRoot)
 * @param meta - Current session metadata
 * @returns Prompt section string, or null if no context files to reference
 */
function buildContextReference(
  config: PipelineConfig,
  meta: SessionMeta,
): string | null {
  const prevStage = meta.previousStage;
  const prevSummary = prevStage ? meta.summaries[prevStage] : undefined;
  // Use Set for deduplication: prevSummary.path and contextFiles may reference
  // the same file (e.g. when the summary is also listed as a context file).
  // Dedup prevents the agent from being asked to read the same file twice.
  const filesToReadSet = new Set<string>();

  // Clarify/plan stage: include requirement document path at the top (D2)
  // Phase 1 (169): plan new session also needs the requirement doc for context passing
  if ((meta.currentStage === "clarify" || meta.currentStage === "plan") && meta.requirementDoc) {
    const reqDocPath = path.join(config.projectRoot, meta.requirementDoc);
    filesToReadSet.add(reqDocPath);
  }

  // Include previous stage's summary (valid or pending — Bug 3.1 fix)
  if (prevSummary && (prevSummary.status === "pending" || prevSummary.status === "valid")) {
    filesToReadSet.add(prevSummary.path);
  }

  // Include any context files for the current stage (set during handoff)
  const contextFiles = meta.contextFiles;
  if (contextFiles && contextFiles[meta.currentStage]) {
    const stageContextFiles = contextFiles[meta.currentStage];
    if (Array.isArray(stageContextFiles)) {
      for (const f of stageContextFiles) {
        if (typeof f === "string") {
          filesToReadSet.add(f);
        }
      }
    }
  }

  if (filesToReadSet.size === 0) {
    return null;
  }

  return `# REQUIRED CONTEXT FILES (MUST READ FIRST)\n${[...filesToReadSet].map((f) => `- ${f}`).join("\n")}`;
}

/**
 * Builds Part 2: Domain Skill.
 * Implements the 3-state lookup chain (Phase 3 / 184_Bug D9):
 *   1. Project-level: `{projectRoot}/{expanded domainDir}/{domain.id}.md`
 *   2. Home-level: `~/.pi/domains/{domain.id}.md` (existing behaviour anchor)
 *   3. Neither found → return null (skip injection)
 *
 * Only included when the stage has `requireDomain: true`.
 *
 * Red line: when domainDir is at its default (`.pi/domains`) AND the project-level
 * directory does not exist, the resolution falls through to the home-level path —
 * byte-identical to the pre-Phase-3 behaviour. No existing test should regress.
 *
 * @param config - Pipeline configuration (for projectRoot + domainDir)
 * @param stageConfig - Current stage configuration
 * @param meta - Current session metadata
 * @returns Prompt section string, or null if domain not required or file missing
 */
async function buildDomainSkill(
  config: PipelineConfig,
  stageConfig: StageConfig,
  meta: SessionMeta,
): Promise<string | null> {
  if (!stageConfig.requireDomain) {
    return null;
  }

  // Single source of truth for candidate resolution (Phase 3 / 184_Bug D9).
  // Returns absolute paths ready for direct fs.readFile calls.
  const candidates = resolveDomainSkillCandidates(config, meta.domain.id);
  let lastError: string | undefined;

  for (const candidatePath of candidates) {
    try {
      const content = await fs.readFile(candidatePath, "utf-8");
      if (content.trim()) {
        return `# BUSINESS DOMAIN RULES (${meta.domain.id}@${meta.domain.version})\n${content}`;
      }
    } catch {
      // Candidate file missing or unreadable — expected probe path (project→home
      // chain), not an error. Exempt from catch-error-log convention; exhaustion
      // is recorded below when the chain is fully depleted.
      lastError = `read failed: ${candidatePath}`;
    }
  }

  // All candidates exhausted (either missing or empty). Record error-level
  // audit with throttle to avoid per-turn log storms (one per domain per 60s).
  if (shouldEmitWithinWindow(`domain_skill_missing:${meta.domain.id}`, AUDIT_THROTTLE_WINDOW_MS)) {
    await safeWriteAuditLog(
      "domain_skill_candidates_exhausted",
      {
        domainId: meta.domain.id,
        candidates: candidates.join("; "),
        lastError: lastError ?? "all candidates empty",
      },
      "error",
    );
  }

  // Fail-open: skip injection when no candidate was usable
  return null;
}

/**
 * Strips YAML frontmatter from content using a lenient regex.
 * Used for fingerprint normalization in idempotent stage-skill detection.
 *
 * WARNING: The `m` flag + non-anchored closing `---` may match `---` dividers
 * in the body. Use `stripLeadingFrontmatter` for injection output where
 * correctness matters.
 *
 * @param content - Raw file content potentially containing YAML frontmatter
 * @returns Content with frontmatter removed
 */
export function stripFrontmatter(content: string): string {
  return content.replace(/^---[\s\S]*?---\s*/m, "");
}

/**
 * Strictly strips leading YAML frontmatter from content for injection output.
 *
 * Unlike `stripFrontmatter` (lenient, for fingerprint normalization), this
 * function only strips when:
 * 1. Content starts with a `---` line (anchored at string start, no `m` flag).
 *    The opening `---` tolerates optional trailing whitespace (spaces/tabs)
 *    before the line break.
 * 2. A closing `---` exists on its own line (trailing whitespace allowed).
 *
 * Both LF (`\n`) and CRLF (`\r\n`) line endings are accepted at the opening
 * delimiter, the closing delimiter, and the line preceding the closing
 * delimiter. This ensures correct stripping when skill files are checked out
 * with `core.autocrlf=true` on Windows.
 *
 * If the content does NOT start with `---`, it is returned as-is — even if
 * `---` dividers appear later in the body. This eliminates the risk of
 * accidentally deleting body content separated by `---` markdown rules.
 *
 * @param content - Raw file content potentially containing YAML frontmatter
 * @returns Content with leading frontmatter block removed, or original content
 *          if no leading frontmatter is found
 */
export function stripLeadingFrontmatter(content: string): string {
  // Match only at string start: `---` line → body → closing `---` on its own line
  // No `m` flag ensures `^` anchors to string start, not line start.
  // Tolerates: optional trailing whitespace on opening `---`, CRLF (`\r\n`)
  // line endings at all line-break positions.
  const match = content.match(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/);
  if (match) {
    return content.slice(match[0].length);
  }
  return content;
}

/**
 * Checks if a stage skill is already present in the base system prompt.
 * Used for idempotent injection to avoid duplicate skill content when
 * pi-subagents preload (channel B) and plugin {{stage_skill}} (channel A)
 * both inject the same skill into the same context.
 *
 * Detection strategy (priority order):
 * 1. Marker check: base contains "# Preloaded Skill: {skillName}"
 * 2. Fingerprint fallback: normalized skill content (trim + strip frontmatter,
 *    take >=200 char substring) found in base
 *
 * @param base - The base system prompt from ctx.getSystemPrompt()
 * @param skillContent - The raw skill file content
 * @param skillName - The skill name (first segment of skillPath, e.g. "design")
 * @returns true if skill is already in base, false otherwise
 */
export function isStageSkillInBase(
  base: string,
  skillContent: string,
  skillName: string,
): boolean {
  // Strategy 1: marker check (highest priority)
  if (base.includes(`# Preloaded Skill: ${skillName}`)) {
    return true;
  }

  // Strategy 2: fingerprint fallback
  // Normalize skill content: strip frontmatter, trim, take >=200 char substring
  const normalized = stripFrontmatter(skillContent).trim();
  if (normalized.length >= 200) {
    const fingerprint = normalized.substring(0, 200);
    if (base.includes(fingerprint)) {
      return true;
    }
  }

  return false;
}

/**
 * Records a stage-skill delivery degradation. Throttled per stage so a broken
 * deployment informs the user once per window instead of on every turn, while
 * never staying silent (fail-visible). Skips nothing else — injection still
 * proceeds without the stage skill (fail-open).
 */
async function reportStageSkillDegraded(
  config: PipelineConfig,
  meta: SessionMeta,
  stageSkillPath: string,
  reason: "missing" | "read_error" | "empty" | "frontmatter_only",
  error: string | undefined,
  notify?: (msg: string) => void,
): Promise<void> {
  if (!shouldEmitWithinWindow(`stage_skill_degraded:${meta.currentStage}`, AUDIT_THROTTLE_WINDOW_MS)) {
    return;
  }
  await safeWriteAuditLog(
    "stage_skill_degraded",
    {
      stage: meta.currentStage,
      pipelineId: meta.pipelineId,
      skillPath: stageSkillPath,
      reason,
      ...(error !== undefined ? { error } : {}),
    },
    "error",
  );
  if (!notify) return;
  try {
    notify(
      `Stage skill degraded for stage '${meta.currentStage}' (${reason}): ${stageSkillPath}. ` +
        `The stage is running without STAGE-SPECIFIC RULES. ` +
        `Check ${resolvePiWorkDir(config)}/skills deployment or run /pipeline-init.`,
    );
  } catch {
    // Fail-open: notification failure must never block injection
  }
}

/**
 * Builds Part 3: Stage Skill.
 * Reads the stage-specific skill file from `{projectRoot}/.pi/skills/{skillPath}`.
 * Implements idempotent injection: if the skill is already present in the base
 * system prompt (from pi-subagents preload), returns null to avoid duplication.
 *
 * Delivery degradations (missing / read_error / empty / frontmatter_only) are
 * fail-visible: throttled error audit + throttled notify. The idempotent skip
 * is NOT a degradation and stays silent.
 *
 * @param config - Pipeline configuration
 * @param stageConfig - Current stage configuration
 * @param meta - Current session metadata
 * @param base - The base system prompt from ctx.getSystemPrompt()
 * @param notify - Optional user notification sink (absent → audit only)
 * @returns Prompt section string, or null if skill already in base, empty, or file missing
 */
async function buildStageSkill(
  config: PipelineConfig,
  stageConfig: StageConfig,
  meta: SessionMeta,
  base: string,
  notify?: (msg: string) => void,
): Promise<string | null> {
  const stageSkillPath = path.join(
    config.projectRoot,
    resolvePiWorkDir(config),
    "skills",
    stageConfig.skillPath,
  );

  try {
    const skillContent = await fs.readFile(stageSkillPath, "utf-8");

    // Guard: skip injection when file exists but content is empty/whitespace-only
    if (!skillContent.trim()) {
      await reportStageSkillDegraded(config, meta, stageSkillPath, "empty", undefined, notify);
      return null;
    }

    // Idempotent check: if skill already in base, return null to avoid duplication
    // skillName is the first segment of skillPath (e.g. "design/SKILL.md" → "design")
    // NOTE: pass raw skillContent (with frontmatter) for fingerprint consistency
    const skillName = stageConfig.skillPath.split("/")[0];
    if (isStageSkillInBase(base, skillContent, skillName)) {
      return null;
    }

    // D6: Strip leading frontmatter before injection to avoid YAML noise in system prompt
    const strippedContent = stripLeadingFrontmatter(skillContent);

    // Guard: pure frontmatter file → nothing meaningful to inject
    if (!strippedContent.trim()) {
      await reportStageSkillDegraded(config, meta, stageSkillPath, "frontmatter_only", undefined, notify);
      return null;
    }

    return `# STAGE-SPECIFIC RULES (${meta.currentStage.toUpperCase()})\n${strippedContent}`;
  } catch (err) {
    // Only ENOENT means "not deployed"; any other IO failure carries its message.
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      await reportStageSkillDegraded(config, meta, stageSkillPath, "missing", undefined, notify);
    } else {
      const error = err instanceof Error ? err.message : String(err);
      await reportStageSkillDegraded(config, meta, stageSkillPath, "read_error", error, notify);
    }
    return null;
  }
}

/**
 * Builds Part 4: Loop Status.
 * Only included for "develop" and "fix" stages.
 * Shows current step, loop attempts, constraints, and protected paths.
 * Dynamically includes allow list and gitignore patterns.
 *
 * @param config - Pipeline configuration
 * @param meta - Current session metadata
 * @returns Prompt section string, or null if not a loop stage
 */
async function buildLoopStatus(
  config: PipelineConfig,
  meta: SessionMeta,
): Promise<string | null> {
  if (meta.currentStage !== "develop" && meta.currentStage !== "fix") {
    return null;
  }

  // Build protection information
  const allowList = config.protect?.allow ?? [];
  // Dynamic hardcoded set: anchor .pi/ + piWorkDir/ + .git/ + user paths (deduped)
  const allHardcoded = buildProtectedPaths(config);

  // Load gitignore patterns if enabled
  let gitignorePatterns: string[] = [];
  if (config.protect?.gitignore !== false) {
    // When piWorkDir differs from default, also skip traversing into it
    const extraSkip = resolveGitignoreSkipDirs(config);
    const gitignoreInfo = await loadGitignoreInfo(config.projectRoot, extraSkip);
    if (gitignoreInfo) {
      gitignorePatterns = gitignoreInfo.patterns;
    }
  }

  // Build the scope line with dynamic protection info
  const scopeParts: string[] = [];

  // List allow exceptions first (if any)
  if (allowList.length > 0) {
    scopeParts.push(`Allowed (editable): ${allowList.join(", ")}`);
  }

  // List protected paths
  const protectedItems: string[] = [...allHardcoded];
  // Limit gitignore patterns to first 20 to avoid prompt bloat
  const maxPatterns = 20;
  if (gitignorePatterns.length > 0) {
    const displayPatterns = gitignorePatterns.slice(0, maxPatterns);
    protectedItems.push(...displayPatterns);
    if (gitignorePatterns.length > maxPatterns) {
      scopeParts.push(`Protected: ${protectedItems.join(", ")} (+${gitignorePatterns.length - maxPatterns} more gitignore patterns)`);
    } else {
      scopeParts.push(`Protected: ${protectedItems.join(", ")}`);
    }
  } else {
    scopeParts.push(`Protected: ${protectedItems.join(", ")}`);
  }

  return (
    `# LOOP ENGINEERING STATUS\n` +
    `- Current Step: #${meta.currentStepIndex}\n` +
    `- Loop Attempts: ${meta.loopCount + 1} / ${meta.maxLoops}\n` +
    `- Constraint: You MUST run tests after changes. If tests fail, this counts as an attempt.\n` +
    `- Limit: After ${meta.maxLoops} failed attempts, the pipeline will freeze.\n` +
    `- ${scopeParts.join("\n- ")}\n` +
    `- Write Scope: ${buildWriteScopeLine(config.stages[meta.currentStage], meta, config)}\n` +
    // 225 code-review fix (issue 3): loop stages carry the SAME tri-state Git
    // line the non-loop Stage Write Scope uses — previously develop/fix (the
    // only stages that must commit) went silent, contradicting sop.md's
    // "the plugin injects the effective capability". The elevation ran before
    // the prompt is composed (ensureCommitContractElevation), so this resolves
    // the same effective allow the guard will enforce.
    `${buildGitCapabilityLine(config, meta.currentStage)}\n` +
    // Phase 3 (143): develop/fix stages must carry commitIds in stage summary
    `- Summary Requirement: Stage summary MUST call \`generate_stage_summary\` with \`commitIds\` parameter (all git commit ids produced in this stage)`
  );
}

/**
 * Builds Part 5: Pipeline Status.
 * Shows pipeline ID, current stage, domain info, and summary validation status.
 * When pipeline is frozen, includes freeze reason and decision menu prompt.
 *
 * @param config - Pipeline configuration
 * @param meta - Current session metadata
 * @returns Prompt section string
 */
function buildPipelineStatus(config: PipelineConfig, meta: SessionMeta): string {
  const prevStage = meta.previousStage;
  const prevSummary = prevStage ? meta.summaries[prevStage] : undefined;
  const pendingValidation =
    prevSummary && prevSummary.status === "pending"
      ? "YES (Validate before proceed)"
      : "NO";

  const parts = [
    `# Pipeline Status`,
    `- Pipeline ID: ${meta.pipelineId}`,
    `- Current Stage: ${meta.currentStage}`,
    `- Domain: ${meta.domain.id}@${meta.domain.version}`,
    `- Pending Summary Validation: ${pendingValidation}`,
  ];

  // Inject frozen state hint to prevent agent from spinning on blocked tools
  if (isFrozen(meta)) {
    const reason = formatFrozenReason(meta);
    parts.push(
      `- Pipeline Status: FROZEN (blocked: ${reason}) — ${formatDecisionMenuHint()}`,
    );
  }

  return parts.join("\n");
}

/**
 * Builds Part 6: Verification Failures.
 * Lists previous verification failures that must be fixed before advancing.
 * Only included when verifyFailures are present in SessionMeta.
 *
 * @param meta - Current session metadata
 * @returns Prompt section string, or null if no failures
 */
function buildVerifyFailurePrompt(meta: SessionMeta): string | null {
  const failures = meta.verifyFailures;
  if (!failures || failures.length === 0) {
    return null;
  }

  const lines = failures.map(f => (
    f.group
      ? `- [${f.group}][${f.ruleType}] ${f.detail}`
      : `- [${f.ruleType}] ${f.detail}`
  ));
  return (
    `# PREVIOUS VERIFICATION FAILURES (MUST FIX)\n` +
    `The following verification checks failed. You MUST fix ALL of them before the stage can advance.\n\n` +
    lines.join("\n")
  );
}

/**
 * Builds violation history prompt section.
 * Lists blocked tool-call violations with correction detail.
 * Only included when violations are present in SessionMeta.
 *
 * @param meta - Current session metadata
 * @returns Prompt section string, or null if no violations
 */
export function buildViolationPrompt(meta: SessionMeta): string | null {
  const violations = meta.violations;
  if (!violations || violations.length === 0) {
    return null;
  }

  // Phase 7 (195_Bug): Group violations by guardSource bucket
  const buckets = new Map<string, typeof violations>();
  for (const v of violations) {
    const bucket = v.guardSource ?? "legacy";
    const existing = buckets.get(bucket) ?? [];
    existing.push(v);
    buckets.set(bucket, existing);
  }

  // Build bucket summary
  const bucketSummaries: string[] = [];
  for (const [bucket, items] of buckets) {
    bucketSummaries.push(`${bucket}: ${items.length}`);
  }

  // Build violation lines grouped by bucket
  const lines: string[] = [];
  for (const [bucket, items] of buckets) {
    lines.push(`\n## ${bucket} (${items.length})`);
    for (const v of items) {
      const tag = v.tool ? `[${v.type}] Tool "${v.tool}"` : `[${v.type}]`;
      const correction = v.suggestion ? `${v.detail} ${v.suggestion}` : v.detail;
      lines.push(`- ${tag}: ${correction}`);
    }
    // M11: Add tail explanation for bash_destructive bucket
    if (bucket === "bash_destructive") {
      lines.push(`\n*Note: This bucket is advisory-only and does NOT trigger pipeline freeze.*`);
    }
  }

  // M11: Check if bucketCount >= DEFAULT_BASH_DESTRUCTIVE_PROMPT_MAX for closing prompt upgrade
  const bashDestructiveCount = buckets.get("bash_destructive")?.length ?? 0;
  const isClosingPrompt = bashDestructiveCount >= DEFAULT_BASH_DESTRUCTIVE_PROMPT_MAX;

  if (isClosingPrompt) {
    return (
      `# ⚠️ VIOLATION SUMMARY (CLOSING PHASE)\n` +
      `Buckets: ${bucketSummaries.join(", ")}\n` +
      `Your actions have been flagged by violation guards. This is an advisory summary — no freeze will occur. Please review your approach before continuing.\n` +
      lines.join("\n")
    );
  }

  return (
    `# PREVIOUS VIOLATIONS (MUST FIX)\n` +
    `Buckets: ${bucketSummaries.join(", ")}\n` +
    `The following tool usage violations were blocked. Correct your approach:\n` +
    lines.join("\n")
  );
}

/**
 * Builds Part 7: Verify Tool Guidance.
 * When verify.mode is "tool", injects guidance for the agent to call stage_advance
 * (primary) or pipeline_verify (fallback for re-verification).
 *
 * @param stageConfig - Current stage configuration
 * @returns Prompt section string, or null if not in tool mode
 */
function buildVerifyToolGuidance(stageConfig: StageConfig): string | null {
  if (stageConfig.verify?.mode !== "tool") {
    return null;
  }

  return (
    `# VERIFICATION MODE: TOOL\n` +
    `This stage uses TOOL verification mode: after completing your work, call \`stage_advance\` to declare done` +
    ` (it runs the verification gate internally and auto-advances on pass);` +
    ` on failure, call \`pipeline_verify\` to re-verify.`
  );
}

/**
 * 225 Phase 0 (T4): resolves the EFFECTIVE git capability for a stage using
 * the same 3-tier chain tool-guard uses (`resolveGitModifyPolicy`), so the
 * prompt layer and the guard layer can never disagree. Three states:
 * allow / ask / block — an `ask` stage is NOT reported read-only because the
 * guard will ask and may allow each write.
 *
 * @param config - Pipeline configuration (global protect.gitModify)
 * @param stageName - Current pipeline stage name
 * @returns "allow" | "ask" | "block"
 */
function resolveGitCapability(config: PipelineConfig, stageName: PipelineStage): "allow" | "ask" | "block" {
  return resolveGitModifyPolicy(config, null, stageName); // same source as tool-guard
}

/**
 * Builds the write scope line for a stage.
 * - Design-review governed (194 Phase 2 task 4 / C4): the EXACT scope the
 *   permission guard enforces, shared with the dynamic design-review context
 *   via `resolveDesignReviewWritePolicy` — guidance can never promise a file
 *   the write/edit guard would refuse.
 * - Ordinary full mode (235 D5/I1): "all EXCEPT the code write-deny paths" —
 *   the guard refuses code directories in the read-only stages, so the prompt
 *   must name them (same source, `allowedReadOnlyPaths`).
 * - Ordinary whitelist mode: the configured whitelist entries.
 */
function buildWriteScopeLine(
  stageConfig: StageConfig,
  meta: SessionMeta,
  config: PipelineConfig,
): string {
  const policy = resolveDesignReviewWritePolicy(meta, config);
  // 194 Phase 3 (C4): a finished release governs writes too — the develop
  // chain applies, but the cycle's own documents stay read-only, and the
  // guidance must say so (guard and prompt never disagree).
  if (policy.mode !== "ordinary" || policy.finishedRelease) {
    return describeWriteScope(policy);
  }
  const awp = stageConfig.allowedWritePaths;
  if (awp === undefined || awp.includes(ALLOWED_WRITE_ALL)) {
    // 235 D5 (I1): when the stage carries a code write-deny set (the read-only
    // stages' default), the prompt must name it — the guard refuses those
    // paths, so "everything is writable" would contradict the enforcement.
    // develop/fix (no read-only list) keep the legacy line verbatim.
    const codeDeny = stageConfig.allowedReadOnlyPaths;
    if (codeDeny && codeDeny.length > 0) {
      return `all except the read-only paths: ${codeDeny.join(", ")} (allowedReadOnlyPaths)`;
    }
    return "all (global protect applies)";
  }
  if (awp.length === 0) {
    return "none (write forbidden)";
  }
  return awp.join(", ");
}

/**
 * 225 code-review fix (issue 3): the tri-state Git capability line, shared by
 * BOTH render paths — the standalone Stage Write Scope section (non-loop
 * stages) and the Loop Status block (develop/fix, Phase 0 T4). One builder
 * guarantees the prompt layer and the guard layer answer the SAME question
 * everywhere, including the two loop stages where commits are actually
 * required; the wording lives here so the two call sites can never fork.
 *
 * @param config - Pipeline configuration (git capability resolution)
 * @param stageName - Stage whose EFFECTIVE git policy is resolved
 * @returns The exact injected `Git:` line (three states)
 */
function buildGitCapabilityLine(config: PipelineConfig, stageName: PipelineStage): string {
  const capability = resolveGitCapability(config, stageName);
  if (capability === "allow") {
    return `- Git: writable (commit contract active) — \`git add <paths> && git commit\`; NEVER \`add -f/--force/--ignore-removal\`; gitignored files must never be committed.`;
  }
  if (capability === "ask") {
    return `- Git: gated (each git write is asked; a denied/dismissed ask blocks it) — treat git as unavailable until approved.`;
  }
  return `- Git: read-only (add/commit/push forbidden)`;
}

/**
 * Builds the Stage Write Scope section for all stages.
 * Injected as a lightweight standalone section for non-loop stages,
 * and appended to Loop Status for develop/fix.
 *
 * @param stageConfig - Current stage configuration
 * @param config - Pipeline configuration (git capability resolution, 225 Phase 0)
 * @param includeGitHint - Whether to append the git capability line
 * @param stageName - Current stage name for git capability resolution
 * @param meta - Current session metadata (design-review scope sharing)
 * @returns Prompt section string
 */
function buildStageWriteScope(
  stageConfig: StageConfig,
  config: PipelineConfig,
  includeGitHint: boolean,
  stageName: PipelineStage,
  meta: SessionMeta
): string {
  const lines = [
    `# STAGE WRITE SCOPE`,
    `- Write Scope: ${buildWriteScopeLine(stageConfig, meta, config)}`,
  ];
  if (includeGitHint) {
    // 225 Phase 0 (T4): three-state output, same effective policy as the guard.
    lines.push(buildGitCapabilityLine(config, stageName));
  }
  return lines.join("\n");
}

/**
 * Phase 4 (189) / Phase 5 (170): Builds the RUN HEALTH WARNING section.
 *
 * Covers two abnormal-exit scenarios:
 * - "truncated": Last assistant run was truncated (stopReason === "length").
 *   Warns the agent to check document integrity and retry with smaller chunks.
 * - "failed_transient": Last run terminated unexpectedly (stopReason in ["error", "aborted"]).
 *   Warns the agent to check stage deliverables and resume from the last breakpoint.
 *
 * @param ctx - Runtime context for session branch access
 * @returns Prompt section string, or null if run was clean or extraction failed
 */
function buildRunHealthWarning(ctx: RuntimeCtx): string | null {
  try {
    const health = detectLastRunHealth(ctx._ctx as Parameters<typeof detectLastRunHealth>[0]);
    if (health.kind === "truncated") {
      return [
        `# RUN TRUNCATION WARNING`,
        `Your previous response was truncated by the model output limit.`,
        `Before continuing:`,
        `1. Check the requirement document for incomplete sections at the tail.`,
        `2. Break remaining content into smaller chunks (≤2KB each) and write incrementally.`,
        `3. Do NOT retry the same large payload — it will be truncated again.`,
        `4. If tool call parameters were cut mid-argument, reconstruct them from scratch.`,
      ].join("\n");
    }

    if (health.kind === "failed_transient") {
      return [
        `# TRANSIENT FAILURE RECOVERY`,
        `Your previous run terminated unexpectedly (error or abort).`,
        `The stage may be incomplete. Before continuing:`,
        `1. Check the stage deliverables (commit doc) for partial progress.`,
        `2. Resume from the last registered breakpoint — do not restart the stage.`,
        `3. The plugin auto-respawn rule (Phase 2) may already have dispatched a continuation agent.`,
        `4. Do not duplicate its work — check active spawns and pending spawns first.`,
      ].join("\n");
    }

    return null; // clean or unknown
  } catch {
    return null; // Fail-open
  }
}

/** TRUE when the commit-proof document for `requirementDoc` exists. */
function hasCommitDocFor(requirementDoc: string | undefined, projectRoot: string): boolean {
  if (!requirementDoc) return false;
  const base = requirementDoc.replace(/\.md$/i, "");
  return existsSync(path.join(projectRoot, `${base}_Develop_Commit.md`));
}

/**
 * 219 Phase 6: the "task continuity" section.
 *
 * Injected ONLY when there IS an interruption context (`resume`) — a clean
 * session keeps the prompt byte-identical. The human tier always renders;
 * an auto job adds the queue/budget tier. The section is distinct from
 * PIPELINE STATE (that one is frozen-only); this one is "interrupted/resumed".
 *
 * Review 219 issue 10 (Medium): rule 2 needs the session that OWNS the running
 * doc to be recognised as "not interrupted". Passing `Date.now()` made
 * `lastSettleAt < sessionStartedAt` true on EVERY turn of a legitimately
 * running job, so "Decision: resume / unsettled" was injected permanently.
 * The owner is identified by identity (the sidecar's running doc carries THIS
 * `pipelineId`), which needs no clock; every other session (a fresh clone or
 * the chained new session with no meta) is judged against the real clock —
 * exactly the crash-resume case rule 2 was written for. `meta.continuity`
 * (written by `session_start`) always wins.
 *
 * Review round 2 (issue 2, Medium): the sidecar itself must first BELONG to this
 * session — `resolveContinuityState` refuses a job another live process owns,
 * and refuses an orphaned job when this session is already running its own
 * document. Without that, a second terminal's human session was told every turn
 * that it had an interrupted task (showing the other process's document).
 */
export function buildTaskContinuitySection(
  config: PipelineConfig,
  meta: SessionMeta,
): string | null {
  const state = resolveContinuityState(config.projectRoot, meta);
  const ownsRunningDoc =
    state !== null &&
    meta.pipelineId !== undefined &&
    state.docs[state.docIndex]?.pipelineId === meta.pipelineId;
  const computed = decideContinuity({
    meta,
    state,
    // Authoritative: this session owns the doc that is running → nothing is
    // interrupted (0 can never be greater than `lastSettleAt`).
    sessionStartedAt: ownsRunningDoc ? 0 : Date.now(),
    hasCommitDoc: hasCommitDocFor(meta.requirementDoc, config.projectRoot),
  });
  const decision = meta.continuity ?? computed.decision;
  if (decision === "none") return null;

  // H4: the stage keeps a source chain — `meta.currentStage` → the judgement's
  // own fallback → the sidecar's `lastStage`. A crash-adopted session carries
  // the verdict (`meta.continuity`) but the verdict itself has no stage, so
  // without the last link the section would render `Stage: <unknown>` even
  // though the sidecar knows exactly where the document stopped.
  const progress = state ? state.docs[state.docIndex] : undefined;
  const stage = meta.currentStage ?? computed.stage ?? progress?.lastStage;
  // The verdict carries no reason of its own. When the recomputation cannot
  // reproduce it — a crash-adopted session OWNS the running doc's identity, so
  // rule 2's clock comparison is bypassed by design — the sidecar's status is
  // the honest interruption reason.
  const reason =
    computed.decision === "none" && state?.status === "running" ? "unsettled" : computed.reason;
  const lines: string[] = [
    "# TASK CONTINUITY",
    `- Decision: ${decision}`,
    `- Document: ${computed.doc ?? meta.requirementDoc ?? "<unbound>"}`,
    `- Stage: ${stage ?? "<unknown>"}`,
    `- Flow state: ${getFlowState(meta)}`,
    `- Interruption: ${reason}`,
    "- Allowed actions: continue from the current stage, restart the current stage, or stop.",
  ];

  const auto = meta.autoJob;
  if (auto) {
    lines.push(`- Auto job: ${auto.jobId} — queue ${auto.docIndex + 1}/${auto.totalDocs}`);
    if (auto.designReviewMaxRounds !== undefined) {
      const used = auto.designReviewRounds ?? 0;
      lines.push(`- Remaining design-review rounds: ${Math.max(0, auto.designReviewMaxRounds - used)}`);
    }
    if (state) {
      lines.push(
        `- Auto state: ${state.status}` +
          (state.stopReason ? ` (${state.stopReason})` : "") +
          (state.lastSettleAt ? `, last settle ${new Date(state.lastSettleAt).toISOString()}` : ""),
      );
      // Phase 6 §3: the auto tier reports the REMAINING budget, not the used
      // counter (a bare "used" number cannot tell the agent how much room is
      // left). The budget comes from `meta.autoJob` so no job file is re-parsed
      // per prompt build.
      const used = state.counters.totalLoops;
      const budget = auto.totalLoopsBudget;
      lines.push(
        budget !== undefined && budget > 0
          ? `- Remaining total loops: ${Math.max(0, budget - used)} (budget ${budget}, used ${used})`
          : `- Total loops used: ${used} (budget unlimited)`,
      );
    }
  }

  return lines.join("\n");
}

/**
 * Phase 3 (170) ⑤: Builds the PIPELINE STATE section for frozen pipelines.
 *
 * Injected into the prompt when `isFrozen(meta)` is true. Provides:
 * - One-line state summary (flowState + frozenReason)
 * - Exit guidance: blocked → decision menu; aborted → /pipeline-start
 *
 * @param config - Pipeline configuration (for projectRoot / requirementDoc)
 * @param meta - Current session metadata
 * @returns Prompt section string, or null if pipeline is not frozen
 */
function buildPipelineStateSection(
  config: PipelineConfig,
  meta: SessionMeta,
): string | null {
  if (!isFrozen(meta)) return null;

  const flowState = getFlowState(meta);
  const frozenReason = formatFrozenReason(meta);
  const lines: string[] = [
    `# PIPELINE STATE`,
    `- State: ${flowState}`,
    `- Reason: ${frozenReason}`,
  ];

  if (flowState === "aborted") {
    const docHint = meta.requirementDoc ?? "<requirement-doc>";
    lines.push(`- Action: Run \`/pipeline-start ${docHint}\` to resume or restart.`);
  } else {
    lines.push(`- Action: ${formatDecisionMenuHint()} Alternatively, run /pipeline-quit to abort.`);
  }

  return lines.join("\n");
}


/**
 * Creates the `before_agent_start` hook that injects a composed system prompt.
 *
 * Injection method (D3): Appends plugin prompt after pi base system prompt.
 * Uses ctx.getSystemPrompt() to get the current system prompt (pi base + prior
 * plugin modifications), then appends the plugin prompt separated by `\n\n---\n\n`.
 * When ctx.getSystemPrompt is unavailable, returns plugin prompt directly.
 *
 * Dual-path rendering:
 * 1. If a yml stage template exists and contains all critical placeholders →
 *    render placeholders with dynamic values (paragraph-level null removal).
 * 2. Otherwise → fall back to the default 8-part prompt assembly.
 *
 * @param config - The pipeline configuration
 * @returns A Hook object for the "before_agent_start" event
 */
/**
 * Phase 4 (task 4): Build low-budget warning section for remainingRounds === 1.
 * Single-trigger: only when exactly 1 round remains and not yet warned.
 * 203_Bug Phase 1: exported for direct unit coverage of the window-close reset
 * (the full before_agent_start handler needs a fully configured stage harness).
 */
export async function buildLowBudgetWarning(config: PipelineConfig, meta: SessionMeta, ctx?: RuntimeCtx): Promise<string> {
  const maxCycles = effectiveMax(meta, config);
  const loopCycleCount = meta.loopCycleCount ?? 0;
  // c0Used: derive from deriveReworkLoopGate - first visit to gate stage resets count
  // For simplicity, use the same formula as audit: max - loopCycleCount
  const remainingRounds = remainingRoundsOf(meta, config);
  
  // Single-trigger: only when remainingRounds === 1
  if (remainingRounds !== 1) {
    // 203_Bug Phase 1: window-close reset — the budget window is driven by
    // loopCycleCount/set_budget, so once it moves away from the "1 round
    // remaining" boundary a previously-armed warning flag must be cleared;
    // the next approach to the threshold can warn again (one warning per window).
    if (meta.loopBudgetWarned && ctx && ctx.session) {
      try {
        ctx.session.updateMeta({ loopBudgetWarned: false });
      } catch {
        // Fail-safe: reset failure must not block injection
      }
    }
    return "";
  }
  
  // Check if already warned (use meta flag)
  if (meta.loopBudgetWarned) {
    return "";
  }
  
  // Audit loop_budget_low (single-trigger)
  if (ctx && ctx.session) {
    try {
      await safeWriteAuditLog("loop_budget_low", {
        pipelineId: meta.pipelineId,
        stage: meta.currentStage,
        remainingRounds: String(remainingRounds),
        maxLoopCycles: String(maxCycles),
        loopCycleCount: String(loopCycleCount),
      }, "warn");
    } catch (err) {
      // Fail-open with error log: audit must never block injection
      await safeWriteAuditLog("loop_budget_low_audit_failed", {
        pipelineId: meta.pipelineId,
        stage: meta.currentStage,
        error: err instanceof Error ? err.message : String(err),
      }, "error");
    }
    
    // Owner notify (single-trigger)
    try {
      ctx.ui?.notify?.(`⚠️ Low budget warning: ${remainingRounds}/${maxCycles} rounds remaining. Next budget exceed will freeze the pipeline.`);
    } catch (err) {
      // Fail-open with error log: notify must never block injection
      await safeWriteAuditLog("loop_budget_low_notify_failed", {
        pipelineId: meta.pipelineId,
        stage: meta.currentStage,
        error: err instanceof Error ? err.message : String(err),
      }, "error");
    }
  }
  
  // Mark as warned to prevent repeat warnings
  if (ctx && ctx.session) {
    try {
      ctx.session.updateMeta({ loopBudgetWarned: true });
    } catch (err) {
      // Fail-open with warn log: meta update failure may cause repeat warnings
      await safeWriteAuditLog("loop_budget_low_meta_update_failed", {
        pipelineId: meta.pipelineId,
        stage: meta.currentStage,
        error: err instanceof Error ? err.message : String(err),
      }, "warn");
    }
  }
  
  return `## ⚠️ LOW BUDGET WARNING\n\nRemaining rework rounds: **${remainingRounds}/${maxCycles}**. Next budget exceed will freeze the pipeline.\n`;
}

/**
 * 210 Phase 0: dependency-injectable deps for the prompt injector factory.
 * `execFn` is consumed from Phase 6 onward (deterministic review change
 * evidence); Phase 0 accepts it without behavioral change.
 */
export interface PromptInjectorDeps {
  /** DI shell-execution function (wrapped pi.exec); absent → evidence degraded */
  execFn?: ExecFn;
}

export function createPromptInjector(
  config: PipelineConfig,
  deps?: PromptInjectorDeps,
): Hook<"before_agent_start"> {
  // 210 Phase 6: consume the injected execFn for the deterministic review
  // change-evidence section. Absent (harness ctx / pi without exec) → the
  // review stage still receives the explicit "Evidence unavailable" section
  // (210 review fix 4: fail-visible, never silently omitted); prompts for all
  // other stages are unchanged.
  const execFn = deps?.execFn;
  return {
    event: "before_agent_start",
    handler: async (ctx: RuntimeCtx): Promise<BeforeAgentStartEventResult | void> => {
      const rawMeta = ctx.session.getMeta() as SessionMeta | undefined;
      // Phase 1 (197): refresh audit routing context on every hook entry
      setAuditPipelineContext(rawMeta?.pipelineId);
      // Phase 2b (173) C3: dormant guard — zero injection, zero snapshot
      // Covers: no meta, aborted, completed (terminal=silent equivalent)
      if (!rawMeta || isDormant(rawMeta)) return undefined;
      const meta: SessionMeta = rawMeta;
      const stageConfig = config.stages[meta.currentStage];

      // 225 Phase 0 (T3): elevate the commit contract BEFORE the prompt is
      // composed, so the injected Git capability line and tool-guard give the
      // SAME answer. Idempotent per config object (cache + audit-once).
      try {
        const elevation = await ensureCommitContractElevation(config, meta.currentStage);
        if (elevation.disabled) {
          // Explicit opt-out on a contract stage → freeze through the shared
          // freeze entry (pipeline_blocked audit + decision menu), no injection.
          await freezeAndPrompt(
            ctx as unknown as Parameters<typeof freezeAndPrompt>[0],
            meta,
            "commit_contract_capability_disabled",
            config,
            { ui: ctx.ui },
          );
          try {
            ctx.ui.notify(
              `Commit contract unsatisfied at stage '${meta.currentStage}': enable the stage commit capability ` +
                `(remove the requireCommitContract opt-out) or drop requiredGit from ${elevation.contract.verifySpecPath}.`,
            );
          } catch (err) {
            // Fail-open, but NOT silent: the notify failure is a diagnostics
            // loss (code_spec §3 — every catch logs at error level).
            const errMsg = err instanceof Error ? err.message : String(err);
            console.error(`[pi-pipeline] prompt-injector notify failed at stage="${meta.currentStage}": ${errMsg}`);
            await safeWriteAuditLog(
              "commit_contract_notify_error",
              { stage: meta.currentStage, error: errMsg },
              "error",
            );
          }
          return undefined;
        }
      } catch (err) {
        // Fail-open: elevation must never block prompt injection.
        const errMsg = err instanceof Error ? err.message : String(err);
        await safeWriteAuditLog(
          "commit_contract_elevation_error",
          { stage: meta.currentStage, error: errMsg },
          "error",
        );
      }

      // Phase 4 / 177 (D7③): persist the user's current-round clarify args so the
      // plugin-owned takeover spawn can use them verbatim in the subagent title.
      // Best-effort; never blocks injection.
      if (meta.currentStage === "clarify") {
        try {
          const lastUserMsg = extractLastUserMessageText(ctx._ctx as Parameters<typeof extractLastUserMessageText>[0]);
          const args = parseClarifyTurnArgs(lastUserMsg, resolveAgentMention(config, "clarify"));
          if (args && args !== meta.lastClarifyTurnArgs) {
            ctx.session.updateMeta({ lastClarifyTurnArgs: args });
          }
        } catch {
          // Fail-open: arg persistence must never block prompt injection
        }
      }

      // Extract base system prompt EARLY (before buildDynamicValues)
      // Needed for idempotent stage-skill injection detection
      // Phase 0 (183): apply gated skills dedup before downstream consumption
      // 194 Phase 2 (task 4 / C4): strip every plugin-owned region BEFORE
      // anything downstream consumes the base, so old stage instructions
      // (append mode, or a child inheriting the owner's prompt) can neither
      // duplicate nor keep commanding the run. An unprovable boundary fails
      // closed: skip injection entirely rather than guess the split point.
      const baseRaw = ctx.getSystemPrompt?.() ?? "";
      const boundary = stripPluginPromptContent(baseRaw);
      if (boundary.status === "ambiguous") {
        await safeWriteAuditLog("prompt_boundary_ambiguous", {
          stage: meta.currentStage,
          pipelineId: meta.pipelineId,
          reason: boundary.reason,
          hash_before: computeStringHash(baseRaw),
        }, "warn");
        try {
          ctx.ui.notify(
            `Pipeline prompt injection skipped: the current system prompt has an unfinished or conflicting ` +
            `pipeline region (${boundary.reason}). To avoid acting on stale instructions, please recreate a ` +
            `clean session (start a new session and /pipeline-resume) before continuing.`,
          );
        } catch {
          // Fail-open: notify must never mask the skip decision
        }
        return undefined;
      }
      const dedup = skillsDedup(boundary.prompt);
      const base = dedup.prompt;

      // 194 Phase 2 (task 4): observability for every region we removed so a
      // stale-instruction report can be traced back to the owning injection.
      if (boundary.removedManagedBlocks > 0 || boundary.removedLegacySections > 0) {
        try {
          await safeWriteAuditLog("prompt_boundary_stripped", {
            stage: meta.currentStage,
            pipelineId: meta.pipelineId,
            removed_managed_blocks: String(boundary.removedManagedBlocks),
            removed_legacy_sections: String(boundary.removedLegacySections),
            hash_before: computeStringHash(baseRaw),
            hash_after: computeStringHash(boundary.prompt),
          }, "info");
        } catch {
          // Fail-open: audit must never block prompt injection
        }
      }

      // Phase 1 (183): emit audit events for skills dedup outcome (fail-open)
      try {
        if (dedup.removedPairs > 0) {
          await safeWriteAuditLog("prompt_skills_dedup", {
            stage: meta.currentStage,
            pipelineId: meta.pipelineId,
            removed_pairs: String(dedup.removedPairs),
            removed_bytes: String(dedup.removedBytes),
            hash_before: computeStringHash(baseRaw),
            hash_after: computeStringHash(base),
          }, "info");
        } else if (dedup.skippedReason) {
          await safeWriteAuditLog("prompt_skills_dedup_skipped", {
            stage: meta.currentStage,
            pipelineId: meta.pipelineId,
            reason: dedup.skippedReason,
            ...(dedup.error ? { error: dedup.error } : {}),
          }, dedup.error ? "error" : "warn");
        }
      } catch {
        // Fail-open: audit must never block prompt injection
      }

      // Build the plugin prompt (yml template or default 10-part)
      let pluginPrompt: string;
      // Track rendering path for snapshot source label
      let snapshotSource: "yml" | "fallback" | "default" = "default";

      // Fail-open notify sink: a throwing notify is a diagnostics loss, never a
      // reason to block injection (same pattern as commit_contract_notify_error).
      const notify = (msg: string): void => {
        try {
          ctx.ui?.notify?.(msg);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          console.error(`[pi-pipeline] prompt-injector notify failed at stage="${meta.currentStage}": ${errMsg}`);
          void safeWriteAuditLog(
            "prompt_injector_notify_error",
            { stage: meta.currentStage, error: errMsg },
            "error",
          );
        }
      };

      // 193 Phase 1 (task 4): design-review smart decision guidance — ONE
      // shared builder (prompt-template selection) with the review-dispatch
      // exact prompt, so the injected stage prompt and the dispatched prompt
      // always state the SAME protocol. Null outside smart review mode.
      const smartGuidance = meta.currentStage === "design-review"
        ? await buildDesignReviewSmartGuidanceSection(config, meta)
        : null;

      // Try yml template path
      const template = await getStagePrompt(config.projectRoot, meta.currentStage);
      if (template !== null) {
        const values = await buildDynamicValues(config, meta, stageConfig, base, smartGuidance, execFn, notify, ctx.session);
        const rendered = renderStageTemplate(template, meta.currentStage, values);
        if (rendered.status === "missing_critical") {
          await safeWriteAuditLog("prompt_injector_missing_placeholder", {
            stage: meta.currentStage,
            missing: rendered.missing.join(","),
          }, "warn");
          pluginPrompt = await buildDefaultPrompt(config, meta, stageConfig, base, execFn, notify, ctx.session);
          snapshotSource = "fallback";
        } else {
          pluginPrompt = rendered.prompt;
          snapshotSource = "yml";
        }
      } else {
        // Default path: no yml template → use 10-part assembly
        pluginPrompt = await buildDefaultPrompt(config, meta, stageConfig, base, execFn, notify, ctx.session);
        snapshotSource = "default";
      }

      // 268: a custom stage template predating {{quality_scan_context}} still
      // receives the review-entry scan section — appended exactly once (the
      // same-visit memo returns the identical rendered string).
      const qualityScanContext = await buildQualityScanContext(config, meta, execFn, ctx.session);
      if (qualityScanContext !== null && !pluginPrompt.includes(qualityScanContext)) {
        pluginPrompt = `${pluginPrompt}\n\n---\n\n${qualityScanContext}`;
      }

      // 193 Phase 1 (task 4): a custom stage template that predates the
      // {{design_review_smart_guidance}} placeholder still receives the
      // smart decision protocol — appended exactly once (never duplicated
      // when the template already rendered it). Ordinary plan/review smart
      // confirm guidance is untouched.
      if (smartGuidance !== null && !pluginPrompt.includes(smartGuidance)) {
        pluginPrompt = `${pluginPrompt}\n\n---\n\n${smartGuidance}`;
      }

      // Phase 3 (170) ⑤: inject PIPELINE STATE section for frozen pipelines
      const pipelineStateSection = buildPipelineStateSection(config, meta);
      const pipelineStateSuffix = pipelineStateSection
        ? "\n\n---\n\n" + pipelineStateSection
        : "";

      // Phase 4 (189): inject RUN HEALTH WARNING for truncated/failed_transient runs
      const runHealthWarning = buildRunHealthWarning(ctx);
      const runHealthSuffix = runHealthWarning
        ? "\n\n---\n\n" + runHealthWarning
        : "";

        // Phase 4 (task 4): inject LOW BUDGET WARNING for remainingRounds === 1
  const lowBudgetWarning = await buildLowBudgetWarning(config, meta, ctx);
  const lowBudgetSuffix = lowBudgetWarning
    ? "\n\n---\n\n" + lowBudgetWarning
    : "";

  // 227 Phase 4 (D-3): the unattended contract rides the SAME single suffix
  // boundary (yml / fallback / default paths all covered exactly once).
  const unattendedSection = buildUnattendedSection(config, meta);
  const unattendedSuffix = unattendedSection ? "\n\n---\n\n" + unattendedSection : "";

  // 261 W2: SOP core rules ride the SAME single suffix boundary (yml /
  // fallback / default paths all covered exactly once; boundary re-strips).
  const sopCoreSection = await buildSopCoreSection(config, meta, notify);
  const sopCoreSuffix = sopCoreSection ? "\n\n---\n\n" + sopCoreSection : "";

  const pluginPromptFull =
    pluginPrompt +
    pipelineStateSuffix +
    runHealthSuffix +
    lowBudgetSuffix +
    unattendedSuffix +
    sopCoreSuffix;

      // 194 Phase 2 (task 4 / C4): the FINAL plugin content — yml template,
      // fallback, or default assembly, plus frozen-state and run-health
      // suffixes — is wrapped exactly once. Both rendering paths share this
      // single boundary, and the base was already stripped above, so repeated
      // injections can never stack or nest managed regions.
      const pluginBlock = wrapPluginRuntimeContext(pluginPromptFull);

      const systemPrompt = base
        ? base + PLUGIN_PROMPT_SEPARATOR + pluginBlock
        : pluginBlock;

      // Phase 5 (146) + Phase 6 (161): unified prompt snapshot — record after full assembly
      // Snapshot level controlled by config.audit.promptSnapshot (default "full")
      // "full" mode writes 3 events: combined snapshot + separate base/plugin snapshots
      // "plugin" mode writes only the wrapped plugin region (backward compatible)
      // "off" skips all snapshots
      const snapshotLevel = config.audit?.promptSnapshot ?? "full";
      if (snapshotLevel !== "off") {
        if (snapshotLevel === "full") {
          // Combined snapshot (preserves existing behavior)
          await safeWritePromptSnapshot("prompt_snapshot", {
            stage: meta.currentStage,
            pipelineId: meta.pipelineId,
            source: snapshotSource,
            prompt_hash: computeStringHash(systemPrompt),
          }, systemPrompt);
          // Base prompt snapshot (placeholder when no base exists)
          const baseContent = base || "(no base system prompt)";
          await safeWritePromptSnapshot("prompt_snapshot_base", {
            stage: meta.currentStage,
            pipelineId: meta.pipelineId,
            source: snapshotSource,
            prompt_hash: computeStringHash(baseContent),
          }, baseContent);
          // Plugin prompt snapshot — the exact wrapped region that shipped,
          // so a boundary incident can be reconstructed from the audit log.
          await safeWritePromptSnapshot("prompt_snapshot_plugin", {
            stage: meta.currentStage,
            pipelineId: meta.pipelineId,
            source: snapshotSource,
            prompt_hash: computeStringHash(pluginBlock),
          }, pluginBlock);
        } else {
          // Non-full mode (e.g., "plugin"): write only plugin content
          await safeWritePromptSnapshot("prompt_snapshot", {
            stage: meta.currentStage,
            pipelineId: meta.pipelineId,
            source: snapshotSource,
          }, pluginBlock);
        }
      }

      // G1 (188): TUI workaround — notify user of their actual input text.
      // The TUI input box may display stale content from a previous turn.
      // By echoing the latest user message, we let the user confirm what they sent.
      // Only when pipeline is active (meta exists and flowState is not aborted).
      if (meta && meta.flowState !== "aborted") {
        try {
          const userText = extractLastUserMessageText(ctx._ctx as Parameters<typeof extractLastUserMessageText>[0]);
          if (userText) {
            ctx.ui.notify("Your input: " + userText);
          }
        } catch {
          // Fail-open: notify must never block prompt injection
        }
      }

      return { systemPrompt };
    },
  };
}

/**
 * Phase 4 (191): Builds the design-review dynamic context section.
 * Injects information about current operation, writable paths, and restrictions.
 * 
 * For review operations: only current report is writable.
 * For update operations: only plan document and allowed artifacts are writable.
 * Requirements docs and source code remain read-only.
 * 
 * @param meta - Current session metadata
 * @param config - Pipeline configuration
 * @returns Prompt section string, or null if not in design-review flow
 */
function buildDesignReviewContext(
  meta: SessionMeta,
  config: PipelineConfig,
): string | null {
  const drState = meta.designReview;
  if (!drState) return null;

  // 193 Phase 3 (task 8): while a human plan-revision decision is pending the
  // dynamic context is READ-ONLY guidance only — pending state, pinned mode,
  // bound report and the explicit /pipeline-resume instruction. The operation
  // write-scope blocks below advertise a writable report, which directly
  // contradicts the tool-guard read-only enforcement (decision-guard), so the
  // decision-pending branch must be rendered INSTEAD of them, never after.
  const pendingView = buildDesignReviewPendingDecisionView(meta);
  if (pendingView !== null) {
    return [
      `# DESIGN-REVIEW DYNAMIC CONTEXT`,
      `- Status: ${DESIGN_REVIEW_PENDING_READONLY_NOTICE}`,
      `- Decision: ${formatDesignReviewPendingDecision(pendingView)}`,
      `- Plan Document: ${drState.planDoc}`,
      `- Round: ${drState.round}`,
      ``,
      `**Write Scope**: NOTHING is writable while this decision is pending. This`,
      `section OVERRIDES any STAGE WRITE SCOPE or report write-visibility text`,
      `above: write/edit tools and file-mutating bash commands are blocked by the`,
      `permission guard. Do NOT edit the report or the plan, and do NOT advance`,
      `the pipeline yourself — there is NO automatic next step until a human`,
      `records the decision.`,
      ``,
      `**How to continue**: ${DESIGN_REVIEW_PENDING_RESUME_INSTRUCTION}`,
    ].join("\n");
  }

  const operation = drState.operation;
  if (!operation) return null;

  const parts: string[] = [
    `# DESIGN-REVIEW DYNAMIC CONTEXT`,
    `- Operation: ${operation.kind}`,
    `- Phase: ${drState.phase}`,
    `- Round: ${drState.round}`,
    `- Plan Document: ${drState.planDoc}`,
  ];

  if (drState.reportDoc) {
    parts.push(`- Report Document: ${drState.reportDoc}`);
  }

  // 194 Phase 1 (C4): the advertised scope is the SAME domain the
  // permission guard enforces (single source: design-review write policy),
  // so an update is told about its standalone receipt document and a paused
  // or identity-blocked run is never promised a writable file.
  const writePolicy = resolveDesignReviewWritePolicy(meta, config);
  parts.push(``, `**Write Scope**: ${describeWriteScope(writePolicy)}`);
  if (writePolicy.mode === "ordinary" && writePolicy.finishedRelease) {
    // 194 Phase 3 (C4, task 1): a trusted finished release REMOVES the
    // handoff no-write guidance — develop proceeds normally — but the cycle's
    // own documents stay read-only, which the guard keeps enforcing.
    parts.push(
      `The design-review cycle is FINISHED with a trusted handoff receipt: develop proceeds`,
      `under the stage's normal write scope. Do NOT reopen this cycle's plan, review reports`,
      `or update receipts — the permission guard still refuses them.`,
    );
  } else if (writePolicy.mode === "scoped" && writePolicy.writable.length > 0) {
    // 235 D9 (DR-2-4): the pre-235 sentence "Everything NOT listed above is
    // read-only" contradicted the guard — unlisted non-code paths ARE writable
    // now. The deliverable paths are an IDENTITY, not the write limit, and
    // the domain line comes from the SAME policy the guard enforces.
    const hits = (writePolicy.codeDeny ?? []).join(", ");
    parts.push(
      `Deliverables are the plan/report/receipt paths above — they are an IDENTITY, not your write limit.`,
      `You may also write elsewhere in the project EXCEPT the code write-deny paths (allowedReadOnlyPaths: ${hits}).`,
      `Out-of-project targets follow protect.allowOutsideRoot; git operations stay blocked by default (gitModify=block).`,
    );
  } else if (operation.kind === "develop-handoff") {
    parts.push(
      `Pipeline is transitioning to develop stage; the transition itself is plugin-owned.`,
    );
  } else {
    parts.push(
      `Write/edit tools and file-mutating bash commands are refused right now. Do NOT attempt to produce any deliverable until the loop resumes.`,
    );
  }

  // Add authorization status
  if (drState.authorizationId) {
    parts.push(`- Authorization: ${drState.authorizationId.substring(0, 8)}...`);
  }

  return parts.join("\n");
}

/**
 * Phase 5 (162): Builds the smart confirm guidance section for stages with
 * confirm.mode === "smart". Returns null for non-smart stages or stages
 * that don't support the confirm gate (only plan/review).
 *
 * The guidance instructs the agent to self-assess complexity and explicitly
 * declare via stage_advance({ needConfirm: true }) when the work is complex,
 * or proceed automatically when not complex (recorded as confirm_smart_skip).
 *
 * @param stageConfig - Current stage configuration
 * @param meta - Current session metadata
 * @returns English protocol string, or null when not applicable
 */
function buildSmartConfirmGuidance(
  stageConfig: StageConfig,
  meta: SessionMeta,
): string | null {
  // Only plan and review stages support the confirm gate
  if (meta.currentStage !== "plan" && meta.currentStage !== "review") return null;
  // Only emit when confirm mode is "smart"
  if (stageConfig.confirm?.mode !== "smart") return null;

  const stage = meta.currentStage;
  const docRef = stage === "plan" ? "plan document" : "review report";

  return [
    `# SMART CONFIRM PROTOCOL (${stage.toUpperCase()})`,
    `Assess the complexity of your completed work.`,
    `- Complex: write "## 智能确认：复杂" to the ${docRef}, then call stage_advance({ needConfirm: true }).`,
    `- Not complex: call stage_advance() to proceed automatically (recorded in the audit log).`,
  ].join("\n");
}

/**
 * Builds the default 11-part prompt by calling each part builder and joining
 * non-null results with `\n\n---\n\n`. Used as the fallback when no yml
 * template is available or when critical placeholders are missing.
 *
 * Parts:
 * 1. Context Reference
 * 2. Domain Skill
 * 3. Stage Skill
 * 4. Loop Status (develop/fix only)
 * 5. Pipeline Status
 * 6. Verification Failures
 * 6b. Violations
 * 7. Verify Tool Guidance
 * 8. Stage Write Scope (non-loop stages)
 * 9. Stage Executor Scheduling (Phase 4: 139)
 * 10. Stage Deliverables (Phase 0: 146, plugin default deliverables)
 * 11. Smart Confirm Guidance (Phase 5: 162, plan/review smart mode only)
 *
 * @param config - Pipeline configuration
 * @param meta - Current session metadata
 * @param stageConfig - Current stage configuration
 * @param base - The base system prompt from ctx.getSystemPrompt()
 * @returns Assembled prompt string
 */
async function buildDefaultPrompt(
  config: PipelineConfig,
  meta: SessionMeta,
  stageConfig: StageConfig,
  base: string,
  /** 210 Phase 6: DI shell execution for the deterministic review evidence */
  execFn?: ExecFn,
  notify?: (msg: string) => void,
  /** 268: session adapter for persisting the review-entry quality scan fact */
  session?: { updateMeta(patch: Partial<SessionMeta>): unknown },
): Promise<string> {
  const part1 = buildContextReference(config, meta);
  const part2 = await buildDomainSkill(config, stageConfig, meta);
  const part3 = await buildStageSkill(config, stageConfig, meta, base, notify);
  const part4 = await buildLoopStatus(config, meta);
  const part5 = buildPipelineStatus(config, meta);
  const part6 = buildVerifyFailurePrompt(meta);
  const part6b = buildViolationPrompt(meta);
  const part7 = buildVerifyToolGuidance(stageConfig);
  // Part 8: Stage Write Scope (standalone for non-loop stages; loop stages get it in Part 4)
  const part8 = (meta.currentStage !== "develop" && meta.currentStage !== "fix")
    ? buildStageWriteScope(stageConfig, config, true, meta.currentStage, meta)
    : null;
  // Part 9: Stage Executor Scheduling (Phase 4: 139)
  const part9 = await buildStageExecutor(config, stageConfig, meta);
  // Part 10: Plugin Default Deliverables (Phase 0: 146)
  const part10 = await buildStageDeliverables(config, meta);
  // Part 11: Smart Confirm Guidance (Phase 5: 162)
  const part11 = buildSmartConfirmGuidance(stageConfig, meta);
  // Part 12: Design-Review Dynamic Context (Phase 4: 191)
  const part12 = buildDesignReviewContext(meta, config);
  // Part 13: Deterministic Review Change Evidence (Phase 6: 210 — review stage
  // only; null elsewhere). On review it is NEVER null: a host without exec
  // gets an explicit "Evidence unavailable" section (210 review issue 4), so
  // the reviewer always sees why the deterministic list is missing.
  const part13 = await buildReviewChangeEvidence(config, meta, execFn);
  // Part 14: Task Continuity (219 Phase 6 — only when there IS an interruption).
  const part14 = buildTaskContinuitySection(config, meta);
  // Part 15: Review-entry quality scan findings (268 — review stage only;
  // null elsewhere).
  const part15 = await buildQualityScanContext(config, meta, execFn, session);

  const promptParts = [part1, part2, part3, part4, part5, part6, part6b, part7, part8, part9, part10, part11, part12, part13, part14, part15].filter(
    (p): p is string => p !== null,
  );

  return promptParts.join("\n\n---\n\n");
}

/**
 * Builds the dynamic placeholder values map for template rendering.
 * Maps each of the known placeholder keys to its computed value (193 Phase 1:
 * smart guidance is pre-computed by the caller so the same text serves both
 * template substitution and the append-once safety net).
 * Null values trigger paragraph-level removal in renderStageTemplate.
 *
 * @param config - Pipeline configuration
 * @param meta - Current session metadata
 * @param stageConfig - Current stage configuration
 * @param base - The base system prompt from ctx.getSystemPrompt()
 * @returns Record mapping placeholder keys (without {{}}) to their values
 */
async function buildDynamicValues(
  config: PipelineConfig,
  meta: SessionMeta,
  stageConfig: StageConfig,
  base: string,
  /** 193 Phase 1: pre-computed smart review guidance (shared with append-once) */
  designReviewSmartGuidance: string | null = null,
  /** 210 Phase 6: DI shell execution for the deterministic review evidence */
  execFn?: ExecFn,
  notify?: (msg: string) => void,
  /** 268: session adapter for persisting the review-entry quality scan fact */
  session?: { updateMeta(patch: Partial<SessionMeta>): unknown },
): Promise<Record<string, string | null>> {
  const isLoopStage = meta.currentStage === "develop" || meta.currentStage === "fix";

  return {
    context_reference: buildContextReference(config, meta),
    domain_skill: await buildDomainSkill(config, stageConfig, meta),
    // Part 3: Stage Skill — now also available as {{stage_skill}} placeholder in yml templates
    // Idempotent: returns null if skill already preloaded in base
    stage_skill: await buildStageSkill(config, stageConfig, meta, base, notify),
    loop_status: await buildLoopStatus(config, meta),
    pipeline_status: buildPipelineStatus(config, meta),
    verify_failures: buildVerifyFailurePrompt(meta),
    violations: buildViolationPrompt(meta),
    verify_tool_guidance: buildVerifyToolGuidance(stageConfig),
    // Write scope: null for loop stages (embedded in loop_status), built for non-loop
    stage_write_scope: isLoopStage ? null : buildStageWriteScope(stageConfig, config, true, meta.currentStage, meta),
    // Phase 4 (139): Stage executor scheduling segment (reads from yml)
    stage_executor: await buildStageExecutor(config, stageConfig, meta),
    // Phase 0 (146): Plugin default deliverables (reads from yml stage_deliverable_{stage})
    stage_deliverables: await buildStageDeliverables(config, meta),
    // Phase 5 (162): Smart confirm guidance (plan/review smart mode only; null → paragraph removed)
    smart_confirm_guidance: buildSmartConfirmGuidance(stageConfig, meta),
    // Phase 4 (191): Design-review dynamic context (null when not in design-review flow → paragraph removed)
    design_review_context: buildDesignReviewContext(meta, config),
    // Phase 1 (193): Design-review smart plan-revision decision protocol
    // (null outside smart review mode → paragraph removed)
    design_review_smart_guidance: designReviewSmartGuidance,
    // Phase 6 (210): Deterministic review change evidence — custom templates may
    // reference {{review_change_evidence}} explicitly (guide.md stays unchanged;
    // null outside review → paragraph removed; on review never null, 210 review
    // issue 4)
    review_change_evidence: await buildReviewChangeEvidence(config, meta, execFn),
    // 219 Phase 6: task-continuity section (null when there is no interruption →
    // paragraph removed, keeping clean prompts byte-identical).
    task_continuity: buildTaskContinuitySection(config, meta),
    // 268: review-entry quality scan section (null outside review → paragraph removed).
    quality_scan_context: await buildQualityScanContext(config, meta, execFn, session),
  };
}

// ─── Stage executor mapping (Phase 4 / 139 + Phase 0 / 146) ─────────────────

/** Stage → subagent_type mapping for {{stage_executor}} injection */
const STAGE_EXECUTOR_MAP: Record<string, { subagent_type: string; mode: string }> = {
  clarify: { subagent_type: "feat-design-plan-agent", mode: "lightweight-advance" },
  plan: { subagent_type: "feat-design-plan-agent", mode: "lightweight-advance" },
  develop: { subagent_type: "develop-agent", mode: "task-invocation" },
  review: { subagent_type: "code-review-agent", mode: "task-invocation" },
  fix: { subagent_type: "code-review-withfix-agent", mode: "task-invocation" },
};

/**
 * Builds the stage executor scheduling segment for {{stage_executor}} placeholder.
 * Returns the per-stage executor configuration text, or null for stages that
 * don't have executor injection (completed, awaiting_human).
 *
 * Reads from yml `stage_executor_{stage}` key first; fills {subagent_type} and
 * {context_arg} placeholders from the stage→agent mapping. Falls back to
 * hardcoded English default text when yml key is missing or empty.
 *
 * @param config - Pipeline configuration (for projectRoot to load yml)
 * @param _stageConfig - Current stage configuration
 * @param meta - Current session metadata
 * @returns Rendered executor segment string, or null if not applicable
 */
async function buildStageExecutor(
  config: PipelineConfig,
  _stageConfig: StageConfig,
  meta: SessionMeta,
): Promise<string | null> {
  const executor = STAGE_EXECUTOR_MAP[meta.currentStage];
  if (!executor) {
    return null;
  }

  // Phase 4 (171) High A: compute active-spawn note (shared by yml and fallback paths).
  // Gated by probe=live to avoid "zombie clause" when the spawn has already settled.
  // review#2 Low: on probe=unknown (manager singleton absent), fall back to the
  // ACTIVE_SPAWN_TTL_MS heuristic for visibility hint purposes (non-blocking).
  // 218 P0 (T0.7): entries with `source === "event"` (manual / Agent-tool
  // dispatches recorded by `subagents:started`) follow the SAME probe rules —
  // the ledger is the single "already live" truth regardless of source; an
  // event entry with an agentId is live only while `probeAgentState` says so,
  // and `reserved` in-flight entries are covered by the time-based degrade.
  // Note: tool-guard's checkLiveSpawn was removed in Phase 2 / 175 (dead code after
  // evidence-based refactor); this prompt-injector visibility logic is independent.
  const activeSpawn = meta.activeSpawns?.[meta.currentStage];
  let activeSpawnNote = "";
  if (activeSpawn) {
    let isLive = false;
    if (activeSpawn.agentId) {
      // Primary: probe manager singleton (rpc- AND event-sourced entries alike)
      const probe = probeAgentState(activeSpawn.agentId);
      if (probe === "live") {
        isLive = true;
      } else if (probe === "unknown") {
        // Manager singleton absent → degrade to time-based check (aligned with tool-guard)
        const age = Date.now() - activeSpawn.startedAt;
        isLive = age < ACTIVE_SPAWN_TTL_MS;
      }
      // probe === "settled" → isLive stays false
    } else {
      // Fallback: time-based check (no agentId recorded, e.g. reserved dispatch in flight)
      const age = Date.now() - activeSpawn.startedAt;
      isLive = age < ACTIVE_SPAWN_TTL_MS; // staleness threshold (218: single source constant)
    }
    if (isLive) {
      activeSpawnNote = `\n**⚠ Active spawn**: An auto-spawned \`${executor.subagent_type}\` is already executing this stage. Await its completion notification; do NOT spawn a duplicate, and do NOT self-execute its deliverable in the main thread.`;
    }
  }

  // 218 Phase 1 (T1.5): "queued" must never read as main-thread work. When the
  // plugin already owns the dispatch queue for this stage, say so explicitly.
  // Mutually exclusive with the active-spawn note (an ACTIVE executor wins —
  // the queued entry is about to become that active spawn).
  let queuedNote = "";
  if (meta.pendingSpawns?.[meta.currentStage]) {
    queuedNote = `\n**⏳ Spawn queued**: the plugin has already queued this stage's executor; it will dispatch automatically at the end of this turn. Do NOT spawn it.`;
  }
  const queuedSpawnNote = activeSpawnNote ? "" : queuedNote;

  // Try to load per-stage executor text from yml `stage_executor_{stage}` key
  const ymlKey = `stage_executor_${meta.currentStage}`;
  const promptConfig = await loadPromptConfig(config.projectRoot);
  const ymlTemplate = promptConfig[ymlKey];

  // 221 Phase 1: the marker primaries are config-driven (job JSON → stage
  // `completionMarker` → defaults). PROMPT-ONLY: the precheck switch is the
  // stage `completionMarker` alone (see `mergeCompletionMarkers`).
  const { completionMarker: completionPrimary } = resolveClarifyPromptMarkers(config);

  if (ymlTemplate && ymlTemplate.trim()) {
    // Fill placeholders from yml template.
    // 221 (INV-4): marker primaries AND alias lists resolve through the shared
    // substituter, so a custom primary is never paired with default aliases.
    const withContext = ymlTemplate
      .replaceAll("{subagent_type}", executor.subagent_type)
      .replaceAll("{context_arg}", `<document path filled by main thread, e.g. _Plan.md>`)
      .replaceAll("{active_spawn_note}", activeSpawnNote)
      .replaceAll("{queued_spawn_note}", queuedSpawnNote);
    return substituteClarifyMarkerPlaceholders(withContext, resolveClarifyPromptMarkers(config));
  }

  // Fallback: hardcoded English default text (when yml key is missing/empty)
  const lines: string[] = [];
  lines.push("## Stage Executor Scheduling");
  lines.push("");

  if (meta.currentStage === "clarify") {
    // Clarify: user-invoked lightweight-advance mode
    lines.push(`This stage is executed by the user-invoked agent: \`${executor.subagent_type}\``);
    lines.push("");
    lines.push(`**Scheduling**: User @\`${executor.subagent_type}\` in chat with the requirement document path.`);
    lines.push(`**Return protocol**: On \`full-und?\` confirmation, write the \`${completionPrimary}\` marker to the requirement document and STOP. Do NOT call \`stage_advance\` — the \`agent_settled\` hook auto-verifies (completionMarker) and advances to \`plan\`.`);
    // Phase 2 (172) G2: triage guidance for owner session
    lines.push(`**Triage**: If the user asks an unrelated question (not @mention with doc path or round args), answer briefly and do NOT touch pipeline state. Only pipeline-turn messages (containing verification results, stage routing, or @agent doc args) trigger verification.`);
    // Phase 7 (172) G1 + Phase 1 (175 R2Q2) + Phase 4 / 177 (D7): plugin-owned re-launch.
    // The plugin spawns the new task; direct model invocation is intercepted/rewritten.
    lines.push(`**Re-launch**: When the user mentions \`@${executor.subagent_type} {file} {args}\` during clarify, the plugin spawns a **new task** with \`description = Clarify: {file} {args}\` — the previous task is never resumed. Each round gets its own plugin-owned task title reflecting the round number, carrying the user's current-round args verbatim (e.g. \`2 答\`).`);
  } else if (executor.mode === "task-invocation") {
    lines.push(`This stage is executed by sub-agent: \`${executor.subagent_type}\``);
    lines.push("");
    // Phase 2 / 175 (R2Q5A) + Phase 4 / 177 (D7④): the plugin owns spawning.
    // 218 T1.4: synced with the yml `stage_executor_*` wording — a queued spawn
    // is plugin-owned work, never an instruction for the main thread.
    lines.push(`**Scheduling**: The plugin auto-spawns \`${executor.subagent_type}\` on stage entry. Main thread must NOT re-invoke. The plugin owns dispatch. Never call \`${executor.subagent_type}\` yourself while a plugin spawn is queued or active. A one-shot manual dispatch is authorized ONLY after the plugin reports a \`pending_spawn_stalled\` event, and only once.`);
    lines.push(`**Return protocol**: Sub-agent returns \`nextStage: <stage>\` suggestion; main thread calls stage_advance.`);
    lines.push(`**Context**: context_arg filled by main thread from document artifacts (e.g. \`_Plan.md\`, \`_Develop_Commit.md\`)`);
  } else {
    // lightweight-advance: plan stage — the plugin owns dispatch on stage
    // transitions and auto-job start stages; the HUMAN track starting a new
    // pipeline AT this stage is the one exception that must @ the agent itself.
    // 224 Phase 3: verbatim twins of the yml `stage_executor_plan` Scheduling
    // line — three copies (yml / fallback / business project) must not drift.
    lines.push(`This stage uses \`${executor.subagent_type}\` (lightweight advance mode).`);
    lines.push("");
    lines.push(`**Scheduling**: The plugin owns dispatch on every stage entry it controls — a stage transition, or an auto job's start stage — and spawns \`${executor.subagent_type}\` automatically; do NOT invoke the agent yourself while a plugin spawn is active or queued. The ONE exception is the human track starting a new pipeline AT this stage (\`/pipeline-start\` with this stage as start stage): nothing is spawned there, so invoke @\`${executor.subagent_type}\` with the plan document path yourself. The agent returns \`nextStage: develop\`; the main thread calls stage_advance.`);
    lines.push(`**Context**: context_arg filled by main thread from document artifacts`);
  }

  // 218 T1.5: the active note wins over the queued note (mutual exclusion —
  // same slot semantics as the yml `{active_spawn_note}`/`{queued_spawn_note}`).
  const executorNote = activeSpawnNote || queuedSpawnNote;
  if (executorNote) {
    lines.push(executorNote);
  }

  return lines.join("\n");
}

/**
 * Builds the plugin default deliverables segment for {{stage_deliverables}} placeholder.
 * Reads from yml `stage_deliverable_{stage}` key and wraps with a header.
 * Returns null when the key is missing/empty (paragraph auto-removed by renderStageTemplate).
 *
 * 168 Phase 3: Replaces `{pipelineId}` placeholder in the rendered output with
 * the actual pipelineId from session metadata, so the model sees real values
 * rather than literal placeholder strings.
 *
 * @param config - Pipeline configuration (for projectRoot to load yml)
 * @param meta - Current session metadata
 * @returns Rendered deliverables segment string, or null if not applicable
 */
async function buildStageDeliverables(
  config: PipelineConfig,
  meta: SessionMeta,
): Promise<string | null> {
  const ymlKey = `stage_deliverable_${meta.currentStage}`;
  const promptConfig = await loadPromptConfig(config.projectRoot);
  const value = promptConfig[ymlKey];

  // 204 Phase 2: the plan-stage naming constraint is deterministic, so it must be
  // injected even when the yml key is missing — the early return therefore
  // depends on BOTH sources being empty.
  const isPlanStage = meta.currentStage === "plan";
  // 222 Phase 5: the fallback names the RESOLVED design directory.
  const targetFile = meta.requirementDoc
    ? `\`${planDocRelPathFromRequirementDoc(meta.requirementDoc)}\``
    : `\`${docsDirsOf(config).designDir}/{reqBase}_Plan.md\` (same directory as the requirement doc)`;
  const planSuffix = isPlanStage
    ? `\n\n**Naming**: ${PLAN_DOC_NAMING_CONSTRAINT}\n**Target file**: ${targetFile}`
    : "";

  const hasYmlValue = !!value && !!value.trim();
  if (!hasYmlValue && !planSuffix) {
    return null;
  }

  // 168 Phase 3: substitute {pipelineId} so the model sees real pipelineId
  // 221 Phase 1 (INV-4): the clarify deliverables carry {completionMarker} /
  // {answerMarker}; resolve them with the SAME config the executor segment
  // uses so one clarify turn never asks for two different marks.
  const pipelineId = meta.pipelineId ?? "";
  const markers = resolveClarifyPromptMarkers(config);
  const rendered = hasYmlValue
    ? substituteClarifyMarkerPlaceholders(
        // 222 Phase 5: the yml ships docs-path tokens; resolve them here so the
        // injected deliverables carry the configured directories.
        renderDocsPathTokens(value.trim(), docsDirsOf(config)).replaceAll("{pipelineId}", pipelineId),
        markers,
      )
    : "";

  // Phase 3 (182) Task 3: append commit doc naming constraint for develop/fix
  // stages so the model sees the rule at the point of writing commit docs.
  const isLoopStage = meta.currentStage === "develop" || meta.currentStage === "fix";
  const namingSuffix = isLoopStage ? `\n\n**Naming**: ${COMMIT_DOC_NAMING_CONSTRAINT}` : planSuffix;

  // 204 Phase 2: an absent yml value must not leave an empty line under the header.
  return rendered
    ? `# STAGE DELIVERABLES (PLUGIN)\n${rendered}${namingSuffix}`
    : `# STAGE DELIVERABLES (PLUGIN)${namingSuffix}`;
}

// ─── skillsDedup: gated deduplication of <available_skills> blocks ──────────

/** Contract header line from pi skills.js:281 */
const SKILLS_INTRO_LINE = "The following skills provide specialized instructions for specific tasks.";

/** Result of the skillsDedup pure function */
export interface SkillsDedupResult {
  /** Deduplicated prompt (byte-identical to input when no-op) */
  prompt: string;
  /** Number of duplicate pairs removed (0 = no-op) */
  removedPairs: number;
  /** Net bytes removed (UTF-8 byte length delta) */
  removedBytes: number;
  /** Set only on abnormal paths (fail-open) */
  skippedReason?: "mismatch" | "malformed";
  /** Error message when caught exception triggered fail-open (for caller audit) */
  error?: string;
}

/** Represents a matched pair: header line → closing tag line (inclusive) */
interface SkillPairRange {
  start: number;
  end: number;
}

/** Count non-overlapping occurrences of needle in haystack */
function countNeedle(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count++;
    pos = idx + needle.length;
  }
  return count;
}

/** Result of extracting skill pairs from prompt lines */
interface ExtractResult {
  pairs: SkillPairRange[];
  /** True if any header→closing interval was missing the <available_skills> open tag */
  malformed: boolean;
}

/**
 * Extract skill pairs from prompt lines.
 * Each pair: header line (SKILLS_INTRO_LINE) → nearest </available_skills> line.
 * Between them, an <available_skills> open tag must exist.
 *
 * If a header→closing interval lacks the open tag, the pair is skipped and
 * `malformed` is set to true, but scanning continues so subsequent valid pairs
 * are still extracted. The caller decides how to handle the malformed flag.
 */
function extractSkillPairs(lines: string[]): ExtractResult {
  const pairs: SkillPairRange[] = [];
  let malformed = false;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() !== SKILLS_INTRO_LINE) continue;
    // Find nearest </available_skills> after header
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j].trim() !== "</available_skills>") continue;
      // Verify <available_skills> open tag exists between header and closing
      let hasOpen = false;
      for (let k = i + 1; k < j; k++) {
        if (lines[k].includes("<available_skills>")) {
          hasOpen = true;
          break;
        }
      }
      if (!hasOpen) {
        // Structural anomaly: mark malformed but continue scanning
        // so subsequent valid pairs are still extracted
        malformed = true;
        i = j; // advance past this malformed pair
        break;
      }
      pairs.push({ start: i, end: j });
      i = j; // advance past this pair
      break;
    }
  }
  return { pairs, malformed };
}

/** Extract trimmed block text for a pair (start..end inclusive) */
function pairBlockText(lines: string[], pair: SkillPairRange): string {
  return lines.slice(pair.start, pair.end + 1).join("\n").trim();
}

/** Find index of last line matching "Current working directory:" prefix */
function findLastCwdLineIndex(lines: string[]): number {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trimStart().startsWith("Current working directory:")) {
      return i;
    }
  }
  return -1;
}

/** Find index of first non-empty line starting from `from` */
function findNextNonEmpty(lines: string[], from: number): number {
  for (let i = from; i < lines.length; i++) {
    if (lines[i].trim() !== "") return i;
  }
  return -1;
}

/** Check if a line is a cwd line */
function isCwdLine(line: string): boolean {
  return line.trimStart().startsWith("Current working directory:");
}

/** Check if a line index falls within any removal range */
function isInAnyRemovalRange(idx: number, ranges: Array<[number, number]>): boolean {
  for (const [lo, hi] of ranges) {
    if (idx >= lo && idx <= hi) return true;
  }
  return false;
}

/**
 * Gated deduplication of `<available_skills>` blocks in the system prompt.
 *
 * Removes duplicate blocks that arise when pi-subagents append-mode subagent
 * sessions receive the block both from the parent prompt and pi core
 * unconditional append. Only triggers when:
 * - At least 2 well-formed pairs exist (header + open tag + closing tag)
 * - All pairs are byte-identical (after trim)
 *
 * Strategy: keep the LAST pair, remove all preceding ones.
 * For each removed pair, also removes the immediately following non-empty
 * "Current working directory:" line if it matches the prompt's last such line.
 *
 * Fail-open: any structural anomaly returns the original prompt unchanged.
 *
 * @param prompt - The raw system prompt string
 * @returns Deduplication result with the processed prompt and metadata
 */
export function skillsDedup(prompt: string): SkillsDedupResult {
  const noop: SkillsDedupResult = { prompt, removedPairs: 0, removedBytes: 0 };

  try {
    // Short-circuit: fewer than 2 opening tags → no duplication possible
    if (countNeedle(prompt, "<available_skills>") < 2) return noop;

    const lines = prompt.split("\n");
    const { pairs, malformed } = extractSkillPairs(lines);

    // Structural anomaly detected (header→closing without open tag) → fail-open
    if (malformed) {
      return { ...noop, skippedReason: "malformed" };
    }

    // Fewer than 2 complete pairs → no-op
    if (pairs.length < 2) return noop;

    // Byte-identity check across all pairs (trimmed block comparison)
    const referenceText = pairBlockText(lines, pairs[0]);
    for (let i = 1; i < pairs.length; i++) {
      if (pairBlockText(lines, pairs[i]) !== referenceText) {
        return { ...noop, skippedReason: "mismatch" };
      }
    }

    // All pairs identical → keep last, remove all preceding
    const pairsToRemove = pairs.slice(0, -1);
    const lastCwdIdx = findLastCwdLineIndex(lines);
    const removeRanges: Array<[number, number]> = [];

    for (const pair of pairsToRemove) {
      let rangeEnd = pair.end;
      // Check if next non-empty line after closing tag is a cwd line matching the last
      const nextNonEmpty = findNextNonEmpty(lines, pair.end + 1);
      if (nextNonEmpty !== -1 && isCwdLine(lines[nextNonEmpty]) && lastCwdIdx !== -1) {
        if (lines[nextNonEmpty] === lines[lastCwdIdx]) {
          rangeEnd = nextNonEmpty; // include cwd line in removal
        }
      }
      removeRanges.push([pair.start, rangeEnd]);
    }

    // Build result by excluding removed line ranges
    const keptLines: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (!isInAnyRemovalRange(i, removeRanges)) {
        keptLines.push(lines[i]);
      }
    }

    const result = keptLines.join("\n");
    return {
      prompt: result,
      removedPairs: pairsToRemove.length,
      // Use Buffer.byteLength for accurate UTF-8 byte count (not UTF-16 code units)
      removedBytes: Buffer.byteLength(prompt) - Buffer.byteLength(result),
    };
  } catch (err: unknown) {
    // Any internal error → fail-open with malformed; capture error for caller audit
    const errMsg = err instanceof Error ? err.message : String(err);
    return { ...noop, skippedReason: "malformed", error: errMsg };
  }
}
