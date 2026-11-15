/**
 * @module design-review/update-receipt
 * 194 Phase 1 (C2): the STANDALONE design-review update receipt contract.
 *
 * A closed-loop plan revision no longer writes its process receipt into the
 * plan body. It writes an independent receipt document (the exact path is
 * pinned by the C1 descriptor in `update-artifact.ts`) that carries:
 *
 *   - one `## Design Review Update` section,
 *   - the identity rows bound to the consumed review receipt
 *     (`**Pipeline**`, `**Plan**`, `**Review Operation**`, `**Report**`,
 *      `**Round**`, `**Operation**`, `**Baseline Hash**`),
 *   - `### Issue Dispositions` — one table row per consumed-report issue,
 *   - `### Changes Made` — where in the plan each fix actually landed.
 *
 * This module owns the fence-aware markdown mechanics (section spans,
 * `**Field**: value` rows, disposition table rows) so both the standalone
 * receipt and the legacy embedded section (192 behaviour) are parsed by the
 * SAME parser code. `verifiers/design-review-update-verifier.ts` imports from
 * here — never the reverse (no module cycle).
 *
 * All functions are pure: no file reads, no meta writes, no dispatch.
 */

/** Canonical (level-2) heading text of an update receipt section. */
export const UPDATE_RECEIPT_HEADING = "Design Review Update";

/** Level-3 sub-headings of the update receipt section. */
export const ISSUE_DISPOSITIONS_HEADING = "Issue Dispositions";
export const CHANGES_MADE_HEADING = "Changes Made";

/** A `## ` level-2 section span located outside fenced code blocks. */
export interface UpdateSectionSpan {
  startLine: number;
  /** Exclusive end (line index of the next level-2 heading, or the document end). */
  endLine: number;
  lines: string[];
}

/** Parsed disposition row from an update receipt / embedded update section. */
export interface DispositionRow {
  issueId: string;
  disposition: string;
  justification: string;
}

/**
 * Locate top-level `## Design Review Update` sections by exact markdown
 * section boundaries (heading at line start followed by blank/same-line
 * text, terminated by the next line-start `## ` heading or EOF).
 * Fenced code blocks (``` and ~~~) are respected: headings inside fences
 * are NOT section boundaries.
 *
 * 194 Phase 1: MOVED from the update verifier UNCHANGED so the standalone
 * receipt and the legacy embedded body use ONE fence-aware implementation.
 */
