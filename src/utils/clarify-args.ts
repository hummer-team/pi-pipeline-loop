/**
 * @module clarify-args
 * Pure-function derivation of clarify-stage forward arguments from requirement document text.
 *
 * Phase 3 (171) Q3-A: when the user runs /pipeline-start without explicit forward args,
 * the plugin derives what to pass to the clarify subagent based on the document's
 * clarification round state.
 *
 * Phase 2 (176, R1Q1B "declaration is behavior"): the round-heading, answer-field
 * and model-confirmation patterns are supplied by the caller as runtime contract
 * anchors loaded from the deployed verify.md (`loadVerifyContractAnchors`). No
 * code-side regex source remains.
 *
 * Derivation rules (in order):
 * 1. No round headings found → "1" (fresh start, first round)
 * 2. Latest round has no answer markers → "await-answer" (do not auto-spawn, just notify)
 * 3. Latest round has answer but no confirmation marker → "full-und?" (trigger confirmation)
 * 4. Latest round has confirmation marker → "confirmed" (do not spawn, notify complete)
 */

import type { VerifyContractAnchors, VerifyContractPatternSet } from "./contract-loader";
import { splitRoundSections } from "./round-sections";
import { escapeRegExp } from "./regex-utils";

/** Result of the clarify forward args derivation. */
export type ClarifyForwardResult =
  | { kind: "fresh"; args: "1" }
  | { kind: "await-answer"; round: number }
  | { kind: "full-und?"; round: number }
  | { kind: "confirmed"; round: number };

/**
 * Compiles a round-heading anchor into a global+multiline regex.
 * Returns null when the anchor is missing or the patterns are invalid.
 */
function compileRoundHeading(anchor: VerifyContractPatternSet | undefined): RegExp | null {
  if (!anchor || anchor.patterns.length === 0) return null;
  try {
    return new RegExp(anchor.patterns.join("|"), "gm");
  } catch {
    return null;
  }
}

/**
 * Tests a pattern-set anchor against `text`, honoring its combination mode.
 * Invalid individual patterns count as non-matches.
 */
function anchorMatches(anchor: VerifyContractPatternSet | undefined, text: string): boolean {
  if (!anchor || anchor.patterns.length === 0) return false;
  const results = anchor.patterns.map((pattern) => {
    try {
      return new RegExp(pattern, "m").test(text);
    } catch {
      return false;
    }
  });
  return anchor.mode === "and" ? results.every(Boolean) : results.some(Boolean);
}

/**
 * Derives the clarify forward arguments from the requirement document text.
 *
 * @param docText - Full text content of the requirement document
 * @param anchors - Runtime contract anchors loaded from the deployed verify.md.
 *   When `roundHeading` is unavailable the derivation falls back to "fresh"
 *   (callers are expected to have already surfaced a fail-open notification).
 * @returns ClarifyForwardResult indicating what to forward
 */
export function deriveClarifyForwardArgs(
  docText: string,
  anchors?: VerifyContractAnchors,
): ClarifyForwardResult {
  const roundRe = compileRoundHeading(anchors?.roundHeading);
  if (!roundRe) {
    // No round-heading anchor → neutral fresh start (fail-open).
    return { kind: "fresh", args: "1" };
  }

  const sections = splitRoundSections(docText, roundRe);
  if (sections.length === 0) {
    return { kind: "fresh", args: "1" };
  }

  // Latest round = highest round number (last occurrence wins on ties).
  let latest = sections[0];
  for (const section of sections) {
    if (section.round >= latest.round) latest = section;
  }
  const roundBlock = latest.text;

  // Confirmation marker in the latest round block (bilingual, model confirmation heading).
  if (anchorMatches(anchors?.modelConfirm, roundBlock)) {
    return { kind: "confirmed", round: latest.round };
  }

  // Answer markers in the latest round block (bilingual).
  if (!anchorMatches(anchors?.answerField, roundBlock)) {
    return { kind: "await-answer", round: latest.round };
  }

  // Has answer but no confirmation → trigger full-und?
  return { kind: "full-und?", round: latest.round };
}

/** Result of the clarify two-state title/description derivation. */
export interface ClarifyDescription {
  /** Subagent description/title (plugin contract, never model free-form). */
  description: string;
  /** Which state produced the description. */
  argsSource: "user" | "derived";
}

/**
 * Phase 4 / 177 (D7): Two-state clarify description.
 *
 * - verbatim: the user's current-round args (`lastClarifyTurnArgs`, persisted by
 *   prompt-injector) win and are carried into the title verbatim.
 * - derived: no verbatim args → document-state round derivation, title carries
 *   only the file (no misleading round/args suffix).
 *
 * Shared by the plugin-owned takeover spawn (all stages use the same function).
 *
 * @param file - Requirement document path
 * @param lastClarifyTurnArgs - Persisted current-round args, if any
 * @returns Description + source
 */
export function resolveClarifyDescription(
  file: string,
  lastClarifyTurnArgs?: string,
): ClarifyDescription {
  const verbatim = lastClarifyTurnArgs?.trim();
  if (verbatim) {
    return { description: `Clarify: ${file} ${verbatim}`.trim(), argsSource: "user" };
  }
  return { description: `Clarify: ${file}`, argsSource: "derived" };
}

