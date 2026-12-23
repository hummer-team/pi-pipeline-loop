/**
 * 262 Phase 2 (Q2-B): the completion-gate ④ redirect sink in
 * `autoAdvanceAfterVerify` — family ① consumers (settle ×2 / confirm_approve /
 * deferred_advance ×2) delegate to the ONE sink; the audit entry is attributed
 * per consumer and each entry routes exactly once. A refused route or a
 * non-④ / non-review failure keeps the old outcome (no `redirectedToFix`).
 *
 * DR-1-1: `routeConfirmReject` writes a second entry-less
 * `completion_gate_fix_redirect` audit line with the custom audit event, so
 * entry assertions filter by `entry` (safe-override capture) and the single
 * commit is counted on the audit file.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { tmpdir } from "node:os";
import type { PipelineConfig, PipelineStage, SessionMeta } from "../../types";
import {
  makeTestConfig,
  makeTestMeta,
  createMockCtx,
  seedCompletionEvidence,
  seedReviewPassEvidence,
  auditLogFileFor,
} from "../helpers";
import { initAuditLog, __setSafeWriteAuditLogOverride } from "../../utils/auditLog";
import { createAgentSettled } from "../../core/agent-settled";
import { maybeHandleConfirmGate } from "../../core/stage-advancer";
import { autoAdvanceAfterVerify } from "../../core/verify-advance";
import { retryDeferredAdvance } from "../../core/deferred-advance";
import { createPipelineUI } from "../../core/pipeline-ui";

interface AuditRow {
  event: string;
  message?: Record<string, string | boolean>;
}
let safeAudits: AuditRow[] = [];
let roots: string[] = [];

const PASS_RESULT = { structuredResult: { failures: [] }, ruleMissing: [], verifyResult: null };

// Verdict anchors + a passing rule (the harness's REVIEW_VERDICT_SPEC carries a
// `{reviewDir}` placeholder that the verifier does not expand).
const PASS_VERIFY_SPEC = [
  "---",
  "rules:",
  '  path: "docs/review/Code_Review_*.md"',
  "  groups:",
  "    - name: conclusion",
  "      ruleMode: and",
  "      rules:",
  "        - type: fileContentPattern",
  "          runtime: verdict",
  "          patterns:",
  '            - "结论\\\\s*[:：]\\\\s*[*_]{0,2}(不通过|通过)[*_]{0,2}"',
  "---",
  "验证结论。",
].join("\n");

// Same anchors, plus one invalid `mode:` value so the config diagnosis rejects
// the file while the verdict anchors still load (the verify_config_skip channel).
const SKIP_VERIFY_SPEC = PASS_VERIFY_SPEC.replace("  path:", "  mode: or\n  path:");

beforeEach(() => {
  safeAudits = [];
  roots = [];
  __setSafeWriteAuditLogOverride(async (event, message) => {
    safeAudits.push({ event, ...(message !== undefined ? { message } : {}) });
  });
});

afterEach(async () => {
  __setSafeWriteAuditLogOverride(null);
  while (roots.length > 0) {
    await fs.rm(roots.pop()!, { recursive: true, force: true });
  }
});

function entryRows(entry: string): AuditRow[] {
  return safeAudits.filter(
    (r) => r.event === "completion_gate_fix_redirect" && r.message?.entry === entry,
  );
}

function countEvents(content: string, event: string): number {
  const re = new RegExp(`\\] ${event} \\|`);
  return content.split("\n").filter((line) => re.test(line)).length;
}

function reviewConfig(root: string, opts?: { manual?: boolean }): PipelineConfig {
  const base = makeTestConfig({ projectRoot: root });
  const reviewStage = {
    ...base.stages.review,
    nextStage: "completed" as PipelineStage,
    verify: { require: true, mode: "hook" as const },
    ...(opts?.manual
      ? { confirm: { mode: "manual" as const }, allowedWritePaths: ["docs/"] }
      : {}),
  };
  return { ...base, stages: { ...base.stages, review: reviewStage as typeof base.stages.review } };
}

interface Env {
  root: string;
  config: PipelineConfig;
  meta: SessionMeta;
  ctx: ReturnType<typeof createMockCtx>;
}

/**
 * A review pipeline ONE ④ away from `completed`: the harness seeds a valid fix
 * summary with NO commit ids, the review PASS report of this round and the
 * verdict anchors. `configSkip` writes a verify.md that fails the config
 * diagnosis so runVerification takes the config-error skip channel.
 */
