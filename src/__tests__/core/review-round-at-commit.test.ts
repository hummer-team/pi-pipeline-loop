/**
 * 240 Phase 4 (Goal 5(3), R2-Q5=A): the review round is allocated AT the visit
 * commit.
 *
 * Contract:
 * - every transition that ENTERS review (verify pass, the `stage_advance` tool,
 *   reject routing) allocates the round with the SAME clock it writes, and the
 *   round rides the transition patch ATOMICALLY;
 * - the `review_round_allocated` audit is written only AFTER the commit
 *   persisted, with the payload `ensureReviewRound` would emit (DR-1-1);
 * - a REFUSED bound exit persists no round and audits nothing;
 * - dispatch-time `ensureReviewRound` degrades to same-visit reuse (rule 2), so
 *   a deferred/queued dispatch never re-numbers the round (D-C);
 * - a genuinely new visit still advances the index, and `reenter` still forces
 *   index + 1.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyVerifyPass } from "../../core/verify-advance";
import { createStageAdvancer, routeConfirmReject } from "../../core/stage-advancer";
import { ensureReviewRound } from "../../utils/review-round";
import { getDateAuditFileName, initAuditLog } from "../../utils/auditLog";
import {
  deployDispatchAssets,
  makeTestConfig,
  makeTestMeta,
  makeStrictSession,
  createMockCtx,
} from "../helpers";
import type {
  PipelineConfig,
  PipelineStage,
  SessionMeta,
  StageExecutorBinding,
  StageExecutorRun,
} from "../../types";

const PASS_RESULT = {
  structuredResult: { failures: [] },
  ruleMissing: [],
  verifyResult: { structured: { passed: true }, llm: null as unknown, overallPassed: true },
} as never;

let projectRoot: string;
let config: PipelineConfig;

beforeEach(async () => {
  projectRoot = fs.mkdtempSync(join(tmpdir(), "review-round-at-commit-"));
  config = makeTestConfig({ projectRoot });
  deployDispatchAssets(config);
  await initAuditLog(config);
});

afterEach(() => {
  fs.rmSync(projectRoot, { recursive: true, force: true });
});

function meta(overrides?: Partial<SessionMeta>): SessionMeta {
  return makeTestMeta({
    currentStage: "develop",
    previousStage: "plan",
    stageStartTime: 1760000000000,
    pipelineId: "pipe-round-commit",
    requirementDoc: "docs/design/240_Bug.md",
    flowState: "running",
    ...overrides,
  });
}

function ctxFor(m: SessionMeta) {
  const ctx = createMockCtx(m);
  return {
    ...ctx,
    config,
    ui: { notify: () => {}, select: async () => undefined, transition: () => {} },
    pi: { sendUserMessage: () => {} },
  };
}

function readAudit(): string {
  const logPath = join(
    projectRoot,
    ".pi",
    "audit",
    "pipe-round-commit",
    "log",
    getDateAuditFileName(),
  );
  try {
    return readFileSafe(logPath);
  } catch {
    return "";
  }
}

function readFileSafe(p: string): string {
  return fs.readFileSync(p, "utf-8");
}

function roundAuditLines(): string[] {
  return readAudit().split("\n").filter((l) => l.includes("review_round_allocated"));
}

describe("commit point 1 — the verify pass that enters review", () => {
  it("allocates + persists the round atomically and audits AFTER the commit", async () => {
    const m = meta();
    const ctx = ctxFor(m);

    const res = await applyVerifyPass(
      ctx as never,
      m,
      "develop",
      "review" as PipelineStage,
      PASS_RESULT,
      { method: "rule", handleTerminal: false, returnResult: true } as never,
    );

    expect(res.success).toBe(true);
    const after = ctx.session.getMeta()!;
    expect(after.currentStage).toBe("review");
    // The round is bound to the COMMITTED visit clock.
    expect(after.reviewRound?.stageStartTime).toBe(after.stageStartTime);
    expect(after.reviewRound?.index).toBe(1);
    expect(after.reviewRound?.enteredAt).toBe(after.stageStartTime);

    const lines = roundAuditLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("index=1");
    expect(lines[0]).toContain("isNew=true");
    expect(lines[0]).toContain(`stageStartTime=${after.stageStartTime}`);
    // The pass audit and the round audit belong to the SAME settle.
    expect(readAudit()).toContain("auto_verify_pass");
  });

  it("a second visit advances the index (cross-visit new round)", async () => {
    const first = meta();
    const ctx1 = ctxFor(first);
    await applyVerifyPass(ctx1 as never, first, "develop", "review" as PipelineStage, PASS_RESULT, {
      method: "rule",
      handleTerminal: false,
      returnResult: true,
    } as never);

    const afterFirst = ctx1.session.getMeta()!;
    // A later visit of the review stage, coming back through develop. The prior
    // round is pinned to a DISTINCT clock so the outcome cannot depend on the
    // millisecond two commits land in.
    const second = meta({
      currentStage: "develop",
      stageStartTime: afterFirst.stageStartTime + 1000,
      reviewRound: { ...afterFirst.reviewRound!, stageStartTime: 1760000000000 },
    });
    const ctx2 = ctxFor(second);
    await applyVerifyPass(ctx2 as never, second, "develop", "review" as PipelineStage, PASS_RESULT, {
      method: "rule",
      handleTerminal: false,
      returnResult: true,
    } as never);

    expect(ctx2.session.getMeta()!.reviewRound?.index).toBe(2);
  });
});

describe("commit point 2 — the stage_advance tool exit", () => {
  it("allocates the round with the committed clock", async () => {
    const m = meta();
    const ctx = ctxFor(m);
    const tool = createStageAdvancer(config);

    await tool.execute({ nextStage: "review" }, ctx as never);

    const after = ctx.session.getMeta()!;
    expect(after.currentStage).toBe("review");
    expect(after.reviewRound?.stageStartTime).toBe(after.stageStartTime);
    expect(after.reviewRound?.index).toBe(1);
    expect(roundAuditLines()).toHaveLength(1);
  });
});

describe("commit point 3 — reject routing into review", () => {
  it("allocates the round with the routing clock", async () => {
    const m = meta({ currentStage: "fix", previousStage: "review" });
    const ctx = ctxFor(m);

    const routed = await routeConfirmReject(config, ctx as never, m, "fix", "review", 1, {
      reason: "reject",
    });

    expect(routed).toBe(true);
    const after = ctx.session.getMeta()!;
    expect(after.currentStage).toBe("review");
    expect(after.reviewRound?.stageStartTime).toBe(after.stageStartTime);
    expect(after.reviewRound?.index).toBe(1);
    expect(roundAuditLines()).toHaveLength(1);
  });
});

describe("a REFUSED bound exit persists no round and audits nothing", () => {
  function boundRun(pid: string): StageExecutorRun {
    const binding: StageExecutorBinding = {
      runId: "run-240",
      pipelineId: pid,
      ownerSessionFile: "/sessions/owner.jsonl",
      stage: "develop",
      stageVisitId: 1760000000000,
      operationId: "op-240",
      agentId: "01a11bbb-c3b4-72bc-9397-4f5b9881be41",
      executorSessionFile: "/sessions/child.jsonl",
    };
    return { binding, status: "running", recovery: "none", consecutiveFailures: 0, terminalConsumed: false };
  }

  it("child caller cannot consume the owner's run ⇒ no reviewRound, no audit", async () => {
    const m = meta({ stageExecutorRun: boundRun("pipe-round-commit") });
    // Strict session: the refusal path is exercised through the real commit.
    const session = makeStrictSession(m);
    const ctx = {
      session,
      ui: { notify: () => {}, select: async () => undefined },
      pi: { sendUserMessage: () => {} },
      config,
      _ctx: {
        sessionManager: {
          getBranch: () => [],
          getEntries: () => [],
          getSessionFile: () => "/sessions/child.jsonl",
          getSessionName: () => "develop-executor#a1b2c3d4",
          getHeader: () => ({ parentSession: "/sessions/owner.jsonl" }),
        },
      },
    };

    const res = await applyVerifyPass(
      ctx as never,
      session.getMeta()!,
      "develop",
      "review" as PipelineStage,
      PASS_RESULT,
      { method: "rule", handleTerminal: false, returnResult: true } as never,
    );

    expect(res.success).toBe(false);
    const after = session.getMeta()!;
    expect(after.currentStage).toBe("develop");
    expect(after.reviewRound).toBeUndefined();
    expect(roundAuditLines()).toHaveLength(0);
  });
});

describe("dispatch-time allocation degrades to same-visit reuse", () => {
  it("a deferred/queued dispatch does NOT re-audit or re-number (rule 2)", async () => {
    const m = meta();
    const ctx = ctxFor(m);
    // Commit-side allocation happens first (the visit is born).
    await applyVerifyPass(ctx as never, m, "develop", "review" as PipelineStage, PASS_RESULT, {
      method: "rule",
      handleTerminal: false,
      returnResult: true,
    } as never);
    const committed = ctx.session.getMeta()!;
    const auditLinesAfterCommit = roundAuditLines().length;

    // …the queued dispatch is consumed a moment later on the SAME visit.
    const round = ensureReviewRound(committed, ctx.session, Date.now());

    expect(round).toEqual(committed.reviewRound!);
    expect(roundAuditLines()).toHaveLength(auditLinesAfterCommit); // no duplicate audit
  });

  it("reenter still forces index + 1 (227 semantics preserved)", async () => {
    const committedMeta = meta({
      currentStage: "review",
      stageStartTime: 1760000000500,
      reviewRound: {
        index: 1,
        stageStartTime: 1760000000500,
        enteredAt: 1760000000500,
        pipelineId: "pipe-round-commit",
      },
    });
    const session = { updateMeta: () => true };
    const reentered = ensureReviewRound(committedMeta, session, 1760000000600, "reenter");
    expect(reentered.index).toBe(2);
    expect(reentered.enteredAt).toBe(1760000000600);
  });
});
