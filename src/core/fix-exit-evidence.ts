/**
 * @module fix-exit-evidence
 * 238 (W9/W12): the ONE exit-evidence guard shared by BOTH fix exits —
 * `verify-advance.applyVerifyPass` (hook settle + `pipeline_verify`) and the
 * `stage_advance` direct exit. A bound fix exit can never bypass the check by
 * picking a different entry point (DR-1-5).
 *
 * Checked in order (plan Phase 4 task 4):
 *   a) the review-report write WHITELIST (identity-bound baseline, with the
 *      first protected difference);
 *   b) the injected-id DISPOSITIONS: `undefined` ⇒ `fix_injected_ids_missing`
 *      (a REVIEW-side capture defect), `[]` ⇒ pass (`fix_injected_ids_empty`
 *      marker), otherwise every injected id must carry a legal three-value
 *      disposition (§5.1; `Disputed` must be escalated to the owner). A
 *      baseline body WITHOUT an `## Issue Ledger` section (pre-238 list-form
 *      report) skips b) (`fix_disposition_legacy_seam_skipped`); a hash-only
 *      baseline audits `fix_disposition_ledger_presence_unverified` and stays
 *      fail-closed to "require";
 *   c) the `**no-op**:` declaration legality;
 *   d) the commit evidence (`readSummaryCommitIds` + `checkCommitProof`) —
 *      skipped for a compliant no-op.
 *
 * BLOCKING (238 CR-2-1 ruling 2): `fix_report_edit_violation`,
 * `fix_baseline_path_unresolved`, `fix_disposition_missing`,
 * `fix_disposition_invalid` — an undisposed injected debt can never leave
 * fix. The remaining codes are W9/R1-Q6 FEEDBACK: the exit proceeds, the
 * executable feedback is emitted, and the completion gate ④ stays the hard
 * stop.
 *
 * Every violation maps to a complete `FeedbackEnvelope` (ownerStage "fix";
 * `fix_injected_ids_missing` and the structural `fix_disposition_missing` are
 * REVIEW-side defects) and is emitted BEFORE the exit is refused — I1 (no
 * hard stop without feedback). The a)/b) feedback copy names the CELL-level
 * editable surface and NEVER instructs a gate-data sync (CR-2-2: the
 * `Open blocking:` / `Open ids:` lines are write-protected and V7 is not
 * re-evaluated after review closed).
 */

import * as fs from "node:fs/promises";
import type { ExecFn, PipelineConfig, SessionMeta } from "../types";
import type { FeedbackEnvelope } from "./feedback/envelope";
import { emitFeedback } from "./feedback/envelope";
import { checkFixReportWriteWhitelist, FIX_REPORT_EDIT_VIOLATION_MESSAGE } from "./fix-report-write-guard";
import { parseLedgerStrict, hasIssueLedgerSection, type StrictLedgerRecord } from "./code-review/report-contract";
import { normalizeIssueStatus } from "./design-review/issue-ledger";
import { codeReviewDocFileName, docsDirsOf, reqBaseFromRequirementDoc } from "../docs-paths";
import { readSummaryCommitIds } from "./stage-evidence";
import { checkCommitProof } from "./commit-proof";
import { safeWriteAuditLog } from "../utils/auditLog";

/** One fix-exit violation: machine code + human detail + the mapped envelope. */
export interface FixExitViolation {
  code: string;
  detail: string;
  envelope: FeedbackEnvelope;
  /**
   * TRUE = the exit must be REFUSED (238 CR-2-1 ruling 2: the protected-body
   * whitelist family AND the two disposition codes — an undisposed injected
   * debt can never leave fix). The non-blocking rest (injected-id capture,
   * no-op, commit evidence) is W9/R1-Q6 FEEDBACK: the exit proceeds, the
   * executable feedback is emitted, and the completion gate ④ stays the hard
   * stop.
   */
  blocking: boolean;
}

/**
 * The `**no-op**:` declaration of a fix summary (plan task 6): a STANDALONE
 * line `**no-op**: <reason>` with a reason of at least 10 characters.
 * `null` = no declaration (the commit evidence decides instead).
 */
export function readNoOpDeclaration(summaryContent: string): { reason: string } | null {
  const m = /^\*\*no-op\*\*:\s*(.+)$/m.exec(summaryContent);
  if (!m || m[1] === undefined) return null;
  return { reason: m[1].trim() };
}

/** Minimum `**no-op**:` reason length (plan task 6). */
export const NO_OP_REASON_MIN = 10;

