/**
 * @module auto-pipeline/review-no-progress
 * Review/fix loop no-progress detection, ledger accounting and early stop.
 *
 * Facts (boundaries):
 * - loop identity: the review/fix ledger (`meta.reviewLedger.designReview →
 *   "reviewFix"`) NEVER mixes with the design-review loop's own ledger
 *   (`meta.designReview.progressLedger`): `evaluateNoProgress` pins the loop
 *   and a mismatch reads as progress (`no_progress_loop_mismatch` upstream).
 * - parseReviewFindings supports BOTH shapes of the shipped review report:
 *   the bullet-list template (`### <issue heading>` plus severity / status /
 *   evidence field lines, bilingual aliases accepted) and tables with a
 *   severity column. Reports without an ID column get mechanical
 *   `CR-<round>-<n>` ids.
 * - B17: the sidecar read-modify-write lives HERE and at the coordinator /
 *   pipeline-auto only; `round-budget.ts` and `issue-ledger.ts` stay pure.
 * - Question 9 contract: the freeze is signaled (`frozen: true`) so callers
 *   (stage-advancer) return IMMEDIATELY — no reviewPendingFail write, no
 *   routing, no commit on a frozen settle.
 */

import * as fs from "node:fs";
import type { DesignReviewIssueRecord, IssueSeverity, IssueStatus, SessionMeta, PipelineConfig } from "../../types";
import { evaluateNoProgress, computeBlockingOpenSet, isCodeReviewOpenStatus, type NoProgressEvaluation } from "../design-review/issue-ledger";
import { parseLedgerStrict, hasIssueLedgerSection, type StrictLedgerRecord } from "../code-review/report-contract";
import { emitFeedback } from "../feedback/envelope";
import type { ReviewFixProgressLedger } from "../../types";
import { auditAutoDiagnostic } from "./diagnostics";
import { readActiveJobContext } from "./config-overlay";
import { writeJobState } from "./job-state";
import { docsDirsOf } from "../../docs-paths";
import { parseReviewConclusion } from "../../utils/review-conclusion";
import { loadVerifyContractAnchors } from "../../utils/contract-loader";
import { safeWriteAuditLog } from "../../utils/auditLog";

/** Parse one severity token (bilingual aliases included). */
function parseSeverityToken(raw: string): IssueSeverity | undefined {
  const token = raw.trim().toLowerCase();
  if (token === "blocker") return "Blocker";
  if (token === "high") return "High";
  if (token === "medium") return "Medium";
  if (token === "low") return "Low";
  if (token === "阻断" || token === "严重") return "Blocker";
  if (token === "较高" || token === "高") return "High";
  if (token === "中") return "Medium";
  if (token === "低") return "Low";
  return undefined;
}

/** Parse one fix-status token (bilingual). Unknown values read as open. */
function parseFixStatus(raw: string): IssueStatus {
  const token = raw.trim();
  if (/^(已修复|fixed)$/i.test(token)) return "fixed";
  if (/^(接受风险|accepted-risk)$/i.test(token)) return "accepted-risk";
  if (/^(遗留|carry-over|延后)$/i.test(token)) return "carry-over";
  return "open";
}

/**
 * Parse one list-form report block (`### <issue heading>` bullets). An
 * explicit ID field (either alias) WINS over the mechanical
 * `CR-<round>-<n>` default: a report that reuses `CR-1-1` in round 2 keeps that
 * id, which is what makes the cross-round no-progress evaluation able to see a
 * repeated finding instead of a fresh one every round.
 */
