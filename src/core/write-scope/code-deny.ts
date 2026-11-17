/**
 * @module write-scope/code-deny
 * 235 D5 (I9 single-predicate): the ONE "code write-deny" resolver + matcher
 * shared by the write policy, the tool guard and the verifier.
 *
 * A stage's code-deny set is its configured `allowedReadOnlyPaths` (the
 * read-only stages' narrowing list); an explicit configuration REPLACES the
 * built-in default (`DEFAULT_CODE_WRITE_DENY`) — there is no merging. The
 * matcher reuses the existing `isPathReadOnly` glob/prefix semantics and
 * returns the FIRST matched ORIGINAL entry so refusal copy can name the
 * configured source verbatim.
 */

import type { PipelineStage } from "../../types";
import { DEFAULT_CODE_WRITE_DENY } from "../../constants";
import { isPathReadOnly } from "../../utils/protect";

/** Loose config shape accepted by the resolver (stage defaults may be partial). */
type StageConfigSource = { stages?: Partial<Record<PipelineStage, { allowedReadOnlyPaths?: string[] }>> };

/**
 * Resolved code write-deny prefixes for ONE stage (never null).
 * The stage's own `allowedReadOnlyPaths` wins; absence falls back to the
 * built-in `DEFAULT_CODE_WRITE_DENY` (["src/", "scripts/"]).
 */
export function resolveStageCodeDeny(
  config: StageConfigSource,
  stage: PipelineStage,
): string[] {
  const stageConfig = config.stages?.[stage];
  const configured = stageConfig?.allowedReadOnlyPaths;
  if (configured !== undefined) return [...configured];
  return [...DEFAULT_CODE_WRITE_DENY];
}

/**
 * The FIRST configured prefix that contains `relPath` (matching
 * `isPathReadOnly` glob/directory-prefix semantics), or null. Pure, no I/O.
 */
export function matchCodeDeny(
  relPath: string,
  codeDeny: readonly string[],
): string | null {
  if (!codeDeny || codeDeny.length === 0) return null;
  for (const entry of codeDeny) {
    if (isPathReadOnly(relPath, [entry])) return entry;
  }
  return null;
}