/**
 * The shared fix-exit evidence check. Emits one executable feedback per
 * violation (via `emitFeedback`) and audits `fix_exit_invalid` with the
 * violation codes — the callers only branch on the returned list.
 */
export async function checkFixExitEvidence(
  config: PipelineConfig,
  meta: SessionMeta,
  deps?: {
    execFn?: ExecFn;
    /** Session adapter — persists the I1 per-visit feedback marker. */
    session?: { updateMeta: (patch: Partial<SessionMeta>) => SessionMeta | undefined };
  },
): Promise<FixExitViolation[]> {
  const violations: FixExitViolation[] = [];
  // 238 (CR-2-1 ruling 2): an UNDISPOSED injected debt BLOCKS the fix exit.
  // Both exits refuse on `v.blocking` only, so the blocking set must contain
  // the two disposition codes — otherwise "never touch the ledger" would be a
  // non-blocking nudge and W9's disposition evidence would never be enforced.
  // `fix_injected_ids_missing` (REVIEW-owned, unsatisfiable by the fixer),
  // `fix_injected_ids_empty`, `fix_commit_unproven` and `fix_no_op_invalid`
  // stay NON-blocking (feedback + the completion gate converge them).
  const BLOCKING_CODES = new Set([
    "fix_report_edit_violation",
    "fix_baseline_path_unresolved",
    "fix_disposition_missing",
    "fix_disposition_invalid",
  ]);
  const push = (code: string, detail: string, ownerStage: FeedbackEnvelope["ownerStage"], fixTarget: string): FixExitViolation => {
    const violation: FixExitViolation = {
      code,
      detail,
      blocking: BLOCKING_CODES.has(code),
      envelope: {
        code,
        expected: EXPECTED_BY_CODE[code] ?? "the fix exit evidence to hold (commit proof or a compliant no-op declaration)",
        actual: detail,
        location: `fix stage visit ${meta.stageStartTime}`,
        fixTarget,
        ownerStage,
      },
    };
    violations.push(violation);
    return violation;
  };

  // ── a) the review-report write whitelist (identity-bound baseline) ──────
  const whitelist = await checkFixReportWriteWhitelist(config, meta);
  if (whitelist !== null) {
    push(
      whitelist.startsWith("fix_baseline_path_unresolved") ? "fix_baseline_path_unresolved" : "fix_report_edit_violation",
      `${FIX_REPORT_EDIT_VIOLATION_MESSAGE} ${whitelist}`,
      "fix",
      // 238 (CR-2-1 ruling 1 + CR-2-2): the ONLY editable surface is the
      // 状态/证据 cells of this round's ledger data rows; the feedback must
      // NEVER ask the fixer to sync the write-protected gate-data lines.
      "restore the review report's protected body — only the 状态/证据 cells of this round's Issue Ledger data rows may change (never the Open blocking:/Open ids: gate-data lines) — then exit fix again",
    );
  }

  // ── b) the injected-id dispositions (DR-2-6 three-state semantics) ──────
  // The check applies to LOOP-ERA fix visits only — a visit with round
  // machinery present (a review round / a captured baseline). A legacy or
  // foreign fix visit (neither) predates the capture and is not refused for
  // a field that never existed.
  const loopEraVisit = meta.reviewRound !== undefined || meta.reviewReportHashAtFixStart !== undefined;
  const injected = meta.fixInjectedOpenIds;
  if (loopEraVisit && injected === undefined) {
    push(
      "fix_injected_ids_missing",
      "no blocking open ids were captured at the review→fix routing (meta.fixInjectedOpenIds is absent) — the fix dispatch lost its debt baseline",
      "review",
      "re-enter review and route to fix again so the blocking open ids are captured with the dispatch",
    );
  } else if (injected !== undefined && injected.length === 0) {
    await safeWriteAuditLog("fix_injected_ids_empty", {
      pipelineId: meta.pipelineId,
      stage: "fix",
      stageStartTime: String(meta.stageStartTime),
    });
  } else if (injected !== undefined) {
    // 238 (CR-2-1 ruling 1, plan Phase 4 task 4): the LEGACY SEAM — a
    // fix-start baseline BODY without an `## Issue Ledger` section is a
    // pre-238 list-form report: it has NO 状态 cell the fixer could legally
    // edit, so demanding a ledger disposition would be unsatisfiable ⇒ skip
    // b) with a warn audit (the "historical reports are not migrated" seam).
    const baselineBody = meta.reviewReportBodyAtFixStart;
    if (baselineBody !== undefined && !hasIssueLedgerSection(baselineBody)) {
      await safeWriteAuditLog("fix_disposition_legacy_seam_skipped", {
        pipelineId: meta.pipelineId,
        stage: "fix",
        stageStartTime: String(meta.stageStartTime),
        reason: "the fix-start baseline body has no `## Issue Ledger` section (pre-238 list-form report) — no 状态 cell is fix-editable",
      }, "warn");
    } else {
      // Modern protocol: dispositions are REQUIRED, read from the CURRENT
      // round report's strict ledger (the single debt authority). When only a
      // hash was captured (a pre-refresh baseline body is missing) the ledger
      // presence at fix start could not be verified — audited, and the check
      // stays fail-closed to "require" (never fail-open to "skip").
      if (baselineBody === undefined) {
        await safeWriteAuditLog("fix_disposition_ledger_presence_unverified", {
          pipelineId: meta.pipelineId,
          stage: "fix",
          stageStartTime: String(meta.stageStartTime),
          reason: "no fix-start baseline body was captured (hash-only baseline) — dispositions stay REQUIRED and are judged from the current round report",
        }, "warn");
      }
      // Every injected id must be restated with a legal three-value disposition.
      // 238 (CR-1-5): the round identity is REQUIRED here — `?? 1` would read a
      // FOREIGN round's report (DR-3-9 forbids the mechanical completion). No
      // recorded round ⇒ the dispositions cannot be resolved at all ⇒ the
      // REVIEW-owned `fix_injected_ids_missing` feedback (never a guess).
      const round = meta.reviewRound?.index;
      if (round === undefined) {
        push(
          "fix_injected_ids_missing",
          "no review round is recorded for this visit (meta.reviewRound is absent) — the round report carrying the injected dispositions cannot be resolved without guessing the round",
          "review",
          "re-enter review so the round is allocated and its report ledger carries the dispositions, then route to fix again",
        );
      } else {
        const reportPath = meta.reviewReportPathAtFixStart
          ?? `${docsDirsOf(config).reviewDir.replace(/\/+$/, "")}/${codeReviewDocFileName(reqBaseFromRequirementDoc(meta.requirementDoc ?? ""), round)}`;
        const abs = reportPath.startsWith("/") ? reportPath : `${config.projectRoot}/${reportPath}`;
        let content: string | null = null;
        try {
          content = await fs.readFile(abs, "utf-8");
        } catch {
          content = null;
        }
        if (content === null) {
          push(
            "fix_injected_ids_missing",
            `the round report carrying the injected dispositions is unreadable (${reportPath})`,
            "review",
            `restore the round report at ${reportPath}, then exit fix again`,
          );
        } else {
          const ledger = parseLedgerStrict(content, round);
          const byId = new Map<string, StrictLedgerRecord>(ledger.records.filter((r) => r.id !== undefined).map((r) => [r.id as string, r]));
          for (const id of injected) {
            const record = byId.get(id);
            if (record === undefined) {
              // Structurally missing (only reachable via an unauthorized
              // report rewrite or a round mismatch — the declaration gate
              // otherwise forces ledger coverage): BLOCKING, REVIEW-owned.
              // The fixer can never satisfy "add a row" (rows are write-
              // protected), so the fixTarget hands the repair back to review.
              push(
                "fix_disposition_missing",
                `injected id "${id}" is not restated in the round report ledger with its current disposition`,
                "review",
                `restore the ledger row for "${id}" in the round report, or re-enter review to re-issue a report whose ledger covers it — row additions are write-protected for the fix stage (never edit the gate-data lines)`,
              );
              continue;
            }
            const normalized = record.status === undefined ? undefined : normalizeIssueStatus(String(record.status));
            if (normalized !== "fixed" && normalized !== "accepted-risk" && normalized !== "disputed") {
              push(
                "fix_disposition_invalid",
                `injected id "${id}" still carries a non-disposition status ("${record.status ?? "open"}") — the blocking debt was not resolved`,
                "fix",
                // 238 (CR-2-1 ruling 1 + CR-2-2): name the CELL-level surface;
                // NEVER instruct a gate-data sync (those lines are write-
                // protected and V7 is not re-evaluated after review closed).
                `update the 状态/证据 cells of "${id}"'s ledger data row in this round's report (ONLY those cells are fix-editable; never touch the Open blocking:/Open ids: lines) — resolve "${id}" (fix it and mark 已修复/fixed with evidence), declare it Accepted risk, or Dispute it — disputes MUST be escalated to the owner`,
              );
            } else if (normalized === "disputed") {
              await safeWriteAuditLog("fix_disputed_escalation_required", {
                pipelineId: meta.pipelineId,
                stage: "fix",
                injectedId: id,
              }, "warn");
            }
          }
        }
      }
    }
  }

  // ── c) + d) the no-op declaration and the commit evidence ───────────────
  const summaryPath = meta.summaries?.fix?.path;
  let summaryContent: string | null = null;
  if (summaryPath) {
    try {
      summaryContent = await fs.readFile(summaryPath, "utf-8");
    } catch {
      summaryContent = null;
    }
  }
  const noOp = summaryContent !== null ? readNoOpDeclaration(summaryContent) : null;
  if (noOp !== null && noOp.reason.length < NO_OP_REASON_MIN) {
    push(
      "fix_no_op_invalid",
      `the fix summary declares "**no-op**: ${noOp.reason}" but the reason is shorter than ${NO_OP_REASON_MIN} characters — state what was checked and why nothing needed changing`,
      "fix",
      "rewrite the **no-op** line with a real reason (≥10 chars) or supply the commit evidence",
    );
  } else if (noOp === null) {
    // d) commit evidence (skipped for a compliant no-op).
    const ids = await readSummaryCommitIds(summaryPath);
    if (!ids || ids.length === 0) {
      push(
        "fix_commit_unproven",
        "the fix summary has no readable commit ids and no compliant **no-op** declaration",
        "fix",
        "append the real commit ids to the fix summary (or declare **no-op** with a reason), then exit fix again",
      );
    } else if (deps?.execFn) {
      const fromStats = meta.stageStats?.fix?.startedAt;
      const baseline = fromStats ?? meta.pipelineStartedAt ?? 0;
      const proof = await checkCommitProof({
        projectRoot: config.projectRoot,
        execFn: deps.execFn,
        stage: "fix",
        stageStartTime: baseline,
        stageStartLabel: fromStats !== undefined ? "stageStats.fix.startedAt" : "pipelineStartedAt",
        commitIds: ids,
        ...(summaryPath ? { commitDocPath: summaryPath } : {}),
      });
      if (proof.error) {
        push("fix_commit_unproven", `the fix commits could not be reconciled with git: ${proof.error}`, "fix", "commit the fix work and put the REAL commit ids in the fix summary");
      } else if (proof.violations.length > 0) {
        push("fix_commit_unproven", proof.violations.map((v) => v.detail).join("; "), "fix", "the declared commits must exist in git and postdate the fix visit; fix the summary or the commits");
      }
    }
  }

  // I1: every violation is emitted BEFORE the exit is refused.
  for (const violation of violations) {
    await emitFeedback({ envelope: violation.envelope, meta, ...(deps?.session ? { session: deps.session } : {}) });
  }
  if (violations.length > 0) {
    await safeWriteAuditLog("fix_exit_invalid", {
      pipelineId: meta.pipelineId,
      stage: "fix",
      stageStartTime: String(meta.stageStartTime),
      codes: violations.map((v) => v.code).join(","),
    }, "warn");
  }
  return violations;
}