export function findUpdateSections(planLines: readonly string[]): UpdateSectionSpan[] {
  // Pre-compute fence membership: fenceAt[i] === true means line i is INSIDE
  // a fenced block (``` or ~~~). Fence markers themselves are not "inside".
  const fenceAt: boolean[] = [];
  let inFence = false;
  let fenceMarker: string | null = null;
  for (const line of planLines) {
    const m = line.match(/^\s*(```|~~~)/);
    if (m) {
      if (!inFence) {
        inFence = true;
        fenceMarker = m[1]!;
        fenceAt.push(false);
      } else if (m[1] === fenceMarker) {
        inFence = false;
        fenceMarker = null;
        fenceAt.push(false);
      } else {
        // Different fence marker inside a fence: content, keep inside
        fenceAt.push(true);
      }
      continue;
    }
    fenceAt.push(inFence);
  }

  const headingRe = new RegExp(`^##\\s+${UPDATE_RECEIPT_HEADING}\\s*$`, "i");
  const anyH2Re = /^##\s/;
  const sections: UpdateSectionSpan[] = [];
  for (let i = 0; i < planLines.length; i++) {
    if (fenceAt[i]) continue;
    if (!headingRe.test(planLines[i]!)) continue;
    // Section runs until the NEXT top-level `## ` heading (any h2, including
    // a repeated update heading) or EOF. Fence interiors never terminate.
    let j = i + 1;
    for (; j < planLines.length; j++) {
      if (!fenceAt[j] && anyH2Re.test(planLines[j]!)) break;
    }
    sections.push({ startLine: i, endLine: j, lines: planLines.slice(i, j) });
    i = j - 1;
  }
  return sections;
}

/** True when a line is a fence delimiter (``` or ~~~) toggle. */
function isFenceDelimiter(line: string): boolean {
  return /^\s*(```|~~~)/.test(line);
}

/**
 * Extract a `**Field**: value` association field from section lines.
 * Lines inside fenced code blocks are skipped (``` and ~~~ toggles).
 * Takes the FIRST matching row — the lenient 192 behaviour kept for the
 * LEGACY embedded section only.
 */
export function extractField(lines: readonly string[], field: string): string | undefined {
  const first = extractFieldRows(lines, [field]);
  return first.rows.length > 0 ? first.rows[0]!.value : undefined;
}

/** Result of a strict (duplicate-aware) association-field scan. */
export interface FieldRowsScan {
  /** Every matching `**Field**: value` row value, document order. */
  rows: { value: string }[];
  /** True when the field is declared more than once (canonical or alias). */
  duplicate: boolean;
}

/**
 * 194 C2: scan ALL declarations of a logical field across its accepted label
 * spellings (canonical + aliases, case-insensitive). A duplicated field
 * field) is an invalid receipt regardless of whether the values agree — a
 * receipt with two identity rows is ambiguous evidence.
 */
export function extractFieldRows(lines: readonly string[], labels: readonly string[]): FieldRowsScan {
  const patterns = labels.map(
    (label) => new RegExp(`^\\s*\\*\\*${label}\\*\\*\\s*:\\s*(.+?)\\s*$`, "i")
  );
  const rows: { value: string }[] = [];
  let inFence = false;
  for (const line of lines) {
    if (isFenceDelimiter(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    for (const re of patterns) {
      const m = line.match(re);
      if (m) {
        rows.push({ value: m[1]!.trim() });
        break;
      }
    }
  }
  return { rows, duplicate: rows.length > 1 };
}

/**
 * Parse disposition rows from the section. The ONLY accepted shape is the
 * markdown table row documented by the update template:
 *   `| <issueId> | <issue summary> | <disposition> | <justification> |`
 * Header and separator rows are skipped. Lines inside fenced code blocks
 * (the template's own format example) are ignored. No other "nearby text"
 * heuristic is applied — a row that cannot be parsed contributes NOTHING,
 * so its issue then fails the "exactly one disposition" gate (F03 root
 * cause: reason-prefix leniency removed).
 *
 * 194 Phase 1: MOVED from the update verifier UNCHANGED (shared by both the
 * legacy embedded section and the standalone receipt).
 */
export function parseDispositionRows(lines: readonly string[]): DispositionRow[] {
  const rows: DispositionRow[] = [];
  let inFence = false;
  const tableRow = /^\s*\|(.*?)\|\s*$/;
  const sepRow = /^\s*\|[\s:| -]+\|\s*$/;

  for (const line of lines) {
    if (isFenceDelimiter(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const m = line.match(tableRow);
    if (!m || sepRow.test(line)) continue;
    const cells = m[1]!.split("|").map((c) => c.trim());
    if (cells.length < 4) continue;
    const first = cells[0]!.toLowerCase();
    // Header rows: "#" / "id" / "issue" label
    if (first === "#" || first === "id" || first === "issue") continue;
    rows.push({
      issueId: cells[0]!,
      disposition: cells[2]!.toLowerCase(),
      justification: cells[3]!,
    });
  }
  return rows;
}

/**
 * Locate a level-3 sub-block (`### <heading>`) inside an update section span
 * and return its body lines (heading line excluded, terminated by the next
 * `### ` or `## ` heading outside fences). Fence interiors never terminate.
 * Returns undefined when the sub-heading is absent.
 */
export function findSubBlock(
  sectionLines: readonly string[],
  heading: string
): { lines: string[] } | undefined {
  const headingRe = new RegExp(`^###\\s+${heading}\\s*$`, "i");
  const nextHeadingRe = /^##[#\s]/;
  let inFence = false;
  let start = -1;
  for (let i = 0; i < sectionLines.length; i++) {
    const line = sectionLines[i]!;
    if (isFenceDelimiter(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (start === -1) {
      if (headingRe.test(line)) start = i + 1;
      continue;
    }
    if (nextHeadingRe.test(line)) {
      return { lines: sectionLines.slice(start, i) };
    }
  }
  return start === -1 ? undefined : { lines: sectionLines.slice(start) };
}

/** Non-empty content lines of a block (whitespace and fences excluded). */
export function contentLines(lines: readonly string[]): string[] {
  let inFence = false;
  const out: string[] = [];
  for (const line of lines) {
    if (isFenceDelimiter(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (line.trim() === "") continue;
    out.push(line);
  }
  return out;
}

/**
 * 194 C2: identity labels of a STANDALONE update receipt and their accepted
 * alias spellings. Comparison is case-insensitive via extractFieldRows.
 */
export const RECEIPT_IDENTITY_FIELDS = {
  pipeline: ["Pipeline", "pipelineId"],
  plan: ["Plan", "planDoc"],
  reviewOperation: ["Review Operation", "reviewOperationId"],
  report: ["Report", "reportDoc"],
  round: ["Round"],
  operation: ["Operation"],
  baselineHash: ["Baseline Hash", "baselinePlanHash"],
} as const;

/**
 * A plan-phase location marker inside a `### Changes Made` entry
 * (bilingual: "Phase 3" / the localized spelling). This is the MECHANICAL minimum behind
 * "fixed must state the actual Phase location modified" — semantic fix
 * QUALITY is judged by the next review round, never here.
 */
const PHASE_LOCATION_RE = /(phase\s*\d+|阶段\s*\d+)/i;

/**
 * A `### Changes Made` entry may also declare a NON-Phase top-level section.
 * 234 (4a-A/4b-A): the declaration grammar is a two-constant scanner instead
 * of one monolithic regex:
 *   - SECTION_DECL_SCAN_RE finds every `section:` start on a line (a single
 *     entry may declare SEVERAL locations);
 *   - an opening quote (half or full width) switches to QUOTED mode where the
 *     title is verbatim up to the SAME closing quote (no escaping; a title
 *     containing `"` must use the full-width pair);
 *   - otherwise the BARE title keeps the legacy ASCII-separator bound but
 *     Chinese punctuation (`，` `。`) now belongs to the title (the old class
 *     excluded them, which made such headings unparseable).
 *
 * 234 CR-1-1: the scanner is a PER-DECLARATION STATE MACHINE over a mutable
 * cursor, never a whole-line `matchAll`. QUOTED mode consumes up to the SAME
 * closing quote and the cursor resumes AFTER it, so a literal `section:`
 * INSIDE a quoted title is never re-scanned as a new declaration start (a
 * whole-line matchAll produced a phantom declared key — e.g.
 * `section:"section: 语法说明"` also yielded `语法说明"` — which could never
 * match an actually-changed section and hard-failed the receipt via
 * `declared_but_unchanged`).
 */
const SECTION_DECL_SCAN_RE = /section[:：]\s*/gi;

/** Accepted opening→closing quote pairs (half/full width, no escaping). */
const SECTION_QUOTE_PAIRS: ReadonlyMap<string, string> = new Map([
  ['"', '"'],
  ["\u201C", "\u201D"],
]);

/** Bare (unquoted) title: bounded by ASCII separators; Chinese punctuation (`，` `。`) is PART of the title. */
const UNQUOTED_SECTION_TITLE_RE = /^([^,;|—\-]+?)(?=\s*(?:—|–|,|;|\||$))/;

/** Global form of the SAME Phase-location pattern (single source). */
const PHASE_LOCATION_RE_GLOBAL = /(?:phase|阶段)\s*[:：\-—]?\s*(\d+)/gi;

/** Extract the DISTINCT Phase numbers declared on these lines (order-fixed). */
function extractPhaseNumbers(line: string, sink: number[], seen: Set<number>): void {
  for (const m of line.matchAll(PHASE_LOCATION_RE_GLOBAL)) {
    if (m[1] !== undefined && !seen.has(Number(m[1]))) {
      seen.add(Number(m[1]));
      sink.push(Number(m[1]));
    }
  }
}

/** Any list/table entry mentioning a concrete plan Phase location. */
export function hasPhaseLocationMarker(lines: readonly string[]): boolean {
  return lines.some((line) => PHASE_LOCATION_RE.test(line));
}

/** the DECLARED update scope, parsed from the receipt. */
export interface DeclaredUpdateScope {
  phases: number[];
  sections: string[];
  /** 234: line-level syntax diagnostics (`section_quote_unclosed` etc.). */
  diagnostics: SectionDeclarationDiagnostic[];
}

/**
 * 234 (4a-A): one line-level syntax diagnostic of a `section:` declaration.
 * `section_quote_unclosed` FAILS the receipt (explicit channel instead of the
 * old silent-ignore); `section_title_unparsed` is feedback-only.
 */
export interface SectionDeclarationDiagnostic {
  /** `section_quote_unclosed` fails the receipt; `section_title_unparsed` is feedback-only. */
  code: "section_quote_unclosed" | "section_title_unparsed";
  /** Verbatim (trimmed) source line, echoed to the model. */
  rawLine: string;
  /** Recoverable title, when the heuristic found one. */
  title?: string;
  /** Ready-to-paste fragment, e.g. `section:"前置实测（A，B）"`. */
  suggestedDeclaration?: string;
}

/**
 * Collect every `section:` declaration on ONE line into the declared set
 * (first-declaration order, deduped by title) plus syntax diagnostics.
 * Pure; shared by parseChangesMadeLocations only (single source, E4).
 *
 * 234 CR-1-1: per-declaration state machine over a mutable scan cursor.
 * Quoted declarations CONSUME up to the same closing quote and the cursor
 * resumes after it; the bare form keeps the legacy left-to-right `matchAll`
 * advancement byte-for-byte (exec() resumes right after the `section:` match).
 */
function collectSectionDeclarations(
  line: string,
  sections: string[],
  seenSection: Set<string>,
  diagnostics: SectionDeclarationDiagnostic[],
): void {
  const pushTitle = (title: string): void => {
    if (title !== "" && !seenSection.has(title)) {
      seenSection.add(title);
      sections.push(title);
    }
  };
  let cursor = 0;
  while (cursor < line.length) {
    SECTION_DECL_SCAN_RE.lastIndex = cursor;
    const m = SECTION_DECL_SCAN_RE.exec(line);
    if (m === null) break;
    const start = m.index + m[0].length;
    const body = line.slice(start);
    const closeQuote = SECTION_QUOTE_PAIRS.get(body[0] ?? "");
    if (closeQuote !== undefined) {
      // QUOTED mode: the title is verbatim up to the SAME closing quote;
      // outer whitespace is trimmed but NO trailing punctuation is stripped
      // (the bare form's strip stays bare-form-only).
      const endIdx = body.indexOf(closeQuote, 1);
      if (endIdx === -1) {
        diagnostics.push({ code: "section_quote_unclosed", rawLine: line.trim() });
        // Everything after the opening quote is INSIDE the unclosed quote —
        // no further declaration start exists on this line.
        break;
      }
      pushTitle(body.slice(1, endIdx).trim());
      // Resume scanning AFTER the closing quote: a literal `section:` inside
      // the quoted title is quoted content, never a new declaration (CR-1-1).
      cursor = start + endIdx + 1;
      continue;
    }
    // BARE mode (compat layer): ASCII separators bound the title.
    const bare = UNQUOTED_SECTION_TITLE_RE.exec(body);
    if (bare && bare[1] !== undefined) {
      pushTitle(bare[1].trim().replace(/[，。,;|]+$/, "").trim());
    } else {
      // Nothing recoverable: feedback-only diagnostic with a ready-to-paste fix.
      const heuristic = body.split(/[—–,;|]/)[0]?.trim() ?? "";
      diagnostics.push({
        code: "section_title_unparsed",
        rawLine: line.trim(),
        ...(heuristic !== "" ? { title: heuristic } : {}),
        suggestedDeclaration: `section:“${heuristic}”`,
      });
    }
    // Bare mode keeps the legacy matchAll advancement: the next exec() search
    // resumes right after this `section:` match itself.
    cursor = start;
  }
}

/**
 * parse the DECLARED scope from `### Changes Made`
 * entries. Accepts the same bilingual "Phase <n>" markers as
 * `hasPhaseLocationMarker` PLUS the `section:<title>` form for non-Phase
 * top-level sections (B15). 234: a line may declare SEVERAL sections
 * (`matchAll`), quoted titles are verbatim, unclosed quotes surface as
 * diagnostics. Pure; order follows the first declaration.
 */
export function parseChangesMadeLocations(lines: readonly string[]): DeclaredUpdateScope {
  const phases: number[] = [];
  const sections: string[] = [];
  const diagnostics: SectionDeclarationDiagnostic[] = [];
  const seenPhase = new Set<number>();
  const seenSection = new Set<string>();
  for (const line of lines) {
    extractPhaseNumbers(line, phases, seenPhase);
    collectSectionDeclarations(line, sections, seenSection, diagnostics);
  }
  return { phases, sections, diagnostics };
}

/** one `- <issueId>: <phase note>` entry. */
export interface ChangesMadeIssueLink {
  /** Stable issue id (e.g. `DR-2-1`, legacy numeric ids stay as-is). */
  issueId: string;
  /** Declared Phase numbers of the entry's location note. */
  phases: number[];
}

/**
 * parse the per-issue `Changes Made` links
 * (`- DR-2-1: Phase 3 — …`). Pure.
 */
export function parseChangesMadeIssueLinks(lines: readonly string[]): ChangesMadeIssueLink[] {
  const links: ChangesMadeIssueLink[] = [];
  const entryRe = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/;
  const idRe = /^(-?[A-Za-z0-9]+-?-?\d*(?:-\d+)*|[A-Za-z]+-\d+)[:：]\s*(.+)$/;
  for (const line of lines) {
    const e = entryRe.exec(line);
    if (!e || e[1] === undefined) continue;
    const text = e[1].trim();
    const idMatch = idRe.exec(text);
    if (!idMatch || idMatch[1] === undefined || idMatch[2] === undefined) continue;
    const issueId = idMatch[1].trim();
    const note = idMatch[2];
    const phases: number[] = [];
    const seen = new Set<number>();
    extractPhaseNumbers(note, phases, seen);
    links.push({ issueId, phases });
  }
  return links;
}
