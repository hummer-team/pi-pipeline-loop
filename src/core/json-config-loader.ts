/**
 * @module json-config-loader
 * Reads pipeline_loop.json and resolves it into a full PipelineConfig.
 *
 * Diagnostics: this module runs BEFORE `initAuditLog` (the composition root
 * loads the config, then `createPipeline` initializes the audit directory), so a
 * config-parse warning can never reach the audit log — `console.warn` is the
 * only channel that survives, and it is the established style of this file.
 * Everything that runs AFTER initialization (219 auto-pipeline runtime,
 * tool-guard, cleanup, …) writes diagnostics through `safeWriteAuditLog`
 * instead (review round 2, issue 6).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ArchiveJsonConfig,
  ConfirmConfig,
  ConfirmMode,
  DecisionPolicyConfig,
  DecisionPolicyRule,
  DocsDirs,
  DocsJsonConfig,
  PipelineConfig,
  PipelineJsonConfig,
  PipelineStage,
  ProtectConfig,
  StageConfig,
  StageJsonConfig,
  StartStageMode,
  VerifyJsonConfig,
  WhitelistMissConfig,
  WhitelistMissMode,
  WatchdogConfig,
} from "../types";
import { validateDecisionPolicy } from "./decision-policy/policy-config";
import { parseQualityConfig } from "./quality/config";
import { loadClarifyProtocolConfig } from "./auto-pipeline/clarify-protocol-config";
import { mergeCompletionMarkers, normalizeMarkerConfig } from "./auto-pipeline/clarify-anchors";
import { resolveAllowOutsideRoots } from "../utils/allow-outside-root";
import {
  buildStageTypeToolDefaults,
  deriveDocsDirs,
  normalizeDocsDir,
  resolveStageDirOverride,
} from "../docs-paths";
import {
  CONFIG_DIR_NAME,
  PI_PREFIX,
  DEFAULT_SKILL_PATH,
  DEFAULT_VERIFY_FILE,
  DEFAULT_CONFIRM_MAX_REJECTIONS,
  DEFAULT_CONFIRM_OVERFLOW,
  DEFAULT_SPAWN_WAIT_TIMEOUT_MS,
  DEFAULT_MAX_LOOP_CYCLES,
  DEFAULT_STAGE_IDLE_TIMEOUT_MS,
  DEFAULT_STAGE_TIMEOUT_MS,
  DEFAULT_DOCS_FALLBACK_DIRS,
  DEFAULT_ARCHIVE_DEST,
  resolveStagePath,
} from "../constants";

const VALID_STAGES = new Set<PipelineStage>([
  "clarify",
  "plan",
  "design-review",
  "develop",
  "review",
  "fix",
  "awaiting_human",
  "completed",
]);

/**
 * 210 Phase 0: documented blockedReason keys eligible for policy rules.
 * Keys NOT listed here still warn (requirement 5.2: forward compatibility for
 * future reasons) but are KEPT — an unknown reason with no configured rule
 * simply behaves as "no entry" at resolve time.
 */
const KNOWN_POLICY_REASONS = new Set<string>([
  "*",
  "max_loop_cycles",
  "confirm_awaiting_human",
  "dismiss_overflow",
  "loop_halt_overflow",
  "loop_overflow",
  // 210 Phase 2: the reason written by the stage watchdog's freeze (5.4).
  "stage_timeout",
  // 216 P3: repeated stage-exit refusal freeze (auto chain, decision menu).
  // Registered so a user following the guide's decisionPolicy advice for this
  // reason does not get an unknown-reason warning on every config load (R6-9).
  "stage_exit_refused_overflow",
  "transient_retry_overflow",
  "verify_attempt_overflow",
  "verify_config_error",
  "verify_failure_loop_overflow",
  "violation_overflow",
  // the two loop-exhaustion freeze reasons route through
  // the decisionPolicy chain exactly like the historical reasons.
  "no_progress_detected",
  "design_review_budget_exhausted",
]);

export function loadJsonConfig(jsonPath: string): PipelineJsonConfig {
  const raw = fs.readFileSync(jsonPath, "utf-8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error("[pi-pipeline] Invalid JSON in pipeline config file: " + jsonPath);
    throw new Error(`Invalid JSON in pipeline config file: ${jsonPath}`);
  }

  if (!parsed || typeof parsed !== "object") {
    throw new Error(
      `Pipeline config must be a JSON object, got ${typeof parsed}`,
    );
  }

  const json = parsed as Record<string, unknown>;

  if (!json.stages || typeof json.stages !== "object") {
    throw new Error(`pipeline_loop.json must contain a "stages" object`);
  }

  const stages = json.stages as Record<string, unknown>;
  for (const [key, value] of Object.entries(stages)) {
    if (!VALID_STAGES.has(key as PipelineStage)) {
      console.warn(
        `[pi-pipeline] Unknown stage "${key}" in pipeline_loop.json — skipping`,
      );
      continue;
    }
    if (typeof value !== "object" || value === null) {
      throw new Error(
        `Stage "${key}" in pipeline_loop.json must be an object`,
      );
    }
  }

  // 212 Phase 1: parse the design-review interaction-policy block ONCE
  // (invalid values warn here and resolve to undefined = field omitted).
  const drInteractionPolicy = parseDesignReviewConfig(json.designReview);

  return {
    stages: (json.stages as Partial<
      Record<PipelineStage, StageJsonConfig>
    >) || {},
    projectRoot: typeof json.projectRoot === "string" ? json.projectRoot : undefined,
    auditDir: typeof json.auditDir === "string" ? json.auditDir : undefined,
    domainDir: typeof json.domainDir === "string" ? json.domainDir : undefined,
    piWorkDir: parsePiWorkDir(json.piWorkDir),
    maxLoops: typeof json.maxLoops === "number" ? json.maxLoops : undefined,
    maxLoopCycles:
      typeof json.maxLoopCycles === "number" ? json.maxLoopCycles : undefined,
    maxVerifyAttempts:
      typeof json.maxVerifyAttempts === "number" ? json.maxVerifyAttempts : undefined,
    spawnWaitTimeoutMs: parseSpawnWaitTimeoutMs(json.spawnWaitTimeoutMs),
    output: parseOutputConfig(json.output),
    llmExtract: typeof json.llmExtract === "boolean" ? json.llmExtract : undefined,
    protect: parseProtectConfig(json.protect),
    startStageMode: parseStartStageMode(json.startStageMode),
    audit: parseAuditConfig(json.audit),
    init: parseInitConfig(json.init),
    maxConfirmRejections:
      typeof json.maxConfirmRejections === "number"
        ? json.maxConfirmRejections
        : undefined,
    confirmOverflow:
      json.confirmOverflow === "ask" || json.confirmOverflow === "terminate"
        ? json.confirmOverflow
        : undefined,
    compact: parseCompactConfig(json.compact),
    // 206 Phase 0: docs.stageDirs and archive scan/dest configuration
    docs: parseDocsConfig(json.docs),
    archive: parseArchiveConfig(json.archive),
    // 210 Phase 0: pass BLOCKS through verbatim; structural parsing +
    // fail-fast validation happen in resolvePipelineConfig (single source).
    decisionPolicy: json.decisionPolicy as PipelineJsonConfig["decisionPolicy"],
    watchdog: json.watchdog as PipelineJsonConfig["watchdog"],
    // 212 Phase 1 (review note F13): assembly point 1/2 — parse EARLY so an
    // invalid `decisionAutoReprompt` warns once here; the normalized block is
    // attached ONLY when configured, so it survives into resolvePipelineConfig
    // (assembly point 2) without breaking config-shape deep-equality checks.
    ...(drInteractionPolicy ? { designReview: drInteractionPolicy } : {}),
    // 210 review issue 1 (High): the top-level `verify` block must survive
    // this return too — resolvePipelineConfig reads
    // `json.verify?.requireCommitProof` for the GLOBAL commit-proof fallback,
    // and dropping it here made `config.verify` permanently undefined. Typed
    // through parseRequireCommitProofEntry (no truthy-string leakage).
    verify: parseTopLevelVerifyConfig(json.verify),
    // 261 W2: inline SOP core rules switch — validated boolean passthrough
    // (a non-boolean warns and is omitted; unconfigured keys stay absent).
    ...parseTopLevelBooleanSwitch(json.sopCoreInline, "sopCoreInline"),
    // 261 W3: manual clarify auto-dispatch gate — same passthrough contract.
    ...parseTopLevelBooleanSwitch(json.manualClarifyAutoDispatch, "manualClarifyAutoDispatch"),
    // 265: design-review terminal auto-consume opt-out — same passthrough contract.
    ...parseTopLevelBooleanSwitch(json.designReviewTerminalAutoConsume, "designReviewTerminalAutoConsume"),
    // 267: quality block is validated once in resolvePipelineConfig; pass raw through.
    ...(json.quality !== undefined ? { quality: json.quality } : {}),
  };
}

/**
 * Parses a verify mode string from JSON config, validating and defaulting.
 * Returns "hook" for undefined/invalid values with a console warning.
 */
function parseVerifyMode(raw: unknown): "hook" | "tool" {
  if (raw === "hook" || raw === "tool") {
    return raw;
  }
  if (raw !== undefined) {
    console.warn(
      `[pi-pipeline] Invalid verify.mode "${String(raw)}" — falling back to "hook"`,
    );
  }
  return "hook";
}

/**
 * Parses the output configuration from JSON config.
 * Validates that output is an object and pipelineStage is boolean.
 * Returns undefined for missing/invalid output; logs warning for invalid values.
 */
function parseOutputConfig(raw: unknown): { pipelineStage?: boolean } | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object") {
    console.warn(`[pi-pipeline] Invalid output config — expected object, got ${typeof raw}`);
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const pipelineStage = obj.pipelineStage;
  if (pipelineStage !== undefined && typeof pipelineStage !== "boolean") {
    console.warn(
      `[pi-pipeline] Invalid output.pipelineStage "${String(pipelineStage)}" — expected boolean, ignoring`,
    );
    return undefined;
  }
  return { pipelineStage: typeof pipelineStage === "boolean" ? pipelineStage : undefined };
}

