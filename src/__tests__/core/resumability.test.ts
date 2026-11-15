/**
 * 233 Phase 0: the SINGLE resumability predicate (D7/D11).
 *
 * Covered here (per the plan's 单元测试目标):
 * - aborted + resumable stage ⇒ resumable;
 * - `completed` ⇒ `stage_not_resumable` (D11 hard assertion);
 * - `awaiting_human` ⇒ not resumable;
 * - running + no spawn / no pending ⇒ resumable (stalled);
 * - running + probe `live` ⇒ `run_not_interrupted`;
 * - running + reserved within TTL ⇒ not resumable;
 * - `autoLockHeldElsewhere` ⇒ `run_active` (D7 lock evidence).
 *
 * NOT covered: real subagent probing (a `probeAgent` stub is injected) and
 * refusal-copy wording order beyond the contractual literals.
 */
import { describe, it, expect } from "bun:test";
import type { SessionMeta } from "../../types";
import { makeTestMeta } from "../helpers";
import {
  buildRunningDocEvidence,
  describeNotResumable,
  isResumableRun,
} from "../../core/resume/resumability";

const NOW = 1_000_000;
const noProbe = () => "unknown" as const;

function metaWith(overrides: Partial<SessionMeta>): SessionMeta {
  return makeTestMeta({ pipelineId: "pipe-resume-001", ...overrides });
}

describe("isResumableRun — predicate table", () => {
  it("aborted + resumable stage ⇒ resumable", () => {
    const meta = metaWith({ currentStage: "develop" });
    expect(
      isResumableRun(meta, {
        flowState: "aborted",
        stalledEvidence: buildRunningDocEvidence(meta, { now: NOW, probeAgent: noProbe }),
      }),
    ).toEqual({ resumable: true });
  });

  it("completed ⇒ stage_not_resumable (D11: never resumable)", () => {
    const meta = metaWith({ currentStage: "completed" });
    const verdict = isResumableRun(meta, {
      flowState: "aborted",
      stalledEvidence: buildRunningDocEvidence(meta, { now: NOW, probeAgent: noProbe }),
    });
    expect(verdict).toEqual({ resumable: false, reason: "stage_not_resumable" });
  });

  it("awaiting_human ⇒ not resumable", () => {
    const meta = metaWith({ currentStage: "awaiting_human" });
    const verdict = isResumableRun(meta, {
      flowState: "aborted",
      stalledEvidence: buildRunningDocEvidence(meta, { now: NOW, probeAgent: noProbe }),
    });
    expect(verdict).toEqual({ resumable: false, reason: "stage_not_resumable" });
  });

  it("running + no spawn / no pending ⇒ resumable (stalled)", () => {
    const meta = metaWith({ currentStage: "review" });
    expect(
      isResumableRun(meta, {
        flowState: "running",
        stalledEvidence: buildRunningDocEvidence(meta, { now: NOW, probeAgent: noProbe }),
      }),
    ).toEqual({ resumable: true });
  });

  it("running + probe live ⇒ run_not_interrupted", () => {
    const meta = metaWith({
      currentStage: "review",
      activeSpawns: {
        review: { agentName: "reviewer", agentId: "agent-live-1", startedAt: NOW - 1000 },
      },
    });
    const verdict = isResumableRun(meta, {
      flowState: "running",
      stalledEvidence: buildRunningDocEvidence(meta, {
        now: NOW,
        probeAgent: () => "live",
      }),
    });
    expect(verdict).toEqual({ resumable: false, reason: "run_not_interrupted" });
  });

  it("running + reserved and within TTL ⇒ not resumable", () => {
    const meta = metaWith({
      currentStage: "review",
      activeSpawns: {
        review: { agentName: "reviewer", startedAt: NOW - 1000, reserved: true },
      },
    });
    const verdict = isResumableRun(meta, {
      flowState: "running",
      stalledEvidence: buildRunningDocEvidence(meta, { now: NOW, probeAgent: noProbe }),
    });
    expect(verdict).toEqual({ resumable: false, reason: "run_not_interrupted" });
  });

  it("autoLockHeldElsewhere ⇒ run_active (D7 lock evidence)", () => {
    const meta = metaWith({ currentStage: "develop" });
    const verdict = isResumableRun(meta, {
      flowState: "aborted",
      stalledEvidence: buildRunningDocEvidence(meta, { now: NOW, probeAgent: noProbe }),
      autoLockHeldElsewhere: true,
    });
    expect(verdict).toEqual({ resumable: false, reason: "run_active" });
  });
});

describe("describeNotResumable — the only refusal copy", () => {
  const meta = metaWith({ currentStage: "completed" });

  it("stage_not_resumable names both exits and the literal reason", () => {
    const text = describeNotResumable("stage_not_resumable", meta);
    expect(text).toContain("cannot be resumed");
    expect(text).toContain("stage_not_resumable");
    expect(text).toContain("Restart job");
    expect(text).toContain("/pipeline-start");
  });

  it("run_active names the status exit", () => {
    const text = describeNotResumable("run_active", metaWith({ currentStage: "review" }));
    expect(text).toContain("cannot be resumed");
    expect(text).toContain("run_active");
    expect(text).toContain("/pipeline-status");
  });
});
