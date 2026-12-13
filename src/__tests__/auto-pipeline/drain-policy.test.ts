/**
 * 240 Phase 3 (Goal 6): the drain intent lifecycle.
 *
 * Contract:
 * - ONE intent per stage VISIT (`stage` + `stageStartTime`): a repeat
 *   `beginDrain` is a no-op, including after the drain completed;
 * - the intent of another visit is never active (visit binding);
 * - `isDrainActive` is false once the tombstone (`completedAt`) is written;
 * - `completeDrain` is idempotent and keeps the marker (tombstone, not delete).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  beginDrain,
  completeDrain,
  isDrainActive,
} from "../../core/auto-pipeline/drain-policy";
import { makeTestConfig, makeTestMeta } from "../helpers";
import type { PipelineConfig, SessionMeta } from "../../types";

let projectRoot: string;
let config: PipelineConfig;

beforeEach(async () => {
  projectRoot = mkdtempSync(join(tmpdir(), "drain-policy-"));
  config = makeTestConfig({ projectRoot });
  const { initAuditLog } = await import("../../utils/auditLog");
  await initAuditLog(config);
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
  void config;
});

function makeSession(initial: SessionMeta) {
  let current = { ...initial };
  const patches: Partial<SessionMeta>[] = [];
  return {
    getMeta: () => current,
    updateMeta: (patch: Partial<SessionMeta>) => {
      patches.push(patch);
      current = { ...current, ...patch };
      return current;
    },
    patches,
    current: () => current,
  };
}

function meta(overrides?: Partial<SessionMeta>): SessionMeta {
  return makeTestMeta({
    currentStage: "review",
    stageStartTime: 1760000000000,
    pipelineId: "pipe-drain",
    flowState: "blocked",
    ...overrides,
  });
}

describe("beginDrain — one intent per visit", () => {
  it("writes the visit-bound intent once", () => {
    const session = makeSession(meta());
    expect(beginDrain(session, session.getMeta(), "max_loop_cycles")).toBe(true);

    const intent = session.getMeta().freezeDrain!;
    expect(intent.stage).toBe("review");
    expect(intent.stageStartTime).toBe(1760000000000);
    expect(intent.reason).toBe("max_loop_cycles");
    expect(intent.completedAt).toBeUndefined();
    expect(intent.outcome).toBeUndefined();
  });

  it("a second beginDrain for the SAME visit is a no-op", () => {
    const session = makeSession(meta());
    beginDrain(session, session.getMeta(), "max_loop_cycles");
    const first = session.getMeta().freezeDrain;
    expect(beginDrain(session, session.getMeta(), "max_loop_cycles")).toBe(false);
    expect(session.getMeta().freezeDrain).toEqual(first);
  });

  it("a completed drain keeps its tombstone: beginDrain stays a no-op", () => {
    const session = makeSession(meta());
    beginDrain(session, session.getMeta(), "max_loop_cycles");
    completeDrain(session, session.getMeta(), "verified");

    expect(beginDrain(session, session.getMeta(), "max_loop_cycles")).toBe(false);
    expect(session.getMeta().freezeDrain!.completedAt).toBeDefined();
    expect(session.getMeta().freezeDrain!.outcome).toBe("verified");
  });

  it("a NEW visit (different stageStartTime) gets a fresh intent", () => {
    const session = makeSession(meta());
    beginDrain(session, session.getMeta(), "max_loop_cycles");
    completeDrain(session, session.getMeta(), "verified");

    session.updateMeta({ stageStartTime: 1760000009999 });
    expect(beginDrain(session, session.getMeta(), "max_loop_cycles")).toBe(true);
    expect(session.getMeta().freezeDrain!.stageStartTime).toBe(1760000009999);
    expect(session.getMeta().freezeDrain!.completedAt).toBeUndefined();
  });
});

describe("isDrainActive — visit binding + tombstone", () => {
  it("false without an intent", () => {
    expect(isDrainActive(meta())).toBe(false);
  });

  it("true for the matching, unfinished visit", () => {
    const session = makeSession(meta());
    beginDrain(session, session.getMeta(), "max_loop_cycles");
    expect(isDrainActive(session.getMeta())).toBe(true);
  });

  it("false for a DIFFERENT visit (stage or clock mismatch)", () => {
    const session = makeSession(meta());
    beginDrain(session, session.getMeta(), "max_loop_cycles");

    expect(isDrainActive({ ...session.getMeta(), stageStartTime: 1760000009999 })).toBe(false);
    expect(isDrainActive({ ...session.getMeta(), currentStage: "fix" })).toBe(false);
  });

  it("false once completed (the tombstone ends the activation)", () => {
    const session = makeSession(meta());
    beginDrain(session, session.getMeta(), "max_loop_cycles");
    completeDrain(session, session.getMeta(), "verify_failed");
    expect(isDrainActive(session.getMeta())).toBe(false);
    expect(session.getMeta().freezeDrain!.outcome).toBe("verify_failed");
  });
});

describe("completeDrain — idempotent tombstone", () => {
  it("the second call does not rewrite the tombstone", () => {
    const session = makeSession(meta());
    beginDrain(session, session.getMeta(), "max_loop_cycles");
    completeDrain(session, session.getMeta(), "verified");
    const first = session.getMeta().freezeDrain;

    completeDrain(session, session.getMeta(), "verify_failed");
    expect(session.getMeta().freezeDrain).toEqual(first);
    expect(session.getMeta().freezeDrain!.outcome).toBe("verified");
  });

  it("no intent ⇒ no write at all", () => {
    const session = makeSession(meta());
    completeDrain(session, session.getMeta(), "verified");
    expect(session.patches).toHaveLength(0);
  });
});
