import { describe, it, expect, beforeAll } from "bun:test";
import { applyVerifyPass, applyVerifyFail, isConfigError, autoAdvanceAfterVerify } from "../../core/verify-advance";
import { consumePendingSpawns } from "../../utils/subagent-rpc";
import { seedCompletionEvidence, makeTestConfig, makeTestMeta, createMockCtx, deployDispatchAssets } from "../helpers";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { initAuditLog, getDateAuditFileName, __resetAuditDirPath } from "../../utils/auditLog";
import type { PipelineConfig, SessionMeta, PipelineStage } from "../../types";
import { createPipelineUI, STAGE_STATUS_KEY } from "../../core/pipeline-ui";
import { auditLogFileFor } from "../helpers";

const TMP = join(tmpdir(), "pi-verify-advance-test-" + Date.now());

function createCtx(meta: SessionMeta, configOverride?: PipelineConfig) {
  const updates: SessionMeta[] = [];
  const notifications: string[] = [];
  const statusCalls: { key: string; text: string }[] = [];
  const config = configOverride ?? makeTestConfig(); // output.pipelineStage: true
  const pipelineUI = createPipelineUI(config);
  return {
    session: {
      getMeta: () => meta,
      updateMeta: (m: SessionMeta) => {
        // Merge with current meta to match real session-state behavior
        const merged = { ...meta, ...m } as SessionMeta;
        updates.push(merged);
        Object.assign(meta, merged);
        return merged;
      },
      setModel: async (_model: string) => {},
    },
    ui: {
      notify: (msg: string) => {
        notifications.push(msg);
      },
      setStatus: (key: string, text: string) => {
        statusCalls.push({ key, text });
      },
    },
    pipelineUI,
    // 227 Phase 5: `VerifyAdvanceCtx.config` is a REQUIRED member (the
    // completion gate reads the project root / docs dirs from it).
    config,
    updates,
    notifications,
    statusCalls,
  };
}

beforeAll(async () => {
  await mkdir(TMP, { recursive: true });
  await initAuditLog(makeTestConfig({ projectRoot: TMP }));
});

