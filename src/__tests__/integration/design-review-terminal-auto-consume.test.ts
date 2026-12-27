/**
 * 265 Phase 1: coordinator terminal trigger (`coordinateDesignReview(..., "terminal")`).
 *
 * Drives the REAL dispatch chain through `executor-chain-harness` (trusted
 * PASS report + dispatched review operation) and then invokes the coordinator
 * terminal trigger directly. Covers the entry-level PASS-only gate, the
 * single-flight guard, round-counting dedup and zero persisted side effects
 * on every skip.
 */

import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { SessionMeta } from "../../types";
import type { CoordinatorContext } from "../../core/design-review/coordinator";
import { coordinateDesignReview } from "../../core/design-review/coordinator";
import { deriveReportPath } from "../../core/design-review/state";
import { writebackDesignReviewTerminal } from "../helpers";
import { makeChainHarness, type ChainHarness } from "./executor-chain-harness";
import {
  acquireJobLock,
  releaseJobLock,
  __resetAutoJobLockForTests,
} from "../../core/auto-pipeline/config-overlay";
import {
  createJobState,
  resolveJobStatePath,
  writeJobState,
} from "../../core/auto-pipeline/job-state";
import { hashJobBytes, parseAutoJob } from "../../core/auto-pipeline/job-schema";

const live: ChainHarness[] = [];

function mk(): ChainHarness {
  const h = makeChainHarness();
  live.push(h);
  return h;
}

afterEach(() => {
  __resetAutoJobLockForTests();
  while (live.length > 0) live.pop()!.cleanup();
});

function terminalCtx(h: ChainHarness, extra?: Partial<CoordinatorContext>): CoordinatorContext {
  return {
    config: h.config,
    session: h.session,
    ui: { notify: () => {} },
    pi: h.ownerPi as never,
    actor: { isChild: false, sessionFile: h.ownerFile },
    roleIsChild: false,
    interactionSource: "terminal",
    ...extra,
  };
}

/** Drive the real chain to a dispatched (live) review operation in review_running. */
async function dispatchReview(h: ChainHarness): Promise<{ operationId: string; agentId: string }> {
  await h.settle();
  const st = h.state();
  expect(st?.phase).toBe("review_running");
  expect(st?.operation?.kind).toBe("review");
  return { operationId: st!.operation!.operationId, agentId: st!.operation!.agentId! };
}

/**
 * Replay the review executor's terminal WITHOUT emitting the lifecycle event
 * (the watcher path is Phase 2): write back the operation/run AND move the
 * fake registry record out of the live set, exactly like a finished child.
 */
function markReviewTerminal(
  h: ChainHarness,
  op: { operationId: string; agentId: string },
  status: "completed" | "failed" = "completed",
): void {
  writebackDesignReviewTerminal(h.session, op.operationId, op.agentId);
  const manager = (globalThis as Record<symbol, unknown>)[Symbol.for("pi-subagents:manager")] as
    | { getRecord?: (id: string) => { status: string; sessionFile: string } | undefined }
    | undefined;
  const record = manager?.getRecord?.(op.agentId);
  if (record) record.status = status;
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
      operationId: dr.operation!.operationId,
      phase: dr.phase,
      stateUpdatedAt: dr.updatedAt,
    },
  );
  if (result.status !== "persisted") {
    throw new Error(`strict state mutation failed: ${result.reason ?? result.status}`);
  }
}

async function auditText(h: ChainHarness, expectMarker?: string): Promise<string> {
  const deadline = Date.now() + 2000;
  let text = "";
  for (;;) {
    text = readAuditText(h);
    if (!expectMarker || text.includes(expectMarker)) return text;
    if (Date.now() >= deadline) return text;
    await new Promise((r) => setTimeout(r, 25));
  }
}

