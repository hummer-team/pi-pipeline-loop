/**
 * @module review-exit-gate
 * 225 Phase 3 (T1/Q3-A→D3): the review congestion exit gate.
 *
 * A settle on `review` may only produce a CONCLUSION from the report of the
 * CURRENT round that is also FRESH (mtime >= this round's entry clock).
 * Order matters and is enforced here: freshness is judged BEFORE liveness, so
 * a legitimately produced current-round report is never suppressed by a
 * same-turn dispatch marker.
 *
 * Liveness evidence, three complementary sources (NO time-window constant is
 * introduced — each covers a distinct dispatch reality, and none can hang):
 * - `probe_live`: an `agentId` whose upstream state still reports live (the
 *   executor's own termination invalidates this naturally);
 * - `reserved` (60s, `spawn-evidence.ts`): dispatch in flight without an id;
 * - `reviewDispatchedAt`: "dispatched in THIS turn" marker (no time guess —
 *   consumed and cleared by the settlement caller after each evaluation).
 *
 * 240 Phase 0 adds a FOURTH, queue-based source: `hasQueuedExecutor(meta,
 * "review")` — the owner `pendingSpawns[review]` entry is an executor the
 * plugin still owes a dispatch, so it defers exactly like a live one.
 */

import fs from "node:fs/promises";
import path from "node:path";
import {
  codeReviewDocFileName,
  docsDirsOf,
  reqBaseFromRequirementDoc,
} from "../docs-paths";
import type { PipelineStage, ReviewRoundState, SessionMeta } from "../types";
import type { PipelineConfig } from "../types";
import { parseReviewConclusion, type ReviewVerdict } from "../utils/review-conclusion";
import { loadVerifyContractAnchors, type VerifyContractAnchors } from "../utils/contract-loader";
// 225 code-review fix (issue 6): liveness evidence is the SHARED scan
// (`scanActiveSpawnEvidence` — the same take agent-settled's settle
// pre-check uses) instead of a local single-key reimplementation that
// re-introduced the cross-stage blind spot the scanner was built to close.
import { scanActiveSpawnEvidence, hasQueuedExecutor } from "../utils/spawn-evidence";
import { resolveAgentMention } from "../utils/subagent-rpc";
import { safeWriteAuditLog } from "../utils/auditLog";

/** Outcome of one settle-time review exit evaluation. */
export type ReviewExitState = "conclusion" | "live-executor" | "no-conclusion";

export interface ReviewExitGate {
  state: ReviewExitState;
  /** Only for `conclusion` (contract-unavailable rides through verbatim). */
  verdict?: ReviewVerdict;
  /** The exact report path this gate evaluated (null when unresolvable). */
  expectedPath: string | null;
  /**
   * Why the gate returned a non-conclusion: live / missing / stale, plus the
   * 238 (DR-3-7) round-identity defect: `round_identity_mismatch` — a ledger
   * round exists but does NOT belong to the current visit, and no fresh
   * conclusion could be drawn from that round's own report.
   * 225 code-review fix (issue 12): absent for `state: "conclusion"` — a
   * conclusion has no "why not" and consumers must not branch on a bogus value.
   */
  reason?: "live" | "missing" | "stale" | "round_identity_mismatch";
}

/**
 * Liveness judgement shared by the exit gate (fresh report absent) and the
 * stage-advancer explicit-fail declaration path. Reads the FULL spawn ledger
 * through the shared `scanActiveSpawnEvidence` scanner (any stage key holding
 * evidence for the review agent's mention — NOT just the `review` slot, which
 * had a cross-stage blind spot) plus the same-turn dispatch marker.
 */
export function isReviewExecutorLive(
  config: PipelineConfig,
  meta: SessionMeta,
): boolean {
  const hit = scanActiveSpawnEvidence(meta.activeSpawns, resolveAgentMention(config, "review") ?? "");
  if (hit) return true;
  // 240 Phase 0 (Goal 1/2): a QUEUED review executor is first-class liveness
  // evidence — the owner queue owes this stage a dispatch, so no conclusion may
  // be drawn from "no fresh report" yet.
  if (hasQueuedExecutor(meta, "review")) return true;
  // Same-turn dispatch marker covers the fallback channel without an agentId.
  return meta.reviewDispatchedAt?.stageStartTime === meta.stageStartTime;
}

/**
 * Freshness+round resolution of the current review visit — the 238 (DR-3-7)
 * THREE-BRANCH contract, with the mtime-latest fallback REMOVED:
 *
 * 1. `sameVisit` (round exists, same pipeline, `round.stageStartTime ===
 *    meta.stageStartTime`) ⇒ the round's identity path +
 *    `enteredAt = round.enteredAt` (unchanged);
 * 2. round exists but NOT the same visit (resume window / old visit after
 *    routing) ⇒ STILL the round's identity path +
 *    `enteredAt = round.enteredAt`, reported as
 *    `identityReason: "round_identity_mismatch"` (audited
 *    `review_round_mismatch_no_fallback`). NEVER the mtime-latest fallback,
 *    NEVER judged `missing`;
 * 3. `reviewRound` absent ⇒ `expectedPath: null` +
 *    `identityReason: "missing"` (audited
 *    `review_round_missing_no_fallback`). A historical report is not proof.
 */