function parseListFindings(lines: readonly string[], round: number): DesignReviewIssueRecord[] {
  const records: DesignReviewIssueRecord[] = [];
  let current: DesignReviewIssueRecord | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    const heading = /^#{3,4}\s*问题\s*(\d+)/.exec(trimmed);
    if (heading && heading[1] !== undefined) {
      current = {
        id: `CR-${String(round)}-${String(records.length + 1)}`,
        origin: String(round),
        status: "open",
        text: heading[0].replace(/^#+\s*/, "").trim(),
      };
      records.push(current);
      continue;
    }
    if (current === null) continue;
    const idField = /^[-*]?\s*(?:ID|编号)\s*[:：]\s*(.+)$/i.exec(trimmed);
    if (idField && idField[1] !== undefined) {
      const value = idField[1].trim();
      if (value !== "") current.id = value;
      continue;
    }
    const sev = /^[-*]?\s*(?:等级|severity)\s*[:：]\s*(.+)$/i.exec(trimmed);
    if (sev && sev[1] !== undefined) {
      const value = parseSeverityToken(sev[1]);
      if (value !== undefined) current.severity = value;
      continue;
    }
    const fixStatus = /^[-*]?\s*(?:是否修复|状态)\s*[:：]\s*(.+)$/.exec(trimmed);
    if (fixStatus && fixStatus[1] !== undefined) {
      current.status = parseFixStatus(fixStatus[1]);
      continue;
    }
    const evidence = /^[-*]?\s*(?:证据|evidence)\s*[:：]\s*(.+)$/i.exec(trimmed);
    if (evidence && evidence[1] !== undefined) {
      current.evidence = evidence[1].trim();
    }
  }
  return records;
}

/** Parse one table-form report (the severity column decides the header). */
function parseTableFindings(lines: readonly string[], round: number): DesignReviewIssueRecord[] {
  const records: DesignReviewIssueRecord[] = [];
  let columns: { id?: number; severity?: number; status?: number; evidence?: number; text?: number } | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!/^\|.*\|$/.test(trimmed)) continue;
    if (/^\s*\|[\s:|-]+\|\s*$/.test(trimmed)) continue;
    const cells = trimmed.replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
    if (columns === null) {
      const header = cells.map((c) => c.toLowerCase());
      if (header.some((c) => /^(等级|severity)$/.test(c))) {
        columns = {};
        cells.forEach((c, i) => {
          const name = c.toLowerCase();
          if (name === "id" || name === "编号") columns!.id = i;
          else if (/^(等级|severity)$/.test(name)) columns!.severity = i;
          else if (/^(状态|是否修复|status|fixed)$/.test(name)) columns!.status = i;
          else if (/^(证据|evidence)$/.test(name)) columns!.evidence = i;
          else if (columns!.text === undefined && columns!.severity !== i) columns!.text = i;
        });
        continue;
      }
      continue;
    }
    const severity = columns.severity !== undefined ? parseSeverityToken(cells[columns.severity] ?? "") : undefined;
    if (severity === undefined) continue;
    const rawId = columns.id !== undefined ? (cells[columns.id] ?? "").trim() : "";
    const id = rawId !== "" ? rawId : `CR-${String(round)}-${String(records.length + 1)}`;
    const statusValue = columns.status !== undefined ? (cells[columns.status] ?? "").trim() : "";
    records.push({
      id,
      origin: String(round),
      severity,
      status: statusValue !== "" ? parseFixStatus(statusValue) : "open",
      ...(columns.evidence !== undefined && (cells[columns.evidence] ?? "").trim() !== ""
        ? { evidence: (cells[columns.evidence] ?? "").trim() }
        : {}),
      text: (columns.text !== undefined ? (cells[columns.text] ?? "") : "").trim(),
    });
  }
  return records;
}

/**
 * Parse the review report of ONE round into issue records (both list and
 * table shapes; no ID column ⇒ `CR-<round>-<n>`). Read-only.
 */
export function parseReviewFindings(reportPath: string, round: number): DesignReviewIssueRecord[] {
  let content: string;
  try {
    content = fs.readFileSync(reportPath, "utf-8");
  } catch {
    return [];
  }
  const listRecords = parseListFindings(content.split("\n"), round);
  if (listRecords.length > 0) return listRecords;
  return parseTableFindings(content.split("\n"), round);
}

/** One round's no-progress evaluation result for the review/fix loop. */
export interface ReviewRoundOutcome {
  verdict: NoProgressEvaluation["verdict"];
  streak: number;
  /** True when the loop was FROZEN (`no_progress_detected`) — callers return. */
  frozen: boolean;
}

