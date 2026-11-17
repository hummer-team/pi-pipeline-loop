/**
 * @module protect
 * Protection judgment logic for file modification and git operations.
 * Implements three-layer protection: hardcoded > gitignore dynamic > allow exemption.
 */

import * as path from "node:path";
import type { PipelineConfig, PipelineStage, ProtectConfig } from "../types";
import { PROTECTED_PATHS, ALLOWED_WRITE_ALL, CONFIG_DIR_NAME } from "../constants";
import { type GitignoreInfo, isGitignored } from "./gitignore";
import { resolvePiWorkDir } from "./work-dir";

/**
 * Internal state for protection judgment.
 * Contains normalized hardcoded paths, allow list, and gitignore info.
 */
export interface ProtectState {
  /** Hardcoded protected paths (built-in + user-configured paths) */
  hardcoded: string[];
  /** Normalized allow list entries (directories end with /) */
  allow: string[];
  /** Parsed gitignore info (null if gitignore disabled or not found) */
  gitignore: GitignoreInfo | null;
  /**
   * 235 D4: the effective gitignore MODIFY-protection mode ("protect" | "allow").
   * Missing = "protect" (pre-235 behaviour).
   */
  gitignoreModify?: "protect" | "allow";
}

/**
 * Builds the dynamic hardcoded protection set from the config.
 *
 * Always includes:
 *   - `.pi/` (anchor directory — always protected regardless of piWorkDir)
 *   - `${piWorkDir}/` (plugin-owned asset directory, when different from `.pi`)
 *   - `.git/`
 *   - Any user-configured `config.protect.paths`
 *
 * The result is deduplicated (Set-based) to avoid double-matching when
 * `piWorkDir === ".pi"` (the default case).
 *
 * @param config - Pipeline configuration
 * @returns Deduplicated list of hardcoded-protected path prefixes
 */
export function buildProtectedPaths(config: PipelineConfig): string[] {
  const piWorkDir = resolvePiWorkDir(config);
  const userPaths = config.protect?.paths ?? [];
  const set = new Set<string>([...PROTECTED_PATHS]);
  // piWorkDir prefix (always include — deduped if equal to the default)
  set.add(`${piWorkDir}/`);
  // User-configured extra protected paths
  for (const p of userPaths) set.add(p);
  return [...set];
}

/**
 * Resolves protect configuration into a ProtectState for judgment.
 *
 * @param config - Pipeline configuration with protect settings
 * @param gitignore - Optional gitignore info (injected by caller for lazy loading)
 * @returns ProtectState with normalized hardcoded/allow paths and gitignore
 */
export function resolveProtectConfig(
  config: PipelineConfig,
  gitignore: GitignoreInfo | null
): ProtectState {
  const protect: ProtectConfig = config.protect ?? {};

  // Dynamic hardcoded set: anchor .pi/ + piWorkDir/ + .git/ + user paths (deduped)
  const hardcoded = buildProtectedPaths(config);

  // Normalize allow list
  const allow = normalizeAllow(protect.allow ?? []);

  return { hardcoded, allow, gitignore, gitignoreModify: protect.gitignoreModify ?? "protect" };
}

/**
 * 235 D4: does the GITIGNORE layer refuse this path for MODIFY right now?
 * The ONE implementation — consumed by `isPathProtectedForModify` (bash
 * chain) and by the write/edit inline chain in `tool-guard`. `allow` takes
 * the gitignore layer out of modify protection ONLY; the git add/commit
 * chain never reads `gitignoreModify`.
 */
export function isGitignoreModifyProtected(
  relPath: string,
  state: ProtectState
): boolean {
  return Boolean(state.gitignore) && state.gitignoreModify !== "allow" && isGitignored(state.gitignore!, relPath);
}

/**
 * Normalizes allow list entries.
 * Directory entries (without extension) get trailing / added for boundary matching.
 * File entries (with extension) are kept as-is for exact matching.
 *
 * @param entries - Raw allow list from config
 * @returns Normalized allow list
 */
