/**
 * 236 Phase 1 (CR-1-9 / CR-2-2): the baseline SAMPLING/PARSING theme of the
 * former single 1182-line code-deny suite — the (ii-b) dispatch-time sample
 * (`captureCodeDenyBaseline` / `parsePorcelainZ`) plus the two dispatch-path
 * e2e cases that assert HOW the baseline is sampled (both paths carry it; the
 * sample follows the stage the verifier enforces). Fixtures are shared via
 * `code-deny-test-harness.ts`; the verdict chain stays in
 * `design-review-code-deny-evidence.test.ts`.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { PipelineConfig } from "../../types";
import {
  coordinateDesignReview,
  type CoordinatorContext,
} from "../../core/design-review/coordinator";
import { computeHash, createInitialState } from "../../core/design-review/state";
import { prepareUpdateDispatch } from "../../core/design-review/update-preparation";
import { resolveStageCodeDeny } from "../../core/write-scope/code-deny";
import {
  captureCodeDenyBaseline,
  parsePorcelainZ,
} from "../../core/write-scope/code-deny-baseline";
import { __resetMemoryThrottle } from "../../utils/audit-throttle";
import { makeStrictSession, makeTestMeta } from "../helpers";
import {
  ISSUE_ID,
  PIPELINE_ID,
  REQUIREMENT_DOC,
  REVIEW_OP_ID,
  gitStatusFn,
  makeHarness,
  type Harness,
} from "./code-deny-test-harness";

let harness: Harness | undefined;

beforeEach(() => {
  // Throttles are process-local: a previous case must never supply this case's
  // window, or the "exactly one audit line" assertions read vacuously.
  __resetMemoryThrottle();
  harness = undefined;
});

afterEach(() => {
  harness?.cleanup();
  harness = undefined;
});

// ─── shared coordinator harness ─────────────────────────────────────────────

/** The coordinator context both dispatch paths are driven through. */
function coordinatorCtx(h: Harness, session: ReturnType<typeof makeStrictSession>): CoordinatorContext {
  return {
    config: h.config,
    session,
    ui: { notify: () => {} },
    pi: { sendUserMessage: () => {} },
    // 235 D10: the injected shell sample always succeeds; the dispatch
    // assertions only care that a baseline was TAKEN and committed.
    verificationOptions: { execFn: gitStatusFn("") },
    spawnOverride: async () => ({
      spawned: true,
      fallback: false,
      deferred: false,
      agentId: "agent-235-dispatch",
      dispatchOutcome: "spawned_id" as const,
    }),
  };
}
// ─── 2. (ii-b) sample + parse units ──────────────────────────────────────────