/**
 * Parses the audit configuration from JSON config.
 * Validates promptSnapshot is one of "full" | "plugin" | "off" and
 * autoDecisions is a boolean (219 Phase 0). Invalid keys warn and resolve to
 * the defaults at resolvePipelineConfig (promptSnapshot "full",
 * autoDecisions true). Returns undefined for missing/invalid audit config.
 */
function parseAuditConfig(raw: unknown): { promptSnapshot?: "full" | "plugin" | "off"; autoDecisions?: boolean } | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object") {
    console.warn(`[pi-pipeline] Invalid audit config — expected object, got ${typeof raw}`);
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const promptSnapshot = obj.promptSnapshot;
  if (promptSnapshot !== undefined &&
      promptSnapshot !== "full" &&
      promptSnapshot !== "plugin" &&
      promptSnapshot !== "off") {
    console.warn(
      `[pi-pipeline] Invalid audit.promptSnapshot "${String(promptSnapshot)}" — expected "full"|"plugin"|"off", ignoring`,
    );
    return undefined;
  }
  // 219 Phase 0: autoDecisions gates ONLY pipeline_auto_decision; invalid
  // values warn and resolve to the default (true) at resolvePipelineConfig.
  const autoDecisions = obj.autoDecisions;
  if (autoDecisions !== undefined && typeof autoDecisions !== "boolean") {
    console.warn(
      `[pi-pipeline] Invalid audit.autoDecisions "${String(autoDecisions)}" — expected boolean, using default true`,
    );
    return { promptSnapshot: (promptSnapshot as "full" | "plugin" | "off") ?? undefined };
  }
  return {
    promptSnapshot: (promptSnapshot as "full" | "plugin" | "off") ?? undefined,
    autoDecisions: typeof autoDecisions === "boolean" ? autoDecisions : undefined,
  };
}

/**
 * Parses the init configuration from JSON config.
 * Validates conflictCheck is one of "model" | "off".
 * Returns undefined for missing/invalid init config.
 */
function parseInitConfig(raw: unknown): { conflictCheck?: "model" | "off" } | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object") {
    console.warn(`[pi-pipeline] Invalid init config — expected object, got ${typeof raw}`);
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const conflictCheck = obj.conflictCheck;
  if (conflictCheck !== undefined &&
      conflictCheck !== "model" &&
      conflictCheck !== "off") {
    console.warn(
      `[pi-pipeline] Invalid init.conflictCheck "${String(conflictCheck)}" — expected "model"|"off", ignoring`,
    );
    return undefined;
  }
  return { conflictCheck: (conflictCheck as "model" | "off") ?? undefined };
}

/**
 * Parses and validates a spawnWaitTimeoutMs value from JSON config.
 * Must be a positive integer (milliseconds). Invalid values (non-number,
 * non-integer, <= 0, NaN) warn and return undefined so the caller can fall
 * back to DEFAULT_SPAWN_WAIT_TIMEOUT_MS. A missing value returns undefined
 * silently (no warning).
 */
function parseSpawnWaitTimeoutMs(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0 || Number.isNaN(raw)) {
    console.warn(
      `[pi-pipeline] Invalid spawnWaitTimeoutMs "${String(raw)}" — expected a positive integer (ms), falling back to ${DEFAULT_SPAWN_WAIT_TIMEOUT_MS}`,
    );
    return undefined;
  }
  return raw;
}

/**
 * Parses and validates a piWorkDir value from JSON config.
 *
 * Valid: non-empty string, not an absolute path, no ".." segments (prevents
 * path-traversal escapes from projectRoot). Invalid or missing values warn
 * (when present but invalid) and fall back to CONFIG_DIR_NAME (".pi").
 *
 * Absolute check uses `path.posix.isAbsolute` ∪ `path.win32.isAbsolute` to
 * cover both POSIX (`/`) and Windows (`C:\`, `\\server\share`) forms.
 *
 * Trailing/leading separators are stripped after the absolute check so that
 * downstream consumers (e.g. `rewritePiPrefix`) see a clean basename-free
 * directory name.
 *
 * Known issue (KI-1): `..` segment detection splits on `/` only — backslash
 * forms like `..\\escape` are not caught. This is documented but not fixed
 * per R3-Q1 decision.
 *
 * The returned value is the resolved plugin-owned asset directory (relative
 * to projectRoot). All ".pi/" prefixed config values are rewritten to this
 * directory at resolve time, except the anchor `.pi/pipeline_loop.json`.
 */
export function parsePiWorkDir(raw: unknown): string {
  if (typeof raw !== "string") {
    if (raw !== undefined) {
      console.warn(
        `[pi-pipeline] Invalid piWorkDir "${String(raw)}" — expected string, falling back to "${CONFIG_DIR_NAME}"`,
      );
    }
    return CONFIG_DIR_NAME;
  }
  if (raw.length === 0) {
    console.warn(
      `[pi-pipeline] Invalid piWorkDir "" — expected non-empty string, falling back to "${CONFIG_DIR_NAME}"`,
    );
    return CONFIG_DIR_NAME;
  }
  // Reject absolute paths (POSIX + Windows forms via standard library).
  if (path.posix.isAbsolute(raw) || path.win32.isAbsolute(raw)) {
    console.warn(
      `[pi-pipeline] Invalid piWorkDir "${raw}" — absolute path not allowed, falling back to "${CONFIG_DIR_NAME}"`,
    );
    return CONFIG_DIR_NAME;
  }
  // Normalize: strip leading/trailing separators (both / and \).
  // Placed after the absolute check to prevent /etc/pi → etc/pi security bypass.
  const normalized = raw.replace(/^[/\\]+|[/\\]+$/g, "");
  // Defensive guard: after stripping, if empty → fall back (unreachable when
  // the absolute check above already rejects leading-slash inputs, but kept
  // for safety against future input-space changes).
  if (normalized.length === 0) {
    console.warn(
      `[pi-pipeline] Invalid piWorkDir "${raw}" — empty after normalization, falling back to "${CONFIG_DIR_NAME}"`,
    );
    return CONFIG_DIR_NAME;
  }
  // Reject ".." path segments (prevents escaping projectRoot).
  // NOTE: splits on "/" only; backslash forms are not covered (KI-1).
  const segments = normalized.split("/");
  if (segments.some((seg) => seg === "..")) {
    console.warn(
      `[pi-pipeline] Invalid piWorkDir "${raw}" — contains ".." segment, falling back to "${CONFIG_DIR_NAME}"`,
    );
    return CONFIG_DIR_NAME;
  }
  return normalized;
}

/**
 * Rewrites a path value's ".pi/" prefix to the configured piWorkDir, when
 * the prefix differs from the default.
 *
 * - When `piWorkDir === ".pi"` (default): returns `p` unchanged (no-op).
 * - When `p` starts with `".pi/"`: replaces the prefix with `${piWorkDir}/`.
 * - Otherwise: returns `p` unchanged (no rewrite for non-.pi paths).
 *
 * Used at resolve time on `agentPath`, `verify.verifyFile`, `auditDir`, `domainDir`.
 * Absolute / `~/` paths do not match the prefix and are left untouched.
 */
export function rewritePiPrefix(p: string, piWorkDir: string): string {
  if (piWorkDir === CONFIG_DIR_NAME) return p;
  if (p.startsWith(PI_PREFIX)) {
    return `${piWorkDir}/${p.slice(PI_PREFIX.length)}`;
  }
  return p;
}

/**
 * Parses the protect configuration from JSON config.
 * Validates gitignore (boolean), paths (string[]), and allow (string[]).
 * Invalid types are logged as warnings and ignored.
 */
