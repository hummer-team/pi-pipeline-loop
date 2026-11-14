/**
 * 227 Phase 2 (D-14) + 232 Phase 3 (D3): in an auto job `request-human` is
 * never a menu — and it is only an AUTO decision at all while the job is
 * actually LIVE on the sidecar.
 *
 * 227 matrix (live = true):
 * | mode   | onFail      | decision      |
 * |--------|-------------|---------------|
 * | manual | any         | stop          |
 * | smart  | stop        | stop          |
 * | smart  | auto-revise | revise-plan   |
 * | auto   | n/a         | revise-plan   |
 * | human  | any         | null (menu)   |
 *
 * 232 D3 gate (the `live` argument, computed by the caller as
 * `isAutoDocLive(readStateForActiveLock(...), meta)`): a stale auto context —
 * no sidecar, a non-`running` status, a jobId/docIndex mismatch, or a doc that
 * is no longer `running` — degrades to the human track (`null` ⇒ menu).
 */
import { describe, it, expect } from "bun:test";
import {
  resolveAutoHumanFallback,
  applyAutoHumanFallback,
} from "../../core/design-review/auto-human-fallback";
import { isAutoDocLive } from "../../core/auto-pipeline/job-liveness";
import { createJobState } from "../../core/auto-pipeline/job-state";
import type { AutoJobState } from "../../core/auto-pipeline/job-state";
import { makeTestMeta } from "../helpers";
import type { SessionMeta } from "../../types";

const autoMeta = (): SessionMeta =>
  makeTestMeta({
    currentStage: "design-review",
    autoJob: { jobId: "fallback_loop", jobPath: "docs/jobs/fallback_loop.yaml", docIndex: 0, totalDocs: 1 },
  });

/** An in-memory RUNNING sidecar whose four-way match holds for autoMeta(). */
function runningState(overrides?: { jobId?: string; docIndex?: number; docStatus?: "running" | "failed" | "completed"; status?: AutoJobState["status"] }): AutoJobState {
  const state = createJobState({
    jobId: overrides?.jobId ?? "fallback_loop",
    jobPath: "docs/jobs/fallback_loop.yaml",
    jobHash: "hash",
    docs: [{ doc: "docs/design/232_Bug.md" }],
  });
  state.status = overrides?.status ?? "running";
  state.docIndex = overrides?.docIndex ?? 0;
  state.docs[0]!.status = overrides?.docStatus ?? "running";
  return state;
}

describe("227 P2: resolveAutoHumanFallback matrix (live sidecar)", () => {
  it("human track never rewrites the menu", () => {
    expect(resolveAutoHumanFallback(makeTestMeta(), "manual", "auto-revise", true)).toBeNull();
    expect(resolveAutoHumanFallback(makeTestMeta(), "smart", "stop", true)).toBeNull();
  });

  it("auto job + manual ⇒ stop-and-report (onFail never rewrites)", () => {
    expect(resolveAutoHumanFallback(autoMeta(), "manual", "auto-revise", true)).toBe("stop");
    expect(resolveAutoHumanFallback(autoMeta(), "manual", "stop", true)).toBe("stop");
  });

  it("auto job + smart ⇒ onFail decides", () => {
    expect(resolveAutoHumanFallback(autoMeta(), "smart", "stop", true)).toBe("stop");
    expect(resolveAutoHumanFallback(autoMeta(), "smart", "auto-revise", true)).toBe("revise-plan");
  });

  it("auto mode never stops on a human request (revise-plan default)", () => {
    expect(resolveAutoHumanFallback(autoMeta(), "auto", "auto-revise", true)).toBe("revise-plan");
  });
});

