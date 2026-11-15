/**
 * @module auto-pipeline/review-round-derivation
 * 233 Phase 0: the SINGLE derivation point for the inherited design-review
 * round budget (D12/D14).
 *
 * Facts:
 * - The sidecar counter is rebuilt to 0 by `rebuildJobState`, so the on-disk
 *   review reports are the only unfalsifiable floor for "how many rounds this
 *   document already consumed" (F3).
 * - Both consumers — the start/resume budget stamp and the restart preflight —
 *   MUST call `deriveInheritedReviewRounds`; a second `max(...)` copy is
 *   forbidden (requirement round 4 L511).
 */

import type { PipelineConfig } from "../../types";
import { collectExistingReviewRounds } from "../design-review/entry";
import * as path from "node:path";

/**
 * Scan the plan document's directory for existing design-review reports and
 * return their round numbers. Relative plan paths are resolved against the
 * config's projectRoot; an unreadable scan yields `[]` (same fallback
 * semantics as `collectExistingReviewRounds`).
 */
export function collectDiskReviewRounds(config: PipelineConfig, planDoc: string): number[] {
  const absolute = path.isAbsolute(planDoc) ? planDoc : path.join(config.projectRoot, planDoc);
  try {
    return collectExistingReviewRounds(absolute);
  } catch {
    return [];
  }
}

/**
 * `max(sidecarCounter ?? 0, max(diskRounds) ?? 0)` — MONOTONIC by
 * construction: the result is never below either input (D12).
 */
export function deriveInheritedReviewRounds(input: {
  sidecarCounter?: number;
  diskRounds: number[];
}): number {
  const diskMax = input.diskRounds.length > 0 ? Math.max(...input.diskRounds) : 0;
  return Math.max(input.sidecarCounter ?? 0, diskMax);
}

/**
 * Pure budget-exhaustion predicate, shared verbatim by the runtime check
 * (`isDesignReviewRoundBudgetExhausted`) and the restart preflight (D14):
 * `maxRounds` missing or `<= 0` ⇒ budget not configured ⇒ never exhausted.
 */
export function isReviewBudgetExhausted(rounds: number, maxRounds: number | undefined): boolean {
  if (maxRounds === undefined || maxRounds <= 0) return false;
  return rounds >= maxRounds;
}