/**
 * Phase 1 / 179 (G2 layer ①) + CR-1-2 single source: Parses a "bare" pipeline
 * turn — a user message that starts with the bound requirement document path
 * followed by a round argument, but lacks the `@agent` prefix the static
 * signatures require — and returns the captured round args token.
 *
 * This covers the `agentMentions:"model"` deployment where pi-subagents rewrites
 * the @mention and the on-disk user message degrades to bare text.
 *
 * Examples (requirementDoc = "docs/design/x.md"):
 *   "docs/design/x.md 2 答"      → "2 答"
 *   "docs/design/x.md full-und?" → "full-und?"
 *   "docs/design/x.md 1"         → "1"
 *   "docs/design/other.md 2 答"  → null (different doc — no false hit)
 *
 * Returns null when requirementDoc is unbound, preserving the existing
 * fail-open-to-non-pipeline behavior.
 *
 * @param message - The last user message text
 * @param requirementDoc - The bound requirement document path (if any)
 * @param relaxTail - 226 Phase 3: TRUE for AUTO jobs only (`!!meta.autoJob`).
 *   The plugin appends an instruction + `Pipeline: <id>` suffix after its own
 *   dispatch args, so a trailing suffix must not demote its own turn to
 *   ordinary chat. The STRICT branch stays byte-identical for humans.
 * @param pipelineId - 264 Phase 0: the bound pipeline id. When supplied, the
 *   STRICT branch first strips an EXACT ` Pipeline: <pipelineId>` tail (single
 *   space, exact id — no prose, no other id) so the plugin recognises its own
 *   first-round dispatch prompt. Without it the strict path is byte-identical
 *   to the historical regex; the relaxed branch is untouched.
 * @returns The captured round args token (trimmed), or null when not a turn
 */
export function parseBarePipelineTurn(
  message: string,
  requirementDoc: string | undefined,
  relaxTail: boolean,
  pipelineId?: string,
): string | null {
  if (!requirementDoc) return null;
  const doc = escapeRegExp(requirementDoc);
  // strict: the historical source, byte-identical (human behaviour must not move).
  if (!relaxTail) {
    let text = message;
    if (pipelineId) {
      const suffix = ` Pipeline: ${pipelineId}`;
      if (text.endsWith(suffix)) text = text.slice(0, -suffix.length).trimEnd();
    }
    const match = new RegExp(`^${doc}\\s*(\\d+\\s*答|full-und\\?|\\d+$)`).exec(text);
    return match ? match[1].trim() : null;
  }
  // relaxed (auto only): the self-dispatched prompt carries a trailing
  // instruction + `Pipeline: <id>` marker after the args.
  const match = new RegExp(`^${doc}\\s*(\\d+\\s*答|full-und\\?|\\d+)(?=\\s|$)`).exec(message);
  return match ? match[1].trim() : null;
}

/**
 * Phase 1 / 179 (G2 layer ①): Detects a "bare" pipeline turn — a user message
 * that starts with the bound requirement document path followed by a round
 * argument, but lacks the `@agent` prefix the static signatures require.
 *
 * Boolean form of {@link parseBarePipelineTurn}: the strict / relaxed
 * recognition rule lives in that single parser so the predicate and the
 * captured args can never drift apart (CR-1-2).
 *
 * Returns false when requirementDoc is unbound, preserving the existing
 * fail-open-to-non-pipeline behavior.
 */
export function isBarePipelineTurn(
  message: string,
  requirementDoc: string | undefined,
  relaxTail: boolean,
  pipelineId?: string,
): boolean {
  return parseBarePipelineTurn(message, requirementDoc, relaxTail, pipelineId) !== null;
}

/** A parsed mention-form clarify turn: the referenced document token + raw args. */
export interface ClarifyMentionTurn {
  /** Document token following the @agent mention. */
  doc: string;
  /** Raw args substring following the document token (trimmed). */
  args: string;
}

/**
 * 264 Phase 2 (DR-1-1): single-source parser for the mention form
 * `@<agent> <doc> <args...>`. Shared by `parseClarifyTurnArgs`, the manual
 * clarify trigger and the misrouted-turn warning so the `@agent <doc>`
 * doc-token rule can never drift into a second regex.
 *
 * @param message - Last user message text
 * @param agentName - Resolved clarify agent mention (null disables parsing)
 * @returns The document token + args, or undefined when the mention is incomplete
 */
export function parseClarifyMention(
  message: string,
  agentName: string | null,
): ClarifyMentionTurn | undefined {
  if (!agentName || !message) return undefined;
  const escaped = escapeRegExp(agentName);
  const match = new RegExp(`@${escaped}\\s+(\\S+)\\s+(.+)$`, "m").exec(message);
  const doc = match?.[1];
  const args = match?.[2]?.trim();
  return doc && args ? { doc, args } : undefined;
}

/**
 * 264 Phase 2: extracts the LEADING round token from mention args
 * (`<n> 答` / `full-und?` / `<n>`), dropping trailing prose. Single source
 * shared by the manual clarify trigger and the misrouted-turn warning.
 *
 * @param args - Raw args substring after the document token
 * @returns The leading round token (trimmed), or undefined when not round args
 */
export function parseClarifyRoundArgs(args: string): string | undefined {
  const roundMatch = /^(\d+\s*答|full-und\?|\d+)/.exec(args.trim());
  return roundMatch ? roundMatch[1]?.trim() : undefined;
}

/**
 * Phase 4 / 177 (D7③): Extracts the current-round clarify args from a user
 * message of the form `@<agent> <file> <args...>`.
 *
 * @param message - Last user message text
 * @param agentName - Resolved clarify agent mention (null disables parsing)
 * @returns The args substring, or undefined when the message does not match
 */
export function parseClarifyTurnArgs(message: string, agentName: string | null): string | undefined {
  return parseClarifyMention(message, agentName)?.args;
}
