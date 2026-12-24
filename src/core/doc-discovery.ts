/**
 * @module core/doc-discovery
 * 206 Phase 1: single-source "stage → doc directory resolver" and "candidate
 * document discovery" shared by the /pipeline-start doc-candidate menu (Phase 2)
 * and the archive fallback (Phase 4).
 *
 * Design goals:
 * - PURE read logic: no writes, no UI calls; only fs stat/readdir (read-only).
 * - DRY: the only implementation of candidate filtering — commands never
 *   re-implement per-stage file-name filters.
 * - Naming contract is reused from `core/naming/doc-naming.ts` (never re-typed).
 *
 * Reused naming constants/functions (206_Feat Round 3/4 decisions):
 * - `REQUIREMENT_DOC_FILE_RE`: `^\d+_.+\.md$` (requirement / design-und docs)
 * - `PLAN_DOC_FILE_RE`: `*_Plan.md` (file-name form of `PLAN_DOC_GLOB`)
 * - `NEW_COMMIT_RE`: `*_Develop_Commit.md` (file-name form of `NEW_COMMIT_DOC_GLOB`)
 * - `NEW_CODE_REVIEW_RE`: `^Code_Review_.+_Develop_Commit_\d+\.md$`
 * - `reqBaseFromRequirementDoc` for active-doc base derivation (Phase 3 usage).
 */

import * as fsp from "node:fs/promises";
import * as path from "node:path";
import type { PipelineConfig, PipelineStage } from "../types";
import { safeWriteAuditLog } from "../utils/auditLog";
import {
  DEFAULT_STAGE_DOC_DIRS,
  MAX_DOC_CANDIDATES,
} from "../constants";
// 222 Phase 2: the resolved docs directories drive the stage menu directory.
import { docsDirsOf, resolveStageDirOverride } from "../docs-paths";
import {
  CODE_REVIEW_DOC_PREFIX,
  LEGACY_COMMIT_RE,
  MD_FILE_EXTENSION_RE,
  NEW_CODE_REVIEW_RE,
  NEW_COMMIT_RE,
  PLAN_DOC_FILE_RE,
  REQUIREMENT_DOC_FILE_RE,
} from "./naming/doc-naming";

/**
 * One candidate document surfaced by the /pipeline-start doc menu.
 */
export interface DocCandidate {
  /** Project-relative path (what /pipeline-start accepts as `file`). */
  relPath: string;
  /** Absolute path on disk. */
  absPath: string;
  /** Modification time (ms) — candidates are sorted by this, descending. */
  mtimeMs: number;
  /** 213 Phase 2 (D15): this candidate is the caller-supplied `currentDoc`
   *  pinned as the first item — NOT a stage-discovery result. The doc menu
   *  renders such a row as `<relPath> (default)`. */
  isCurrent?: boolean;
}

/**
 * Result of resolving the stage's candidate-doc directory.
 * - `autoMatched=true`: no NON-DEFAULT, VALID `docs.stageDirs` entry applies;
 *   the resolved docs directory (or the built-in default) was used.
 * - `autoMatched=false`: a real (non-default) explicit user configuration took
 *   precedence.
 */
export interface StageDocDirResolution {
  /** Project-relative directory path. */
  dir: string;
  /** Whether the directory came from the resolved layout, not a per-stage customisation. */
  autoMatched: boolean;
}