describe("235 Phase 7: the code-deny baseline sample", () => {
  it("parses -z output and keeps the NEW name of a rename", () => {
    expect(parsePorcelainZ("")).toEqual([]);
    expect(parsePorcelainZ(" M src/a.ts\0")).toEqual(["src/a.ts"]);
    expect(parsePorcelainZ("?? docs/new.md\0")).toEqual(["docs/new.md"]);
    // Rename: the ORIGINAL path is the next NUL field and must be consumed —
    // never mistaken for an entry of its own.
    expect(parsePorcelainZ("R  src/new.ts\0src/old.ts\0")).toEqual(["src/new.ts"]);
    // Copy behaves the same way.
    expect(parsePorcelainZ("C  src/copy.ts\0src/source.ts\0")).toEqual(["src/copy.ts"]);
    // De-duplicated, and a trailing NUL never yields an empty entry.
    expect(parsePorcelainZ(" M src/a.ts\0 M src/a.ts\0")).toEqual(["src/a.ts"]);
  });

  it("captureCodeDenyBaseline never shells out on its own", async () => {
    let calls = 0;
    const skippedExec = await captureCodeDenyBaseline({
      projectRoot: "/tmp/project",
      codeDeny: ["src/"],
      execFn: async () => {
        calls += 1;
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    expect(calls).toBe(1);
    expect(skippedExec.skipped).toBeUndefined();
    expect(skippedExec.baseline?.codeDeny).toEqual(["src/"]);

    // No injected shell ⇒ an honest skip, never a child_process fallback.
    const noExec = await captureCodeDenyBaseline({ projectRoot: "/tmp/project", codeDeny: ["src/"] });
    expect(noExec).toEqual({ skipped: "exec_fn_unavailable" });
    expect(noExec.baseline).toBeUndefined();
  });

  it("captureCodeDenyBaseline reports git_failed for a non-zero exit or a throw", () => {
    const failing = captureCodeDenyBaseline({
      projectRoot: "/tmp/project",
      codeDeny: ["src/"],
      execFn: async () => ({ stdout: "", stderr: "not a git repository", code: 128 }),
    });
    return failing.then((capture) => {
      expect(capture.skipped).toBe("git_failed");
      expect(capture.baseline).toBeUndefined();
    }).then(async () => {
      const throwing = await captureCodeDenyBaseline({
        projectRoot: "/tmp/project",
        codeDeny: ["src/"],
        execFn: async () => {
          throw new Error("spawn refused");
        },
      });
      expect(throwing.skipped).toBe("git_failed");
      expect(throwing.baseline).toBeUndefined();
    });
  });

  it("captureCodeDenyBaseline samples exactly the deny set and an empty set samples nothing", async () => {
    const seen: { cmd: string; args: string[]; cwd: string }[] = [];
    const capture = await captureCodeDenyBaseline({
      projectRoot: "/tmp/project",
      codeDeny: ["src/", "scripts/"],
      execFn: async (cmd, args, cwd) => {
        seen.push({ cmd, args, cwd });
        return { stdout: " M src/a.ts\0", stderr: "", code: 0 };
      },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.cmd).toBe("git");
    // 235 CR-1-3: `-uall` is part of the frozen argv — without it a wholly
    // untracked deny directory collapses into one `?? dir/` entry.
    expect(seen[0]!.args).toEqual(["status", "--porcelain", "-z", "-uall", "--", "src/", "scripts/"]);
    expect(seen[0]!.cwd).toBe("/tmp/project");
    expect(capture.baseline?.paths).toEqual(["src/a.ts"]);

    let emptyCalls = 0;
    const empty = await captureCodeDenyBaseline({
      projectRoot: "/tmp/project",
      codeDeny: [],
      execFn: async () => {
        emptyCalls += 1;
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    // An empty deny set has nothing to prove: sampling the whole tree would
    // blame unrelated dirt.
    expect(emptyCalls).toBe(0);
    expect(empty.baseline).toEqual({ capturedAt: expect.any(Number), paths: [], codeDeny: [] });
  });
});

describe("235 Phase 7: the dispatch-time baseline sampling", () => {
  it("a dispatched update always carries a baseline on BOTH dispatch paths", async () => {
    // ── path 1: the FAIL-consumption dispatch (handleFail) ──────────────────
    harness = makeHarness();
    const h = harness;
    const reviewMeta = makeTestMeta({
      currentStage: "design-review",
      pipelineId: PIPELINE_ID,
      requirementDoc: path.join(h.projectRoot, REQUIREMENT_DOC),
      designReview: {
        ...createInitialState(h.planDoc, "menu", h.planHash, undefined, {
          pipelineId: PIPELINE_ID,
          requirementDoc: path.join(h.projectRoot, REQUIREMENT_DOC),
        }),
        phase: "review_running",
        reportDoc: h.reportDoc,
        operation: {
          operationId: REVIEW_OP_ID,
          kind: "review",
          stageVisitId: Date.now(),
          attempt: 1,
          // Terminal: the review report already landed.
          dispatchState: "completed",
          agentId: "agent-review-1",
          inputHash: h.planHash,
          round: 1,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      },
    });
    const failSession = makeStrictSession(reviewMeta);
    const failCtx = coordinatorCtx(h, failSession);
    const sampleStageDeny = resolveStageCodeDeny(h.config, failSession.getMeta()!.currentStage);

    const r = await coordinateDesignReview(failCtx, failSession.getMeta()!, "settle");
    expect(r.status === "handled" && r.action).toBe("routed");

    const afterFail = failSession.getMeta()!;
    const updateOpId = afterFail.designReview!.operation!.operationId;
    expect(afterFail.designReview!.operation!.kind).toBe("update");
    const failBaseline = afterFail.designReview!.codeDenyBaseline;
    expect(failBaseline).toBeDefined();
    expect(failBaseline!.codeDeny).toEqual(sampleStageDeny);
    // The ledger reset proves the recorder RAN (recordedAt) with zero grants.
    expect(afterFail.designReviewScopedWrites?.operationId).toBe(updateOpId);
    expect(afterFail.designReviewScopedWrites?.paths).toEqual([]);
    expect(afterFail.designReviewScopedWrites?.recordedAt).toBeGreaterThan(0);

    // ── path 2: the `update_ready` retry dispatch (handleUpdateReady) ───────
    harness.cleanup();
    harness = makeHarness();
    const h2 = harness;
    const readyMeta = makeTestMeta({
      currentStage: "plan",
      pipelineId: PIPELINE_ID,
      requirementDoc: path.join(h2.projectRoot, REQUIREMENT_DOC),
      designReview: {
        ...createInitialState(h2.planDoc, "menu", h2.planHash, undefined, {
          pipelineId: PIPELINE_ID,
          requirementDoc: path.join(h2.projectRoot, REQUIREMENT_DOC),
        }),
        phase: "update_ready",
        round: 1,
      },
    });
    const readySession = makeStrictSession(readyMeta);
    const readyCtx = coordinatorCtx(h2, readySession);
    const readyStageDeny = resolveStageCodeDeny(h2.config, readySession.getMeta()!.currentStage);

    const r2 = await coordinateDesignReview(readyCtx, readySession.getMeta()!, "settle");
    expect(r2.status === "handled" && r2.action).toBe("routed");

    const afterReady = readySession.getMeta()!;
    const readyOpId = afterReady.designReview!.operation!.operationId;
    expect(afterReady.designReview!.codeDenyBaseline).toBeDefined();
    expect(afterReady.designReview!.codeDenyBaseline!.codeDeny).toEqual(readyStageDeny);
    expect(afterReady.designReviewScopedWrites?.operationId).toBe(readyOpId);
    expect(afterReady.designReviewScopedWrites?.paths).toEqual([]);
    expect(afterReady.designReviewScopedWrites?.recordedAt).toBeGreaterThan(0);
  });

  it("the baseline samples the SAME stage the verifier enforces", async () => {
    harness = makeHarness();
    const h = harness;
    // DR-2-5: the two stages resolve DIFFERENT deny sets, so a hardcoded
    // "plan" is observable. Inside the review round `currentStage` is
    // "design-review" — the sample must follow it.
    const config = h.config;
    config.stages["design-review"] = {
      ...config.stages["design-review"],
      allowedReadOnlyPaths: ["src/", "scripts/", "apps/"],
    } as PipelineConfig["stages"]["design-review"];
    config.stages["plan"] = {
      ...config.stages["plan"],
      allowedReadOnlyPaths: ["src/", "scripts/"],
    } as PipelineConfig["stages"]["plan"];

    const reviewStageDeny = resolveStageCodeDeny(config, "design-review");
    const planStageDeny = resolveStageCodeDeny(config, "plan");
    expect(reviewStageDeny).not.toEqual(planStageDeny);

    const base = createInitialState(h.planDoc, "menu", h.planHash, undefined, {
      pipelineId: PIPELINE_ID,
      requirementDoc: path.join(h.projectRoot, REQUIREMENT_DOC),
    });
    const prepared = await prepareUpdateDispatch({
      config,
      meta: makeTestMeta({
        currentStage: "design-review",
        pipelineId: PIPELINE_ID,
        requirementDoc: path.join(h.projectRoot, REQUIREMENT_DOC),
      }),
      baseState: { ...base, phase: "update_ready" },
      reportDoc: h.reportDoc,
      reportHash: computeHash(fs.readFileSync(h.reportDoc, "utf-8")),
      issues: ["Missing error handling"],
      issueIds: [ISSUE_ID],
      stageVisitId: Date.now(),
      execFn: gitStatusFn(""),
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;

    const baseline = prepared.candidate.codeDenyBaseline;
    expect(baseline).toBeDefined();
    expect(baseline!.codeDeny).toEqual(reviewStageDeny);
    // The hardcoded "plan" set must be absent from the sample.
    expect(baseline!.codeDeny).not.toEqual(planStageDeny);
  });
});
