/**
 * @module design-review/issue-ledger
 * PURE issue-ledger primitives for the review-loop convergence feature.
 *
 * What lives here — and nothing else:
 * - header-aware parsing of the `## Issues` and `## Issue Ledger` report
 *   sections into {@link DesignReviewIssueRecord}s (four columns
 *   `ID/severity/evidence/summary` selected BY NAME; legacy 3-column tables
 *   and bullet lists fall back to the previous heuristics);
 * - sentinel-first filtering: exact whole-item no-issue sentinels (bilingual)
 *   are stripped BEFORE any record is constructed;
 * - stable issue id allocation, severity/open-set computation and the
 *   cross-round no-progress evaluation (F4).
 *
 * Pure over parameters: no I/O, no meta access, no clock reads, no side
 * effects. Verifier/severity-gate policy lives in the verifier (Phase 1);
 * persistence lives in the coordinator only (B17/B9).
 */

import type {
  DesignReviewIssueRecord,
  IssueSeverity,
  IssueStatus,
  ReviewProgressSnapshot,
} from "../../types";

/** Exact whole-item sentinels meaning "no issues" (same values as the verifier). */
export const NO_ISSUE_SENTINELS: ReadonlySet<string> = new Set([
  "none",
  "无",
  "n/a",
  "not applicable",
]);

/** Severities that fail the design-review verdict when present (F1 blocking set). */
const BLOCKING_SEVERITIES: ReadonlySet<IssueSeverity> = new Set(["Blocker", "High"]);

/** Statuses that CLOSE an issue; anything else (unknown/legacy) stays open. */
const CLOSED_STATUSES: ReadonlySet<IssueStatus> = new Set(["fixed", "accepted-risk"]);

/**
 * 238 (W1/V4): the SINGLE-SOURCE status vocabulary — exact raw spellings
 * (case-SENSITIVE, only `trim()` applied) mapped to their normalized value.
 * Fed by review-loop-contract §4/§5.1 and the shipped report template:
 * `disputed` (§5.1 `Disputed`/`争议`) is a code-review FIX disposition, not a
 * design-review `IssueStatus` — the design-review seam keeps its legacy
 * "unknown ⇒ open" behaviour for it (CO-1).
 *
 * Explicitly NOT accepted (⇒ `status_unknown` + corrective feedback, never a
 * silent normalization): `accepted risk` (lowercase + space), `resolved`,
 * `done`, `N/A`.
 */
export const ISSUE_STATUS_VOCABULARY: Readonly<Record<string, "open" | "fixed" | "carry-over" | "accepted-risk" | "disputed">> = {
  "open": "open",
  "fixed": "fixed",
  "Fixed": "fixed",
  "已修复": "fixed",
  "carry-over": "carry-over",
  "accepted-risk": "accepted-risk",
  "Accepted risk": "accepted-risk",
  "接受风险": "accepted-risk",
  "待修复": "open",
  "Disputed": "disputed",
  "争议": "disputed",
};

/** Normalized status union: the design-review `IssueStatus` values plus the §5.1 `disputed` fix disposition. */
export type NormalizedIssueStatus = IssueStatus | "disputed";

/** Human-readable vocabulary listing for corrective feedback (`expected` field). */
export const ISSUE_STATUS_VOCABULARY_TEXT = Object.keys(ISSUE_STATUS_VOCABULARY).join(" | ");

/**
 * 238 (W1/V4): normalize ONE status cell against the shipped vocabulary.
 * Exact match after `trim()` ONLY — case-sensitive, no hyphen/space
 * interchangeable, no silent normalization. `undefined` = unknown word (the
 * caller decides: the code-review validator reports `status_unknown`, the
 * design-review `parseStatusCell` keeps its legacy open fallback).
 */
export function normalizeIssueStatus(raw: string): NormalizedIssueStatus | undefined {
  return ISSUE_STATUS_VOCABULARY[raw.trim()];
}

/** Table separator row (`| --- | --- |`). */
const TABLE_SEPARATOR_RE = /^\s*\|[\s:|-]+\|\s*$/;

/** Markdown table row → trimmed cells. */
const TABLE_ROW_RE = /^\s*\|(.+)\|\s*$/;

/** Markdown bullet / ordered-list item → item text. */
const BULLET_RE = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/;

/** Stable issue id prefix used for design-review reports. */
export const DESIGN_ISSUE_ID_PREFIX = "DR";

