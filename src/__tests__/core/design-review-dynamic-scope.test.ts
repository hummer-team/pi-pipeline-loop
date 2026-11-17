/**
 * @module design-review-dynamic-scope.test
 * Phase 4 (191): Test dynamic write scope enforcement for design-review operations.
 * 
 * Verifies:
 * - isWithinDesignReviewScope correctly restricts paths based on operation type
 * - resolveSymlinkPath resolves symbolic links to actual paths
 * - Review operation can only write to report document
 * - Update operation can only write to plan document and allowed artifacts
 * - develop-handoff operation blocks all writes
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isWithinDesignReviewScope, resolveSymlinkPath } from "../../utils/protect";
import { coordinateDesignReview, type CoordinatorContext } from "../../core/design-review/coordinator";
import { createInitialState, deriveReportPath } from "../../core/design-review/state";
import { initAuditLog, __resetAuditDirPath } from "../../utils/auditLog";
import { __resetMemoryThrottle } from "../../utils/audit-throttle";
import {
  makeStrictSession,
  makeTestConfig,
  makeTestMeta,
  reviewReportContent,
  standaloneReceiptContent,
} from "../helpers";
import type { DesignReviewOperation } from "../../types";

function createOperation(kind: "review" | "update" | "develop-handoff"): DesignReviewOperation {
  return {
    operationId: "op-1",
    kind,
    stageVisitId: 1,
    attempt: 1,
    dispatchState: "pending",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

describe("Phase 4 (191): Dynamic write scope (isWithinDesignReviewScope)", () => {
  const projectRoot = "/project";
  const planDoc = "/project/docs/plan.md";
  const reportDoc = "/project/docs/report.md";

  describe("review operation", () => {
    const operation = createOperation("review");

    it("allows writing to report document", () => {
      const result = isWithinDesignReviewScope(
        "docs/report.md",
        operation.kind,
        planDoc,
        reportDoc,
        projectRoot
      );
      expect(result).toBe(true);
    });

    it("blocks writing to plan document", () => {
      const result = isWithinDesignReviewScope(
        "docs/plan.md",
        operation.kind,
        planDoc,
        reportDoc,
        projectRoot
      );
      expect(result).toBe(false);
    });

    it("blocks writing to other paths", () => {
      const result = isWithinDesignReviewScope(
        "src/index.ts",
        operation.kind,
        planDoc,
        reportDoc,
        projectRoot
      );
      expect(result).toBe(false);
    });

    it("blocks when reportDoc is undefined", () => {
      const result = isWithinDesignReviewScope(
        "docs/report.md",
        operation.kind,
        planDoc,
        undefined,
        projectRoot
      );
      expect(result).toBe(false);
    });
  });

  describe("update operation", () => {
    const operation = createOperation("update");
    // 194 Phase 1 (C4): the extra list carries EXACT absolute artifact paths
    // (the standalone receipt document). No prefixes, no globs, no directory
    // grants — a listed file can never smuggle in its siblings.
    const exactPaths = ["/project/docs/plan.md", "/project/docs/plan/plan-update-1-op-1-plan.md"];

    it("allows writing to plan document", () => {
      const result = isWithinDesignReviewScope(
        "docs/plan.md",
        operation.kind,
        planDoc,
        reportDoc,
        projectRoot,
        exactPaths
      );
      expect(result).toBe(true);
    });

    it("allows writing to an EXACT listed artifact path", () => {
      const result = isWithinDesignReviewScope(
        "docs/plan/plan-update-1-op-1-plan.md",
        operation.kind,
        planDoc,
        reportDoc,
        projectRoot,
        exactPaths
      );
      expect(result).toBe(true);
    });

    it("blocks a sibling inside a listed artifact's directory (no prefix grants)", () => {
      const result = isWithinDesignReviewScope(
        "docs/plan/architecture.md",
        operation.kind,
        planDoc,
        reportDoc,
        projectRoot,
        exactPaths
      );
      expect(result).toBe(false);
    });

    it("blocks writing to report document", () => {
      const result = isWithinDesignReviewScope(
        "docs/report.md",
        operation.kind,
        planDoc,
        reportDoc,
        projectRoot,
        exactPaths
      );
      expect(result).toBe(false);
    });

    it("blocks writing to non-allowed paths", () => {
      const result = isWithinDesignReviewScope(
        "src/index.ts",
        operation.kind,
        planDoc,
        reportDoc,
        projectRoot,
        exactPaths
      );
      expect(result).toBe(false);
    });

    it("allows plan document even when the exact list is empty", () => {
      const result = isWithinDesignReviewScope(
        "docs/plan.md",
        operation.kind,
        planDoc,
        reportDoc,
        projectRoot,
        []
      );
      expect(result).toBe(true);
    });
  });

  describe("develop-handoff operation", () => {
    const operation = createOperation("develop-handoff");

    it("blocks all writes", () => {
      const result = isWithinDesignReviewScope(
        "docs/plan.md",
        operation.kind,
        planDoc,
        reportDoc,
        projectRoot
      );
      expect(result).toBe(false);
    });

    it("blocks report writes", () => {
      const result = isWithinDesignReviewScope(
        "docs/report.md",
        operation.kind,
        planDoc,
        reportDoc,
        projectRoot
      );
      expect(result).toBe(false);
    });

    it("blocks any other paths", () => {
      const result = isWithinDesignReviewScope(
        "src/index.ts",
        operation.kind,
        planDoc,
        reportDoc,
        projectRoot
      );
      expect(result).toBe(false);
    });
  });
});

describe("Phase 4 (191): Symlink resolution (resolveSymlinkPath)", () => {
  it("resolves absolute symlink to target path (canonical, 192 Phase 4)", async () => {
    // 192 Phase 4 (F07): resolution is CANONICAL — ancestors that are real
    // symlinks (e.g. macOS /tmp → /private/tmp) are followed even when the
    // leaf does not exist yet.
    const fs = await import("node:fs");
    const result = await resolveSymlinkPath("/tmp/nonexistent");
    expect(typeof result).toBe("string");
    expect(result).toBe(fs.realpathSync("/tmp") + "/nonexistent");
  });

  it("returns lexical path when no existing ancestor can be found or errors", async () => {
    // /project does not exist anywhere: the nearest existing ancestor is "/"
    // itself → canonicalized to "/" + remainder (same lexical path).
    const result = await resolveSymlinkPath("/project/regular/file.txt");
    expect(typeof result).toBe("string");
    expect(result).toBe("/project/regular/file.txt");
  });
});

// ─── 235 Phase 7 (D10, ii-a): the dispatch-time ledger reset ─────────────────

const PIPELINE_ID = "pipe-235-dispatch-reset";
const REQUIREMENT_DOC = "docs/235_Bug.md";
const REVIEW_OP_ID = "66666666-6666-4666-8666-666666666666";
const STALE_OP_ID = "55555555-5555-4555-8555-555555555555";
const BASELINE_PLAN = "# Plan\n\n## Phase 1 — design\n\ninitial design content\n";

type DispatchHarness = {
  projectRoot: string;
  planDoc: string;
  config: ReturnType<typeof makeTestConfig>;
  cleanup: () => void;
};

/**
 * A temp project root with a plan, a FAIL review report and a live audit log.
 *
 * The audit log must be initialized, or the dispatch's own `routed` assertions
 * would read an empty file; the report is the input the `update_ready` retry
 * re-reads to recover the issue list.
 */
