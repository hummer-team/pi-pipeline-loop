/**
 * 232 Phase 6 (P1-b/P1-c): the hard-stop retry — one last owner wake behind a
 * live-sidecar gate with a per-DOC budget.
 *
 * Pinned decisions (all from 232_Bug.md):
 * - default (no `hardStop` / action:"stop" / budget:0) NEVER retries — the 227
 *   terminal semantics are byte-identical;
 * - the retry fires ONLY for an owner whose sidecar four-way match holds
 *   (R4-Q3-A) and only while the per-doc budget allows (R4-Q2-A / R5-Q1-A);
 * - a failed/absent delivery never counts (R2-Q4-A) — no wake without booking;
 * - all four reasons retry through their real entry points;
 * - `enforceCompletionGate` copy follows the retry result;
 * - the `{ session, config }` fallback has NO channel ⇒ `delivery_failed` ⇒
 *   straight to `stopped` (explicitly unreachable, pinned here).
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { makeTestMeta } from "../helpers";
import { __setSafeWriteAuditLogOverride } from "../../utils/auditLog";
import { createAutoHarness, createSessionStub, HARNESS_JOB_ID, HARNESS_JOB_YAML } from "./auto-harness";
import { stopAutoDocOnHardFailure } from "../../core/auto-pipeline/stop-policy";
import { applyAutoHumanFallback } from "../../core/design-review/auto-human-fallback";
import { enforceCompletionGate } from "../../core/auto-pipeline/completion-gate";
import { executeDecision } from "../../core/flow-state";
import { writeJobState } from "../../core/auto-pipeline/job-state";
import { acquireJobLock, __resetAutoJobLockForTests } from "../../core/auto-pipeline/config-overlay";
import {
  __resetFinalizeStateForTests,
} from "../../core/auto-pipeline/finalize";
import type { AutoDocFailureStopReason } from "../../core/auto-pipeline/stop-policy";
import type { SessionMeta } from "../../types";

const ALL_REASONS: readonly AutoDocFailureStopReason[] = [
  "design_review_entry_failed",
  "design_review_manual_fail",
  "ask_reprompt_exhausted",
  "completion_gate_unsatisfied",
];

let harness: ReturnType<typeof createAutoHarness>;
let audits: Array<{ stage: string; message?: Record<string, string | boolean> }>;

beforeEach(() => {
  __resetAutoJobLockForTests();
  __resetFinalizeStateForTests();
  audits = [];
  __setSafeWriteAuditLogOverride(async (stage, message) => {
    audits.push({ stage, message: message as Record<string, string | boolean> | undefined });
  });
  harness = createAutoHarness();
});

afterEach(() => {
  __setSafeWriteAuditLogOverride(null);
  __resetAutoJobLockForTests();
  __resetFinalizeStateForTests();
  harness.dispose();
});

/** Install the harness job with an extra top-level YAML block (hardStop). */
async function installWithHardStop(hardStopBlock: string) {
  const yaml = `${HARNESS_JOB_YAML}\n${hardStopBlock}`;
  fs.writeFileSync(path.join(harness.root, "docs", "jobs", `${HARNESS_JOB_ID}.yaml`), yaml, "utf8");
  return harness.install();
}

function autoMeta(overrides?: Partial<SessionMeta>): SessionMeta {
  return makeTestMeta({
    currentStage: "develop",
    pipelineId: "pipe-232-retry",
    autoJob: {
      jobId: HARNESS_JOB_ID,
      jobPath: `docs/jobs/${HARNESS_JOB_ID}.yaml`,
      docIndex: 0,
      totalDocs: 2,
    },
    ...overrides,
  });
}

function byReason(entries: Array<[AutoDocFailureStopReason, { action: "retry" | "stop"; budget: number }]>): string {
  const lines = ["hardStop:", "  byReason:"];
  for (const [reason, rule] of entries) {
    lines.push(`    ${reason}:`);
    lines.push(`      action: ${rule.action}`);
    lines.push(`      budget: ${rule.budget}`);
  }
  return lines.join("\n");
}