export function normalizeAllow(entries: string[]): string[] {
  return entries.map((entry) => {
    // If entry already ends with /, keep as-is
    if (entry.endsWith("/")) return entry;
    // Entries containing "/" are directory paths — always add trailing /
    // This fixes dotted directories like "docs/design.v2" being misclassified
    // as files due to path.extname() returning ".v2"
    if (entry.includes("/")) return entry + "/";
    // Root-level entries with a file extension are treated as files (e.g., README.md)
    if (path.extname(entry)) return entry;
    // Otherwise, treat as directory and add trailing /
    return entry + "/";
  });
}

/**
 * Checks if a path is in the allow list.
 * Uses prefix matching for directories (with trailing /) for boundary safety.
 *
 * @param relPath - Path relative to project root
 * @param allow - Normalized allow list
 * @returns True if the path is allowed for edit
 */
export function isPathAllowed(relPath: string, allow: string[]): boolean {
  for (const entry of allow) {
    // Directory entry (ends with /): prefix match
    if (entry.endsWith("/")) {
      if (relPath === entry.slice(0, -1) || relPath.startsWith(entry)) {
        return true;
      }
    } else {
      // File entry: exact match
      if (relPath === entry) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Checks if a path is within the stage-level write whitelist.
 *
 * @param relPath - Path relative to project root
 * @param allowedWritePaths - Stage write whitelist (undefined = full access fallback)
 * @returns True if the path is allowed by the stage write whitelist
 */
export function isPathAllowedWrite(
  relPath: string,
  allowedWritePaths: string[] | undefined
): boolean {
  // Undefined = no stage restriction configured → full access (backward compatible)
  if (allowedWritePaths === undefined) return true;

  // "**" = all paths allowed (full access sentinel)
  if (allowedWritePaths.includes(ALLOWED_WRITE_ALL)) return true;

  // Empty array = no writes allowed at all
  if (allowedWritePaths.length === 0) return false;

  // Normalize and use directory prefix matching (multi-candidate: any match = allowed)
  const normalized = normalizeAllow(allowedWritePaths);
  return isPathAllowed(relPath, normalized);
}

/**
 * Converts a glob pattern (containing `*` or `**`) to a RegExp for path matching.
 * - `**` matches any path segment (including `/`)
 * - `*` matches any characters except `/`
 *
 * @param pattern - Glob pattern string
 * @returns RegExp that matches the glob pattern
 */
function globToRegExp(pattern: string): RegExp {
  // Escape regex special chars first (except * which we handle separately)
  let regexStr = "";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        // ** matches anything including /
        regexStr += ".*";
        i += 2;
        // Skip a trailing / after ** (e.g. "**\/" matches zero or more dirs)
        if (pattern[i] === "/") i++;
      } else {
        // * matches anything except /
        regexStr += "[^/]*";
        i++;
      }
    } else if ("\\^$.|?+()[]{}".includes(ch)) {
      regexStr += "\\" + ch;
      i++;
    } else {
      regexStr += ch;
      i++;
    }
  }
  return new RegExp(`^${regexStr}$`);
}

/**
 * Checks if a path matches any of the stage-level read-only path patterns.
 * Supports both directory prefix matching (same as allowedWritePaths) and
 * glob patterns (`*`, `**`).
 *
 * @param relPath - Path relative to project root
 * @param allowedReadOnlyPaths - Stage read-only path list (undefined = no read-only restriction)
 * @returns True if the path matches a read-only pattern (write blocked)
 */
