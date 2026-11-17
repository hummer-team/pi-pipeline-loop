/**
 * 235 Phase 4 (D1/D3) — the settle/advance consumption gate, driven through the
 * REAL hook (`createAgentSettled`) and the REAL tool (`stage_advance`).
 *
 * The incident being replayed (requirement `235_Bug.md:248`): an update
 * executor was still writing while the owner settled, so the plan-byte check
 * ran too early and produced `paused:no-change` — a DEAD state for a plan the
 * executor was about to revise. The gate must:
 *
 * 1. defer while the bound operation has live evidence (audited, no phase
 *    change, no `paused`, no round bump);
 * 2. consume only AFTER the terminal writeback (`design_review_terminal`);
 * 3. never defer unboundedly — each persisted basis escapes at
 *    `spawnWaitTimeoutMs` (DR-1-2 / DR-2-2), and `executor_run` is NOT exempt
 *    (that exemption is what made the bounded branches unreachable in round 2);
 * 4. speak to the model in next-step prose, not a bare machine token (DR-3-4).
 *
 * DR-3-3 (slow but legitimate executor) and the Phase 5 self-heal half of it
 * live in this file too: the escape is a RECOVERABLE cost, not a deadlock.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DesignReviewOperation, PipelineConfig, SessionMeta } from "../../types";
import { createAgentSettled } from "../../core/agent-settled";
import { createStageAdvancer } from "../../core/stage-advancer";
import { createInitialState, computeHash } from "../../core/design-review/state";
import { designReviewOperationIsLive } from "../../core/design-review/operation-liveness";
import { maybeAutoAskReprompt } from "../../core/auto-pipeline/ask-reprompt";
import { createJobState, writeJobState } from "../../core/auto-pipeline/job-state";
import { initAuditLog, __resetAuditDirPath, __setSafeWriteAuditLogOverride } from "../../utils/auditLog";
import { __resetMemoryThrottle } from "../../utils/audit-throttle";
import {
  makeTestConfig,
  makeTestMeta,
  makeStrictSession,
  deployDispatchAssets,
  writebackDesignReviewTerminal,
  auditLogFileFor,
} from "../helpers";
import type { StageExecutorRun } from "../../core/stage-executor/contracts";

const PIPELINE_ID = "pipe-settle-live-defer";
const REQUIREMENT_DOC = "docs/191_Feat.md";
const BOUND_MS = 120_000;

/** Operation ids must be UUIDs for the standalone receipt derivation. */
const UPDATE_OP_ID = "88888888-8888-4888-8888-888888888888";

type Harness = {
  projectRoot: string;
  planDoc: string;
  planHash: string;
  config: PipelineConfig;
  hook: ReturnType<typeof createAgentSettled>;
  hookCtx: Record<string, unknown>;
  session: ReturnType<typeof makeStrictSession>;
  cleanup: () => void;
};

