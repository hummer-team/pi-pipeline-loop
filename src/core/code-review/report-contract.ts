/**
 * @module code-review/report-contract
 * 238 (W1/W2): the code-review report CONTRACT VALIDATOR — pure functions.
 *
 * Validates the CURRENT round's `Code_Review_{reqBase}_Develop_Commit_{N}.md`
 * against the report contract (structure / status vocabulary / self-
 * consistency / identity) and returns machine-readable violations. Each
 * violation carries the four executable elements the FeedbackEnvelope needs
 * (`expected` / `actual` / `location` + the shared code).
 *
 * Boundaries (plan Phase 1): NO I/O, NO verdict decisions, NO meta access.
 * "Guessing is replaced by validation": nothing here normalizes silently —
 * an unknown status word is a `status_unknown` VIOLATION, never downgraded;
 * a missing ID is never mechanically regenerated.
 *
 * Consumed by: the stage_advance review-declaration gate (Phase 2), the
 * settle-side fallback (Phase 3) and the feedback renderer (report-feedback).
 */

import type { IssueSeverity } from "../../types";
import {
  ISSUE_STATUS_VOCABULARY_TEXT,
  normalizeIssueStatus,
  isCodeReviewOpenStatus,
  isNoIssueSentinel,
  type NormalizedIssueStatus,
} from "../design-review/issue-ledger";
import {
  extractReportSections,
  findReportField,
  stripInertLines,
} from "../design-review/report-sections";

/**
 * Field finder tolerant of the shipped review template's LIST rows — the
 * scope declaration is written `- Scope for this round: …` (leading dash),
 * which the design-review identity finder (`^\s*\*{0,2}label`) does not
 * accept. Strips ONE leading list marker per line, then delegates.
 */
function findListField(lines: readonly string[], labels: readonly string[]): string | undefined {
  return findReportField(
    lines.map((l) => l.replace(/^\s*[-*+]\s+/, "")),
    labels,
  );
}

/** Machine-readable violation codes (V1–V11 + V14; V1/existence is a runtime gate concern). */
export type CodeReviewViolationCode =
  | "pipeline_identity_missing"
  | "verdict_unparsable"
  | "status_unknown"
  | "id_missing"
  | "id_malformed"
  | "severity_missing"
  | "evidence_missing"
  | "issues_empty_without_none"
  | "scope_missing"
  | "ledger_missing_injected_id"
  | "ledger_missing_issue_id"
  | "open_blocking_mismatch"
  | "open_ids_mismatch"
  | "verdict_blocking_conflict"
  | "round_identity_mismatch";

/** One contract violation: the four executable elements (code + 3 fields). */
export interface CodeReviewViolation {
  code: CodeReviewViolationCode;
  /** What the contract expects (vocabulary / identity / section). */
  expected: string;
  /** What was actually observed in the report. */
  actual: string;
  /** Where the defect was observed (section / row). */
  location: string;
}

/** One STRICTLY parsed `## Issue Ledger` row. No mechanical id generation. */
export interface StrictLedgerRecord {
  /** Declared id (verbatim). Absent ⇒ the row had no usable ID (violated). */
  id?: string;
  /** Declared severity. Absent ⇒ missing/illegal (violated). */
  severity?: IssueSeverity;
  /** Normalized status; `undefined` ⇒ unknown word (violated, NOT downgraded). */
  status?: NormalizedIssueStatus;
  /** Evidence cell (trimmed). */
  evidence?: string;
  /** Summary cell (trimmed). */
  text: string;
}

/** Heading of the code-review ledger section (bilingual aliases). */
const LEDGER_HEADING_RE = /^#{1,4}\s*(?:Issue Ledger|问题台账)\s*$/i;

/**
 * 238 (W5): does the report carry an `## Issue Ledger` section at all?
 * Consumers branch on this to pick the issue SOURCE: strict ledger records
 * when present, the legacy list/table findings parse otherwise.
 */
export function hasIssueLedgerSection(content: string): boolean {
  return extractReportSections(stripInertLines(content), LEDGER_HEADING_RE).length > 0;
}

/** Heading of the issues section (the shipped template + design-review aliases). */
const ISSUES_HEADING_RE = /^#{1,4}\s*(?:Review发现以下问题|Issues|问题列表|问题)\s*$/i;