function parseProtectConfig(raw: unknown): ProtectConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object") {
    console.warn(`[pi-pipeline] Invalid protect config — expected object, got ${typeof raw}`);
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const result: ProtectConfig = {};

  // Parse gitignore (boolean)
  if (obj.gitignore !== undefined) {
    if (typeof obj.gitignore === "boolean") {
      result.gitignore = obj.gitignore;
    } else {
      console.warn(
        `[pi-pipeline] Invalid protect.gitignore "${String(obj.gitignore)}" — expected boolean, ignoring`,
      );
    }
  }

  // Parse paths (string[])
  if (obj.paths !== undefined) {
    if (Array.isArray(obj.paths) && obj.paths.every((p) => typeof p === "string")) {
      result.paths = obj.paths as string[];
    } else {
      console.warn(
        `[pi-pipeline] Invalid protect.paths — expected string[], ignoring`,
      );
    }
  }

  // Parse allow (string[])
  if (obj.allow !== undefined) {
    if (Array.isArray(obj.allow) && obj.allow.every((a) => typeof a === "string")) {
      result.allow = obj.allow as string[];
    } else {
      console.warn(
        `[pi-pipeline] Invalid protect.allow — expected string[], ignoring`,
      );
    }
  }

  // Parse ask (boolean)
  if (obj.ask !== undefined) {
    if (typeof obj.ask === "boolean") {
      result.ask = obj.ask;
    } else {
      console.warn(
        `[pi-pipeline] Invalid protect.ask "${String(obj.ask)}" — expected boolean, ignoring`,
      );
    }
  }

  // Parse gitModify enum (Phase 0 / 172; Phase 0 / 177 adds "ask")
  if (obj.gitModify !== undefined) {
    if (obj.gitModify === "allow" || obj.gitModify === "block" || obj.gitModify === "ask") {
      result.gitModify = obj.gitModify;
    } else {
      console.warn(
        `[pi-pipeline] Invalid protect.gitModify "${String(obj.gitModify)}" — expected "allow"|"block"|"ask", ignoring`,
      );
    }
  }

  // 218 F.2 + 219 Phase 0: parse whitelistMiss — string shorthand
  // ("ask"|"deny"|"allow") or the object form { mode?, stages? }.
  if (obj.whitelistMiss !== undefined) {
    const parsed = parseWhitelistMissConfig(obj.whitelistMiss);
    if (parsed !== undefined) {
      result.whitelistMiss = parsed;
    }
  }

  // 219 Phase 0: parse destructiveCommand / protectedPathPolicy — enum
  // ("deny" | "ask"). Invalid values warn and stay unset; the read-point
  // inheritance (`protect.ask` fallback) then applies (B1/M4).
  if (obj.destructiveCommand !== undefined) {
    if (obj.destructiveCommand === "deny" || obj.destructiveCommand === "ask") {
      result.destructiveCommand = obj.destructiveCommand;
    } else {
      console.warn(
        `[pi-pipeline] Invalid protect.destructiveCommand "${String(obj.destructiveCommand)}" — expected "deny"|"ask", inheriting protect.ask instead`,
      );
    }
  }
  if (obj.protectedPathPolicy !== undefined) {
    if (obj.protectedPathPolicy === "deny" || obj.protectedPathPolicy === "ask") {
      result.protectedPathPolicy = obj.protectedPathPolicy;
    } else {
      console.warn(
        `[pi-pipeline] Invalid protect.protectedPathPolicy "${String(obj.protectedPathPolicy)}" — expected "deny"|"ask", inheriting protect.ask instead`,
      );
    }
  }

  // 219 Phase 0: parse whitelistAllow — string[] of project-relative globs.
  // Entries are trimmed, empties dropped, deduplicated; absolute paths and
  // ".." segments are rejected (fail-safe: never exempt such paths).
  if (obj.whitelistAllow !== undefined) {
    if (Array.isArray(obj.whitelistAllow) && obj.whitelistAllow.every((g) => typeof g === "string")) {
      const seen = new Set<string>();
      const cleaned: string[] = [];
      for (const rawGlob of obj.whitelistAllow as string[]) {
        const glob = rawGlob.trim();
        if (glob.length === 0) continue;
        if (path.posix.isAbsolute(glob) || path.win32.isAbsolute(glob) || glob.split("/").some((seg) => seg === "..")) {
          console.warn(
            `[pi-pipeline] Invalid protect.whitelistAllow entry "${glob}" — absolute paths and ".." segments are rejected, ignoring`,
          );
          continue;
        }
        if (!seen.has(glob)) {
          seen.add(glob);
          cleaned.push(glob);
        }
      }
      result.whitelistAllow = cleaned;
    } else {
      console.warn(
        `[pi-pipeline] Invalid protect.whitelistAllow — expected string[], ignoring`,
      );
    }
  }

  // 235 D4: parse gitignoreModify — enum ("protect" | "allow"). An invalid
  // value warns and FALLS BACK to "protect" (deliberately unlike
  // `allowOutsideRoot` above, which throws): the invalid value converges to
  // the safer side (gitignore keeps protecting modifications), so fail-fast
  // is not needed; the whole key just stops being honoured.
  if (obj.gitignoreModify !== undefined) {
    if (obj.gitignoreModify === "protect" || obj.gitignoreModify === "allow") {
      result.gitignoreModify = obj.gitignoreModify;
    } else {
      console.warn(
        `[pi-pipeline] Invalid protect.gitignoreModify "${String(obj.gitignoreModify)}" — expected "protect"|"allow", falling back to "protect"`,
      );
    }
  }

  // 235 D6: parse blockedWriteBreaker — enum ("notify" | "freeze"). An invalid
  // value warns and FALLS BACK to "notify" (the live default): an unknown value
  // must never resurrect the pre-235 freeze on write-domain buckets.
  if (obj.blockedWriteBreaker !== undefined) {
    if (obj.blockedWriteBreaker === "notify" || obj.blockedWriteBreaker === "freeze") {
      result.blockedWriteBreaker = obj.blockedWriteBreaker;
    } else {
      console.warn(
        `[pi-pipeline] Invalid protect.blockedWriteBreaker "${String(obj.blockedWriteBreaker)}" — expected "notify"|"freeze", falling back to "notify"`,
      );
    }
  }

  // 234: parse allowOutsideRoot — string[] of ABSOLUTE outside-project roots.
  // UNLIKE whitelistAllow above (warn-and-ignore), a malformed value here
  // THROWS (fail fast): an outside-root list that silently degrades would
  // change the effective write boundary (the OS temp roots) without any
  // user-visible signal. Only shape checks happen here (string[]); the
  // absolute/glob/canonicalize validation lives in the resolver
  // (`resolveAllowOutsideRoots` — existence/directory-ness is deliberately
  // NOT checked: a not-yet-created temp dir is a legitimate root).
  if (obj.allowOutsideRoot !== undefined) {
    if (Array.isArray(obj.allowOutsideRoot) && obj.allowOutsideRoot.every((r) => typeof r === "string")) {
      result.allowOutsideRoot = obj.allowOutsideRoot as string[];
    } else {
      throw new Error(
        `[pi-pipeline] Invalid protect.allowOutsideRoot — expected string[] of absolute paths (fail fast: a degraded list would silently change the write boundary)`,
      );
    }
  }

  return result;
}

/**
 * 218 F.2: validate ONE `protect.whitelistMiss` value (string shorthand or
 * object form). Returns undefined (with a warning) for anything malformed;
 * object entries are kept partially (a valid `mode` survives an invalid
 * `stages` sub-key and vice versa).
 */
function parseWhitelistMissConfig(
  raw: unknown,
): WhitelistMissMode | WhitelistMissConfig | undefined {
  const isMode = (v: unknown): v is WhitelistMissMode =>
    v === "ask" || v === "deny" || v === "allow";

  if (isMode(raw)) {
    return raw;
  }
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const out: WhitelistMissConfig = {};
    let touched = false;

    if (obj.mode !== undefined) {
      if (isMode(obj.mode)) {
        out.mode = obj.mode;
        touched = true;
      } else {
        console.warn(
          `[pi-pipeline] Invalid protect.whitelistMiss.mode "${String(obj.mode)}" — expected "ask"|"deny"|"allow", ignoring`,
        );
      }
    }

    if (obj.stages !== undefined) {
      if (typeof obj.stages === "object" && obj.stages !== null && !Array.isArray(obj.stages)) {
        const stagesOut: Partial<Record<PipelineStage, WhitelistMissMode>> = {};
        for (const [key, value] of Object.entries(obj.stages as Record<string, unknown>)) {
          if (!VALID_STAGES.has(key as PipelineStage)) {
            console.warn(
              `[pi-pipeline] Invalid protect.whitelistMiss.stages key "${key}" — not a pipeline stage, ignoring`,
            );
            continue;
          }
          if (isMode(value)) {
            stagesOut[key as PipelineStage] = value;
          } else {
            console.warn(
              `[pi-pipeline] Invalid protect.whitelistMiss.stages.${key} "${String(value)}" — expected "ask"|"deny"|"allow", ignoring`,
            );
          }
        }
        if (Object.keys(stagesOut).length > 0) {
          out.stages = stagesOut;
          touched = true;
        }
      } else {
        console.warn(
          `[pi-pipeline] Invalid protect.whitelistMiss.stages — expected an object, ignoring`,
        );
      }
    }

    return touched ? out : undefined;
  }

  console.warn(
    `[pi-pipeline] Invalid protect.whitelistMiss — expected "ask"|"deny"|"allow" or { mode?, stages? }, got ${Array.isArray(raw) ? "array" : typeof raw}, ignoring`,
  );
  return undefined;
}

/**
 * Parses per-stage protect overrides from JSON stage config.
 * `gitModify` (Phase 0 / 172) and `whitelistMiss` (218 F.2) are effective at
 * stage level; `whitelistMiss` is the single-value highest-priority override.
 * Value domain: gitModify "allow" | "block" | "ask"; whitelistMiss "ask" | "deny" | "allow".
 * Returns undefined when input is missing or not an object.
 */
function parseStageProtectConfig(
  raw: unknown,
): { gitModify?: "allow" | "block" | "ask"; whitelistMiss?: WhitelistMissMode } | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    console.warn(
      `[pi-pipeline] Invalid stage protect config — expected object, got ${Array.isArray(raw) ? "array" : typeof raw}`,
    );
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const result: { gitModify?: "allow" | "block" | "ask"; whitelistMiss?: WhitelistMissMode } = {};

  if (obj.gitModify !== undefined) {
    if (obj.gitModify === "allow" || obj.gitModify === "block" || obj.gitModify === "ask") {
      result.gitModify = obj.gitModify;
    } else {
      console.warn(
        `[pi-pipeline] Invalid stage protect.gitModify "${String(obj.gitModify)}" — expected "allow"|"block"|"ask", ignoring`,
      );
    }
  }

  // 218 F.2: stage-level whitelistMiss accepts ONLY the single string value
  // (the object form belongs to the global protect block).
  if (obj.whitelistMiss !== undefined) {
    if (obj.whitelistMiss === "ask" || obj.whitelistMiss === "deny" || obj.whitelistMiss === "allow") {
      result.whitelistMiss = obj.whitelistMiss;
    } else {
      console.warn(
        `[pi-pipeline] Invalid stage protect.whitelistMiss — expected "ask"|"deny"|"allow", ignoring`,
      );
    }
  }

  return result;
}

/**
 * Parses and validates a startStageMode value from JSON config.
 * Must be one of "auto", "confirm", or "ask".
 * Invalid values log a warning and return undefined (resolved to "auto" default).
 */
function parseStartStageMode(raw: unknown): StartStageMode | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (raw === "auto" || raw === "confirm" || raw === "ask") {
    return raw;
  }
  console.warn(
    `[pi-pipeline] Invalid startStageMode "${String(raw)}" — expected "auto"|"confirm"|"ask", falling back to "auto"`,
  );
  return undefined;
}

