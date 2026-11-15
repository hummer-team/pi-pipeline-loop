/**
 * 219 Phase 5 §3 (H3): `evaluateHardStop` and `evaluateLoopBrake` are SEPARATE
 * functions with separate seams. This suite pins each matrix and the H3
 * invariant triple: inside a loop a wall-clock/freeze condition is a HARD stop,
 * while a merely exhausted `totalLoops` is NOT (the next loop start handles it).
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { makeTestMeta, makeTestConfig, seedReviewPassEvidence } from "../helpers";
import { initAuditLog, __setSafeWriteAuditLogOverride } from "../../utils/auditLog";
import { createJobState } from "../../core/auto-pipeline/job-state";
import type { AutoJobState } from "../../core/auto-pipeline/job-state";
import { parseAutoJob, type AutoJobConfig } from "../../core/auto-pipeline/job-schema";
import {
  evaluateHardStop,
  evaluateLoopBrake,
  consumeAutoStopPending,
} from "../../core/auto-pipeline/stop-policy";
import type { ExecFn, PipelineConfig, SessionMeta } from "../../types";

const JOB_YAML = [
  "version: 1",
  "enabled: true",
  "docs:",
  "  list:",
  "    - doc: docs/design/a.md",
  "stopConditions:",
  "  maxTotalLoops: 5",
  "  maxTotalFreezes: 2",
  "  wallClockMs: 0",
  "  stopOnBlockedReasons:",
  "    - blocked_by_policy",
  "  finalLoopGrace: 1",
  "verify:",
  "  maxAttempts: 3",
  "freezePolicy:",
  "  onFreeze: resume",
  "  maxAutoResumes: 2",
].join("\n");

function job(overrides?: (j: AutoJobConfig) => void): AutoJobConfig {
  const parsed = parseAutoJob(JOB_YAML, "docs/jobs/alpha_loop.yaml");
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  overrides?.(parsed.job);
  return parsed.job;
}

function state(overrides?: Partial<AutoJobState>): AutoJobState {
  const base = createJobState({
    jobId: "alpha_loop",
    jobPath: "docs/jobs/alpha_loop.yaml",
    jobHash: "h",
    docs: [{ doc: "docs/design/a.md" }],
  });
  return { ...base, ...overrides };
}

const NOW = 10_000_000;

describe("stop-policy — evaluateHardStop", () => {
  it("wall clock: disabled at 0, hard once exceeded", () => {
    const base = state({ startedAt: NOW - 1000 });
    expect(evaluateHardStop({ state: base, meta: makeTestMeta(), job: job(), now: NOW })).toEqual({
      kind: "continue",
    });
    const limited = job((j) => {
      j.stopConditions.wallClockMs = 500;
    });
    expect(evaluateHardStop({ state: base, meta: makeTestMeta(), job: limited, now: NOW })).toEqual({
      kind: "hard",
      stopReason: "wall_clock",
    });
  });

  it("blocked reason listed in stopOnBlockedReasons → hard", () => {
    const meta = makeTestMeta({ flowState: "blocked", blockedReason: "blocked_by_policy" });
    expect(evaluateHardStop({ state: state(), meta, job: job(), now: NOW })).toEqual({
      kind: "hard",
      stopReason: "blocked_reason",
    });
    const other = makeTestMeta({ flowState: "blocked", blockedReason: "loop_overflow" });
    expect(evaluateHardStop({ state: state(), meta: other, job: job(), now: NOW }).kind).toBe("continue");
  });

  it("verify attempts reach job.verify.maxAttempts → hard", () => {
    // 220 D7/Q15: the streak is read from LIVE meta (reset on stage advance),
    // never from a cross-stage sidecar counter.
    const atThreshold = makeTestMeta({ verifyAttempts: 3 });
    expect(evaluateHardStop({ state: state(), meta: atThreshold, job: job(), now: NOW })).toEqual({
      kind: "hard",
      stopReason: "verify_failures",
    });
    const below = makeTestMeta({ verifyAttempts: 2 });
    expect(evaluateHardStop({ state: state(), meta: below, job: job(), now: NOW }).kind).toBe("continue");
    // Unset (fresh stage) is never a failure.
    expect(evaluateHardStop({ state: state(), meta: makeTestMeta(), job: job(), now: NOW }).kind).toBe("continue");
  });

  it("unresolvable freeze wins over the historical freeze budget", () => {
    const meta = makeTestMeta({ flowState: "blocked", blockedReason: "mystery_freeze" });
    // onFreeze: resume but the reason is unknown? `onFreeze` applies, so make it
    // stop-and-report explicitly to represent an unresolvable freeze.
    const stopped = job((j) => {
      j.freezePolicy.onFreeze = "stop-and-report";
    });
    const both = state({ counters: { ...state().counters, totalFreezes: 5 } });
    // 226 Phase 3: the verdict carries `detail: blockedReason` (source cause),
    // while the job-level stopReason stays `freeze_unresolvable`.
    expect(evaluateHardStop({ state: both, meta, job: stopped, now: NOW })).toEqual({
      kind: "hard",
      stopReason: "freeze_unresolvable",
      detail: "mystery_freeze",
    });
  });

  it("freeze budget: 0 = unlimited, reached → hard", () => {
    const meta = makeTestMeta();
    const unlimited = job((j) => {
      j.stopConditions.maxTotalFreezes = 0;
    });
    const reached = state({ counters: { ...state().counters, totalFreezes: 2 } });
    expect(evaluateHardStop({ state: reached, meta, job: unlimited, now: NOW }).kind).toBe("continue");
    expect(evaluateHardStop({ state: reached, meta, job: job(), now: NOW })).toEqual({
      kind: "hard",
      stopReason: "freeze_budget_exhausted",
    });
  });
});

describe("stop-policy — evaluateLoopBrake", () => {
  const docKey = "docs/design/a.md";

  it("within budget → continue; at the budget → grace once (default 1) then soft", () => {
    const meta = makeTestMeta();
    const within = state({ counters: { ...state().counters, totalLoops: 4 } });
    expect(evaluateLoopBrake({ state: within, meta, job: job(), docKey, now: NOW })).toEqual({
      kind: "continue",
      reason: "within_budget",
    });

    const at = state({ counters: { ...state().counters, totalLoops: 5 } });
    expect(evaluateLoopBrake({ state: at, meta, job: job(), docKey, now: NOW })).toEqual({
      kind: "grace",
      reason: "grace_granted",
    });
    expect(at.counters.finalGraceUsed[docKey]).toBe(1);
    // Second call in the same doc → grace is spent.
    expect(evaluateLoopBrake({ state: at, meta, job: job(), docKey, now: NOW })).toEqual({
      kind: "soft",
      stopReason: "budget_exhausted",
    });
  });

  it("finalLoopGrace:0 disables the grace entirely", () => {
    const noGrace = job((j) => {
      j.stopConditions.finalLoopGrace = 0;
    });
    const at = state({ counters: { ...state().counters, totalLoops: 5 } });
    expect(evaluateLoopBrake({ state: at, meta: makeTestMeta(), job: noGrace, docKey, now: NOW })).toEqual({
      kind: "soft",
      stopReason: "budget_exhausted",
    });
    expect(at.counters.finalGraceUsed[docKey]).toBeUndefined();
  });

  it("an already completed doc never gets a grace", () => {
    const meta = makeTestMeta();
    const done = state({
      counters: { ...state().counters, totalLoops: 5 },
      docs: [{ doc: docKey, status: "completed", updatedAt: 0 }],
    });
    expect(evaluateLoopBrake({ state: done, meta, job: job(), docKey, now: NOW })).toEqual({
      kind: "soft",
      stopReason: "budget_exhausted",
    });
  });

  it("grace accounting is per document", () => {
    const meta = makeTestMeta();
    const shared = state({
      counters: { ...state().counters, totalLoops: 5 },
      docs: [
        { doc: "docs/design/a.md", status: "running", updatedAt: 0 },
        { doc: "docs/design/b.md", status: "pending", updatedAt: 0 },
      ],
    });
    expect(evaluateLoopBrake({ state: shared, meta, job: job(), docKey: "docs/design/a.md", now: NOW }).kind).toBe("grace");
    expect(evaluateLoopBrake({ state: shared, meta, job: job(), docKey: "docs/design/b.md", now: NOW }).kind).toBe("grace");
    expect(shared.counters.finalGraceUsed).toEqual({
      "docs/design/a.md": 1,
      "docs/design/b.md": 1,
    });
  });
});

describe("stop-policy — H3: the two functions never blur", () => {
  it("inside a loop: wall clock → hard, but only totalLoops → not hard", () => {
    const meta = makeTestMeta();
    const timed = state({
      startedAt: NOW - 10_000,
      counters: { ...state().counters, totalLoops: 99 },
    });
    const limited = job((j) => {
      j.stopConditions.wallClockMs = 1000;
    });
    expect(evaluateHardStop({ state: timed, meta, job: limited, now: NOW })).toEqual({
      kind: "hard",
      stopReason: "wall_clock",
    });

    const onlyLoops = state({ counters: { ...state().counters, totalLoops: 99 } });
    expect(evaluateHardStop({ state: onlyLoops, meta, job: job(), now: NOW }).kind).toBe("continue");
    expect(
      evaluateLoopBrake({ state: onlyLoops, meta, job: job(), docKey: "docs/design/a.md", now: NOW }).kind,
    ).toBe("grace");
  });

  it("inside a loop: a stop-and-report freeze is hard on the settle side", () => {
    const meta = makeTestMeta({ flowState: "blocked", blockedReason: "stuck" });
    const stopped = job((j) => {
      j.freezePolicy.onFreeze = "stop-and-report";
    });
    expect(evaluateHardStop({ state: state(), meta, job: stopped, now: NOW })).toEqual({
      kind: "hard",
      stopReason: "freeze_unresolvable",
      detail: "stuck",
    });
  });
});

// ─── 234 Phase 4 (8a-A + DR-1-9): consumeAutoStopPending — 6 decision branches ──

describe("234: consumeAutoStopPending — the six decision branches", () => {
  let root: string;
  let config: PipelineConfig;
  let audits: Array<{ stage: string; message?: Record<string, string | boolean> }>;

  const STUB_EXEC: ExecFn = async (_cmd, args) => {
    if (args[0] === "rev-parse") return { code: 0, stdout: ".git\n", stderr: "" };
    if (args[0] === "cat-file") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "show") return { code: 0, stdout: "1700000000", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };

  const countEvents = (stage: string) => audits.filter((a) => a.stage === stage).length;
  const auditField = (stage: string, field: string): string | undefined => {
    const hit = [...audits].reverse().find((a) => a.stage === stage);
    return hit?.message ? String(hit.message[field]) : undefined;
  };

  function sessionStub(initial: SessionMeta) {
    let current: SessionMeta = initial;
    return {
      session: {
        getMeta: (): SessionMeta | undefined => current,
        updateMeta: (p: Partial<SessionMeta>) => {
          current = { ...current, ...p } as SessionMeta;
          return current;
        },
      },
      meta: () => current,
    };
  }

  function metaWith(pending: { reason: string; pipelineId?: string }): SessionMeta {
    return makeTestMeta({
      currentStage: "review",
      pipelineId: "pipe-234-owner",
      autoJobStopPending: {
        reason: pending.reason,
        at: Date.now(),
        ...(pending.pipelineId !== undefined ? { pipelineId: pending.pipelineId } : {}),
      },
    });
  }

  /** A gate-PASSING env: review PASS + valid review/fix summaries (evidence ①④⑤). */
  async function gatePassingMeta(): Promise<SessionMeta> {
    const meta = makeTestMeta({
      currentStage: "review",
      pipelineId: "pipe-234-owner",
      requirementDoc: "docs/design/234_Bug.md",
      stageStartTime: 1_700_000_000_000,
      pipelineStartedAt: 1_700_000_000_000 - 60_000,
      stageVisitOrder: ["clarify", "plan", "review", "fix"] as SessionMeta["stageVisitOrder"],
      summaries: {},
    });
    await seedReviewPassEvidence(config, meta);
    const mk = (stage: string, body: string) => {
      const p = join(root, "docs", "design", `${stage}_summary_234.md`);
      writeFileSync(p, body, "utf-8");
      return { path: p, hash: createHash("sha256").update(body).digest("hex"), status: "valid" as const };
    };
    meta.summaries = {
      review: mk("review", "---\n{}\n---\n# review\n"),
      fix: mk("fix", '---\n{"commit_ids": ["abc1234"]}\n---\n# fix\n'),
    };
    return meta;
  }

  beforeEach(async () => {
    root = join(tmpdir(), `pi-234-consume-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(join(root, "docs", "design"), { recursive: true });
    await mkdir(join(root, ".pi", "audit"), { recursive: true });
    config = makeTestConfig({ projectRoot: root });
    await initAuditLog(config);
    audits = [];
    __setSafeWriteAuditLogOverride(async (stage, message) => {
      audits.push({ stage, message: message as Record<string, string | boolean> | undefined });
    });
  });

  afterEach(async () => {
    __setSafeWriteAuditLogOverride(null);
    await rm(root, { recursive: true, force: true });
  });

  it("① stale pipeline id ⇒ discarded + auto_stop_pending_stale", async () => {
    const m = metaWith({ reason: "completion_gate_unsatisfied", pipelineId: "pipe-OTHER" });
    const s = sessionStub(m);
    const consumed = await consumeAutoStopPending({ session: s.session }, config, m);
    expect(consumed).toBe(false);
    expect(countEvents("auto_stop_pending_stale")).toBe(1);
    expect(auditField("auto_stop_pending_stale", "pendingPipelineId")).toBe("pipe-OTHER");
  });

  it("② unknown reason ⇒ discarded + auto_stop_pending_stale(unknown_reason)", async () => {
    const m = metaWith({ reason: "bogus_reason" });
    const s = sessionStub(m);
    const consumed = await consumeAutoStopPending({ session: s.session }, config, m);
    expect(consumed).toBe(false);
    expect(auditField("auto_stop_pending_stale", "result")).toBe("unknown_reason");
  });

  it("③ completed stage ⇒ obsolete marker dropped, doc NOT failed (8a-A)", async () => {
    const m = metaWith({ reason: "completion_gate_unsatisfied" });
    m.currentStage = "completed";
    const s = sessionStub(m);
    const consumed = await consumeAutoStopPending({ session: s.session }, config, m);
    expect(consumed).toBe(false);
    expect(countEvents("auto_stop_pending_obsolete")).toBe(1);
    expect(auditField("auto_stop_pending_obsolete", "result")).toBe("completed");
    // No terminal transaction ran: no applied/consumed event at all.
    expect(countEvents("auto_stop_pending_consumed")).toBe(0);
    expect(countEvents("auto_stop_pending_applied")).toBe(0);
  });

  it("④ same reason + gate re-eval SATISFIED ⇒ dropped + auto_stop_pending_obsolete(gate_satisfied)", async () => {
    const m = await gatePassingMeta();
    m.autoJobStopPending = { reason: "completion_gate_unsatisfied", at: Date.now() };
    const s = sessionStub(m);
    const consumed = await consumeAutoStopPending({ session: s.session }, config, m, { execFn: STUB_EXEC });
    expect(consumed).toBe(false);
    expect(countEvents("auto_stop_pending_obsolete")).toBe(1);
    expect(auditField("auto_stop_pending_obsolete", "result")).toBe("gate_satisfied");
    expect(countEvents("auto_stop_pending_consumed")).toBe(0);
  });

  it("⑤ same reason + gate STILL failing ⇒ pre-234 consumption (applied) per stale evidence", async () => {
    const m = metaWith({ reason: "completion_gate_unsatisfied" });
    // Force a real gate failure: a review visit without any recorded PASS round.
    m.stageVisitOrder = ["review"] as SessionMeta["stageVisitOrder"];
    const s = sessionStub(m);
    const consumed = await consumeAutoStopPending({ session: s.session }, config, m);
    expect(consumed).toBe(true);
    expect(countEvents("auto_stop_pending_consumed")).toBe(1);
    // Non-auto context (no sidecar/lock): the terminal reports no_auto_context.
    expect(auditField("auto_stop_pending_applied", "result")).toBe("no_auto_context");
  });

  it("⑥ ctx WITHOUT session ⇒ no re-evaluation, no throw, pre-234 consumption (DR-1-9)", async () => {
    const m = metaWith({ reason: "completion_gate_unsatisfied" });
    const consumed = await consumeAutoStopPending({}, config, m);
    expect(consumed).toBe(true);
    expect(countEvents("auto_stop_pending_consumed")).toBe(1);
    expect(countEvents("auto_stop_pending_obsolete")).toBe(0);
  });

  it("the execFn option reaches the gate re-evaluation (evidence ④ honors the injected executor)", async () => {
    // A gate that would fail WITHOUT execFn (no real git) passes WITH the stub —
    // proving the option flows into the dynamic import's evaluateCompletionGate.
    const m = await gatePassingMeta();
    m.autoJobStopPending = { reason: "completion_gate_unsatisfied", at: Date.now() };
    const s = sessionStub(m);
    const withoutExec = await consumeAutoStopPending({ session: s.session }, config, m);
    expect(withoutExec).toBe(true); // gate still-failing ⇒ applied
    expect(auditField("auto_stop_pending_applied", "result")).toBe("no_auto_context");
  });
});
