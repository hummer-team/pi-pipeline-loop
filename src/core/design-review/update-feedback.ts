/**
 * @module design-review/update-feedback
 * 234 Phase 1 (5-B, P1/Q5-B): UPDATE-domain CORRECTIVE feedback for an invalid
 * design-review update receipt.
 *
 * Why this exists: an update receipt that carries a `section:` declaration the
 * parser rejects (unclosed quote, unparseable bare title) used to surface as a
 * bare generic verify-failure line — the model was never told the legal
 * grammar, so every retry repeated the same defect. This module renders the
 * guidance from the TRUSTED narrowed context (persisted meta): the receipt
 * document is read from the context's own output binding, the `### Changes
 * Made` block is parsed with the SAME parser the verifier uses, and every
 * echoed line comes from that document — never reverse-inferred from failure
 * prose (E5).
 *
 * Pure renderer: no file writes, no meta writes, no dispatch, no budget
 * accounting. The caller (verify-advance) owns the retry budget/freeze/wake
 * policy. Mirrors `report-feedback.ts` (193 Phase 0) for the update domain.
 */

import type { PipelineStage, SessionMeta, VerifyFailureItem } from "../../types";
import { deriveDomainVerificationContext } from "./verification-context";
import {
  CHANGES_MADE_HEADING,
  contentLines,
  findSubBlock,
  findUpdateSections,
  parseChangesMadeLocations,
} from "./update-receipt";

/** ruleType the trusted auto-verifier attaches to design-review UPDATE defects. */
export const DESIGN_REVIEW_UPDATE_RULE_TYPE = "designReviewUpdate";

/** Rendered corrective guidance for one invalid design-review update receipt. */
export interface DesignReviewUpdateFeedback {
  receiptDoc: string;
  failures: string[];
  message: string;
}

/**
 * True when these failures are design-review UPDATE structure/format failures
 * for the CURRENT authoritative meta (trusted update context present).
 *
 * Orthogonal to the other corrective domains (mutual exclusivity contract):
 * - report domain: stage `design-review` + ruleType `designReviewReport`;
 * - update domain: stage `plan` + ruleType `designReviewUpdate` (this);
 * - plan-doc domain: stage `plan` + ruleTypes `requiredFile|requiredFiles|
 *   fileContentPattern` — a DIFFERENT rule set, so stage alone cannot
 *   disambiguate update vs plan-doc; the ruleType gate does.
 */
export function isDesignReviewUpdateFailure(input: {
  meta: SessionMeta;
  stageName: PipelineStage;
  failures: readonly Pick<VerifyFailureItem, "ruleType">[];
}): boolean {
  if (input.stageName !== "plan") return false;
  if (!input.failures.some((f) => f.ruleType === DESIGN_REVIEW_UPDATE_RULE_TYPE)) return false;
  const context = deriveDomainVerificationContext(input.meta);
  return context !== null && context.kind === "update";
}

/** Maximum line-level diagnostics echoed to the model (plan: "最多 3 条"). */
const MAX_LINE_DIAGNOSTICS = 3;

/**
 * Build the corrective feedback for an invalid design-review update receipt.
 *
 * Returns `null` when the failures are NOT an update-domain failure for the
 * current authoritative context, or when the receipt document cannot be read
 * (the caller then keeps its ordinary generic text).
 *
 * The receipt to echo is taken ONLY from the trusted context:
 * - standalone output → the pinned `output.receiptDoc`;
 * - legacy output     → the plan doc itself (the receipt is its embedded
 *   `## Design Review Update` section).
 * A fake path inside failure prose is never honoured (E5).
 */
export async function buildDesignReviewUpdateFeedback(opts: {
  meta: SessionMeta;
  stageName: PipelineStage;
  failures: readonly VerifyFailureItem[];
  readFile?: (p: string) => Promise<string | null>;
}): Promise<DesignReviewUpdateFeedback | null> {
  if (!isDesignReviewUpdateFailure(opts)) return null;
  const context = deriveDomainVerificationContext(opts.meta);
  if (!context || context.kind !== "update") return null;

  // Receipt location comes from the trusted output binding only.
  const receiptDoc =
    context.output.ok && context.output.kind === "standalone"
      ? context.output.receiptDoc
      : context.planDoc;
  const read = opts.readFile ?? defaultReadFile;
  const content = await read(receiptDoc);
  if (content === null) return null;

  const lines = content.split("\n");
  const sections = findUpdateSections(lines);
  const section = sections[0];
  const changesBlock = section ? findSubBlock(section.lines, CHANGES_MADE_HEADING) : undefined;
  const changeEntries = changesBlock ? contentLines(changesBlock.lines) : [];
  const parsed = parseChangesMadeLocations(changeEntries);

  const message = renderUpdateFeedback({
    receiptDoc,
    failures: opts.failures,
    hasChangesMade: changesBlock !== undefined,
    changeEntries,
    parsedSections: parsed.sections,
    diagnostics: parsed.diagnostics,
  });
  return { receiptDoc, failures: opts.failures.map((f) => f.detail), message };
}