/**
 * Resolves the candidate-document directory for a stage.
 *
 * 222 Phase 2 priority (single source with the deliverable directories):
 * 1. a NON-DEFAULT, VALID `config.docsStageDirs[stage]` value — a real per-stage
 *    customisation always wins;
 * 2. the resolved docs directory (`docsDirsOf(config)`): `reviewDir` for `fix`,
 *    `designDir` for every other doc-bearing stage;
 * 3. `"docs"` for stages without a document kind (terminal stages).
 *
 * A `docsStageDirs` value that EQUALS the built-in default is treated as
 * boilerplate (it is what the shipped template used to pin) and no longer masks
 * `designDir`. This avoids the silent mismatch where the menu scanned the old
 * directory while deliverables already went to the new one — without adding a
 * new `PipelineConfig` field to tell "explicit" from "derived".
 *
 * 222 review issue 4: `docsStageDirs` values reach this menu layer straight from
 * the loader, which only checks "non-empty string". The configured value is
 * therefore validated with `normalizeDocsDir` here too (R1Q4-A symmetry): an
 * absolute / traversal value is NOT a customisation — it falls through to the
 * resolved directory, so `listDocCandidates` can never `readdir` outside the
 * project root. Normalization also collapses `"docs/design/"` / `"docs\\design"`
 * to the boilerplate value, so a separator-only difference no longer produces a
 * second, phantom menu directory.
 *
 * 222 review issue 2: the boilerplate predicate itself lives in
 * `resolveStageDirOverride` (`src/docs-paths.ts`) and is shared with the
 * derivation and archive layers — do not re-implement it here.
 */
export function resolveStageDocDir(
  config: PipelineConfig,
  stage: PipelineStage,
): StageDocDirResolution {
  const configured = config.docsStageDirs?.[stage];
  const builtInDefault = DEFAULT_STAGE_DOC_DIRS[stage];
  if (configured !== undefined) {
    // 222 review issues 1/2: the boilerplate predicate is shared with the
    // derivation and archive layers (`src/docs-paths.ts`), so the same
    // `stageDirs` entry cannot mean different things per consumer.
    const override = resolveStageDirOverride(stage, configured);
    // Only a valid, genuinely non-default value is a per-stage customisation.
    if (override.value !== undefined) {
      return { dir: override.value, autoMatched: false };
    }
  }
  if (builtInDefault === undefined) {
    // Terminal stages have no document kind.
    return { dir: "docs", autoMatched: true };
  }
  // Otherwise the resolved docs directory decides (fix reads reviewDir).
  const resolved = docsDirsOf(config);
  return {
    dir: stage === "fix" ? resolved.reviewDir : resolved.designDir,
    autoMatched: true,
  };
}

/**
 * Builds the per-stage candidate file-name filter (206_Feat Round 3 Q3-1 /
 * Q2-A decisions, 方案 A):
 *
 * - `clarify` / `plan`: requirement docs only — `^\d+_.+\.md$`, EXCLUDING
 *   `*_Plan.md` (plans are not requirement inputs) and `^Code_Review_`
 *   (review reports are never requirement inputs). 263 (R1-Q2-A): develop
 *   commit docs are not requirement inputs either — both the new
 *   `*_Develop_Commit.md` (`NEW_COMMIT_RE`) and the legacy `*_commit.md`
 *   (`LEGACY_COMMIT_RE`) are excluded through the single-source doc-naming
 *   matchers (shared with the plan menu and the `findLatestDocForStage`
 *   archive fallback, which converge on the same expected behaviour).
 *   Known boundary (DR-1-5): the exported commit matchers are case-sensitive,
 *   so a `.MD`-extension commit doc (e.g. `263_Feat_Develop_Commit.MD`) is NOT
 *   excluded — the single-source matcher semantics are used verbatim, no `/i`
 *   variant is invented here.
 * - `design-review` / `develop`: plan docs — `*_Plan.md` (file-name form of
 *   `PLAN_DOC_GLOB`).
 * - `review`: develop/fix commit docs — `*_Develop_Commit.md` (file-name form
 *   of `NEW_COMMIT_DOC_GLOB`).
 * - `fix`: code-review reports — `NEW_CODE_REVIEW_RE`
 *   (`^Code_Review_.+_Develop_Commit_\d+\.md$`).
 *
 * All other stages return a constant `false` (no candidates offered).
 *
 * The patterns are the authoritative `doc-naming.ts` definitions (never
 * re-typed here); requirement/plan matchers tolerate `.MD`, commit/code-review
 * matchers use the exact exported matchers from `doc-naming.ts`.
 */