function readAudit(projectRoot: string): string[] {
  try {
    return fs
      .readFileSync(auditLogFileFor(path.join(projectRoot, ".pi", "audit"), PIPELINE_ID), "utf-8")
      .split("\n")
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** Every audit line that names `event`. */
function auditLines(projectRoot: string, event: string): string[] {
  return readAudit(projectRoot).filter((line) => line.includes(event));
}

/** Numeric value of one `key=value` field on a single audit line. */
function auditField(line: string, key: string): number {
  const match = new RegExp(`\\b${key}=(-?\\d+)`).exec(line);
  if (!match) throw new Error(`audit line is missing ${key}: ${line}`);
  return Number(match[1]);
}

function makeHarness(meta: SessionMeta, opts?: { spawnWaitTimeoutMs?: number }): Harness {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dr-settle-live-"));
  fs.mkdirSync(path.join(projectRoot, "docs"), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, ".pi", "audit"), { recursive: true });
  const planDoc = path.join(projectRoot, "docs", "191_Feat_plan.md");
  fs.writeFileSync(planDoc, "# Plan\n\ninitial design\n", "utf-8");
  fs.writeFileSync(path.join(projectRoot, REQUIREMENT_DOC), "# Requirements\nx\n", "utf-8");

  const config = makeTestConfig({
    projectRoot,
    ...(opts?.spawnWaitTimeoutMs !== undefined ? { spawnWaitTimeoutMs: opts.spawnWaitTimeoutMs } : {}),
  });
  deployDispatchAssets(config);
  // Audit routing must be live or every `*(event)` assertion below would read
  // an empty file and pass vacuously.
  void initAuditLog(config);

  const session = makeStrictSession(meta);
  return {
    projectRoot,
    planDoc,
    planHash: computeHash(fs.readFileSync(planDoc, "utf-8")),
    config,
    hook: createAgentSettled(config),
    hookCtx: makeHookCtx(session),
    session,
    cleanup: () => {
      __resetAuditDirPath();
      fs.rmSync(projectRoot, { recursive: true, force: true });
    },
  };
}

function makeHookCtx(session: ReturnType<typeof makeStrictSession>): Record<string, unknown> {
  return {
    session,
    pi: { sendUserMessage: () => {} },
    ui: {
      notify: () => {},
      setStatus: () => {},
      select: async () => undefined,
      confirm: async () => false,
    },
    _ctx: {
      sessionManager: {
        // An empty branch = "no readable user turn" → the source gate
        // fails open to "pipeline turn" (the same fixture shape the existing
        // design-review hook tests use).
        getBranch: () => [],
        getEntries: () => [],
        getSessionFile: () => path.join(session.getMeta()!.designReview!.planDoc, "..", "owner.jsonl"),
        getSessionName: () => "owner",
        getHeader: () => undefined,
      },
    },
  };
}

/** The bound executor run of the CURRENT update operation. */
function boundRun(operationId: string, status: StageExecutorRun["status"]): StageExecutorRun {
  return {
    binding: {
      runId: "run-settle-1",
      pipelineId: PIPELINE_ID,
      ownerSessionFile: "/tmp/owner.jsonl",
      stage: "plan",
      stageVisitId: 1,
      operationId,
      agentId: "agent-update-1",
    },
    status,
    recovery: "none",
    consecutiveFailures: 0,
    terminalConsumed: false,
  };
}

/**
 * The plan-stage UPDATE fixture: an authorized update operation on an unchanged
 * plan — the exact shape whose premature consumption produced the false
 * `no-change` pause.
 */
function updateRunningMeta(opts: {
  planDoc: string;
  planHash: string;
  /** Age of the deciding fact (ms before `now`). */
  elapsedMs?: number;
  dispatchState?: DesignReviewOperation["dispatchState"];
  run?: StageExecutorRun;
}): SessionMeta {
  const age = opts.elapsedMs ?? 1_000;
  const now = Date.now();
  const base = createInitialState(opts.planDoc, "menu", opts.planHash, undefined, {
    pipelineId: PIPELINE_ID,
    requirementDoc: REQUIREMENT_DOC,
  });
  const operation: DesignReviewOperation = {
    operationId: UPDATE_OP_ID,
    kind: "update",
    stageVisitId: 1,
    attempt: 1,
    dispatchState: opts.dispatchState ?? "dispatched",
    agentId: "agent-update-1",
    inputHash: opts.planHash,
    round: 1,
    createdAt: now - age,
    updatedAt: now - age,
  };
  return makeTestMeta({
    currentStage: "plan",
    pipelineId: PIPELINE_ID,
    requirementDoc: REQUIREMENT_DOC,
    designReview: { ...base, phase: "update_running", operation } as SessionMeta["designReview"],
    loopCycleCount: 0,
    ...(opts.run !== undefined ? { stageExecutorRun: opts.run } : {}),
  });
}

let harness: Harness | undefined;

beforeEach(async () => {
  // Escape audits are throttled per (operation, basis, anchor); tests must not
  // inherit another case's window or the assertion would read a missing line.
  __resetMemoryThrottle();
  harness = undefined;
});

afterEach(() => {
  harness?.cleanup();
  harness = undefined;
  __setSafeWriteAuditLogOverride(null);
});

describe("235 Phase 4: settle defers while the bound update operation is live", () => {
  it("the incident replay defers, and consumes only after the terminal writeback", async () => {
    // ── Step 1: run running ∧ dispatchState dispatched ⇒ DEFER ─────────────
    const meta = updateRunningMeta({ planDoc: "/placeholder", planHash: "x" });
    harness = makeHarness(meta);
    const h = harness;
    // Re-bind the fixture to the harness's real plan path + hash.
    h.session.updateMeta(updateRunningMeta({ planDoc: h.planDoc, planHash: h.planHash, run: boundRun(UPDATE_OP_ID, "running") }));

    await h.hook.handler(h.hookCtx as never);

    const afterDefer = h.session.getMeta()!;
    expect(afterDefer.designReview?.phase).toBe("update_running");
    expect(afterDefer.designReview?.pauseReason).toBeUndefined();
    expect(afterDefer.designReview?.round).toBe(1);
    const deferrals = auditLines(h.projectRoot, "design_review_settle_deferred_operation_live");
    expect(deferrals).toHaveLength(1);
    // The audit must name the BASIS that produced the deferral, so an operator
    // can tell a stale persisted fact from fresh probe evidence.
    expect(deferrals[0]).toContain(`basis=executor_run`);
    expect(deferrals[0]).toContain(`operationId=${UPDATE_OP_ID}`);
    // Nothing consumed, so nothing was verified either.
    expect(auditLines(h.projectRoot, "design_review_coordinator")).toHaveLength(0);

    // ── Step 2: the PRODUCTION terminal writeback lands ⇒ consume now ──────
    writebackDesignReviewTerminal(h.session, UPDATE_OP_ID, "agent-update-1");
    const afterTerminal = h.session.getMeta()!;
    expect(afterTerminal.stageExecutorRun?.status).toBe("completed");
    expect(afterTerminal.designReview?.operation?.dispatchState).toBe("completed");

    await h.hook.handler(h.hookCtx as never);

    const consumed = h.session.getMeta()!;
    // The consumption could only happen AFTER the terminal: the plan was never
    // revised, so the domain verdict is `paused(no-change)` — now a TRUE one.
    expect(consumed.designReview?.phase).toBe("paused");
    expect(consumed.designReview?.pauseReason).toBe("no-change");
    expect(auditLines(h.projectRoot, "design_review_settle_deferred_operation_live")).toHaveLength(1);
  });

  it("a dispatched operation past the bound escapes instead of deferring (and the re-prompt budget resumes)", async () => {
    // DR-1-2: `dispatchState` is a PERSISTED fact that goes stale when the
    // terminal writeback is lost. Without a bound the job would hang silently
    // forever (an auto job's wall clock is unbounded).
    const meta = updateRunningMeta({ planDoc: "/placeholder", planHash: "x", elapsedMs: BOUND_MS + 1 });
    harness = makeHarness(meta);
    const h = harness;
    h.session.updateMeta(
      updateRunningMeta({ planDoc: h.planDoc, planHash: h.planHash, elapsedMs: BOUND_MS + 1 }),
    );

    await h.hook.handler(h.hookCtx as never);

    const escapes = auditLines(h.projectRoot, "design_review_operation_liveness_escape");
    expect(escapes).toHaveLength(1);
    expect(escapes[0]).toContain("[WARN]");
    expect(auditField(escapes[0]!, "timeoutMs")).toBe(BOUND_MS);
    expect(auditField(escapes[0]!, "elapsedMs")).toBeGreaterThanOrEqual(BOUND_MS + 1);
    // The escape RELEASES the deferral — it never itself pauses. The settle
    // proceeds to verification and reaches a conclusion (here: the honest
    // `paused(no-change)`, because the plan really was untouched).
    const after = h.session.getMeta()!;
    expect(after.designReview?.phase).toBe("paused");
    expect(after.designReview?.pauseReason).toBe("no-change");
    expect(auditLines(h.projectRoot, "design_review_settle_deferred_operation_live")).toHaveLength(0);
    // The pipeline itself is NOT frozen: the escape is a degradation, not a stop.
    expect(after.flowState ?? "running").toBe("running");
    // The re-prompt exclusion is closed by the same verdict (`live:false`), so
    // the budget can be spent again — the exclusion can never become permanent.
    expect(designReviewOperationIsLive(after, h.config).live).toBe(false);
  });

  it("a running bound run past the bound escapes too — the branch DR-2-2 proved unreachable", async () => {
    const meta = updateRunningMeta({
      planDoc: "/placeholder",
      planHash: "x",
      elapsedMs: BOUND_MS + 1,
      run: boundRun(UPDATE_OP_ID, "running"),
    });
    harness = makeHarness(meta);
    const h = harness;
    h.session.updateMeta(
      updateRunningMeta({
        planDoc: h.planDoc,
        planHash: h.planHash,
        elapsedMs: BOUND_MS + 1,
        dispatchState: "dispatched",
        run: boundRun(UPDATE_OP_ID, "running"),
      }),
    );

    await h.hook.handler(h.hookCtx as never);

    const escapes = auditLines(h.projectRoot, "design_review_operation_liveness_escape");
    expect(escapes).toHaveLength(1);
    // BOTH persisted facts are stale here; the resolved basis must still be
    // `executor_run` and it must still escape (no "return live early" short
    // circuit, which is what made this branch unreachable before).
    expect(escapes[0]).toContain("basis=executor_run");
    expect(auditField(escapes[0]!, "timeoutMs")).toBe(BOUND_MS);
    expect(h.session.getMeta()!.designReview?.phase).toBe("paused");
    expect(auditLines(h.projectRoot, "design_review_settle_deferred_operation_live")).toHaveLength(0);
  });

  it("a legitimately slow executor past the bound still recovers through the self-heal path", async () => {
    // DR-3-3: the requirement's own incident timing — dispatch 15:19:24,
    // terminal 15:23:23 = 239s, against the shared 120s bound. The gate WILL
    // expire first; that must be a bounded, recoverable cost:
    //   (a) exactly one escape audit naming `executor_run` with the real
    //       elapsed value and the applied bound;
    //   (b)/(c) the settlement pauses `no-change` and the Phase 5 self-heal
    //       path then re-opens the update write domain and re-verifies the
    //       SAME operation (asserted in the phase-5 file, which owns the
    //       write-policy predicate);
    //   (d) the flow stays `running` throughout — never frozen, never lost.
    const elapsed = 239_000;
    const meta = updateRunningMeta({
      planDoc: "/placeholder",
      planHash: "x",
      elapsedMs: elapsed,
      run: boundRun(UPDATE_OP_ID, "running"),
    });
    harness = makeHarness(meta, { spawnWaitTimeoutMs: BOUND_MS });
    const h = harness;
    h.session.updateMeta(
      updateRunningMeta({
        planDoc: h.planDoc,
        planHash: h.planHash,
        elapsedMs: elapsed,
        run: boundRun(UPDATE_OP_ID, "running"),
      }),
    );

    await h.hook.handler(h.hookCtx as never);

    const escapes = auditLines(h.projectRoot, "design_review_operation_liveness_escape");
    expect(escapes).toHaveLength(1);
    expect(escapes[0]).toContain("basis=executor_run");
    expect(auditField(escapes[0]!, "timeoutMs")).toBe(BOUND_MS);
    // Now drifts between fixture construction and the handler, so the recorded
    // elapsed only ever grows past the fixture value.
    expect(auditField(escapes[0]!, "elapsedMs")).toBeGreaterThanOrEqual(elapsed);

    const after = h.session.getMeta()!;
    expect(after.designReview?.phase).toBe("paused");
    expect(after.designReview?.pauseReason).toBe("no-change");
    // (d) The escape is a DEGRADED settle, never a hard stop.
    expect(after.flowState ?? "running").toBe("running");
    // The operation identity survives the escape: the owner can persist the
    // revision against THIS operation instead of starting a new round.
    expect(after.designReview?.operation?.operationId).toBe(UPDATE_OP_ID);
    expect(after.designReview?.round).toBe(1);
  });
});

describe("235 Phase 4: the live-operation pending result is actionable (DR-3-4)", () => {
  it("the live-operation pending result tells the model to end its turn", async () => {
    // The tool entry is exercised WITHOUT a run record: `stage_advance` must
    // reach the coordinator as an owner call, and a `dispatched` operation is
    // enough liveness evidence for the gate.
    const meta = updateRunningMeta({ planDoc: "/placeholder", planHash: "x" });
    harness = makeHarness(meta);
    const h = harness;
    h.session.updateMeta(updateRunningMeta({ planDoc: h.planDoc, planHash: h.planHash }));

    const sessions = h.session;
    const tool = createStageAdvancer(h.config);
    const result = (await tool.execute({ nextStage: "design-review" }, {
      session: sessions,
      pi: { sendUserMessage: () => {} },
      ui: { notify: () => {}, setStatus: () => {}, select: async () => undefined },
      _ctx: {
        sessionManager: {
          getBranch: () => [],
          getEntries: () => [],
          getSessionFile: () => "/tmp/owner.jsonl",
          getSessionName: () => "owner",
          getHeader: () => undefined,
        },
      },
    } as never)) as Record<string, unknown>;

    // Honest flags: a WAITING state is not a success, and it is not a failure.
    expect(result.action).toBe("pending");
    expect(result.success).toBe(false);
    const message = String(result.message);
    // The reason token alone ("design_review_operation_live") was the same
    // defect shape as the named `message:"no-change"`; the copy must say what
    // the model is supposed to DO, i.e. nothing — end the turn.
    expect(message).not.toBe("design_review_operation_live");
    expect(message).toContain("end your turn");
    expect(message).toContain("terminal writeback");
    // No phase movement, no dispatch, no pause from a tool call either.
    const after = h.session.getMeta()!;
    expect(after.designReview?.phase).toBe("update_running");
    expect(after.designReview?.pauseReason).toBeUndefined();
    expect(auditLines(h.projectRoot, "design_review_settle_deferred_operation_live").length).toBeGreaterThanOrEqual(1);
  });
});