/** Heading of the summary section. */
const SUMMARY_HEADING_RE = /^#{1,2}\s*(?:Summary|摘要)\s*$/i;

/** Markdown table machinery. */
const TABLE_SEPARATOR_RE = /^\s*\|[\s:|-]+\|\s*$/;
const TABLE_ROW_RE = /^\s*\|(.+)\|\s*$/;

/** Header-name aliases inside the ledger table (evaluated lowercased). */
const LEDGER_HEADER_ALIASES: Readonly<Record<"id" | "severity" | "status" | "evidence" | "summary", readonly string[]>> = {
  id: ["id", "编号"],
  severity: ["severity", "等级", "级别"],
  status: ["status", "状态", "是否修复"],
  evidence: ["evidence", "证据"],
  summary: ["summary", "issue", "问题", "描述", "说明"],
};

/** A legal code-review issue id: `CR-<round>-<n>` (verbatim, no regeneration). */
const CODE_REVIEW_ID_RE = /^CR-\d+-\d+$/;

/**
 * Detected column indexes of the `## Issue Ledger` table (index into the
 * `|`-split cells of a row). Exported for the fix-stage write whitelist
 * (238 CR-2-1: the editable surface is defined per COLUMN, so the whitelist
 * must reuse the SAME column detection as the strict parser).
 */
export interface LedgerColumns {
  id?: number;
  severity?: number;
  status?: number;
  evidence?: number;
  summary?: number;
}

