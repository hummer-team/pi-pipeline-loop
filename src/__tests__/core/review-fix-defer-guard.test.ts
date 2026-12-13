/**
 * 240 Phase 1 (Goal 2, DR-1-2): the review→fix direction of the shared
 * live-executor exit guard.
 *
 * The guard is sunk into `routeConfirmReject` — the ONLY commit seam of reject
 * routing — so every caller is covered (auto fail routing, handoff, flow-state,
 * the tool exit, the completion-gate redirect). While the REVIEW executor is
 * still live/queued, the routing is DEFERRED with zero side effects:
 * - `false` (the existing "not routed" contract — callers need no change);
 * - no `confirmRejections` bump, no stage visit, no routing patch;
 * - the source document's plugin confirm marker is NOT cleaned up;
 * - audited as `advance_deferred_stage_agent_live entry=confirm_reject_routing`.
 *
 * After the executor is gone the SAME call routes normally (terminal wake).
 *
 * (Categorized as its own file per the accepted DR-2-2 risk: the 2109-line
 * `stage-advancer.test.ts` must not absorb new coverage.)
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routeConfirmReject, routeReviewFailAuto } from "../../core/stage-advancer";
import { getDateAuditFileName, initAuditLog } from "../../utils/auditLog";
import { deployDispatchAssets, makeTestConfig, makeTestMeta, createMockCtx } from "../helpers";
import type { PipelineConfig, SessionMeta } from "../../types";

const MANAGER_KEY = Symbol.for("pi-subagents:manager");

const REVIEW_DOC_REL = "docs/review/Code_Review_240_Bug_Develop_Commit_2.md";
const REVIEW_MARKER_DOC =
  "# Code Review\n\n## Confirmation: Approved\n\n> Confirmation timestamp: 2024-01-01T00:00:00.000Z\n\nBody.\n";

let projectRoot: string;
let config: PipelineConfig;

beforeEach(async () => {
  projectRoot = mkdtempSync(join(tmpdir(), "review-fix-defer-"));
  config = makeTestConfig({ projectRoot });
  deployDispatchAssets(config);
  mkdirSync(join(projectRoot, "docs", "review"), { recursive: true });
  writeFileSync(join(projectRoot, REVIEW_DOC_REL), REVIEW_MARKER_DOC, "utf-8");
  await initAuditLog(config);
});

afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[MANAGER_KEY];
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi-pipeline:subagent-state")];
  rmSync(projectRoot, { recursive: true, force: true });
});

function meta(overrides?: Partial<SessionMeta>): SessionMeta {
  return makeTestMeta({
    currentStage: "review",
    previousStage: "develop",
    stageStartTime: 1760000000000,
    pipelineId: "pipe-review-fix",
    requirementDoc: "docs/design/240_Bug.md",
    flowState: "running",
    reviewRound: {
      index: 2,
      stageStartTime: 1760000000000,
      enteredAt: 1760000000010,
      pipelineId: "pipe-review-fix",
    },
    reviewLedger: {
      loop: "reviewFix",
      roundIndex: 2,
      pipelineId: "pipe-review-fix",
      streak: 0,
      severityCounts: { Blocker: 0, High: 0, Medium: 0, Low: 0 },
      openIds: [],
      blockingOpenIds: ["CR-1-1"],
    } as SessionMeta["reviewLedger"],
    ...overrides,
  });
}

function readAudit(): string {
  const logPath = join(
    projectRoot,
    ".pi",
    "audit",
    "pipe-review-fix",
    "log",
    getDateAuditFileName(),
  );
  return existsSync(logPath) ? readFileSync(logPath, "utf-8") : "";
}

/** Registers a live probe record for `id` (the ledger's `probe_live` tier). */
function withLiveAgent(id: string): void {
  (globalThis as Record<symbol, unknown>)[MANAGER_KEY] = {
    getRecord: (key: string) => (key === id ? { status: "running", id: key } : undefined),
    hasRunning: () => true,
  };
}

