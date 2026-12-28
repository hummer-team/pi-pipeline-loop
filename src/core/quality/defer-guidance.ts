/**
 * @module core/quality/defer-guidance
 * 267: user-deferred quality gate copy and failure-set predicate used by the
 * environmental-only branch of verify-advance.
 */

/** Guidance shown when the quality gate is deferred by the user. */
export const QUALITY_DEFER_GUIDANCE =
  "Quality gate deferred by user. It will prompt again after the next settle; no verify attempts consumed.";

/**
 * True when every failure in the set is a quality-gate failure. Only density
 * of quality failures qualifies; mixed or non-quality failure sets keep the
 * ordinary environmental guidance.
 */
export function isQualityDeferFailureSet(
  failures: ReadonlyArray<{ ruleType: string }>,
): boolean {
  return failures.length > 0 && failures.every((f) => f.ruleType === "quality");
}
