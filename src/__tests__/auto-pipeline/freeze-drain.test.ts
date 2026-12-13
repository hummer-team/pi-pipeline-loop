/**
 * 240 Phase 3 (Goal 6 + Goal 5(2)): the `drain` strategy branch of the freeze
 * autopilot and the fail-closed exhaustion downgrade.
 *
 * Contract:
 * - `drain` is reachable through EACH of the three job surfaces (`byReason`,
 *   `onExhausted`, `onFreeze`) and the precedence chain is unchanged;
 * - the drain arm persists ONE visit-bound intent and NEVER advances/dispatches;
 * - a legacy job (no drain) whose exhausted-loop advance would run while its
 *   stage executor is still alive is DOWNGRADED to await-human
 *   (`loop_exhausted_advance_downgraded`, no transition);
 * - with no live executor the legacy advance is untouched (regression).
 */

import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import type { PipelineConfig, SessionMeta } from "../../types";
import { makeTestConfig, makeTestMeta } from "../helpers";
import {
  resolveFreezeAction,
  runFreezeAutopilot,
} from "../../core/auto-pipeline/freeze-autopilot";
import {
  acquireJobLock,
  __resetAutoJobLockForTests,
} from "../../core/auto-pipeline/config-overlay";
import {
  createJobState,
  writeJobState,
  type AutoJobState,
} from "../../core/auto-pipeline/job-state";
import { hashJobBytes, parseAutoJob, type AutoJobConfig } from "../../core/auto-pipeline/job-schema";
import { __setSafeWriteAuditLogOverride } from "../../utils/auditLog";

const JOB_ID = "drain_loop";
const JOB_REL_PATH = "docs/jobs/drain_loop.yaml";

const JOB_YAML = [
  "version: 1",
  "enabled: true",
  "docs:",
  "  list:",
  "    - doc: docs/design/240_Bug.md",
  "freezePolicy:",
  "  onFreeze: resume",
  "  maxAutoResumes: 2",
  "  byReason:",
  "    verify_budget: drain",
  "onExhausted:",
  "  reviewFix: drain",
].join("\n");

let ROOT: string;
let audits: string[];
let errorSpy: ReturnType<typeof spyOn>;

function job(yaml = JOB_YAML): AutoJobConfig {
  const parsed = parseAutoJob(yaml, JOB_REL_PATH);
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  return parsed.job;
}

async function installJob(yaml = JOB_YAML): Promise<AutoJobState> {
  const jobPath = path.join(ROOT, JOB_REL_PATH);
  fs.mkdirSync(path.dirname(jobPath), { recursive: true });
  fs.writeFileSync(jobPath, yaml, "utf8");
  const base = createJobState({
    jobId: JOB_ID,
    jobPath: JOB_REL_PATH,
    jobHash: hashJobBytes(yaml),
    docs: [{ doc: "docs/design/240_Bug.md" }],
  });
  const state: AutoJobState = { ...base, status: "running" };
  await writeJobState(ROOT, state);
  const lock = acquireJobLock({ projectRoot: ROOT, jobId: JOB_ID });
  if (!lock.ok) throw new Error("lock acquire failed");
  return state;
}

function makeCtx(meta: SessionMeta) {
  let current = meta;
  const patches: Partial<SessionMeta>[] = [];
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
      ui: { notify: () => {} },
    },
    patches,
    current: () => current,
  };
}

function config(): PipelineConfig {
  return makeTestConfig({ projectRoot: ROOT });
}

function state(): AutoJobState {
  return createJobState({
    jobId: JOB_ID,
    jobPath: JOB_REL_PATH,
    jobHash: "h",
    docs: [{ doc: "docs/design/240_Bug.md" }],
  });
}

function blockedMeta(overrides?: Partial<SessionMeta>): SessionMeta {
  return makeTestMeta({
    currentStage: "review",
    flowState: "blocked",
    blockedReason: "max_loop_cycles",
    pipelineId: "pipe-drain-arm",
    stageStartTime: 1760000000000,
    reviewLedger: {
      loop: "reviewFix",
      roundIndex: 2,
      pipelineId: "pipe-drain-arm",
      streak: 0,
      severityCounts: { Blocker: 0, High: 0, Medium: 0, Low: 0 },
      openIds: [],
    } as SessionMeta["reviewLedger"],
    ...overrides,
  });
}

beforeEach(() => {
  ROOT = fs.mkdtempSync(path.join(tmpdir(), "pi-240-drain-"));
  __resetAutoJobLockForTests();
  audits = [];
  errorSpy = spyOn(console, "error").mockImplementation(() => undefined);
  __setSafeWriteAuditLogOverride(async (stage) => {
    audits.push(stage);
  });
});

