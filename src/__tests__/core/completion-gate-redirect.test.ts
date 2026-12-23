/**
 * 238 Phase 4: the completion gate's ④ (`fix_commit_unproven`) REDIRECT —
 * `enforceCompletionGate` returns the FULL failure (with
 * `failure.redirectStage === "fix"`) and FIVE entries consume it:
 *
 *   1. tool         — `stage_advance` routes review → fix itself;
 *   2. settle       — `applyVerifyPass` passes the failure through and the
 *                     settle side (agent-settled) routes via routeReviewFailAuto;
 *   3. verify-tool  — `pipeline_verify` returns the executable prompt with
 *                     `redirectStage` passed through (the tool cannot route);
 *   4. menu         — the decision menu (`executeDecision` advance/skip) routes
 *                     via the dynamically imported `routeConfirmReject`;
 *   5. handoff      — `pipeline_handoff` routes via the exported
 *                     `routeConfirmReject`.
 *
 * 262 Phase 2 (Q2-B): family ① consumers (settle / confirm_approve /
 * deferred_advance) reach the redirect through the ONE sink inside
 * `autoAdvanceAfterVerify` (entry: settle / confirm_approve / deferred_advance);
 * `applyVerifyPass` itself still never routes.
 *
 * Every consumer audits `completion_gate_fix_redirect` (with its `entry`).
 */

import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import type { PipelineConfig, SessionMeta } from "../../types";
import { makeTestConfig, makeTestMeta, seedCompletionEvidence } from "../helpers";
import { enforceCompletionGate } from "../../core/auto-pipeline/completion-gate";
import { createStageAdvancer } from "../../core/stage-advancer";
import { applyVerifyPass } from "../../core/verify-advance";
import { createPipelineVerify } from "../../tools/pipeline-verify";
import { createPipelineHandoff } from "../../tools/pipeline-handoff";
import { executeDecision } from "../../core/flow-state";
import { matchCommitExpectation, type MetaCommitExpectation } from "../../core/session-state";
import { __setSafeWriteAuditLogOverride } from "../../utils/auditLog";

let ROOT: string;
interface AuditRow { event: string; message?: Record<string, string | boolean> }
let audits: AuditRow[];

beforeEach(() => {
  ROOT = fs.mkdtempSync(path.join(tmpdir(), "gate-redirect-"));
  audits = [];
  __setSafeWriteAuditLogOverride(async (event, message) => {
    audits.push({ event, ...(message !== undefined ? { message } : {}) });
  });
});

afterEach(() => {
  __setSafeWriteAuditLogOverride(null);
  fs.rmSync(ROOT, { recursive: true, force: true });
});

/** Audit rows captured through the safe-override seam. */
function auditEvents(): string[] { return audits.map((r) => r.event); }
function auditRow(event: string, withEntry?: string): AuditRow | undefined {
  return audits.find((r) => r.event === event && (withEntry === undefined || r.message?.entry === withEntry));
}

/**
 * A pipeline ONE ④ away from `completed`: fix visited (an EMPTY fix summary —
 * no commit ids), review round PASS evidence seeded, everything else valid.
 */
async function gateBlockedMeta(config: PipelineConfig, meta: SessionMeta): Promise<void> {
  meta.stageVisitOrder = ["plan", "develop", "review", "fix"];
  await seedCompletionEvidence(config, meta);
  // The fix summary seeded by the harness carries NO commit ids ⇒ ④ fires.
  // Deploy the CANONICAL-glob verdict spec so a wired verify run judges the
  // round report (the seeded anchor spec alone is anchor-only).
  const specDir = path.join(config.projectRoot, ".pi", "references", "review_spec");
  fs.mkdirSync(specDir, { recursive: true });
  fs.writeFileSync(
    path.join(specDir, "verify.md"),
    "---\nrules:\n  path: \"docs/review/Code_Review_*.md\"\n  groups:\n    - name: conclusion\n      ruleMode: and\n      rules:\n        - type: fileContentPattern\n          runtime: verdict\n          patterns:\n            - \"结论\\\\s*[:：]\\\\s*[*_]{0,2}(不通过|通过)[*_]{0,2}\"\n---\n验证结论。\n",
    "utf-8",
  );
}

function reviewConfig(): PipelineConfig {
  const base = makeTestConfig({ projectRoot: ROOT });
  return makeTestConfig({ projectRoot: ROOT, stages: { ...base.stages } });
}

function sessionOf(meta: SessionMeta) {
  return {
    getMeta: () => meta,
    updateMeta: (patch: Partial<SessionMeta>) => {
      Object.assign(meta, patch);
      return meta;
    },
    updateMetaVerified: (patch: Partial<SessionMeta>, expected: MetaCommitExpectation): unknown => {
      const conflict = matchCommitExpectation(meta, expected);
      if (conflict) return { status: "conflict", reason: conflict };
      Object.assign(meta, patch);
      return { status: "persisted", meta };
    },
  };
}

describe("238 Phase 4: enforceCompletionGate returns the full failure (DR-3-4)", () => {
  it("the ④ failure carries redirectStage: 'fix'", async () => {
    const config = reviewConfig();
    const meta = makeTestMeta({ currentStage: "review", pipelineId: "pipe-redirect", requirementDoc: "docs/design/238_Bug.md" });
    await gateBlockedMeta(config, meta);
    const gate = await enforceCompletionGate({
      config,
      meta,
      session: sessionOf(meta),
    });
    expect(gate.allowed).toBe(false);
    if (!gate.allowed) {
      expect(gate.failure.code).toBe("fix_commit_unproven");
      expect(gate.failure.redirectStage).toBe("fix");
    }
  });

  it("a satisfied gate returns { allowed: true, message: '' }", async () => {
    const config = reviewConfig();
    const meta = makeTestMeta({ currentStage: "review", pipelineId: "pipe-redirect", requirementDoc: "docs/design/238_Bug.md", stageVisitOrder: ["plan", "develop", "review"] });
    await seedCompletionEvidence(config, meta);
    const gate = await enforceCompletionGate({ config, meta, session: sessionOf(meta) });
    expect(gate).toEqual({ allowed: true, message: "" });
  });
});