describe("applyVerifyPass", () => {
  // A: pass + nextStage non-null → advance + audit method correct
  it("advances to nextStage and writes audit with correct method", async () => {
    const meta = makeTestMeta({ currentStage: "develop" });
    const ctx = createCtx(meta);

    const sharedResult = {
      structuredResult: { failures: [] },
      ruleMissing: [],
      verifyResult: { structured: { passed: true }, llm: null, overallPassed: true },
    };

    const result = await applyVerifyPass(
      ctx as any,
      meta,
      "develop",
      "review" as PipelineStage,
      sharedResult,
      { method: "tool", handleTerminal: true, returnResult: true, ui: ctx.pipelineUI },
    );

    // Should have advanced
    const lastUpdate = ctx.updates[ctx.updates.length - 1];
    expect(lastUpdate.currentStage).toBe("review");
    expect(lastUpdate.previousStage).toBe("develop");
    expect(lastUpdate.loopCount).toBe(0);
    expect(lastUpdate.currentStepIndex).toBe(0);
    expect(lastUpdate.verifyFailures).toEqual([]);

    // Should have TUI transition output (gated by output.pipelineStage)
    // transition(ctx, from, to) formats the "to" stage: [ {pipelineId} • {to} -> {nextStage} ]
    // NEXT_STAGE_GRAY=true wraps the arrow in ANSI gray codes
    const grayOpen = "\x1b[90m";
    const grayClose = "\x1b[0m";
    expect(ctx.notifications).toContain(`[ pipe-test-001 • review ${grayOpen}-> fix${grayClose} ]`);
    expect(ctx.statusCalls).toContainEqual({ key: STAGE_STATUS_KEY, text: `[ pipe-test-001 • review ${grayOpen}-> fix${grayClose} ]` });

    // Should have audit log
    const logPath = auditLogFileFor(join(TMP, ".pi", "audit"));
    const logContent = await readFile(logPath, "utf-8");
    expect(logContent).toContain("auto_verify_pass");
    expect(logContent).toContain("method=tool");

    // Should return structured result
    expect(result).toBeDefined();
    expect(result!.success).toBe(true);
    expect(result!.passed).toBe(true);
    expect(result!.message).toContain("Advanced to");
  });

  it("writes audit with method=rule when called from hook", async () => {
    const meta = makeTestMeta({ currentStage: "develop" });
    const ctx = createCtx(meta);

    const sharedResult = {
      structuredResult: { failures: [] },
      ruleMissing: [],
      verifyResult: { structured: { passed: true }, llm: null, overallPassed: true },
    };

    await applyVerifyPass(
      ctx as any,
      meta,
      "develop",
      "review" as PipelineStage,
      sharedResult,
      { method: "rule", handleTerminal: false, returnResult: false, ui: ctx.pipelineUI },
    );

    const logPath = auditLogFileFor(join(TMP, ".pi", "audit"));
    const logContent = await readFile(logPath, "utf-8");
    expect(logContent).toContain("method=rule");
  });

  // B: pass + terminal stage + handleTerminal=true → write audit + return message
  it("terminal stage + handleTerminal=true → writes audit and returns message", async () => {
    const meta = makeTestMeta({ currentStage: "completed" });
    const ctx = createCtx(meta);

    const sharedResult = {
      structuredResult: { failures: [] },
      ruleMissing: [],
      verifyResult: { structured: { passed: true }, llm: null, overallPassed: true },
    };

    const result = await applyVerifyPass(
      ctx as any,
      meta,
      "completed",
      null,
      sharedResult,
      { method: "tool", handleTerminal: true, returnResult: true, ui: ctx.pipelineUI },
    );

    // Should NOT advance (terminal stage) — no metadata update occurs
    expect(ctx.updates.length).toBe(0);

    // Should have audit log for terminal stage
    const logPath = auditLogFileFor(join(TMP, ".pi", "audit"));
    const logContent = await readFile(logPath, "utf-8");
    expect(logContent).toContain("terminal stage, no advance");

    // Should return structured result with terminal message
    expect(result).toBeDefined();
    expect(result!.success).toBe(true);
    expect(result!.message).toContain("terminal stage");
  });

  // B (cont): handleTerminal=false → silent skip
  it("terminal stage + handleTerminal=false → silent skip, no notification", async () => {
    const meta = makeTestMeta({ currentStage: "completed" });
    const ctx = createCtx(meta);

    const sharedResult = {
      structuredResult: { failures: [] },
      ruleMissing: [],
      verifyResult: { structured: { passed: true }, llm: null, overallPassed: true },
    };

    await applyVerifyPass(
      ctx as any,
      meta,
      "completed",
      null,
      sharedResult,
      { method: "rule", handleTerminal: false, returnResult: false, ui: ctx.pipelineUI },
    );

    // No notifications should be sent (silent skip)
    expect(ctx.notifications.length).toBe(0);

    // No metadata update should occur
    expect(ctx.updates.length).toBe(0);
  });

  // D: returnResult=true → returns structured object; false → void
  it("returnResult=true returns VerifyPassReturn; returnResult=false returns void", async () => {
    const meta1 = makeTestMeta({ currentStage: "develop" });
    const ctx1 = createCtx(meta1);
    const meta2 = makeTestMeta({ currentStage: "develop" });
    const ctx2 = createCtx(meta2);

    const sharedResult = {
      structuredResult: { failures: [] },
      ruleMissing: [],
      verifyResult: { structured: { passed: true }, llm: null, overallPassed: true },
    };

    // returnResult=true
    const result1 = await applyVerifyPass(
      ctx1 as any,
      meta1,
      "develop",
      "review" as PipelineStage,
      sharedResult,
      { method: "tool", handleTerminal: true, returnResult: true, ui: ctx1.pipelineUI },
    );
    expect(result1).toBeDefined();
    expect(result1!.success).toBe(true);
    expect(result1!.passed).toBe(true);

    // returnResult=false
    const result2 = await applyVerifyPass(
      ctx2 as any,
      meta2,
      "develop",
      "review" as PipelineStage,
      sharedResult,
      { method: "rule", handleTerminal: false, returnResult: false, ui: ctx2.pipelineUI },
    );
    expect(result2).toBeUndefined();
  });

  // Phase 9: verify-audit attestation matrix — triplet fields present
  it("auto_verify_pass audit includes triplet fields when present", async () => {
    const meta = makeTestMeta({ currentStage: "develop", pipelineId: "pipe-p9-pass-triplet" });
    const ctx = createCtx(meta);

    const sharedResult = {
      structuredResult: { failures: [] },
      ruleMissing: [],
      verifyResult: { structured: { passed: true }, llm: null, overallPassed: true },
      rulesSource: "docs/design/test_plan_verify.md",
      rulesParsed: true,
      selfVerifySkip: false,
    };

    await applyVerifyPass(
      ctx as any,
      meta,
      "develop",
      "review" as PipelineStage,
      sharedResult,
      { method: "tool", handleTerminal: true, returnResult: true, ui: ctx.pipelineUI },
    );

    const logPath = auditLogFileFor(join(TMP, ".pi", "audit"), "pipe-p9-pass-triplet");
    const logContent = await readFile(logPath, "utf-8");
    const lines = logContent.split("\n");
    const match = lines.find((l) => l.includes("auto_verify_pass") && l.includes("pipe-p9-pass-triplet"));
    expect(match).toBeDefined();
    expect(match).toContain("rulesSource=docs/design/test_plan_verify.md");
    expect(match).toContain("rulesParsed=true");
    expect(match).toContain("selfVerifySkip=false");
  });

  // Phase 9: verify-audit attestation matrix — defaults when missing
  it("auto_verify_pass audit includes default triplet fields when missing", async () => {
    const meta = makeTestMeta({ currentStage: "develop", pipelineId: "pipe-p9-pass-defaults" });
    const ctx = createCtx(meta);

    const sharedResult = {
      structuredResult: { failures: [] },
      ruleMissing: [],
      verifyResult: { structured: { passed: true }, llm: null, overallPassed: true },
      // No triplet fields set
    };

    await applyVerifyPass(
      ctx as any,
      meta,
      "develop",
      "review" as PipelineStage,
      sharedResult,
      { method: "tool", handleTerminal: true, returnResult: true, ui: ctx.pipelineUI },
    );

    const logPath = auditLogFileFor(join(TMP, ".pi", "audit"), "pipe-p9-pass-defaults");
    const logContent = await readFile(logPath, "utf-8");
    const lines = logContent.split("\n");
    const match = lines.find((l) => l.includes("auto_verify_pass") && l.includes("pipe-p9-pass-defaults"));
    expect(match).toBeDefined();
    expect(match).toContain("rulesSource=");
    expect(match).toContain("rulesParsed=false");
    expect(match).toContain("selfVerifySkip=false");
  });

  // Phase 9: blocked_by_budget spike — triplet fields present
  it("auto_verify_pass_blocked_by_budget audit includes triplet fields", async () => {
    const meta = makeTestMeta({
      currentStage: "review",
      pipelineId: "pipe-p9-budget-triplet",
      stageVisitOrder: ["develop", "review"],
      loopCycleCount: 0,
      maxLoopCycles: 1,
    });
    const ctx = createCtx(meta);

    const sharedResult = {
      structuredResult: { failures: [] },
      ruleMissing: [],
      verifyResult: { structured: { passed: true }, llm: null, overallPassed: true },
      rulesSource: "docs/design/test_plan_verify.md",
      rulesParsed: true,
      selfVerifySkip: false,
    };

    // review -> develop is backward edge (C2), will increment cycleCount to 1, which >= maxCycles=1
    await applyVerifyPass(
      ctx as any,
      meta,
      "review",
      "develop" as PipelineStage,
      sharedResult,
      { method: "tool", handleTerminal: true, returnResult: true, ui: ctx.pipelineUI },
    );

    const logPath = auditLogFileFor(join(TMP, ".pi", "audit"), "pipe-p9-budget-triplet");
    const logContent = await readFile(logPath, "utf-8");
    const lines = logContent.split("\n");
    const match = lines.find((l) => l.includes("auto_verify_pass_blocked_by_budget") && l.includes("pipe-p9-budget-triplet"));
    expect(match).toBeDefined();
    expect(match).toContain("rulesSource=docs/design/test_plan_verify.md");
    expect(match).toContain("rulesParsed=true");
    expect(match).toContain("selfVerifySkip=false");
  });
});

describe("applyVerifyPass — due visit persistence", () => {
  it("a QUEUED executor defers the pass and persists the deferred-advance debt", async () => {
    const config = makeTestConfig({ projectRoot: TMP });
    deployDispatchAssets(config);
    await initAuditLog(config);
    const meta = makeTestMeta({
      currentStage: "develop",
      pipelineId: "pipe-260-va-defer",
      pendingSpawns: { develop: { agentName: "test-agent", requestedAt: 1, attempts: 0 } },
    });
    const ctx = createCtx(meta, config);
    const sharedResult = {
      structuredResult: { failures: [] },
      ruleMissing: [],
      verifyResult: { structured: { passed: true }, llm: null, overallPassed: true },
    };

    const result = await applyVerifyPass(
      ctx as any,
      meta,
      "develop",
      "review" as PipelineStage,
      sharedResult,
      { method: "rule", handleTerminal: false, returnResult: true, ui: ctx.pipelineUI },
    );

    expect(result!.success).toBe(false);
    expect(result!.passed).toBe(true);
    expect(result!.message).toContain("Advance deferred");
    const after = ctx.session.getMeta()!;
    expect(after.currentStage).toBe("develop");
    expect(after.deferredAdvance).toMatchObject({
      fromStage: "develop",
      stageStartTime: meta.stageStartTime,
      entry: "apply_verify_pass",
      basis: "queued",
    });
    const logContent = await readFile(
      auditLogFileFor(join(TMP, ".pi", "audit"), "pipe-260-va-defer"),
      "utf-8",
    );
    expect(logContent).toContain("deferred_advance_recorded");
    expect(logContent).toContain("entry=apply_verify_pass");
  });
});