/** Detect the ledger header columns from a row's cells; `null` = not a ledger header. */
export function detectLedgerColumns(cells: readonly string[]): LedgerColumns | null {
  const columns: LedgerColumns = {};
  for (let i = 0; i < cells.length; i += 1) {
    const name = (cells[i] ?? "").replace(/[`*_]/g, "").trim().toLowerCase();
    for (const [key, aliases] of Object.entries(LEDGER_HEADER_ALIASES) as Array<
      [keyof LedgerColumns, readonly string[]]
    >) {
      if (columns[key] === undefined && aliases.includes(name)) columns[key] = i;
    }
  }
  return columns.id !== undefined || columns.severity !== undefined ? columns : null;
}

function parseSeverityCell(cells: readonly string[], columns: LedgerColumns): IssueSeverity | undefined {
  if (columns.severity === undefined) return undefined;
  const token = (cells[columns.severity] ?? "").replace(/[`*_]/g, "").trim().toLowerCase();
  if (token === "blocker" || token === "阻断" || token === "严重") return "Blocker";
  if (token === "high" || token === "较高" || token === "高") return "High";
  if (token === "medium" || token === "中") return "Medium";
  if (token === "low" || token === "低") return "Low";
  return undefined;
}

/**
 * The open/debt set for gate-data comparison — the SINGLE predicate source
 * (`isCodeReviewOpenStatus`, 238 CR-1-6/CR-1-8): only `open` (and an unknown
 * status, fail-closed) is debt. `carry-over` is NOT open (template/contract
 * §6 count rows whose Status is `open`) and the §5.1 `disputed` disposition
 * is NOT open debt either — a dispute is escalated to the owner, so a report
 * written verbatim per the shipped template (a `Disputed` Blocker row with
 * `Open blocking: 0`) stays contract-VALID.
 */
function isDebtStatus(status: NormalizedIssueStatus | undefined): boolean {
  return isCodeReviewOpenStatus(status);
}

function isBlocking(severity: IssueSeverity | undefined): boolean {
  return severity === "Blocker" || severity === "High";
}

/**
 * STRICT ledger parser (plan Phase 1 task 2): parse the `## Issue Ledger`
 * section WITHOUT fixing anything — no mechanical ID generation, no unknown-
 * status downgrade. Every defect becomes a violation with the four elements.
 *
 * An absent/empty/unknown value is reported AND the record still carries the
 * rest (fail-closed, nothing guessed).
 */
/** Extracts the STRICT `## Issue Ledger` records; empty when the section is absent. */
export function parseLedgerStrict(
  content: string,
  round: number,
): { records: StrictLedgerRecord[]; violations: CodeReviewViolation[] } {
  const records: StrictLedgerRecord[] = [];
  const violations: CodeReviewViolation[] = [];
  const lines = stripInertLines(content);
  const ledger = extractReportSections(lines, LEDGER_HEADING_RE)[0];

  // A report WITHOUT an `## Issue Ledger` section is not a violation here:
  // list-form reports declare their issues in `## Review发现以下问题` blocks
  // (the callers' legacy findings parse owns that shape). Strictness applies
  // to the ledger TABLE itself — the moment it exists, it must be exact.
  if (!ledger) {
    return { records, violations };
  }
  let columns: LedgerColumns | null = null;
  let rowIndex = 0;
  for (const line of ledger.lines) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    if (TABLE_SEPARATOR_RE.test(trimmed)) continue;
    const row = trimmed.match(TABLE_ROW_RE);
    if (!row || row[1] === undefined) continue;
    const cells = row[1].split("|").map((c) => c.trim());
    rowIndex += 1;
    if (columns === null) {
      const detected = detectLedgerColumns(cells);
      if (detected !== null) {
        columns = detected;
        rowIndex = 0;
        continue;
      }
    }
    const location = `## Issue Ledger row ${rowIndex}`;
    // Headerless rows before a header cannot be strictly attributed.
    if (columns === null) {
      violations.push({
        code: "id_missing",
        expected: "a header row declaring the ID/severity/status/evidence/summary columns",
        actual: trimmed,
        location,
      });
      continue;
    }
    const text = columns.summary !== undefined ? (cells[columns.summary] ?? "").trim() : "";
    if (text === "" || text.toLowerCase() === "issue") continue;
    const rawId = columns.id !== undefined ? (cells[columns.id] ?? "").trim() : "";
    const record: StrictLedgerRecord = { text };
    if (rawId === "") {
      violations.push({
        code: "id_missing",
        expected: "a non-empty ID cell (CR-<round>-<n>) on every ledger row",
        actual: "(empty)",
        location,
      });
    } else if (!CODE_REVIEW_ID_RE.test(rawId)) {
      violations.push({
        code: "id_malformed",
        expected: "an id matching `CR-<round>-<n>`",
        actual: rawId,
        location,
      });
    } else {
      record.id = rawId;
    }
    const severity = parseSeverityCell(cells, columns);
    if (severity === undefined) {
      violations.push({
        code: "severity_missing",
        expected: "a Severity cell parseable as Blocker | High | Medium | Low",
        actual: columns.severity !== undefined ? (cells[columns.severity] ?? "").trim() : "(no severity column)",
        location,
      });
    } else {
      record.severity = severity;
      if (isBlocking(severity) && columns.evidence !== undefined && (cells[columns.evidence] ?? "").trim() === "") {
        violations.push({
          code: "evidence_missing",
          expected: "Evidence (command / assertion / commit) on every Blocker/High row",
          actual: "(empty evidence)",
          location,
        });
      }
    }
    if (columns.evidence !== undefined) {
      const evidence = (cells[columns.evidence] ?? "").trim();
      if (evidence !== "") record.evidence = evidence;
    }
    const rawStatus = columns.status !== undefined ? (cells[columns.status] ?? "").trim() : "";
    if (rawStatus === "") {
      violations.push({
        code: "status_unknown",
        expected: `a Status cell from the shipped vocabulary: ${ISSUE_STATUS_VOCABULARY_TEXT}`,
        actual: "(empty)",
        location,
      });
    } else {
      const normalized = normalizeIssueStatus(rawStatus);
      if (normalized === undefined) {
        violations.push({
          code: "status_unknown",
          expected: `a Status cell from the shipped vocabulary: ${ISSUE_STATUS_VOCABULARY_TEXT}`,
          actual: rawStatus,
          location,
        });
      } else {
        record.status = normalized;
      }
    }
    records.push(record);
  }
  // 238 (CR-1-2): the ledger is the ONLY debt authority (plan Phase 1 V7) —
  // when the section EXISTS it must cover every issue the Issues section
  // declares, otherwise an empty table silently zeroes the blocking debt and
  // the round eats a false "no debt" fact. (`ledger` is non-null here: the
  // absent-section case already returned above.)
  violations.push(...ledgerCoverageViolations(content, round, records, true));
  return { records, violations };
}