export function stageDocCandidateFilter(stage: PipelineStage): (fileName: string) => boolean {
  switch (stage) {
    case "clarify":
    case "plan":
      // Q3-1 方案 A: requirement doc pattern minus Plan/Code_Review derivatives
      // 263 (R1-Q2-A): commit docs (new + legacy) are not requirement inputs
      return (fileName: string) =>
        REQUIREMENT_DOC_FILE_RE.test(fileName)
        && !PLAN_DOC_FILE_RE.test(fileName)
        && !fileName.startsWith(CODE_REVIEW_DOC_PREFIX)
        && !NEW_COMMIT_RE.test(fileName)
        && !LEGACY_COMMIT_RE.test(fileName);
    case "design-review":
    case "develop":
      // *_Plan.md (file-name form of PLAN_DOC_GLOB)
      return (fileName: string) => PLAN_DOC_FILE_RE.test(fileName);
    case "review":
      // *_Develop_Commit.md (file-name form of NEW_COMMIT_DOC_GLOB)
      return (fileName: string) => NEW_COMMIT_RE.test(fileName);
    case "fix":
      // Code_Review_{reqBase}_Develop_Commit_{n}.md (NEW_CODE_REVIEW_RE)
      return (fileName: string) => NEW_CODE_REVIEW_RE.test(fileName);
    default:
      // awaiting_human / completed: no candidate documents
      return () => false;
  }
}

/**
 * 213_Bug code review round 1 (issue 5): honest classification of an fs stat
 * failure on a DOCUMENT path. ENOENT is the EXPECTED rule ① arm — the recorded
 * document simply is not there — and stays silent. Every other code (EACCES,
 * ELOOP, …) is a real filesystem anomaly: an ERROR-level audit line is written
 * BEFORE the caller's rule ① / fail-open branch proceeds, so a permission or
 * loop problem can never masquerade as "document missing" without a trace.
 */
async function auditUnexpectedStatFailure(
  operation: string,
  absPath: string,
  error: unknown,
): Promise<void> {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code: unknown }).code)
      : "unknown";
  if (code === "ENOENT") return; // rule ① expected absence — silent by design
  await safeWriteAuditLog("doc_discovery", {
    action: "fs_stat_anomaly",
    operation,
    code,
    path: absPath,
    error: error instanceof Error ? error.message : String(error),
  }, "error");
}

/**
 * 213 Phase 2 (D15): normalizes a document path recorded in metadata
 * (`meta.requirementDoc`) into a display-ready candidate location.
 *
 * Rule ① (invalid ⇒ not listed): an empty/blank value, a missing file or a
 * directory returns `null` — the caller then shows the
 * `(current requirement doc missing: <raw>)` title suffix instead of a row.
 *
 * Normalization matches the established sites (`pipeline-start.ts` docPath
 * handling, `design-review/entry.ts` toAbsolute): absolute paths are
 * `path.resolve`-d verbatim, relative paths are resolved against
 * `config.projectRoot`. The returned `relPath` is always project-relative
 * with posix separators when the file sits inside the project (what the
 * pipeline meta stores back), and the absolute path otherwise — mirroring
 * `listDocCandidates`' own rel-path convention.
 */
export async function resolveCurrentDocOption(
  config: PipelineConfig,
  rawDoc: string | undefined,
): Promise<{ relPath: string; absPath: string } | null> {
  if (typeof rawDoc !== "string") return null;
  const cleaned = rawDoc.trim();
  if (cleaned.length === 0) return null;
  const absPath = path.isAbsolute(cleaned)
    ? path.resolve(cleaned)
    : path.resolve(config.projectRoot, cleaned);
  try {
    const stat = await fsp.stat(absPath);
    if (!stat.isFile()) return null;
  } catch (error) {
    // Issue 5: ENOENT stays silent (rule ① expected); an anomalous code is
    // error-audited BEFORE the rule ① arm proceeds.
    await auditUnexpectedStatFailure("resolveCurrentDocOption", absPath, error);
    return null; // missing / unreadable → fail rule ①
  }
  const rel = path.relative(config.projectRoot, absPath);
  const inside = rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  return {
    relPath: inside ? rel.split(path.sep).join("/") : absPath,
    absPath,
  };
}

