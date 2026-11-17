/**
 * @module write-scope/refusal-copy
 * 235 D8 (I1 single source): the ONE module for write-scope refusal/waiting
 * copy. Zero dependencies and pure — `entry-result.ts` / `write-policy.ts` /
 * `tool-guard.ts` can all import it without introducing a cycle.
 *
 * Render order of `formatWriteRefusal` (fixed):
 *   1. `summary`
 *   2. `Allowed now: <allowed>` (when provided)
 *   3. `Denied by <deniedSource>: <denied>` (when provided)
 *   4. `Same target already refused N time(s) in this bucket — change the
 *      target; repeating it will NOT unblock the pipeline.` (priorRejections >= 1;
 *      it deliberately does NOT promise a circuit breaker — after 235 D6 the
 *      write-domain buckets notify instead of freezing)
 *   5. `Next step: <nextStep>`
 */

export interface WriteRefusalInput {
  /** First line, e.g. `FORBIDDEN: 'src/x.ts' is in read-only paths for 'plan' stage.` */
  summary: string;
  /** What IS writable right now (already-rendered domain text, optional). */
  allowed?: string;
  /** Configured deny source name, e.g. `allowedReadOnlyPaths`. */
  deniedSource?: string;
  /** Hit entries (project-relative prefixes/globs). */
  denied?: readonly string[];
  /** Same-bucket rejection count BEFORE this one (throttle hint). */
  priorRejections?: number;
  /** One concrete legal next move. */
  nextStep: string;
}

/**
 * Render a refusal with the fixed D8 structure. Pure; joins lines with `\n`
 * so multi-line FORBIDDEN copy can be returned as-is by the guard.
 */
export function formatWriteRefusal(input: WriteRefusalInput): string {
  const lines: string[] = [input.summary];
  if (input.allowed !== undefined) lines.push(`Allowed now: ${input.allowed}`);
  if (input.deniedSource !== undefined && input.denied !== undefined && input.denied.length > 0) {
    lines.push(`Denied by ${input.deniedSource}: ${input.denied.join(", ")}`);
  }
  if ((input.priorRejections ?? 0) >= 1) {
    lines.push(
      `Same target already refused ${String(input.priorRejections)} time(s) in this bucket — change the target; repeating it will NOT unblock the pipeline.`,
    );
  }
  lines.push(`Next step: ${input.nextStep}`);
  return lines.join("\n");
}

export interface StageWriteDomainInput {
  /** Stage's configured write list; `[ALLOWED_WRITE_ALL]` means "everything". */
  allowedWritePaths?: readonly string[];
  /** Resolved code write-deny prefixes of this stage. */
  codeDeny: readonly string[];
  /** Whether the outside-root channel is open for scratch files. */
  outsideRootOpen?: boolean;
}

/** The full-write marker (`allowedWritePaths: ["**"]`). */
const WRITE_ALL = "**";

/**
 * 235 D8(a): the ACTUALLY-allowed domain, rendered from the SAME inputs
 * the guard enforces (no second source of truth). Pure.
 *
 * - `allowedWritePaths` contains `**` ⇒ "the project EXCEPT the code
 *   write-deny paths (<codeDeny>)"; `outsideRootOpen` appends the scratch
 *   note.
 * - otherwise ⇒ "only <allowedWritePaths>" (whitelist semantics; no code-deny
 *   tail).
 * - empty `codeDeny` ⇒ the code-deny clause is omitted entirely.
 */
export function formatStageWriteDomain(input: StageWriteDomainInput): string {
  const codeDeny = input.codeDeny ?? [];
  if (input.allowedWritePaths !== undefined && input.allowedWritePaths.includes(WRITE_ALL)) {
    if (codeDeny.length === 0) {
      return input.outsideRootOpen
        ? "the project; scratch files under the allowed outside roots (protect.allowOutsideRoot)"
        : "the project";
    }
    const deny = `the project EXCEPT the code write-deny paths (${codeDeny.join(", ")})`;
    return input.outsideRootOpen
      ? `${deny}; scratch files under the allowed outside roots (protect.allowOutsideRoot)`
      : deny;
  }
  if (input.allowedWritePaths === undefined || input.allowedWritePaths.length === 0) {
    return "nothing";
  }
  return `only ${input.allowedWritePaths.join(", ")}`;
}

// ─── 235 Phase 4/5: pending-reason next-step copy (DR-3-4 / D8) ──────────────

/**
 * 235 Phase 5 (D2/R3-1): the ONE "persist the revision" sentence. Both the
 * pending-reason lookup (`formatPendingMessage`) and the write-domain scoped
 * copy (`describeWriteScope` in design-review/write-policy.ts) render THIS
 * constant — one string, two channels (I1).
 */
export const PAUSED_NO_CHANGE_NEXT_STEP =
  "the last update left the plan unchanged — persist the revision (and its receipt) now; the next settle re-verifies the same operation";

/**
 * 235 DR-3-4 / D8: the ONE next-step copy per pending reason (tool result
 * channel). `reason` stays a machine token (audits and `reasonText` consumers
 * rely on it verbatim); the MESSAGE is what the model reads.
 */
export const PENDING_NEXT_STEP: Readonly<Record<string, string>> = Object.freeze({
  design_review_operation_live:
    "The update/review executor is still live — end your turn; verification runs automatically on its terminal writeback. Nothing is required from you now.",
  "no-change":
    "The last update left the plan unchanged. Its write domain is open — persist the revision (and its receipt) now; the next settle re-verifies the same operation.",
  "paused:no_actual_change": PAUSED_NO_CHANGE_NEXT_STEP,
});

/**
 * 235 DR-3-4: render the pending message from the lookup table, falling back
 * to the raw reason when the token is unknown (never worse than pre-235).
 */
export function formatPendingMessage(reason: string, fallback: string): string {
  return PENDING_NEXT_STEP[reason] ?? fallback;
}