export function isPathReadOnly(
  relPath: string,
  allowedReadOnlyPaths: string[] | undefined
): boolean {
  if (!allowedReadOnlyPaths || allowedReadOnlyPaths.length === 0) return false;

  for (const pattern of allowedReadOnlyPaths) {
    // Glob pattern: contains * (single or double)
    if (pattern.includes("*")) {
      const regex = globToRegExp(pattern);
      if (regex.test(relPath)) return true;
    } else {
      // Directory prefix matching (same as normalizeAllow + isPathAllowed)
      const normalized = normalizeAllow([pattern]);
      if (isPathAllowed(relPath, normalized)) return true;
    }
  }
  return false;
}

/**
 * Checks if a path matches hardcoded protection.
 * Handles both directory entries (with trailing /) and file entries.
 *
 * @param relPath - Path relative to project root
 * @param hardcoded - List of hardcoded protected paths
 * @returns True if the path is hardcoded protected
 */
export function isHardcodedProtected(
  relPath: string,
  hardcoded: string[]
): boolean {
  for (const entry of hardcoded) {
    // Remove trailing / for comparison
    const normalized = entry.endsWith("/") ? entry.slice(0, -1) : entry;
    // Exact match or starts with entry + "/"
    if (relPath === normalized || relPath.startsWith(normalized + "/")) {
      return true;
    }
  }
  return false;
}

/**
 * Checks if a path is protected for modification (write/edit/bash).
 * Three-layer logic: hardcoded → allow → gitignore.
 *
 * @param relPath - Path relative to project root
 * @param state - Protection state
 * @returns True if the path is protected (modification blocked)
 */
export function isPathProtectedForModify(
  relPath: string,
  state: ProtectState
): boolean {
  // Layer 1: Hardcoded always protected (allow cannot exempt)
  if (isHardcodedProtected(relPath, state.hardcoded)) {
    return true;
  }

  // Layer 2: Allow exempts from gitignore protection
  if (isPathAllowed(relPath, state.allow)) {
    return false;
  }

  // Layer 3: Gitignore dynamic protection (235 D4: honours `gitignoreModify`)
  if (isGitignoreModifyProtected(relPath, state)) {
    return true;
  }

  return false;
}

/**
 * Checks if a path is protected for git operations (add/commit).
 * Allow list does NOT exempt from git protection.
 *
 * @param relPath - Path relative to project root
 * @param state - Protection state
 * @returns True if the path is protected for git (staging blocked)
 */
export function isPathProtectedForGit(
  relPath: string,
  state: ProtectState
): boolean {
  // Hardcoded always protected
  if (isHardcodedProtected(relPath, state.hardcoded)) {
    return true;
  }

  // Allow does NOT exempt from git protection (per R3Q4)
  // Only gitignore matters for dynamic protection
  if (state.gitignore && isGitignored(state.gitignore, relPath)) {
    return true;
  }

  return false;
}

/**
 * Converts an absolute path to a project-relative path.
 * Returns null if the path is outside the project (starts with ..).
 *
 * @param projectRoot - Absolute path to project root
 * @param absPath - Absolute path to convert
 * @returns Relative path or null if outside project
 */
export function toProjectRelative(
  projectRoot: string,
  absPath: string
): string | null {
  const normalized = path.normalize(absPath);
  const rel = path.relative(projectRoot, normalized);
  // If relative path is outside the project (starts with ../ or equals ..)
  // Use exact check to avoid false positive on paths like "..foo" inside project
  if (rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) {
    return null;
  }
  return rel;
}

// ─── Git Modify Policy (Phase 0 / 172) ─────────────────────────────────────

/**
 * Built-in default git-modify policy per stage.
 * Read-only stages (clarify/plan/review) and terminal states (completed/awaiting_human)
 * block git-native writes by default; implementation stages (develop/fix) allow them.
 *
 * Unknown stage names fall back to "block" (fail-safe).
 */
export const GIT_MODIFY_DEFAULT_MATRIX: Readonly<Partial<Record<PipelineStage, "allow" | "block">>> = {
  clarify: "block",
  plan: "block",
  // 192 fix (issue 4, plan Phase 4 task 9): explicit design-review entry.
  // F07/K10 requires git writes BLOCKED by default while the design-review
  // loop is active (read-only review / plan-scope update only). Previously
  // this held only via the unknown-stage fallback; it is now declared, so a
  // future stage-list change cannot silently flip it.
  "design-review": "block",
  develop: "allow",
  review: "block",
  fix: "allow",
  awaiting_human: "block",
  completed: "block",
} as const;