/**
 * 212 Phase 1: parses the designReview interaction-policy block.
 * `decisionAutoReprompt` must be "once" or "off"; anything else (including
 * an absent/invalid block) resolves to undefined so BOTH assembly points
 * omit the field entirely (config-shape deep-equality assertions stay
 * untouched). Invalid values log a warning and are ignored — same convention
 * as parseStartStageMode.
 */
function parseDesignReviewConfig(
  raw: unknown,
): PipelineConfig["designReview"] {
  if (raw === undefined || raw === null || typeof raw !== "object") return undefined;
  const value = (raw as { decisionAutoReprompt?: unknown }).decisionAutoReprompt;
  if (value === undefined || value === null) return undefined;
  if (value === "once" || value === "off") {
    return { decisionAutoReprompt: value };
  }
  console.warn(
    `[pi-pipeline] Invalid designReview.decisionAutoReprompt "${String(value)}" — expected "once"|"off", ignoring`,
  );
  return undefined;
}

/**
 * Parses and validates a confirm mode value from JSON config.
 * Must be one of "auto", "manual", or "smart".
 * Invalid values log a warning and fall back to "auto" (current behavior).
 */
function parseConfirmMode(raw: unknown): ConfirmMode {
  if (raw === "auto" || raw === "manual" || raw === "smart") {
    return raw;
  }
  if (raw !== undefined) {
    console.warn(
      `[pi-pipeline] Invalid confirm.mode "${String(raw)}" — falling back to "auto"`,
    );
  }
  return "auto";
}

/**
 * Parses and validates a per-stage confirm configuration object from JSON config.
 * Returns undefined if the input is missing or not an object (no confirm config).
 * Validates: mode (ConfirmMode via parseConfirmMode), maxRejections (positive integer).
 */
function parseConfirmConfig(raw: unknown): ConfirmConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object") {
    console.warn(
      `[pi-pipeline] Invalid confirm config — expected object, got ${typeof raw}`,
    );
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const result: ConfirmConfig = {};

  if (obj.mode !== undefined) {
    result.mode = parseConfirmMode(obj.mode);
  }

  if (obj.maxRejections !== undefined) {
    if (
      typeof obj.maxRejections === "number" &&
      Number.isInteger(obj.maxRejections) &&
      obj.maxRejections > 0
    ) {
      result.maxRejections = obj.maxRejections;
    } else {
      console.warn(
        `[pi-pipeline] Invalid confirm.maxRejections "${String(obj.maxRejections)}" — expected positive integer, ignoring`,
      );
    }
  }

  return result;
}

/**
 * Phase 2 (170): Parses and validates a per-stage guard configuration from JSON config.
 *
 * Expected shape: `{ blockedTools?: string[], suppressDuplicateSpawn?: boolean }`.
 * - `blockedTools` must be an array of strings. Non-string entries are logged as warn
 *   and silently dropped (fail-open for individual items, strict for the array itself).
 * - `suppressDuplicateSpawn` must be a boolean. Non-boolean values are logged and ignored.
 * - When the entire guard object is not an object, warns and returns undefined.
 * - When blockedTools is absent or empty, returns `{ blockedTools: [] }` (explicit empty).
 */
function parseGuardConfig(raw: unknown): { blockedTools: string[]; suppressDuplicateSpawn?: boolean } | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    console.warn(
      `[pi-pipeline] Invalid guard config — expected object, got ${Array.isArray(raw) ? "array" : typeof raw}`,
    );
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const tools: string[] = [];

  if (obj.blockedTools !== undefined) {
    if (!Array.isArray(obj.blockedTools)) {
      console.warn(
        `[pi-pipeline] Invalid guard.blockedTools — expected string array, got ${typeof obj.blockedTools}, ignoring`,
      );
    } else {
      for (const item of obj.blockedTools) {
        if (typeof item === "string" && item.length > 0) {
          tools.push(item);
        } else {
          console.warn(
            `[pi-pipeline] Invalid guard.blockedTools entry "${String(item)}" — expected non-empty string, skipping`,
          );
        }
      }
    }
  }

  const result: { blockedTools: string[]; suppressDuplicateSpawn?: boolean } = { blockedTools: tools };

  // Phase 4 (171): parse suppressDuplicateSpawn opt-in flag
  if (obj.suppressDuplicateSpawn !== undefined) {
    if (typeof obj.suppressDuplicateSpawn === "boolean") {
      result.suppressDuplicateSpawn = obj.suppressDuplicateSpawn;
    } else {
      console.warn(
        `[pi-pipeline] Invalid guard.suppressDuplicateSpawn — expected boolean, got ${typeof obj.suppressDuplicateSpawn}, ignoring`,
      );
    }
  }

  return result;
}

/**
 * Parses and validates the top-level confirmOverflow value from JSON config.
 * Must be one of "ask" or "terminate".
 * Invalid values log a warning and fall back to "ask".
 */
function parseConfirmOverflow(raw: unknown): "ask" | "terminate" {
  if (raw === "ask" || raw === "terminate") {
    return raw;
  }
  if (raw !== undefined) {
    console.warn(
      `[pi-pipeline] Invalid confirmOverflow "${String(raw)}" — falling back to "ask"`,
    );
  }
  return "ask";
}

/**
 * Parses and validates the terminal context compaction configuration from JSON config.
 * Follows the same pattern as confirmOverflow parsing (typeof validation, warn on invalid).
 * Invalid fields are ignored and fall back to defaults.
 */
function parseCompactConfig(raw: unknown): { enabled?: boolean; tokenThreshold?: number; customInstructions?: string } | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object") {
    console.warn(
      `[pi-pipeline] Invalid compact config — expected object, got ${typeof raw}`,
    );
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const result: { enabled?: boolean; tokenThreshold?: number; customInstructions?: string } = {};

  if (obj.enabled !== undefined) {
    if (typeof obj.enabled === "boolean") {
      result.enabled = obj.enabled;
    } else {
      console.warn(
        `[pi-pipeline] Invalid compact.enabled "${String(obj.enabled)}" — expected boolean, ignoring`,
      );
    }
  }

  if (obj.tokenThreshold !== undefined) {
    if (typeof obj.tokenThreshold === "number" && obj.tokenThreshold > 0) {
      result.tokenThreshold = obj.tokenThreshold;
    } else {
      console.warn(
        `[pi-pipeline] Invalid compact.tokenThreshold "${String(obj.tokenThreshold)}" — expected positive number, ignoring`,
      );
    }
  }

  if (obj.customInstructions !== undefined) {
    if (typeof obj.customInstructions === "string") {
      result.customInstructions = obj.customInstructions;
    } else {
      console.warn(
        `[pi-pipeline] Invalid compact.customInstructions — expected string, ignoring`,
      );
    }
  }

  return result;
}

/**
 * 206 Phase 0: Parses the docs.stageDirs mapping from JSON config.
 *
 * 222 Phase 0: also parses the three directory keys (`designDir` / `reviewDir`
 * / `jobsDir`). Any of them alone is enough to return a config block — the
 * `stageDirs` entry is no longer required.
 *
 * Validation contract (222 review issue 3):
 * - Individual directory values are validated with `normalizeDocsDir`
 *   (non-empty relative path, no `..`). An invalid value is DROPPED **and**
 *   warned about right here, because this is the ONLY place a value read from
 *   disk can be rejected — `deriveDocsDirs` never sees a dropped value, so
 *   deferring the diagnostic there made every on-disk misconfiguration silent.
 * - The in-memory path (`resolvePipelineConfig` called with a hand-built
 *   `PipelineJsonConfig`, which never passes through this parser) still gets its
 *   single warning from `deriveDocsDirs`. A value therefore warns exactly once
 *   on either path, never twice.
 *
 * Validation of `stageDirs` (222 review issue 7):
 * - Non-object (including null / array / string) → warn + undefined.
 * - Each key must be a valid pipeline stage; unknown keys warn + are ignored.
 * - EVERY valid stage key is validated with `normalizeDocsDir` (not just the
 *   "is it a non-empty string" check), so a key that neither feeds the
 *   derivation (`clarify` / `design-review`) nor the archive scope still
 *   reports its absolute / traversal / root value instead of being dropped in
 *   silence. The second validation inside `deriveDocsDirs` /
 *   `resolveStageDocDir` is therefore pure defence in depth.
 * - The boilerplate rule (value === `DEFAULT_STAGE_DOC_DIRS[stage]`) is NOT
 *   applied here: it is a derivation concern, not a validation one, and a
 *   boilerplate value is stored as-is so `docsStageDirs` keeps reporting what
 *   the user actually pinned.
 * - No valid entries remain → undefined (treated as "not configured").
 */
export function parseDocsConfig(raw: unknown): DocsJsonConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    console.warn(
      `[pi-pipeline] Invalid docs config — expected object, got ${Array.isArray(raw) ? "array" : typeof raw}`,
    );
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const result: DocsJsonConfig = {};

  // 222 Phase 0 + review issue 3: the three resolved-directory keys. Invalid
  // values are dropped HERE (the only on-disk entry point) with their own
  // warning, so a user who writes a bad directory key is told it had no effect.
  for (const key of ["designDir", "reviewDir", "jobsDir"] as const) {
    const rawValue = obj[key];
    if (rawValue === undefined) continue;
    const parsed = normalizeDocsDir(rawValue);
    if (parsed.value) {
      result[key] = parsed.value;
    } else {
      // 222 review issue 4: this parser runs BEFORE `deriveDocsDirs`, so it
      // cannot know the real fall-through value (it may be another explicit
      // key or a directory derived from `docs.stageDirs`). Promise no specific
      // target — the resolved layout decides, silently and correctly.
      console.warn(
        `[pi-pipeline] docs.${key}: ${parsed.warning} — ignored, the resolved default or derived directory applies`,
      );
    }
  }

  const stageDirs = obj.stageDirs;
  if (stageDirs !== undefined) {
    if (typeof stageDirs !== "object" || stageDirs === null || Array.isArray(stageDirs)) {
      console.warn(
        `[pi-pipeline] Invalid docs.stageDirs — expected object, got ${Array.isArray(stageDirs) ? "array" : typeof stageDirs}`,
      );
    } else {
      const parsed: Partial<Record<PipelineStage, string>> = {};
      for (const [stage, value] of Object.entries(stageDirs as Record<string, unknown>)) {
        if (!VALID_STAGES.has(stage as PipelineStage)) {
          console.warn(
            `[pi-pipeline] Unknown docs.stageDirs stage "${stage}" in pipeline_loop.json — ignoring`,
          );
          continue;
        }
        // 222 review issue 7: EVERY valid stage key goes through the same
        // validator, including `clarify` / `design-review` which feed neither
        // the docs derivation nor the archive scope. Otherwise an absolute or
        // traversal value there was silently inert.
        const normalized = normalizeDocsDir(value);
        if (normalized.value === undefined) {
          console.warn(
            `[pi-pipeline] docs.stageDirs.${stage}: ${normalized.warning} — ignoring`,
          );
          continue;
        }
        parsed[stage as PipelineStage] = normalized.value;
      }
      if (Object.keys(parsed).length > 0) result.stageDirs = parsed;
    }
  }

  if (Object.keys(result).length === 0) return undefined;
  return result;
}

