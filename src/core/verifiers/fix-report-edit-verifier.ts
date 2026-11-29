/**
 * @module verifiers/fix-report-edit-verifier
 * The fix-stage REVIEW REPORT write whitelist — CELL-level (238 CR-2-1).
 *
 * Ruling 1 (plan rev5 / Phase 4 task 5): when the report carries an
 * `## Issue Ledger` section, the ONLY fix-editable surface is the `状态`
 * (status) and `证据` (evidence) CELLS of the ledger's TABLE DATA ROWS.
 * Everything else is write-protected:
 * - the `ID` / `等级` (severity) / `Summary` cells of the SAME row,
 * - the header row and the `| --- |` separator row,
 * - row additions and deletions,
 * - the trailing `Open blocking:` / `Open ids:` gate-data lines, and
 * - every non-ledger line of the report (including an Issues-block
 *   `- 状态：` line — the ledger is the ONLY debt authority, so the issue
 *   block keeping its pre-fix status while the ledger cell was updated is the
 *   EXPECTED result of this ruling, not a defect to reconcile).
 *
 * Legacy seam: a report WITHOUT an `## Issue Ledger` section (a pre-238
 * list-form report) keeps the historical whole-line allowance for its
 * `- 是否修复：` / `- 状态：` / `disposition` / `证据：` / `evidence` lines.
 *
 * The comparison strips the editable surface from BOTH texts with the SAME
 * function and compares the remainder byte-for-byte (hash of the stripped
 * body), so any protected edit is refused (`fix_report_edit_violation`).
 * Both texts are CRLF-normalized per line inside the cell-level strip
 * (238 CR-3-1), so a CRLF report verifies byte-identically to its LF form.
 */

import { createHash } from "node:crypto";
import {
  detectLedgerColumns,
  hasIssueLedgerSection,
  type LedgerColumns,
} from "../code-review/report-contract";

/** Lines the fix stage MAY edit ONLY in a LEDGER-LESS (legacy list-form) report. */
const ALLOWED_FIELD_RE = /^[-*]?\s*(?:是否修复|状态|disposition|evidence|证据)\s*[:：]/i;

/** Raw-line heading match for the `## Issue Ledger` section (bilingual aliases). */
const LEDGER_HEADING_RAW_RE = /^#{1,4}\s*(?:Issue Ledger|问题台账)\s*$/i;

/** A markdown table separator row (`| --- | :---: |`). */
const TABLE_SEPARATOR_RAW_RE = /^\s*\|[\s:|-]+\|\s*$/;

/** A markdown table data/header row; captures the cell region between the outer pipes. */
const TABLE_ROW_RAW_RE = /^([ \t]*\|)(.*)(\|[ \t]*)$/;

/**
 * Sentinel replacing an editable CELL's content during the strip. The whole
 * cell (including its padding) is replaced, so the padded width of the
 * 状态/证据 cells is free to change while every other byte stays pinned.
 */
const EDITABLE_CELL_SENTINEL = "\u0000";

/** Replace the status/evidence CELLS of one ledger data row with the sentinel. */
function replaceEditableCells(line: string, columns: LedgerColumns): string {
  const m = TABLE_ROW_RAW_RE.exec(line);
  if (!m || m[2] === undefined) return line;
  const cells = m[2].split("|");
  for (const idx of [columns.status, columns.evidence]) {
    if (idx !== undefined && idx >= 0 && idx < cells.length) cells[idx] = EDITABLE_CELL_SENTINEL;
  }
  return `${m[1]}${cells.join("|")}${m[3]}`;
}

/**
 * 238 (CR-2-1 ruling 1): strip the ONLY fix-editable surface — the `状态` /
 * `证据` cells of the `## Issue Ledger` table data rows — by replacing those
 * two cells with a sentinel while every other cell, every `|` separator, the
 * header row, the separator row and all lines outside the ledger section stay
 * byte-verbatim. Column detection reuses the strict parser's
 * `detectLedgerColumns`, so the whitelist and the disposition reader agree on
 * which columns are editable.
 *
 * 238 (CR-3-1): every line is CRLF-normalized (a single trailing `\r`
 * stripped) BEFORE any matching in this path. `TABLE_ROW_RAW_RE`'s
 * `[ \t]*` tail does not tolerate a trailing `\r`, while the strict parser
 * trims each line before its own row match (`report-contract.ts`
 * `parseLedgerStrict`) — without the normalization a CRLF report parsed fine
 * (the debt authority read its ledger) yet every table row here fell through
 * to verbatim protection, so the ONE legal edit (a `状态`/`证据` cell) was
 * refused (`fix_report_edit_violation`) while leaving the ledger untouched
 * was blocked (`fix_disposition_invalid`) — the CR-2-1 mutual-exclusion
 * deadlock resurrected on that shape. Normalizing per line makes a CRLF
 * report's stripped body byte-identical to its LF form for whitelist and
 * disposition purposes; LF content is untouched (the replace is a no-op).
 */
