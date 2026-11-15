/**
 * 234 Phase 4 (8b-B): the CHILD-side completion-gate deferral.
 *
 * Pinned decisions:
 * - a child hitting `completion_gate_unsatisfied` returns `deferred_to_owner`,
 *   writes the ONE-LINE `completion_gate_deferred` audit and NEVER persists an
 *   `autoJobStopPending` marker (the owner owns the gate evidence and
 *   re-evaluates it on its own settle);
 * - the deferral fires through BOTH role-evidence channels (the explicit
 *   `isChild: true` argument and a ctx-derived child session name);
 * - `code`/`detail` audit extras are passed through verbatim;
 * - every OTHER reason keeps the pre-234 child path byte-identical
 *   (`forwarded_to_owner` + marker + `forwarded_to_owner` audit result).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { makeTestMeta } from "../helpers";
import { __setSafeWriteAuditLogOverride } from "../../utils/auditLog";
import { stopAutoDocOnHardFailure, type AutoDocFailureStopReason } from "../../core/auto-pipeline/stop-policy";
import type { PipelineConfig, SessionMeta } from "../../types";

let audits: Array<{ stage: string; message?: Record<string, string | boolean> }>;

beforeEach(() => {
  audits = [];
  __setSafeWriteAuditLogOverride(async (stage, message) => {
    audits.push({ stage, message: message as Record<string, string | boolean> | undefined });
  });
});

afterEach(() => {
  __setSafeWriteAuditLogOverride(null);
});

const countEvents = (stage: string) => audits.filter((a) => a.stage === stage).length;

function auditField(stage: string, field: string): string | undefined {
  const hit = [...audits].reverse().find((a) => a.stage === stage);
  return hit?.message ? String(hit.message[field]) : undefined;
}

const GATE_REASON: AutoDocFailureStopReason = "completion_gate_unsatisfied";

function autoMeta(): SessionMeta {
  return makeTestMeta({ currentStage: "develop", pipelineId: "pipe-234-defer" });
}

/** A child-shaped ctx WITHOUT the explicit isChild argument (ctx-derived). */
function childCtx() {
  return {
    session: {
      getMeta: () => autoMeta(),
      updateMeta: () => undefined,
    },
    _ctx: { sessionManager: { getSessionName: () => "subagent#12345678" } },
  };
}

describe("234 Phase 4: child defers the completion gate (8b-B)", () => {
  it("explicit isChild:true ⇒ deferred_to_owner, completion_gate_deferred audit, NO marker", async () => {
    const patches: Array<Partial<SessionMeta>> = [];
    const result = await stopAutoDocOnHardFailure({
      ctx: { session: { updateMeta: (p: Partial<SessionMeta>) => { patches.push(p); } } },
      config: {} as PipelineConfig,
      meta: autoMeta(),
      reason: GATE_REASON,
      auditEvent: "completion_gate_blocked",
      isChild: true,
    });
    expect(result).toBe("deferred_to_owner");
    expect(countEvents("completion_gate_deferred")).toBe(1);
    expect(auditField("completion_gate_deferred", "result")).toBe("deferred_to_owner");
    expect(auditField("completion_gate_deferred", "reason")).toBe(GATE_REASON);
    // No hard-stop marker was persisted for the owner to consume.
    expect(patches).toHaveLength(0);
  });

  it("a ctx-derived child defers too (role evidence channel ②)", async () => {
    const result = await stopAutoDocOnHardFailure({
      ctx: childCtx(),
      config: {} as PipelineConfig,
      meta: autoMeta(),
      reason: GATE_REASON,
      auditEvent: "completion_gate_blocked",
    });
    expect(result).toBe("deferred_to_owner");
    expect(countEvents("completion_gate_deferred")).toBe(1);
  });

  it("code/detail audit extras pass through the deferral line verbatim", async () => {
    await stopAutoDocOnHardFailure({
      ctx: childCtx(),
      config: {} as PipelineConfig,
      meta: autoMeta(),
      reason: GATE_REASON,
      auditEvent: "completion_gate_blocked",
      auditExtras: { code: "pending_debt", detail: "declared FAIL pending routing" },
    });
    expect(auditField("completion_gate_deferred", "code")).toBe("pending_debt");
    expect(auditField("completion_gate_deferred", "detail")).toBe("declared FAIL pending routing");
  });

  it("every OTHER reason keeps the pre-234 child path (forward + marker)", async () => {
    const patches: Array<Partial<SessionMeta>> = [];
    const result = await stopAutoDocOnHardFailure({
      ctx: { session: { updateMeta: (p: Partial<SessionMeta>) => { patches.push(p); } } },
      config: {} as PipelineConfig,
      meta: autoMeta(),
      reason: "design_review_entry_failed",
      auditEvent: "design_review_entry_blocked",
      isChild: true,
    });
    expect(result).toBe("forwarded_to_owner");
    expect(countEvents("completion_gate_deferred")).toBe(0);
    expect(patches).toHaveLength(1);
    expect(patches[0]!.autoJobStopPending?.reason).toBe("design_review_entry_failed");
  });
});