describe("238 Phase 4: the FIVE ④ consumers", () => {
  it("1. TOOL: stage_advance from review routes back to fix (entry=tool)", async () => {
    const config = reviewConfig();
    const meta = makeTestMeta({ currentStage: "review", pipelineId: "pipe-redirect", requirementDoc: "docs/design/238_Bug.md" });
    await gateBlockedMeta(config, meta);
    config.stages.review = { ...config.stages.review, nextStage: "completed" as never };
    const ctx = { session: sessionOf(meta), _ctx: { sessionManager: { getBranch: () => [], getEntries: () => [] } } };
    const tool = createStageAdvancer(config);
    const result = (await tool.execute({}, ctx as never)) as { success?: boolean; currentStage?: string };
    expect(result.success).toBe(true);
    expect(meta.currentStage).toBe("fix");
    expect(auditRow("completion_gate_fix_redirect", "tool")).toBeDefined();
  });

  it("2. SETTLE: applyVerifyPass passes the failure through (no static routing); the autoAdvanceAfterVerify sink routes", async () => {
    const config = reviewConfig();
    const meta = makeTestMeta({ currentStage: "review", pipelineId: "pipe-redirect", requirementDoc: "docs/design/238_Bug.md" });
    await gateBlockedMeta(config, meta);
    config.stages.review = { ...config.stages.review, nextStage: "completed" as never };
    const ctx = { session: sessionOf(meta), ui: { notify: () => {} }, config };
    const result = (await applyVerifyPass(
      ctx as never,
      meta,
      "review",
      "completed",
      { structuredResult: { failures: [] }, ruleMissing: [], verifyResult: { structured: { passed: true }, overallPassed: true }, rulesParsed: true },
      { method: "rule", returnResult: true, handleTerminal: false },
    )) as { success?: boolean; completionGate?: { redirectStage?: string; code?: string } };
    expect(result.success).toBe(false);
    expect(result.completionGate?.redirectStage).toBe("fix");
    expect(result.completionGate?.code).toBe("fix_commit_unproven");
    expect(meta.currentStage).toBe("review"); // verify-advance itself NEVER routes
  });

  it("3. VERIFY-TOOL: pipeline_verify returns the executable prompt + redirectStage (entry=verify-tool)", async () => {
    const config = reviewConfig();
    const meta = makeTestMeta({ currentStage: "review", pipelineId: "pipe-redirect", requirementDoc: "docs/design/238_Bug.md" });
    await gateBlockedMeta(config, meta);
    config.stages.review = {
      ...config.stages.review,
      nextStage: "completed" as never,
      // Auto confirm + verify wired to the SEEDED spec (seedCompletionEvidence
      // deploys the verdict anchors) so pipeline_verify runs applyVerifyPass.
      confirm: { mode: "auto" as const },
      verify: { require: true, verifyFile: ".pi/references/review_spec/verify.md" } as never,
    };
    const ctx = { session: sessionOf(meta), ui: { notify: () => {}, setStatus: () => {} }, _ctx: { sessionManager: { getBranch: () => [], getEntries: () => [] } } };
    const tool = createPipelineVerify(config);
    const result = (await tool.execute({}, ctx as never)) as Record<string, unknown>;
    expect(result.success).toBe(false);
    expect(result.redirectStage).toBe("fix");
    expect(String(result.message)).toContain("reviewConclusion");
    expect(auditRow("completion_gate_fix_redirect", "verify-tool")).toBeDefined();
  });

  it("4. MENU: the advance decision routes back to fix via routeConfirmReject (entry=menu)", async () => {
    const config = reviewConfig();
    // The menu operates on a FROZEN review pipeline (the exhaustion-release
    // path builds its degraded candidate and re-runs the gate).
    const meta = makeTestMeta({
      currentStage: "review",
      pipelineId: "pipe-redirect",
      requirementDoc: "docs/design/238_Bug.md",
      flowState: "blocked",
      blockedReason: "no_progress_detected",
    });
    await gateBlockedMeta(config, meta);
    config.stages.fix = { ...config.stages.fix, nextStage: "completed" as never };
    const ctx = { session: sessionOf(meta), ui: { notify: () => {} } };
    const result = (await executeDecision(ctx as never, meta, "advance", config, { source: "test" })) as { success?: boolean; message?: string };
    expect(result.success).toBe(true);
    expect(meta.currentStage).toBe("fix");
    expect(auditRow("completion_gate_fix_redirect", "menu")).toBeDefined();
  });

  it("5. HANDOFF: pipeline_handoff routes back to fix (entry=handoff)", async () => {
    const config = reviewConfig();
    const meta = makeTestMeta({ currentStage: "review", pipelineId: "pipe-redirect", requirementDoc: "docs/design/238_Bug.md" });
    await gateBlockedMeta(config, meta);
    config.stages.review = { ...config.stages.review, nextStage: "completed" as never };
    const ctx = { session: sessionOf(meta), _ctx: { sessionManager: { getBranch: () => [], getEntries: () => [] } } };
    const tool = createPipelineHandoff(config);
    const result = (await tool.execute({ nextStage: "completed" }, ctx as never)) as Record<string, unknown>;
    expect(result.success).toBe(true);
    expect(meta.currentStage).toBe("fix");
    expect(auditRow("completion_gate_fix_redirect", "handoff")).toBeDefined();
  });
});