/**
 * 238 (CR-1-2): the issue ids the Issues section DECLARES — the debt the
 * `## Issue Ledger` must restate. Collected from:
 * - list-form blocks (`### 问题 N`): the explicit `- ID:` field when it is a
 *   legal `CR-<round>-<n>` id, otherwise the block's MECHANICAL
 *   `CR-<round>-<blockIndex>` (the same numbering `parseReviewFindings`
 *   derives); a non-CR explicit id is not a ledger key and suppresses the
 *   mechanical id (explicit ids win, `parseReviewFindings` parity);
 * - table-form rows: the id cell when it matches `CR-<round>-<n>` (blank or
 *   non-CR ids are not tracked — no mechanical generation here).
 */
function collectDeclaredIssueIds(content: string, round: number): string[] {
  const ids: string[] = [];
  const lines = stripInertLines(content);
  const section = extractReportSections(lines, ISSUES_HEADING_RE)[0];
  if (!section) return ids;
  let blockIndex = 0;
  let blockIdDeclared = false;
  const closeBlock = (): void => {
    if (blockIndex > 0 && !blockIdDeclared) ids.push(`CR-${String(round)}-${String(blockIndex)}`);
  };
  let columns: LedgerColumns | null = null;
  for (const line of section.lines) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    if (/^#{3,4}\s*问题\s*\d+/.test(trimmed)) {
      closeBlock();
      blockIndex += 1;
      blockIdDeclared = false;
      continue;
    }
    const idField = /^[-*]?\s*(?:ID|编号)\s*[:：]\s*(.+)$/i.exec(trimmed);
    if (idField && idField[1] !== undefined) {
      const value = idField[1].trim();
      if (value === "") continue;
      if (CODE_REVIEW_ID_RE.test(value)) ids.push(value);
      blockIdDeclared = true;
      continue;
    }
    if (TABLE_SEPARATOR_RE.test(trimmed)) continue;
    const row = trimmed.match(TABLE_ROW_RE);
    if (row && row[1] !== undefined) {
      const cells = row[1].split("|").map((c) => c.trim());
      if (columns === null) {
        const detected = detectLedgerColumns(cells);
        if (detected !== null) {
          columns = detected;
          continue;
        }
      }
      const rawId = columns?.id !== undefined ? (cells[columns.id] ?? "").trim() : "";
      if (CODE_REVIEW_ID_RE.test(rawId)) ids.push(rawId);
    }
  }
  closeBlock();
  return ids;
}

/**
 * 238 (CR-1-2): the ledger-coverage violations — every issue id declared in
 * the Issues section MUST have an `## Issue Ledger` row, with an executable
 * `expected` (the missing row + its Severity/Status duty), never the
 * misleading "Open blocking: 0 / None" gate-data view.
 */
function ledgerCoverageViolations(
  content: string,
  round: number,
  records: readonly StrictLedgerRecord[],
  ledgerDeclared: boolean,
): CodeReviewViolation[] {
  const issueIds = collectDeclaredIssueIds(content, round);
  if (issueIds.length === 0) return [];
  const ledgerIds = new Set(records.map((r) => r.id).filter((id): id is string => id !== undefined));
  const violations: CodeReviewViolation[] = [];
  for (const id of issueIds) {
    if (ledgerIds.has(id)) continue;
    violations.push({
      code: "ledger_missing_issue_id",
      expected:
        "the Issue Ledger to be the debt authority — a row for EVERY issue declared in the Issues section; " +
        `add the row for "${id}" with its Severity (Blocker/High rows also need Evidence) and its current Status`,
      actual:
        `issue "${id}" is declared in the Issues section but has no Issue Ledger row` +
        (ledgerDeclared ? "" : " (the `## Issue Ledger` section itself is missing)"),
      location: "## Issue Ledger",
    });
  }
  return violations;
}

/**
 * Extracts `Open blocking: <n>` / `Open ids: <ids|None>` gate-data lines
 * (verbatim). 238 (CR-2-3): the JSDoc stays on its OWN line — never fused
 * with the declaration.
 */
export interface GateDataLines {
  openBlocking?: { declared: number; raw: string };
  openIds?: { ids: string[]; none: boolean; raw: string };
}

/**
 * Extract the report's DECLARED gate-data lines (raw strings, first occurrence
 * wins). Exported for the review-declaration gate's V7 archive record
 * (238 CR-2-2: the declared values are logged next to the ledger-derived ones).
 */