/**
 * Resolves the effective git-modify policy for a given stage using a 3-tier chain:
 *
 *   1. stages[stage].protect?.gitModify  (stage-level override)
 *   2. config.protect?.gitModify         (global override)
 *   3. GIT_MODIFY_DEFAULT_MATRIX[stage]  (built-in matrix; unknown stage → "block")
 *
 * This pure function has no side effects and does not consult gitignore or protect.ask.
 * The value domain is "allow" | "block" | "ask" (Phase 1 / 177 adds "ask"); the
 * `protect.ask` block-state fallback gate is applied by tool-guard, not here.
 *
 * @param config - Full pipeline configuration (used for global protect.gitModify)
 * @param _gitignore - Unused parameter, kept for API symmetry with resolveProtectConfig
 * @param stage - The pipeline stage to resolve for
 * @returns "allow", "block", or "ask"
 */
export function resolveGitModifyPolicy(
  config: PipelineConfig,
  _gitignore?: GitignoreInfo | null,
  stage?: PipelineStage,
): "allow" | "block" | "ask" {
  // Tier 1: stage-level override
  if (stage) {
    const stageProtect = config.stages?.[stage]?.protect;
    if (stageProtect?.gitModify !== undefined) {
      return stageProtect.gitModify;
    }
  }

  // Tier 2: global override
  const globalGitModify = config.protect?.gitModify;
  if (globalGitModify !== undefined) {
    return globalGitModify;
  }

  // Tier 3: built-in matrix (unknown stage → "block")
  if (stage && stage in GIT_MODIFY_DEFAULT_MATRIX) {
    return GIT_MODIFY_DEFAULT_MATRIX[stage]!;
  }
  return "block";
}

/**
 * Phase 3 / 175: Describes the source tier of the git-modify policy for a given stage.
 * Returns a human-readable label indicating which configuration layer provided the policy.
 *
 * Used in tool-guard block messages to help users understand where to configure the policy.
 *
 * @param config - Full pipeline configuration
 * @param stage - The pipeline stage
 * @returns "stage" | "global" | "matrix-default"
 */
export function describeGitModifySource(
  config: PipelineConfig,
  stage?: PipelineStage,
): "stage" | "global" | "matrix-default" {
  // Tier 1: stage-level override
  if (stage) {
    const stageProtect = config.stages?.[stage]?.protect;
    if (stageProtect?.gitModify !== undefined) {
      return "stage";
    }
  }

  // Tier 2: global override
  if (config.protect?.gitModify !== undefined) {
    return "global";
  }

  // Tier 3: built-in matrix
  return "matrix-default";
}

// ─── 219 Phase 0: Fine-Grained Policy Keys (destructiveCommand / protectedPathPolicy / whitelistAllow) ──

/**
 * 219 Phase 0 (B1/M4): resolve the destructive-command policy from a LIVE config.
 * Defensive: works for configs that never went through `resolvePipelineConfig`
 * (`makeTestConfig`, direct literals in tests) — `ask` stays the fallback.
 * Priority: 1) explicit `protect.destructiveCommand`; 2) `protect.ask`
 * (true → "ask", false/absent → "deny"). Never consults or relaxes the
 * system-path safety net and never participates in the `gitModify:"block"`
 * fallback gate (those keep reading `protect.ask` directly).
 */
export function resolveDestructiveCommandPolicy(config: PipelineConfig): "deny" | "ask" {
  if (config.protect?.destructiveCommand !== undefined) {
    return config.protect.destructiveCommand;
  }
  return config.protect?.ask === true ? "ask" : "deny";
}

