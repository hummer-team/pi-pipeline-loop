/**
 * 213_Bug code review round 1 (issue 1, High): `runRestoreBranch` sub-branch
 * coverage — Plan Phase 3 acceptance item 4 ("授权门拒绝 ⇒ meta 逐字段不变")
 * and unit-boundary item 1 ("RESUMABLE_STAGES 外的 aborted ⇒ 走新建骨架").
 *
 * 233 Phase 1 RESTATEMENT (plan §Phase 1 任务 6): the design-review
 * authorisation gate and its strict-commit block were REMOVED from
 * `runRestoreBranch` — both manual entries now delegate to the ONE gated
 * resume execution unit (`resumePipeline`), which owns gate → patch → single
 * validated commit → audits → dispatch. The four cases are restated to
 * "the gate lives INSIDE the shared unit":
 *  ① real authorisation gate REFUSAL inside the shared unit ⇒ "Cannot
 *    restore" wording is gone; the unit refuses with `Start from plan
 *    instead`, the branch surfaces `changed:false` + "Nothing was changed."
 *    and the meta byte-for-byte unchanged (deep-equal);
 *  ② gate GRANTED inside the (stubbed) shared unit ⇒ the branch itself
 *    performs ZERO writes (the old in-branch strict commit is gone) and
 *    delegates with reason + gate source `resume_menu_restore`;
 *  ③ the unit's commit FAILS (stub returns `undefined`) ⇒ `changed:false`,
 *    NO `design_review_authorisation{action:"gate_commit_failed"}` (that
 *    in-branch audit died with the strict-commit block), honest delegation
 *    failure instead;
 *  ④ `completed` (outside RESUMABLE_STAGES) + aborted ⇒ degrades to the
 *    new-pipeline branch (the stage menu opens first; cancel ⇒ zero writes).
 *
 * Seam policy (the established 213 P3/P4 pattern): `designReviewAuthorisationGate`
 * and `resumePipeline` are wrapped by `mock.module` delegators — the ORIGINALS
 * are captured BEFORE mocking (namespace bindings are live; reading them after
 * `mock.module()` would return the wrapper itself), no stub installed ⇒ the REAL
 * implementation runs, and `afterAll` reinstalls the captured originals so other
 * test files in the shared process see untouched modules.
 *
 * Case ① deliberately uses the REAL gate: `requirement_doc_missing` is its
 * zero-UI fast arm, so the refusal + zero-side-effect claim is verified against
 * production code, not a stub.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, mock } from "bun:test";
import * as authorizationReal from "../../core/design-review/authorization";
import type { AuthorisationGateResult } from "../../core/design-review/authorization";
import * as pipelineStartReal from "../../commands/pipeline-start";
import {
  runRestoreBranch,
  type ResumeExecContext,
  type ResumeMenuDeps,
} from "../../commands/pipeline-resume-menu";
import type { RuntimeCtx } from "../../core/runtime-ctx";
import { createPipelineUI } from "../../core/pipeline-ui";
import { matchCommitExpectation } from "../../core/session-state";
import type { MetaCommitExpectation } from "../../core/session-state";
import { __setSafeWriteAuditLogOverride } from "../../utils/auditLog";
import { makeTestConfig, makeTestMeta } from "../helpers";
import type {
  DesignReviewState,
  PipelineConfig,
  ReliableMetaCommitResult,
  SessionMeta,
} from "../../types";

// Captured BEFORE any mock.module() call (see header).
const REAL_GATE = authorizationReal.designReviewAuthorisationGate;
const REAL_RESUME_PIPELINE = pipelineStartReal.resumePipeline;

// ─── seams ───────────────────────────────────────────────────────────────────

type GateStub = (
  ctx: RuntimeCtx,
  config: PipelineConfig,
  meta: SessionMeta,
) => Promise<AuthorisationGateResult>;

let gateStub: GateStub | null = null;

interface ResumeCall {
  file: string;
  reason: string;
  gateSource?: string;
}
let resumeCalls: ResumeCall[] = [];
/** When null the REAL shared unit runs (cases ① and ③). */
type ResumeStub = (
  ctx: unknown,
  meta: SessionMeta,
  config: PipelineConfig,
  ui: unknown,
  file: string,
  reason: string,
  forwardArgs?: string,
  opts?: { gateSource?: string },
) => Promise<unknown>;
let resumeStub: ResumeStub | null = null;

