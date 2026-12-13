/**
 * 240 Phase 3 (Goal 6 + Goal 5(2)): the drain consumer.
 *
 * Contract:
 * - no drain intent ⇒ zero effect (the frozen branch is byte-identical);
 * - a live/queued executor ⇒ wait (`drain_waiting_executor`), no menu, no consume;
 * - terminal + rule PASS ⇒ `drain_stage_verified` + `freeze_drain_completed`,
 *   stage unchanged, flow stays blocked, decision menu presented;
 * - terminal + rule FAIL ⇒ `drain_stage_verify_failed` + executable feedback on
 *   the existing `verifyFailures` channel, same tombstone/menu ending;
 * - review drains report `verifySource: "rule"` (never a review conclusion).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { consumeDrainedStage, buildDrainDecisionOpts } from "../../core/drain-consume";
import { beginDrain } from "../../core/auto-pipeline/drain-policy";
import { __setSafeWriteAuditLogOverride } from "../../utils/auditLog";
import { __resetMemoryThrottle } from "../../utils/audit-throttle";
import { deployDispatchAssets, makeTestConfig, makeTestMeta } from "../helpers";
import type { PipelineConfig, SessionMeta } from "../../types";

let projectRoot: string;
let baseConfig: PipelineConfig;
let audits: Array<{ event: string; payload: Record<string, unknown> }>;

beforeEach(() => {
  projectRoot = fs.mkdtempSync(join(tmpdir(), "drain-consume-"));
  baseConfig = makeTestConfig({ projectRoot });
  // Stage executor definitions so the liveness guard can resolve a mention.
  deployDispatchAssets(baseConfig);
  audits = [];
  __setSafeWriteAuditLogOverride(async (event, payload) => {
    audits.push({ event, payload: (payload ?? {}) as Record<string, unknown> });
  });
  __resetMemoryThrottle();
});

afterEach(() => {
  __setSafeWriteAuditLogOverride(null);
  fs.rmSync(projectRoot, { recursive: true, force: true });
});

function makeCtx(initial: SessionMeta) {
  let current = initial;
  const patches: Partial<SessionMeta>[] = [];
  const notifications: string[] = [];
  return {
    ctx: {
      session: {
        getMeta: () => current,
        updateMeta: (patch: Partial<SessionMeta>) => {
          patches.push(patch);
          current = { ...current, ...patch };
          return current;
        },
      },
      ui: {
        notify: (msg: string) => { notifications.push(msg); },
        select: async () => undefined,
      },
      _ctx: { sessionManager: { getBranch: () => [], getEntries: () => [] } },
    },
    patches,
    notifications,
    current: () => current,
  };
}

function config(): PipelineConfig {
  return baseConfig;
}

function drainMeta(overrides?: Partial<SessionMeta>): SessionMeta {
  return makeTestMeta({
    currentStage: "review",
    stageStartTime: 1760000000000,
    pipelineId: "pipe-drain-consume",
    requirementDoc: "docs/design/240_Bug.md",
    flowState: "blocked",
    blockedReason: "max_loop_cycles",
    freezeDrain: {
      reason: "max_loop_cycles",
      stage: "review",
      stageStartTime: 1760000000000,
      requestedAt: 1760000000100,
    },
    ...overrides,
  });
}

const eventNames = (): string[] => audits.map((a) => a.event);

describe("consumeDrainedStage — no intent ⇒ zero effect", () => {
  it("returns without verifying, completing or presenting a menu", async () => {
    const { ctx, patches } = makeCtx(
      makeTestMeta({
        currentStage: "review",
        stageStartTime: 1760000000000,
        pipelineId: "pipe-drain-consume",
        flowState: "blocked",
      }),
    );

    await consumeDrainedStage(ctx as never, config(), ctx.session.getMeta()!);

    expect(eventNames()).not.toContain("freeze_drain_completed");
    expect(eventNames()).not.toContain("drain_stage_verified");
    expect(patches).toHaveLength(0);
  });
});

describe("consumeDrainedStage — live executor keeps draining", () => {
  it("a QUEUED executor ⇒ drain_waiting_executor, no consume, no menu", async () => {
    const m = drainMeta({
      pendingSpawns: { review: { agentName: "test-agent", requestedAt: 1, attempts: 0 } },
    });
    const { ctx, patches, current } = makeCtx(m);

    await consumeDrainedStage(ctx as never, config(), m);

    expect(eventNames()).toContain("drain_waiting_executor");
    expect(eventNames()).not.toContain("freeze_drain_completed");
    expect(current().freezeDrain?.completedAt).toBeUndefined();
    expect(patches).toHaveLength(0);
    expect(current().currentStage).toBe("review");
  });
});

describe("consumeDrainedStage — terminal stage is consumed once", () => {
  it("rule PASS ⇒ drain_stage_verified + freeze_drain_completed, stage kept, still frozen", async () => {
    const m = drainMeta();
    const { ctx, current } = makeCtx(m);

    await consumeDrainedStage(ctx as never, config(), m);

    const names = eventNames();
    expect(names).toContain("drain_stage_verified");
    expect(names).toContain("freeze_drain_completed");
    const verified = audits.find((a) => a.event === "drain_stage_verified")!;
    // DR-1-5: a review drain only claims RULE verification.
    expect(verified.payload.verifySource).toBe("rule");
    expect(verified.payload.stage).toBe("review");

    const after = current();
    expect(after.currentStage).toBe("review");           // never transitions
    expect(after.flowState).toBe("blocked");             // stays frozen
    expect(after.blockedReason).toBe("drain_completed");
    expect(after.freezeDrain!.completedAt).toBeDefined(); // tombstone
    expect(after.freezeDrain!.outcome).toBe("verified");
  });

  it("rule FAIL ⇒ drain_stage_verify_failed + executable feedback + tombstone(fail)", async () => {
    // A verify contract that cannot be satisfied: one required file is missing.
    const cfg = config();
    fs.mkdirSync(join(projectRoot, ".pi", "references"), { recursive: true });
    fs.writeFileSync(
      join(projectRoot, ".pi", "references", "drain_verify.md"),
      "---\nrules:\n  requiredFiles:\n    - \"docs/design/never-produced.md\"\n---\nbody\n",
      "utf8",
    );
    cfg.stages.review = {
      ...cfg.stages.review,
      verify: { require: true, verifyFile: ".pi/references/drain_verify.md" },
    } as typeof cfg.stages.review;

    const m = drainMeta();
    const { ctx, current } = makeCtx(m);

    await consumeDrainedStage(ctx as never, cfg, m);

    const names = eventNames();
    expect(names).toContain("drain_stage_verify_failed");
    const failed = audits.find((a) => a.event === "drain_stage_verify_failed")!;
    expect(failed.payload.verifySource).toBe("rule");
    expect(String(failed.payload.detail)).toContain("never-produced.md");

    const after = current();
    expect(after.freezeDrain!.outcome).toBe("verify_failed");
    expect(after.currentStage).toBe("review");
    expect(after.flowState).toBe("blocked");
    // Executable feedback rides the EXISTING verifyFailures channel.
    const feedback = after.verifyFailures ?? [];
    expect(feedback).toHaveLength(1);
    expect(feedback[0]!.group).toBe("drain-verify");
    expect(feedback[0]!.detail).toContain("never-produce");
    // No verifyAttempts consumption: a drain is not a retry.
    expect(after.verifyAttempts ?? 0).toBe(0);
  });

  it("a SECOND settle on the completed visit does not re-consume (tombstone idempotent)", async () => {
    const m = drainMeta();
    const { ctx, current } = makeCtx(m);
    await consumeDrainedStage(ctx as never, config(), m);
    const completed = current().freezeDrain;

    const before = audits.length;
    await consumeDrainedStage(ctx as never, config(), current());

    expect(current().freezeDrain).toEqual(completed);
    // Nothing new was verified/completed by the second pass.
    expect(audits.slice(before).map((a) => a.event)).not.toContain("freeze_drain_completed");
  });

  it("a verify CONFIG ERROR is the neutral third state: no failure evidence", async () => {
    // A verify contract that cannot even be parsed (missing rule file) ⇒
    // `skipped: true` from the verifier (NOT a stage failure).
    const cfg = config();
    cfg.stages.review = {
      ...cfg.stages.review,
      verify: { require: true, verifyFile: ".pi/references/missing_verify.md" },
    } as typeof cfg.stages.review;

    const m = drainMeta();
    const { ctx, current } = makeCtx(m);

    await consumeDrainedStage(ctx as never, cfg, m);

    const names = eventNames();
    // CR-1-4: config error is NOT `drain_stage_verify_failed`.
    expect(names).toContain("drain_stage_verify_skipped");
    expect(names).not.toContain("drain_stage_verify_failed");
    const skipped = audits.find((a) => a.event === "drain_stage_verify_skipped")!;
    expect(skipped.payload.verdict).toBe("skipped");
    expect(skipped.payload.verifySource).toBe("rule");

    const after = current();
    // No stage-failure evidence on the executable-feedback channel.
    expect(after.verifyFailures ?? []).toHaveLength(0);
    // The config-class marker (same signal the settle path persists) instead.
    expect(after.verifyConfigError).toBe(true);
    expect(after.freezeDrain!.outcome).toBe("verify_skipped");
    expect(after.currentStage).toBe("review");
    expect(after.flowState).toBe("blocked");
  });
});

describe("drain decision menu — onStageChanged parity (CR-1-1)", () => {
  it("the menu options ALWAYS carry onStageChanged (a choose_stage decision dispatches)", () => {
    const { ctx } = makeCtx(drainMeta());
    // `consumeDrainedStage` uses this builder as its ONLY options source, so the
    // assertion below is the drain-ending menu contract.
    const opts = buildDrainDecisionOpts(ctx as never, config());

    expect(opts.source).toBe("settle");
    expect(typeof opts.onStageChanged).toBe("function");
  });

  it("a caller-provided onStageChanged is forwarded verbatim", () => {
    const { ctx } = makeCtx(drainMeta());
    const forwarded = async (): Promise<void> => {};
    const opts = buildDrainDecisionOpts(
      { ...ctx, onStageChanged: forwarded } as never,
      config(),
    );

    expect(opts.onStageChanged).toBe(forwarded);
  });
});


describe("beginDrain + consumeDrainedStage integration", () => {
  it("the autopilot intent is exactly what the consumer completes", async () => {
    const { ctx, current } = makeCtx(
      makeTestMeta({
        currentStage: "review",
        stageStartTime: 1760000000000,
        pipelineId: "pipe-drain-consume",
        flowState: "blocked",
      }),
    );
    beginDrain(ctx.session, current(), "max_loop_cycles");
    expect(current().freezeDrain).toBeDefined();

    await consumeDrainedStage(ctx as never, config(), current());
    expect(current().freezeDrain!.completedAt).toBeDefined();
  });
});