describe("review→fix defer while the review executor is live", () => {
  it("probe_live review executor ⇒ route false, zero side effects, defer audited", async () => {
    withLiveAgent("review-live-1");
    const m = meta({
      activeSpawns: {
        review: { agentName: "test-agent", agentId: "review-live-1", startedAt: Date.now() },
      },
      confirmRejections: 3,
    });
    const ctx = createMockCtx(m);

    const routed = await routeConfirmReject(config, ctx as never, m, "review", "fix", 4, {
      reason: "reject",
    });

    expect(routed).toBe(false);
    const after = ctx.session.getMeta()!;
    // Nothing was counted, nothing was committed.
    expect(after.confirmRejections).toBe(3);
    expect(after.currentStage).toBe("review");
    expect(after.stageVisitOrder ?? []).toHaveLength(0);
    expect(after.fixInjectedOpenIds).toBeUndefined();
    expect(after.reviewReportHashAtFixStart).toBeUndefined();
    // The plugin marker was NOT cleaned (defer must be side-effect free).
    expect(readFileSync(join(projectRoot, REVIEW_DOC_REL), "utf-8")).toContain(
      "## Confirmation: Approved",
    );
    const audit = readAudit();
    expect(audit).toContain("advance_deferred_stage_agent_live");
    expect(audit).toContain("entry=confirm_reject_routing");
    expect(audit).toContain("basis=probe_live");
    expect(audit).not.toContain("confirm_marker_cleared_on_reject");
  });

  it("a QUEUED review executor defers the same way (basis=queued)", async () => {
    const m = meta({
      pendingSpawns: { review: { agentName: "test-agent", requestedAt: 1, attempts: 0 } },
      confirmRejections: 1,
    });
    const ctx = createMockCtx(m);

    const routed = await routeConfirmReject(config, ctx as never, m, "review", "fix", 2, {});

    expect(routed).toBe(false);
    const after = ctx.session.getMeta()!;
    expect(after.currentStage).toBe("review");
    expect(after.confirmRejections).toBe(1);
    expect(after.stageVisitOrder ?? []).toHaveLength(0);
    expect(readAudit()).toContain("basis=queued");
  });

  it("after the executor is gone the NEXT call routes normally (terminal-wake re-route)", async () => {
    // First call: deferred (the executor is still live).
    withLiveAgent("review-live-2");
    const live = meta({
      activeSpawns: {
        review: { agentName: "test-agent", agentId: "review-live-2", startedAt: Date.now() },
      },
    });
    const ctxLive = createMockCtx(live);
    expect(await routeConfirmReject(config, ctxLive as never, live, "review", "fix", 1, {})).toBe(false);
    expect(ctxLive.session.getMeta()!.currentStage).toBe("review");

    // The executor terminated: the ledger entry is gone and a fresh settle
    // routes the SAME rejection for real.
    delete (globalThis as Record<symbol, unknown>)[MANAGER_KEY];
    const settled = meta({ confirmRejections: 1 });
    const ctxSettled = createMockCtx(settled);
    const routed = await routeConfirmReject(config, ctxSettled as never, settled, "review", "fix", 2, {
      reason: "reject",
    });

    expect(routed).toBe(true);
    const after = ctxSettled.session.getMeta()!;
    expect(after.currentStage).toBe("fix");
    expect(after.confirmRejections).toBe(2);
    expect(after.fixInjectedOpenIds).toEqual(["CR-1-1"]);
  });

  it("routeReviewFailAuto is deferred too while the executor lives (no routing, no count)", async () => {
    withLiveAgent("review-live-3");
    const m = meta({
      activeSpawns: {
        review: { agentName: "test-agent", agentId: "review-live-3", startedAt: Date.now() },
      },
    });
    const ctx = createMockCtx(m);
    const ui = { notify: () => {}, transition: () => {} };

    await routeReviewFailAuto(config, ctx as never, m, ui, { reason: "report parsed as fail" });

    const after = ctx.session.getMeta()!;
    expect(after.currentStage).toBe("review");
    expect(after.stageVisitOrder ?? []).toHaveLength(0);
    expect(readAudit()).toContain("entry=confirm_reject_routing");
  });
});
