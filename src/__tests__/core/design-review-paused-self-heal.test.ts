/**
 * 235 Phase 5 (D2) — the `paused(no-change)` UPDATE self-heal gate.
 *
 * Requirement `235_Bug.md:64`: a genuinely unchanged plan used to be a DEAD
 * state. The update executor really produced no plan bytes, the loop paused
 * `no-change`, and then "paused ⇒ everything read-only" made the session
 * unwritable — so the model was told to fix the plan while the guard refused
 * every plan write, and the re-prompt budget burned down to a freeze.
 *
 * Phase 5 splits that hair in two halves:
 *   1. the write domain is REOPENED for exactly this pause (the SAME D9 domain
 *      the live update had), and
 *   2. the NEXT settle/advance re-runs the SAME update verification against the
 *      SAME operation, so a revision is consumed normally while an unchanged
 *      plan stays paused — idempotently, with no extra round and no audit spam.
 *
 * Deliberately NOT covered (the plan's boundary): the `new-decision` / `drift` /
 * `executor-failed` / `unknown-dispatch` pause semantics (asserted only as
 * "still readonly"), and the `pipeline-resume` human exit.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  DesignReviewOperation,
  DesignReviewState,
  PipelineConfig,
  SessionMeta,
} from "../../types";
import {
  describeWriteScope,
  isPausedUpdateRevivable,
  resolveDesignReviewWritePolicy,
} from "../../core/design-review/write-policy";
import { coordinateDesignReview, type CoordinatorContext } from "../../core/design-review/coordinator";
import { createInitialState, computeHash, deriveReportPath } from "../../core/design-review/state";
import {
  computeBaselineSectionsHash,
  deriveStandaloneReceiptPath,
  extractLegacyUpdateSections,
} from "../../core/design-review/update-artifact";
import { computeSectionHashes } from "../../core/design-review/section-hashes";
import { PAUSED_NO_CHANGE_NEXT_STEP } from "../../core/write-scope/refusal-copy";
import { resolveStageCodeDeny } from "../../core/write-scope/code-deny";
import { initAuditLog, __resetAuditDirPath } from "../../utils/auditLog";
import { __resetMemoryThrottle } from "../../utils/audit-throttle";
import {
  auditLogFileFor,
  deployDispatchAssets,
  makeStrictSession,
  makeTestConfig,
  makeTestMeta,
  standaloneReceiptContent,
} from "../helpers";
import type { StageExecutorRun } from "../../core/stage-executor/contracts";

const PIPELINE_ID = "pipe-235-self-heal";
const REQUIREMENT_DOC = "docs/235_Bug.md";
/** Operation ids must be UUIDs for the standalone receipt derivation. */
const UPDATE_OP_ID = "77777777-7777-4777-8777-777777777777";
const REVIEW_OP_ID = "66666666-6666-4666-8666-666666666666";

// ─── audit helpers ───────────────────────────────────────────────────────────