/** Read one audit field of the LAST event matching `stage`. */
function auditField(stage: string, field: string): string | undefined {
  const hit = [...audits].reverse().find((a) => a.stage === stage);
  return hit?.message ? String(hit.message[field]) : undefined;
}

const countEvents = (stage: string) => audits.filter((a) => a.stage === stage).length;

describe("hard-stop retry — default and disabled rules never retry", () => {
  it("default (no hardStop) behaves exactly like today: stopped, no retry audit", async () => {
    await harness.install();
    const meta = autoMeta();
    const stub = createSessionStub(meta);
    const result = await stopAutoDocOnHardFailure({
      ctx: stub,
      config: harness.config,
      meta,
      reason: "ask_reprompt_exhausted",
      auditEvent: "auto_ask_reprompt_exhausted",
    });
    expect(result).toBe("stopped");
    expect(countEvents("auto_hard_stop_retry")).toBe(0);
    expect(countEvents("auto_hard_stop_retry_skipped")).toBe(0);
    // The terminal transaction still ran (doc receipt + stop audit).
    expect(harness.state()!.docs[0]!.status).toBe("failed");
    expect(auditField("auto_ask_reprompt_exhausted", "result")).toBe("stopped");
  });

  it("action:stop and budget:0 rules never retry", async () => {
    await installWithHardStop(byReason([
      ["ask_reprompt_exhausted", { action: "stop", budget: 2 }],
      ["completion_gate_unsatisfied", { action: "retry", budget: 0 }],
    ]));
    const meta = autoMeta();
    const stub = createSessionStub(meta, { pi: { sendUserMessage: () => undefined } });
    const stopRule = await stopAutoDocOnHardFailure({
      ctx: stub, config: harness.config, meta, reason: "ask_reprompt_exhausted",
      auditEvent: "audit-x",
    });
    expect(stopRule).toBe("stopped");

    // A terminal stop releases the process lock — re-arm for the next reason.
    __resetFinalizeStateForTests();
    await harness.install();
    const meta2 = autoMeta();
    const stub2 = createSessionStub(meta2, { pi: { sendUserMessage: () => undefined } });
    const zeroBudget = await stopAutoDocOnHardFailure({
      ctx: stub2, config: harness.config, meta: meta2, reason: "completion_gate_unsatisfied",
      auditEvent: "audit-y",
    });
    expect(zeroBudget).toBe("stopped");
    expect(countEvents("auto_hard_stop_retry")).toBe(0);
  });
});

