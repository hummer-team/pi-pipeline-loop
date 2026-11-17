/**
 * @module docs-paths
 * 222 Phase 0: single source of truth for the configurable `docs` layout.
 *
 * Everything that turns a docs directory into a runtime path lives here:
 * - glob constructors (`buildPlanDocGlob` / `buildCommitDocGlob` /
 *   `buildReviewDocGlob`) and the Windows separator variant;
 * - the validation + precedence resolver (`normalizeDocsDir` /
 *   `deriveDocsDirs` / `docsDirsOf`) — explicit `docs.<x>Dir` key, then the
 *   directory derived from `docs.stageDirs`, then the built-in default;
 * - stage write-scope defaults derived from the resolved directories;
 * - install/runtime token rendering (`renderDocsPathTokens`).
 *
 * Layer neutrality: this module sits at the `src/` root (NOT under `core/`) so
 * both `core/` and `utils/` may import it at runtime — `utils/subagent-rpc.ts`
 * has a static guard forbidding runtime imports of `../core/`. Pure functions
 * only: no file-system I/O, no configuration object mutation.
 */

import path from "node:path";
import type { DocsDirs, DocsJsonConfig, PipelineConfig, PipelineStage } from "./types";
import {
  ALLOWED_WRITE_ALL,
  DEFAULT_CODE_WRITE_DENY,
  DEFAULT_DESIGN_DIR,
  DEFAULT_JOBS_DIR,
  DEFAULT_REVIEW_DIR,
  DEFAULT_STAGE_DOC_DIRS,
} from "./constants";

// ─── Glob constructors ──────────────────────────────────────────────────────

