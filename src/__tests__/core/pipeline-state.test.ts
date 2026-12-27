import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { createPipelineState } from "../../core/pipeline-state";
import { DESIGN_REVIEW_TERMINAL_NEXT_ACTION_HINT } from "../../core/design-review/decision-display";
import { makeTestConfig, makeTestMeta } from "../helpers";
import { writeFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import crypto from "node:crypto";

function createCtx(meta: any) {
  return {
    session: { getMeta: () => meta },
  };
}

describe("createPipelineState", () => {
  it("creates a tool named 'pipeline_state'", () => {
    const tool = createPipelineState(makeTestConfig());
    expect(tool.name).toBe("pipeline_state");
  });

  it("returns error when no session context", async () => {
    const tool = createPipelineState(makeTestConfig());
    const result = await tool.execute({});
    expect(result).toEqual({ error: "No session context available" });
  });

  it("returns full pipeline state snapshot", async () => {
    const config = makeTestConfig();
    const meta = makeTestMeta();
    const ctx = createCtx(meta);

    const tool = createPipelineState(config);
    const result = (await tool.execute({}, ctx as any)) as any;

    expect(result.pipelineId).toBe("pipe-test-001");
    expect(result.stage.current).toBe("develop");
    expect(result.stage.previous).toBe("plan");
    expect(result.domain.id).toBe("general");
    expect(result.loop.count).toBe(0);
    expect(result.loop.maxLoops).toBe(3);
    expect(result.stageStartTime).toBeDefined();
  });

  // 218 review #7: `dispatchAuthorizedAt` was written-but-invisible; the tool
  // view now surfaces the queued-spawn authorization lifecycle.
  it("surfaces the spawnQueue view with the full authorization lifecycle", async () => {
    const config = makeTestConfig();
    const now = Date.now();
    const meta = makeTestMeta({
      pendingSpawns: {
        fix: {
          agentName: "fix-agent", requestedAt: now - 5000, attempts: 1,
          stalledAt: now - 2000, dispatchAuthorizedAt: now - 2000,
        },
      },
    });
    const ctx = createCtx(meta);
    const tool = createPipelineState(config);
    const result = (await tool.execute({}, ctx as any)) as any;

    expect(result.spawnQueue).toHaveLength(1);
    const q = result.spawnQueue[0];
    expect(q.stage).toBe("fix");
    expect(q.agentName).toBe("fix-agent");
    expect(q.attempts).toBe(1);
    expect(q.requestedAt).toBe(new Date(now - 5000).toISOString());
    expect(q.stalledAt).toBe(new Date(now - 2000).toISOString());
    expect(q.dispatchAuthorizedAt).toBe(new Date(now - 2000).toISOString());
    expect(q.dispatchConsumedAt).toBeNull();
  });

  it("includes stage sequence", async () => {
    const config = makeTestConfig();
    const meta = makeTestMeta({ currentStage: "clarify" });
    const ctx = createCtx(meta);

    const tool = createPipelineState(config);
    const result = (await tool.execute({}, ctx as any)) as any;

    expect(Array.isArray(result.stage.sequence)).toBe(true);
    expect(result.stage.sequence.length).toBeGreaterThan(0);
    expect(result.stage.sequence[0]).toBe("clarify");
  });

  it("includes summary metadata", async () => {
    const config = makeTestConfig();
    const meta = makeTestMeta({
      summaries: {
        plan: { path: "/tmp/plan.md", hash: "abc", status: "valid" as const },
      },
    });
    const ctx = createCtx(meta);

    const tool = createPipelineState(config);
    const result = (await tool.execute({}, ctx as any)) as any;

    expect(result.summaries.plan).toBeDefined();
    expect(result.summaries.plan.status).toBe("valid");
  });

  // ─── Phase 4 (143): summaryIntegrity field ─────────────────────────────────

  describe("summaryIntegrity (143 Phase 4)", () => {
    let TMP: string;

    beforeEach(async () => {
      TMP = join(tmpdir(), `pi-pstate-hash-${Date.now()}`);
      await mkdir(TMP, { recursive: true });
    });

    afterEach(async () => {
      await rm(TMP, { recursive: true, force: true });
    });

    it("includes summaryIntegrity array in pipeline state result", async () => {
      const summaryPath = join(TMP, "plan.md");
      const content = "# Plan";
      await writeFile(summaryPath, content, "utf-8");
      const hash = crypto.createHash("sha256").update(content).digest("hex");

      const config = makeTestConfig({ projectRoot: TMP });
      const meta = makeTestMeta({
        summaries: { plan: { path: summaryPath, hash, status: "valid" as const } },
      });
      const ctx = createCtx(meta);

      const tool = createPipelineState(config);
      const result = (await tool.execute({}, ctx as any)) as any;

      expect(Array.isArray(result.summaryIntegrity)).toBe(true);
      expect(result.summaryIntegrity.length).toBeGreaterThan(0);
      const planCheck = result.summaryIntegrity.find((c: any) => c.stage === "plan");
      expect(planCheck).toBeDefined();
      expect(planCheck.status).toBe("ok");
      expect(planCheck.match).toBe(true);
    });

    it("reports mismatch when summary file modified", async () => {
      const summaryPath = join(TMP, "develop.md");
      const content = "# Develop";
      await writeFile(summaryPath, content, "utf-8");
      const hash = crypto.createHash("sha256").update(content).digest("hex");

      // Modify the file
      await writeFile(summaryPath, "# Develop Modified", "utf-8");

      const config = makeTestConfig({ projectRoot: TMP });
      const meta = makeTestMeta({
        summaries: { develop: { path: summaryPath, hash, status: "valid" as const } },
      });
      const ctx = createCtx(meta);

      const tool = createPipelineState(config);
      const result = (await tool.execute({}, ctx as any)) as any;

      const devCheck = result.summaryIntegrity.find((c: any) => c.stage === "develop");
      expect(devCheck).toBeDefined();
      expect(devCheck.status).toBe("mismatch");
      expect(devCheck.match).toBe(false);
    });

    it("reports missing when summary file deleted", async () => {
      const summaryPath = join(TMP, "nonexistent.md");

      const config = makeTestConfig({ projectRoot: TMP });
      const meta = makeTestMeta({
        summaries: { review: { path: summaryPath, hash: "abc", status: "valid" as const } },
      });
      const ctx = createCtx(meta);

      const tool = createPipelineState(config);
      const result = (await tool.execute({}, ctx as any)) as any;

      const reviewCheck = result.summaryIntegrity.find((c: any) => c.stage === "review");
      expect(reviewCheck).toBeDefined();
      expect(reviewCheck.status).toBe("missing");
    });
  });

  // ─── 265 Phase 3: actionable nextAction hint ────────────────────────────────

  describe("265 Phase 3: nextAction hint", () => {
    const runWith = (consumptionState: string) =>
      ({
        binding: {
          runId: "run-1",
          pipelineId: "pipe-test-001",
          ownerSessionFile: "/sessions/owner.jsonl",
          stage: "design-review",
          stageVisitId: 1,
          operationId: "op-1",
          agentId: "agent-1",
        },
        status: "completed",
        recovery: "none",
        consecutiveFailures: 0,
        terminalConsumed: false,
        consumption: { state: consumptionState },
      }) as never;

    it("awaiting-declaration without a pending decision exposes nextAction mentioning stage_advance", async () => {
      const config = makeTestConfig();
      const meta = makeTestMeta({ stageExecutorRun: runWith("awaiting-declaration") });
      const result = (await createPipelineState(config).execute({}, createCtx(meta) as any)) as any;
      expect(result.nextAction).toBe(DESIGN_REVIEW_TERMINAL_NEXT_ACTION_HINT);
      expect(result.nextAction).toContain("stage_advance");
    });

    it("pending decision presentation suppresses nextAction", async () => {
      const config = makeTestConfig();
      const meta = makeTestMeta({
        currentStage: "design-review",
        stageExecutorRun: runWith("awaiting-declaration"),
        designReview: {
          phase: "paused",
          pauseReason: "decision-pending",
          round: 1,
          planDoc: "docs/design/x_Plan.md",
          reportDoc: "docs/design/Design_Review_1_x_Design.md",
          authorizationId: "auth-1",
        } as never,
      });
      const result = (await createPipelineState(config).execute({}, createCtx(meta) as any)) as any;
      expect(result.designReview?.decision).toBeDefined();
      expect("nextAction" in result).toBe(false);
    });

    it("other consumption states expose no nextAction", async () => {
      const config = makeTestConfig();
      const meta = makeTestMeta({ stageExecutorRun: runWith("awaiting-owner-tool") });
      const result = (await createPipelineState(config).execute({}, createCtx(meta) as any)) as any;
      expect("nextAction" in result).toBe(false);
    });
  });
});