describe("applyVerifyFail", () => {
  // C: fail → verifyFailures written + audit auto_verify_fail + method correct
  it("writes verifyFailures to meta and audit auto_verify_fail", async () => {
    const meta = makeTestMeta({ currentStage: "develop" });
    const ctx = createCtx(meta);

    const sharedResult = {
      structuredResult: {
        failures: [
          { ruleType: "requiredFiles", detail: "missing: output.md" },
          { ruleType: "requiredCommands", detail: "npm test failed" },
        ],
      },
      ruleMissing: ["keyword1"],
      verifyResult: null,
    };

    const result = await applyVerifyFail(
      ctx as any,
      meta,
      "develop",
      sharedResult,
      "tool",
      ctx.pipelineUI,
    );

    // Should NOT advance
    const lastUpdate = ctx.updates[ctx.updates.length - 1];
    expect(lastUpdate.currentStage).toBe("develop");
    expect(lastUpdate.verifyFailures).toBeDefined();
    expect(lastUpdate.verifyFailures!.length).toBe(3); // 2 structured + 1 keyword
    expect(lastUpdate.verifyFailures![0].ruleType).toBe("requiredFiles");
    expect(lastUpdate.verifyFailures![0].timestamp).toBeGreaterThan(0);
    expect(lastUpdate.verifyAttempts).toBe(1);
    // NOTE: assistantMessages removed from metadata (Q4-A) — Phase 3 will use extractAssistantMessages

    // Should have audit log
    const logPath = auditLogFileFor(join(TMP, ".pi", "audit"), "pipe-test-001");
    const logContent = await readFile(logPath, "utf-8");
    expect(logContent).toContain("auto_verify_fail");
    expect(logContent).toContain("method=tool");

    // Should have TUI failure output (gated by output.pipelineStage)
    expect(ctx.notifications).toContain("[ pipe-test-001 • develop ] ⚠ verify failed");
    expect(ctx.statusCalls).toContainEqual({ key: STAGE_STATUS_KEY, text: "[ pipe-test-001 • develop ] ⚠ verify failed" });

    // Should return structured result
    expect(result.success).toBe(false);
    expect(result.passed).toBe(false);
    expect(result.failures.length).toBe(3);
    expect(result.message).toContain("Verification failed");
  });

  it("writes audit with method=rule when called from hook", async () => {
    const meta = makeTestMeta({ currentStage: "develop" });
    const ctx = createCtx(meta);

    const sharedResult = {
      structuredResult: {
        failures: [{ ruleType: "requiredFiles", detail: "missing" }],
      },
      ruleMissing: [],
      verifyResult: null,
    };

    await applyVerifyFail(ctx as any, meta, "develop", sharedResult, "rule", ctx.pipelineUI);

    const logPath = auditLogFileFor(join(TMP, ".pi", "audit"), "pipe-test-001");
    const logContent = await readFile(logPath, "utf-8");
    expect(logContent).toContain("method=rule");
  });

  it("avoids duplicate keyword failures when already captured in structuredResult", async () => {
    const meta = makeTestMeta({ currentStage: "develop" });
    const ctx = createCtx(meta);

    // keywords already in structuredResult failures
    const sharedResult = {
      structuredResult: {
        failures: [{ ruleType: "keywords", detail: "Missing keywords: kw1" }],
      },
      ruleMissing: ["kw1", "kw2"],
      verifyResult: null,
    };

    const result = await applyVerifyFail(
      ctx as any,
      meta,
      "develop",
      sharedResult,
      "tool",
      ctx.pipelineUI,
    );

    // Should NOT duplicate keywords — only 1 failure
    expect(result.failures.length).toBe(1);
    expect(result.failures[0].ruleType).toBe("keywords");
  });

  // Phase 9: verify-audit attestation matrix — fail path triplet fields
  it("auto_verify_fail audit includes triplet fields", async () => {
    const meta = makeTestMeta({ currentStage: "develop", pipelineId: "pipe-p9-fail-triplet" });
    const ctx = createCtx(meta);

    const sharedResult = {
      structuredResult: {
        failures: [{ ruleType: "requiredFiles", detail: "missing: output.md" }],
      },
      ruleMissing: [],
      verifyResult: null,
      rulesSource: "docs/design/test_plan_verify.md",
      rulesParsed: true,
      selfVerifySkip: false,
    };

    await applyVerifyFail(
      ctx as any,
      meta,
      "develop",
      sharedResult,
      "tool",
      ctx.pipelineUI,
    );

    const logPath = auditLogFileFor(join(TMP, ".pi", "audit"), "pipe-p9-fail-triplet");
    const logContent = await readFile(logPath, "utf-8");
    const lines = logContent.split("\n");
    const match = lines.find((l) => l.includes("auto_verify_fail") && l.includes("pipe-p9-fail-triplet"));
    expect(match).toBeDefined();
    expect(match).toContain("rulesSource=docs/design/test_plan_verify.md");
    expect(match).toContain("rulesParsed=true");
    expect(match).toContain("selfVerifySkip=false");
  });
});

