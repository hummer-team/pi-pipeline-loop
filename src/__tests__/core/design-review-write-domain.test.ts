/**
 * 235 Phase 2 (D9 + D8 design-review half): the enforced write DOMAIN replaces
 * the exact writable list, and the deliverable identity is only judged.
 *
 * Named acceptance cases (plan §Phase 2 验收):
 * - `an update may create docs/_pipeline_check_update_receipt.ts` (the field
 *   path replay — the guard does not block it)
 * - `an update may NOT write src/**`
 * - `a paused loop still refuses in-root writes` (I2)
 * - `an out-of-root target is judged by the outside-root channel, not by the
 *   scoped domain`
 * - `describeWriteScope names the domain, the code-deny source and the
 *   deliverable identity`
 * - `the ordinary scope line never starts with nothing`
 * - `an empty scoped domain still reports nothing so the conflict report stays
 *   accurate`
 * - `a scoped update prompt never claims that unlisted paths are read-only`
 *   (DR-2-4)
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import {
  describeWriteScope,
  describeWriteRefusal,
  isPathWithinWriteDomain,
  resolveDesignReviewWritePolicy,
  type DesignReviewWritePolicy,
} from "../../core/design-review/write-policy";
import { createMockCtx, makeTestConfig, makeTestMeta } from "../helpers";
import { createToolGuard } from "../../core/tool-guard";
import { createStandaloneUpdateArtifact } from "../../core/design-review/update-artifact";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DesignReviewState, PipelineConfig, SessionMeta } from "../../types";

let TMP: string;

beforeEach(() => {
  TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-235-dr-wd-")));
  fs.mkdirSync(path.join(TMP, "docs", "design"), { recursive: true });
  fs.mkdirSync(path.join(TMP, "src"), { recursive: true });
});

afterEach(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
});

const PLAN_DOC = () => path.join(TMP, "docs", "design", "235_Bug_Plan.md");
const RECEIPT_DOC = () =>
  path.join(TMP, "docs", "design", "Design_Review_Update_1_22222222-2222-4222-8222-222222222222_235_Bug_Design.md");

function config(): PipelineConfig {
  return makeTestConfig({ projectRoot: TMP });
}

function drMeta(
  stage: SessionMeta["currentStage"],
  state: Partial<DesignReviewState>,
): SessionMeta {
  const now = Date.now();
  return makeTestMeta({
    currentStage: stage,
    designReview: {
      phase: "update_running",
      round: 1,
      planDoc: PLAN_DOC(),
      authorizationId: "auth-235",
      ...state,
    } as DesignReviewState,
  });
}

function updateOp() {
  const artifact = createStandaloneUpdateArtifact(PLAN_DOC(), 1, "22222222-2222-4222-8222-222222222222", ["## Summary"])!;
  return {
    operationId: "22222222-2222-4222-8222-222222222222",
    kind: "update" as const,
    stageVisitId: Date.now(),
    attempt: 1,
    dispatchState: "dispatched" as const,
    agentId: "agent-235",
    inputHash: "h235",
    round: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    updateArtifact: artifact,
  };
}

describe("235 D9: the enforced write domain", () => {
  it("an update may create docs/_pipeline_check_update_receipt.ts", async () => {
    const cfg = config();
    const meta = drMeta("plan", { operation: updateOp() });
    const policy = resolveDesignReviewWritePolicy(meta, cfg);
    // The field replay: a plugin-check scratch file under docs/ is IN domain.
    const scratch = path.join(TMP, "docs", "_pipeline_check_update_receipt.ts");
    expect(isPathWithinWriteDomain(policy, TMP, scratch)).toEqual({ allowed: true });

    // Guard-level: the REAL write tool does not block it.
    const ctx = createMockCtx(meta);
    ctx.toolCall = { name: "write", arguments: { file_path: scratch, content: "check" } };
    const hook = createToolGuard(cfg);
    const res = await hook.handler(ctx as never);
    expect(res).toBeUndefined();
  });

  it("an update may NOT write src/**", async () => {
    const cfg = config();
    const meta = drMeta("plan", { operation: updateOp() });
    const policy = resolveDesignReviewWritePolicy(meta, cfg);
    const v = isPathWithinWriteDomain(policy, TMP, path.join(TMP, "src", "core", "app.ts"));
    expect(v.allowed).toBe(false);
    if (v.allowed) throw new Error("expected code_deny");
    expect(v.reason).toBe("code_deny");
    expect(v.hit).toBe("src/");

    const refusal = describeWriteRefusal(policy, {
      reason: "code_deny",
      hit: v.hit,
      nextStep: "write the deliverables",
    });
    // The copy names the configured source and the hit.
    expect(refusal).toContain("allowedReadOnlyPaths");
    expect(refusal).toContain("src/");
  });

  it("a paused loop still refuses in-root writes", () => {
    const cfg = config();
    const meta = drMeta("plan", {
      phase: "paused",
      pauseReason: "executor-failed",
      operation: updateOp(),
    });
    const policy = resolveDesignReviewWritePolicy(meta, cfg);
    expect(policy.mode).toBe("readonly");
    // I2: the fail-closed gate keeps every in-root write refused.
    expect(isPathWithinWriteDomain(policy, TMP, PLAN_DOC()).allowed).toBe(false);
    expect(isPathWithinWriteDomain(policy, TMP, path.join(TMP, "docs", "note.md")).allowed).toBe(false);
  });

  it("an out-of-root target is judged by the outside-root channel, not by the scoped domain", () => {
    const cfg = config();
    const meta = drMeta("plan", { operation: updateOp() });
    const policy = resolveDesignReviewWritePolicy(meta, cfg);
    const v = isPathWithinWriteDomain(policy, TMP, "/tmp/x.ts");
    expect(v.allowed).toBe(false);
    expect(v.allowed === false && v.reason).toBe("outside_root");
  });
});

describe("235 D9: describeWriteScope / refusal copy", () => {
  it("describeWriteScope names the domain, the code-deny source and the deliverable identity", () => {
    const cfg = config();
    const meta = drMeta("plan", { operation: updateOp() });
    const policy = resolveDesignReviewWritePolicy(meta, cfg);
    const scope = describeWriteScope(policy);
    expect(scope).toContain("the project EXCEPT the code write-deny paths (allowedReadOnlyPaths: src/, scripts/)");
    expect(scope).toContain("plus the allowed outside roots for scratch files (protect.allowOutsideRoot)");
    expect(scope).toContain("deliverables (identity, not a whitelist)");
    expect(scope).toContain(`plan ${PLAN_DOC()}`);
    expect(scope).toContain(`receipt ${RECEIPT_DOC()}`);
  });

  it("the ordinary scope line never starts with nothing", () => {
    const cfg = config();
    const ordinary = resolveDesignReviewWritePolicy(makeTestMeta({ designReview: undefined }), cfg);
    expect(describeWriteScope(ordinary)).not.toMatch(/^nothing/);
    expect(describeWriteScope(ordinary)).toContain("normal write scope");
    // finishedRelease keeps its own non-nothing line too
    const now = Date.now();
    const finished = drMeta("develop", {
      phase: "finished",
      operation: {
        operationId: "op-f",
        kind: "develop-handoff",
        stageVisitId: now,
        attempt: 1,
        dispatchState: "completed" as never,
        dispatchEvidence: "trusted_id",
        agentId: "agent-f",
        round: 1,
        createdAt: now,
        updatedAt: now,
      },
    });
    const policy = resolveDesignReviewWritePolicy(finished, cfg);
    expect(policy.mode).toBe("ordinary");
    expect(policy.finishedRelease).toBe(true);
    const scope = describeWriteScope(policy);
    expect(scope.startsWith("nothing")).toBe(false);
    expect(scope).toContain("normal write scope");
  });

  it("an empty scoped domain still reports nothing so the conflict report stays accurate", () => {
    const cfg = config();
    // handoff: scoped with an empty writable list
    const now = Date.now();
    const meta = drMeta("design-review", {
      phase: "pass_ready",
      operation: {
        operationId: "op-h",
        kind: "develop-handoff",
        stageVisitId: now,
        attempt: 1,
        dispatchState: "dispatched" as never,
        agentId: "agent-h",
        round: 1,
        createdAt: now,
        updatedAt: now,
      },
    });
    const policy = resolveDesignReviewWritePolicy(meta, cfg);
    expect(policy.mode).toBe("scoped");
    expect(policy.writable.length).toBe(0);
    expect(describeWriteScope(policy).startsWith("nothing")).toBe(true);
    // and the domain stays fail-closed
    expect(isPathWithinWriteDomain(policy, TMP, PLAN_DOC()).allowed).toBe(false);
  });
});

describe("235 DR-2-4: the scoped update prompt never claims unlisted paths are read-only", () => {
  it("a scoped update prompt never claims that unlisted paths are read-only", async () => {
    const { createPromptInjector } = await import("../../core/prompt-injector");
    const cfg = config();
    const meta = drMeta("plan", { operation: updateOp() });
    const hook = createPromptInjector(cfg);
    const ctx = createMockCtx(meta);
    const result = (await hook.handler(ctx as never)) as { systemPrompt?: string } | undefined;
    const prompt = result?.systemPrompt ?? "";
    // The pre-235 opposite promise is GONE.
    expect(prompt).not.toContain("Everything NOT listed above is read-only");
    // The identity + domain wording is present, sourced from the policy.
    expect(prompt).toContain("an IDENTITY, not your write limit");
    expect(prompt).toContain("allowedReadOnlyPaths: src/, scripts/");
    expect(prompt).toContain("Deliverables are the plan/report/receipt paths above");
  });
});