/** Windows path-separator variant of a verify glob (verbatim match on separators). */
export function winGlobVariant(glob: string): string {
  return glob.replace(/\//g, "\\");
}

/** Strip trailing separators so `${dir}/${pattern}` never doubles a slash. */
function trimTrailingSlashes(dir: string): string {
  return dir.replace(/\/+$/, "");
}

/** Plan-doc glob for a design directory: `${dir}/*_Plan.md`. */
export function buildPlanDocGlob(dir: string): string {
  return `${trimTrailingSlashes(dir)}/*_Plan.md`;
}

/** Commit-doc glob (new / legacy) for a design directory. */
export function buildCommitDocGlob(dir: string, legacy = false): string {
  return `${trimTrailingSlashes(dir)}/*${legacy ? "_commit" : "_Develop_Commit"}.md`;
}

/** Code-review report glob (new / legacy) for a review directory. */
export function buildReviewDocGlob(dir: string, legacy = false): string {
  return `${trimTrailingSlashes(dir)}/${legacy ? "code_review_*" : "Code_Review_*"}.md`;
}

// ─── 225 Phase 2: designation-name constructors (sunk from core/naming) ─────
//
// Layer-neutrality sink: `reqBaseFromRequirementDoc` / `planDocRelPathFromRequirementDoc`
// must be callable from `src/utils/stage-target-doc.ts` (utils may not import
// `../core/*` at runtime), so the pure naming constructors live here and
// `core/naming/doc-naming` re-exports them (public API unchanged).

/**
 * Strip a trailing `_Plan` / `_plan` marker from a plan document stem to get
 * the requirement base name (`{reqBase}`).
 *
 * `195_Bug_Plan` / `195_Bug_plan` → `195_Bug`. Any other stem is returned
 * verbatim (including empty string and stems without either suffix).
 *
 * @param stem - Plan document file name without extension
 * @returns The requirement base name
 */
export function reqBaseFromPlanStem(stem: string): string {
  if (stem.endsWith("_Plan")) return stem.slice(0, -"_Plan".length);
  if (stem.endsWith("_plan")) return stem.slice(0, -"_plan".length);
  return stem;
}

/** Plan document file name: `{reqBase}_Plan.md`. */
export function planDocFileName(reqBase: string): string {
  return `${reqBase}_Plan.md`;
}

/**
 * 204 Phase 2: derives the requirement base from a requirement DOC path.
 * `docs/design/204_Bug.md` → `204_Bug`; tolerates `.MD`, `\` separators and
 * an already-`_Plan`-suffixed stem. Returns "" for empty / extension-less input.
 */
export function reqBaseFromRequirementDoc(reqDoc: string): string {
  if (!reqDoc || typeof reqDoc !== "string") return "";
  const normalized = reqDoc.replace(/\\/g, "/");
  const base = normalized.split("/").pop() ?? "";
  const m = /^(.+)\.(md|MD)$/.exec(base);
  if (!m) return "";
  return reqBaseFromPlanStem(m[1]);
}

/**
 * 204 Phase 2: plan doc path relative to the requirement doc's directory.
 * `docs/design/204_Bug.md` → `docs/design/204_Bug_Plan.md`;
 * a bare `204_Bug.md` yields the bare file name.
 */
export function planDocRelPathFromRequirementDoc(reqDoc: string): string {
  const normalized = String(reqDoc ?? "").replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  const dir = idx === -1 ? "" : normalized.slice(0, idx + 1);
  const name = planDocFileName(reqBaseFromRequirementDoc(normalized));
  return `${dir}${name}`;
}

/** develop/fix commit document file name: `{reqBase}_Develop_Commit.md`. */
export function commitDocFileName(reqBase: string): string {
  return `${reqBase}_Develop_Commit.md`;
}

/** Code review report file name: `Code_Review_{reqBase}_Develop_Commit_{index}.md`. */
export function codeReviewDocFileName(reqBase: string, index: number): string {
  return `Code_Review_${reqBase}_Develop_Commit_${index}.md`;
}

// ─── Validation ─────────────────────────────────────────────────────────────

const WIN_ABS_RE = /^[a-zA-Z]:[\\/]/;

/**
 * Validate one project-relative docs directory value (fail-open contract).
 *
 * Accepted: a non-empty relative path; backslashes are normalized to `/`,
 * trailing slashes are stripped and the result is collapsed with
 * `path.posix.normalize` (`"spec//design"` / `"./design"` / `"spec/./design"` →
 * `"spec/design"`). Rejected (a `warning` is returned, no `value`): non-strings,
 * empty/blank strings, absolute paths (posix or Windows drive), any path
 * containing a `..` segment, and any value that normalizes to the project root
 * (`"."`).
 *
 * 222 review issue 3: canonical form is part of the contract, not cosmetic. The
 * downstream consumers match the returned string LITERALLY — `isPathAllowedWrite`
 * / `isPathReadOnly` prefix- and glob-match, the verify detector compares
 * expanded globs, the archive scanner joins it onto `projectRoot`. A
 * non-canonical but "legal" value (`"spec//design"`, `"./design"`) silently
 * disabled the write whitelist, the plan-doc read-only protection and the
 * verify narrowing at once, and `"."` turned the archive scope into the whole
 * project root.
 */
export function normalizeDocsDir(raw: unknown): { value?: string; warning?: string } {
  if (typeof raw !== "string") return { warning: `expected a non-empty string, got ${typeof raw}` };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { warning: "empty string ignored" };
  if (path.isAbsolute(trimmed) || WIN_ABS_RE.test(trimmed)) {
    return { warning: `absolute path "${trimmed}" ignored` };
  }
  const posix = trimmed.replace(/\\/g, "/");
  if (posix.split("/").some((seg) => seg === "..")) {
    return { warning: `path traversal "${trimmed}" ignored` };
  }
  const normalized = path.posix.normalize(trimTrailingSlashes(posix));
  // `normalize` maps "" / "." / "./" to "." — the project root is never a docs
  // directory (it would make the archive scope, and its prune boundary, the
  // whole project).
  if (normalized.length === 0 || normalized === ".") {
    return { warning: `path "${trimmed}" resolves to the project root and is ignored` };
  }
  return { value: normalized };
}

// ─── Precedence resolution ──────────────────────────────────────────────────

/**
 * Resolves ONE `docs.stageDirs.<stage>` entry to its usable override value.
 *
 * Returns `undefined` when the entry is absent, invalid, or boilerplate — the
 * three cases in which the stage directory must fall through to the resolved /
 * built-in directory.
 *
 * 222 review issue 1: a value EQUAL to the built-in default
 * (`DEFAULT_STAGE_DOC_DIRS[stage]`) is BOILERPLATE — it is what the shipped
 * template used to pin (`review: "docs/design"`, `fix: "docs/review"`, …).
 * Treating it as a real derivation made an upgraded project (legacy six-key
 * `stageDirs`, no `docs.*Dir` key) derive `reviewDir = docs/design` from the
 * `review` key, which broke review-report discovery, `fix` start evidence,
 * verify narrowing and the doc menu at once. Skipping boilerplate keeps the
 * "installed projects are unaffected" invariant and also silences the
 * misleading `disagree` warning they used to emit on every startup.
 *
 * The comparison runs on the NORMALIZED value, so `"docs/design/"` /
 * `"docs\\design"` count as boilerplate too (no phantom "custom" directory that
 * only differs by a separator).
 *
 * 222 review issue 2: this is the SINGLE boilerplate predicate — the derivation
 * layer ({@link deriveDocsDirs} / {@link docsDirsOf}), the doc-menu layer
 * (`resolveStageDocDir`) and the archive layer (`deriveArchiveDirs`) all go
 * through it, so the same `stageDirs` block cannot mean three different things.
 */
export function resolveStageDirOverride(
  stage: PipelineStage,
  raw: unknown,
): { value?: string; warning?: string } {
  const parsed = normalizeDocsDir(raw);
  if (!parsed.value) return { warning: parsed.warning };
  if (parsed.value === DEFAULT_STAGE_DOC_DIRS[stage]) return {};
  return { value: parsed.value };
}

/**
 * First VALID, NON-BOILERPLATE configured stage directory among `keys`
 * (order = priority). See {@link resolveStageDirOverride} for both rules.
 */
function pickStageDir(
  stageDirs: Partial<Record<PipelineStage, string>> | undefined,
  keys: readonly PipelineStage[],
  warnings: string[],
  label: string,
): string | undefined {
  const values: string[] = [];
  for (const key of keys) {
    const raw = stageDirs?.[key];
    if (raw === undefined) continue;
    // R1Q4-A symmetry: derived values are validated exactly like explicit keys,
    // so an absolute / traversal stageDirs entry never becomes a write-scope
    // prefix or a read-only glob.
    const parsed = resolveStageDirOverride(key, raw);
    if (parsed.warning !== undefined) {
      warnings.push(`docs.stageDirs.${key}: ${parsed.warning}; ignored for ${label}`);
      continue;
    }
    if (parsed.value === undefined) continue; // boilerplate — not a derivation input
    values.push(parsed.value);
  }
  const distinct = [...new Set(values)];
  if (distinct.length > 1) {
    warnings.push(
      `docs.stageDirs disagree for ${label} (${distinct.join(" | ")}); using "${distinct[0]}"`,
    );
  }
  return distinct[0];
}

/**
 * Resolve the three docs directories from RAW config (single source of
 * precedence: explicit key → directory derived from `docs.stageDirs` → default).
 *
 * Diagnostics contract (222 review issue 6 — read this before moving any
 * warning): this function is the single warning outlet of the IN-MEMORY path
 * only. A `resolvePipelineConfig` call with a hand-built `PipelineJsonConfig`
 * never passes through `parseDocsConfig`, so the invalid-value diagnostic can
 * only be produced here.
 *
 * The ON-DISK path (`loadJsonConfig` → `parseDocsConfig`) is different: the
 * parser drops an invalid `docs.<x>Dir` value before this function runs and
 * emits its own warning at that point. A dropped value never reaches `read()`
 * below, so the two paths never double-warn — and neither of them may be
 * removed on the assumption that the other one covers it.
 *
 * `configured` reports whether any explicit `docs.<x>Dir` key was supplied
 * (used to decide whether the resolved block is attached to `PipelineConfig`).
 */
export function deriveDocsDirs(
  docs?: DocsJsonConfig,
  stageDirs?: Partial<Record<PipelineStage, string>>,
): { dirs: DocsDirs; configured: boolean; warnings: string[] } {
  const warnings: string[] = [];
  const read = (key: keyof DocsDirs, raw: unknown, fallback: string): string => {
    if (raw === undefined) return fallback;
    const parsed = normalizeDocsDir(raw);
    if (!parsed.value) {
      warnings.push(`docs.${key}: ${parsed.warning}; using "${fallback}"`);
      return fallback;
    }
    return parsed.value;
  };

  const derivedDesign = pickStageDir(stageDirs, ["plan", "develop"], warnings, "design");
  const derivedReview = pickStageDir(stageDirs, ["review", "fix"], warnings, "review");
  const designDir = read("designDir", docs?.designDir, derivedDesign ?? DEFAULT_DESIGN_DIR);
  const reviewDir = read("reviewDir", docs?.reviewDir, derivedReview ?? DEFAULT_REVIEW_DIR);
  const jobsDir = read("jobsDir", docs?.jobsDir, DEFAULT_JOBS_DIR);

  if (docs?.designDir !== undefined && derivedDesign && derivedDesign !== designDir) {
    warnings.push(
      `docs.designDir "${designDir}" overrides the directory derived from docs.stageDirs ("${derivedDesign}") ` +
        `for deliverables and, unless docs.stageDirs.<stage> is a NON-DEFAULT custom value, for the doc menu`,
    );
  }
  if (docs?.reviewDir !== undefined && derivedReview && derivedReview !== reviewDir) {
    warnings.push(
      `docs.reviewDir "${reviewDir}" overrides the directory derived from docs.stageDirs ("${derivedReview}") ` +
        `for review reports and, unless docs.stageDirs.<stage> is a NON-DEFAULT custom value, for the doc menu`,
    );
  }

  return {
    dirs: { designDir, reviewDir, jobsDir },
    configured:
      docs?.designDir !== undefined
      || docs?.reviewDir !== undefined
      || docs?.jobsDir !== undefined,
    warnings,
  };
}

/**
 * Runtime entry point (no warnings, no I/O): the resolved directories for an
 * already-resolved config. Explicit `docsDirs` entries win over `docsStageDirs`
 * derivation, which in turn wins over the built-in defaults.
 */
export function docsDirsOf(
  config: Pick<PipelineConfig, "docsDirs" | "docsStageDirs">,
): DocsDirs {
  const configured = config.docsDirs;
  return {
    designDir:
      configured?.designDir
      ?? pickStageDir(config.docsStageDirs, ["plan", "develop"], [], "design")
      ?? DEFAULT_DESIGN_DIR,
    reviewDir:
      configured?.reviewDir
      ?? pickStageDir(config.docsStageDirs, ["review", "fix"], [], "review")
      ?? DEFAULT_REVIEW_DIR,
    jobsDir: configured?.jobsDir ?? DEFAULT_JOBS_DIR,
  };
}

/** Default directories — the single source for callers without a config. */
export const DEFAULT_DOCS_DIRS: DocsDirs = {
  designDir: DEFAULT_DESIGN_DIR,
  reviewDir: DEFAULT_REVIEW_DIR,
  jobsDir: DEFAULT_JOBS_DIR,
};

// ─── Derived write scope ────────────────────────────────────────────────────

/** One stage's write-scope default (mirrors the `STAGE_TYPE_TOOL_DEFAULTS` shape). */
export interface StageToolDefaults {
  allowedWritePaths: string[];
  allowedReadOnlyPaths?: string[];
}

/**
 * Stage write-scope defaults derived from the resolved directories.
 *
 * 235 D5: the read-only stages (clarify / plan / design-review / review) are
 * no longer docs-whitelist stages — their default is `allowedWritePaths:
 * [ALLOWED_WRITE_ALL]` (the whole project) minus a CODE write-deny set
 * (`allowedReadOnlyPaths: [...DEFAULT_CODE_WRITE_DENY]`, replaceable as a
 * WHOLE by an explicit `stages.<stage>.allowedReadOnlyPaths`). The append-style
 * design/review directory grants are INERT for these stages; `develop` / `fix`
 * keep the fully open write scope and the plan-document read-only glob of the
 * configured design directory.
 */
export function buildStageTypeToolDefaults(dirs: DocsDirs): Record<string, StageToolDefaults> {
  const planGlob = buildPlanDocGlob(dirs.designDir);
  return {
    clarify: { allowedWritePaths: [ALLOWED_WRITE_ALL], allowedReadOnlyPaths: [...DEFAULT_CODE_WRITE_DENY] },
    plan: { allowedWritePaths: [ALLOWED_WRITE_ALL], allowedReadOnlyPaths: [...DEFAULT_CODE_WRITE_DENY] },
    "design-review": { allowedWritePaths: [ALLOWED_WRITE_ALL], allowedReadOnlyPaths: [...DEFAULT_CODE_WRITE_DENY] },
    develop: { allowedWritePaths: [ALLOWED_WRITE_ALL], allowedReadOnlyPaths: [planGlob] },
    review: { allowedWritePaths: [ALLOWED_WRITE_ALL], allowedReadOnlyPaths: [...DEFAULT_CODE_WRITE_DENY] },
    fix: { allowedWritePaths: [ALLOWED_WRITE_ALL], allowedReadOnlyPaths: [planGlob] },
  };
}

// ─── Template token rendering ───────────────────────────────────────────────

/**
 * 222 Phase 5: replace the docs-path tokens with the resolved directories.
 *
 * Used both at install time (template copy / managed block / drift expectation
 * / conflict-check prompt) and at runtime (YAML deliverables, generated verify
 * content). Unknown tokens are left untouched.
 */
export function renderDocsPathTokens(text: string, dirs: DocsDirs): string {
  return text
    .replaceAll("{designDir}", dirs.designDir)
    .replaceAll("{reviewDir}", dirs.reviewDir)
    .replaceAll("{jobsDir}", dirs.jobsDir);
}