describe("output.pipelineStage: false (silent)", () => {
  function createSilentCtx(meta: SessionMeta) {
    const updates: SessionMeta[] = [];
    const notifications: string[] = [];
    const statusCalls: { key: string; text: string }[] = [];
    const config = makeTestConfig({ output: { pipelineStage: false } });
    const pipelineUI = createPipelineUI(config);
    return {
      session: {
        getMeta: () => meta,
        updateMeta: (m: SessionMeta) => {
          updates.push(m);
          Object.assign(meta, m);
        },
        setModel: async (_model: string) => {},
      },
      ui: {
        notify: (msg: string) => { notifications.push(msg); },
        setStatus: (key: string, text: string) => { statusCalls.push({ key, text }); },
      },
      pipelineUI,
      updates,
      notifications,
      statusCalls,
    };
  }

  it("applyVerifyPass produces no TUI output when pipelineStage is false", async () => {
    const meta = makeTestMeta({ currentStage: "develop" });
    const ctx = createSilentCtx(meta);
    const sharedResult = {
      structuredResult: { failures: [] },
      ruleMissing: [],
      verifyResult: { structured: { passed: true }, llm: null, overallPassed: true },
    };

    await applyVerifyPass(
      ctx as any,
      meta,
      "develop",
      "review" as PipelineStage,
      sharedResult,
      { method: "tool", handleTerminal: true, returnResult: true, ui: ctx.pipelineUI },
    );

    // Should have advanced (metadata updated)
    expect(ctx.updates.length).toBeGreaterThan(0);
    expect(ctx.updates[ctx.updates.length - 1].currentStage).toBe("review");

    // But no TUI output
    expect(ctx.notifications).toEqual([]);
    expect(ctx.statusCalls).toEqual([]);
  });

  it("applyVerifyFail produces no TUI output when pipelineStage is false", async () => {
    const meta = makeTestMeta({ currentStage: "develop" });
    const ctx = createSilentCtx(meta);
    const sharedResult = {
      structuredResult: { failures: [{ ruleType: "requiredFiles", detail: "missing" }] },
      ruleMissing: [],
      verifyResult: null,
    };

    await applyVerifyFail(ctx as any, meta, "develop", sharedResult, "tool", ctx.pipelineUI);

    // Should have updated metadata (verifyFailures)
    expect(ctx.updates.length).toBeGreaterThan(0);

    // But no TUI output
    expect(ctx.notifications).toEqual([]);
    expect(ctx.statusCalls).toEqual([]);
  });

  it("applyVerifyFail freezes pipeline when verifyAttempts reaches maxVerifyAttempts", async () => {
    const config = makeTestConfig({ maxVerifyAttempts: 2 });
    const meta = makeTestMeta({
      currentStage: "develop",
      verifyAttempts: 1, // will become 2 after this call
    });
    const ctx = createCtx(meta);
    const sharedResult = {
      structuredResult: { failures: [{ ruleType: "requiredFiles", detail: "missing" }] },
      ruleMissing: [],
      verifyResult: null,
    };

    await applyVerifyFail(
      ctx as any, meta, "develop", sharedResult, "rule", ctx.pipelineUI, config,
    );

    // verifyAttempts should be 2 now (1 + 1)
    expect(meta.verifyAttempts).toBe(2);
    // Pipeline should be frozen
    expect(meta.flowState).toBe("blocked");
    expect(meta.blockedReason).toBe("verify_attempt_overflow");
  });

  // H2 fix: overflow freeze must NOT wake the model (even when pi is present)
  it("overflow freeze does NOT call sendUserMessage when pi is present (H2 fix)", async () => {
    const config = makeTestConfig({ maxVerifyAttempts: 2 });
    const meta = makeTestMeta({
      currentStage: "develop",
      verifyAttempts: 1,
    });
    const ctx = createCtx(meta);
    // Add pi field to context — this is what the real hook path provides
    let wakeCalls = 0;
    (ctx as any).pi = { sendUserMessage: (_msg: string) => { wakeCalls++; } };

    const sharedResult = {
      structuredResult: { failures: [{ ruleType: "requiredFiles", detail: "missing" }] },
      ruleMissing: [],
      verifyResult: null,
    };

    await applyVerifyFail(
      ctx as any, meta, "develop", sharedResult, "rule", ctx.pipelineUI, config,
    );

    // Pipeline should be frozen
    expect(meta.flowState).toBe("blocked");
    expect(meta.blockedReason).toBe("verify_attempt_overflow");
    // Must NOT have woken the model (H2 fix — previously fell through to wake code)
    expect(wakeCalls).toBe(0);
  });

  // 168 Phase 4: wake message uses deliverAs:"followUp" to avoid "Agent is already processing"
  it("applyVerifyFail wake message includes deliverAs:followUp option (168 Phase 4)", async () => {
    const config = makeTestConfig({ maxVerifyAttempts: 5 });
    const meta = makeTestMeta({ currentStage: "develop", verifyAttempts: 1 });
    const ctx = createCtx(meta);
    const sentMessages: Array<{ msg: string; opts?: Record<string, unknown> }> = [];
    (ctx as any).pi = {
      sendUserMessage: (msg: string, opts?: Record<string, unknown>) => {
        sentMessages.push({ msg, opts });
      },
    };

    const sharedResult = {
      structuredResult: { failures: [{ ruleType: "requiredFiles", detail: "missing" }] },
      ruleMissing: [],
      verifyResult: null,
    };

    await applyVerifyFail(
      ctx as any, meta, "develop", sharedResult, "rule", ctx.pipelineUI, config,
    );

    // Wake message should have been sent with deliverAs:"followUp"
    expect(sentMessages.length).toBe(1);
    expect(sentMessages[0].opts).toEqual({ deliverAs: "followUp" });
  });

  it("applyVerifyFail does NOT freeze when verifyAttempts below maxVerifyAttempts", async () => {
    const config = makeTestConfig({ maxVerifyAttempts: 5 });
    const meta = makeTestMeta({
      currentStage: "develop",
      verifyAttempts: 1, // will become 2 (below 5)
    });
    const ctx = createCtx(meta);
    const sharedResult = {
      structuredResult: { failures: [{ ruleType: "requiredFiles", detail: "missing" }] },
      ruleMissing: [],
      verifyResult: null,
    };

    await applyVerifyFail(
      ctx as any, meta, "develop", sharedResult, "rule", ctx.pipelineUI, config,
    );

    expect(meta.verifyAttempts).toBe(2);
    // Pipeline should NOT be frozen
    expect(meta.flowState).toBeUndefined();
  });

  // Phase 3 (141): auto_verify_fail audit includes details field
  it("auto_verify_fail audit includes details field with failure messages", async () => {
    const meta = makeTestMeta({ currentStage: "develop", pipelineId: "pipe-details-test" });
    const ctx = createCtx(meta);

    const sharedResult = {
      structuredResult: {
        failures: [
          { ruleType: "fileContentPattern", detail: "pattern '## 用户确认' not found in docs/design/test_plan.md" },
          { ruleType: "requiredFiles", detail: "missing: output.md" },
        ],
      },
      ruleMissing: [],
      verifyResult: null,
    };

    await applyVerifyFail(ctx as any, meta, "develop", sharedResult, "rule", ctx.pipelineUI);

    const logPath = auditLogFileFor(join(TMP, ".pi", "audit"), "pipe-details-test");
    const logContent = await readFile(logPath, "utf-8");

    // Should contain auto_verify_fail event
    expect(logContent).toContain("auto_verify_fail");
    // Should include details field with failure details joined by "; "
    expect(logContent).toContain("details=");
    expect(logContent).toContain("pattern '## 用户确认' not found in docs/design/test_plan.md");
    expect(logContent).toContain("missing: output.md");
  });
});

// ─── Phase 3: config-error freeze + isConfigError ────────────────────────────