/** docKey derivation shared by every sidecar mutation (stop-policy parity). */
export function sidecarDocKey(state: { docs: Array<{ doc: string }>; docIndex: number }): string {
  return state.docs[state.docIndex]?.doc ?? String(state.docIndex);
}

/**
 * Read the reviewer's no-progress grace counter for THIS doc (sidecar, once).
 * `null` without an active auto job or on a read failure (human mode: the
 * equity applies immediately — R1-Q5 C).
 */
export function readNoProgressGraceUsed(projectRoot: string, docKey: string): number {
  const active = readActiveJobContext(projectRoot);
  if (active === null) return 0;
  return active.state.counters.noProgressGraceUsed?.[docKey] ?? 0;
}

/**
 * One no-progress round CONSUMES the single observation grace. Failures only
 * audit (`job_state_persist_failed` reuse family) — never block the caller.
 */
export function bumpNoProgressGraceUsed(projectRoot: string, docKey: string): void {
  const active = readActiveJobContext(projectRoot);
  if (active === null) return;
  if (!active.state.counters.noProgressGraceUsed || typeof active.state.counters.noProgressGraceUsed !== "object") {
    active.state.counters.noProgressGraceUsed = {};
  }
  active.state.counters.noProgressGraceUsed[docKey] = (active.state.counters.noProgressGraceUsed[docKey] ?? 0) + 1;
  void writeJobState(projectRoot, active.state).catch((err: unknown) => {
    auditAutoDiagnostic("job_state_persist_failed", "No-progress grace counter write failed.", {
      jobId: active.jobId,
      docKey,
      error: String(err),
    });
  });
}

/**
 * ONE sidecar mirror write for the doc's cumulative
 * design-review round count. Called from the coordinator's dispatch-counting
 * point only; failures only audit (`job_state_persist_failed` family).
 */
export function mirrorSidecarDesignReviewRounds(
  config: PipelineConfig,
  rounds: number,
): void {
  const active = readActiveJobContext(config.projectRoot);
  if (active === null) return;
  const docKey = sidecarDocKey(active.state);
  if (!active.state.counters.designReviewRounds || typeof active.state.counters.designReviewRounds !== "object") {
    active.state.counters.designReviewRounds = {};
  }
  // Monotonic: a mirror never refunds an inherited count.
  const current = active.state.counters.designReviewRounds[docKey] ?? 0;
  active.state.counters.designReviewRounds[docKey] = Math.max(current, rounds);
  void writeJobState(config.projectRoot, active.state).catch((err: unknown) => {
    auditAutoDiagnostic("job_state_persist_failed", "Design-review round budget mirror write failed.", {
      jobId: active.jobId,
      docKey,
      error: String(err),
    });
  });
}

/**
 * The review/fix loop-wide single entry: evaluate one round's outcome, write
 * `meta.reviewLedger`, and freeze ONCE when the open set did not shrink for
 * the granted grace (exhausted).
 *
 * 238 (W5) contract:
 * - the ledger only eats COMPLIANT rounds: the report is parsed STRICTLY
 *   (`parseLedgerStrict`); any contract violation ⇒ NO round fact (no
 *   `reviewLedger` write, no streak, no freeze) and a `progress` outcome —
 *   the executable feedback is emitted by the callers' gates;
 * - `verdict` is REQUIRED (DR-3-6): a PASS round writes the full ledger with
 *   `streak: 0` and is never freeze-evaluated (I3);
 * - the freeze comparison runs on the BLOCKING view only (I4): Medium/Low
 *   debt rides the ledger (`openIds` full) but cannot freeze;
 * - the exhausted freeze is preceded by an attributable, executable feedback
 *   (`feedback_emitted` + `meta.lastFeedback`) — I1.
 *
 * Shuffle contract for callers: `frozen: true` ⇒ IMMEDIATE return —
 * the module already froze (flow state blocked + audit); any routing commit
 * would race the frozen state.
 */
