/**
 * 265 Phase 2: terminal-handler wiring + wake coordination.
 *
 * Drives the REAL spawn/watcher chain through `executor-chain-harness` so the
 * entry-resolved `ownerActor` reaches the terminal handler in its production
 * shape. Covers the accident replay (trusted PASS consumed without an owner
 * turn), wake② suppression, bound fallback wake, replay silence, the opt-out
 * switch, actor evidence fail-closed, condition matrix and exception safety.
 */

import { afterEach, describe, expect, it } from "bun:test";
import type { SessionMeta } from "../../types";
import { handleDesignReviewOperationTerminal } from "../../core/design-review/coordinator";
import { DESIGN_REVIEW_TERMINAL_NEXT_ACTION_HINT } from "../../core/design-review/decision-display";
import type {
  DesignReviewTerminalEvent,
  DesignReviewTerminalOwnerContext,
} from "../../utils/subagent-rpc";
import {
  auditTextForHarness,
  makeChainHarness,
  operationContextFromState,
  type ChainHarness,
} from "./executor-chain-harness";

const live: ChainHarness[] = [];

function mk(): ChainHarness {
  const h = makeChainHarness();
  live.push(h);
  return h;
}

afterEach(() => {
  while (live.length > 0) live.pop()!.cleanup();
});

function recordingPi(record: string[]) {
  return {
    sendUserMessage: (msg: string) => record.push(msg),
    appendEntry: (customType: string, data: unknown) => record.push(`entry:${customType}:${JSON.stringify(data)}`),
  };
}

function forbiddenPi(calls: string[]) {
  return {
    sendUserMessage: () => calls.push("sendUserMessage"),
    appendEntry: () => calls.push("appendEntry"),
  };
}

function terminalEvent(h: ChainHarness, event: "completed" | "failed" = "completed"): DesignReviewTerminalEvent {
  const meta = h.meta();
  const st = h.state()!;
  return {
    operationContext: operationContextFromState(meta, st, h.run()?.binding.runId ?? "run-missing"),
    event,
    agentId: st.operation?.agentId,
  };
}

function strictMutateState(
  h: ChainHarness,
  mutate: (dr: NonNullable<SessionMeta["designReview"]>) => NonNullable<SessionMeta["designReview"]>,
): void {
  const meta = h.meta();
  const dr = meta.designReview!;
  const result = h.session.updateMetaVerified!(
    { designReview: mutate(dr) },
    {
      pipelineId: meta.pipelineId ?? "unknown",
      authorizationId: dr.authorizationId,
      round: dr.round,
      operationId: dr.operation?.operationId,
      phase: dr.phase,
      stateUpdatedAt: dr.updatedAt,
    },
  );
  if (result.status !== "persisted") {
    throw new Error(`strict state mutation failed: ${result.reason ?? result.status}`);
  }
}