describe("Phase 3: config-error freeze in applyVerifyFail", () => {
  it("config error (EISDIR) → freezeAndPrompt called, verifyAttempts NOT incremented, audit written", async () => {
    const config = makeTestConfig({ maxVerifyAttempts: 5 });
    const meta = makeTestMeta({
      currentStage: "clarify",
      verifyAttempts: 1,
    });
    const ctx = createCtx(meta);

    const sharedResult = {
      structuredResult: {
        failures: [
          { ruleType: "fileContentPattern", detail: "path is a directory (EISDIR) (config error)" },
        ],
      },
      ruleMissing: [],
      verifyResult: null,
    };

    const result = await applyVerifyFail(
      ctx as any,
      meta,
      "clarify",
      sharedResult,
      "tool",
      ctx.pipelineUI,
      config,
    );

    // verifyAttempts should NOT be incremented (config error path)
    expect(meta.verifyAttempts).toBe(1);
    // Pipeline should be frozen
    expect(meta.flowState).toBe("blocked");
    expect(meta.blockedReason).toBe("verify_config_error");
    // Return message should mention config error
    expect(result.message).toContain("Verification config error");
    // Audit should contain verify_config_error
    const logPath = auditLogFileFor(join(TMP, ".pi", "audit"), "pipe-test-001");
    const logContent = await readFile(logPath, "utf-8");
    expect(logContent).toContain("verify_config_error");
  });

  it("config error (points to a directory) → verifyConfigError=true, skipVerify usable", async () => {
    const config = makeTestConfig();
    const meta = makeTestMeta({ currentStage: "clarify" });
    const ctx = createCtx(meta);

    const sharedResult = {
      structuredResult: {
        failures: [
          { ruleType: "fileContentPattern", detail: "refs/plan.md: path points to a directory (config error)" },
        ],
      },
      ruleMissing: [],
      verifyResult: null,
    };

    const result = await applyVerifyFail(
      ctx as any,
      meta,
      "clarify",
      sharedResult,
      "tool",
      ctx.pipelineUI,
      config,
    );

    // verifyConfigError must be set so skipVerify escape hatch is usable
    expect(meta.verifyConfigError).toBe(true);
    expect(meta.flowState).toBe("blocked");
    expect(meta.blockedReason).toBe("verify_config_error");
    expect(result.message).toContain("Verification config error");
  });

  it("config error (requirementDoc unset) → freezeAndPrompt called", async () => {
    const config = makeTestConfig();
    const meta = makeTestMeta({ currentStage: "clarify" });
    const ctx = createCtx(meta);

    const sharedResult = {
      structuredResult: {
        failures: [
          { ruleType: "fileContentPattern", detail: "requirementDoc not set, cannot resolve {requirementDoc} verify rule path" },
        ],
      },
      ruleMissing: [],
      verifyResult: null,
    };

    const result = await applyVerifyFail(
      ctx as any,
      meta,
      "clarify",
      sharedResult,
      "tool",
      ctx.pipelineUI,
      config,
    );

    expect(meta.flowState).toBe("blocked");
    expect(meta.blockedReason).toBe("verify_config_error");
    expect(result.message).toContain("Verification config error");
  });

  it("config error (requiredFiles + requirementDoc unset) → freezeAndPrompt called (Phase 2 fix)", async () => {
    const config = makeTestConfig();
    const meta = makeTestMeta({ currentStage: "clarify" });
    const ctx = createCtx(meta);

    const sharedResult = {
      structuredResult: {
        failures: [
          { ruleType: "requiredFiles", detail: "requirementDoc not set, cannot resolve {requirementDoc} verify rule path" },
        ],
      },
      ruleMissing: [],
      verifyResult: null,
    };

    const result = await applyVerifyFail(
      ctx as any,
      meta,
      "clarify",
      sharedResult,
      "tool",
      ctx.pipelineUI,
      config,
    );

    expect(meta.flowState).toBe("blocked");
    expect(meta.blockedReason).toBe("verify_config_error");
    expect(meta.verifyConfigError).toBe(true);
    expect(result.message).toContain("Verification config error");
  });

  it("content failure (pattern not found) → normal path, NO freeze, verifyAttempts incremented", async () => {
    const config = makeTestConfig({ maxVerifyAttempts: 5 });
    const meta = makeTestMeta({
      currentStage: "develop",
      verifyAttempts: 0,
    });
    const ctx = createCtx(meta);

    const sharedResult = {
      structuredResult: {
        failures: [
          { ruleType: "fileContentPattern", detail: 'doc.md: pattern "missing" not found' },
        ],
      },
      ruleMissing: [],
      verifyResult: null,
    };

    const result = await applyVerifyFail(
      ctx as any,
      meta,
      "develop",
      sharedResult,
      "tool",
      ctx.pipelineUI,
      config,
    );

    // verifyAttempts SHOULD be incremented (normal failure path)
    expect(meta.verifyAttempts).toBe(1);
    // Pipeline should NOT be frozen (below maxAttempts)
    expect(meta.flowState).toBeUndefined();
    // Return message should be normal failure, NOT config error
    expect(result.message).toContain("Verification failed");
    expect(result.message).not.toContain("Verification config error");
  });
});

describe("isConfigError helper", () => {
  it("detects EISDIR config error", () => {
    expect(isConfigError([
      { ruleType: "fileContentPattern", detail: "path is a directory (EISDIR) (config error)" },
    ])).toBe(true);
  });

  it("detects empty path config error", () => {
    expect(isConfigError([
      { ruleType: "fileContentPattern", detail: "fileContentPattern path is empty (config error)" },
    ])).toBe(true);
  });

  it("detects requirementDoc unset config error", () => {
    expect(isConfigError([
      { ruleType: "fileContentPattern", detail: "requirementDoc not set, cannot resolve {requirementDoc}" },
    ])).toBe(true);
  });

  it("detects 'points to a directory' config error (file-verifier stat path)", () => {
    expect(isConfigError([
      { ruleType: "fileContentPattern", detail: "refs/plan.md: path points to a directory (config error)" },
    ])).toBe(true);
  });

  it("returns false for content failure (pattern not found)", () => {
    expect(isConfigError([
      { ruleType: "fileContentPattern", detail: 'doc.md: pattern "xyz" not found' },
    ])).toBe(false);
  });

  it("detects EISDIR config error for requiredFiles ruleType (Phase 2 fix)", () => {
    expect(isConfigError([
      { ruleType: "requiredFiles", detail: "EISDIR somewhere" },
    ])).toBe(true);
  });

  it("detects requirementDoc unset for requiredFiles ruleType", () => {
    expect(isConfigError([
      { ruleType: "requiredFiles", detail: "requirementDoc not set, cannot resolve {requirementDoc} verify rule path" },
    ])).toBe(true);
  });

  it("returns false for non-config rule types (e.g. requiredCommands)", () => {
    expect(isConfigError([
      { ruleType: "requiredCommands", detail: "EISDIR somewhere" },
    ])).toBe(false);
  });

  it("returns false for empty failures array", () => {
    expect(isConfigError([])).toBe(false);
  });
});

// ── 159 Phase 3: SKILL-format feedback in verify failure messages ──────────

describe("159 Phase 3: SKILL-format feedback in verify failure messages", () => {
  it("rule mode wake message contains SKILL-format instruction (sendUserMessage)", async () => {
    const meta = makeTestMeta({ currentStage: "develop" });
    const ctx = createCtx(meta);

    const sentMessages: string[] = [];
    (ctx as any).pi = { sendUserMessage: (msg: string) => { sentMessages.push(msg); } };

    const sharedResult = {
      structuredResult: { failures: [{ ruleType: "requiredFiles", detail: "missing" }] },
      ruleMissing: [],
      verifyResult: null,
    };

    await applyVerifyFail(ctx as any, meta, "develop", sharedResult, "rule", ctx.pipelineUI);

    expect(sentMessages.length).toBe(1);
    expect(sentMessages[0]).toContain("Verification failed");
    expect(sentMessages[0]).toContain("develop");
    expect(sentMessages[0]).toContain("Please strictly follow the SKILL output format requirements");
  });

  it("tool mode return value contains SKILL-format instruction", async () => {
    const meta = makeTestMeta({ currentStage: "develop" });
    const ctx = createCtx(meta);

    const sharedResult = {
      structuredResult: { failures: [{ ruleType: "requiredFiles", detail: "missing" }] },
      ruleMissing: [],
      verifyResult: null,
    };

    const result = await applyVerifyFail(
      ctx as any, meta, "develop", sharedResult, "tool", ctx.pipelineUI,
    );

    expect(result.success).toBe(false);
    expect(result.message).toContain("Verification failed");
    expect(result.message).toContain("Please strictly follow the SKILL output format requirements");
  });
});

// ── 168 Phase 0: verifyAttempts reset on stage advance ─────────────────────