export function extractGateDataLines(content: string): GateDataLines {
  const out: GateDataLines = {};
  for (const line of content.split("\n")) {
    const blocking = /^\s*\*{0,2}Open blocking\*{0,2}\s*[:：]\s*(.+?)\s*$/i.exec(line);
    if (blocking && blocking[1] !== undefined && out.openBlocking === undefined) {
      out.openBlocking = { declared: Number.parseInt(blocking[1], 10), raw: blocking[1] };
    }
    const ids = /^\s*\*{0,2}Open ids\*{0,2}\s*[:：]\s*(.+?)\s*$/i.exec(line);
    if (ids && ids[1] !== undefined && out.openIds === undefined) {
      const raw = ids[1];
      const none = raw.trim().toLowerCase() === "none" || raw.trim() === "无";
      out.openIds = {
        ids: none ? [] : raw.split(/[,，;；]/).map((s) => s.trim()).filter((s) => s !== ""),
        none,
        raw,
      };
    }
  }
  return out;
}

/** Parse the report's verdict line (`结论：通过/不通过`, `Verdict: PASS/FAIL`, …). */
export function parseReportVerdict(content: string): "pass" | "fail" | undefined {
  for (const line of content.split("\n")) {
    const zh = /(?:结论|评审结论)\s*[:：]\s*(不通过|通过)/.exec(line);
    if (zh && zh[1] !== undefined) return zh[1] === "通过" ? "pass" : "fail";
    const en = /\b(?:verdict|conclusion)\s*[:：]\s*\**\s*(pass|fail)\b/i.exec(line);
    if (en && en[1] !== undefined) return en[1].toLowerCase() === "pass" ? "pass" : "fail";
  }
  return undefined;
}

/** Result view of the issue LIST section (emptiness + sentinel detection). */
function scanIssuesSectionPresence(content: string): { sectionPresent: boolean; issuePresent: boolean; sentinelPresent: boolean } {
  const lines = stripInertLines(content);
  const section = extractReportSections(lines, ISSUES_HEADING_RE)[0];
  if (!section) return { sectionPresent: false, issuePresent: false, sentinelPresent: false };
  let issuePresent = false;
  let sentinelPresent = false;
  let headerSeen = false;
  for (const line of section.lines) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    // List-form issue block (`### 问题 N`).
    if (/^#{3,4}\s*问题\s*\d+/.test(trimmed)) {
      issuePresent = true;
      continue;
    }
    if (TABLE_SEPARATOR_RE.test(trimmed)) continue;
    const row = trimmed.match(TABLE_ROW_RE);
    if (row && row[1] !== undefined) {
      // The header row itself declares no issue; data rows do.
      if (!headerSeen && detectLedgerColumns(row[1].split("|").map((c) => c.trim())) !== null) {
        headerSeen = true;
        continue;
      }
      issuePresent = true;
      continue;
    }
    const bullet = trimmed.replace(/^[-*+]\s+/, "");
    if (isNoIssueSentinel(bullet) || isNoIssueSentinel(trimmed)) sentinelPresent = true;
  }
  return { sectionPresent: true, issuePresent, sentinelPresent };
}

/** Input of {@link validateCodeReviewReport}. */
export interface ValidateCodeReviewReportInput {
  content: string;
  pipelineId: string;
  round: number;
  /** Open ids the orchestrator injected from the previous round (contract §4). */
  injectedOpenIds: readonly string[];
  /** Round indices found on disk (`Code_Review_*_{N}.md` siblings), when scanned. */
  siblingRoundIndices?: readonly number[];
  /**
   * 238 (CR-2-2): whether the V7 gate-data comparison runs AT ALL — REQUIRED
   * (no `?`), so every call site must decide explicitly and a new call site
   * cannot silently re-validate a round that already left review.
   *
   * - `"check"` — evaluate V7 (ledger-derived `Open blocking` / `Open ids`
   *   vs the report's trailing gate-data lines). The ONLY `"check"` call site
   *   is the review-declaration gate (plan Phase 2 task 1), which archives the
   *   result (`review_gate_data_verified` / `review_gate_data_mismatch`).
   * - `"skip"` — suppress ONLY `open_blocking_mismatch` / `open_ids_mismatch`;
   *   every other violation code still fires. Used by the settle path and any
   *   consumer that runs after review closed, so a fixer's LEGAL ledger-cell
   *   edit cannot stale-lock a report against its own gate data (the
   *   gate-data lines are write-protected in the fix stage).
   */
  gateData: "check" | "skip";
}