export function stripEditableLedgerCells(content: string): string {
  const out: string[] = [];
  let inLedger = false;
  let ledgerLevel = 0;
  let columns: LedgerColumns | null = null;
  for (const raw of content.split("\n")) {
    // CR-3-1: strip the `\r` of a CRLF line ending before row matching and
    // column detection (see the JSDoc). LF lines pass through unchanged.
    const line = raw.replace(/\r$/, "");
    if (inLedger) {
      // Close the section at a same-or-higher-level heading (the same
      // boundary semantics `extractReportSections` uses for the strict parse).
      const level = /^(#+)/.exec(line)?.[1]?.length ?? 0;
      if (level > 0 && level <= ledgerLevel) {
        inLedger = false;
        columns = null;
      }
    }
    if (!inLedger && LEDGER_HEADING_RAW_RE.test(line)) {
      inLedger = true;
      ledgerLevel = /^#+/.exec(line)?.[1]?.length ?? 2;
      columns = null;
      out.push(line);
      continue;
    }
    if (!inLedger) {
      out.push(line);
      continue;
    }
    // Inside the ledger section.
    const trimmed = line.trim();
    if (trimmed === "" || TABLE_SEPARATOR_RAW_RE.test(trimmed)) {
      out.push(line); // separator rows stay verbatim (write-protected)
      continue;
    }
    const rowMatch = TABLE_ROW_RAW_RE.exec(line);
    if (!rowMatch || rowMatch[2] === undefined) {
      out.push(line); // prose inside the section stays verbatim
      continue;
    }
    if (columns === null) {
      // The header row declares the columns and stays verbatim. A table row
      // BEFORE any header cannot be attributed to columns — protected
      // verbatim (fail-closed).
      const detected = detectLedgerColumns(rowMatch[2].split("|").map((c) => c.trim()));
      if (detected !== null) columns = detected;
      out.push(line);
      continue;
    }
    out.push(replaceEditableCells(line, columns));
  }
  return out.join("\n");
}

/**
 * Strip the fix-stage editable surface; the remainder is the protected body.
 * Ledger-shaped reports use the CELL-level strip (CR-2-1 ruling 1); the
 * whole-line strip survives only as the LEDGER-LESS legacy seam.
 */
export function stripAllowedFixFields(content: string): string {
  if (hasIssueLedgerSection(content)) return stripEditableLedgerCells(content);
  const out: string[] = [];
  for (const line of content.split("\n")) {
    if (ALLOWED_FIELD_RE.test(line.trim())) continue;
    out.push(line);
  }
  return out.join("\n");
}

/** sha256 of the stripped (protected) body. */
function protectedHash(content: string): string {
  return createHash("sha256").update(stripAllowedFixFields(content), "utf-8").digest("hex");
}

export interface FixReportEditVerdict {
  ok: boolean;
  violations: string[];
}

/**
 * Byte-compare the PROTECTED bodies. `baseline` is the review report content
 * as it was BEFORE the fix dispatch (238 CR-1-3: the captured baseline BODY
 * `meta.reviewReportBodyAtFixStart`; the hash form is the legacy fallback);
 * `current` is the report as it stands at the fix exit. The violation NAMES
 * the first protected difference (plan Phase 4 task 5: "violations 携带差异").
 */
export function verifyFixReportEdits(input: {
  baseline: string;
  current: string;
}): FixReportEditVerdict {
  const baselineHash = protectedHash(input.baseline);
  const currentHash = protectedHash(input.current);
  if (baselineHash === currentHash) return { ok: true, violations: [] };
  return {
    ok: false,
    violations: [
      `fix_report_edit_violation — the review report's protected body changed: only the 状态/证据 cells of the Issue Ledger data rows may be edited by the fix stage (fix-report-edit-verifier); first difference: ${describeFirstProtectedDifference(input.baseline, input.current)}`,
    ],
  };
}

/** The protected-body hash a caller stores as the fix-start baseline. */
export function protectedFixReportHash(content: string): string {
  return protectedHash(content);
}

/** Convenience: does a STORED baseline hash still match the live content? */
export function verifyFixReportEditsAgainstHash(input: {
  baselineHash: string;
  current: string;
}): FixReportEditVerdict {
  const currentHash = protectedHash(input.current);
  if (currentHash === input.baselineHash) return { ok: true, violations: [] };
  return {
    ok: false,
    violations: [
      "fix_report_edit_violation — the review report's protected body changed: only the 状态/证据 cells of the Issue Ledger data rows may be edited by the fix stage (fix-report-edit-verifier)",
    ],
  };
}

/**
 * 238 (W12/I6): describe the FIRST protected-body difference between the
 * baseline and the current report, so a whitelist refusal names WHAT changed
 * (an executable `actual`, not a generic hash complaint). Both texts are
 * stripped of the editable surface first — status/evidence CELL edits never
 * show up.
 */
export function describeFirstProtectedDifference(baseline: string, current: string): string {
  const b = stripAllowedFixFields(baseline).split("\n");
  const c = stripAllowedFixFields(current).split("\n");
  const max = Math.max(b.length, c.length);
  for (let i = 0; i < max; i += 1) {
    if (b[i] !== c[i]) {
      if (b[i] === undefined) return `protected line ADDED: "${(c[i] ?? "").trim()}"`;
      if (c[i] === undefined) return `protected line REMOVED: "${(b[i] ?? "").trim()}"`;
      return `protected line CHANGED: "${(b[i] ?? "").trim()}" → "${(c[i] ?? "").trim()}"`;
    }
  }
  return "protected body changed (hash mismatch, no line-level difference found)";
}