describe("168 Phase 0: applyVerifyPass resets verifyAttempts to 0", () => {
  it("applyVerifyPass resets verifyAttempts to 0 on advance", async () => {
    const meta = makeTestMeta({ currentStage: "develop", verifyAttempts: 3 });
    const ctx = createCtx(meta);
    const sharedResult = {
      structuredResult: { failures: [] },
      ruleMissing: [],
      verifyResult: { structured: { passed: true }, llm: null, overallPassed: true },
    };

    await applyVerifyPass(
      ctx as any,
      meta,
      "develop",
      "review" as PipelineStage,
      sharedResult,
      { method: "rule", handleTerminal: false, returnResult: false, ui: ctx.pipelineUI },
    );

    // verifyAttempts must be reset to 0 after stage advance
    expect(meta.verifyAttempts).toBe(0);
    expect(meta.currentStage).toBe("review");
  });
});

// ── Phase 0 (169) P1: applyVerifyPass visitOrder append ─────────────────────
//
// Locks the plan Phase 0 requirement: verify-advance applyVerifyPass must
// append the target stage to stageVisitOrder via recordStageVisit.

describe("Phase 0 (169) P1: applyVerifyPass visitOrder append", () => {
  it("applyVerifyPass appends target stage to stageVisitOrder", async () => {
    const meta = makeTestMeta({
      currentStage: "develop",
      stageVisitOrder: ["clarify", "plan", "develop"],
      loopCycleCount: 0,
    });
    const ctx = createCtx(meta);
    const sharedResult = {
      structuredResult: { failures: [] },
      ruleMissing: [],
      verifyResult: { structured: { passed: true }, llm: null, overallPassed: true },
    };

    await applyVerifyPass(
      ctx as any,
      meta,
      "develop",
      "review" as PipelineStage,
      sharedResult,
      { method: "rule", handleTerminal: false, returnResult: false, ui: ctx.pipelineUI },
    );

    expect(meta.currentStage).toBe("review");
    expect(meta.stageVisitOrder).toEqual(["clarify", "plan", "develop", "review"]);
  });

  it("applyVerifyPass to completed appends 'completed' to stageVisitOrder", async () => {
    const meta = makeTestMeta({
      currentStage: "review",
      stageVisitOrder: ["clarify", "plan", "develop", "review"],
      loopCycleCount: 0,
    });
    const ctx = createCtx(meta);
    // 227 Phase 5: the completion gate requires the five evidence items.
    await seedCompletionEvidence(ctx.config, meta);
    const sharedResult = {
      structuredResult: { failures: [] },
      ruleMissing: [],
      verifyResult: { structured: { passed: true }, llm: null, overallPassed: true },
    };

    await applyVerifyPass(
      ctx as any,
      meta,
      "review",
      "completed" as PipelineStage,
      sharedResult,
      { method: "rule", handleTerminal: false, returnResult: false, ui: ctx.pipelineUI },
    );

    expect(meta.currentStage).toBe("completed");
    expect(meta.stageVisitOrder).toEqual(["clarify", "plan", "develop", "review", "completed"]);
  });
});

// ─── Phase 6 / 175 (R2Q3A): format failures do NOT enter violations breaker ──
// Regression tests ensuring that requiredFiles/fileContentPattern failures
// go through verify_attempts → verify_fail_wake → verify_attempt_overflow
// and NOT through trackViolation. Behavioral violations (git_protected etc.)
// remain on the separate violations path.

describe("Phase 6 / 175: format failures bypass violations breaker", () => {
  it("3 consecutive format failures: violations NOT incremented, each produces verify_fail_wake", async () => {
    const config = makeTestConfig({ maxVerifyAttempts: 5 });
    const meta = makeTestMeta({
      currentStage: "develop",
      verifyAttempts: 0,
      violations: [], // Start with empty violations
    });
    const ctx = createCtx(meta);
    const wakeCalls: string[] = [];
    (ctx as any).pi = {
      sendUserMessage: (msg: string) => { wakeCalls.push(msg); },
    };

    const formatFailure = {
      structuredResult: {
        failures: [
          { ruleType: "requiredFiles", detail: "missing: output.md" },
          { ruleType: "fileContentPattern", detail: "pattern not matched" },
        ],
      },
      ruleMissing: [],
      verifyResult: null,
    };

    // 3 consecutive format failures
    for (let i = 0; i < 3; i++) {
      await applyVerifyFail(
        ctx as any, meta, "develop", formatFailure, "rule", ctx.pipelineUI, config,
      );
    }

    // verifyAttempts incremented each time
    expect(meta.verifyAttempts).toBe(3);
    // Each failure produced a verify_fail_wake (sendUserMessage)
    expect(wakeCalls.length).toBe(3);
    // violations NOT incremented (this is the key assertion)
    expect(meta.violations?.length ?? 0).toBe(0);
    // flowState NOT frozen (below maxVerifyAttempts=5)
    expect(meta.flowState).not.toBe("blocked");
  });

  it("at maxVerifyAttempts: verify_attempt_overflow freeze (not violation_overflow)", async () => {
    const config = makeTestConfig({ maxVerifyAttempts: 3 });
    const meta = makeTestMeta({
      currentStage: "develop",
      verifyAttempts: 2, // Will reach 3 (max) on next call
      violations: [],
    });
    const ctx = createCtx(meta);
    let wakeCalls = 0;
    (ctx as any).pi = {
      sendUserMessage: () => { wakeCalls++; },
    };

    const formatFailure = {
      structuredResult: {
        failures: [{ ruleType: "fileContentPattern", detail: "pattern not matched" }],
      },
      ruleMissing: [],
      verifyResult: null,
    };

    await applyVerifyFail(
      ctx as any, meta, "develop", formatFailure, "rule", ctx.pipelineUI, config,
    );

    // Pipeline frozen via verify path
    expect(meta.flowState).toBe("blocked");
    expect(meta.blockedReason).toBe("verify_attempt_overflow");
    // violations still empty
    expect(meta.violations?.length ?? 0).toBe(0);
    // Overflow freeze does NOT send wake (H2 fix)
    expect(wakeCalls).toBe(0);
  });

  it("format failures and behavioral violations use separate counters (no cross-contamination)", async () => {
    const config = makeTestConfig({ maxVerifyAttempts: 5 });
    const meta = makeTestMeta({
      currentStage: "develop",
      verifyAttempts: 0,
      violations: [
        { type: "git_protected", tool: "bash", detail: "git add", suggestion: "", timestamp: Date.now() - 1000 },
        { type: "write_protected", tool: "write", detail: ".pi/config", suggestion: "", timestamp: Date.now() - 500 },
      ],
    });
    const ctx = createCtx(meta);
    (ctx as any).pi = { sendUserMessage: () => {} };

    const formatFailure = {
      structuredResult: {
        failures: [{ ruleType: "requiredFiles", detail: "missing: report.md" }],
      },
      ruleMissing: [],
      verifyResult: null,
    };

    // Format failure should not affect existing violations count
    await applyVerifyFail(
      ctx as any, meta, "develop", formatFailure, "rule", ctx.pipelineUI, config,
    );

    expect(meta.verifyAttempts).toBe(1);
    // Existing violations preserved (not modified by verify-advance)
    expect(meta.violations!.length).toBe(2);
    expect(meta.violations![0].type).toBe("git_protected");
    expect(meta.violations![1].type).toBe("write_protected");
  });
});

// ── Phase 2 / 179 (G8): chain-terminal owner wake ────────────────────────────