describe("265 Phase 2: terminal-driven review consumption + wake coordination", () => {
  it("accident replay: trusted PASS terminal advances to develop without an owner turn and suppresses wake②", async () => {
    const h = mk();
    await h.settle(); // menu → review dispatched
    const st = h.state()!;
    expect(st.phase).toBe("review_running");
    expect(st.operation?.kind).toBe("review");
    h.writeReport("PASS");

    const rpcBefore = h.rpcCount();
    const ownerActorBefore = h.terminalOwnerContexts.length;
    h.emitTerminal("completed");
    await h.flush();

    // develop-handoff dispatched without any owner settle turn
    expect(h.rpcCount()).toBe(rpcBefore + 1);
    expect(h.state()?.phase).toBe("finished");
    expect(h.meta().currentStage).toBe("develop");
    // No legacy followUp wake, no bound wake at all (wake② suppressed)
    expect(h.wakeMessages.filter((m) => m.includes("Re-verify"))).toEqual([]);
    expect(h.wakeMessages).toEqual([]);

    const audit = await auditTextForHarness(h, "action=terminal_wake_suppressed");
    expect(audit).toContain("operation_terminal_recorded");
    expect(audit).toContain("terminal_wake_suppressed");

    // The actor gate passed through the REAL spawn chain's 5th parameter.
    const ownerCtx = h.terminalOwnerContexts[ownerActorBefore];
    expect(ownerCtx?.actor).toBeDefined();
    expect(ownerCtx?.actor?.isChild).toBe(false);
    expect(ownerCtx?.actor?.sessionFile).toBe(h.ownerFile);
    expect(h.run()?.binding.ownerSessionFile).toBe(h.ownerFile);
  });

  it("FAIL terminal sends the bound wake (pendingWakeId persisted); a replay wakes nobody", async () => {
    const h = mk();
    await h.settle();
    h.writeReport("FAIL", ["Missing error handling"]);
    const rpcBefore = h.rpcCount();

    h.emitTerminal("completed");
    await h.flush();

    expect(h.rpcCount()).toBe(rpcBefore); // no develop dispatch
    expect(h.state()?.phase).toBe("review_running");
    expect(h.run()?.pendingWakeId).toBeDefined();
    const boundWakes = h.wakeMessages.filter((m) => m.startsWith("pi-pipeline:owner-wake "));
    expect(boundWakes.length).toBe(1);
    // 265 Phase 3: the review fallback wake carries the shared nextAction hint
    // appended at the end of the message.
    expect(boundWakes[0]!.endsWith(`\n${DESIGN_REVIEW_TERMINAL_NEXT_ACTION_HINT}`)).toBe(true);
    expect(h.wakeMessages.filter((m) => m.includes("Re-verify"))).toEqual([]);

    // Replay the same terminal event for the same run: zero new messages.
    const wakesBefore = h.wakeMessages.length;
    const forbidden: string[] = [];
    await handleDesignReviewOperationTerminal(
      forbiddenPi(forbidden) as never,
      h.config,
      h.session as never,
      terminalEvent(h),
      { actor: { isChild: false, sessionFile: h.ownerFile } },
    );
    expect(h.wakeMessages.length).toBe(wakesBefore);
    expect(forbidden).toEqual([]);
    const audit = await auditTextForHarness(h, "action=terminal_replay_no_wake");
    expect(audit).toContain("terminal_replay_no_wake");
  });

  it("opt-out switch false keeps the pre-feature followUp behaviour byte-identical", async () => {
    const h = mk();
    h.config.designReviewTerminalAutoConsume = false;
    await h.settle();
    h.writeReport("PASS");
    const rpcBefore = h.rpcCount();

    h.emitTerminal("completed");
    await h.flush();

    expect(h.rpcCount()).toBe(rpcBefore); // no develop handoff
    expect(h.state()?.phase).toBe("review_running");
    expect(h.wakeMessages).toEqual([
      "[plugin auto-settle] Design-review review round 1 finished (completed). Re-verify the stage result now.",
    ]);
    const audit = await auditTextForHarness(h);
    expect(audit).toContain("operation_terminal_recorded");
    expect(audit).not.toContain("terminal_consume_");
    expect(audit).not.toContain("terminal_wake_suppressed");
    expect(audit).not.toContain("terminal_replay_no_wake");
  });

  it("update terminal keeps the legacy followUp wake and its replay behaviour", async () => {
    const h = mk();
    await h.settle();
    h.writeReport("FAIL", ["Missing error handling"]);
    h.emitTerminal("completed");
    await h.flush();
    await h.settle(); // review FAIL → update dispatched
    expect(h.state()?.phase).toBe("update_running");
    expect(h.state()?.operation?.kind).toBe("update");

    const followBefore = h.wakeMessages.filter((m) => m.includes("Re-verify")).length;
    h.emitTerminal("completed");
    await h.flush();
    const followUps = h.wakeMessages.filter((m) => m.includes("Re-verify"));
    expect(followUps.length).toBe(followBefore + 1);
    expect(followUps[followUps.length - 1]).toContain(
      "[plugin auto-settle] Design-review update round 1 finished (completed). Re-verify the stage result now.",
    );
    // Update wake text stays hint-free (byte-identical to pre-265).
    expect(followUps[followUps.length - 1]).not.toContain(DESIGN_REVIEW_TERMINAL_NEXT_ACTION_HINT);

    // Replay of the update terminal keeps the existing (pre-feature) path.
    const record: string[] = [];
    await handleDesignReviewOperationTerminal(
      recordingPi(record) as never,
      h.config,
      h.session as never,
      terminalEvent(h),
      { actor: { isChild: false, sessionFile: h.ownerFile } },
    );
    expect(record).toEqual([]);
    const audit = await auditTextForHarness(h, "action=event_unverified");
    expect(audit).toContain("event_unverified");
  });

  it("develop-handoff terminal keeps the handoff_receipt_final branch unchanged", async () => {
    const h = mk();
    await h.driveToDevelopHandoff();
    expect(h.state()?.operation?.kind).toBe("develop-handoff");
    const wakesBefore = h.wakeMessages.length;
    const suppressedBefore = (await auditTextForHarness(h)).split("terminal_wake_suppressed").length - 1;

    h.emitTerminal("completed");
    await h.flush();

    expect(h.wakeMessages.length).toBe(wakesBefore + 1);
    expect(h.wakeMessages[h.wakeMessages.length - 1]).toContain("pi-pipeline:owner-wake ");
    // Develop-handoff wake text stays hint-free (byte-identical to pre-265).
    expect(h.wakeMessages[h.wakeMessages.length - 1]).not.toContain(DESIGN_REVIEW_TERMINAL_NEXT_ACTION_HINT);
    expect(h.wakeMessages[h.wakeMessages.length - 1]!.endsWith("not re-dispatched by this message.")).toBe(true);
    expect(h.run()?.pendingWakeId).toBeDefined();
    const audit = await auditTextForHarness(h, "action=handoff_receipt_final");
    expect(audit).toContain("handoff_receipt_final");
    expect(audit.split("terminal_wake_suppressed").length - 1).toBe(suppressedBefore);
  });

  it("actor evidence missing or mismatched → fail-closed skip + bound fallback wake, binding intact", async () => {
    const cases: Array<{ name: string; ownerContext: DesignReviewTerminalOwnerContext | undefined }> = [
      { name: "missing ownerContext", ownerContext: undefined },
      { name: "missing actor", ownerContext: {} },
      { name: "child actor", ownerContext: { actor: { isChild: true, sessionFile: "OWNER" } } },
      { name: "mismatched session file", ownerContext: { actor: { isChild: false, sessionFile: "/elsewhere/other.jsonl" } } },
      { name: "blank session file", ownerContext: { actor: { isChild: false, sessionFile: "   " } } },
    ];
    for (const c of cases) {
      const h = mk();
      await h.settle();
      h.writeReport("PASS");
      const st = h.state()!;
      const rpcBefore = h.rpcCount();
      const bindingBefore = JSON.stringify(h.run()!.binding);
      const ownerContext =
        c.ownerContext?.actor?.sessionFile === "OWNER"
          ? { ...c.ownerContext, actor: { ...c.ownerContext.actor!, sessionFile: h.ownerFile } }
          : c.ownerContext;

      const record: string[] = [];
      await handleDesignReviewOperationTerminal(
        recordingPi(record) as never,
        h.config,
        h.session as never,
        {
          operationContext: operationContextFromState(h.meta(), st, h.run()!.binding.runId),
          event: "completed",
          agentId: st.operation?.agentId,
        },
        ownerContext,
      );

      expect(h.rpcCount()).toBe(rpcBefore);
      expect(h.state()?.phase).toBe("review_running");
      expect(JSON.stringify(h.run()!.binding)).toBe(bindingBefore);
      expect(h.run()?.pendingWakeId).toBeDefined();
      expect(record.filter((m) => m.startsWith("pi-pipeline:owner-wake ")).length).toBe(1);
      const audit = await auditTextForHarness(h, "action=terminal_consume_skipped");
      expect(audit).toContain("reason=actor_unproven");
      expect(audit).not.toContain("terminal_wake_suppressed");
    }
  });

  it("failed terminal event does not consume and sends the bound wake", async () => {
    const h = mk();
    await h.settle();
    const st = h.state()!;
    const rpcBefore = h.rpcCount();
    // Move the fake registry record to failed so the failure park proceeds.
    const manager = (globalThis as Record<symbol, unknown>)[Symbol.for("pi-subagents:manager")] as
      | { getRecord?: (id: string) => { status: string } | undefined }
      | undefined;
    const record = manager?.getRecord?.(st.operation!.agentId!);
    if (record) record.status = "failed";

    const recordCalls: string[] = [];
    await handleDesignReviewOperationTerminal(
      recordingPi(recordCalls) as never,
      h.config,
      h.session as never,
      {
        operationContext: operationContextFromState(h.meta(), st, h.run()!.binding.runId),
        event: "failed",
        agentId: st.operation?.agentId,
      },
      { actor: { isChild: false, sessionFile: h.ownerFile } },
    );

    expect(h.rpcCount()).toBe(rpcBefore);
    expect(h.state()?.phase).toBe("paused");
    expect(h.run()?.pendingWakeId).toBeDefined();
    expect(recordCalls.filter((m) => m.startsWith("pi-pipeline:owner-wake ")).length).toBe(1);
    const audit = await auditTextForHarness(h);
    expect(audit).not.toContain("terminal_wake_suppressed");
    expect(audit).not.toContain("terminal_consume_started");
  });

  it("completed terminal while not review_running skips consumption and sends the bound wake", async () => {
    const h = mk();
    await h.settle();
    h.writeReport("PASS");
    strictMutateState(h, (dr) => ({ ...dr, phase: "paused" }));
    const st = h.state()!;
    const rpcBefore = h.rpcCount();
    const recordCalls: string[] = [];

    await handleDesignReviewOperationTerminal(
      recordingPi(recordCalls) as never,
      h.config,
      h.session as never,
      {
        operationContext: operationContextFromState(h.meta(), st, h.run()!.binding.runId),
        event: "completed",
        agentId: st.operation?.agentId,
      },
      { actor: { isChild: false, sessionFile: h.ownerFile } },
    );

    expect(h.rpcCount()).toBe(rpcBefore);
    expect(h.state()?.phase).toBe("paused");
    expect(recordCalls.filter((m) => m.startsWith("pi-pipeline:owner-wake ")).length).toBe(1);
    const audit = await auditTextForHarness(h);
    expect(audit).not.toContain("terminal_wake_suppressed");
    expect(audit).not.toContain("terminal_consume_started");
  });

  it("stale operation terminal is late_event_ignored with zero consumption and zero wake", async () => {
    const h = mk();
    await h.settle();
    h.writeReport("PASS");
    const runBefore = JSON.stringify(h.run());

    const forbidden: string[] = [];
    await handleDesignReviewOperationTerminal(
      forbiddenPi(forbidden) as never,
      h.config,
      h.session as never,
      {
        ...terminalEvent(h),
        operationContext: { ...terminalEvent(h).operationContext, operationId: "op-stale" },
      },
      { actor: { isChild: false, sessionFile: h.ownerFile } },
    );

    expect(forbidden).toEqual([]);
    expect(JSON.stringify(h.run())).toBe(runBefore);
    expect(h.wakeMessages).toEqual([]);
    const audit = await auditTextForHarness(h, "action=late_event_ignored");
    expect(audit).toContain("late_event_ignored");
    expect(audit).not.toContain("terminal_consume_started");
  });

  it("a consumption exception is caught, audited and still falls back to the bound wake", async () => {
    const h = mk();
    await h.settle();
    h.writeReport("PASS");
    const base = h.session;
    let thrown = false;
    const flakySession = {
      getMeta: () => {
        // Inject ONE failure at the first read after the writeback committed
        // (i.e. inside the auto-consume try block).
        const current = base.getMeta();
        if (!thrown && current?.designReview?.operation?.dispatchState === "completed") {
          thrown = true;
          throw new Error("injected_get_meta_failure");
        }
        return current;
      },
      updateMeta: (patch: Partial<SessionMeta>) => base.updateMeta(patch),
      updateMetaVerified: (
        patch: Partial<SessionMeta>,
        expected: Parameters<NonNullable<typeof base.updateMetaVerified>>[1],
      ) => base.updateMetaVerified!(patch, expected),
    };

    const record: string[] = [];
    await handleDesignReviewOperationTerminal(
      recordingPi(record) as never,
      h.config,
      flakySession as never,
      terminalEvent(h),
      { actor: { isChild: false, sessionFile: h.ownerFile } },
    );

    expect(h.state()?.phase).toBe("review_running");
    expect(record.filter((m) => m.startsWith("pi-pipeline:owner-wake ")).length).toBe(1);
    expect(h.run()?.pendingWakeId).toBeDefined();
    const audit = await auditTextForHarness(h, "action=terminal_consume_failed");
    expect(audit).toContain("terminal_consume_failed");
    expect(audit).not.toContain("terminal_wake_suppressed");
  });
});