/**
 * 206 Phase 0: Parses the archive configuration from JSON config.
 *
 * Validation:
 * - Non-object → warn + undefined.
 * - `dirs`: only non-empty string arrays are kept (empty entries filtered,
 *   duplicates removed); an invalid entry warns and is dropped individually.
 * - `dest`: only a non-empty string is kept; otherwise warn + ignore.
 * - `namesuffix` (207): only a non-empty string is kept (trimmed); otherwise
 *   warn + ignore. Illegal filename characters are sanitized later at naming
 *   time (`sanitizeArchiveName`), not here.
 * - Object with no valid fields → undefined (treated as "not configured").
 */
export function parseArchiveConfig(raw: unknown): ArchiveJsonConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    console.warn(
      `[pi-pipeline] Invalid archive config — expected object, got ${Array.isArray(raw) ? "array" : typeof raw}`,
    );
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const result: ArchiveJsonConfig = {};

  if (obj.dirs !== undefined) {
    if (Array.isArray(obj.dirs)) {
      const cleaned: string[] = [];
      for (const item of obj.dirs) {
        if (typeof item === "string" && item.trim().length > 0) {
          if (!cleaned.includes(item)) cleaned.push(item);
        } else {
          console.warn(
            `[pi-pipeline] Invalid archive.dirs entry "${String(item)}" — expected non-empty string, ignoring entry`,
          );
        }
      }
      if (cleaned.length > 0) result.dirs = cleaned;
    } else {
      console.warn(
        `[pi-pipeline] Invalid archive.dirs — expected string array, got ${typeof obj.dirs}, ignoring`,
      );
    }
  }

  if (obj.dest !== undefined) {
    if (typeof obj.dest === "string" && obj.dest.trim().length > 0) {
      result.dest = obj.dest;
    } else {
      console.warn(
        `[pi-pipeline] Invalid archive.dest "${String(obj.dest)}" — expected non-empty string, ignoring`,
      );
    }
  }

  // 207: optional archive filename suffix (trim-only here; sanitization happens
  // at naming time in sanitizeArchiveName).
  if (obj.namesuffix !== undefined) {
    if (typeof obj.namesuffix === "string" && obj.namesuffix.trim().length > 0) {
      result.namesuffix = obj.namesuffix.trim();
    } else {
      console.warn(
        `[pi-pipeline] Invalid archive.namesuffix "${String(obj.namesuffix)}" — expected non-empty string, ignoring`,
      );
    }
  }

  if (Object.keys(result).length === 0) return undefined;
  return result;
}

/**
 * 210 Phase 0: Parses and validates one decision-policy rule from JSON config.
 * Keeps structurally object-shaped rules; deeper legality (allowed decision
 * per reason, choose_stage/set_budget parameter requirements) is enforced by
 * `validateDecisionPolicy` throwing at load time.
 * Returns undefined when the rule itself is not an object.
 */
function parseDecisionPolicyRule(raw: unknown): DecisionPolicyRule | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    console.warn(
      `[pi-pipeline] Invalid decisionPolicy rule — expected object, got ${typeof raw}, ignoring rule`,
    );
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const rule: DecisionPolicyRule = {
    // Cast is safe here: validateDecisionPolicy rejects values outside the
    // allowed decision set at load time (fail-fast, Q6=A).
    decision: obj.decision as DecisionPolicyRule["decision"],
  };
  if (obj.targetStage !== undefined) rule.targetStage = obj.targetStage as DecisionPolicyRule["targetStage"];
  if (obj.budgetValue !== undefined) rule.budgetValue = obj.budgetValue as DecisionPolicyRule["budgetValue"];
  return rule;
}

/**
 * 225 Phase 0 (T2a): parses a verify-level boolean switch entry generically.
 * Valid boolean → `{ [key]: v }`; missing/undefined → `{}`; non-boolean →
 * warn + `{}` (option key omitted, never leaks a truthy non-boolean).
 */
function parseVerifyBooleanSwitchEntry(
  raw: unknown,
  key: string,
): Record<string, boolean> {
  if (raw === undefined) return {};
  if (typeof raw !== "boolean") {
    console.warn(
      `[pi-pipeline] Invalid verify.${key} "${String(raw)}" — expected boolean, ignoring`,
    );
    return {};
  }
  return { [key]: raw };
}

/**
 * 261: parses a TOP-LEVEL boolean switch entry. Valid boolean →
 * `{ [key]: v }`; missing/undefined → `{}`; non-boolean → warn + `{}` so the
 * key is omitted (never leaks a truthy non-boolean, unconfigured shape stays
 * untouched). Used by `loadJsonConfig` passthrough AND `resolvePipelineConfig`
 * attach-only-when-configured.
 */
function parseTopLevelBooleanSwitch(
  raw: unknown,
  key: string,
): Record<string, boolean> {
  if (raw === undefined) return {};
  if (typeof raw !== "boolean") {
    console.warn(
      `[pi-pipeline] Invalid ${key} "${String(raw)}" — expected boolean, ignoring`,
    );
    return {};
  }
  return { [key]: raw };
}

/**
 * 210 Phase 0: Parses the stage-level `verify.requireCommitProof` entry.
 * Valid boolean → `{ requireCommitProof: v }`; missing/undefined → `{}`;
 * non-boolean → warn + `{}` (option key omitted).
 */
function parseRequireCommitProofEntry(
  raw: unknown,
): { requireCommitProof?: boolean } {
  return parseVerifyBooleanSwitchEntry(raw, "requireCommitProof") as { requireCommitProof?: boolean };
}

/**
 * 210 review issue 1 (High): parses the TOP-LEVEL `verify` block for the
 * `loadJsonConfig` passthrough. Without this the block never reaches
 * `resolvePipelineConfig` (which reads `json.verify?.requireCommitProof` to
 * build the global `config.verify` fallback, requirement 5.7), so the global
 * `verify.requireCommitProof` switch was silently dropped in the production
 * `loadJsonConfig → resolvePipelineConfig` chain.
 *
 * Only `requireCommitProof` is consumed at this level (the remaining verify
 * fields are per-stage concerns parsed by the stage loader). The entry goes
 * through `parseRequireCommitProofEntry`, so a `"false"`-style string warns
 * and drops instead of leaking a truthy value into the resolver.
 * Missing / non-object / no valid entry → `undefined` (block absent).
 */
function parseTopLevelVerifyConfig(raw: unknown): VerifyJsonConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    console.warn(
      `[pi-pipeline] Invalid top-level verify config — expected object, got ${Array.isArray(raw) ? "array" : typeof raw}`,
    );
    return undefined;
  }
  // 225 Phase 0 (T2b): consume the switches at this level; either present
  // makes the block reach `resolvePipelineConfig`. 225 Phase 5 adds
  // `requireGitInvariants` to the same passthrough.
  const rawObj = raw as Record<string, unknown>;
  const entry = {
    ...parseVerifyBooleanSwitchEntry(rawObj.requireCommitProof, "requireCommitProof"),
    ...parseVerifyBooleanSwitchEntry(rawObj.requireCommitContract, "requireCommitContract"),
    ...parseVerifyBooleanSwitchEntry(rawObj.requireGitInvariants, "requireGitInvariants"),
  };
  return Object.keys(entry).length > 0 ? (entry as VerifyJsonConfig) : undefined;
}

/**
 * 210 Phase 0: Parses the decisionPolicy block from pipeline_loop.json.
 *
 * - `enabled` normalized: block present WITHOUT explicit `false` → `true`
 *   ("configured = effective"').
 * - `decisionWaitTimeoutMs` must be a positive integer (invalid → warn + undefined).
 * - Unknown byReason keys warn (forward compatible) but are kept.
 * - Returns undefined when the block itself is absent/invalid, so
 *   unconfigured projects stay baseline-equivalent.
 */
