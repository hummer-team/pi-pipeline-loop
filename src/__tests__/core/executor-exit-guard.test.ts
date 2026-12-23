/**
 * 240 Phase 1 (Goal 2, R2-Q6=A): the shared live-executor exit guard.
 *
 * Contract:
 * - evidence synthesis: `probe_live` / `reserved` (activeSpawns scan) →
 *   `queued` (pendingSpawns without dispatchConsumedAt) → `dispatch_marker`
 *   (review-only same-turn marker) → not live;
 * - a live/queued executor DEFERS every exit entry (`applyVerifyPass`,
 *   `stage_advance`, `routeConfirmReject`) with ZERO accounting: no stage visit,
 *   no `verifyAttempts`, no `stageExitRefusal`, no `confirmRejections`;
 * - the defer is audited as `advance_deferred_stage_agent_live` with the entry
 *   and the evidence basis.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkExecutorExitLiveness } from "../../core/executor-exit-guard";
import { applyVerifyPass } from "../../core/verify-advance";
import { createStageAdvancer, routeConfirmReject } from "../../core/stage-advancer";
import { getDateAuditFileName, initAuditLog } from "../../utils/auditLog";
import { deployDispatchAssets, makeTestConfig, makeTestMeta, createMockCtx } from "../helpers";
import type { PipelineConfig, PipelineStage, SessionMeta } from "../../types";

const MANAGER_KEY = Symbol.for("pi-subagents:manager");

let projectRoot: string;
let config: PipelineConfig;

beforeEach(async () => {
  projectRoot = mkdtempSync(join(tmpdir(), "executor-exit-guard-"));
  config = makeTestConfig({ projectRoot });
  deployDispatchAssets(config);
  await initAuditLog(config);
});

afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[MANAGER_KEY];
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi-pipeline:subagent-state")];
  rmSync(projectRoot, { recursive: true, force: true });
});

function meta(overrides?: Partial<SessionMeta>): SessionMeta {
  return makeTestMeta({
    currentStage: "develop",
    previousStage: "plan",
    stageStartTime: 1760000000000,
    pipelineId: "pipe-guard",
    requirementDoc: "docs/design/240_Bug.md",
    flowState: "running",
    ...overrides,
  });
}

function readAudit(): string {
  const logPath = join(projectRoot, ".pi", "audit", "pipe-guard", "log", getDateAuditFileName());
  return existsSync(logPath) ? readFileSync(logPath, "utf-8") : "";
}

const PASS_RESULT = {
  structuredResult: { failures: [] },
  ruleMissing: [],
  verifyResult: { structured: { passed: true }, llm: null as unknown, overallPassed: true },
} as never;

describe("checkExecutorExitLiveness — evidence synthesis", () => {
  it("no evidence at all ⇒ not live (fail-open: the exit proceeds)", () => {
    expect(checkExecutorExitLiveness(config, meta(), "develop")).toEqual({
      live: false,
      basis: null,
    });
  });

  it("probe_live: a live agent id on the ledger ⇒ live/probe_live", () => {
    (globalThis as Record<symbol, unknown>)[MANAGER_KEY] = {
      getRecord: (id: string) => (id === "live-1" ? { status: "running", id } : undefined),
      hasRunning: () => true,
    };
    const m = meta({
      activeSpawns: { develop: { agentName: "test-agent", agentId: "live-1", startedAt: 1 } },
    });
    expect(checkExecutorExitLiveness(config, m, "develop")).toEqual({
      live: true,
      basis: "probe_live",
    });
  });

  it("reserved: an in-flight reservation inside the 60s window ⇒ live/reserved", () => {
    const m = meta({
      activeSpawns: { develop: { agentName: "test-agent", reserved: true, startedAt: Date.now() } },
    });
    expect(checkExecutorExitLiveness(config, m, "develop")).toEqual({
      live: true,
      basis: "reserved",
    });
  });

  it("queued: pendingSpawns[stage] without dispatchConsumedAt ⇒ live/queued", () => {
    const m = meta({
      pendingSpawns: { develop: { agentName: "test-agent", requestedAt: 1, attempts: 0 } },
    });
    expect(checkExecutorExitLiveness(config, m, "develop")).toEqual({
      live: true,
      basis: "queued",
    });
  });

  it("dispatch_marker: review's same-turn marker ⇒ live/dispatch_marker", () => {
    const m = meta({
      currentStage: "review",
      reviewDispatchedAt: { stageStartTime: 1760000000000, at: Date.now() },
    });
    expect(checkExecutorExitLiveness(config, m, "review")).toEqual({
      live: true,
      basis: "dispatch_marker",
    });
  });

  it("the dispatch marker is REVIEW-only (never evidence for other stages)", () => {
    const m = meta({
      reviewDispatchedAt: { stageStartTime: 1760000000000, at: Date.now() },
    });
    expect(checkExecutorExitLiveness(config, m, "develop").live).toBe(false);
  });

  it("a stage without a configured executor is never live", () => {
    const noAgentConfig = makeTestConfig({ projectRoot });
    noAgentConfig.stages.develop = { ...noAgentConfig.stages.develop, agentPath: undefined };
    expect(checkExecutorExitLiveness(noAgentConfig, meta(), "develop").live).toBe(false);
  });

  it("an absent config (in-process fix-executor ctx) has no executor to scan ⇒ not live", () => {
    const m = meta({
      pendingSpawns: { develop: { agentName: "test-agent", requestedAt: 1, attempts: 0 } },
    });
    // No config ⇒ no resolvable agent mention ⇒ the queued tier has nobody to
    // wait for (the fix-executor completion ctx shape).
    expect(checkExecutorExitLiveness(undefined, m, "develop")).toEqual({
      live: false,
      basis: null,
    });
  });
});

describe("applyVerifyPass — defer with zero accounting", () => {
  function ctxFor(m: SessionMeta) {
    const ctx = createMockCtx(m);
    return {
      session: ctx.session,
      ui: { notify: () => {} },
      config,
      _ctx: { sessionManager: { getBranch: () => [], getEntries: () => [] } },
    };
  }

  it("a QUEUED executor defers the pass: no visit, no verifyAttempts, no refusal", async () => {
    const m = meta({
      verifyAttempts: 2,
      pendingSpawns: { develop: { agentName: "test-agent", requestedAt: 1, attempts: 0 } },
    });
    const ctx = ctxFor(m);
    const res = await applyVerifyPass(
      ctx as never,
      m,
      "develop",
      "review" as PipelineStage,
      PASS_RESULT,
      { method: "rule", handleTerminal: false, returnResult: true } as never,
    );

    expect(res.success).toBe(false);
    expect(res.passed).toBe(true);
    expect(res.message).toContain("Advance deferred");
    // requestResult carries no refusal token: a defer is not a refusal.
    expect(res.blockReason).toBeUndefined();

    const after = ctx.session.getMeta()!;
    expect(after.currentStage).toBe("develop");
    expect(after.verifyAttempts).toBe(2);
    expect(after.stageVisitOrder ?? []).toHaveLength(0);
    expect(after.stageExitRefusal).toBeUndefined();
    // 260 Phase 2 (S1): the deferred exit persists the debt for the terminal seam.
    expect(after.deferredAdvance).toMatchObject({
      fromStage: "develop",
      stageStartTime: m.stageStartTime,
      entry: "apply_verify_pass",
      basis: "queued",
    });

    const audit = readAudit();
    expect(audit).toContain("advance_deferred_stage_agent_live");
    expect(audit).toContain("deferred_advance_recorded");
    expect(audit).toContain("entry=apply_verify_pass");
    expect(audit).toContain("basis=queued");
  });
});

describe("stage_advance tool — defer with zero accounting", () => {
  it("a QUEUED executor defers the tool exit (no transition, no visit)", async () => {
    const m = meta({
      pendingSpawns: { develop: { agentName: "test-agent", requestedAt: 1, attempts: 0 } },
    });
    const ctx = createMockCtx(m);
    const tool = createStageAdvancer(config);

    const res = (await tool.execute({}, ctx as never)) as {
      success?: boolean;
      message?: string;
      currentStage?: string;
    };

    expect(res.success).toBe(false);
    expect(res.message).toContain("Advance deferred");
    expect(res.currentStage).toBe("develop");
    expect(ctx.session.getMeta()!.currentStage).toBe("develop");
    // 260 Phase 2 (S1): the tool exit deferral persists the debt.
    expect(ctx.session.getMeta()!.deferredAdvance).toMatchObject({
      fromStage: "develop",
      entry: "stage_advance",
      basis: "queued",
    });
    expect(readAudit()).toContain("entry=stage_advance_tool");
  });
});

describe("routeConfirmReject — defer with zero side effects", () => {
  it("a QUEUED source-stage executor returns false and keeps the marker intact", async () => {
    // A review→fix routing whose review executor is still owed a dispatch.
    mkdirSync(join(projectRoot, "docs", "review"), { recursive: true });
    const reviewDoc = join(projectRoot, "docs", "review", "Code_Review_240_Bug_Develop_Commit_1.md");
    writeFileSync(
      reviewDoc,
      "# Code Review\n\n## Confirmation: Approved\n\n> Confirmation timestamp: 2024-01-01T00:00:00.000Z\n",
      "utf-8",
    );

    const m = meta({
      currentStage: "review",
      requirementDoc: "docs/design/240_Bug.md",
      pendingSpawns: { review: { agentName: "test-agent", requestedAt: 1, attempts: 0 } },
    });
    const ctx = createMockCtx(m);

    const routed = await routeConfirmReject(
      config,
      ctx as never,
      m,
      "review",
      "fix",
      0,
      { reason: "test reject" },
    );

    expect(routed).toBe(false);
    const after = ctx.session.getMeta()!;
    expect(after.currentStage).toBe("review");
    expect(after.confirmRejections).toBeUndefined();
    expect(after.stageVisitOrder ?? []).toHaveLength(0);
    // Zero side effects: the confirm marker was NOT cleaned up.
    expect(readFileSync(reviewDoc, "utf-8")).toContain("## Confirmation: Approved");
    const audit = readAudit();
    expect(audit).toContain("entry=confirm_reject_routing");
    expect(audit).not.toContain("confirm_marker_cleared_on_reject");
  });
});