export async function noteReviewRoundOutcome(input: {
  config: PipelineConfig;
  meta: SessionMeta;
  session: {
    getMeta: () => SessionMeta | undefined;
    updateMeta: (patch: Partial<SessionMeta>) => SessionMeta | undefined;
  };
  reportPath: string;
  round: number;
  /**
   * The round's parsed verdict (DR-3-6, REQUIRED): `pass` never freezes; `fail`
   * evaluates the blocking debt. PRODUCTION callers resolve and pass it (via
   * `resolveReviewVerdict`) — an omitted verdict used to fall back to the
   * legacy fail-path silently, which would let a future caller lose the I3
   * (PASS never freezes) guarantee (238 CR-1-4), so the parameter is now
   * mandatory.
   */
  verdict: "pass" | "fail";
}): Promise<ReviewRoundOutcome> {
  const { config, meta, session } = input;

  // 238 (W5/I2): the ledger only eats COMPLIANT rounds. The issue source is
  // the strict `## Issue Ledger` when the report carries one (any contract
  // violation ⇒ NO round fact), and the legacy list/table findings parse
  // otherwise (legacy report shapes keep working at this seam).
  let content: string | null = null;
  try {
    content = fs.readFileSync(input.reportPath, "utf-8");
  } catch {
    content = null;
  }
  if (content === null) {
    await safeWriteAuditLog("review_ledger_skipped_invalid_report", {
      pipelineId: meta.pipelineId,
      stage: "review",
      reportPath: input.reportPath,
      codes: "unreadable",
    }, "warn");
    return { verdict: "progress", streak: 0, frozen: false };
  }
  const strict = parseLedgerStrict(content, input.round);
  if (strict.violations.length > 0) {
    await safeWriteAuditLog("review_ledger_skipped_invalid_report", {
      pipelineId: meta.pipelineId,
      stage: "review",
      reportPath: input.reportPath,
      violationCount: String(strict.violations.length),
      codes: strict.violations.map((v) => v.code).join(","),
    }, "warn");
    return { verdict: "progress", streak: 0, frozen: false };
  }
  // 238 (W5): the issue SOURCE decides the accounting semantics — a strict
  // `## Issue Ledger` round is evaluated on the BLOCKING view (I3/I4); a
  // legacy list/table report keeps the legacy full-openIds accounting
  // (its snapshots carry NO `blockingOpenIds`, so nothing changes for it).
  const useStrictSource = hasIssueLedgerSection(content);
  const records: StrictLedgerRecord[] = useStrictSource
    ? strict.records
    : parseReviewFindings(input.reportPath, input.round).map((r) => ({
        id: r.id,
        severity: r.severity,
        status: r.status as StrictLedgerRecord["status"],
        evidence: r.evidence,
        text: r.text,
      }));

  // The two ledger views (238/DR-1-2 + CR-1-8): openIds FULL, blockingOpenIds
  // derived from the SINGLE predicate source (`computeBlockingOpenSet` in
  // issue-ledger — strict-ledger rounds only, see above).
  const openIds = openIdSet(records);
  const blockingOpenIds = useStrictSource
    ? openIdSet(computeBlockingOpenSet(records))
    : undefined;
  const open = openRecords(records);
  const counts: Partial<Record<IssueSeverity, number>> = {};
  for (const r of open) {
    if (r.severity === undefined) continue;
    counts[r.severity] = (counts[r.severity] ?? 0) + 1;
  }
  const severityById: Record<string, IssueSeverity> = {};
  for (const r of open) {
    if (r.severity !== undefined && r.id !== undefined) severityById[r.id] = r.severity;
  }
  const next = {
    loop: "reviewFix" as const,
    openIds,
    blockingOpenIds,
    severityCounts: counts,
    severityById,
  };
  const prev = meta.reviewLedger;

  // 238 (I3/DR-3-6): a PASS round resets the streak and NEVER freezes — the
  // full ledger (with the Medium/Low debt) is still written for visibility.
  if (input.verdict === "pass") {
    const roundIndexPass = meta.reviewRound?.index ?? input.round;
    session.updateMeta({
      reviewLedger: {
        loop: "reviewFix",
        roundIndex: roundIndexPass,
        pipelineId: meta.pipelineId ?? "unknown",
        openIds: next.openIds,
        ...(blockingOpenIds !== undefined ? { blockingOpenIds } : {}),
        severityCounts: counts,
        severityById,
        streak: 0,
      },
    });
    return { verdict: "progress", streak: 0, frozen: false };
  }

  const activeCtx = readActiveJobContext(config.projectRoot);
  const docKey = activeCtx !== null ? sidecarDocKey(activeCtx.state) : "default";
  const graceUsed = activeCtx !== null ? (readNoProgressGraceUsed(config.projectRoot, docKey) ?? 0) : 0;
  // ONE observation round for the first flat round; the second
  // consecutive flat round freezes (effective grace 0 after consumption).
  const effectiveGrace = graceUsed >= 1 ? 0 : 1;

  const evaluation = evaluateNoProgress(prev, next, effectiveGrace);
  const roundIndex = meta.reviewRound?.index ?? input.round;
  const ledger: ReviewFixProgressLedger = {
    loop: "reviewFix",
    roundIndex,
    pipelineId: meta.pipelineId ?? "unknown",
    openIds: next.openIds,
    ...(blockingOpenIds !== undefined ? { blockingOpenIds } : {}),
    severityCounts: counts,
    severityById,
    streak: evaluation.streak,
  };
  session.updateMeta({ reviewLedger: ledger });

  if (evaluation.verdict === "no-progress" && activeCtx !== null) {
    bumpNoProgressGraceUsed(config.projectRoot, docKey);
  }
  if (evaluation.verdict === "exhausted") {
    // 238 (I1/W5): the freeze MUST be preceded by attributable, executable
    // feedback — the model learns WHICH blocking ids to repair and where.
    await emitFeedback({
      envelope: {
        code: "no_progress_detected",
        expected:
          "the round's BLOCKING open set to shrink — fix every Blocker/High issue (or re-disposition it in the ledger with a legal status), then re-enter review",
        actual:
          `the blocking open set did not shrink for ${evaluation.streak} consecutive round(s) (streak=${evaluation.streak}, grace=${effectiveGrace}); blocking ids: ${(next.blockingOpenIds ?? next.openIds).join(",") || "none"}`,
        location: input.reportPath,
        fixTarget:
          "route to fix and repair the blocking issues listed above; the ledger status/evidence columns are the only report fields you may rewrite",
        ownerStage: "fix",
      },
      meta,
      session: input.session,
    });
    const { freezeAndPrompt } = await import("../flow-state");
    const flowCtx = { session: input.session } as Parameters<typeof freezeAndPrompt>[0];
    await freezeAndPrompt(flowCtx, meta, "no_progress_detected", config);
    return { verdict: evaluation.verdict, streak: evaluation.streak, frozen: true };
  }
  return { verdict: evaluation.verdict, streak: evaluation.streak, frozen: false };
}