/** Disk fallback used when the caller injects no reader (verify-advance). */
async function defaultReadFile(p: string): Promise<string | null> {
  try {
    const { readFile } = await import("node:fs/promises");
    return await readFile(p, "utf-8");
  } catch {
    // Unreadable receipt → the caller falls back to its ordinary text.
    return null;
  }
}

/** The exact `### Changes Made` grammar taught to the model (Phase + quoted + multi + unclosed). */
function changesMadeGrammar(): string[] {
  return [
    "### Changes Made — exact syntax",
    "",
    "- <issueId>: Phase <n> — <note>                                  (plan Phase sections)",
    '- <issueId>: section:"<exact `## <heading>` text>" — <note>       (non-Phase top-level sections; PREFER the quoted form — the only form that can declare ANY heading verbatim, incl. ASCII , ; | —)',
    "- one entry may declare SEVERAL locations: `- DR-2-1: Phase 3, section:\"前置实测（A，B）\"`",
    '- quotes: ASCII "…" or full-width “…” (same pair to open/close); an unclosed quote is an ERROR (section_quote_unclosed), never silently ignored',
    "- the bare form `section:<heading>` still works, but its title stops at ASCII , ; | — or line end (Chinese ，。 belong to the title)",
  ];
}

/** Render the five-section corrective message. */
function renderUpdateFeedback(input: {
  receiptDoc: string;
  failures: readonly VerifyFailureItem[];
  hasChangesMade: boolean;
  changeEntries: readonly string[];
  parsedSections: readonly string[];
  diagnostics: readonly {
    code: "section_quote_unclosed" | "section_title_unparsed";
    rawLine: string;
    title?: string;
    suggestedDeclaration?: string;
  }[];
}): string {
  const block: string[] = [];
  const push = (line = ""): void => {
    block.push(line);
  };

  // ① Receipt path + "format problem, not a verdict".
  push(`Design-review update receipt ${input.receiptDoc} is NOT a valid update receipt.`);
  push("Defects:");
  for (const f of input.failures) push(`  - ${f.detail}`);
  push();
  push("This is a FORMAT problem with the receipt document, never a review verdict: fix ONLY");
  push("this receipt file in place (and apply the plan edits it declares); do not change the");
  push("stage and do not route the update to develop.");
  push();
  // ③ The exact grammar (always rendered — first-round teaching, P1/Q5-B).
  for (const line of changesMadeGrammar()) push(line);
  push();
  // ④ Line-level diagnostics: verbatim echo of the parsed document only (E5).
  if (!input.hasChangesMade) {
    push("The receipt has no parseable `### Changes Made` block — add one using the syntax above.");
    push();
  } else if (input.diagnostics.length > 0) {
    push("Line-level syntax diagnostics (from the receipt document, verbatim):");
    for (const d of input.diagnostics.slice(0, MAX_LINE_DIAGNOSTICS)) {
      push(`  - [${d.code}] ${d.rawLine}`);
      const title = d.title ?? "";
      const suggestion =
        d.suggestedDeclaration ??
        (title !== "" ? `section:"${title}"` : 'section:"<exact heading>"');
      push(`    → use: - DR-<round>-1: ${suggestion} — <one-line note>`);
    }
    if (input.diagnostics.length > MAX_LINE_DIAGNOSTICS) {
      push(`  - … and ${input.diagnostics.length - MAX_LINE_DIAGNOSTICS} more (fix the shown lines first)`);
    }
    push();
  } else if (input.parsedSections.length === 0) {
    push("The parsed `### Changes Made` block declared NO locations: every `fixed` row needs an");
    push("entry citing its own issue id with a Phase or quoted `section:` location.");
    push();
  }
  // ⑤ Minimal skeleton.
  push("Minimal receipt skeleton (keep the identity rows the verifier already validated):");
  push("```markdown");
  push("## Design Review Update");
  push();
  push("### Issue Dispositions");
  push();
  push("| # | Issue | Disposition | Justification |");
  push("| --- | --- | --- | --- |");
  push("| <id> | <summary> | fixed | <one-line rationale> |");
  push();
  push("### Changes Made");
  push();
  push("- <issueId>: Phase <n> — <note>");
  push('- <issueId>: section:"<exact heading>" — <note>');
  push("```");
  return block.join("\n");
}
