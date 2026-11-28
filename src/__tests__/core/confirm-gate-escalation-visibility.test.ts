/**
 * 238 Phase 7: the confirm-gate escalation is USER-VISIBLE (W13/B2-b).
 *
 * Covered:
 * - a child-suppressed gate's ARM produces a USER-VISIBLE notification (the
 *   fixed copy: stage + reason + `/pipeline-resume`) AND audits
 *   `confirm_gate_escalation_notified` — the incident armed the wake and then
 *   dropped it (`owner_wake_skipped reason=no_pending_work` ×3 → the session
 *   died silently with a FAIL verdict undelivered);
 * - the owner wake must NOT classify "an unconsumed `confirmGateEscalation`
 *   exists" as `no_pending_work`: the wake is FORCED
 *   (`owner_wake_escalation_forced`), delivered, and the credential is
 *   consumed (converted to `delivered`);
 * - without an unconsumed escalation the old `no_pending_work` skip stays.
 */

import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import { setOwnerWakeDeps, registerOwnerWakeObserver, type OwnerWakeDeps } from "../../core/owner-wake";
import { registerTerminal, __resetLifecycleRegistry } from "../../utils/subagent-lifecycle-registry";
import {
  armConfirmGateEscalation,
  buildConfirmGatePendingWakeSummary,
} from "../../core/confirm-gate-escalation";
import { makeTestMeta } from "../helpers";
import type { SessionMeta, PipelineStage } from "../../types";

interface AuditRow { event: string; message?: Record<string, unknown> }

let audits: AuditRow[] = [];

beforeEach(() => {
  __resetLifecycleRegistry();
  audits = [];
});

afterEach(() => {
  __resetLifecycleRegistry();
});

function metaWith(overrides?: Partial<SessionMeta>): SessionMeta {
  return makeTestMeta({
    currentStage: "review" as PipelineStage,
    pipelineId: "pipe-escalation-visible",
    activeSpawns: { review: { agentId: "agent-esc-1", agentName: "review-agent", startedAt: Date.now() } },
    summaries: { review: { status: "valid" } as never },
    pendingSpawns: {},
    ...overrides,
  });
}

describe("238 Phase 7: the arm point is user-visible (W13)", () => {
  it("armConfirmGateEscalation with a host UI notifies + audits confirm_gate_escalation_notified", async () => {
    const notified: string[] = [];
    const session = { updateMeta: (patch: Partial<SessionMeta>) => undefined as never };
    const meta = metaWith();
    const pi = { events: { emit: () => true } };
    const audits2: AuditRow[] = [];
    const { __setSafeWriteAuditLogOverride } = await import("../../utils/auditLog");
    __setSafeWriteAuditLogOverride(async (event, message) => {
      audits2.push({ event, ...(message !== undefined ? { message } : {}) });
    });
    try {
      const armed = await armConfirmGateEscalation({
        pi,
        session,
        meta,
        stage: "review",
        ui: { notify: (msg: string) => notified.push(msg) },
      });
      expect(armed).toBe(true);
      // USER-VISIBLE: the notification exists and names the stage + the
      // /pipeline-resume action.
      expect(notified).toHaveLength(1);
      expect(notified[0]).toContain("review");
      expect(notified[0]).toContain("/pipeline-resume");
      expect(audits2.some((r) => r.event === "confirm_gate_escalation_notified")).toBe(true);
      expect(audits2.some((r) => r.event === "confirm_gate_escalation_armed")).toBe(true);
    } finally {
      __setSafeWriteAuditLogOverride(null);
    }
  });

  it("WITHOUT a host UI the arm stays a no-notify arm (fail-open, no visibility audit)", async () => {
    const seen: AuditRow[] = [];
    const { __setSafeWriteAuditLogOverride } = await import("../../utils/auditLog");
    __setSafeWriteAuditLogOverride(async (event) => {
      seen.push({ event });
    });
    try {
      const armed = await armConfirmGateEscalation({
        pi: { events: { emit: () => true } },
        session: { updateMeta: () => undefined as never },
        meta: metaWith(),
        stage: "review",
      });
      expect(armed).toBe(true);
      expect(seen.some((r) => r.event === "confirm_gate_escalation_notified")).toBe(false);
    } finally {
      __setSafeWriteAuditLogOverride(null);
    }
  });

  it("the fixed wake copy names the stage, the waiting reason and /pipeline-resume", () => {
    const text = buildConfirmGatePendingWakeSummary("review");
    expect(text).toContain("review");
    expect(text).toContain("/pipeline-resume");
  });
});

describe("238 Phase 7: the owner wake never drops an unconsumed escalation", () => {
  function terminalHarness(meta: SessionMeta) {
    const captured: string[] = [];
    const auditRows: AuditRow[] = [];
    const deps: OwnerWakeDeps = {
      getMeta: () => meta,
      updateMeta: (patch) => {
        Object.assign(meta, patch);
      },
      sendFollowUp: (summary) => { captured.push(summary); },
      deliver: (summary) => {
        captured.push(summary);
        return { delivered: true, via: "registry_run_binding" as const };
      },
      audit: (event, payload) => {
        auditRows.push({ event, ...(payload !== undefined ? { message: payload } : {}) });
      },
      syncStatusBar: () => {},
    };
    setOwnerWakeDeps(deps);
    const cleanup = registerOwnerWakeObserver();
    // A terminal event for the review executor whose stage summary is CLOSED
    // and no pending spawns — the historical `no_pending_work` skip shape.
    registerTerminal("review-agent", "agent-esc-1", "terminal", "completed", "review", meta.pipelineId);
    cleanup();
    setOwnerWakeDeps(null);
    return { captured, auditRows };
  }

  it("an UNCONSUMED confirmGateEscalation forces the wake (no no_pending_work skip)", () => {
    const meta = metaWith({
      confirmGateEscalation: { stage: "review", visitOrder: 1, at: Date.now() },
    });
    const { captured, auditRows } = terminalHarness(meta);
    expect(captured).toHaveLength(1);
    expect(captured[0]).toContain("/pipeline-resume");
    expect(auditRows.some((r) => r.event === "owner_wake_escalation_forced")).toBe(true);
    expect(auditRows.some((r) => r.event === "owner_wake_skipped" && r.message?.reason === "no_pending_work")).toBe(false);
    // Converted to DELIVERED: the credential is consumed.
    expect(meta.confirmGateEscalation).toBeUndefined();
    expect(meta.terminalWake?.agentId).toBe("agent-esc-1");
  });

  it("WITHOUT an escalation the no_pending_work skip stays verbatim", () => {
    const meta = metaWith();
    const { captured, auditRows } = terminalHarness(meta);
    expect(captured).toHaveLength(0);
    expect(auditRows.some((r) => r.event === "owner_wake_skipped" && r.message?.reason === "no_pending_work")).toBe(true);
    expect(auditRows.some((r) => r.event === "owner_wake_escalation_forced")).toBe(false);
  });
});