/**
 * Lists candidate documents for a stage from the stage's resolved directory.
 *
 * Scan contract (206_Feat Round 3 Q3-A / Round 5):
 * - Only the directory's DIRECT children (no recursion — `history/` is a
 *   subdirectory and is naturally excluded).
 * - Files only (`entry.isFile()`), `.md`/`.MD` extension, stage filter match.
 * - Looks only at file NAMES (mtime desc, capped at `limit`, default 5).
 * - Missing/unreadable directory → `[]` (fail-open, caller decides fallback).
 *
 * 213 Phase 2 (D15) `currentDoc` contract — behaviour WITHOUT the argument is
 * byte-for-byte the old path (`findLatestDocForStage`, `/pipeline-start`):
 * - The caller-supplied current document is pinned as the FIRST candidate
 *   (`isCurrent: true`), EXEMPT from the stage filter (it is existing
 *   context, not a discovery result).
 * - It counts into `limit`: 1 pinned row + at most `limit - 1` discovered.
 * - Deduplication is by ABSOLUTE path — an absolute and a relative spelling
 *   of the same file yield exactly one row (the pinned one).
 * - An unresolvable `currentDoc` (rule ①) yields NO pinned row; the discovered
 *   list is untouched.
 */
export async function listDocCandidates(
  config: PipelineConfig,
  stage: PipelineStage,
  limit: number = MAX_DOC_CANDIDATES,
  currentDoc?: string,
): Promise<DocCandidate[]> {
  const { dir } = resolveStageDocDir(config, stage);
  const absDir = path.isAbsolute(dir) ? dir : path.join(config.projectRoot, dir);

  let entries;
  try {
    entries = await fsp.readdir(absDir, { withFileTypes: true });
  } catch {
    // Directory missing / permission error → no candidates (fail-open)
    return [];
  }

  const filter = stageDocCandidateFilter(stage);
  const candidates: DocCandidate[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue; // subdirectories (e.g. history/) excluded
    if (!filter(entry.name)) continue;
    if (!MD_FILE_EXTENSION_RE.test(entry.name)) continue;
    const absPath = path.join(absDir, entry.name);
    try {
      const stat = await fsp.stat(absPath);
      candidates.push({
        relPath: isPathInsideProject(config.projectRoot, absDir)
          ? toProjectRelativeRelPath(config.projectRoot, absDir, entry.name)
          : path.join(absDir, entry.name),
        absPath,
        mtimeMs: stat.mtimeMs,
      });
    } catch {
      // Stat failure (race) → skip this entry
    }
  }

  // Newest first, capped
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  if (currentDoc === undefined) {
    // No current-doc argument → the original path, unchanged (D15).
    return candidates.slice(0, limit);
  }

  const current = await resolveCurrentDocOption(config, currentDoc);
  if (current === null) {
    // Rule ①: unresolvable current doc never enters the list.
    return candidates.slice(0, limit);
  }
  let headMtimeMs = 0;
  try {
    headMtimeMs = (await fsp.stat(current.absPath)).mtimeMs;
  } catch (error) {
    // Race after resolution: the pinned row still displays (mtime unused).
    // Issue 5: the deletion race (ENOENT) stays silent; an anomalous code is
    // error-audited before the fail-open display continues.
    await auditUnexpectedStatFailure("listDocCandidates.currentMtime", current.absPath, error);
  }
  const deduped = candidates.filter((c) => path.resolve(c.absPath) !== current.absPath);
  return [
    { relPath: current.relPath, absPath: current.absPath, mtimeMs: headMtimeMs, isCurrent: true },
    ...deduped,
  ].slice(0, Math.max(0, limit));
}