/**
 * 219 Phase 0 (B1/M4): resolve the protected-path policy. Governs ONLY
 * hardcoded + gitignore protection (`isPathProtectedForModify`). Does NOT
 * govern:
 *  - out-of-project targets (OUTSIDE_PATH_CLASS) — those keep `protect.ask`
 *  - the `gitModify:"block"` fallback gate — that keeps `protect.ask`
 * Same two-tier resolution as `resolveDestructiveCommandPolicy`.
 */
export function resolveProtectedPathPolicy(config: PipelineConfig): "deny" | "ask" {
  if (config.protect?.protectedPathPolicy !== undefined) {
    return config.protect?.protectedPathPolicy;
  }
  return config.protect?.ask === true ? "ask" : "deny";
}

/**
 * 219 Phase 0: resolve the `protect.whitelistAllow` glob list. Returns [] for
 * absent/invalid input — the caller never needs an `undefined` guard.
 */
export function resolveWhitelistAllowGlobs(config: PipelineConfig): string[] {
  const globs = config.protect?.whitelistAllow;
  return Array.isArray(globs) && globs.every((g) => typeof g === "string") ? globs : [];
}

/**
 * 219 Phase 0 (H1): does a project-internal path hit the `whitelistAllow`
 * glob list (the whitelist-miss exemption)? `*` matches within one segment,
 * `**` crosses `/`; plain entries use directory prefix matching — the same
 * pattern language as the stage read-only paths. The list MUST be
 * pre-resolved via `resolveWhitelistAllowGlobs`; never exempt out-of-root or
 * absolute targets with it.
 */
export function isPathWhitelistAllowHit(relPath: string, globs: string[]): boolean {
  for (const pattern of globs) {
    if (pattern.includes("*")) {
      if (globToRegExp(pattern).test(relPath)) return true;
    } else {
      // Directory prefix matching (same normalization as allow/whitelist paths)
      if (isPathAllowed(relPath, normalizeAllow([pattern]))) return true;
    }
  }
  return false;
}

// ─── Design-Review Dynamic Write Scope (Phase 4 / 191) ──────────────────────

/**
 * Phase 4 (191): Checks if a path is within the dynamic write scope for design-review operations.
 * 
 * For review operations: only the current report document is writable.
 * For update operations: only the existing plan document and explicitly allowed artifacts are writable.
 * Requirements docs and source code remain read-only.
 * 
 * @param relPath - Path relative to project root
 * @param operation - Current design-review operation ("review" | "update" | "develop-handoff")
 * @param planDoc - Absolute path to plan document
 * @param reportDoc - Absolute path to report document (optional, only for review operations)
 * @param projectRoot - Project root for path resolution
 * @param allowedUpdatePaths - Additional paths allowed for update operations (optional)
 * @returns true if path is within dynamic write scope
 */
export function isWithinDesignReviewScope(
  relPath: string,
  operation: "review" | "update" | "develop-handoff",
  planDoc: string,
  reportDoc: string | undefined,
  projectRoot: string,
  /**
   * 194 Phase 1 (C4): EXACT additional writable paths for an update operation
   * (the standalone receipt document from the write policy). Matching is
   * canonical string equality — no prefixes, no globs, no directory grants,
   * so the update can create exactly its own receipt and nothing else.
   * Legacy callers that pass nothing keep the 191 behaviour (plan only).
   */
  exactUpdatePaths?: readonly string[],
): boolean {
  // Resolve paths relative to project root
  const relPlanDoc = toProjectRelative(projectRoot, planDoc);
  const relReportDoc = reportDoc ? toProjectRelative(projectRoot, reportDoc) : undefined;

  // Review operation: only report document is writable
  if (operation === "review") {
    if (!relReportDoc) return false;
    return relPath === relReportDoc;
  }

  // Update operation: plan document + EXACT plugin-derived artifact paths
  // (194: the standalone receipt document; nothing else is ever writable).
  if (operation === "update") {
    if (relPath === relPlanDoc) return true;
    if (exactUpdatePaths && exactUpdatePaths.length > 0) {
      const canonicalTarget = path.resolve(projectRoot, relPath);
      return exactUpdatePaths.some((candidate) => path.resolve(candidate) === canonicalTarget);
    }
    return false;
  }

  // develop-handoff: no write scope (transitioning to develop stage)
  return false;
}