mock.module("../../core/design-review/authorization", () => ({
  ...authorizationReal,
  designReviewAuthorisationGate: (
    ctx: RuntimeCtx,
    config: PipelineConfig,
    meta: SessionMeta,
  ): Promise<AuthorisationGateResult> =>
    gateStub ? gateStub(ctx, config, meta) : REAL_GATE(ctx, config, meta),
}));

mock.module("../../commands/pipeline-start", () => ({
  ...pipelineStartReal,
  resumePipeline: (
    ctx: unknown,
    meta: SessionMeta,
    config: PipelineConfig,
    ui: ReturnType<typeof createPipelineUI>,
    file: string,
    reason: string,
    forwardArgs?: string,
    opts?: { gateSource?: string },
  ) => {
    resumeCalls.push({ file, reason, gateSource: opts?.gateSource });
    if (resumeStub) {
      return resumeStub(ctx, meta, config, ui, file, reason, forwardArgs, opts);
    }
    return REAL_RESUME_PIPELINE(ctx, meta, config, ui, file, reason, forwardArgs, opts);
  },
}));

afterAll(() => {
  // Reinstall the captured originals for the shared process (dispatch-file pattern).
  mock.module("../../core/design-review/authorization", () => ({
    ...authorizationReal,
    designReviewAuthorisationGate: REAL_GATE,
  }));
  mock.module("../../commands/pipeline-start", () => ({
    ...pipelineStartReal,
    resumePipeline: REAL_RESUME_PIPELINE,
  }));
});

// ─── audit capture ───────────────────────────────────────────────────────────

interface AuditRec {
  event: string;
  message: Record<string, unknown>;
  level: string | undefined;
}

let audits: AuditRec[] = [];

beforeEach(() => {
  audits = [];
  resumeCalls = [];
  gateStub = null;
  resumeStub = null;
  __setSafeWriteAuditLogOverride(async (event, message, level) => {
    audits.push({ event, message: (message ?? {}) as Record<string, unknown>, level });
  });
});

afterEach(() => {
  __setSafeWriteAuditLogOverride(null);
});

// ─── harness (in-place strict session, the 213 P3 new-branch pattern) ────────

interface MenuCall {
  title: string;
  options: string[];
}

function makeHarness(
  meta: SessionMeta,
  config: PipelineConfig,
  answers: Array<string | undefined> = [],
  opts: { verifyConflict?: string; updateMetaReturnsUndefined?: boolean } = {},
) {
  const calls: MenuCall[] = [];
  const updates: Array<Partial<SessionMeta>> = [];
  const notifications: string[] = [];
  let idx = 0;

  const session = {
    getMeta: (): SessionMeta => meta,
    updateMeta: (patch: Partial<SessionMeta>): SessionMeta | undefined => {
      if (opts.updateMetaReturnsUndefined) return undefined;
      Object.assign(meta, patch);
      updates.push({ ...patch });
      return meta;
    },
    updateMetaVerified: (
      patch: Partial<SessionMeta>,
      expected: MetaCommitExpectation,
    ): ReliableMetaCommitResult => {
      if (opts.verifyConflict !== undefined) {
        return { status: "conflict", reason: opts.verifyConflict };
      }
      // Healthy store: the SAME production comparison (makeStrictSession lesson).
      const conflict = matchCommitExpectation(meta, expected);
      if (conflict) return { status: "conflict", reason: conflict };
      Object.assign(meta, patch);
      updates.push({ ...patch });
      return { status: "persisted", meta };
    },
  };

  const ctx: ResumeExecContext = {
    session,
    ui: {
      notify: (msg: string) => {
        notifications.push(msg);
      },
      setStatus: () => {},
      select: async (title: string, options: string[]) => {
        calls.push({ title, options: [...options] });
        const answer = idx < answers.length ? answers[idx] : undefined;
        idx++;
        return answer;
      },
    },
    _ctx: { sessionManager: { getSessionFile: () => undefined } },
  };

  return {
    deps: { ctx, config, ui: createPipelineUI(config), meta } as ResumeMenuDeps,
    calls,
    updates,
    notifications,
    current: () => meta,
  };
}

