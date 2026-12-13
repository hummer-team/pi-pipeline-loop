/**
 * 240 Phase 1 (Goal 1/2/5): the settle-tail pending-spawn consumption.
 *
 * Contract:
 * - every early-return path of the settle reaches the consume (it lives in the
 *   existing `try/finally`), so "queued but never consumed" cannot survive;
 * - the consume runs AFTER the judgement points — a queued executor therefore
 *   defers the advance first (`advance_deferred_stage_agent_live basis=queued`)
 *   and is dispatched at the tail of the SAME settle;
 * - frozen / dormant / child settles never consume (D-B: a frozen pipeline must
 *   not dispatch);
 * - a throwing consume is fail-open: audited `pending_spawn_consume_error` and
 *   the settle still completes.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSettled } from "../../core/agent-settled";
import { consumePendingSpawnsAtSettleEnd } from "../../core/settle-tail-consume";
// The frozen-settle fixtures below reach `requestDecision`, which arms the
// decision retry scheduler — clear it so no timer leaks into another file.
import { clearAllDecisionTimers } from "../../core/flow-state";
import {
  __resetSubagentsReady,
  markSubagentsReady,
} from "../../utils/subagent-availability";
import { getDateAuditFileName, initAuditLog } from "../../utils/auditLog";
import {
  deployDispatchAssets,
  makeTestConfig,
  makeTestMeta,
  createMockCtx,
} from "../helpers";
import type { PipelineConfig, SessionMeta } from "../../types";

let projectRoot: string;
let config: PipelineConfig;

beforeEach(async () => {
  projectRoot = mkdtempSync(join(tmpdir(), "settle-tail-consume-"));
  config = makeTestConfig({ projectRoot });
  deployDispatchAssets(config);
  // Documents the failure channel: with the subagents latch DOWN the dispatch
  // path ends in the notify-only fallback, so a consumption attempt is visible
  // as a bumped `attempts` counter (no RPC needed).
  __resetSubagentsReady();
  markSubagentsReady();
  await initAuditLog(config);
});

afterEach(() => {
  __resetSubagentsReady();
  clearAllDecisionTimers();
  rmSync(projectRoot, { recursive: true, force: true });
});

function meta(overrides?: Partial<SessionMeta>): SessionMeta {
  return makeTestMeta({
    currentStage: "develop",
    stageStartTime: 1760000000000,
    pipelineId: "pipe-tail",
    requirementDoc: "docs/design/240_Bug.md",
    ...overrides,
  });
}

function queued(stage: "develop" | "review" = "develop") {
  return {
    [stage]: { agentName: "test-agent", requestedAt: 1760000000000, attempts: 0 },
  } as SessionMeta["pendingSpawns"];
}

function readAudit(): string {
  const logPath = join(projectRoot, ".pi", "audit", "pipe-tail", "log", getDateAuditFileName());
  return existsSync(logPath) ? readFileSync(logPath, "utf-8") : "";
}

describe("consumePendingSpawnsAtSettleEnd — gate matrix", () => {
  it("queued entry + running pipeline ⇒ the queue is consumed (attempt recorded)", async () => {
    const ctx = createMockCtx(meta({ pendingSpawns: queued() }));
    await consumePendingSpawnsAtSettleEnd(ctx as never, config);

    const after = ctx.session.getMeta()!;
    expect(after.pendingSpawns?.develop?.attempts).toBe(1);
  });

  it("frozen meta ⇒ NO consumption (frozen pipelines never dispatch)", async () => {
    const ctx = createMockCtx(meta({ flowState: "blocked", pendingSpawns: queued() }));
    await consumePendingSpawnsAtSettleEnd(ctx as never, config);

    expect(ctx.session.getMeta()!.pendingSpawns?.develop?.attempts).toBe(0);
    expect(readAudit()).not.toContain("stage_spawn_suppressed");
  });

  it("dormant meta (completed) ⇒ NO consumption", async () => {
    const ctx = createMockCtx(meta({ currentStage: "completed", pendingSpawns: queued() }));
    await consumePendingSpawnsAtSettleEnd(ctx as never, config);
    expect(ctx.session.getMeta()!.pendingSpawns?.develop?.attempts).toBe(0);
  });

  it("CHILD session ⇒ NO consumption (the owner dispatches the queue)", async () => {
    const ctx = createMockCtx(meta({ pendingSpawns: queued() }), {
      sessionHeader: { parentSession: "owner-session-1" },
    });
    await consumePendingSpawnsAtSettleEnd(ctx as never, config);
    expect(ctx.session.getMeta()!.pendingSpawns?.develop?.attempts).toBe(0);
  });

  it("empty queue ⇒ no-op (no audit, no write)", async () => {
    const ctx = createMockCtx(meta());
    await consumePendingSpawnsAtSettleEnd(ctx as never, config);
    expect(ctx.metadataUpdates.length).toBe(0);
  });

  it("output.pipelineStage=true ⇒ the consume is user-visible", async () => {
    const ctx = createMockCtx(meta({ pendingSpawns: queued() }));
    await consumePendingSpawnsAtSettleEnd(ctx as never, config);

    expect(ctx.notifications.length).toBeGreaterThan(0);
  });

  it("output.pipelineStage=false ⇒ the consume still runs but notifies NOTHING (CR-1-2 gate)", async () => {
    const quiet = { ...config, output: { pipelineStage: false } } as PipelineConfig;
    const ctx = createMockCtx(meta({ pendingSpawns: queued() }));

    await consumePendingSpawnsAtSettleEnd(ctx as never, quiet);

    // The queue IS consumed…
    expect(ctx.session.getMeta()!.pendingSpawns?.develop?.attempts).toBe(1);
    // …but the pre-240 `PipelineUI.notify` gate is honored again.
    expect(ctx.notifications).toHaveLength(0);
  });

  it("a THROWING consume is fail-open: audited, the settle is not unwound", async () => {
    // A frozen session adapter that explodes on write simulates a persistence
    // failure inside the consumer.
    const ctx = createMockCtx(meta({ pendingSpawns: queued() }));
    const originalUpdate = ctx.session.updateMeta;
    ctx.session.updateMeta = () => {
      throw new Error("shared store unavailable");
    };
    await consumePendingSpawnsAtSettleEnd(ctx as never, config);
    ctx.session.updateMeta = originalUpdate;

    expect(readAudit()).toContain("pending_spawn_consume_error");
    expect(readAudit()).toContain("shared store unavailable");
  });
});

describe("settle-tail consumption through the hook (early-return paths)", () => {
  it("G5 defers on the QUEUED executor, then the tail consumes THAT SAME settle", async () => {
    const ctx = createMockCtx(meta({ pendingSpawns: queued() }));
    const hook = createAgentSettled(config);

    await hook.handler(ctx as never);

    const audit = readAudit();
    expect(audit).toContain("advance_deferred_stage_agent_live");
    expect(audit).toContain("basis=queued");
    // Zero counting on the queued defer (no reserved-style cap consumption).
    expect(ctx.session.getMeta()!.probeDeferralCount).toBeUndefined();
    // …and the queue WAS consumed at the tail of the same settle.
    expect(ctx.session.getMeta()!.pendingSpawns?.develop?.attempts).toBe(1);
  });

  it("the `advancedThisTurn` early return still reaches the tail consume", async () => {
    const ctx = createMockCtx(meta({ advancedThisTurn: true, pendingSpawns: queued() }));
    const hook = createAgentSettled(config);

    await hook.handler(ctx as never);

    expect(readAudit()).toContain("hook_skip_after_manual_advance");
    expect(ctx.session.getMeta()!.pendingSpawns?.develop?.attempts).toBe(1);
  });

  it("a frozen settle does NOT consume (the queue survives the frozen visit)", async () => {
    const ctx = createMockCtx(
      meta({ flowState: "blocked", pendingSpawns: queued(), confirmRejections: 1 }),
    );
    const hook = createAgentSettled(config);

    await hook.handler(ctx as never);

    expect(readAudit()).toContain("agent_settled_skipped_frozen");
    expect(ctx.session.getMeta()!.pendingSpawns?.develop?.attempts).toBe(0);
  });

  it("a non-pipeline (chat) turn still dispatches the child-routed queue (intent preserved)", async () => {
    const ctx = createMockCtx(meta({ pendingSpawns: queued() }));
    // A plain chat turn: no pipeline signature in the user message.
    (ctx._ctx as unknown as { sessionManager: { getBranch: () => unknown[] } }).sessionManager.getBranch =
      () => [
        {
          type: "message",
          message: { role: "user", content: [{ type: "text", text: "plain chat question" }] },
        },
      ];
    const hook = createAgentSettled(config);

    await hook.handler(ctx as never);

    expect(readAudit()).toContain("agent_settled_non_pipeline_turn");
    // 240: the consume moved to the tail — the chat turn must still dispatch.
    expect(ctx.session.getMeta()!.pendingSpawns?.develop?.attempts).toBe(1);
  });
});