describe("hard-stop retry — budget, gates and booking", () => {
  it("retries while the budget lasts, then keeps the terminal", async () => {
    await installWithHardStop(byReason([["ask_reprompt_exhausted", { action: "retry", budget: 2 }]]));
    const stub = createSessionStub(autoMeta(), { pi: { sendUserMessage: () => undefined } });

    const first = await stopAutoDocOnHardFailure({
      ctx: stub, config: harness.config, meta: stub.meta()!, reason: "ask_reprompt_exhausted",
      auditEvent: "audit-r",
    });
    expect(first).toBe("retried");
    expect(stub.meta()!.autoHardStop).toMatchObject({ fingerprint: "0" });
    expect(stub.meta()!.autoHardStop!.counts.ask_reprompt_exhausted).toBe(1);
    // A retry also clears the spent ASK budget (fresh stage visit at 0).
    expect(stub.meta()!.autoAskReprompt).toBeUndefined();

    const second = await stopAutoDocOnHardFailure({
      ctx: stub, config: harness.config, meta: stub.meta()!, reason: "ask_reprompt_exhausted",
      auditEvent: "audit-r",
    });
    expect(second).toBe("retried");
    expect(stub.meta()!.autoHardStop!.counts.ask_reprompt_exhausted).toBe(2);

    const third = await stopAutoDocOnHardFailure({
      ctx: stub, config: harness.config, meta: stub.meta()!, reason: "ask_reprompt_exhausted",
      auditEvent: "audit-r",
    });
    expect(third).toBe("stopped");
    expect(countEvents("auto_hard_stop_retry")).toBe(2);
    expect(auditField("auto_hard_stop_retry", "attempt")).toBe("2");
    expect(auditField("auto_hard_stop_retry_exhausted", "used")).toBe("2");
    // The retried wake audits carry result=retried, the final one result=stopped.
    expect(auditField("audit-r", "result")).toBe("stopped");
  });

  it("retry requires a live sidecar: a non-running status blocks the wake", async () => {
    await installWithHardStop(byReason([["ask_reprompt_exhausted", { action: "retry", budget: 2 }]]));
    const state = harness.state()!;
    state.status = "failed";
    await writeJobState(harness.root, state);

    const stub = createSessionStub(autoMeta(), { pi: { sendUserMessage: () => undefined } });
    const result = await stopAutoDocOnHardFailure({
      ctx: stub, config: harness.config, meta: stub.meta()!, reason: "ask_reprompt_exhausted",
      auditEvent: "audit-r",
    });
    expect(result).toBe("stopped");
    expect(countEvents("auto_hard_stop_retry")).toBe(0);
    expect(auditField("auto_hard_stop_retry_skipped", "reason")).toBe("sidecar_not_running");
    expect(stub.meta()!.autoHardStop).toBeUndefined();
  });

  it("a jobId or docIndex mismatch blocks the wake too (independent gates)", async () => {
    await installWithHardStop(byReason([["ask_reprompt_exhausted", { action: "retry", budget: 2 }]]));
    // jobId mismatch
    const stub1 = createSessionStub(autoMeta({ autoJob: {
      jobId: "other_job", jobPath: `docs/jobs/${HARNESS_JOB_ID}.yaml`, docIndex: 0, totalDocs: 2,
    } }), { pi: { sendUserMessage: () => undefined } });
    expect(await stopAutoDocOnHardFailure({
      ctx: stub1, config: harness.config, meta: stub1.meta()!, reason: "ask_reprompt_exhausted",
      auditEvent: "audit-r",
    })).toBe("stopped");
    expect(countEvents("auto_hard_stop_retry")).toBe(0);

    // docIndex mismatch (sidecar docIndex is 0, meta claims 1) — the previous
    // terminal stop released the lock, so re-arm it.
    __resetFinalizeStateForTests();
    await harness.install();
    const stub2 = createSessionStub(autoMeta({ autoJob: {
      jobId: HARNESS_JOB_ID, jobPath: `docs/jobs/${HARNESS_JOB_ID}.yaml`, docIndex: 1, totalDocs: 2,
    } }), { pi: { sendUserMessage: () => undefined } });
    expect(await stopAutoDocOnHardFailure({
      ctx: stub2, config: harness.config, meta: stub2.meta()!, reason: "ask_reprompt_exhausted",
      auditEvent: "audit-r",
    })).toBe("stopped");
    expect(countEvents("auto_hard_stop_retry")).toBe(0);
  });

  it("a rejecting delivery is NOT counted and falls through to the terminal", async () => {
    await installWithHardStop(byReason([["ask_reprompt_exhausted", { action: "retry", budget: 2 }]]));
    const stub = createSessionStub(autoMeta());
    const ctx = {
      session: stub.session,
      pi: { sendUserMessage: () => Promise.reject(new Error("Agent is already processing a prompt")) },
    };
    const result = await stopAutoDocOnHardFailure({
      ctx, config: harness.config, meta: stub.meta()!, reason: "ask_reprompt_exhausted",
      auditEvent: "audit-r",
    });
    expect(result).toBe("stopped");
    expect(countEvents("auto_hard_stop_retry")).toBe(0);
    expect(stub.meta()!.autoHardStop).toBeUndefined();
    expect(auditField("auto_hard_stop_retry_delivery_failed", "error"))
      .toContain("Agent is already processing a prompt");
  });

  it("budget is per document: a new docIndex resets the counts", async () => {
    await installWithHardStop(byReason([["design_review_entry_failed", { action: "retry", budget: 1 }]]));
    const stub = createSessionStub(autoMeta(), { pi: { sendUserMessage: () => undefined } });

    expect(await stopAutoDocOnHardFailure({
      ctx: stub, config: harness.config, meta: stub.meta()!, reason: "design_review_entry_failed",
      auditEvent: "audit-r",
    })).toBe("retried");
    // Budget 1 spent on doc 0.
    expect(await stopAutoDocOnHardFailure({
      ctx: stub, config: harness.config, meta: stub.meta()!, reason: "design_review_entry_failed",
      auditEvent: "audit-r",
    })).toBe("stopped");
    expect(countEvents("auto_hard_stop_retry_exhausted")).toBe(1);

    // The job moves to the NEXT document: a fresh budget (fingerprint "1").
    // The previous terminal stop released the lock — re-arm and restore a
    // running sidecar for the new doc.
    const state = harness.state()!;
    state.status = "running";
    state.docIndex = 1;
    state.docs[0]!.status = "failed";
    state.docs[1]!.status = "running";
    await writeJobState(harness.root, state);
    const relock = acquireJobLock({ projectRoot: harness.root, jobId: HARNESS_JOB_ID });
    if (!relock.ok) throw new Error("re-acquire failed");
    __resetFinalizeStateForTests();
    const meta2 = autoMeta({ autoJob: {
      jobId: HARNESS_JOB_ID, jobPath: `docs/jobs/${HARNESS_JOB_ID}.yaml`, docIndex: 1, totalDocs: 2,
    } });
    const stub2 = createSessionStub(meta2, { pi: { sendUserMessage: () => undefined } });
    const again = await stopAutoDocOnHardFailure({
      ctx: stub2, config: harness.config, meta: stub2.meta()!, reason: "design_review_entry_failed",
      auditEvent: "audit-r",
    });
    expect(again).toBe("retried");
    expect(stub2.meta()!.autoHardStop).toMatchObject({ fingerprint: "1" });
    expect(stub2.meta()!.autoHardStop!.counts.design_review_entry_failed).toBe(1);
  });
});

