/**
 * @module pipeline-start-signal
 * 263 Phase 1 (G2 / R2-Q2-A / R2-Q3-A): clarify signal input layer for the
 * `/pipeline-start` doc-candidate menu.
 *
 * - `normalizeMenuSignal`: PURE validation/normalization — the ONLY place the
 *   `N Answer` alias is accepted (case-insensitive, N>=1) and rewritten to the
 *   canonical `N 答` before it enters the existing passthrough chain. Downstream
 *   parsers (`parseClarifyRoundArgs` / `parseBarePipelineTurn`), the skill
 *   contract and the audit fields stay untouched (R2-Q3-A).
 * - `promptClarifySignal`: dialog loop (empty = derive, Esc = cancel, invalid =
 *   retry, no input fn / input error = unavailable degradation).
 *
 * Wiring lives in `pipeline-start.ts` (integration point A, clarify-only); this
 * module is intentionally dependency-light: the `DocMenuCtx` import is
 * type-only (erased at compile time, no runtime cycle with pipeline-start).
 */

import type { DocMenuCtx } from "./pipeline-start";
import type { createPipelineUI } from "../core/pipeline-ui";
import { parseClarifyRoundArgs } from "../utils/clarify-args";
import { safeWriteAuditLog } from "../utils/auditLog";

/** Outcome of one menu signal prompt; single audit event vocabulary. */
export type MenuSignalOutcome = "user" | "default" | "cancelled" | "unavailable";

/** Result of validating + normalizing one raw user input from the menu. */
export type MenuSignalValidation =
  | { ok: true; args: string; normalizedFrom?: string }
  | { ok: false; reason: string };

/** Prompt wording: dual semantics (Q3-A + R2-Q1-A) + N Answer alias (R2-Q3-A). */
const SIGNAL_INPUT_MESSAGE =
  "Enter round/signal (N | N 答 | N Answer | full-und?). Empty = round 1 for a fresh doc; an in-progress doc auto-derives its current signal. Esc cancels.";

/** Degraded-continue notice when no usable input dialog exists. */
const SIGNAL_UNAVAILABLE_MESSAGE =
  "Signal input unavailable in this session; deriving from document state.";

/** Alias shape: `N Answer` with a word boundary so `2 Answers` is prose, not an alias. */
const ANSWER_ALIAS_RE = /^(\d+)\s+answer(?=\s|$)/i;

/** Leading numeric round in a canonical token (`N` or `N 答`). */
const LEADING_ROUND_NUMBER_RE = /^(\d+)/;

/**
 * Validates and normalizes one raw menu signal input.
 *
 * Order (plan Phase 1): trim → `N Answer` alias rewrite → leading-token
 * admission via the shared `parseClarifyRoundArgs` (single source, no second
 * regex) → N>=1 check → canonical string passthrough (trailing prose kept,
 * byte-compatible with the CLI forwardArgs contract).
 *
 * Known boundary (DR-1-3, option 1): spellings that pass leading-token
 * admission but do not hit the alias pattern (e.g. `2Answer`, `2 Answer.`,
 * `2 Answers`) are ACCEPTED and passed through verbatim, mirroring the CLI
 * semantics; they are not normalized.
 *
 * @param raw - Raw dialog input
 * @returns Canonical args on success, or an English rejection reason
 */
export function normalizeMenuSignal(raw: string): MenuSignalValidation {
  const trimmed = raw.trim();
  const aliasMatch = ANSWER_ALIAS_RE.exec(trimmed);
  let normalized = trimmed;
  let normalizedFrom: string | undefined;
  if (aliasMatch) {
    normalizedFrom = aliasMatch[0];
    normalized = `${aliasMatch[1]} 答${trimmed.slice(aliasMatch[0].length)}`;
  }
  const token = parseClarifyRoundArgs(normalized);
  if (token === undefined) {
    return {
      ok: false,
      reason: `Invalid round/signal "${trimmed}". Enter N, N 答, N Answer, or full-und?.`,
    };
  }
  const numeric = LEADING_ROUND_NUMBER_RE.exec(token);
  if (numeric && Number(numeric[1]) < 1) {
    return { ok: false, reason: `Round number must be >= 1 (got "${trimmed}").` };
  }
  return normalizedFrom !== undefined
    ? { ok: true, args: normalized, normalizedFrom }
    : { ok: true, args: normalized };
}