/**
 * Phase 4 (191): Resolves symlinks to actual paths for security checks.
 * Prevents symlink attacks that bypass path restrictions.
 * 
 * @param absPath - Absolute path to resolve
 * @returns Resolved actual path (follows symlinks)
 */
/**
 * 192 Phase 4 (F07): canonical resolution that COVERS PARENT DIRECTORIES of
 * not-yet-existing targets, using the standard-library `realpath`.
 *
 * Algorithm: find the nearest EXISTING ancestor, realpath() it (chained and
 * directory symlinks included), then re-append the non-existing remainder.
 * A file created under `linked/future.md` therefore resolves through the
 * real target directory of `linked`, instead of a lexical path that would
 * let a symlinked directory expand the effective write scope.
 *
 * Fail-closed semantics: broken links / ELOOP / permission errors are NOT
 * treated as "file does not exist" — the error is reported so callers must
 * BLOCK instead of trusting the lexical path.
 */
export type SymlinkResolution =
  | { ok: true; resolved: string }
  | { ok: false; reason: string };

/**
 * 234 Phase 2: SYNCHRONOUS core of the canonical resolution (extracted
 * verbatim from `resolveSymlinkPathStrict`). Destructive-command relaxers
 * must stay sync (`isDestructiveCommand` is a sync API), so the algorithm
 * lives here and the async entry point below is a thin delegate.
 */
export function resolveSymlinkPathStrictSync(absPath: string): SymlinkResolution {
  const fs = require("node:fs") as typeof import("node:fs");
  const lexical = path.resolve(absPath);
  // Walk up to the nearest existing ancestor (max depth guard for loops in
  // the lexical path itself).
  let current = lexical;
  const missing: string[] = [];
  for (let depth = 0; depth < 64; depth++) {
    let exists = false;
    try {
      fs.lstatSync(current);
      exists = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        exists = false;
      } else {
        // EACCES / ELOOP etc. on an existing-looking component: unsafe.
        return { ok: false, reason: `${code ?? "fs_error"} at ${current}` };
      }
    }
    if (exists) {
      try {
        const real = fs.realpathSync(current);
        const remainder = missing.length > 0 ? path.join(...missing.slice().reverse()) : "";
        return { ok: true, resolved: remainder ? path.resolve(real, remainder) : real };
      } catch (err) {
        // Nearest ancestor exists but cannot be canonicalized (broken link,
        // ELOOP, permission) — never pass as "does not exist".
        const code = (err as NodeJS.ErrnoException)?.code ?? "realpath_failed";
        return { ok: false, reason: `${code} at ${current}` };
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return { ok: false, reason: `cannot locate existing ancestor for ${lexical}` };
    }
    missing.push(path.basename(current));
    current = parent;
  }
  return { ok: false, reason: `path depth limit reached for ${lexical}` };
}

export async function resolveSymlinkPathStrict(absPath: string): Promise<SymlinkResolution> {
  return resolveSymlinkPathStrictSync(absPath);
}

/**
 * Backward-compatible wrapper: resolves symlinks including PARENT directory
 * links of not-yet-existing leaves. On resolution errors the ORIGINAL lexical
 * path is returned (callers that previously got a pass now still proceed) —
 * guards that must fail-closed use resolveSymlinkPathStrict directly.
 */
export async function resolveSymlinkPath(absPath: string): Promise<string> {
  const res = await resolveSymlinkPathStrict(absPath);
  return res.ok ? res.resolved : path.resolve(absPath);
}