function parseDecisionPolicyConfig(raw: unknown): DecisionPolicyConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    console.warn(
      `[pi-pipeline] Invalid decisionPolicy config — expected object, got ${typeof raw}, ignoring`,
    );
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const result: DecisionPolicyConfig = {
    enabled: obj.enabled !== false,
  };

  if (obj.decisionWaitTimeoutMs !== undefined) {
    if (typeof obj.decisionWaitTimeoutMs === "number" && Number.isInteger(obj.decisionWaitTimeoutMs) && obj.decisionWaitTimeoutMs > 0) {
      result.decisionWaitTimeoutMs = obj.decisionWaitTimeoutMs;
    } else {
      console.warn(
        `[pi-pipeline] Invalid decisionPolicy.decisionWaitTimeoutMs "${String(obj.decisionWaitTimeoutMs)}" — expected positive integer, ignoring`,
      );
    }
  }

  if (obj.byReason !== undefined && obj.byReason !== null && typeof obj.byReason === "object" && !Array.isArray(obj.byReason)) {
    const byReason: Record<string, DecisionPolicyRule> = {};
    for (const [reason, ruleRaw] of Object.entries(obj.byReason as Record<string, unknown>)) {
      if (!KNOWN_POLICY_REASONS.has(reason)) {
        console.warn(
          `[pi-pipeline] Unknown decisionPolicy.byReason reason "${reason}" — kept forward-compatible (behaves as no rule)`,
        );
      }
      const rule = parseDecisionPolicyRule(ruleRaw);
      if (rule) byReason[reason] = rule;
    }
    if (Object.keys(byReason).length > 0) result.byReason = byReason;
  }

  if (obj.stages !== undefined && obj.stages !== null && typeof obj.stages === "object" && !Array.isArray(obj.stages)) {
    const stages: NonNullable<DecisionPolicyConfig["stages"]> = {};
    for (const [stage, blockRaw] of Object.entries(obj.stages as Record<string, unknown>)) {
      if (!VALID_STAGES.has(stage as PipelineStage)) {
        console.warn(
          `[pi-pipeline] Unknown decisionPolicy.stages stage "${stage}" — ignoring`,
        );
        continue;
      }
      const block = blockRaw as Record<string, unknown> | undefined;
      let stageByReason: Record<string, DecisionPolicyRule> | undefined;
      if (block?.byReason !== undefined && block.byReason !== null && typeof block.byReason === "object" && !Array.isArray(block.byReason)) {
        stageByReason = {};
        for (const [reason, ruleRaw] of Object.entries(block.byReason as Record<string, unknown>)) {
          if (!KNOWN_POLICY_REASONS.has(reason)) {
            console.warn(
              `[pi-pipeline] Unknown decisionPolicy.stages.${stage}.byReason reason "${reason}" — kept forward-compatible (behaves as no rule)`,
            );
          }
          const rule = parseDecisionPolicyRule(ruleRaw);
          if (rule) stageByReason[reason] = rule;
        }
        if (Object.keys(stageByReason).length === 0) stageByReason = undefined;
      }
      if (stageByReason) stages[stage as PipelineStage] = { byReason: stageByReason };
    }
    if (Object.keys(stages).length > 0) result.stages = stages;
  }

  return result;
}

/**
 * 210 Phase 0: Parses the watchdog block from pipeline_loop.json (opt-in).
 *
 * - `enabled` must be explicitly `true` to activate (a mere block presence
 *   does NOT enable the watchdog — unlike decisionPolicy).
 * - Thresholds must be positive integers (invalid → warn + undefined).
 * - Returns undefined when the block is absent/invalid.
 */
function parseWatchdogConfig(raw: unknown): WatchdogConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    console.warn(
      `[pi-pipeline] Invalid watchdog config — expected object, got ${typeof raw}, ignoring`,
    );
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const result: WatchdogConfig = {};

  if (obj.enabled !== undefined) {
    if (typeof obj.enabled === "boolean") {
      result.enabled = obj.enabled;
    } else {
      console.warn(
        `[pi-pipeline] Invalid watchdog.enabled "${String(obj.enabled)}" — expected boolean, ignoring`,
      );
    }
  }

  for (const key of ["stageTimeoutMs", "stageIdleTimeoutMs"] as const) {
    if (obj[key] !== undefined) {
      if (typeof obj[key] === "number" && Number.isInteger(obj[key]) && obj[key] > 0) {
        result[key] = obj[key];
      } else {
        console.warn(
          `[pi-pipeline] Invalid watchdog.${key} "${String(obj[key])}" — expected positive integer, ignoring`,
        );
      }
    }
  }

  return result;
}

/**
 * 210 Phase 2: normalizes the watchdog threshold pair against the documented
 * defaults (plan Phase 2 task 5). The idle window must stay strictly below the
 * absolute stage ceiling, otherwise the "no progress" clock can never fire
 * before the wall clock and the pair loses its meaning.
 *
 * - ANY configuration outcome where the effective pair conflicts
 *   (`idleMs >= wallMs`, i.e. `stageIdleTimeoutMs >= stageTimeoutMs` after the
 *   defaults are backfilled — one-sided configs included) → warn and drop BOTH
 *   overrides so the consistent default pair applies (plan Phase 2 task 5 /
 *   requirement 5.2). Clamping the idle clock to the ceiling instead would arm
 *   two clocks that fire in the same instant, producing a duplicated
 *   `stage_watchdog_timeout` audit and a second freeze attempt, and would leave
 *   the "no progress" clock without its own meaning (210 review issue 5).
 * - The runtime `Math.min` clamp in `stage-watchdog` stays as defence in depth
 *   for hand-constructed configs that never pass through the loader.
 *
 * Returns the input unchanged when the watchdog block is absent (an
 * unconfigured project must stay byte-for-byte baseline, constraint 4).
 */
function normalizeWatchdogThresholds(watchdog: WatchdogConfig | undefined): WatchdogConfig | undefined {
  if (!watchdog) return undefined;
  const wallMs = watchdog.stageTimeoutMs ?? DEFAULT_STAGE_TIMEOUT_MS;
  const idleMs = watchdog.stageIdleTimeoutMs ?? DEFAULT_STAGE_IDLE_TIMEOUT_MS;
  if (idleMs < wallMs) return watchdog;

  console.warn(
    `[pi-pipeline] watchdog.stageIdleTimeoutMs (${String(idleMs)}) must be < stageTimeoutMs (${String(wallMs)})` +
      ` — falling back to the default pair (${String(DEFAULT_STAGE_IDLE_TIMEOUT_MS)} / ${String(DEFAULT_STAGE_TIMEOUT_MS)})`,
  );
  const normalized: WatchdogConfig = { ...watchdog };
  delete normalized.stageTimeoutMs;
  delete normalized.stageIdleTimeoutMs;
  return normalized;
}

/**
 * 206 Phase 0: Derives the resolved archive scan directories.
 *
 * 222 Phase 3 priority chain (see 222 review issue 2):
 * 1. `json.archive?.dirs` when non-empty (after parse-time cleanup). An
 *    EXPLICIT scan list is authoritative and is NOT widened.
 * 2. Otherwise the UNION of
 *    a. `[designDir, reviewDir]` — the resolved 222 docs directories, and
 *    b. the validated, NON-BOILERPLATE `json.docs?.stageDirs` values.
 *    Deduped; the resolved directories come first.
 * 3. `DEFAULT_DOCS_FALLBACK_DIRS` (["docs"]) — only reachable when neither a
 *    resolved layout nor any `stageDirs` value is available (hand-constructed
 *    callers / defence in depth).
 *
 * 222 review issue 2 — two rules hold tier 2 together:
 * - SAME BOILERPLATE PREDICATE as the derivation and doc-menu layers: a
 *   `stageDirs` value equal to `DEFAULT_STAGE_DOC_DIRS[stage]` is the stale
 *   template pin, not a customisation, so an upgraded project's six-key block
 *   contributes NOTHING and the resolved layout decides. Without this the
 *   documented migration path (legacy six-key `stageDirs` plus
 *   `docs.designDir = "spec/design"`) kept scanning `docs/design` while the
 *   deliverables had already moved to `spec/design`.
 * - SUPERSET, never a replacement: the scan scope is the one place where being
 *   too NARROW is the dangerous direction, so the resolved directories are
 *   always included. `{designDir, reviewDir} ⊆ archiveDirs` therefore holds for
 *   ANY `stageDirs` spelling — including a partial customisation such as
 *   `stageDirs: { review: "legacy/review" }` with `designDir: "spec/design"`,
 *   which used to leave the deliverable directory outside the scan range. The
 *   non-boilerplate `stageDirs` directories stay in the list as well, so
 *   documents already sitting in a legacy directory remain archivable and keep
 *   being offered by the doc-menu channel-2 fallback.
 *
 * `jobsDir` is never archived. Neither branch of tier 2 contains it and tier 3
 * is not reachable from `resolvePipelineConfig`; the scanner additionally
 * excludes the resolved `jobsDir` subtree outright (222 review issue 1), so a
 * layout where `jobsDir` nests under `designDir` / `reviewDir`
 * (`docs.designDir = "docs"`) cannot slip task files into the archive or delete
 * list either.
 *
 * NOTE: values are NOT passed through `rewritePiPrefix` — they are plain
 * project-relative doc paths that never start with ".pi/"; the constant
 * ".pi/audit" directory is added by the archive scanner itself.
 */
function deriveArchiveDirs(
  archive?: ArchiveJsonConfig,
  docs?: DocsJsonConfig,
  dirs?: DocsDirs,
): string[] {
  const configured = archive?.dirs;
  if (configured && configured.length > 0) return [...configured];
  const stageValues: string[] = [];
  for (const [stage, value] of Object.entries(docs?.stageDirs ?? {})) {
    if (typeof value !== "string") continue;
    // Review issue 2: ONE predicate for every consumer — invalid values are
    // dropped (the parser already warned on the on-disk path), boilerplate
    // values are not a scan scope.
    const override = resolveStageDirOverride(stage as PipelineStage, value);
    if (override.value !== undefined) stageValues.push(override.value);
  }
  // Review issue 2: the resolved layout is always part of the scope, so the
  // deliverable directories can never fall outside the archive range.
  const resolved = dirs ? [dirs.designDir, dirs.reviewDir] : [];
  const deduped = [...new Set([...resolved, ...stageValues])];
  if (deduped.length > 0) return deduped;
  return [...DEFAULT_DOCS_FALLBACK_DIRS];
}

/**
 * Parses and validates allowedWritePaths from JSON stage config.
 * Must be string[] (each entry is a path prefix or "**").
 * Invalid types are logged as warnings and ignored (returns undefined).
 */
function parseAllowedWritePaths(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    console.warn(
      `[pi-pipeline] Invalid allowedWritePaths — expected string[], got ${typeof raw}, ignoring`,
    );
    return undefined;
  }
  for (const entry of raw) {
    if (typeof entry !== "string") {
      console.warn(
        `[pi-pipeline] Invalid allowedWritePaths entry "${String(entry)}" — expected string, ignoring entire array`,
      );
      return undefined;
    }
  }
  return raw as string[];
}