/** A valid-ish granted state for the gate stub — identity fields only. */
const AUTH_STATE: DesignReviewState = {
  schemaVersion: 1,
  planDoc: "/abs/docs/design/213_Plan.md",
  authorizationId: "auth-restore-branch-test",
  authorizationSource: "menu",
  round: 1,
  phase: "review_ready",
  authorizedAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};

// ─── ① real gate refusal INSIDE the shared unit: zero-side-effect meta ──────

describe("233 Phase 1: runRestoreBranch — the gate lives in the shared unit", () => {
  it("REAL gate refusal (requirement_doc_missing) inside the REAL unit: 'Start from plan instead' surfaced, meta byte-for-byte unchanged", async () => {
    const config = makeTestConfig();
    const meta = makeTestMeta({
      currentStage: "design-review",
      previousStage: "plan",
      pipelineId: "pipe-213-rb-refuse",
      flowState: "aborted",
      terminateReason: "session_quit",
      // no requirementDoc ⇒ the gate's zero-UI fast arm rejects
    });
    const snapshot = JSON.parse(JSON.stringify(meta));
    const h = makeHarness(meta, config);
    resumeStub = null; // the REAL shared unit runs — the refusal happens inside it

    const result = await runRestoreBranch(h.deps);

    expect(result.changed).toBe(false);
    // The in-branch "Cannot restore design-review:" wording is GONE — the
    // refusal now comes from the unit's own failure exit (auth.message +
    // the plan-start guidance).
    expect(result.message).toContain("the requirement document is missing");
    expect(result.message).toContain("Start from plan instead");
    expect(result.message).toContain("Nothing was changed");
    // Deep-equal proof: NOTHING moved — no commit, no dispatch.
    expect(JSON.parse(JSON.stringify(h.current()))).toEqual(snapshot);
    expect(h.updates.length).toBe(0);
    expect(h.calls.length).toBe(0); // no dialog was ever opened
    // The real gate's own honest rejection is in the log (fact, not stub).
    expect(
      audits.some(
        (a) =>
          a.event === "design_review_authorisation_gate" &&
          a.message.result === "rejected_no_requirement_doc",
      ),
    ).toBe(true);
  });
});

// ─── ② granted gate inside the (stubbed) unit: delegation, zero branch writes ──

describe("233 Phase 1: runRestoreBranch — granted gate delegates to the shared unit", () => {
  it("gate granted: the branch itself performs ZERO writes and delegates with reason + gateSource resume_menu_restore", async () => {
    const config = makeTestConfig();
    const meta = makeTestMeta({
      currentStage: "design-review",
      previousStage: "plan",
      pipelineId: "pipe-213-rb-grant",
      flowState: "aborted",
      terminateReason: "session_quit",
      requirementDoc: "docs/design/213_Req.md",
      designReviewRecheck: { round: 1, reason: "plan_hash_drift" } as never,
    });
    gateStub = async () => ({ ok: true, state: AUTH_STATE });
    const h = makeHarness(meta, config);
    // The recorder stands in for the granted shared unit so the resumed
    // dispatch chain never runs; the branch's OWN zero-write claim is the
    // subject under test.
    resumeStub = async (
      _ctx: unknown,
      stubMeta: SessionMeta,
    ) => Promise.resolve({
      success: true,
      message: "stubbed resume executed",
      pipelineId: stubMeta.pipelineId,
      currentStage: stubMeta.currentStage,
    });

    const result = await runRestoreBranch(h.deps);

    // The in-branch gate/strict-commit block is GONE: the branch writes
    // NOTHING itself — the domain now rides the shared unit's own commit.
    expect(h.updates.length).toBe(0);
    // Execution entered the shared resume unit with the honest restore reason
    // and the RECORDED doc (not a fresh selection), plus the call-site
    // gate-source constant (never a bare literal).
    expect(resumeCalls.length).toBe(1);
    expect(resumeCalls[0]!.reason).toBe("resume_menu_restore");
    expect(resumeCalls[0]!.file).toBe("docs/design/213_Req.md");
    expect(resumeCalls[0]!.gateSource).toBe("resume_menu_restore");
    expect(result.changed).toBe(true);
    expect(result.message).toContain("stubbed resume executed");
    // No contradictory failure audit was produced on the happy path.
    expect(
      audits.some(
        (a) =>
          a.event === "design_review_authorisation" &&
          a.message.action === "gate_commit_failed",
      ),
    ).toBe(false);
  });
});