function makeDispatchHarness(): DispatchHarness {
  // `os.tmpdir()` is a SYMLINK on macOS (`/var` → `/private/var`): the guard
  // and the resource preflight canonicalize paths, so a lexical root would
  // resolve outside itself.
  const projectRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "dr-235-reset-"));
  fs.mkdirSync(path.join(projectRoot, "docs"), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, ".pi", "audit"), { recursive: true });
  const planDoc = path.join(projectRoot, "docs", "235_Bug_Plan.md");
  fs.writeFileSync(planDoc, BASELINE_PLAN, "utf-8");
  fs.writeFileSync(path.join(projectRoot, REQUIREMENT_DOC), "# Requirements\nx\n", "utf-8");
  const config = makeTestConfig({ projectRoot });
  void initAuditLog(config);
  fs.writeFileSync(
    deriveReportPath(planDoc, 1),
    reviewReportContent({
      pipelineId: PIPELINE_ID,
      planDoc,
      round: 1,
      operationId: REVIEW_OP_ID,
      inputHash: "review-input-hash",
      verdict: "FAIL",
      issues: ["Missing error handling"],
    }),
    "utf-8",
  );
  return {
    projectRoot,
    planDoc,
    config,
    cleanup: () => {
      __resetAuditDirPath();
      fs.rmSync(projectRoot, { recursive: true, force: true });
    },
  };
}