/**
 * Parses and validates allowedReadOnlyPaths from JSON stage config.
 * Same validation as allowedWritePaths (string[] with glob / prefix entries).
 */
function parseAllowedReadOnlyPaths(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    console.warn(
      `[pi-pipeline] Invalid allowedReadOnlyPaths — expected string[], got ${typeof raw}, ignoring`,
    );
    return undefined;
  }
  for (const entry of raw) {
    if (typeof entry !== "string") {
      console.warn(
        `[pi-pipeline] Invalid allowedReadOnlyPaths entry "${String(entry)}" — expected string, ignoring entire array`,
      );
      return undefined;
    }
  }
  return raw as string[];
}

/**
 * Walks the nextStage chain from `start` and returns the cycle path
 * (e.g. ["review","fix","review"]) if any visited node is revisited,
 * or null if the chain terminates without a cycle.
 */
function findCycle(
  stages: Record<PipelineStage, StageConfig>,
  start: PipelineStage,
): PipelineStage[] | null {
  const visited = new Map<PipelineStage, number>(); // stage → index in path
  const path: PipelineStage[] = [];
  let current: PipelineStage | null = start;
  while (current !== null) {
    const prevIdx = visited.get(current);
    if (prevIdx !== undefined) {
      // Return the cycle from first occurrence of `current` to end, plus `current`
      return [...path.slice(prevIdx), current];
    }
    visited.set(current, path.length);
    path.push(current);
    const sc: StageConfig | undefined = stages[current];
    current = sc?.nextStage ?? null;
  }
  return null;
}

/**
 * Normalizes a cycle path for deduplication: rotate so the lexicographically
 * smallest node comes first, then join with " → ". The trailing duplicate
 * node (closing the loop) is kept for display but excluded from rotation.
 */
function normalizeCycleKey(cycle: PipelineStage[]): string {
  // cycle looks like ["a","b","c","a"] — last element equals first
  if (cycle.length < 2) return cycle.join(" → ");
  const body = cycle.slice(0, -1); // without the closing duplicate
  let minIdx = 0;
  for (let i = 1; i < body.length; i++) {
    if (body[i] < body[minIdx]) minIdx = i;
  }
  const rotated = [...body.slice(minIdx), ...body.slice(0, minIdx)];
  // Append the first element to close the loop for display
  rotated.push(rotated[0]);
  return rotated.join(" → ");
}

