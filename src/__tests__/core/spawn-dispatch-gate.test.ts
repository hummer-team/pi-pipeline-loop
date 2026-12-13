/**
 * 240 Phase 0 (Goal 1/2, D-B): the unified dispatch suppression gate.
 *
 * Contract:
 * - a running pipeline is never suppressed;
 * - frozen (blocked / aborted / legacy terminated / awaiting_human) ⇒ `frozen`;
 * - dormant (no pipelineId / completed) ⇒ `dormant`;
 * - both spawn entries honour the gate: a suppressed dispatch returns
 *   `deferred: true` and audits `stage_spawn_suppressed` with the reason —
 *   the existing `deferred` semantics keep the queue entry and burn no attempt.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveDispatchSuppression } from "../../core/spawn-dispatch-gate";
import { spawnStageSubagent, spawnClarifyStageSubagent } from "../../utils/subagent-rpc";
import { getDateAuditFileName, initAuditLog } from "../../utils/auditLog";
import { makeTestConfig, makeTestMeta, deployDispatchAssets } from "../helpers";
import type { PipelineConfig, SessionMeta } from "../../types";

let projectRoot: string;
let config: PipelineConfig;

beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), "spawn-dispatch-gate-"));
  config = makeTestConfig({ projectRoot });
  deployDispatchAssets(config);
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
});

function meta(overrides?: Partial<SessionMeta>): SessionMeta {
  return makeTestMeta({
    currentStage: "develop",
    stageStartTime: 1760000000000,
    pipelineId: "pipe-gate",
    requirementDoc: "docs/design/240_Bug.md",
    ...overrides,
  });
}

/** Minimal in-memory session adapter (spawn entries only read/write meta). */
function makeSession(initial: SessionMeta) {
  let current = { ...initial };
  return {
    getMeta: () => current,
    updateMeta: (patch: Partial<SessionMeta>) => {
      current = { ...current, ...patch };
      return current;
    },
  };
}

function readAudit(): string {
  const logPath = join(
    config.projectRoot,
    ".pi/audit",
    "pipe-gate",
    "log",
    getDateAuditFileName(),
  );
  return existsSync(logPath) ? readFileSync(logPath, "utf-8") : "";
}

describe("resolveDispatchSuppression — truth table", () => {
  it("a running pipeline is NOT suppressed", () => {
    expect(resolveDispatchSuppression(meta({ flowState: "running" }))).toEqual({ suppressed: false });
    // Unset flowState on a live, non-terminal stage is running too.
    expect(resolveDispatchSuppression(meta())).toEqual({ suppressed: false });
  });

  it("blocked (frozen) and awaiting_human (legacy freeze point) ⇒ frozen", () => {
    expect(resolveDispatchSuppression(meta({ flowState: "blocked" }))).toEqual({
      suppressed: true,
      reason: "frozen",
    });
    expect(resolveDispatchSuppression(meta({ currentStage: "awaiting_human" }))).toEqual({
      suppressed: true,
      reason: "frozen",
    });
  });

  it("aborted ⇒ frozen (an aborted pipeline never dispatches)", () => {
    expect(resolveDispatchSuppression(meta({ flowState: "aborted" }))).toEqual({
      suppressed: true,
      reason: "frozen",
    });
  });

  it("legacy terminated meta without flowState ⇒ frozen", () => {
    expect(resolveDispatchSuppression(meta({ terminated: true }))).toEqual({
      suppressed: true,
      reason: "frozen",
    });
  });

  it("completed ⇒ dormant", () => {
    expect(resolveDispatchSuppression(meta({ currentStage: "completed" }))).toEqual({
      suppressed: true,
      reason: "dormant",
    });
  });

  it("no meta / no pipelineId ⇒ dormant", () => {
    expect(resolveDispatchSuppression(undefined)).toEqual({ suppressed: true, reason: "dormant" });
    expect(resolveDispatchSuppression(meta({ pipelineId: undefined }))).toEqual({
      suppressed: true,
      reason: "dormant",
    });
  });
});

describe("the gate applied at every spawn entry", () => {
  it("frozen meta ⇒ spawnStageSubagent returns deferred + audits stage_spawn_suppressed(frozen)", async () => {
    await initAuditLog(config);
    const session = makeSession(meta({ flowState: "blocked" }));
    const result = await spawnStageSubagent({}, config, "develop", session.getMeta()!, {
      session,
      runtimeCtx: { session },
    });

    expect(result.spawned).toBe(false);
    expect(result.fallback).toBe(false);
    expect(result.deferred).toBe(true);
    // The gate runs BEFORE any dispatch: no spawn/fallback audit exists.
    const audit = readAudit();
    expect(audit).toContain("stage_spawn_suppressed");
    expect(audit).toContain("reason=frozen");
    expect(audit).toContain("stage=develop");
    expect(audit).not.toContain("stage_spawn_rpc");
    expect(audit).not.toContain("stage_spawn_fallback");
  });

  it("frozen meta ⇒ spawnClarifyStageSubagent is suppressed the same way", async () => {
    await initAuditLog(config);
    const session = makeSession(meta({ currentStage: "clarify", flowState: "blocked" }));
    const result = await spawnClarifyStageSubagent({}, config, session.getMeta()!, {
      session,
      runtimeCtx: { session },
    });

    expect(result).toEqual({ spawned: false, fallback: false, deferred: true });
    const audit = readAudit();
    expect(audit).toContain("stage_spawn_suppressed");
    expect(audit).toContain("stage=clarify");
    expect(audit).toContain("reason=frozen");
  });

  it("dormant meta ⇒ suppressed with reason=dormant (no dispatch)", async () => {
    await initAuditLog(config);
    const session = makeSession(meta({ currentStage: "completed" }));
    const result = await spawnStageSubagent({}, config, "develop", session.getMeta()!, {
      session,
      runtimeCtx: { session },
    });

    expect(result.deferred).toBe(true);
    expect(readAudit()).toContain("reason=dormant");
  });

  it("a running pipeline is NOT suppressed (control: the gate is not a blanket block)", async () => {
    await initAuditLog(config);
    const session = makeSession(meta({ flowState: "running" }));
    await spawnStageSubagent({}, config, "develop", session.getMeta()!, {
      session,
      runtimeCtx: { session },
    });
    // Not suppressed: the call reaches the ordinary dispatch chain, which
    // (without a subagent transport) ends in the notify/audit fallback path.
    expect(readAudit()).not.toContain("stage_spawn_suppressed");
  });
});