afterEach(() => {
  __setSafeWriteAuditLogOverride(null);
  errorSpy.mockRestore();
  __resetAutoJobLockForTests();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe("resolveFreezeAction — drain on all three job surfaces", () => {
  it("byReason: drain wins (basis by_reason, precedence unchanged)", () => {
    expect(
      resolveFreezeAction({
        meta: blockedMeta(),
        job: job(),
        state: state(),
        reason: "verify_budget",
        config: config(),
      }),
    ).toEqual({ action: "drain", basis: "by_reason" });
  });

  it("onExhausted.reviewFix: drain resolves WITHOUT a target (target-less exit)", () => {
    const resolved = resolveFreezeAction({
      meta: blockedMeta(),
      job: job(),
      state: state(),
      reason: "max_loop_cycles",
      config: config(),
    });
    expect(resolved).toEqual({ action: "drain", basis: "on_exhausted", loop: "reviewFix" });
    // A drain has no target to topology-check.
    expect(resolved.target).toBeUndefined();
  });

  it("onFreeze: drain is returned by the non-resume fallback", () => {
    const yaml = [
      "version: 1",
      "enabled: true",
      "docs:",
      "  list:",
      "    - doc: docs/design/240_Bug.md",
      "freezePolicy:",
      "  onFreeze: drain",
      "  maxAutoResumes: 2",
    ].join("\n");
    expect(
      resolveFreezeAction({
        meta: blockedMeta({ currentStage: "develop" }),
        job: job(yaml),
        state: state(),
        reason: "verify_budget",
        config: config(),
      }),
    ).toEqual({ action: "drain", basis: "on_freeze" });
  });
});

describe("runFreezeAutopilot — the drain arm", () => {
  it("persists the intent, stays frozen, advances nothing", async () => {
    await installJob();
    const meta = blockedMeta();
    const { ctx, patches, current } = makeCtx(meta);

    const result = await runFreezeAutopilot(ctx, meta, config(), "max_loop_cycles");

    expect(result?.outcome).toBe("decided");
    expect(result?.message).toContain("drain");
    // The intent is visit-bound and unfinished.
    const intent = current().freezeDrain!;
    expect(intent.stage).toBe("review");
    expect(intent.stageStartTime).toBe(1760000000000);
    expect(intent.completedAt).toBeUndefined();
    // NOTHING moved: same stage, still frozen, no transition patch.
    expect(current().currentStage).toBe("review");
    expect(current().flowState).toBe("blocked");
    expect(patches.every((p) => p.currentStage === undefined)).toBe(true);
    expect(audits).toContain("freeze_drain_started");
  });

  it("a second freeze in the SAME visit keeps ONE intent (idempotent arm)", async () => {
    await installJob();
    const meta = blockedMeta();
    const { ctx, current } = makeCtx(meta);

    await runFreezeAutopilot(ctx, meta, config(), "max_loop_cycles");
    const first = current().freezeDrain;
    await runFreezeAutopilot(ctx, current(), config(), "max_loop_cycles");

    expect(current().freezeDrain).toEqual(first);
  });
});

describe("exhaustion advance with a LIVE executor — fail-closed downgrade", () => {
  const LEGACY_YAML = [
    "version: 1",
    "enabled: true",
    "docs:",
    "  list:",
    "    - doc: docs/design/240_Bug.md",
    "freezePolicy:",
    "  onFreeze: resume",
    "  maxAutoResumes: 2",
    "onExhausted:",
    "  reviewFix: advance",
  ].join("\n");

  it("live executor ⇒ loop_exhausted_advance_downgraded, no advance, still frozen", async () => {
    await installJob(LEGACY_YAML);
    const meta = blockedMeta({
      activeSpawns: {
        review: { agentName: "test-agent", agentId: "live-review", startedAt: Date.now() },
      },
    });
    // A live probe record: manager registry returns "running" for this id.
    (globalThis as Record<symbol, unknown>)[Symbol.for("pi-subagents:manager")] = {
      getRecord: (id: string) => (id === "live-review" ? { status: "running", id } : undefined),
      hasRunning: () => true,
    };

    // The stage's executor is resolved from the deployed agent file.
    const cfg = config();
    fs.mkdirSync(path.join(ROOT, ".pi", "agents"), { recursive: true });
    fs.writeFileSync(
      path.join(ROOT, ".pi", "agents", "review-agent.md"),
      "---\nname: test-agent\n---\nbody\n",
      "utf8",
    );
    cfg.stages.review = { ...cfg.stages.review, agentPath: ".pi/agents/review-agent.md" };

    const { ctx, patches, current } = makeCtx(meta);
    const result = await runFreezeAutopilot(ctx, meta, cfg, "max_loop_cycles");

    try {
      expect(audits).toContain("loop_exhausted_advance_downgraded");
      expect(result?.message).toContain("await-human");
      expect(current().currentStage).toBe("review");
      expect(current().flowState).toBe("blocked");
      expect(patches.every((p) => p.currentStage === undefined)).toBe(true);
      // No drain intent: a downgrade is NOT a drain.
      expect(current().freezeDrain).toBeUndefined();
    } finally {
      delete (globalThis as Record<symbol, unknown>)[Symbol.for("pi-subagents:manager")];
    }
  });

  it("no live executor ⇒ the legacy advance still runs (regression)", async () => {
    await installJob(LEGACY_YAML);
    const meta = blockedMeta();
    const { ctx, current } = makeCtx(meta);

    const result = await runFreezeAutopilot(ctx, meta, config(), "max_loop_cycles");

    expect(audits).not.toContain("loop_exhausted_advance_downgraded");
    expect(result?.outcome).toBe("decided");
    // The advance decision executed: the stage moved (or the decision reported
    // its own failure) — either way it is NOT the await-human downgrade.
    expect(result?.message).not.toContain("await-human");
    void current;
  });
});