describe("232 Phase 3 D3: sidecar liveness gate on request-human routing", () => {
  it("stale sidecar degrades to the human menu: autoJob + sidecar status=failed ⇒ null", () => {
    const live = isAutoDocLive(runningState({ status: "failed", docStatus: "failed" }), autoMeta());
    expect(live).toBe(false);
    expect(resolveAutoHumanFallback(autoMeta(), "smart", "stop", live)).toBeNull();
    expect(resolveAutoHumanFallback(autoMeta(), "manual", "auto-revise", live)).toBeNull();
  });

  it("truth table: every non-running sidecar shape degrades to null", () => {
    // No sidecar at all.
    expect(resolveAutoHumanFallback(autoMeta(), "manual", "auto-revise", isAutoDocLive(null, autoMeta()))).toBeNull();
    // jobId mismatch.
    expect(resolveAutoHumanFallback(
      autoMeta(), "manual", "auto-revise", isAutoDocLive(runningState({ jobId: "other_job" }), autoMeta()),
    )).toBeNull();
    // docIndex mismatch.
    expect(resolveAutoHumanFallback(
      autoMeta(), "manual", "auto-revise", isAutoDocLive(runningState({ docIndex: 1 }), autoMeta()),
    )).toBeNull();
    // The current doc is no longer running.
    expect(resolveAutoHumanFallback(
      autoMeta(), "manual", "auto-revise", isAutoDocLive(runningState({ docStatus: "completed" }), autoMeta()),
    )).toBeNull();
    // A running sidecar WITHOUT meta.autoJob stays the human track too.
    expect(resolveAutoHumanFallback(makeTestMeta(), "manual", "auto-revise", true)).toBeNull();
  });

  it("a LIVE sidecar keeps the 227 routing verbatim", () => {
    const live = isAutoDocLive(runningState(), autoMeta());
    expect(live).toBe(true);
    expect(resolveAutoHumanFallback(autoMeta(), "manual", "auto-revise", live)).toBe("stop");
    expect(resolveAutoHumanFallback(autoMeta(), "smart", "stop", live)).toBe("stop");
    expect(resolveAutoHumanFallback(autoMeta(), "smart", "auto-revise", live)).toBe("revise-plan");
  });
});

describe("227 P2: applyAutoHumanFallback", () => {
  it("`stop` outside an auto context performs no transaction and reports pending", async () => {
    const meta = makeTestMeta({ currentStage: "design-review", pipelineId: "pipe-227-fallback" });
    const ctx = { config: { projectRoot: "/nonexistent-227-fallback" }, session: {} } as never;

    const result = await applyAutoHumanFallback(ctx, meta, "stop");

    expect(result).toEqual({
      status: "handled",
      action: "pending",
      reason: "design_review_manual_fail",
    });
  });

  it("`revise-plan` is a no-op here (the coordinator routes handleFail itself)", async () => {
    const meta = makeTestMeta({ currentStage: "design-review" });
    const ctx = { config: { projectRoot: "/nonexistent-227-fallback" }, session: {} } as never;
    const result = await applyAutoHumanFallback(ctx, meta, "revise-plan");
    expect(result).toEqual({ status: "handled", action: "pending", reason: "auto_revise_plan" });
  });

  it("227 review fix 2: a child context FORWARDS the stop (never finalizes the job)", async () => {
    // `CoordinatorContext` drops `_ctx`, so the explicit `roleIsChild` evidence
    // is the ONLY thing that keeps a child from executing the owner transaction.
    const meta = autoMeta();
    const patches: Array<Partial<SessionMeta>> = [];
    const ctx = {
      config: { projectRoot: "/nonexistent-227-fallback" },
      session: {
        getMeta: () => meta,
        updateMeta: (patch: Partial<SessionMeta>) => {
          patches.push(patch);
          return meta;
        },
      },
      roleIsChild: true,
    } as never;

    const result = await applyAutoHumanFallback(ctx, meta, "stop");

    expect(result).toEqual({ status: "handled", action: "pending", reason: "design_review_manual_fail" });
    expect(patches).toHaveLength(1);
    expect(patches[0]?.autoJobStopPending).toMatchObject({ reason: "design_review_manual_fail" });
  });
});