/**
 * The `update_ready` meta the FAIL-consumption path leaves behind before the
 * update dispatch, with a FOREIGN operation's ledger entries already present.
 *
 * Those stale entries are the whole point: without the reset, the next
 * verification would read the PREVIOUS operation's grants as this
 * operation's (ii-a) evidence.
 */
function updateReadyMeta(h: DispatchHarness): ReturnType<typeof makeTestMeta> {
  const base = createInitialState(h.planDoc, "menu", "plan-hash-1", undefined, {
    pipelineId: PIPELINE_ID,
    requirementDoc: path.join(h.projectRoot, REQUIREMENT_DOC),
  });
  return makeTestMeta({
    currentStage: "plan",
    pipelineId: PIPELINE_ID,
    requirementDoc: path.join(h.projectRoot, REQUIREMENT_DOC),
    designReviewScopedWrites: {
      operationId: STALE_OP_ID,
      pipelineId: PIPELINE_ID,
      paths: ["docs/stale-note.md"],
      recordedAt: 1,
      updatedAt: 1,
    },
    designReview: {
      ...base,
      phase: "update_ready",
      round: 1,
      reportDoc: deriveReportPath(h.planDoc, 1),
    },
  });
}

/** The coordinator context both dispatch assertions are driven through. */
function dispatchCtx(
  h: DispatchHarness,
  session: ReturnType<typeof makeStrictSession>,
): CoordinatorContext {
  return {
    config: h.config,
    session,
    ui: { notify: () => {} },
    pi: { sendUserMessage: () => {} },
    // The injected shell sample always succeeds: these cases assert the ledger
    // reset, not the baseline sample (see the Phase 7 evidence suite).
    verificationOptions: {
      execFn: async () => ({ stdout: "", stderr: "", code: 0 }),
    },
    spawnOverride: async () => ({
      spawned: true,
      fallback: false,
      deferred: false,
      agentId: "agent-235-reset",
      dispatchOutcome: "spawned_id" as const,
    }),
  };
}

describe("235 Phase 7 (ii-a): an update dispatch starts the ledger from zero", () => {
  let harness: DispatchHarness | undefined;

  beforeEach(() => {
    // The reset path writes throttled audits; a previous case must never
    // supply this case's throttle window.
    __resetMemoryThrottle();
    harness = undefined;
  });

  afterEach(() => {
    harness?.cleanup();
    harness = undefined;
  });

  it("the dispatched update operation owns an EMPTY ledger with a fresh recordedAt", async () => {
    harness = makeDispatchHarness();
    const h = harness;
    const session = makeStrictSession(updateReadyMeta(h));

    const result = await coordinateDesignReview(
      dispatchCtx(h, session),
      session.getMeta()!,
      "settle",
    );
    expect(result.status === "handled" && result.action).toBe("routed");

    const after = session.getMeta()!;
    const operation = after.designReview!.operation!;
    expect(operation.kind).toBe("update");
    // The stale entries belonged to another operation and are GONE.
    expect(operation.operationId).not.toBe(STALE_OP_ID);
    expect(after.designReviewScopedWrites?.operationId).toBe(operation.operationId);
    expect(after.designReviewScopedWrites?.paths).toEqual([]);
    // `recordedAt` is the proof that the recorder RAN for this operation —
    // its presence is what separates "zero granted writes" from "no evidence".
    expect(after.designReviewScopedWrites?.recordedAt).toBeGreaterThan(0);
    expect(after.designReviewScopedWrites?.recordedAt).not.toBe(1);
    expect(after.designReviewScopedWrites?.pipelineId).toBe(PIPELINE_ID);
    // The reset rides the SAME commit as the operation, so the ledger and the
    // operation can never disagree about which operation the evidence covers.
    expect(after.designReviewScopedWrites?.updatedAt).toBeGreaterThan(0);
  });
});