// ─── ③ the unit's commit fails: honest delegation failure, no dead audit ────

describe("233 Phase 1: runRestoreBranch — the shared unit reports a failed commit", () => {
  it("REAL unit with a rejected commit: changed:false + 'Nothing was changed.', and NO gate_commit_failed audit (that block is gone)", async () => {
    const config = makeTestConfig();
    const meta = makeTestMeta({
      currentStage: "design-review",
      previousStage: "plan",
      pipelineId: "pipe-213-rb-conflict",
      flowState: "aborted",
      terminateReason: "session_quit",
      requirementDoc: "docs/design/213_Req.md",
    });
    gateStub = async () => ({ ok: true, state: AUTH_STATE });
    const h = makeHarness(meta, config, [], { updateMetaReturnsUndefined: true });
    resumeStub = null; // the REAL shared unit runs — its commit is rejected

    const result = await runRestoreBranch(h.deps);

    expect(result.changed).toBe(false);
    expect(result.message).toContain("Nothing was changed");
    // The old in-branch `design_review_authorisation{action:
    // "gate_commit_failed"}` audit died with the strict-commit block — the
    // commit failure is now the unit's own `pipeline_resume_failed` evidence.
    expect(
      audits.some(
        (a) =>
          a.event === "design_review_authorisation" &&
          a.message.action === "gate_commit_failed",
      ),
    ).toBe(false);
    // The delegated unit was the only writer attempt — zero branch writes.
    expect(h.updates.length).toBe(0);
    expect(resumeCalls.length).toBe(1);
    expect(resumeCalls[0]!.gateSource).toBe("resume_menu_restore");
  });
});

// ─── ④ non-RESUMABLE stage aborted: degrade to the new-pipeline branch ──────

describe("213 review issue 1: runRestoreBranch — aborted stage outside RESUMABLE_STAGES", () => {
  it("completed + aborted degrades into the new-pipeline branch (stage menu opens first; cancel ⇒ zero writes, no gate, no resume)", async () => {
    const config = makeTestConfig();
    const meta = makeTestMeta({
      currentStage: "completed",
      previousStage: "awaiting_human",
      pipelineId: "pipe-213-rb-completed",
      flowState: "aborted",
      terminateReason: "user_quit",
    });
    const snapshot = JSON.parse(JSON.stringify(meta));
    // A tripwire gate: the degraded path must NOT consult the design-review
    // authorisation (the RESUMABLE guard returns before the gate).
    let gateTouched = 0;
    gateStub = async () => {
      gateTouched++;
      return { ok: false, reason: "unreachable_on_degraded_path" };
    };
    const h = makeHarness(meta, config); // no answers ⇒ Esc at the stage menu

    const result = await runRestoreBranch(h.deps);

    expect(result.changed).toBe(false);
    expect(result.message).toContain("Nothing was started");
    // The new-pipeline branch opened EXACTLY the stage menu first (D13 order).
    expect(h.calls.length).toBe(1);
    expect(h.calls[0]!.title).toBe("Start the new pipeline at which stage:");
    expect(gateTouched).toBe(0);
    expect(resumeCalls.length).toBe(0);
    expect(h.updates.length).toBe(0);
    expect(JSON.parse(JSON.stringify(h.current()))).toEqual(snapshot);
  });
});
