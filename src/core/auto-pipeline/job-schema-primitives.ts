/**
 * @module auto-pipeline/job-schema-primitives
 * 232 Phase 5: the parser PRIMITIVES of `job-schema.ts`, extracted verbatim
 * (implementation byte-identical, only `export` added) so a second schema
 * module (`job-hard-stop.ts`) can share them without pushing `job-schema.ts`
 * past the 1000-line red line.
 */

/** Error text used for keys not supported in this version. */
export const NOT_SUPPORTED_SUFFIX = "— not supported in this version";

/** Error text used for keys removed by 220 (never silently ignored). */
export const REMOVED_KEY_SUFFIX = "— removed in this version";

export function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function asNonNegativeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function applyEnumError(
  errors: string[],
  key: string,
  validLabel: string,
  fallback?: string,
): void {
  errors.push(
    `"${key}" is not a supported value (${validLabel})${fallback ? ` ${fallback}` : ""} ${NOT_SUPPORTED_SUFFIX}`,
  );
}

/**
 * Reject keys this schema does not implement.
 *
 * The allowlist (not a blocklist) is what makes a 219-era key an error instead
 * of a silent no-op: any key outside `allowed` names itself in the message.
 */
export function rejectUnknownKeys(
  section: Record<string, unknown>,
  allowed: readonly string[],
  prefix: string,
  errors: string[],
): void {
  const allow = new Set(allowed);
  for (const key of Object.keys(section)) {
    if (allow.has(key)) continue;
    errors.push(`"${prefix}${key}" is not a supported job key ${REMOVED_KEY_SUFFIX}`);
  }
}