describe("Phase 2 / 179 (G8): chain-terminal owner wake", () => {
  const PASS_RESULT = { structuredResult: { failures: [] }, ruleMissing: [], verifyResult: null };

  it("advance to completed → chain_terminal_wake + followUp exactly once", async () => {
    const config = makeTestConfig({ projectRoot: TMP });
    const meta = makeTestMeta({
      currentStage: "review",
      pipelineId: "pipe-g8-terminal",
      stageVisitOrder: ["clarify", "plan", "develop", "review"],
    });
    const ctx = createCtx(meta, config);
    await seedCompletionEvidence(config, meta);
    const wakeCalls: string[] = [];
    (ctx as any).pi = { sendUserMessage: (msg: string) => { wakeCalls.push(msg); } };

    await autoAdvanceAfterVerify(
      config, ctx as any, meta, "review", "completed", PASS_RESULT, ctx.pipelineUI,
    );

    // Exactly one followUp (the chain summary) — no verify_fail_wake double-send.
    expect(wakeCalls.length).toBe(1);
    expect(wakeCalls[0]).toContain("terminal");
    const logContent = await readFile(auditLogFileFor(join(TMP, ".pi", "audit"), "pipe-g8-terminal"), "utf-8");
    expect(logContent).toContain("chain_terminal_wake");
  });

  it("Phase 0 (186): pendingSpawns cleared on completed advance → chain_terminal_wake fires (Bug 6 fix)", async () => {
    const config = makeTestConfig({ projectRoot: TMP });
    const meta = makeTestMeta({
      currentStage: "review",
      pipelineId: "pipe-g8-pending",
      stageVisitOrder: ["clarify", "plan", "develop", "review"],
      pendingSpawns: { develop: { agentName: "develop-agent", requestedAt: Date.now(), attempts: 0 } },
    });
    const ctx = createCtx(meta, config);
    await seedCompletionEvidence(config, meta);
    const wakeCalls: string[] = [];
    (ctx as any).pi = { sendUserMessage: (msg: string) => { wakeCalls.push(msg); } };

    await autoAdvanceAfterVerify(
      config, ctx as any, meta, "review", "completed", PASS_RESULT, ctx.pipelineUI,
    );

    // Phase 0 (186): pendingSpawns cleared on completed advance → wake fires
    expect(wakeCalls.length).toBe(1);
    expect(wakeCalls[0]).toContain("terminal");
    expect(meta.pendingSpawns).toEqual({});
    const logContent = await readFile(auditLogFileFor(join(TMP, ".pi", "audit"), "pipe-g8-pending"), "utf-8");
    expect(logContent).toContain("chain_terminal_wake");
  });

  it("pi unavailable → skipped audit, no throw", async () => {
    const config = makeTestConfig({ projectRoot: TMP });
    const meta = makeTestMeta({
      currentStage: "review",
      pipelineId: "pipe-g8-nopi",
      stageVisitOrder: ["clarify", "plan", "develop", "review"],
    });
    const ctx = createCtx(meta, config);
    await seedCompletionEvidence(config, meta);
    // No ctx.pi

    await autoAdvanceAfterVerify(
      config, ctx as any, meta, "review", "completed", PASS_RESULT, ctx.pipelineUI,
    );

    const logContent = await readFile(auditLogFileFor(join(TMP, ".pi", "audit"), "pipe-g8-nopi"), "utf-8");
    expect(logContent).toContain("chain_terminal_wake_skipped");
  });

  // review#4 Medium-1 regression: chain-terminal summary must include pending
  // human actions (confirmGateReask) when present. The wakeOwnerOnChainTerminal
  // function builds a "Pending human actions:" suffix from these fields.
  // Deleting or breaking the pendingHints assembly → test turns red.
  it("chain-terminal summary includes pending human actions (confirmGateReask)", async () => {
    const config = makeTestConfig({ projectRoot: TMP });
    const meta = makeTestMeta({
      currentStage: "review",
      pipelineId: "pipe-g8-pending-actions",
      stageVisitOrder: ["clarify", "plan", "develop", "review"],
      confirmGateReask: { stage: "plan", count: 2 },
    });
    const ctx = createCtx(meta, config);
    await seedCompletionEvidence(config, meta);
    const wakeCalls: string[] = [];
    (ctx as any).pi = { sendUserMessage: (msg: string) => { wakeCalls.push(msg); } };

    await autoAdvanceAfterVerify(
      config, ctx as any, meta, "review", "completed", PASS_RESULT, ctx.pipelineUI,
    );

    // Exactly one followUp (the chain summary with pending actions)
    expect(wakeCalls.length).toBe(1);
    const summary = wakeCalls[0];

    // Must contain the "Pending human actions:" marker
    expect(summary).toContain("Pending human actions:");
    // Must mention the confirm gate pending stage and re-ask count
    expect(summary).toContain("confirm gate pending");
    expect(summary).toContain("plan");
    expect(summary).toContain("re-ask count: 2");

    // Audit must include pendingActions payload
    const logContent = await readFile(auditLogFileFor(join(TMP, ".pi", "audit"), "pipe-g8-pending-actions"), "utf-8");
    expect(logContent).toContain("chain_terminal_wake");
    expect(logContent).toContain("pendingActions");
  });
});

// ── G6 (188): spawn-before-audit ordering in autoAdvanceAfterVerify ─────────