async function makeReviewEnv(opts?: {
  manual?: boolean;
  configSkip?: boolean;
  pipelineId?: string;
}): Promise<Env> {
  const root = await fs.mkdtemp(path.join(tmpdir(), "pi-262-sink-"));
  roots.push(root);
  const config = reviewConfig(root, { ...(opts?.manual ? { manual: true } : {}) });
  await initAuditLog(config);
  const meta = makeTestMeta({
    currentStage: "review",
    pipelineId: opts?.pipelineId ?? "pipe-262-sink",
    requirementDoc: "docs/design/262_Feat.md",
    stageStartTime: Date.now(),
    stageVisitOrder: ["plan", "review", "fix"],
  });
  await seedCompletionEvidence(config, meta);
  const verifySpecPath = path.join(root, ".pi", "references", "review_spec", "verify.md");
  await fs.writeFile(verifySpecPath, opts?.configSkip ? SKIP_VERIFY_SPEC : PASS_VERIFY_SPEC, "utf-8");
  const ctx = createMockCtx(meta, {
    pi: { sendUserMessage: () => {} },
    ...(opts?.manual ? { selectReturn: "Approve & Complete" } : {}),
  });
  (ctx as unknown as { config?: PipelineConfig }).config = config;
  return { root, config, meta, ctx };
}

async function auditFile(root: string): Promise<string> {
  return fs.readFile(auditLogFileFor(path.join(root, ".pi", "audit")), "utf-8");
}

async function driveDeferredRetry(env: Env): Promise<boolean> {
  const record = {
    fromStage: "review" as const,
    stageStartTime: env.meta.stageStartTime,
    entry: "apply_verify_pass",
    basis: "probe_live",
    at: Date.now(),
  };
  env.meta.deferredAdvance = record;
  return retryDeferredAdvance({
    config: env.config,
    ctx: env.ctx as never,
    record,
    ui: createPipelineUI(env.config),
  });
}

describe("262 Phase 2: settle ×2 route through the sink (entry=settle)", () => {
  it("rulePassed channel: one entry=settle audit, one review→fix commit, no review_auto_route_fix", async () => {
    const env = await makeReviewEnv();

    await createAgentSettled(env.config).handler(env.ctx as never);

    expect(env.meta.currentStage).toBe("fix");
    expect(env.meta.previousStage).toBe("review");
    expect(entryRows("settle")).toHaveLength(1);
    const content = await auditFile(env.root);
    expect(countEvents(content, "completion_gate_fix_redirect")).toBe(1);
    expect(content).not.toContain("review_auto_route_fix");
  });

  it("verify_config_skip channel: one entry=settle audit, one review→fix commit, no review_auto_route_fix", async () => {
    const env = await makeReviewEnv({ configSkip: true });

    await createAgentSettled(env.config).handler(env.ctx as never);

    expect(env.meta.currentStage).toBe("fix");
    expect(env.meta.previousStage).toBe("review");
    expect(entryRows("settle")).toHaveLength(1);
    const content = await auditFile(env.root);
    expect(countEvents(content, "completion_gate_fix_redirect")).toBe(1);
    expect(content).not.toContain("review_auto_route_fix");
  });
});

describe("262 Phase 2: confirm_approve routes through the sink once", () => {
  it("Approve with ④ blocked → entry=confirm_approve, one route commit, no dual routing", async () => {
    const env = await makeReviewEnv({ manual: true });

    const result = await maybeHandleConfirmGate(
      env.config,
      env.ctx,
      env.meta,
      { notify: () => {}, transition: () => {} },
      { mode: "manual" },
    );

    expect(result).toEqual({ result: "handled", action: "routed", toStage: "fix" });
    expect(env.meta.currentStage).toBe("fix");
    expect(env.meta.previousStage).toBe("review");
    expect(entryRows("confirm_approve")).toHaveLength(1);
    const content = await auditFile(env.root);
    expect(countEvents(content, "completion_gate_fix_redirect")).toBe(1);
  });
});