/** The gate data DERIVED from strict ledger records (V7's expected values). */
export interface DerivedGateData {
  /** Blocker/High rows whose status is open (or unknown — fail-closed). */
  openBlocking: number;
  /** The debt ids (open or unknown status). */
  openIds: string[];
}

function deriveGateDataFromRecords(records: readonly StrictLedgerRecord[]): DerivedGateData {
  const openIds = records
    .filter((r) => r.status === undefined || isDebtStatus(r.status))
    .map((r) => r.id)
    .filter((id): id is string => id !== undefined);
  const openBlocking = records.filter((r) => isBlocking(r.severity) && (r.status === undefined || isDebtStatus(r.status))).length;
  return { openBlocking, openIds };
}

/**
 * 238 (CR-2-2): the gate data the strict ledger DERIVES for a report — the
 * V7 expected values. The review-declaration gate logs these next to the
 * report's declared `Open blocking:` / `Open ids:` raw lines in its
 * `review_gate_data_verified` / `review_gate_data_mismatch` archive record.
 */
export function deriveGateDataFromLedger(content: string, round: number): DerivedGateData {
  return deriveGateDataFromRecords(parseLedgerStrict(content, round).records);
}

/**
 * Full contract validation of ONE code-review report (pure, no I/O).
 * The returned violations are the only truth: empty array = contract-valid.
 */