/** Debt view helper: records whose status keeps them in the open set (the SINGLE predicate source, 238 CR-1-6/CR-1-8). */
function openRecords(records: readonly StrictLedgerRecord[]): StrictLedgerRecord[] {
  return records.filter((r) => isCodeReviewOpenStatus(r.status));
}

/** Declared ids of a record view (rows without an id cannot be tracked). */
function openIdSet(records: readonly StrictLedgerRecord[]): string[] {
  return openRecords(records)
    .map((r) => r.id)
    .filter((id): id is string => id !== undefined);
}

/**
 * 238 (DR-3-6): resolve the CURRENT round's review verdict from its report —
 * reuses `parseReviewConclusion` + the deployed verify.md `runtime: verdict`
 * anchor (exact-path mode). Unparseable/unavailable ⇒ `"fail"`: the caller
 * evaluates the fail path (never a freeze-by-PASS on an unreadable report).
 */
export async function resolveReviewVerdict(
  config: PipelineConfig,
  meta: SessionMeta,
  reportPath: string,
): Promise<"pass" | "fail"> {
  const { anchors } = await loadVerifyContractAnchors(config, "review");
  const verdict = await parseReviewConclusion(
    config.projectRoot,
    anchors,
    docsDirsOf(config).reviewDir,
    { expectedPath: reportPath },
  );
  return verdict?.verdict === "pass" ? "pass" : "fail";
}
