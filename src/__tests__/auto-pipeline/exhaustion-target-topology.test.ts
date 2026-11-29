/**
 * 238 Phase 5: the review/fix loop EXIT topology (W6/I7).
 *
 * Covered (plan "单元测试目标、边界"):
 * - the VAULTMIND topology (shipped template: `review.nextStage ===
 *   "completed"`, `fix.nextStage === "review"`) — the OLD exit took
 *   `fix.nextStage` and resolved ONTO the loop's entry stage, fail-closing
 *   every `advance` (`exhaustion_target_loops_back`); now
 *   `resolveExhaustionTarget(reviewFix).ok === true` with
 *   `target = "completed"` (I7);
 * - `blocking > 0` still degrades the `advance` decision to
 *   `awaiting_human` (flow-state's own logic — untouched), and the
 *   degraded record keeps carrying the Medium/Low items;
 * - the OLD-style config (`fix.nextStage === "completed"`) is overridden by
 *   a legal ENTRY successor (CR-1-7: one MORE human intervention, never one
 *   fewer); it still exits `completed` when the entry successor is not a
 *   legal exit (zero-change guarantee for the exhaustion e2e fixtures);
 * - a topology where the exit WOULD loop back (an explicitly
 *   `review.nextStage === "review"`-shaped misconfig) still fail-closes via
 *   the entry-stage topology check;
 * - the design-review exit is NOT covered here (its own loop).
 */

import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import type { PipelineConfig, SessionMeta } from "../../types";
import { makeTestConfig, makeTestMeta, seedCompletionEvidence } from "../helpers";
import { canonicalLoopExit, resolveExhaustionTarget } from "../../core/auto-pipeline/loop-exhaustion";
import { executeDecision } from "../../core/flow-state";
import { matchCommitExpectation, type MetaCommitExpectation } from "../../core/session-state";
import { __setSafeWriteAuditLogOverride } from "../../utils/auditLog";

let ROOT: string;

beforeEach(() => {
  ROOT = fs.mkdtempSync(path.join(tmpdir(), "exhaustion-topology-"));
});

