/**
 * @module fix-report-write-guard
 * The fix-stage REVIEW REPORT write whitelist, shared by every exit that can
 * leave the fix stage:
 *
 * - `verify-advance.applyVerifyPass` (hook settle + `pipeline_verify`), and
 * - `stage-advancer` `stage_advance` (a direct owner-driven exit),
 *
 * so a bound fix exit can never bypass the check by picking a different entry
 * point. The fix executor may answer the review report ONLY in its editable
 * surface (238 CR-2-1 ruling 1): the `状态` / `证据` CELLS of the
 * `## Issue Ledger` table data rows — or, in a ledger-LESS legacy list-form
 * report, the `是否修复` / `状态` / `disposition` / `证据` / `evidence` lines.
 * Everything else — finding text, severity, ids, the gate-data lines — must
 * stay byte-stable (see `verifiers/fix-report-edit-verifier`).
 *
 * 238 (W11/DR-2-2/I8) baseline identity:
 * - the baseline is IDENTITY-BOUND: `meta.reviewReportPathAtFixStart` (the
 *   exact round file captured at the review→fix routing) is preferred;
 * - the legacy fallback re-derives the path from `meta.reviewRound.index` and
 *   MUST validate the round + the file's existence — a roundless meta or a
 *   missing file is reported `fix_baseline_path_unresolved`, NEVER guessed
 *   (the incident's 8× same-verdict refusals read a FOREIGN round's report);
 * - the self-heal is LIMITED to the same-round family: only the round
 *   identity file of `meta.reviewRound.index` may be adopted, never a newer
 *   or older round's report.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";

import type { PipelineConfig, SessionMeta } from "../types";
import { codeReviewDocFileName, docsDirsOf, reqBaseFromRequirementDoc } from "../docs-paths";
import { verifyFixReportEdits, verifyFixReportEditsAgainstHash } from "./verifiers/fix-report-edit-verifier";
import { safeWriteAuditLog } from "../utils/auditLog";

/**
 * Refusal copy shared by every fix-exit caller. 238 (task 7): this is a
 * PREFIX now — the concrete violation detail (code / difference) is appended
 * by the caller so the model learns WHAT to repair (I6). 238 (CR-2-1/CR-2-2):
 * the prefix names the CELL-level surface and never asks the fixer to touch
 * the write-protected gate-data lines.
 */
export const FIX_REPORT_EDIT_VIOLATION_MESSAGE =
  "Fix report write-scope violation: only the 状态/证据 cells of the Issue Ledger data rows may change (ledger-less legacy reports: the status/evidence lines). Nothing advanced.";

/** True when the file name's round segment matches the given round. */
function roundSegmentMatches(reportPath: string, round: number): boolean {
  const base = path.basename(reportPath);
  const m = /^Code_Review_.+_Develop_Commit_(\d+)\.md$/.exec(base);
  return m !== null && m[1] !== undefined && Number(m[1]) === round;
}

/**
 * Resolve the identity-bound baseline report path for the CURRENT fix visit.
 *
 * Resolution order (238 task 7):
 * 1. `meta.reviewReportPathAtFixStart` — the captured identity path, ACCEPTED
 *    only when it exists AND its round segment matches
 *    `meta.reviewRound.index`;
 * 2. self-heal, same-round family ONLY: the identity path derived from
 *    `meta.reviewRound.index` (validated existence);
 * 3. otherwise `null` + the `fix_baseline_path_unresolved` audit — no cross-
 *    round guess, no mtime scan.
 *
 * `null` with NO audit means "nothing to verify" (no baseline captured).
 */
export async function resolveFixBaselineReportPath(
  config: PipelineConfig,
  meta: SessionMeta,
): Promise<{ reportPath: string | null; unresolved?: string }> {
  const baselineHash = meta.reviewReportHashAtFixStart;
  if (baselineHash === undefined) return { reportPath: null };

  const round = meta.reviewRound?.index;
  if (round === undefined) {
    return {
      reportPath: null,
      unresolved: "no review round is recorded for this visit (meta.reviewRound absent) — the fix baseline cannot be identity-bound",
    };
  }
  const reviewDir = docsDirsOf(config).reviewDir;
  const identityPath = path.join(config.projectRoot, reviewDir, codeReviewDocFileName(reqBaseFromRequirementDoc(meta.requirementDoc ?? ""), round));

  // 1 — the captured identity path (same round + still on disk).
  if (meta.reviewReportPathAtFixStart !== undefined) {
    const captured = meta.reviewReportPathAtFixStart.startsWith("/")
      ? meta.reviewReportPathAtFixStart
      : path.join(config.projectRoot, meta.reviewReportPathAtFixStart);
    if (roundSegmentMatches(captured, round)) {
      try {
        await fs.access(captured);
        return { reportPath: captured };
      } catch {
        // fall through to the same-round family self-heal
      }
    }
  }

  // 2 — self-heal within the SAME round family: the round's identity file.
  try {
    await fs.access(identityPath);
    return { reportPath: identityPath };
  } catch {
    return {
      reportPath: null,
      unresolved: `neither the captured baseline nor the round-${round} identity report exists under ${reviewDir}`,
    };
  }
}

/**
 * Resolve the protected-body violation of the fix stage's review report.
 *
 * `null` means "nothing to refuse": no baseline was captured at the
 * review→fix routing. A RESOLVED baseline that mismatches refuses (fail-closed
 * on an actual protected-body change); an UNRESOLVABLE baseline with a
 * captured hash refuses with `fix_baseline_path_unresolved` (fail-closed — a
 * deleted/moved report must not wave the exit through). The caller writes the
 * `fix_report_edit_violation` audit record so the refusal is attributable to
 * its own entry point.
 */
export async function checkFixReportWriteWhitelist(
  config: PipelineConfig,
  meta: SessionMeta,
): Promise<string | null> {
  const baselineHash = meta.reviewReportHashAtFixStart;
  if (baselineHash === undefined) return null;
  const resolution = await resolveFixBaselineReportPath(config, meta);
  if (resolution.reportPath === null) {
    // 238 (I8/W11): the unresolvable identity baseline is AUDITED + refused —
    // no cross-round guess can hide a protected-body change.
    await safeWriteAuditLog("fix_baseline_path_unresolved", {
      pipelineId: meta.pipelineId,
      stage: "fix",
      stageStartTime: String(meta.stageStartTime),
      reason: resolution.unresolved ?? "the fix baseline report cannot be resolved",
    }, "warn");
    return `fix_baseline_path_unresolved — ${resolution.unresolved ?? "the fix baseline report cannot be resolved"}`;
  }
  let content: string;
  try {
    content = await fs.readFile(resolution.reportPath, "utf-8");
  } catch {
    return "fix_baseline_path_unresolved — the fix baseline report is unreadable";
  }
  // 238 (CR-1-3): prefer the captured baseline BODY — the violation then
  // names the FIRST protected difference (an executable `actual`, I6). The
  // hash-only comparison stays the legacy fallback for baselines captured
  // before the body was persisted.
  if (meta.reviewReportBodyAtFixStart !== undefined) {
    const verdict = verifyFixReportEdits({ baseline: meta.reviewReportBodyAtFixStart, current: content });
    return verdict.ok ? null : verdict.violations.join("; ");
  }
  const verdict = verifyFixReportEditsAgainstHash({ baselineHash, current: content });
  return verdict.ok ? null : verdict.violations.join("; ");
}