/** The executable `expected` copy per violation code (I6). */
const EXPECTED_BY_CODE: Record<string, string> = {
  // 238 (CR-2-1 ruling 1 + CR-2-2): the expected copy names the CELL-level
  // surface and never asks the fixer to sync the write-protected gate-data
  // lines (V7 is not re-evaluated after review closed).
  fix_report_edit_violation:
    "the review report's protected body byte-stable — only the 状态/证据 cells of the Issue Ledger data rows may change (a ledger-less legacy report: the status/evidence lines); the Open blocking:/Open ids: gate-data lines stay write-protected",
  fix_baseline_path_unresolved:
    "an identity-bound fix baseline: the round report captured at the review→fix routing must exist for THIS round",
  fix_injected_ids_missing:
    "the blocking open ids captured at the review→fix routing to be present (meta.fixInjectedOpenIds)",
  fix_disposition_missing:
    "every injected blocking id restated in the round report ledger with its current disposition",
  fix_disposition_invalid:
    "every injected blocking id resolved to one of: fixed / Accepted risk / Disputed (disputes escalate to the owner)",
  fix_no_op_invalid:
    "a standalone `**no-op**: <reason>` line with a reason of at least 10 characters, or real commit evidence",
  fix_commit_unproven:
    "the fix summary to carry readable commit ids that reconcile with git (or a compliant **no-op** declaration)",
};