async function resolveExpectedReport(
  config: PipelineConfig,
  meta: SessionMeta,
): Promise<{
  expectedPath: string | null;
  enteredAt: number;
  identityReason?: "round_identity_mismatch" | "missing";
}> {
  const round: ReviewRoundState | undefined = meta.reviewRound;
  const reqBase = reqBaseFromRequirementDoc(meta.requirementDoc ?? "");
  const identityPath = (index: number): string =>
    `${docsDirsOf(config).reviewDir.replace(/\/+$/, "")}/${codeReviewDocFileName(reqBase, index)}`;

  // Branch 1 — the round belongs to THIS visit.
  if (round && round.pipelineId === meta.pipelineId && round.stageStartTime === meta.stageStartTime) {
    return { expectedPath: identityPath(round.index), enteredAt: round.enteredAt };
  }

  // Branch 2 — a round exists but is NOT the current visit's round: the
  // report identity is still that round's file (the visit is CONTINUING the
  // round after a resume / routing), and the mismatch is reported so the
  // consumer can feed it back. No latest-report fallback, no `missing`.
  if (round) {
    await safeWriteAuditLog("review_round_mismatch_no_fallback", {
      pipelineId: meta.pipelineId,
      stage: "review",
      stageStartTime: String(meta.stageStartTime),
      roundIndex: String(round.index),
      roundStageStartTime: String(round.stageStartTime),
    }, "warn");
    return {
      expectedPath: identityPath(round.index),
      enteredAt: round.enteredAt,
      identityReason: "round_identity_mismatch",
    };
  }

  // Branch 3 — no round at all: no report can be an identity match, and the
  // legacy "latest report decides" fallback is gone (a historical report is
  // never proof for this visit).
  await safeWriteAuditLog("review_round_missing_no_fallback", {
    pipelineId: meta.pipelineId,
    stage: "review",
    stageStartTime: String(meta.stageStartTime),
  }, "warn");
  return { expectedPath: null, enteredAt: meta.stageStartTime, identityReason: "missing" };
}

function statFresh(absPath: string, enteredAt: number): Promise<boolean> {
  return fs
    .stat(absPath)
    .then((stat) => stat.mtimeMs >= enteredAt)
    .catch(() => false);
}

function statExists(absPath: string): Promise<boolean> {
  return fs
    .stat(absPath)
    .then(() => true)
    .catch(() => false);
}

/**
 * Evaluates the exit gate for the CURRENT review settle.
 *
 * Report resolution (238 DR-3-7 three-branch contract, no latest fallback):
 * 1. ledger round of the current visit → exact `{reqBase}..._{index}.md`;
 * 2. ledger round of a DIFFERENT visit (resume window / old visit) → the same
 *    identity path, reported `round_identity_mismatch` when no fresh
 *    conclusion is drawable from it;
 * 3. no ledger round → `expectedPath: null` + `missing` (audited).
 *
 * Freshness (`mtime >= enteredAt`): a fresh file is parsed via the exact-path
 * mode; missing → `no-conclusion / missing`; existing-but-older →
 * `no-conclusion / stale`. ONLY THEN is liveness consulted, and a live
 * executor turns either no-conclusion into `live-executor` (keep waiting).
 */
export async function evaluateReviewExitGate(
  config: PipelineConfig,
  meta: SessionMeta,
): Promise<ReviewExitGate> {
  const resolution = await resolveExpectedReport(config, meta);
  const expectedPath = resolution.expectedPath;
  const enteredAt = resolution.enteredAt;

  let hasFreshReport = false;
  if (expectedPath) {
    const abs = path.isAbsolute(expectedPath) ? expectedPath : path.join(config.projectRoot, expectedPath);
    hasFreshReport = await statFresh(abs, enteredAt);
  }

  if (hasFreshReport && expectedPath) {
    const anchors: VerifyContractAnchors = (await loadVerifyContractAnchors(config, "review" as PipelineStage)).anchors;
    const verdict = await parseReviewConclusion(config.projectRoot, anchors, docsDirsOf(config).reviewDir, {
      expectedPath,
    });
    if (verdict && verdict.source !== "missing-expected") {
      return { state: "conclusion", verdict, expectedPath };
    }
    // Fresh file on disk but unparseable → fall through to liveness/missing.
  }

  // Liveness gate (evaluated ONLY without a fresh conclusion).
  if (isReviewExecutorLive(config, meta)) {
    return { state: "live-executor", expectedPath, reason: "live" };
  }

  if (!expectedPath) {
    return { state: "no-conclusion", expectedPath: null, reason: "missing" };
  }
  const abs = path.isAbsolute(expectedPath) ? expectedPath : path.join(config.projectRoot, expectedPath);
  const exists = await statExists(abs);
  return {
    state: "no-conclusion",
    expectedPath,
    // 238 (DR-3-7): an identity mismatch outranks the freshness symptom —
    // the model must fix the ROUND identity, not chase a stale/missing file.
    reason: resolution.identityReason ?? (exists ? "stale" : "missing"),
  };
}