/** True when `absDir` sits inside (or equals) the project root. */
function isPathInsideProject(projectRoot: string, absDir: string): boolean {
  const rel = path.relative(projectRoot, absDir);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Builds the project-relative path "dir/file" with posix separators. */
function toProjectRelativeRelPath(projectRoot: string, absDir: string, fileName: string): string {
  const relDir = path.relative(projectRoot, absDir).split(path.sep).join("/");
  return relDir.length > 0 ? `${relDir}/${fileName}` : fileName;
}

/**
 * Finds the single newest candidate document for a stage (206_Feat Round 4
 * Q2-A / Q4-C — no-candidate fallback):
 *
 * Channel 1: stage dir direct children (`listDocCandidates(...,1)`).
 * Channel 2 (fallback): recursive scan across `config.archiveDirs`,
 * filtered by the stage filter, taking the globally newest one.
 *
 * Returns `null` when both channels are empty.
 */
export async function findLatestDocForStage(
  config: PipelineConfig,
  stage: PipelineStage,
): Promise<DocCandidate | null> {
  const channel1 = await listDocCandidates(config, stage, 1);
  if (channel1.length > 0) return channel1[0];

  const filter = stageDocCandidateFilter(stage);
  const scopeDirs = config.archiveDirs ?? [];
  let best: DocCandidate | null = null;
  for (const scopeDir of scopeDirs) {
    const absRoot = path.isAbsolute(scopeDir) ? scopeDir : path.join(config.projectRoot, scopeDir);
    const found = await newestMatchingRecursive(absRoot, scopeDir, config, filter);
    if (found && (best === null || found.mtimeMs > best.mtimeMs)) {
      best = found;
    }
  }
  return best;
}

/** Recursive depth cap for fallback scans (defensive, avoids runaway trees). */
const FALLBACK_SCAN_MAX_DEPTH = 8;

/**
 * Recursive newest-matching scan under one scope root.
 * Read-only; unreadable entries are skipped (fail-open).
 * `relScope` names the scope for building project-relative paths.
 */
async function newestMatchingRecursive(
  absRoot: string,
  relScope: string,
  config: PipelineConfig,
  filter: (fileName: string) => boolean,
): Promise<DocCandidate | null> {
  let best: DocCandidate | null = null;
  const walk = async (absDir: string, relDir: string, depth: number): Promise<void> => {
    if (depth > FALLBACK_SCAN_MAX_DEPTH) return;
    let entries;
    try {
      entries = await fsp.readdir(absDir, { withFileTypes: true });
    } catch {
      return; // missing/unreadable scope or subdirectory → skip
    }
    for (const entry of entries) {
      const childAbs = path.join(absDir, entry.name);
      const childRel = relDir.length > 0 ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(childAbs, childRel, depth + 1);
      } else if (entry.isFile() && filter(entry.name) && MD_FILE_EXTENSION_RE.test(entry.name)) {
        try {
          const stat = await fsp.stat(childAbs);
          // Project-relative path: scope name + scope-relative descent
          const relPath = path.posix.join(relScope.replace(/\\/g, "/").replace(/\/+$/, ""), childRel);
          if (!best || stat.mtimeMs > best.mtimeMs) {
            best = { relPath, absPath: childAbs, mtimeMs: stat.mtimeMs };
          }
        } catch {
          // stat race → skip
        }
      }
    }
  };
  await walk(absRoot, "", 0);
  return best;
}

/**
 * 206 Phase 1 (used by Phase 3): re-export of the authoritative requirement
 * base derivation from `doc-naming.ts` so consumers of this module need only
 * one import for doc discovery + base resolution.
 */
export { reqBaseFromRequirementDoc as resolveRequirementBase } from "./naming/doc-naming";