/** Header-name aliases accepted in the first table row (evaluated lowercased). */
const HEADER_ALIASES: Readonly<Record<"id" | "severity" | "status" | "evidence" | "summary", readonly string[]>> = {
  id: ["id", "编号"],
  severity: ["severity", "等级", "级别"],
  status: ["status", "状态"],
  evidence: ["evidence", "证据"],
  summary: ["summary", "issue", "问题", "描述", "说明"],
};

/** Selected column indexes inside one table (absent ⇒ column not declared). */
interface LedgerColumns {
  id?: number;
  severity?: number;
  status?: number;
  evidence?: number;
  summary?: number;
}

/** True when the whole item is an exact no-issue sentinel (bilingual). */
export function isNoIssueSentinel(text: string): boolean {
  return NO_ISSUE_SENTINELS.has(text.replace(/\*\*|__/g, "").trim().toLowerCase());
}

/** True when the severity is BLOCKING (Blocker/High). Missing ⇒ not blocking. */
export function isBlockingSeverity(severity?: IssueSeverity): boolean {
  return severity !== undefined && BLOCKING_SEVERITIES.has(severity);
}

/** True when the record carries non-empty evidence text. */
export function hasEvidence(record: { evidence?: string }): boolean {
  return (record.evidence ?? "").trim() !== "";
}

/** Display-level blocking predicate (`isBlockingSeverity` on the record). */
export interface DesignReviewIssueRecordLike {
  severity?: IssueSeverity;
}

/** True when the record is blocking (display only; the verifier owns the gate). */
export function isBlocking(record: DesignReviewIssueRecordLike): boolean {
  return isBlockingSeverity(record.severity);
}

