/**
 * 267 Phase 3: environmental-only branch dispatch for user-deferred quality
 * gate failures (QUALITY_DEFER_GUIDANCE + quality_deferred_wake) while pure
 * environmental and mixed failure sets keep the existing env guidance.
 */
import { describe, it, expect, beforeAll } from "bun:test";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyVerifyFail } from "../../core/verify-advance";
import { QUALITY_DEFER_GUIDANCE } from "../../core/quality/defer-guidance";
import { initAuditLog } from "../../utils/auditLog";
import { makeTestConfig, makeTestMeta, auditLogFileFor } from "../helpers";
import type { PipelineConfig, SessionMeta } from "../../types";

const TMP = join(tmpdir(), "pi-267-quality-defer-" + Date.now());

function createCtx(meta: SessionMeta) {
  const notifications: string[] = [];
  const wakes: string[] = [];
  const config = makeTestConfig({ maxVerifyAttempts: 5 });
  return {
    session: {
      getMeta: () => meta,
      updateMeta: (patch: Partial<SessionMeta>) => {
        Object.assign(meta, patch);
        return meta;
      },
    },
    ui: { notify: (msg: string) => notifications.push(msg) },
    pi: {
      sendUserMessage: (msg: string) => {
        wakes.push(msg);
      },
    },
    config,
    notifications,
    wakes,
  };
}

async function readAudit(pipelineId: string): Promise<string> {
  try {
    return await readFile(auditLogFileFor(join(TMP, ".pi", "audit"), pipelineId), "utf-8");
  } catch {
    return "";
  }
}

function makeFailure(failures: Array<{ ruleType: string; detail: string; nonCountable?: boolean }>) {
  return {
    structuredResult: { failures },
    ruleMissing: [],
    verifyResult: null,
  };
}

beforeAll(async () => {
  await mkdir(TMP, { recursive: true });
  await initAuditLog(makeTestConfig({ projectRoot: TMP }));
});

describe("applyVerifyFail — quality defer guidance dispatch", () => {
  it("uses QUALITY_DEFER_GUIDANCE and quality_deferred_wake for quality-only defer failures", async () => {
    const meta = makeTestMeta({
      pipelineId: "pipe-267-defer-quality",
      currentStage: "develop",
      verifyAttempts: 0,
      violations: [],
    });
    const ctx = createCtx(meta);
    const result = await applyVerifyFail(
      ctx as never,
      meta,
      "develop",
      makeFailure([
        {
          ruleType: "quality",
          detail: "quality gate deferred by user; re-decide on next settle",
          nonCountable: true,
        },
      ]) as never,
      "rule",
      undefined,
      ctx.config as PipelineConfig,
    );
    expect(result.passed).toBe(false);
    expect(meta.verifyAttempts ?? 0).toBe(0);
    expect(result.message).toBe(QUALITY_DEFER_GUIDANCE);
    expect(ctx.wakes[0]).toBe(QUALITY_DEFER_GUIDANCE);
    const audit = await readAudit("pipe-267-defer-quality");
    expect(audit).toContain("quality_deferred_wake");
    expect(audit).not.toContain("auto_verify_env_blocked");
    expect(result.message).not.toContain("Fix the environment");
  });

  it("keeps the environmental guidance and auto_verify_env_blocked for pure env failures", async () => {
    const meta = makeTestMeta({
      pipelineId: "pipe-267-defer-env",
      currentStage: "develop",
      verifyAttempts: 0,
      violations: [],
    });
    const ctx = createCtx(meta);
    const result = await applyVerifyFail(
      ctx as never,
      meta,
      "develop",
      makeFailure([
        { ruleType: "requiredGit", detail: "dirty managed tree", nonCountable: true },
      ]) as never,
      "rule",
      undefined,
      ctx.config as PipelineConfig,
    );
    expect(result.message).toContain("Verification blocked by environmental conditions only");
    const audit = await readAudit("pipe-267-defer-env");
    expect(audit).toContain("auto_verify_env_blocked");
    expect(audit).not.toContain("quality_deferred_wake");
    expect(meta.verifyAttempts ?? 0).toBe(0);
  });

  it("keeps the environmental guidance for mixed quality + env failure sets", async () => {
    const meta = makeTestMeta({
      pipelineId: "pipe-267-defer-mixed",
      currentStage: "develop",
      verifyAttempts: 0,
      violations: [],
    });
    const ctx = createCtx(meta);
    const result = await applyVerifyFail(
      ctx as never,
      meta,
      "develop",
      makeFailure([
        {
          ruleType: "quality",
          detail: "quality gate deferred by user; re-decide on next settle",
          nonCountable: true,
        },
        { ruleType: "requiredGit", detail: "dirty managed tree", nonCountable: true },
      ]) as never,
      "rule",
      undefined,
      ctx.config as PipelineConfig,
    );
    expect(result.message).toContain("Verification blocked by environmental conditions only");
    const audit = await readAudit("pipe-267-defer-mixed");
    expect(audit).toContain("auto_verify_env_blocked");
    expect(audit).not.toContain("quality_deferred_wake");
    expect(meta.verifyAttempts ?? 0).toBe(0);
  });
});