describe("hard-stop retry — the four reasons and their real entry points", () => {
  it.each(ALL_REASONS)("all four reasons retry: %s", async (reason) => {
    await installWithHardStop(byReason(ALL_REASONS.map((r) => [r, { action: "retry" as const, budget: 1 }])));
    const stub = createSessionStub(autoMeta(), { pi: { sendUserMessage: () => undefined } });
    const result = await stopAutoDocOnHardFailure({
      ctx: stub, config: harness.config, meta: stub.meta()!, reason,
      auditEvent: "audit-r",
    });
    expect(result).toBe("retried");
    expect(stub.meta()!.autoHardStop!.counts[reason]).toBe(1);
    expect(auditField("auto_hard_stop_retry", "attempt")).toBe("1");
  });

  it("manual fail retries through the coordinator ctx (applyAutoHumanFallback)", async () => {
    await installWithHardStop(byReason([["design_review_manual_fail", { action: "retry", budget: 1 }]]));
    const stub = createSessionStub(autoMeta(), { pi: { sendUserMessage: () => undefined } });
    const ctxWithPi = {
      config: harness.config,
      session: stub.session,
      pi: { sendUserMessage: () => undefined },
      roleIsChild: false,
    };

    const result = await applyAutoHumanFallback(ctxWithPi as never, stub.meta()!, "stop");

    expect(result).toEqual({ status: "handled", action: "pending", reason: "design_review_manual_fail" });
    expect(stub.meta()!.autoHardStop!.counts.design_review_manual_fail).toBe(1);
    expect(auditField("design_review_auto_human_stop", "result")).toBe("retried");
  });

  it("completion gate message follows the retry result", async () => {
    await installWithHardStop(byReason([["completion_gate_unsatisfied", { action: "retry", budget: 1 }]]));
    const stub = createSessionStub(autoMeta({
      currentStage: "review",
      stageVisitOrder: ["clarify", "plan", "develop", "review"],
    }), { pi: { sendUserMessage: () => undefined } });

    const gate = await enforceCompletionGate({
      config: harness.config,
      meta: stub.meta()!,
      session: stub.session,
      runtimeCtx: stub,
    });

    expect(gate.allowed).toBe(false);
    expect(gate.message).toContain("woken once more");
    expect(gate.message).not.toContain("The auto job was stopped.");
    expect(stub.meta()!.autoHardStop!.counts.completion_gate_unsatisfied).toBe(1);
  });

  it("no delivery channel means no retry (the { session, config } fallback shape)", async () => {
    await installWithHardStop(byReason([["completion_gate_unsatisfied", { action: "retry", budget: 1 }]]));
    const stub = createSessionStub(autoMeta({
      currentStage: "review",
      stageVisitOrder: ["clarify", "plan", "develop", "review"],
    }));

    const gate = await enforceCompletionGate({
      config: harness.config,
      meta: stub.meta()!,
      session: stub.session,
      // runtimeCtx OMITTED ⇒ the gate uses `{ session, config }` — no pi.
    });

    expect(gate.allowed).toBe(false);
    expect(auditField("auto_hard_stop_retry_delivery_failed", "error")).toBe("send_user_message_unavailable");
    expect(stub.meta()!.autoHardStop).toBeUndefined();
    expect(gate.message).toContain("The auto job was stopped.");
    // The terminal transaction still executed (fallback ⇒ stopped ⇒ finalize).
    expect(harness.state()!.docs[0]!.status).toBe("failed");
  });

  it("a ctx without updateMeta reports meta_unavailable and never sends", async () => {
    await installWithHardStop(byReason([["completion_gate_unsatisfied", { action: "retry", budget: 1 }]]));
    const sent: string[] = [];
    const meta = autoMeta();
    const ctx = {
      pi: { sendUserMessage: (msg: string) => {
        sent.push(msg);
      } },
      // A session WITHOUT updateMeta: the booking channel is missing.
      session: { getMeta: () => meta },
    };

    const result = await stopAutoDocOnHardFailure({
      ctx, config: harness.config, meta: autoMeta(), reason: "completion_gate_unsatisfied",
      auditEvent: "audit-r",
    });

    expect(result).toBe("stopped");
    expect(sent).toHaveLength(0);
    expect(auditField("auto_hard_stop_retry_delivery_failed", "error")).toBe("meta_unavailable");
  });
});

describe("hard-stop retry — flow-state keeps the pi channel on the gate path", () => {
  it("skip → completed hands ctx.pi to the gate (the sender is reached)", async () => {
    await installWithHardStop(byReason([["completion_gate_unsatisfied", { action: "retry", budget: 1 }]]));
    const stub = createSessionStub(autoMeta({
      currentStage: "review",
      flowState: "blocked",
      stageVisitOrder: ["clarify", "plan", "develop", "review"],
    }));
    const sent: string[] = [];
    const ctx = {
      session: stub.session,
      ui: stub.ui,
      pi: { sendUserMessage: (msg: string) => {
        sent.push(msg);
      } },
    };

    await executeDecision(ctx as never, stub.meta()!, "skip", harness.config, { source: "test" });

    // The retry fired through the flow-state-built runtime ctx: pi survived.
    expect(sent).toHaveLength(1);
    expect(stub.meta()!.autoHardStop!.counts.completion_gate_unsatisfied).toBe(1);
  });
});