export function resolvePipelineConfig(json: PipelineJsonConfig): PipelineConfig {
  const projectRoot = json.projectRoot || process.cwd();
  // 221 Phase 0: OPTIONAL clarify protocol anchors (absent ⇒ undefined, so the
  // human path and every existing config-shape assertion stay untouched).
  const clarifyProtocol = loadClarifyProtocolConfig(projectRoot);
  // 222 Phase 0: resolve the docs directories ONCE (single source of the
  // explicit-key → stageDirs-derived → default precedence). Warnings are emitted
  // here and ONLY here — this module runs before the audit log exists, so
  // console.warn is the established channel (see the module header).
  const docsResolution = deriveDocsDirs(json.docs, json.docs?.stageDirs);
  for (const warning of docsResolution.warnings) {
    console.warn(`[pi-pipeline] ${warning}`);
  }
  const stageDefaults = buildStageTypeToolDefaults(docsResolution.dirs);
  // Validate piWorkDir once (dual insurance with loadJsonConfig — handles the
  // case where callers construct PipelineJsonConfig directly, bypassing loadJsonConfig).
  const piWorkDir = parsePiWorkDir(json.piWorkDir);
  const stages: Record<PipelineStage, StageConfig> = {} as Record<
    PipelineStage,
    StageConfig
  >;
  const disabledStages = new Set<PipelineStage>();

  for (const stageName of VALID_STAGES) {
    const jsonStage = json.stages[stageName];
    
    // Phase 4 (191) fix for Issue #24/R1: design-review backward compatibility
    // If not explicitly in the input config, create a disabled placeholder
    // to maintain backward compatibility with existing 7-stage configs.
    // This ensures checkAgentPaths in pipeline-start.ts can properly skip it.
    if (!jsonStage || jsonStage.require === false) {
      disabledStages.add(stageName);
      const reason = !jsonStage ? "not in config" : "require: false";
      console.info(
        `[pi-pipeline] Skipping disabled stage: ${stageName} (${reason})`,
      );
      stages[stageName] = {
        agentPath: undefined,
        skillPath: resolveStagePath(DEFAULT_SKILL_PATH, stageName),
        allowedWritePaths: [],
        nextStage: null,
        requireDomain: false,
        disabled: true,
      };
      continue;
    }

    const defaults = stageDefaults[stageName] ?? stageDefaults.clarify!;

    stages[stageName] = {
      // Rewrite ".pi/" prefix on configured agentPath when piWorkDir differs.
      agentPath: jsonStage.agentPath
        ? rewritePiPrefix(jsonStage.agentPath, piWorkDir)
        : undefined,
      skillPath:
        jsonStage.skillPath ||
        resolveStagePath(DEFAULT_SKILL_PATH, stageName),
      allowedWritePaths:
        parseAllowedWritePaths(jsonStage.allowedWritePaths) ?? defaults.allowedWritePaths,
      allowedReadOnlyPaths:
        parseAllowedReadOnlyPaths(jsonStage.allowedReadOnlyPaths) ?? defaults.allowedReadOnlyPaths,
      nextStage:
        jsonStage.nextStage !== undefined ? jsonStage.nextStage : null,
      requireDomain: jsonStage.requireDomain ?? false,
      verify: jsonStage.verify
        ? {
            // All stages default to verify.require = true
            require: jsonStage.verify.require ?? true,
            // Rewrite ".pi/" prefix on configured verifyFile when piWorkDir differs.
            // DEFAULT_VERIFY_FILE starts with ".pi/" and is also rewritten.
            verifyFile: rewritePiPrefix(
              jsonStage.verify.verifyFile ||
                resolveStagePath(DEFAULT_VERIFY_FILE, stageName),
              piWorkDir,
            ),
            mode: parseVerifyMode(jsonStage.verify.mode),
            selfVerifySkip: jsonStage.verify.selfVerifySkip ?? false,
            // 221 Phase 0: the clarify stage additionally absorbs the job-JSON
            // `modelConfirm` aliases (additive only — aliases never enable the
            // precheck on their own). Empty arrays normalize to undefined.
            completionMarker: normalizeMarkerConfig(
              stageName === "clarify"
                ? mergeCompletionMarkers(
                    jsonStage.verify.completionMarker,
                    clarifyProtocol?.modelConfirm,
                  )
                : jsonStage.verify.completionMarker,
            ),
            // 210 Phase 0: commit-proof switch; attached ONLY when configured
            // so unconfigured deep-equality assertions stay untouched.
            ...parseRequireCommitProofEntry(jsonStage.verify.requireCommitProof),
            // 225 Phase 0 (T2c): commit-contract opt-out switch (same
            // attach-only-when-configured convention).
            ...parseVerifyBooleanSwitchEntry(jsonStage.verify.requireCommitContract, "requireCommitContract"),
            // 225 Phase 5 (T1): branch+stash invariant assertion switch.
            ...parseVerifyBooleanSwitchEntry(jsonStage.verify.requireGitInvariants, "requireGitInvariants"),
          }
        : undefined,
      confirm: parseConfirmConfig(jsonStage.confirm),
      guard: parseGuardConfig(jsonStage.guard),
      protect: parseStageProtectConfig(jsonStage.protect),
    };
  }

  // 192 Phase 4 (task 2): record the ORIGINAL configured nextStage targets of
  // plan / design-review BEFORE disabled-target reconnection rewrites them.
  // Diagnostics only — used to surface an activation target conflict; the
  // effective config is NOT rewritten for display purposes.
  const drOriginalTargets: { plan?: PipelineStage; "design-review"?: PipelineStage } = {};
  if (stages["plan"]?.nextStage) drOriginalTargets.plan = stages["plan"].nextStage!;
  if (stages["design-review"]?.nextStage) {
    drOriginalTargets["design-review"] = stages["design-review"].nextStage!;
  }

  // 207: parse the archive config ONCE and reuse it for archiveDirs /
  // archiveDest / archiveNameSuffix below (previously parsed twice).
  const archiveConfig = parseArchiveConfig(json.archive);

  // 267: quality block validation lives in the dedicated quality module; this
  // loader only delegates and forwards warnings to the pre-audit channel.
  const qualityResolution = parseQualityConfig(json.quality);
  for (const warning of qualityResolution.warnings) {
    console.warn(`[pi-pipeline] ${warning}`);
  }

  // 210 Phase 0: decision-provider policy + watchdog. Parsed ONCE here
  // (handles both loadJsonConfig output and directly constructed json).
  // Fail-fast validation runs ONLY when decisionPolicy is explicitly
  // configured — unconfigured projects never trigger it (zero breakage).
  const decisionPolicyConfig = parseDecisionPolicyConfig(json.decisionPolicy);
  if (decisionPolicyConfig) {
    validateDecisionPolicy(decisionPolicyConfig);
  }
  const watchdogConfig = normalizeWatchdogThresholds(parseWatchdogConfig(json.watchdog));
  // 212 Phase 1: design-review interaction policy. Parsed ONCE here (single
  // source) — idempotent for the already-normalized block coming from
  // loadJsonConfig (assembly point 1). Attached to the final config ONLY
  // when configured.
  const designReviewConfig = parseDesignReviewConfig(json.designReview);

  // Post-process: reconnect nextStage chains around disabled stages
  if (disabledStages.size > 0) {
    const STAGE_ORDER: PipelineStage[] = [
      "clarify",
      "plan",
      "design-review",
      "develop",
      "review",
      "fix",
      "awaiting_human",
      "completed",
    ];
    for (const [stageName, sc] of Object.entries(stages)) {
      if (disabledStages.has(stageName as PipelineStage)) continue;
      if (!sc!.nextStage) continue;
      if (!disabledStages.has(sc!.nextStage)) continue;
      const startIdx = STAGE_ORDER.indexOf(sc!.nextStage);
      let resolvedNext: PipelineStage | null = null;
      for (let i = startIdx + 1; i < STAGE_ORDER.length; i++) {
        if (!disabledStages.has(STAGE_ORDER[i]) && stages[STAGE_ORDER[i]]) {
          resolvedNext = STAGE_ORDER[i];
          break;
        }
      }
      sc!.nextStage = resolvedNext;
    }
  }

  // Validate nextStage references
  for (const [stageName, sc] of Object.entries(stages)) {
    if (sc!.nextStage && !stages[sc!.nextStage]) {
      throw new Error(
        `Stage "${stageName}" references unknown nextStage "${sc!.nextStage}"`,
      );
    }
  }

  // Warn on circular references (DFS along nextStage chain)
  const seenCycleKeys = new Set<string>();
  for (const stageName of Object.keys(stages)) {
    const sc = stages[stageName as PipelineStage];
    if (!sc!.nextStage) continue;
    const cycle = findCycle(stages, stageName as PipelineStage);
    if (!cycle) continue;
    // Normalize cycle: rotate to lexicographically smallest node, then dedupe
    const normalizedKey = normalizeCycleKey(cycle);
    if (seenCycleKeys.has(normalizedKey)) continue;
    seenCycleKeys.add(normalizedKey);
    console.info(
      `[pi-pipeline] Circular reference detected: ${normalizedKey}. ` +
        `maxLoopCycles=${json.maxLoopCycles ?? DEFAULT_MAX_LOOP_CYCLES} will limit cycles.`,
    );
  }

  // Pre-rewrite top-level directory values (apply piWorkDir prefix substitution).
  // Absolute / ~/ prefixed paths do not match the ".pi/" prefix and pass through untouched.
  const rawAuditDir = json.auditDir || `${CONFIG_DIR_NAME}/audit`;
  const rawDomainDir = json.domainDir || `${CONFIG_DIR_NAME}/domains`;

  // 234: build the object first so the startup canonicalize validation can run
  // on the FULLY CONSTRUCTED config (early fail fast for illegal allowOutsideRoot
  // entries: non-absolute / glob / uncanonicalizable — never existence).
  const resolved: PipelineConfig = {
    stages,
    projectRoot,
    auditDir: rewritePiPrefix(rawAuditDir, piWorkDir),
    domainDir: rewritePiPrefix(rawDomainDir, piWorkDir),
    piWorkDir,
    maxLoops: json.maxLoops ?? 3,
    maxLoopCycles: json.maxLoopCycles ?? DEFAULT_MAX_LOOP_CYCLES,
    maxVerifyAttempts: json.maxVerifyAttempts ?? json.maxLoops ?? 3,
    // Validated again here so callers constructing a PipelineJsonConfig directly
    // (bypassing loadJsonConfig) still get invalid-value guarding + the default.
    spawnWaitTimeoutMs:
      parseSpawnWaitTimeoutMs(json.spawnWaitTimeoutMs) ?? DEFAULT_SPAWN_WAIT_TIMEOUT_MS,
    output: { pipelineStage: json.output?.pipelineStage ?? true },
    llmExtract: json.llmExtract ?? false,
    protect: {
      gitignore: json.protect?.gitignore ?? true,
      // 235 D4: gitignored paths stay modify-protected unless explicitly "allow".
      gitignoreModify: json.protect?.gitignoreModify ?? "protect",
      paths: json.protect?.paths ?? [],
      allow: json.protect?.allow ?? [],
      ask: json.protect?.ask ?? false,
      // Phase 0 / 177 (D1): preserve the global gitModify override. Omitting this
      // field silently degraded every global config to the stage matrix default.
      gitModify: json.protect?.gitModify,
      // 218 F.2: preserve the whitelistMiss contract (string shorthand or
      // object form; resolution to a concrete mode happens in
      // write-scope/mode.resolveWhitelistMissMode, default "ask").
      whitelistMiss: json.protect?.whitelistMiss,
      // 219 Phase 0: preserve the fine-grained policy keys; the read-point
      // inheritance (`protect.ask` fallback) applies when unset (B1/M4).
      destructiveCommand: json.protect?.destructiveCommand,
      protectedPathPolicy: json.protect?.protectedPathPolicy,
      // 235 D6: write-domain buckets NOTIFY by default (a child can never opt
      // into a freeze — `resolveBreakerAction` short-circuits the role first).
      blockedWriteBreaker: json.protect?.blockedWriteBreaker ?? "notify",
      whitelistAllow: json.protect?.whitelistAllow ?? [],
      // 234: non-empty list REPLACES the OS temp roots (canonicalize-validated below).
      allowOutsideRoot: json.protect?.allowOutsideRoot ?? [],
    },
    startStageMode: json.startStageMode ?? "auto",
    audit: {
      promptSnapshot: json.audit?.promptSnapshot ?? "full",
      // 219 Phase 0: default true — only pipeline_auto_decision is gated.
      autoDecisions: json.audit?.autoDecisions ?? true,
    },
    init: { conflictCheck: json.init?.conflictCheck ?? "model" },
    maxConfirmRejections:
      json.maxConfirmRejections ?? DEFAULT_CONFIRM_MAX_REJECTIONS,
    confirmOverflow: parseConfirmOverflow(json.confirmOverflow),
    compact: json.compact,
    // 206 Phase 0: resolved docs/archive fields with defaults (see deriveArchiveDirs
    // and parseDocsConfig for priority chains; no rewritePiPrefix applied — these
    // are plain project-relative doc paths, never ".pi/" prefixed). 207 reuses
    // the single `archiveConfig` parse declared above.
    docsStageDirs:
      json.docs?.stageDirs && Object.keys(json.docs.stageDirs).length > 0
        ? json.docs.stageDirs
        : undefined,
    // 222 Phase 0: attach the resolved docs directories ONLY when at least one
    // explicit key was configured (optional-block convention — unconfigured
    // projects keep the baseline config shape).
    ...(docsResolution.configured ? { docsDirs: docsResolution.dirs } : {}),
    archiveDirs: deriveArchiveDirs(archiveConfig, json.docs, docsResolution.dirs),
    archiveDest: archiveConfig?.dest ?? DEFAULT_ARCHIVE_DEST,
    // 207: attach the resolved archive filename suffix ONLY when configured,
    // matching the designReviewOriginalTargets optional-field pattern so
    // existing deep-equality config-shape assertions stay untouched.
    ...(archiveConfig?.namesuffix ? { archiveNameSuffix: archiveConfig.namesuffix } : {}),
    // 192 Phase 4 (task 2): pre-reconnection original targets of the
    // design-review chain, captured BEFORE any disabled-target reconnection
    // (diagnostic only). Attached ONLY when non-empty so existing deep-equality
    // assertions on the config shape stay untouched.
    ...(Object.keys(drOriginalTargets).length > 0 ? { designReviewOriginalTargets: drOriginalTargets } : {}),
    // 210 Phase 6: global verify switches; attached ONLY when configured
    // (same optional-field convention as the blocks above — deep-equality
    // config-shape assertions must not see an empty object). 225 Phase 0
    // (T2d): `requireCommitContract` rides the same block.
    ...(json.verify && (json.verify.requireCommitProof !== undefined || json.verify.requireCommitContract !== undefined || json.verify.requireGitInvariants !== undefined)
      ? {
          verify: {
            ...(json.verify.requireCommitProof !== undefined
              ? { requireCommitProof: json.verify.requireCommitProof }
              : {}),
            ...(json.verify.requireCommitContract !== undefined
              ? { requireCommitContract: json.verify.requireCommitContract }
              : {}),
            ...(json.verify.requireGitInvariants !== undefined
              ? { requireGitInvariants: json.verify.requireGitInvariants }
              : {}),
          },
        }
      : {}),
    // 210 Phase 0: auto-configuration blocks; attached ONLY when configured.
    ...(decisionPolicyConfig ? { decisionPolicy: decisionPolicyConfig } : {}),
    ...(watchdogConfig && Object.keys(watchdogConfig).length > 0 ? { watchdog: watchdogConfig } : {}),
    // 212 Phase 1: design-review interaction policy; attached ONLY when
    // configured (same optional-field convention — deep-equality config-shape
    // assertions must not see an empty object).
    ...(designReviewConfig ? { designReview: designReviewConfig } : {}),
    // 221 Phase 0: clarify protocol anchors; attached ONLY when the optional
    // `.pi/pipeline_loop_job.json` declares at least one key.
    ...(clarifyProtocol ? { clarifyProtocol } : {}),
    // 261 W2: inline SOP core rules gate — attach ONLY when configured so
    // unconfigured config-shape deep-equality assertions stay untouched.
    ...parseTopLevelBooleanSwitch(json.sopCoreInline, "sopCoreInline"),
    // 261 W3: manual clarify auto-dispatch gate — same attach-only contract.
    ...parseTopLevelBooleanSwitch(json.manualClarifyAutoDispatch, "manualClarifyAutoDispatch"),
    // 265: design-review terminal auto-consume opt-out — same attach-only contract.
    ...parseTopLevelBooleanSwitch(json.designReviewTerminalAutoConsume, "designReviewTerminalAutoConsume"),
    // 267: attach the resolved quality block ONLY when declared.
    ...(qualityResolution.config ? { quality: qualityResolution.config } : {}),
  };

  // 234: startup canonicalize validation — a non-empty allowOutsideRoot list
  // must resolve cleanly NOW (fail fast before any session starts); an empty
  // list keeps the OS temp defaults and needs no validation.
  if ((resolved.protect?.allowOutsideRoot?.length ?? 0) > 0) {
    resolveAllowOutsideRoots(resolved);
  }
  return resolved;
}