afterEach(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

/** The vaultmind/shipped topology: review → completed, fix → review. */
function vaultmindConfig(): PipelineConfig {
  const base = makeTestConfig({ projectRoot: ROOT });
  return makeTestConfig({
    projectRoot: ROOT,
    stages: {
      ...base.stages,
      review: { ...base.stages.review, nextStage: "completed" },
      fix: { ...base.stages.fix, nextStage: "review" },
    },
  } as PipelineConfig);
}

/** An old-style exhaustion fixture: the exit took fix.nextStage = completed. */
function oldStyleConfig(): PipelineConfig {
  const base = makeTestConfig({ projectRoot: ROOT });
  return makeTestConfig({
    projectRoot: ROOT,
    stages: {
      ...base.stages,
      review: { ...base.stages.review, nextStage: "awaiting_human" as never },
      fix: { ...base.stages.fix, nextStage: "completed" },
    },
  } as PipelineConfig);
}

function job(): Parameters<typeof resolveExhaustionTarget>[0]["job"] {
  return {
    version: 1,
    enabled: false,
    tier: "rule",
    docs: { list: [{ doc: "docs/design/238_Bug.md" }] },
  } as never;
}

describe("238 Phase 5: the review/fix loop exit topology (W6/I7)", () => {
  it("vaultmind topology: the reviewFix exit is REACHABLE and targets completed (I7)", () => {
    expect(canonicalLoopExit(vaultmindConfig(), "reviewFix")).toBe("completed");
    const t = resolveExhaustionTarget({ loop: "reviewFix", token: "nextStage", config: vaultmindConfig(), job: job() });
    expect(t.ok).toBe(true);
    expect(t.ok && t.target).toBe("completed");
  });

  it("the entry successor WINS: review.nextStage=awaiting_human is not overridden by fix.nextStage=completed (CR-1-7)", () => {
    // 238 (CR-1-7): the ENTRY stage's configured successor decides — the old
    // fix-first order silently dropped one human intervention by picking
    // `fix.nextStage="completed"` over `review.nextStage="awaiting_human"`.
    expect(canonicalLoopExit(oldStyleConfig(), "reviewFix")).toBe("awaiting_human");
    const t = resolveExhaustionTarget({ loop: "reviewFix", token: "nextStage", config: oldStyleConfig(), job: job() });
    expect(t.ok && t.target).toBe("awaiting_human");
  });

  it("a review.nextStage self-loop misconfiguration still fail-closes (exhaustion_target_loops_back, CR-1-7)", () => {
    const base = makeTestConfig({ projectRoot: ROOT });
    const config = makeTestConfig({
      projectRoot: ROOT,
      stages: {
        ...base.stages,
        review: { ...base.stages.review, nextStage: "review" as never },
      },
    } as PipelineConfig);
    const t = resolveExhaustionTarget({ loop: "reviewFix", token: "nextStage", config, job: job() });
    expect(t.ok).toBe(false);
    if (!t.ok) expect(t.code).toBe("exhaustion_target_loops_back");
  });

  it("a review.nextStage pointing INTO the loop still yields a legal exit via the entry-successor fallback", () => {
    const base = makeTestConfig({ projectRoot: ROOT });
    const config = makeTestConfig({
      projectRoot: ROOT,
      stages: {
        ...base.stages,
        review: { ...base.stages.review, nextStage: "fix" },
        fix: { ...base.stages.fix, nextStage: "review" },
      },
    } as PipelineConfig);
    // Neither stage's successor is a legal loop exit (both loop back) — the
    // canonical exit falls through to `completed` (never a loop-back value).
    expect(canonicalLoopExit(config, "reviewFix")).toBe("completed");
    const t = resolveExhaustionTarget({ loop: "reviewFix", token: "nextStage", config, job: job() });
    expect(t.ok && t.target).toBe("completed");
  });

  it("an awaiting_human exit target is honoured from the entry successor", () => {
    const base = makeTestConfig({ projectRoot: ROOT });
    const config = makeTestConfig({
      projectRoot: ROOT,
      stages: {
        ...base.stages,
        review: { ...base.stages.review, nextStage: "awaiting_human" as never },
        fix: { ...base.stages.fix, nextStage: "review" },
      },
    } as PipelineConfig);
    expect(canonicalLoopExit(config, "reviewFix")).toBe("awaiting_human");
  });
});

describe("238 Phase 5: the advance decision still degrades on blocking debt", () => {
  function sessionOf(meta: SessionMeta) {
    return {
      getMeta: () => meta,
      updateMeta: (patch: Partial<SessionMeta>) => {
        Object.assign(meta, patch);
        return meta;
      },
      updateMetaVerified: (patch: Partial<SessionMeta>, expected: MetaCommitExpectation): unknown => {
        const conflict = matchCommitExpectation(meta, expected);
        if (conflict) return { status: "conflict", reason: conflict };
        Object.assign(meta, patch);
        return { status: "persisted", meta };
      },
    };
  }

  it("blocking>0 ⇒ the advance decision lands on awaiting_human; the Medium/Low debt stays visible", async () => {
    const captured: Array<{ event: string }> = [];
    __setSafeWriteAuditLogOverride(async (event) => {
      captured.push({ event });
    });
    try {
      const config = vaultmindConfig();
      const meta = makeTestMeta({
        currentStage: "review",
        pipelineId: "pipe-topology",
        requirementDoc: "docs/design/238_Bug.md",
        flowState: "blocked",
        blockedReason: "no_progress_detected",
        reviewLedger: {
          loop: "reviewFix",
          roundIndex: 2,
          pipelineId: "pipe-topology",
          openIds: ["CR-2-1", "CR-2-2"],
          severityCounts: { Blocker: 1, Medium: 1 },
          severityById: { "CR-2-1": "Blocker", "CR-2-2": "Medium" },
          streak: 2,
        },
      });
      meta.stageVisitOrder = ["plan", "develop", "review"];

      const ctx = { session: sessionOf(meta), ui: { notify: () => {} } };
      const result = (await executeDecision(ctx as never, meta, "advance", config, { source: "test" })) as { success?: boolean; message?: string };
      expect(result.success).toBe(true);
      expect(meta.currentStage).toBe("awaiting_human");
      // No completion-scope degraded pass may be written while a Blocker is
      // open; the ledger keeps the FULL open view (Medium/Low included).
      expect(meta.degradedPass).toBeUndefined();
      expect(meta.reviewLedger?.openIds).toEqual(["CR-2-1", "CR-2-2"]);
      expect(captured.some((r) => r.event === "degraded_pass_blocked_by_severity")).toBe(true);
    } finally {
      __setSafeWriteAuditLogOverride(null);
    }
  });
});