/**
 * Writes the single `pipeline_start_menu_signal` audit event (English).
 * `error` is only present on the degraded input-error branch and raises the
 * audit level to `error` (code_spec §3: catch blocks must log at error level).
 */
async function auditMenuSignal(
  doc: string,
  outcome: MenuSignalOutcome,
  extra?: { signal?: string; normalizedFrom?: string; error?: string },
): Promise<void> {
  await safeWriteAuditLog(
    "pipeline_start_menu_signal",
    {
      requirementDoc: doc,
      stage: "clarify",
      outcome,
      ...(extra?.signal !== undefined ? { signal: extra.signal } : {}),
      ...(extra?.normalizedFrom !== undefined ? { normalizedFrom: extra.normalizedFrom } : {}),
      ...(extra?.error !== undefined ? { error: extra.error } : {}),
    },
    extra?.error !== undefined ? "error" : "info",
  );
}

/** Neutral selected-document statement (DR-1-1: no "Clarify start" assertion). */
function userSignalNotice(doc: string, args: string, normalizedFrom?: string): string {
  const base = `Selected ${doc} — signal "${args}" (user input).`;
  return normalizedFrom !== undefined ? `${base} Normalized from "${normalizedFrom}".` : base;
}

/** Neutral default-semantics statement (dual meaning + explicit default 1). */
function defaultSignalNotice(doc: string): string {
  return `Selected ${doc} — no signal entered; a fresh doc defaults to round 1, an in-progress doc derives its current signal.`;
}

/**
 * Prompt loop for the clarify signal after a document was selected from the
 * menu (all three menu exits converge here via the wiring).
 *
 * @param ctx - Host context carrying the optional `ui.input` dialog
 * @param ui - PipelineUI instance for gated notifications
 * @param doc - Selected requirement document path (project-relative)
 * @returns `null` = cancelled (abort start); `""` = derive from document state;
 *   non-empty = normalized user args (passthrough)
 */
export async function promptClarifySignal(
  ctx: DocMenuCtx | undefined,
  ui: ReturnType<typeof createPipelineUI>,
  doc: string,
): Promise<string | null> {
  const uiCtx = ctx?.ui;
  if (!uiCtx || typeof uiCtx.input !== "function") {
    ui.notify(ctx, SIGNAL_UNAVAILABLE_MESSAGE);
    await auditMenuSignal(doc, "unavailable");
    return "";
  }
  for (;;) {
    let raw: string | undefined;
    try {
      raw = await uiCtx.input(SIGNAL_INPUT_MESSAGE);
    } catch (error) {
      // DR-1-2: a throwing dialog degrades exactly like a missing input fn.
      const message = error instanceof Error ? error.message : String(error);
      ui.notify(ctx, SIGNAL_UNAVAILABLE_MESSAGE);
      await auditMenuSignal(doc, "unavailable", { error: message });
      return "";
    }
    if (raw === undefined) {
      await auditMenuSignal(doc, "cancelled");
      return null;
    }
    if (raw.trim().length === 0) {
      ui.notify(ctx, defaultSignalNotice(doc));
      await auditMenuSignal(doc, "default");
      return "";
    }
    const validated = normalizeMenuSignal(raw);
    if (!validated.ok) {
      ui.notify(ctx, validated.reason);
      continue; // re-prompt until valid or Esc (no attempt cap by design)
    }
    ui.notify(ctx, userSignalNotice(doc, validated.args, validated.normalizedFrom));
    await auditMenuSignal(doc, "user", {
      signal: validated.args,
      ...(validated.normalizedFrom !== undefined ? { normalizedFrom: validated.normalizedFrom } : {}),
    });
    return validated.args;
  }
}