function readAuditText(h: ChainHarness): string {
  const auditDir = path.join(h.projectRoot, ".pi", "audit");
  const contents: string[] = [];
  if (!fs.existsSync(auditDir)) return "";
  for (const entry of fs.readdirSync(auditDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const logDir = path.join(auditDir, entry.name, "log");
    if (!fs.existsSync(logDir)) continue;
    for (const file of fs.readdirSync(logDir).filter((f) => f.endsWith("_audit.log"))) {
      contents.push(fs.readFileSync(path.join(logDir, file), "utf-8"));
    }
  }
  return contents.join("\n");
}

const JOB_ID = "job_265";
const JOB_PATH = `docs/jobs/${JOB_ID}.yaml`;
const JOB_YAML = [
  "version: 1",
  "enabled: true",
  "tier: rule",
  "docs:",
  "  list:",
  "    - doc: docs/design/191_Feat.md",
  "designReview:",
  "  maxRounds: 3",
  "reviewFix:",
  "  maxRounds: 4",
  "  maxLoopsPerStage: 2",
  "stopConditions:",
  "  maxTotalLoops: 5",
  "  maxTotalFreezes: 2",
  "freezePolicy:",
  "  onFreeze: resume",
  "  maxAutoResumes: 2",
  "chain:",
  "  newSession: true",
  "  onSessionFail: same-session",
].join("\n");

/**
 * Seed a REAL active auto job (sidecar state + process lock + matching meta
 * autoJob) so the sidecar mirror would run if the terminal gate ever counted.
 */
async function activateJobSidecar(h: ChainHarness): Promise<{ sidecarPath: string; release: () => void }> {
  const jobFile = path.join(h.projectRoot, JOB_PATH);
  fs.mkdirSync(path.dirname(jobFile), { recursive: true });
  fs.writeFileSync(jobFile, JOB_YAML, "utf-8");
  const parsed = parseAutoJob(JOB_YAML, JOB_PATH);
  if (!parsed.ok) throw new Error(`invalid fixture job: ${parsed.errors.join("; ")}`);
  const statePath = resolveJobStatePath(h.projectRoot, JOB_ID);
  const base = createJobState({
    jobId: JOB_ID,
    jobPath: JOB_PATH,
    jobHash: hashJobBytes(JOB_YAML),
    docs: [{ doc: "docs/design/191_Feat.md" }],
  });
  base.docs[0]!.status = "running";
  await writeJobState(h.projectRoot, { ...base, status: "running" });
  const lock = acquireJobLock({ projectRoot: h.projectRoot, jobId: JOB_ID });
  if (!lock.ok) throw new Error(`job lock acquire failed: ${lock.reason}`);
  h.session.updateMeta({
    autoJob: {
      jobId: JOB_ID,
      jobPath: JOB_PATH,
      docIndex: 0,
      totalDocs: 1,
      designReviewMaxRounds: 3,
      designReviewRounds: 0,
      lastCountedDesignReviewRound: 0,
    },
  } as Partial<SessionMeta>);
  return {
    sidecarPath: statePath,
    release: () => {
      releaseJobLock({ projectRoot: h.projectRoot, token: lock.token });
      __resetAutoJobLockForTests();
    },
  };
}

describe("265 Phase 1: coordinator terminal trigger", () => {
  it("trusted PASS → advances to develop via handoff, done phase finished, replay not-applicable", async () => {
    const h = mk();
    const op = await dispatchReview(h);
    h.writeReport("PASS");
    markReviewTerminal(h, op);
    const rpcBefore = h.rpcCount();

    const result = await coordinateDesignReview(terminalCtx(h), h.meta(), "terminal");
    expect(result).toEqual({ status: "handled", action: "advanced", toStage: "develop" });
    expect(h.rpcCount()).toBe(rpcBefore + 1);
    expect(h.state()?.phase).toBe("finished");
    expect(h.meta().currentStage).toBe("develop");

    const audit = await auditText(h, "action=terminal_consume_advanced");
    expect(audit).toContain("action=terminal_consume_started");
    expect(audit).toContain("action=terminal_consume_advanced");

    // Once finished, a replayed terminal call is not-applicable with zero writes.
    const metaAfter = JSON.stringify(h.meta());
    const replay = await coordinateDesignReview(terminalCtx(h), h.meta(), "terminal");
    expect(replay).toEqual({ status: "not-applicable" });
    expect(JSON.stringify(h.meta())).toBe(metaAfter);
  });

  it("same review round counted once across settle and terminal triggers", async () => {
    const h = mk();
    const op = await dispatchReview(h);
    const job = await activateJobSidecar(h);
    try {
      // A settle-trigger consumption on the same round (report not written
      // yet → verify_failed) counts the dispatched round once in the entry
      // counting block and stays in review_running.
      markReviewTerminal(h, op);
      const settleResult = await coordinateDesignReview(terminalCtx(h), h.meta(), "settle");
      expect(settleResult.status).toBe("handled");
      expect(h.meta().autoJob?.designReviewRounds).toBe(1);
      expect(h.meta().autoJob?.lastCountedDesignReviewRound).toBe(1);
      expect(h.state()?.phase).toBe("review_running");

      h.writeReport("PASS");
      const result = await coordinateDesignReview(terminalCtx(h), h.meta(), "terminal");
      expect(result).toEqual({ status: "handled", action: "advanced", toStage: "develop" });
      // 219 §7c dedup: the same round is never counted twice.
      expect(h.meta().autoJob?.designReviewRounds).toBe(1);
      expect(h.meta().autoJob?.lastCountedDesignReviewRound).toBe(1);
    } finally {
      job.release();
    }
  });

  it("non-PASS outcomes skip with zero persisted side effects (autoJob uncounted fixture)", async () => {
    type Case = {
      name: string;
      /** How to produce the verification outcome for the terminal call. */
      produce: (h: ChainHarness, op: { operationId: string; agentId: string }) => Partial<CoordinatorContext> | undefined;
      expectedReason: string;
    };
    const cases: Case[] = [
      {
        name: "FAIL report",
        produce: (h, op) => {
          h.writeReport("FAIL", ["Missing error handling"]);
          markReviewTerminal(h, op, "failed");
          return undefined;
        },
        expectedReason: "pass_only",
      },
      {
        name: "invalid report",
        produce: (h, op) => {
          const st = h.state()!;
          fs.writeFileSync(deriveReportPath(st.planDoc, st.round), "# not a valid report\n", "utf-8");
          markReviewTerminal(h, op);
          return undefined;
        },
        expectedReason: "outcome_invalid",
      },
      {
        name: "paused outcome",
        produce: (h, op) => {
          markReviewTerminal(h, op);
          return { verificationResult: { designReviewOutcome: { kind: "paused", reason: "new-decision" } } as never };
        },
        expectedReason: "outcome_paused",
      },
      {
        name: "identity stale outcome",
        produce: (h, op) => {
          markReviewTerminal(h, op);
          const st = h.state()!;
          const outcome = {
            kind: "report",
            verdict: "pass",
            identity: {
              pipelineId: h.meta().pipelineId ?? "pipe-exec-chain",
              planDoc: st.planDoc,
              authorizationId: st.authorizationId,
              round: st.round,
              kind: "review",
              operationId: "op-stale",
              stageVisitId: st.operation?.stageVisitId,
            },
            planHash: "",
            reportHash: "",
            issues: [],
          };
          return { verificationResult: { designReviewOutcome: outcome } as never };
        },
        expectedReason: "identity_stale",
      },
      {
        name: "missing outcome",
        produce: (h, op) => {
          markReviewTerminal(h, op);
          return { verificationResult: { rulePassed: true } as never };
        },
        expectedReason: "outcome_missing",
      },
    ];

    for (const c of cases) {
      const h = mk();
      const op = await dispatchReview(h);
      const job = await activateJobSidecar(h);
      try {
        const extra = c.produce(h, op);
        // Snapshot AFTER the fixture report/writeback so only the terminal call
        // is measured — with the round still uncounted in autoJob.
        expect(h.meta().autoJob?.designReviewRounds).toBe(0);
        expect(h.meta().autoJob?.lastCountedDesignReviewRound).toBe(0);
        const metaBefore = JSON.stringify(h.meta());
        const sidecarBefore = fs.readFileSync(job.sidecarPath, "utf-8");

        const ctx = terminalCtx(h, extra);
        const result = await coordinateDesignReview(ctx, h.meta(), "terminal");
        expect(result).toEqual({ status: "handled", action: "pending", reason: "terminal_pass_only" });

        expect(JSON.stringify(h.meta())).toBe(metaBefore);
        await new Promise((r) => setTimeout(r, 10));
        expect(fs.readFileSync(job.sidecarPath, "utf-8")).toBe(sidecarBefore);
        const audit = await auditText(h, "action=terminal_consume_skipped");
        expect(audit).toContain(`reason=${c.expectedReason}`);
        expect(audit).not.toContain("action=terminal_consume_advanced");
      } finally {
        job.release();
      }
    }
  });

  it("live operation skip leaves zero side effects", async () => {
    const h = mk();
    await dispatchReview(h);
    const metaBefore = JSON.stringify(h.meta());
    const result = await coordinateDesignReview(terminalCtx(h), h.meta(), "terminal");
    expect(result).toEqual({
      status: "handled",
      action: "pending",
      reason: "design_review_operation_live",
    });
    expect(JSON.stringify(h.meta())).toBe(metaBefore);
    const audit = await auditText(h, "action=terminal_consume_skipped");
    expect(audit).toContain("reason=operation_live");
  });

  it("non-review_running phases are not-applicable with zero writes", async () => {
    const phases = ["review_ready", "update_ready", "update_running", "pass_ready", "paused"] as const;
    for (const phase of phases) {
      const h = mk();
      await dispatchReview(h);
      strictMutateState(h, (dr) => ({ ...dr, phase }));
      expect(h.state()?.phase).toBe(phase);
      const metaBefore = JSON.stringify(h.meta());
      const result = await coordinateDesignReview(terminalCtx(h), h.meta(), "terminal");
      expect(result).toEqual({ status: "not-applicable" });
      expect(JSON.stringify(h.meta())).toBe(metaBefore);
      const audit = await auditText(h, "action=terminal_consume_skipped");
      expect(audit).toContain("reason=phase_not_review_running");
    }
  });

  it("non-review operation kind in review_running is not-applicable with zero writes", async () => {
    const h = mk();
    await dispatchReview(h);
    strictMutateState(h, (dr) => ({ ...dr, operation: { ...dr.operation!, kind: "update" } }));
    const metaBefore = JSON.stringify(h.meta());
    const result = await coordinateDesignReview(terminalCtx(h), h.meta(), "terminal");
    expect(result).toEqual({ status: "not-applicable" });
    expect(JSON.stringify(h.meta())).toBe(metaBefore);
    const audit = await auditText(h, "action=terminal_consume_skipped");
    expect(audit).toContain("reason=not_review_operation");
  });

  it("concurrent second terminal call is skipped as in_flight", async () => {
    const h = mk();
    const op = await dispatchReview(h);
    h.writeReport("FAIL", ["Missing error handling"]);
    markReviewTerminal(h, op, "failed");

    const ctx = terminalCtx(h);
    const first = coordinateDesignReview(ctx, h.meta(), "terminal");
    // The first call sets the single-flight flag synchronously before its
    // first await, so the second sees the in-flight guard.
    const second = await coordinateDesignReview(ctx, h.meta(), "terminal");
    expect(second).toEqual({ status: "handled", action: "pending", reason: "in_flight" });

    const firstResult = await first;
    expect(firstResult).toEqual({ status: "handled", action: "pending", reason: "terminal_pass_only" });

    const audit = await auditText(h, "reason=in_flight");
    expect(audit).toContain("action=terminal_consume_skipped");
    expect(audit).toContain("reason=in_flight");
  });
});