describe("G6 (188): autoAdvanceAfterVerify spawn-before-audit ordering", () => {
  const PASS_RESULT = { structuredResult: { failures: [] }, ruleMissing: [], verifyResult: null };

  it("spawn is called before audit write (fix→review) — ordering verified via audit file positions", async () => {
    const { writeFile } = await import("node:fs/promises");
    const stageTmp = join(tmpdir(), "pi-g6-ordering-" + Date.now());
    await mkdir(join(stageTmp, ".pi", "audit"), { recursive: true });
    // Create real agent file for review stage
    const agentDir = join(stageTmp, "agents");
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      join(agentDir, "review-agent.md"),
      "---\nname: review-agent\n---\n# Review Agent\n",
    );
    // Redirect audit log to this test's temp directory
    await initAuditLog(makeTestConfig({ projectRoot: stageTmp }));

    const config = makeTestConfig({ projectRoot: stageTmp });
    config.stages["review"] = {
      ...config.stages["review"],
      agentPath: "agents/review-agent.md",
    } as any;

    const meta = makeTestMeta({
      currentStage: "fix",
      pipelineId: "pipe-g6-order-001",
      requirementDoc: "docs/design/Req.md",
    });
    const ctx = createCtx(meta);
    const sentMessages: Array<{ msg: string; opts?: Record<string, unknown> }> = [];
    (ctx as any).pi = {
      sendUserMessage: (msg: string, opts?: Record<string, unknown>) => {
        sentMessages.push({ msg, opts });
      },
    };

    await autoAdvanceAfterVerify(
      config, ctx as any, meta, "fix", "review", PASS_RESULT, ctx.pipelineUI,
    );

    // G6: Verify spawn fallback happened (sendUserMessage with @review-agent).
    // This proves spawnStageSubagent was called and returned { fallback: true }.
    const spawnCalls = sentMessages.filter(m => m.msg.includes("@review-agent"));
    expect(spawnCalls.length).toBe(1);

    // After the fix, spawn is called immediately after applyVerifyPass (which
    // updates currentStage). The audit writes happen only after spawn completes.
    // This closes the race window where owner settle could fire between
    // currentStage update and pendingSpawns write.
    expect(meta.currentStage).toBe("review");

    // G6 ordering proof: the audit file is written sequentially.
    // spawnStageSubagent writes "stage_spawn_fallback" INSIDE its execution,
    // then writeStageAudit writes "stage_advance" AFTER spawn returns.
    // By checking file positions, we prove spawn ran before audit.
    const auditPath = auditLogFileFor(join(stageTmp, ".pi", "audit"));
    const logContent = await readFile(auditPath, "utf-8");

    const spawnEntryPos = logContent.indexOf("stage_spawn_fallback");
    const advanceEntryPos = logContent.indexOf("stage_advance");

    // Both entries must exist
    expect(spawnEntryPos).toBeGreaterThanOrEqual(0);
    expect(advanceEntryPos).toBeGreaterThanOrEqual(0);

    // Spawn entry MUST appear before advance entry — this is the ordering guarantee
    expect(spawnEntryPos).toBeLessThan(advanceEntryPos);

    const { rm } = await import("node:fs/promises");
    await rm(stageTmp, { recursive: true, force: true });
  });

  it("owner consume: currentStage=review + pendingSpawns[review] present → NOT discarded", async () => {
    // Plan Phase 1 Task 4: owner consume 时 currentStage=review,
    // pendingSpawns[review] 存在 → 不触发 discard
    //
    // This tests the fix→review advance scenario: after autoAdvanceAfterVerify
    // sets currentStage=review and writes pendingSpawns[review], the owner
    // settle triggers consumePendingSpawns. Since currentStage matches the
    // pending entry's stage, the stage-consistency guard must NOT discard it.
    const { writeFile, rm } = await import("node:fs/promises");
    const stageTmp = join(tmpdir(), "pi-g6-owner-consume-" + Date.now());
    await mkdir(join(stageTmp, ".pi", "audit"), { recursive: true });
    const agentDir = join(stageTmp, "agents");
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      join(agentDir, "review-agent.md"),
      "---\nname: review-agent\n---\n# Review Agent\n",
    );
    await initAuditLog(makeTestConfig({ projectRoot: stageTmp }));

    const config = makeTestConfig({ projectRoot: stageTmp });
    config.stages["review"] = {
      ...config.stages["review"],
      agentPath: "agents/review-agent.md",
    } as any;

    // Simulate the post-advance state: currentStage=review with a pending spawn
    const meta = makeTestMeta({
      currentStage: "review",
      pipelineId: "pipe-g6-owner-consume-001",
      requirementDoc: "docs/design/Req.md",
      pendingSpawns: {
        review: { agentName: "review-agent", requestedAt: Date.now(), attempts: 0 },
      },
    });

    const session = {
      getMeta: () => meta,
      updateMeta: (patch: Partial<SessionMeta>) => {
        const merged = { ...meta, ...patch } as SessionMeta;
        Object.assign(meta, merged);
        return merged;
      },
    };

    // Mock pi with sendUserMessage (fallback path since no real manager)
    const sentMessages: string[] = [];
    const mockPi = {
      sendUserMessage: (msg: string) => { sentMessages.push(msg); },
    };

    // Consume pending spawns — this is what happens on owner settle
    const consumed = await consumePendingSpawns(mockPi, config, meta, {
      ui: { notify: () => {} },
      session: session as any,
    });

    // The pending spawn for "review" must be consumed (not discarded)
    // because currentStage matches the pending entry's stage.
    expect(consumed).toEqual(["review"]);

    // Verify NO discard audit was written (stage-consistency guard did not fire)
    const auditPath = auditLogFileFor(join(stageTmp, ".pi", "audit"));
    const logContent = await readFile(auditPath, "utf-8");
    expect(logContent).not.toContain("stale_stage_mismatch");

    // The pendingSpawns entry should be cleared after consumption
    expect(meta.pendingSpawns?.review).toBeUndefined();

    __resetAuditDirPath();
    await rm(stageTmp, { recursive: true, force: true });
  });
});

// ── Phase 0 (186): applyVerifyPass clears pendingSpawns on terminal states ──

describe("Phase 0 (186): applyVerifyPass clears pendingSpawns on terminal states", () => {
  it("nextStage='completed' clears all pendingSpawns", async () => {
    const meta = makeTestMeta({
      currentStage: "awaiting_human",
      pendingSpawns: {
        develop: { agentName: "dev-agent", requestedAt: Date.now(), attempts: 0 },
      },
    });
    const ctx = createCtx(meta);

    await applyVerifyPass(
      ctx as any,
      meta,
      "awaiting_human",
      "completed",
      { ruleMissing: [], verifyResult: null },
      { method: "rule", handleTerminal: false, returnResult: false, ui: ctx.pipelineUI },
    );

    // Stage should have advanced to completed
    expect(meta.currentStage).toBe("completed");
    // pendingSpawns should be cleared
    expect(meta.pendingSpawns).toEqual({});
  });

  it("nextStage=null (terminal) clears all pendingSpawns", async () => {
    const meta = makeTestMeta({
      currentStage: "completed",
      pendingSpawns: {
        review: { agentName: "review-agent", requestedAt: Date.now(), attempts: 0 },
      },
    });
    const ctx = createCtx(meta);

    await applyVerifyPass(
      ctx as any,
      meta,
      "completed",
      null,
      { ruleMissing: [], verifyResult: null },
      { method: "rule", handleTerminal: false, returnResult: false, ui: ctx.pipelineUI },
    );

    // pendingSpawns should be cleared
    expect(meta.pendingSpawns).toEqual({});
  });
});

// ─── 204 Phase 3: plan-doc feedback integration ─────────────────────────────

describe("204 Phase 3: plan-doc feedback in verify failures", () => {
  it("plan format failure wins over ordinary failures in message + wake text", async () => {
    const meta = makeTestMeta({
      currentStage: "plan",
      requirementDoc: "docs/design/204_Bug.md",
      verifyAttempts: 0,
    });
    const ctx = createCtx(meta);
    const sentMessages: string[] = [];
    (ctx as any).pi = { sendUserMessage: (msg: string) => { sentMessages.push(msg); } };

    // Mixed failures: a plan FORMAT defect coexists with an unrelated keyword miss.
    const sharedResult = {
      structuredResult: {
        failures: [
          { ruleType: "requiredFiles", detail: "Missing files: docs/design/204_Bug_Plan.md" },
          { ruleType: "keywords", detail: "Missing keywords: x" },
        ],
      },
      ruleMissing: [],
      verifyResult: null,
    };

    const config = makeTestConfig({ projectRoot: TMP, maxVerifyAttempts: 5 });
    const result = await applyVerifyFail(
      ctx as any, meta, "plan", sharedResult, "rule", ctx.pipelineUI, config,
    );

    expect(result.message).toContain("Plan doc verification failed for \"plan\"");
    expect(result.message).toContain("docs/design/204_Bug_Plan.md");
    expect(result.message).not.toContain("Please strictly follow the SKILL output format requirements");

    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]).toContain("docs/design/204_Bug_Plan.md");

    // budget accounting untouched (the `plan_doc_feedback` audit assertion lives
    // in plan-doc-feedback.test.ts, where the audit pipeline context is clean)
    expect(meta.verifyAttempts).toBe(1);
  });
});