export function validateCodeReviewReport(input: ValidateCodeReviewReportInput): CodeReviewViolation[] {
  const violations: CodeReviewViolation[] = [];
  const { content, pipelineId, round } = input;
  const lines = stripInertLines(content);

  // V3 — `**pipeline**` identity row, bound to the CURRENT pipeline.
  const declaredPipeline = findReportField(lines, ["pipeline"]);
  if (declaredPipeline === undefined || declaredPipeline.trim() === "") {
    violations.push({
      code: "pipeline_identity_missing",
      expected: `a \`**pipeline**: ${pipelineId}\` identity row bound to the current pipeline`,
      actual: declaredPipeline === undefined ? "identity row missing" : "(empty)",
      location: "identity header",
    });
  } else if (declaredPipeline.trim() !== pipelineId) {
    violations.push({
      code: "pipeline_identity_missing",
      expected: `**pipeline**: ${pipelineId}`,
      actual: `**pipeline**: ${declaredPipeline.trim()}`,
      location: "identity header",
    });
  }

  // V10 — `Scope for this round` declared inside the Summary section.
  const summary = extractReportSections(lines, SUMMARY_HEADING_RE)[0];
  const scopeValue = summary
    ? findListField(summary.lines, ["Scope for this round"])
    : findListField(lines, ["Scope for this round"]);
  if (scopeValue === undefined || scopeValue.trim() === "") {
    violations.push({
      code: "scope_missing",
      expected: "a `Scope for this round:` row (commit range + file list) in the Summary section",
      actual: summary ? "Summary section has no Scope row" : "no Summary section",
      location: "# Summary",
    });
  }

  // V9 — an Issues section with no issue AND no `None` sentinel is never "no issues".
  const issues = scanIssuesSectionPresence(content);
  if (!issues.issuePresent && !issues.sentinelPresent) {
    violations.push({
      code: "issues_empty_without_none",
      expected: "issue blocks in `## Review发现以下问题`, or the exact whole-item sentinel `None`",
      actual: issues.sectionPresent ? "the Issues section is empty" : "no Issues section",
      location: "## Review发现以下问题",
    });
  }

  // Ledger: strict parse + injected-id restatement (V4/V5/V11 + contract §4).
  const ledger = parseLedgerStrict(content, round);
  violations.push(...ledger.violations);
  // 238 (CR-1-2): a report WITHOUT an `## Issue Ledger` section at all leaves
  // its declared issue ids uncovered — contract §4 requires the ledger, and
  // the ledger-derived gate data would otherwise read as "0 / None" (the
  // zero-debt incident).
  if (!hasIssueLedgerSection(content)) {
    violations.push(...ledgerCoverageViolations(content, round, [], false));
  }
  // Declared ids come from BOTH the ledger table and the list-form `ID:` fields
  // (a list-form report restates injected ids in its issue blocks).
  const declaredIds = new Set(ledger.records.map((r) => r.id).filter((id): id is string => id !== undefined));
  for (const line of lines) {
    const idField = /^\s*[-*]?\s*(?:ID|编号)\s*[:：]\s*(.+)$/i.exec(line);
    if (idField && idField[1] !== undefined && CODE_REVIEW_ID_RE.test(idField[1].trim())) {
      declaredIds.add(idField[1].trim());
    }
  }
  for (const injectedId of input.injectedOpenIds) {
    if (!declaredIds.has(injectedId)) {
      violations.push({
        code: "ledger_missing_injected_id",
        expected: `the Issue Ledger restates injected id "${injectedId}" with its current status`,
        actual: `id "${injectedId}" is not restated`,
        location: "## Issue Ledger",
      });
    }
  }

  // Gate data: `Open blocking: <n>` / `Open ids: <ids|None>` (V7) — evaluated
  // ONLY when the caller explicitly asked for it (`gateData: "check"`, 238
  // CR-2-2). The review-declaration gate is the ONLY "check" call site and it
  // archives the verdict; settle and every post-review consumer pass "skip"
  // so a fixer's LEGAL ledger-cell edit (which stales the write-protected
  // gate-data lines) can never re-condemn the report against its own V7.
  const derivedGate = deriveGateDataFromRecords(ledger.records);
  if (input.gateData === "check") {
    const debtIds = derivedGate.openIds;
    const blockingCount = derivedGate.openBlocking;
    const gate = extractGateDataLines(content);
    if (!gate.openBlocking || Number.isNaN(gate.openBlocking.declared)) {
      violations.push({
        code: "open_blocking_mismatch",
        expected: "a trailing `Open blocking: <n>` gate-data line (the Blocker/High open row count)",
        actual: gate.openBlocking ? gate.openBlocking.raw : "line missing",
        location: "gate data",
      });
    } else if (gate.openBlocking.declared !== blockingCount) {
      violations.push({
        code: "open_blocking_mismatch",
        expected: `Open blocking: ${blockingCount} (from the Issue Ledger)`,
        actual: `Open blocking: ${gate.openBlocking.raw}`,
        location: "gate data",
      });
    }
    if (!gate.openIds) {
      violations.push({
        code: "open_ids_mismatch",
        expected: "a trailing `Open ids: <id,...|None>` gate-data line",
        actual: "line missing",
        location: "gate data",
      });
    } else {
      const declaredSet = [...gate.openIds.ids].sort();
      const actualSet = [...debtIds].sort();
      const same = declaredSet.length === actualSet.length && declaredSet.every((id, i) => id === actualSet[i]);
      if (!same) {
        violations.push({
          code: "open_ids_mismatch",
          expected: `Open ids: ${actualSet.length > 0 ? actualSet.join(",") : "None"}`,
          actual: `Open ids: ${gate.openIds.raw}`,
          location: "gate data",
        });
      }
    }
  }

  // V2 + V8 — the verdict must be parseable and never contradict the blocking set.
  const verdict = parseReportVerdict(content);
  if (verdict === undefined) {
    violations.push({
      code: "verdict_unparsable",
      expected: "a parseable verdict line (`结论：通过` / `结论：不通过` / `Verdict: PASS|FAIL`)",
      actual: "no parseable verdict line",
      location: "## 结论",
    });
  } else if (verdict === "pass" && derivedGate.openBlocking > 0) {
    violations.push({
      code: "verdict_blocking_conflict",
      expected: "a PASS verdict with an empty blocking set (contract §3) — fix the issues or declare 不通过/FAIL",
      actual: `verdict=pass with ${derivedGate.openBlocking} open Blocker/High issue(s)`,
      location: "## 结论",
    });
  }

  // V14 — the round identity: the on-disk report family must contain THIS round.
  if (input.siblingRoundIndices !== undefined && input.siblingRoundIndices.length > 0
    && !input.siblingRoundIndices.includes(round)) {
    violations.push({
      code: "round_identity_mismatch",
      expected: `the on-disk report family to contain round ${round} (Code_Review_*_${round}.md)`,
      actual: `on-disk rounds: ${[...input.siblingRoundIndices].sort((a, b) => a - b).join(", ")}`,
      location: "review directory",
    });
  }

  return violations;
}