function readAuditFile(root: string, pipelineId: string): string[] {
  try {
    return fs
      .readFileSync(auditLogFileFor(path.join(root, ".pi", "audit"), pipelineId), "utf-8")
      .split("\n")
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Every audit line that names `event`, from BOTH channels.
 *
 * The pipeline-scoped file is not enough: `runVerification` and the coordinator
 * write some lines without a `pipelineId` field, and
 * `resolveAuditPipelineId` (utils/auditLog.ts:99-117) routes those to
 * `system/log` — reading only the per-pipeline directory would make those
 * assertions pass vacuously.
 */
function auditLines(projectRoot: string, event: string): string[] {
  return [
    ...readAuditFile(projectRoot, PIPELINE_ID),
    ...readAuditFile(projectRoot, "system"),
  ].filter((line) => line.includes(event));
}

/**
 * Lines that name `event` in THIS pipeline's own log only.
 *
 * 235 Phase 5 routes `design_review_paused_self_heal_reverify` to the pipeline
 * (it carries `pipelineId`/`stage`, like the two liveness audits emitted on the
 * same branch). Landing in `system/log` would split one operation's evidence
 * across two files that no single query reads.
 */
function pipelineAuditLines(projectRoot: string, event: string): string[] {
  return readAuditFile(projectRoot, PIPELINE_ID).filter((line) => line.includes(event));
}

// ─── fixtures ────────────────────────────────────────────────────────────────

/**
 * Harness options.
 *
 * `countVerifications` installs a minimal stage verify contract
 * (`verify.md` with one harmless `requiredCommands` entry) so every
 * `runVerification` invokes the injected `execFn` exactly once. That is the
 * deterministic evidence for "the self-heal re-ran the verification", which
 * cannot be read off audit lines: not every verification emits one, and the
 * ones it does emit are shared with other rules.
 */
type HarnessOptions = { countVerifications?: boolean };

type Harness = {
  projectRoot: string;
  planDoc: string;
  reviewDoc: string;
  /** Plan bytes at authorization time — the update's baseline. */
  baselinePlanContent: string;
  baselinePlanHash: string;
  config: PipelineConfig;
  /** Mutable counter incremented by the coordinator's injected `execFn`. */
  verificationRuns: { count: number };
  cleanup: () => void;
};

function makeHarness(opts: HarnessOptions = {}): Harness {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dr-235-self-heal-"));
  fs.mkdirSync(path.join(projectRoot, "docs"), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, ".pi", "audit"), { recursive: true });
  const planDoc = path.join(projectRoot, "docs", "235_Bug_Plan.md");
  const baselinePlanContent = ["# Plan", "", "## Phase 1 — design", "", "initial design content", ""].join("\n");
  fs.writeFileSync(planDoc, baselinePlanContent, "utf-8");
  fs.writeFileSync(path.join(projectRoot, REQUIREMENT_DOC), "# Requirements\nx\n", "utf-8");

  const verificationRuns = { count: 0 };
  const config = makeTestConfig({ projectRoot });
  if (opts.countVerifications === true) {
    // ONE `requiredCommands` rule ⇒ exactly one `execFn` call per verification
    // run (`command-verifier.ts:103-131`), and the injected exec always
    // succeeds, so the rule never perturbs the domain verdict.
    fs.writeFileSync(
      path.join(projectRoot, "verify.md"),
      ["---", "rules:", "  requiredCommands:", '    - cmd: "self-heal-probe"', "      expectExit: 0", "---", ""].join("\n"),
      "utf-8",
    );
    config.stages["plan"] = {
      ...config.stages["plan"],
      verify: { require: true, verifyFile: "verify.md" },
    } as PipelineConfig["stages"]["plan"];
  }
  deployDispatchAssets(config);
  // Audit routing must be live, or every `*(event)` assertion below would read
  // an empty file and pass vacuously.
  void initAuditLog(config);

  const reviewDoc = deriveReportPath(planDoc, 1);
  fs.writeFileSync(
    reviewDoc,
    [
      "# Design Review Report",
      "",
      `**pipeline**: ${PIPELINE_ID}`,
      `**plan**: ${planDoc}`,
      "**round**: 1",
      `**operation**: ${REVIEW_OP_ID}`,
      "",
      "## Summary",
      "",
      "Reviewed the plan against the requirement document.",
      "",
      "## Recommendations",
      "",
      "Fix the listed issue before the next round.",
      "",
      "## Verdict",
      "",
      "**Design Review: FAIL**",
      "",
      "## Issues",
      "",
      "### DR-1-1: Missing error handling",
      "",
      "- Severity: high",
      "- Location: plan",
      "- Description: needs error handling",
      "",
    ].join("\n"),
    "utf-8",
  );

  return {
    projectRoot,
    planDoc,
    reviewDoc,
    baselinePlanContent,
    baselinePlanHash: computeHash(baselinePlanContent),
    config,
    verificationRuns,
    cleanup: () => {
      __resetAuditDirPath();
      fs.rmSync(projectRoot, { recursive: true, force: true });
    },
  };
}

function updateOperation(overrides: Partial<DesignReviewOperation> = {}): DesignReviewOperation {
  const now = Date.now();
  return {
    operationId: UPDATE_OP_ID,
    kind: "update",
    stageVisitId: now,
    attempt: 1,
    // A CONSUMED operation: the D1 liveness gate must not defer our fixture.
    dispatchState: "completed",
    agentId: "agent-update-1",
    inputHash: "update-input-hash",
    round: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

/**
 * The paused(no-change) UPDATE state — the exact shape a TRUE no-change verdict
 * leaves behind once the premature-settle defect is fixed.
 */
function pausedNoChangeMeta(
  h: Harness,
  overrides: Partial<DesignReviewState> = {},
  opts: { run?: StageExecutorRun } = {},
): SessionMeta {
  const base = createInitialState(h.planDoc, "menu", h.baselinePlanHash, undefined, {
    pipelineId: PIPELINE_ID,
    requirementDoc: path.join(h.projectRoot, REQUIREMENT_DOC),
  });
  return makeTestMeta({
    currentStage: "plan",
    pipelineId: PIPELINE_ID,
    requirementDoc: path.join(h.projectRoot, REQUIREMENT_DOC),
    // 235 D10: the fixture represents an operation that WAS dispatched by
    // `handleFail` / `handleUpdateReady`, and from this phase on every such
    // dispatch writes the granted-write ledger reset (+ the code-deny git
    // baseline) in the SAME strict commit. Without them the evidence chain
    // correctly refuses to certify — the fixture would be modelling a legacy
    // in-flight operation, not a dispatched one.
    designReviewScopedWrites: {
      operationId: UPDATE_OP_ID,
      pipelineId: PIPELINE_ID,
      paths: [],
      recordedAt: Date.now(),
      updatedAt: Date.now(),
    },
    designReview: {
      ...base,
      phase: "paused",
      pauseReason: "no-change",
      reportDoc: h.reviewDoc,
      // Sampled over the SAME stage the verifier enforces (DR-2-5).
      codeDenyBaseline: {
        capturedAt: Date.now(),
        paths: [],
        codeDeny: resolveStageCodeDeny(h.config, "plan"),
      },
      // The preparation-time section-hash baseline the update was DISPATCHED
      // with (`coordinator.ts:1495`). Without it the standalone receipt is
      // judged through the legacy aggregate path
      // (`design-review-update-verifier.ts:383-392`) and the per-issue
      // `### Changes Made` binding is never evaluated.
      updateBaselineSectionHashes: computeSectionHashes(h.baselinePlanContent),
      operation: updateOperation(),
      reviewInputReceipt: {
        reviewIdentity: {
          pipelineId: PIPELINE_ID,
          planDoc: h.planDoc,
          authorizationId: base.authorizationId,
          round: 1,
          kind: "review",
          operationId: REVIEW_OP_ID,
          stageVisitId: 1,
        },
        reportDoc: h.reviewDoc,
        reportHash: computeHash(fs.readFileSync(h.reviewDoc, "utf-8")),
        inputPlanHash: h.baselinePlanHash,
        issueIds: ["DR-1-1"],
      },
      ...overrides,
    } as DesignReviewState,
    loopCycleCount: 0,
    ...(opts.run !== undefined ? { stageExecutorRun: opts.run } : {}),
  });
}

/**
 * Attach the standalone receipt descriptor the operation was dispatched with —
 * the write domain and the validator both narrow it from PERSISTED state.
 *
 * The descriptor is pinned at DISPATCH time, so the baseline digest is computed
 * from the plan bytes as they were then (`baselinePlanContent`), not from
 * whatever the plan holds now.
 */
function withUpdateArtifact(h: Harness, meta: SessionMeta): SessionMeta {
  const dr = meta.designReview!;
  const receiptDoc = deriveStandaloneReceiptPath(h.planDoc, 1, UPDATE_OP_ID)!;
  return {
    ...meta,
    designReview: {
      ...dr,
      operation: {
        ...dr.operation!,
        updateArtifact: {
          format: "standalone-v1",
          receiptDoc,
          baselineSectionsHash: computeBaselineSectionsHash(
            extractLegacyUpdateSections(h.baselinePlanContent),
          ),
        },
      },
    },
  };
}

function coordinatorCtx(
  h: Harness,
  session: ReturnType<typeof makeStrictSession>,
): CoordinatorContext {
  return {
    config: h.config,
    session,
    ui: { notify: () => {} },
    pi: { sendUserMessage: () => {} },
    // The counting exec is always injected: it only reaches the shell when the
    // harness installed a verify contract, where it is the run counter.
    // 235 D10: it now ALSO serves the code-deny git crosscheck, so the counter
    // is keyed on the probe command itself (one `requiredCommands` call per
    // verification run) instead of raw execFn invocations.
    verificationOptions: {
      execFn: async (cmd, args, cwd) => {
        void args;
        void cwd;
        if (cmd === "self-heal-probe") h.verificationRuns.count += 1;
        return { stdout: "", stderr: "", code: 0 };
      },
    },
    spawnOverride: async () => ({
      spawned: true,
      fallback: false,
      deferred: false,
      agentId: "agent-review-round-2",
      dispatchOutcome: "spawned_id" as const,
    }),
  };
}

/** A bound, RUNNING executor for the current update operation (D1 evidence). */
function runningRun(): StageExecutorRun {
  return {
    binding: {
      runId: "run-self-heal-1",
      pipelineId: PIPELINE_ID,
      ownerSessionFile: "/tmp/owner-235-self-heal.jsonl",
      stage: "plan",
      stageVisitId: 1,
      operationId: UPDATE_OP_ID,
      agentId: "agent-update-1",
    },
    status: "running",
    recovery: "none",
    consecutiveFailures: 0,
    terminalConsumed: false,
  };
}

let harness: Harness | undefined;

beforeEach(() => {
  // Throttles are process-local: a previous case must never supply this case's
  // window, or the "exactly one audit line" assertions would read vacuously.
  __resetMemoryThrottle();
  harness = undefined;
});

afterEach(() => {
  harness?.cleanup();
  harness = undefined;
});

// ─── 1. the predicate + the reopened write domain ────────────────────────────

describe("235 Phase 5: the paused(no-change) update write domain", () => {
  it("a paused no-change update may edit the plan", () => {
    harness = makeHarness();
    const h = harness;
    const meta = withUpdateArtifact(h, pausedNoChangeMeta(h));

    const policy = resolveDesignReviewWritePolicy(meta, h.config);
    // The grant is the SAME scoped domain the live update had — plan plus the
    // pinned standalone receipt — never a separately invented whitelist.
    expect(policy.mode).toBe("scoped");
    expect(policy.reason).toBe("paused:no-change");
    expect(policy.deliverable?.planDoc).toBe(path.resolve(h.planDoc));
    expect(policy.deliverable?.receiptDoc).toBe(
      path.resolve(deriveStandaloneReceiptPath(h.planDoc, 1, UPDATE_OP_ID)!),
    );
    // Copy: the SHARED next-step sentence (I1 — one string, two channels; the
    // `paused:no_actual_change` pending channel renders the same constant).
    const scope = describeWriteScope(policy);
    expect(scope).toContain(PAUSED_NO_CHANGE_NEXT_STEP);
    // It is a domain, not a whitelist: the deliverable line is identity only.
    expect(scope).toContain("deliverables (identity, not a whitelist)");
  });

  it("the predicate never fires outside paused + update + no-change", () => {
    harness = makeHarness();
    const h = harness;
    // Live phase: this is handleUpdateRunning's territory, not the self-heal.
    const live = pausedNoChangeMeta(h, { phase: "update_running", pauseReason: undefined });
    expect(isPausedUpdateRevivable(live.designReview!)).toBe(false);

    // Every OTHER pause reason keeps the fail-closed domain: the loop could not
    // trust what it read, so a revision must never mask the real fault.
    for (const reason of ["drift", "update-invalid", "executor-failed", "unknown-dispatch"] as const) {
      const meta = pausedNoChangeMeta(h, { pauseReason: reason });
      expect(isPausedUpdateRevivable(meta.designReview!)).toBe(false);
      expect(resolveDesignReviewWritePolicy(meta, h.config).mode).toBe("readonly");
    }

    // A bound REVIEW has its own, older release — never this one.
    const reviewOp = pausedNoChangeMeta(h, {
      operation: updateOperation({ kind: "review", operationId: REVIEW_OP_ID }),
    });
    expect(isPausedUpdateRevivable(reviewOp.designReview!)).toBe(false);
  });

  it("a decision-anchor pause still freezes the update", () => {
    // I2: the owner is reading exactly the content a pending decision hashes
    // against, so no self-heal may move it — even for an update operation.
    harness = makeHarness();
    const h = harness;
    const meta = withUpdateArtifact(h, pausedNoChangeMeta(h, { pauseReason: "decision-pending" }));

    expect(isPausedUpdateRevivable(meta.designReview!)).toBe(false);
    const policy = resolveDesignReviewWritePolicy(meta, h.config);
    expect(policy.mode).toBe("readonly");
    expect(policy.reason).toBe("paused:decision-pending");
    // The freeze copy must NOT advertise the self-heal reassurance.
    expect(describeWriteScope(policy)).not.toContain(PAUSED_NO_CHANGE_NEXT_STEP);
  });
});

// ─── 2. the settle-time re-verification ─────────────────────────────────────

describe("235 Phase 5: the next settle re-verifies the SAME operation", () => {
  it("an unchanged settle stays paused without a new commit", async () => {
    // `countVerifications` gives the "verification really re-ran" claim a
    // deterministic witness: one `execFn` call per `runVerification`.
    harness = makeHarness({ countVerifications: true });
    const h = harness;
    const session = makeStrictSession(withUpdateArtifact(h, pausedNoChangeMeta(h)));
    const ctx = coordinatorCtx(h, session);
    const commitsBefore = auditLines(h.projectRoot, "design_review_commit").length;
    expect(h.verificationRuns.count).toBe(0);

    // Three consecutive settles: the verification re-runs EACH time (that is
    // what makes the loop self-healing), while the audit line is throttled on
    // round + operationId.
    for (let i = 0; i < 3; i++) {
      const r = await coordinateDesignReview(ctx, session.getMeta()!, "settle");
      expect(r.status).toBe("handled");
      expect(r.status === "handled" && r.action).toBe("pending");
      if (r.status === "handled" && r.action === "pending") {
        expect(r.reason).toBe("paused:no_actual_change");
      }
    }
    // ...and it ran three times, once per settle.
    expect(h.verificationRuns.count).toBe(3);

    const after = session.getMeta()!.designReview!;
    // Idempotent: still the SAME pause, round and operation.
    expect(after.phase).toBe("paused");
    expect(after.pauseReason).toBe("no-change");
    expect(after.round).toBe(1);
    expect(after.operation?.operationId).toBe(UPDATE_OP_ID);

    // Exactly ONE self-heal audit for the whole operation although three
    // verifications ran — throttle key = round + operationId.
    const selfHealAudits = pipelineAuditLines(h.projectRoot, "design_review_paused_self_heal_reverify");
    expect(selfHealAudits).toHaveLength(1);
    // ...and it is readable NEXT TO its D1 siblings (same pipeline directory),
    // not orphaned in `system/log`.
    expect(selfHealAudits[0]).toContain(`pipelineId=${PIPELINE_ID}`);
    expect(auditLines(h.projectRoot, "design_review_paused_self_heal_reverify")).toHaveLength(1);

    // And no NEW strict commit: restating the same pause must not touch the
    // store (compared against the pre-settle count, so fixture commits that
    // legitimately happened earlier never mask a regression).
    expect(auditLines(h.projectRoot, "design_review_commit")).toHaveLength(commitsBefore);

    // The throttled audit is the ONLY mutation signal: no second pause audit
    // and no re-pause line on the repeat settles either.
    expect(auditLines(h.projectRoot, "paused_no_change")).toHaveLength(0);
    expect(auditLines(h.projectRoot, "update_no_change")).toHaveLength(1);
  });

  it("the next settle consumes the changed plan into review_running", async () => {
    harness = makeHarness({ countVerifications: true });
    const h = harness;
    // The model persisted the revision (in the domain the previous case proved
    // open) plus the standalone receipt the update contract requires.
    fs.writeFileSync(
      h.planDoc,
      ["# Plan", "", "## Phase 1 — design", "", "revised design content", ""].join("\n"),
      "utf-8",
    );
    const receiptDoc = deriveStandaloneReceiptPath(h.planDoc, 1, UPDATE_OP_ID)!;
    fs.writeFileSync(
      receiptDoc,
      standaloneReceiptContent({
        pipelineId: PIPELINE_ID,
        planDoc: h.planDoc,
        reviewOperationId: REVIEW_OP_ID,
        reportDoc: h.reviewDoc,
        round: 1,
        updateOperationId: UPDATE_OP_ID,
        baselinePlanHash: h.baselinePlanHash,
        dispositions: [
          {
            issueId: "DR-1-1",
            text: "Missing error handling",
            disposition: "fixed",
            justification: "added the error handling section",
          },
        ],
        changesMade: ["- DR-1-1: Phase 1 — added the error handling section."],
      }),
      "utf-8",
    );

    const session = makeStrictSession(withUpdateArtifact(h, pausedNoChangeMeta(h)));
    const ctx = coordinatorCtx(h, session);

    const r = await coordinateDesignReview(ctx, session.getMeta()!, "settle");
    expect(r.status).toBe("handled");
    expect(r.status === "handled" && "routed" === r.action).toBe(true);
    // The revision really was VERIFIED, not merely advanced: one verification
    // run, and the mechanical scope check accepted the per-issue binding (a
    // `scope_violation` / `declared_but_unchanged` would have returned
    // `verify_failed` instead of routing).
    expect(h.verificationRuns.count).toBe(1);
    expect(auditLines(h.projectRoot, "scope_violation")).toHaveLength(0);
    expect(auditLines(h.projectRoot, "update_receipt_legacy_binding")).toHaveLength(0);

    const after = session.getMeta()!;
    const dr = after.designReview!;
    // Consumed into the NEXT review round: phase advanced, round +1, and the
    // consumed update operation was replaced by a fresh review operation.
    expect(dr.phase).toBe("review_running");
    expect(dr.round).toBe(2);
    expect(dr.operation?.kind).toBe("review");
    expect(dr.operation?.operationId).not.toBe(UPDATE_OP_ID);
    expect(dr.pauseReason).toBeUndefined();
    expect(after.currentStage).toBe("design-review");
    // The self-heal audit fires once on the way through, and the round
    // transition is recorded by the ONE shared consumption path.
    expect(auditLines(h.projectRoot, "design_review_paused_self_heal_reverify")).toHaveLength(1);
    expect(auditLines(h.projectRoot, "update_complete_rerun")).toHaveLength(1);
  });

  it("a live executor defers instead of re-verifying", async () => {
    // D1 composes with D2: a LIVE bound executor is in-flight work, so the
    // self-heal must NOT judge its bytes yet. Defer, change nothing, audit it.
    harness = makeHarness();
    const h = harness;
    const session = makeStrictSession(
      withUpdateArtifact(
        h,
        pausedNoChangeMeta(
          h,
          { operation: updateOperation({ dispatchState: "dispatched" }) },
          { run: runningRun() },
        ),
      ),
    );
    const ctx = coordinatorCtx(h, session);

    const r = await coordinateDesignReview(ctx, session.getMeta()!, "settle");
    expect(r.status).toBe("handled");
    expect(r.status === "handled" && r.action).toBe("pending");
    if (r.status === "handled" && r.action === "pending") {
      expect(r.reason).toBe("design_review_operation_live");
    }

    // NOTHING consumed, NOTHING re-verified, NOTHING re-paused.
    const after = session.getMeta()!.designReview!;
    expect(after.phase).toBe("paused");
    expect(after.pauseReason).toBe("no-change");
    expect(after.round).toBe(1);
    expect(auditLines(h.projectRoot, "design_review_settle_deferred_operation_live")).toHaveLength(1);
    expect(auditLines(h.projectRoot, "design_review_paused_self_heal_reverify")).toHaveLength(0);
  });
});