describe("262 Phase 2: deferred_advance ×2 route through the sink", () => {
  it("rulePassed channel: entry=deferred_advance and retry reports the gate handled (true)", async () => {
    const env = await makeReviewEnv();

    const ok = await driveDeferredRetry(env);

    expect(ok).toBe(true);
    expect(env.meta.currentStage).toBe("fix");
    expect(entryRows("deferred_advance")).toHaveLength(1);
    const content = await auditFile(env.root);
    expect(countEvents(content, "completion_gate_fix_redirect")).toBe(1);
  });

  it("verify_config_skip channel: entry=deferred_advance and retry reports the gate handled (true)", async () => {
    const env = await makeReviewEnv({ configSkip: true });

    const ok = await driveDeferredRetry(env);

    expect(ok).toBe(true);
    expect(env.meta.currentStage).toBe("fix");
    expect(entryRows("deferred_advance")).toHaveLength(1);
    const content = await auditFile(env.root);
    expect(countEvents(content, "completion_gate_fix_redirect")).toBe(1);
  });
});

describe("262 Phase 2: a refused route keeps the old outcome (no redirectedToFix)", () => {
  function armRecheckBarrier(meta: SessionMeta): void {
    meta.designReviewRecheck = {
      pipelineId: meta.pipelineId,
      planDoc: "docs/design/262_Feat_Plan.md",
    };
  }

  it("autoAdvanceAfterVerify: blocked release carries no flag", async () => {
    const env = await makeReviewEnv();
    armRecheckBarrier(env.meta);

    const outcome = await autoAdvanceAfterVerify(
      env.config,
      env.ctx as never,
      env.meta,
      "review",
      "completed",
      PASS_RESULT,
      createPipelineUI(env.config),
      { caller: "auto_advance" },
    );

    expect(outcome.advanced).toBe(false);
    expect(outcome.redirectedToFix).toBeUndefined();
    expect(env.meta.currentStage).toBe("review");
  });

  it("confirm_approve: refused route returns pending with zero routing side effects", async () => {
    const env = await makeReviewEnv({ manual: true });
    armRecheckBarrier(env.meta);

    const result = await maybeHandleConfirmGate(
      env.config,
      env.ctx,
      env.meta,
      { notify: () => {}, transition: () => {} },
      { mode: "manual" },
    );

    expect(result).toEqual({ result: "handled", action: "pending" });
    expect(env.meta.currentStage).toBe("review");
  });

  it("deferred_advance: refused route returns false", async () => {
    const env = await makeReviewEnv();
    armRecheckBarrier(env.meta);

    const ok = await driveDeferredRetry(env);

    expect(ok).toBe(false);
    expect(env.meta.currentStage).toBe("review");
  });
});

describe("262 Phase 2: the sink never routes non-review / non-④ failures", () => {
  it("a non-④ gate failure (evidence ①) carries no redirect flag and audits nothing", async () => {
    const env = await makeReviewEnv();
    await seedReviewPassEvidence(env.config, env.meta, { verdict: "fail" });

    const outcome = await autoAdvanceAfterVerify(
      env.config,
      env.ctx as never,
      env.meta,
      "review",
      "completed",
      PASS_RESULT,
      createPipelineUI(env.config),
      { caller: "auto_advance" },
    );

    expect(outcome.advanced).toBe(false);
    expect(outcome.redirectedToFix).toBeUndefined();
    expect(outcome.blockReason).toBe("completion_gate_blocked");
    expect(outcome.completionGate).toBeUndefined();
    expect(env.meta.currentStage).toBe("review");
    expect(safeAudits.some((r) => r.event === "completion_gate_fix_redirect")).toBe(false);
  });

  it("a ④ failure from a non-review stage is not routed", async () => {
    const root = await fs.mkdtemp(path.join(tmpdir(), "pi-262-sink-nonreview-"));
    roots.push(root);
    const config = makeTestConfig({ projectRoot: root });
    await initAuditLog(config);
    const meta = makeTestMeta({
      currentStage: "develop",
      pipelineId: "pipe-262-nonreview",
      requirementDoc: "docs/design/262_Feat.md",
      stageStartTime: Date.now(),
      stageVisitOrder: ["plan", "develop", "fix"],
    });
    const ctx = createMockCtx(meta, { pi: { sendUserMessage: () => {} } });
    (ctx as unknown as { config?: PipelineConfig }).config = config;

    const outcome = await autoAdvanceAfterVerify(
      config,
      ctx as never,
      meta,
      "develop",
      "completed",
      PASS_RESULT,
      createPipelineUI(config),
      { caller: "auto_advance" },
    );

    expect(outcome.advanced).toBe(false);
    expect(outcome.redirectedToFix).toBeUndefined();
    expect(outcome.completionGate?.code).toBe("fix_commit_unproven");
    expect(meta.currentStage).toBe("develop");
    expect(safeAudits.some((r) => r.event === "completion_gate_fix_redirect")).toBe(false);
  });
});