/** Normalize one table cell for comparison (strip markdown/bold/backticks). */
function normalizeCell(raw: string | undefined): string {
  return (raw ?? "").replace(/[`*_]|__/g, "").trim().toLowerCase();
}

/** Detect a header row and map column names to indexes; `null` when not a header. */
function detectHeaderColumns(cells: readonly string[]): LedgerColumns | null {
  const columns: LedgerColumns = {};
  for (let i = 0; i < cells.length; i += 1) {
    const name = normalizeCell(cells[i]);
    for (const [key, aliases] of Object.entries(HEADER_ALIASES) as Array<
      [keyof LedgerColumns, readonly string[]]
    >) {
      if (columns[key] === undefined && aliases.includes(name)) {
        columns[key] = i;
      }
    }
  }
  return columns.id !== undefined || columns.severity !== undefined ? columns : null;
}

/** Resolve the summary text of one data row (declared column or legacy heuristic). */
function resolveSummaryText(columns: LedgerColumns | null, cells: readonly string[]): string {
  if (columns !== null) {
    const index = columns.summary ?? columns.id;
    if (index === undefined) return "";
    return (cells[index] ?? "").trim();
  }
  // Legacy heuristic: 3-column tables carry the issue text in the second cell.
  return cells.length >= 2 ? (cells[1] ?? "").trim() : (cells[0] ?? "").trim();
}

/** Read a legal severity from a cell. Missing/illegal values stay `undefined` (verifier rejects). */
function parseSeverityCell(columns: LedgerColumns | null, cells: readonly string[]): IssueSeverity | undefined {
  if (columns?.severity === undefined) return undefined;
  const value = normalizeCell(cells[columns.severity]);
  if (value === "blocker") return "Blocker";
  if (value === "high") return "High";
  if (value === "medium") return "Medium";
  if (value === "low") return "Low";
  return undefined;
}

/**
 * Read a legal status from a cell; absent/unknown ⇒ `open` (normalization).
 * 238 (Phase 1): delegates to the single-source `normalizeIssueStatus`
 * vocabulary first, then keeps the LEGACY case-insensitive alias fallback
 * (CO-1: the design-review loop's "unknown → open" behaviour is unchanged —
 * notably the lowercase `accepted risk` incident spelling still reads as
 * open here; the strict code-review validator is the one that rejects it).
 */
function parseStatusCell(columns: LedgerColumns | null, cells: readonly string[]): IssueStatus {
  if (columns?.status === undefined) return "open";
  const raw = cells[columns.status] ?? "";
  const normalized = normalizeIssueStatus(raw);
  if (normalized !== undefined && normalized !== "disputed") return normalized;
  const value = normalizeCell(raw);
  if (value === "fixed" || value === "已修复") return "fixed";
  if (value === "carry-over" || value === "遗留" || value === "延后") return "carry-over";
  if (value === "accepted-risk" || value === "接受风险") return "accepted-risk";
  return "open";
}

/** Read the evidence cell; empty ⇒ `undefined` (missing evidence blocks blocking severities). */
function parseEvidenceCell(columns: LedgerColumns | null, cells: readonly string[]): string | undefined {
  if (columns?.evidence === undefined) return undefined;
  const value = (cells[columns.evidence] ?? "").trim();
  return value !== "" ? value : undefined;
}

/**
 * Allocate the next stable issue id (`{prefix}-{round}-{n}`) after the ids
 * already used for the same prefix+round. Ordinals are per (prefix, round) —
 * a new round restarts at 1 — and duplicates are skipped.
 */
export function nextIssueId(
  prefix: string,
  round: number,
  existing: readonly DesignReviewIssueRecord[] | readonly string[],
): string {
  let max = 0;
  const pattern = new RegExp(`^${prefix}-${round}-(\\d+)$`);
  const ids = existing.map((e) => (typeof e === "string" ? e : e.id));
  for (const id of ids) {
    const m = pattern.exec(id.trim());
    if (m && m[1] !== undefined) max = Math.max(max, Number(m[1]));
  }
  return `${prefix}-${round}-${max + 1}`;
}

/** Ensure an id is unique against the records collected so far. */
function dedupeId(rawId: string, round: number, existing: readonly DesignReviewIssueRecord[]): string {
  const taken = new Set(existing.map((r) => r.id));
  if (!taken.has(rawId)) return rawId;
  return nextIssueId(DESIGN_ISSUE_ID_PREFIX, round, existing);
}

/** Derive the origin round from a stable issue id, else use the parsed round. */
function originFromId(id: string, round: number): string {
  const m = /^[A-Za-z]+-(\d+)-\d+$/.exec(id.trim());
  return m && m[1] !== undefined ? m[1] : String(round);
}

/** Build one record from a table data row (columns may be legacy `null`). */
function buildRecordFromCells(
  cells: readonly string[],
  columns: LedgerColumns | null,
  round: number,
  existing: readonly DesignReviewIssueRecord[],
): DesignReviewIssueRecord | null {
  const text = resolveSummaryText(columns, cells);
  if (text === "" || text.toLowerCase() === "issue" || isNoIssueSentinel(text)) return null;
  const rawId = columns?.id !== undefined ? (cells[columns.id] ?? "").trim() : "";
  const id = rawId !== "" ? dedupeId(rawId, round, existing) : nextIssueId(DESIGN_ISSUE_ID_PREFIX, round, existing);
  return {
    id,
    origin: originFromId(id, round),
    ...(columns?.severity !== undefined
      ? { severity: parseSeverityCell(columns, cells) }
      : {}),
    status: parseStatusCell(columns, cells),
    ...(columns?.evidence !== undefined ? { evidence: parseEvidenceCell(columns, cells) } : {}),
    text,
  };
}

/**
 * Single-pass scan of an `## Issues`-style section body (shared internal).
 * Mirrors the historical verifier item enumeration EXACTLY (inert lines
 * already stripped upstream): markdown separator/heading/blank rows are
 * skipped, table data rows resolve their summary cell (declared column or the
 * legacy `cells[1]` heuristic), bullets and bare lines count as items, and
 * exact whole-item sentinels are stripped BEFORE record construction.
 */
function walkIssuesSection(
  lines: readonly string[],
  round: number,
): { records: DesignReviewIssueRecord[]; sentinelPresent: boolean; rawItemCount: number } {
  const records: DesignReviewIssueRecord[] = [];
  let columns: LedgerColumns | null = null;
  let sentinelPresent = false;
  let rawItemCount = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    // Markdown column separator (`| --- |`) is never a header and never data.
    if (TABLE_SEPARATOR_RE.test(trimmed)) continue;
    const tableRow = trimmed.match(TABLE_ROW_RE);
    if (tableRow && tableRow[1] !== undefined) {
      const cells = tableRow[1].split("|").map((c) => c.trim());
      const first = cells[0]?.toLowerCase() ?? "";
      if (columns === null) {
        const detected = detectHeaderColumns(cells);
        if (detected !== null) {
          columns = detected;
          continue;
        }
      }
      // Degenerate header-like rows are neither items nor data (legacy guard).
      if (first === "#" || first === "issue" || first === "问题" || first === "") continue;
      const text = resolveSummaryText(columns, cells);
      // Legacy count parity: only rows that produced a candidate item text
      // (sentinels included) enter the raw count.
      if (text !== "" && text.toLowerCase() !== "issue") rawItemCount += 1;
      if (text === "" || text.toLowerCase() === "issue" || isNoIssueSentinel(text)) {
        if (text !== "" && isNoIssueSentinel(text)) sentinelPresent = true;
        continue;
      }
      const record = buildRecordFromCells(cells, columns, round, records);
      if (record !== null) records.push(record);
      continue;
    }
    // Bullet / ordered item / bare line — the no-issue sentinel is written this
    // way and MUST be visible (stripped BEFORE record construction).
    const bullet = trimmed.match(BULLET_RE);
    const text = (bullet && bullet[1] !== undefined ? bullet[1] : trimmed).trim();
    rawItemCount += 1;
    if (isNoIssueSentinel(text)) {
      sentinelPresent = true;
      continue;
    }
    records.push({
      id: nextIssueId(DESIGN_ISSUE_ID_PREFIX, round, records),
      origin: String(round),
      status: "open",
      text,
    });
  }
  return { records, sentinelPresent, rawItemCount };
}

/**
 * Result of scanning one `## Issues` section body in a single pass.
 * `rawItemCount` counts candidate items INCLUDING sentinel lines — the
 * verifier's "PASS without an explicit sentinel" rule needs that raw view.
 */
export interface IssueSectionScan {
  /** Normalized records (sentinels stripped, defaults applied). */
  records: DesignReviewIssueRecord[];
  /** True when an exact whole-item no-issue sentinel line/cell is present. */
  sentinelPresent: boolean;
  /** Candidate item count including sentinel lines (excludes headers/separators). */
  rawItemCount: number;
}

/**
 * Shared single-pass scan for both report sections (verifier entry point).
 */
export function scanIssuesSection(
  lines: readonly string[],
  round: number,
): IssueSectionScan {
  return walkIssuesSection(lines, round);
}

/**
 * Parse a `## Issues` section body into normalized records. Header-aware
 * (`ID/severity/evidence/summary` by name); legacy 3-column tables and bullets
 * fall back to the previous heuristics (`cells[1]`, id generated, status open).
 * Sentinel rows/items never become records.
 */
export function parseIssuesSection(
  lines: readonly string[],
  round: number,
): DesignReviewIssueRecord[] {
  return walkIssuesSection(lines, round).records;
}

/**
 * Parse a `## Issue Ledger` section body (same contract plus the `status`
 * column; absent/unknown status ⇒ `open`).
 */
export function parseIssueLedgerSection(
  lines: readonly string[],
  round: number,
): DesignReviewIssueRecord[] {
  return walkIssuesSection(lines, round).records;
}

/**
 * Severity histogram over records with a declared severity (F1/binding).
 * Unspecified keys stay absent (no zero-filled noise).
 */
export function severityCounts(
  records: readonly DesignReviewIssueRecord[],
): Partial<Record<IssueSeverity, number>> {
  const counts: Partial<Record<IssueSeverity, number>> = {};
  for (const record of records) {
    if (record.severity === undefined) continue;
    counts[record.severity] = (counts[record.severity] ?? 0) + 1;
  }
  return counts;
}

/**
 * Compute the cross-round OPEN set (F2 closure): issues whose status is
 * `open`/`carry-over`, unknown or absent stay open; only
 * `fixed`/`accepted-risk` leave the set.
 */
export function computeOpenSet(records: readonly DesignReviewIssueRecord[]): DesignReviewIssueRecord[] {
  return records.filter(
    (r) => r.status === undefined || !CLOSED_STATUSES.has(r.status as IssueStatus),
  );
}

/**
 * 238 (CR-1-6/CR-1-8): the code-review contract OPEN predicate — the SINGLE
 * source for the review/fix loop's debt view (the report-contract gate data
 * AND the no-progress ledger accounting). Only `open` (and an UNKNOWN status,
 * fail-closed) stays in the open set:
 * - `fixed` / `accepted-risk` / `carry-over` leave it — the shipped template
 *   and contract §6 count rows whose `Status` is `open`;
 * - the §5.1 `disputed` disposition is NOT open debt: a dispute is escalated
 *   to the owner, never silently blocking.
 * (The design-review loop keeps `computeOpenSet`'s legacy full-debt
 * semantics — carry-over stays open there, CO-1.)
 */
export function isCodeReviewOpenStatus(status: NormalizedIssueStatus | undefined): boolean {
  return status === undefined || status === "open";
}

/** Minimal record shape the code-review blocking view needs. */
export interface OpenSetRecordLike {
  status?: NormalizedIssueStatus;
  severity?: IssueSeverity;
}

/**
 * 238 (W5/DR-1-2 + CR-1-8): the BLOCKING subset of the code-review open set —
 * only records whose severity is Blocker/High AND whose status keeps them
 * open (via {@link isCodeReviewOpenStatus}, the single predicate source).
 * The freeze decision reads THIS view; the design-review loop's full open
 * set (`computeOpenSet`) keeps its complete-debt semantics untouched.
 */
export function computeBlockingOpenSet<T extends OpenSetRecordLike>(records: readonly T[]): T[] {
  return records.filter((r) => isBlockingSeverity(r.severity) && isCodeReviewOpenStatus(r.status));
}

/** Evaluation outcome of the cross-round no-progress check (F4). */
export interface NoProgressEvaluation {
  verdict: "progress" | "no-progress" | "exhausted";
  /** Consecutive no-progress rounds INCLUDING the current one (0 ⇒ progress). */
  streak: number;
}

/**
 * Evaluate one round against the STORED previous ledger (F4 / R3-Q4 B):
 * - no previous snapshot OR a different `loop` identity ⇒ progress with
 *   streak 0 (callers audit `no_progress_loop_mismatch`);
 * - the outstanding debt genuinely SHRANK ⇒ progress (streak resets);
 * - otherwise the streak extends by 1 and turns `exhausted` once the
 *   granted grace rounds are used up (`streak > grace`).
 *
 * "Shrank" means the DEBT shrank, not that ids moved (review issue 23):
 * replacing one blocker with another while the rest of the open set survives
 * is NOT progress, because the blocking set never shrank.
 *
 * Documented identity variant: a pair with NO surviving id at all is not
 * id-comparable — the shipped per-round reports re-derive mechanical
 * `DR-<round>-<n>` / `CR-<round>-<n>` names unless the report declares
 * explicit ids, so a fully disjoint pair carries an id-generation artifact
 * rather than evidence of a non-shrinking debt. Such a pair falls back to the
 * historical count rule (smaller ⇒ progress, flat/grown ⇒ no progress).
 * Reports that declare or restate ids make the identity comparable and
 * therefore trigger the strict rule above.
 */
export function evaluateNoProgress(
  prev: ReviewProgressSnapshot | undefined,
  next: ReviewProgressSnapshot,
  grace: number,
): NoProgressEvaluation {
  if (prev === undefined || prev.loop !== next.loop) {
    return { verdict: "progress", streak: 0 };
  }
  // 238 (I4): only the BLOCKING debt can freeze — a round whose DECLARED
  // blocking view is empty (Medium/Low debt only) is always progress, streak
  // reset. Legacy snapshots without `blockingOpenIds` (design-review ledgers
  // and pre-238 review ledgers) keep the full-openIds comparison verbatim.
  if (next.blockingOpenIds !== undefined && next.blockingOpenIds.length === 0) {
    return { verdict: "progress", streak: 0 };
  }
  // 238 (W5/I3): the comparison runs on the BLOCKING view; a side without
  // the field falls back to its full `openIds` (one-shot legacy fallback).
  const prevDebt = prev.blockingOpenIds ?? prev.openIds;
  const nextDebt = next.blockingOpenIds ?? next.openIds;
  if (didDebtShrink(prevDebt, nextDebt)) {
    return { verdict: "progress", streak: 0 };
  }
  const streak = (prev.streak ?? 0) + 1;
  if (streak > grace) return { verdict: "exhausted", streak };
  return { verdict: "no-progress", streak };
}

/**
 * Did the outstanding debt genuinely shrink? TRUE when the next open count is
 * strictly smaller AND:
 * - no id survived ⇒ the count alone is the only available evidence;
 * - otherwise the remaining ids must be a PROPER SUBSET of the previous set
 *   (a disappearing blocker that was REPLACED by a new one is not shrinkage).
 */
function didDebtShrink(prevOpenIds: readonly string[], nextOpenIds: readonly string[]): boolean {
  if (nextOpenIds.length >= prevOpenIds.length) return false;
  const prevSet = new Set(prevOpenIds);
  const comparable = nextOpenIds.some((id) => prevSet.has(id));
  if (!comparable) return true;
  return nextOpenIds.every((id) => prevSet.has(id));
}
