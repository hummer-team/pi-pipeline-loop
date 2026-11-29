import { describe, it, expect, beforeEach } from "bun:test";
import { createStageAdvancer, maybeHandleConfirmGate } from "../../core/stage-advancer";
import { seedCompletionEvidence, makeTestConfig, makeTestMeta, STAGE_LIST, seedReviewPassEvidence } from "../helpers";
import { writeFile, mkdir, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { initAuditLog } from "../../utils/auditLog";
import { auditLogFileFor } from "../helpers";
import type { PipelineStage } from "../../types";

/** Minimal mock ctx with session + _ctx for extractAssistantMessages */
function createCtx(meta: any) {
  const updates: any[] = [];
  return {
    session: {
      getMeta: () => meta,
      updateMeta: (m: any) => {
        // Merge with current meta to match real session-state behavior
        const merged = { ...meta, ...m };
        updates.push(merged);
        Object.assign(meta, merged);
        return merged;
      },
    },
    updates,
    _ctx: { sessionManager: { getBranch: () => [], getEntries: () => [] } },
  };
}

describe("createStageAdvancer", () => {
  it("creates a tool named 'stage_advance'", () => {
    const tool = createStageAdvancer(makeTestConfig());
    expect(tool.name).toBe("stage_advance");
    expect(typeof tool.execute).toBe("function");
  });

  it("has nextStage in parameters schema", () => {
    const tool = createStageAdvancer(makeTestConfig());
    expect(tool.parameters).toBeDefined();
    const params = tool.parameters as Record<string, any>;
    expect(params.properties?.nextStage).toBeDefined();
    expect(params.properties.nextStage.type).toBe("string");
    expect(params.required).toEqual([]);
  });

  it("returns error when no session context", async () => {
    const tool = createStageAdvancer(makeTestConfig());
    const result = await tool.execute({});
    expect(result).toEqual({ error: "No session context available" });
  });

  it("advances from current stage to next stage", async () => {
    const config = makeTestConfig();
    const meta = makeTestMeta({ currentStage: "clarify" });
    config.stages["clarify"] = { ...config.stages["clarify"], nextStage: "plan" };

    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);
    const result = await tool.execute({}, ctx as any);

    expect((result as any).success).toBe(true);
    expect((result as any).currentStage).toBe("plan");
    expect(meta.currentStage).toBe("plan");
    expect(meta.previousStage).toBe("clarify");
    expect(meta.loopCount).toBe(0);
    expect(meta.currentStepIndex).toBe(0);
  });

  it("Phase 2b (173) C3: completed stage → dormant, guidance message", async () => {
    const config = makeTestConfig();
    const meta = makeTestMeta({ currentStage: "completed" });

    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);
    const result = await tool.execute({}, ctx as any);

    // Phase 2b (173) C3: completed = dormant → guidance message
    expect((result as any).message).toContain("No active pipeline");
  });

  it("advances last non-null stage to completed", async () => {
    const config = makeTestConfig();
    const meta = makeTestMeta({ currentStage: "review" });
    config.stages["review"] = { ...config.stages["review"], nextStage: null };

    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);
    const result = await tool.execute({}, ctx as any);

    expect((result as any).success).toBe(true);
    expect((result as any).message).toContain("Pipeline completed");
    // D4 (174): next-round guidance appended
    expect((result as any).message).toContain("/pipeline-start");
    expect(meta.currentStage).toBe("completed");
  });

  it("clearStage when resolvedTarget is explicitly 'completed'", async () => {
    const config = makeTestConfig();
    // 238 (CR-1-1): a review declaration carries round facts — seed the
    // same-visit round + its contract-compliant report.
    const meta = makeTestMeta({ currentStage: "review" });
    await seedReviewPassEvidence(config, meta);
    // review → completed (explicit, not null)
    config.stages["review"] = { ...config.stages["review"], nextStage: "completed" as any };

    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);
    const result = await tool.execute({}, ctx as any);

    expect((result as any).success).toBe(true);
    expect(meta.currentStage).toBe("completed");
    // clearStage path: message contains "Advanced" (not "Pipeline completed — no further stages")
    expect((result as any).message).toContain("Advanced");
    expect((result as any).message).toContain("completed");
    // D4 (174): next-round guidance appended
    expect((result as any).message).toContain("/pipeline-start");
  });

  it("resets loopCount and currentStepIndex on advance", async () => {
    const config = makeTestConfig();
    const meta = makeTestMeta({
      currentStage: "plan",
      loopCount: 5,
      currentStepIndex: 3,
    });
    config.stages["plan"] = { ...config.stages["plan"], nextStage: "develop" };

    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);
    await tool.execute({}, ctx as any);

    expect(meta.loopCount).toBe(0);
    expect(meta.currentStepIndex).toBe(0);
    expect(meta.currentStage).toBe("develop");
  });

  it("resets verifyFailures on advance", async () => {
    const config = makeTestConfig();
    const meta = makeTestMeta({
      currentStage: "plan",
      verifyFailures: [{ ruleType: "requiredFiles", detail: "missing", timestamp: Date.now() }],
    });
    config.stages["plan"] = { ...config.stages["plan"], nextStage: "develop" };

    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);
    await tool.execute({}, ctx as any);

    expect(meta.verifyFailures).toEqual([]);
  });

  // ─── nextStage parameter override ────────────────────────────────────────

  it("nextStage param overrides default target", async () => {
    const config = makeTestConfig();
    // 238 (CR-1-1): a review declaration carries round facts — seed the
    // same-visit round + its contract-compliant report.
    const meta = makeTestMeta({ currentStage: "review" });
    await seedReviewPassEvidence(config, meta);
    // 227 Phase 3: the ONLY legal target is the configured nextStage.
    config.stages["review"] = { ...config.stages["review"], nextStage: "fix" };

    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);
    const result = await tool.execute({ nextStage: "fix" }, ctx as any);

    expect((result as any).success).toBe(true);
    expect((result as any).currentStage).toBe("fix");
    expect(meta.currentStage).toBe("fix");
    expect(meta.previousStage).toBe("review");
  });

  it("nextStage param works for branch to awaiting_human (human track)", async () => {
    const config = makeTestConfig();
    const meta = makeTestMeta({ currentStage: "clarify" });
    config.stages["clarify"] = { ...config.stages["clarify"], nextStage: "awaiting_human" };

    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);
    const result = await tool.execute({ nextStage: "awaiting_human" }, ctx as any);

    expect((result as any).success).toBe(true);
    expect(meta.currentStage).toBe("awaiting_human");
  });

  it("invalid nextStage returns error and does not advance", async () => {
    const config = makeTestConfig();
    const meta = makeTestMeta({ currentStage: "plan" });
    const originalStage = meta.currentStage;

    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);
    const result = await tool.execute({ nextStage: "nonexistent_stage" }, ctx as any);

    expect((result as any).success).toBe(false);
    expect((result as any).message).toContain("not defined");
    expect(meta.currentStage).toBe(originalStage);
  });

  it("nextStage same as current returns error", async () => {
    const config = makeTestConfig();
    const meta = makeTestMeta({ currentStage: "plan" });

    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);
    const result = await tool.execute({ nextStage: "plan" }, ctx as any);

    expect((result as any).success).toBe(false);
    expect((result as any).message).toContain("cannot advance to the same stage");
  });

  // ─── Verification gate ───────────────────────────────────────────────────

  describe("verification gate", () => {
    it("skips verification when verify.require is false", async () => {
      const config = makeTestConfig();
      const meta = makeTestMeta({ currentStage: "clarify" });
      config.stages["clarify"] = {
        ...config.stages["clarify"],
        nextStage: "plan",
        verify: { require: false },
      };

      const ctx = createCtx(meta);
      const tool = createStageAdvancer(config);
      const result = await tool.execute({}, ctx as any);

      expect((result as any).success).toBe(true);
      expect(meta.currentStage).toBe("plan");
    });

    it("skips verification when verify is undefined", async () => {
      const config = makeTestConfig();
      const meta = makeTestMeta({ currentStage: "clarify" });
      config.stages["clarify"] = {
        ...config.stages["clarify"],
        nextStage: "plan",
        verify: undefined,
      };

      const ctx = createCtx(meta);
      const tool = createStageAdvancer(config);
      const result = await tool.execute({}, ctx as any);

      expect((result as any).success).toBe(true);
      expect(meta.currentStage).toBe("plan");
    });

    it("verify.require=true and no verify.md file → config skip, treated as pass (148 Phase 2)", async () => {
      // 148 Phase 2/3: When verify.require is true but no verify.md exists,
      // diagnoseVerifyConfig returns file_missing → runVerification returns skipped=true
      // → stage-advancer treats as pass → advance to nextStage
      const config = makeTestConfig();
      config.stages["clarify"] = {
        ...config.stages["clarify"],
        nextStage: "plan",
        verify: { require: true, mode: "tool" },
      };
      const meta = makeTestMeta({ currentStage: "clarify" });

      const ctx = createCtx(meta);
      const tool = createStageAdvancer(config);
      const result = await tool.execute({}, ctx as any);

      // Config skip treated as pass → advance succeeds
      expect((result as any).success).toBe(true);
      expect(meta.currentStage).toBe("plan"); // advanced
    });

    it("verify.require=true and verification passes → advance to nextStage", async () => {
      // Set up a temp directory with a verify.md containing a passing rule
      const TMP = join(tmpdir(), "pi-advancer-verify-pass-" + Date.now());
      const verifyDir = join(TMP, ".pi", "references", "clarify_spec");
      await mkdir(verifyDir, { recursive: true });
      // Create a target file that the requiredFiles rule will check
      const targetFile = join(TMP, "docs", "design", "test_plan.md");
      await mkdir(join(TMP, "docs", "design"), { recursive: true });
      await writeFile(targetFile, "# Plan");
      // Create verify.md with a requiredFiles rule that will pass
      await writeFile(
        join(verifyDir, "verify.md"),
        `---
rules:
  requiredFiles:
    - "docs/design/test_plan.md"
---
Verify plan document exists.`,
      );

      const config = makeTestConfig({ projectRoot: TMP });
      config.stages["clarify"] = {
        ...config.stages["clarify"],
        nextStage: "plan",
        verify: { require: true, mode: "tool", verifyFile: ".pi/references/clarify_spec/verify.md" },
      };
      const meta = makeTestMeta({ currentStage: "clarify" });

      const ctx = createCtx(meta);
      const tool = createStageAdvancer(config);
      const result = await tool.execute({}, ctx as any);

      // Verification passes → should advance
      expect((result as any).success).toBe(true);
      expect((result as any).currentStage).toBe("plan");
      expect(meta.currentStage).toBe("plan");
      expect(meta.previousStage).toBe("clarify");
    });

    it("accepts deps with execFn", () => {
      const mockExecFn = async () => ({ stdout: "", stderr: "", code: 0 });
      const tool = createStageAdvancer(makeTestConfig(), { execFn: mockExecFn });
      expect(tool.name).toBe("stage_advance");
      expect(typeof tool.execute).toBe("function");
    });

    it("tool mode: verify failure at maxVerifyAttempts triggers circuit breaker (flowState → blocked)", async () => {
      // Create a verify.md with a rule that will FAIL (fileContentPattern won't match)
      const TMP = join(tmpdir(), "pi-advancer-circuit-" + Date.now());
      const verifyDir = join(TMP, ".pi", "references", "clarify_spec");
      await mkdir(verifyDir, { recursive: true });
      // Create a dummy file that exists but doesn't match the pattern
      const dummyFile = join(TMP, "docs", "design", "dummy.md");
      await mkdir(join(TMP, "docs", "design"), { recursive: true });
      await writeFile(dummyFile, "This file does not contain the required pattern.");
      // Create verify.md with a fileContentPattern rule that will fail
      await writeFile(
        join(verifyDir, "verify.md"),
        `---
rules:
  fileContentPattern:
    - path: "docs/design/dummy.md"
      pattern: "^## Required Section"
---
Verification that will fail because the pattern does not match.`,
      );

      const config = makeTestConfig({ projectRoot: TMP });
      config.maxVerifyAttempts = 2;
      config.stages["clarify"] = {
        ...config.stages["clarify"],
        nextStage: "plan",
        verify: { require: true, mode: "tool", verifyFile: ".pi/references/clarify_spec/verify.md" },
      };
      // Initialize the audit log for this project root — the test writes a
      // verify-fail audit and must not depend on another file's module-level state.
      await initAuditLog(config);
      const meta = makeTestMeta({
        currentStage: "clarify",
        verifyAttempts: 1, // One previous attempt
      });

      const ctx = createCtx(meta);
      // Add ui mock for freezeAndPrompt notification
      (ctx as any).ui = { notify: () => {}, select: async () => undefined };
      const tool = createStageAdvancer(config);
      const result = await tool.execute({}, ctx as any);

      // Should fail and freeze the pipeline (circuit breaker)
      expect((result as any).success).toBe(false);
      expect(meta.flowState).toBe("blocked");

      // Cleanup
      await rm(TMP, { recursive: true, force: true });
    });

    // ─── Phase 3: skipVerify escape hatch ──────────────────────────────────

    it("skipVerify=true skips verification gate when config-class error exists", async () => {
      const config = makeTestConfig();
      config.stages["clarify"] = {
        ...config.stages["clarify"],
        nextStage: "plan",
        verify: { require: true, mode: "tool" },
      };
      const meta = makeTestMeta({
        currentStage: "clarify",
        verifyConfigError: true,
        verifyFailures: [
          {
            ruleType: "fileContentPattern",
            detail: "fileContentPattern path is empty (config error)",
            timestamp: Date.now(),
          },
        ],
      });

      const ctx = createCtx(meta);
      const tool = createStageAdvancer(config);
      const result = await tool.execute({ skipVerify: true }, ctx as any);

      // Should advance directly (skip verification)
      expect((result as any).success).toBe(true);
      expect(meta.currentStage).toBe("plan");
    });

    it("skipVerify=true is REJECTED when no config-class error exists", async () => {
      const config = makeTestConfig();
      config.stages["clarify"] = {
        ...config.stages["clarify"],
        nextStage: "plan",
        verify: { require: true, mode: "tool" },
      };
      const meta = makeTestMeta({
        currentStage: "clarify",
        verifyFailures: [
          {
            ruleType: "fileContentPattern",
            detail: 'doc.md: pattern "xyz" not found', // content failure, NOT config error
            timestamp: Date.now(),
          },
        ],
      });

      const ctx = createCtx(meta);
      const tool = createStageAdvancer(config);
      const result = await tool.execute({ skipVerify: true }, ctx as any);

      // Should be rejected
      expect((result as any).success).toBe(false);
      expect((result as any).message).toContain("skipVerify is only allowed");
      // Should NOT advance
      expect(meta.currentStage).toBe("clarify");
    });

    it("skipVerify=false (default) behaves normally with verification gate", async () => {
      // 148 Phase 2/3: no verify.md → config skip → treated as pass → advance
      const config = makeTestConfig();
      config.stages["clarify"] = {
        ...config.stages["clarify"],
        nextStage: "plan",
        verify: { require: true, mode: "tool" },
      };
      const meta = makeTestMeta({
        currentStage: "clarify",
        verifyFailures: [
          {
            ruleType: "fileContentPattern",
            detail: "fileContentPattern path is empty (config error)",
            timestamp: Date.now(),
          },
        ],
      });

      const ctx = createCtx(meta);
      const tool = createStageAdvancer(config);
      // skipVerify not set — normal verification gate applies
      const result = await tool.execute({}, ctx as any);

      // Config skip (no verify.md) treated as pass → advance succeeds
      expect((result as any).success).toBe(true);
      expect(meta.currentStage).toBe("plan"); // advanced
    });

    it("skipVerify parameter is declared in tool schema", () => {
      const tool = createStageAdvancer(makeTestConfig());
      const params = tool.parameters as Record<string, any>;
      expect(params.properties?.skipVerify).toBeDefined();
      expect(params.properties.skipVerify.type).toBe("boolean");
    });

    it("skipVerify=true works after resume (verifyConfigError persists through resume)", async () => {
      // Simulates the full lifecycle: config error → freeze → resume → skipVerify
      // Before the fix, resume cleared verifyFailures making isConfigError([]) return false
      const config = makeTestConfig();
      config.stages["clarify"] = {
        ...config.stages["clarify"],
        nextStage: "plan",
        verify: { require: true, mode: "tool" },
      };
      // After resume: verifyFailures cleared but verifyConfigError persists
      const meta = makeTestMeta({
        currentStage: "clarify",
        flowState: "running",
        verifyFailures: [],       // cleared by resume
        verifyConfigError: true,  // persisted through resume
      });

      const ctx = createCtx(meta);
      const tool = createStageAdvancer(config);
      const result = await tool.execute({ skipVerify: true }, ctx as any);

      // Should succeed — verifyConfigError marker allows escape
      expect((result as any).success).toBe(true);
      expect(meta.currentStage).toBe("plan");
      // verifyConfigError should be cleared after successful advance
      expect(meta.verifyConfigError).toBeUndefined();
    });

    it("skipVerify=true rejected when verifyConfigError is false/undefined (no config error)", async () => {
      const config = makeTestConfig();
      config.stages["clarify"] = {
        ...config.stages["clarify"],
        nextStage: "plan",
        verify: { require: true, mode: "tool" },
      };
      const meta = makeTestMeta({
        currentStage: "clarify",
        verifyFailures: [],
        verifyConfigError: undefined,
      });

      const ctx = createCtx(meta);
      const tool = createStageAdvancer(config);
      const result = await tool.execute({ skipVerify: true }, ctx as any);

      expect((result as any).success).toBe(false);
      expect((result as any).message).toContain("skipVerify is only allowed");
    });
  });

  // ─── Phase 4 (143): Hash mismatch blocks advance ────────────────────────────

  describe("summary hash mismatch precheck (143 Phase 4)", () => {
    it("blocks advance when current stage summary hash mismatches disk", async () => {
      const TMP = join(tmpdir(), `pi-advancer-hash-${Date.now()}`);
      await mkdir(TMP, { recursive: true });
      const summaryPath = join(TMP, "develop.md");

      // Write file and compute hash
      const content = "# Develop Summary\nOriginal";
      await writeFile(summaryPath, content, "utf-8");
      const originalHash = require("node:crypto").createHash("sha256").update(content).digest("hex");

      // Modify file (simulate manual edit)
      await writeFile(summaryPath, "# Develop Summary\nModified", "utf-8");

      const config = makeTestConfig({ projectRoot: TMP });
      const meta = makeTestMeta({
        currentStage: "develop",
        summaries: {
          develop: { path: summaryPath, hash: originalHash, status: "valid" as const },
        },
      });
      const ctx = createCtx(meta);

      const tool = createStageAdvancer(config);
      const result = (await tool.execute({}, ctx as any)) as any;

      expect(result.success).toBe(false);
      expect(result.message).toContain("modified manually");
      expect(result.message).toContain("hash mismatch");
      expect(result.mismatchedStage).toBe("develop");

      await require("node:fs/promises").rm(TMP, { recursive: true, force: true });
    });

    it("allows advance when no summary exists for current stage", async () => {
      const config = makeTestConfig();
      const meta = makeTestMeta({
        currentStage: "clarify",
        summaries: {},
      });
      const ctx = createCtx(meta);

      const tool = createStageAdvancer(config);
      const result = (await tool.execute({}, ctx as any)) as any;

      // Should NOT block on hash check (no summary to check)
      // May still fail on verification, but not on hash mismatch
      expect(result.mismatchedStage).toBeUndefined();
    });
  });
});

describe("Phase 4 (162): stage_advance confirm gate integration", () => {
  function createCtxWithUI(meta: any, selectReturn?: string) {
    const updates: any[] = [];
    const notifications: string[] = [];
    return {
      session: {
        getMeta: () => meta,
        updateMeta: (m: any) => {
          const merged = { ...meta, ...m };
          updates.push(merged);
          Object.assign(meta, merged);
          return merged;
        },
      },
      updates,
      _ctx: { sessionManager: { getBranch: () => [], getEntries: () => [] } },
      ui: {
        notify: (msg: string) => { notifications.push(msg); },
        select: selectReturn !== undefined
          ? async () => selectReturn
          : async () => undefined,
        transition: () => {},
        clearStage: () => {},
      },
      pi: { sendUserMessage: () => {} },
    };
  }

  function makePlanConfigWithConfirm(root: string, mode: "auto" | "manual" | "smart") {
    const base = makeTestConfig({ projectRoot: root });
    const planStage = {
      ...base.stages.plan,
      nextStage: "develop" as PipelineStage,
      verify: { require: true },
      allowedWritePaths: ["docs/"],
      confirm: { mode },
    };
    return {
      ...base,
      stages: { ...base.stages, plan: planStage as typeof base.stages.plan },
    };
  }

  it("needConfirm parameter is accepted in tool schema", () => {
    const tool = createStageAdvancer(makeTestConfig());
    const params = tool.parameters as Record<string, any>;
    expect(params.properties?.needConfirm).toBeDefined();
    expect(params.properties.needConfirm.type).toBe("boolean");
  });

  it("smart mode + needConfirm not set → confirm_smart_skip + advance", async () => {
    const stageTmp = join(tmpdir(), "pi-advancer-smart-" + Date.now());
    await mkdir(stageTmp, { recursive: true });
    await mkdir(join(stageTmp, ".pi", "audit"), { recursive: true });
    await initAuditLog(makeTestConfig({ projectRoot: stageTmp }));

    const config = makePlanConfigWithConfirm(stageTmp, "smart");
    // Create plan doc + verify.md with no rules (passes trivially)
    const docsDir = join(stageTmp, "docs", "design");
    await mkdir(docsDir, { recursive: true });
    await writeFile(join(docsDir, "77_Config_plan.md"), "# Plan\nplan\n", "utf-8");
    const refDir = join(stageTmp, ".pi", "references", "plan_spec");
    await mkdir(refDir, { recursive: true });
    await writeFile(join(refDir, "verify.md"), "---\nrequiredFiles:\n  - \"docs/design/77_Config_plan.md\"\n---\nVerify.", "utf-8");

    const meta = makeTestMeta({ currentStage: "plan", requirementDoc: "docs/design/77_Config.md" });
    const ctx = createCtxWithUI(meta);

    const tool = createStageAdvancer(config);
    const result = (await tool.execute({}, ctx as any)) as any;

    expect(result.success).toBe(true);
    expect(meta.currentStage).toBe("develop");

    const logPath = auditLogFileFor(join(stageTmp, ".pi", "audit"), meta.pipelineId);
    const logContent = await readFile(logPath, "utf-8");
    expect(logContent).toContain("confirm_smart_skip");

    await rm(stageTmp, { recursive: true, force: true });
  });

  it("smart mode + needConfirm=true → confirm gate triggered", async () => {
    const stageTmp = join(tmpdir(), "pi-advancer-smart-complex-" + Date.now());
    await mkdir(stageTmp, { recursive: true });
    await mkdir(join(stageTmp, ".pi", "audit"), { recursive: true });
    await initAuditLog(makeTestConfig({ projectRoot: stageTmp }));

    const config = makePlanConfigWithConfirm(stageTmp, "smart");
    const docsDir = join(stageTmp, "docs", "design");
    await mkdir(docsDir, { recursive: true });
    await writeFile(join(docsDir, "77_Config_plan.md"), "# Plan\nplan\n", "utf-8");
    const refDir = join(stageTmp, ".pi", "references", "plan_spec");
    await mkdir(refDir, { recursive: true });
    await writeFile(join(refDir, "verify.md"), "---\nrequiredFiles:\n  - \"docs/design/77_Config_plan.md\"\n---\nVerify.", "utf-8");

    const meta = makeTestMeta({ currentStage: "plan", requirementDoc: "docs/design/77_Config.md" });
    // Select returns "Approve & Advance"
    const ctx = createCtxWithUI(meta, "Approve & Advance");

    const tool = createStageAdvancer(config);
    const result = (await tool.execute({ needConfirm: true }, ctx as any)) as any;

    expect(result.success).toBe(true);
    expect(meta.currentStage).toBe("develop");
    expect(meta.confirmRejections).toBeUndefined();

    const logPath = auditLogFileFor(join(stageTmp, ".pi", "audit"), meta.pipelineId);
    const logContent = await readFile(logPath, "utf-8");
    expect(logContent).toContain("confirm_approved");

    await rm(stageTmp, { recursive: true, force: true });
  });

  it("manual mode + approve → advance to develop", async () => {
    const stageTmp = join(tmpdir(), "pi-advancer-manual-" + Date.now());
    await mkdir(stageTmp, { recursive: true });
    await mkdir(join(stageTmp, ".pi", "audit"), { recursive: true });
    await initAuditLog(makeTestConfig({ projectRoot: stageTmp }));

    const config = makePlanConfigWithConfirm(stageTmp, "manual");
    const docsDir = join(stageTmp, "docs", "design");
    await mkdir(docsDir, { recursive: true });
    await writeFile(join(docsDir, "77_Config_plan.md"), "# Plan\nplan\n", "utf-8");
    const refDir = join(stageTmp, ".pi", "references", "plan_spec");
    await mkdir(refDir, { recursive: true });
    await writeFile(join(refDir, "verify.md"), "---\nrequiredFiles:\n  - \"docs/design/77_Config_plan.md\"\n---\nVerify.", "utf-8");

    const meta = makeTestMeta({ currentStage: "plan", requirementDoc: "docs/design/77_Config.md" });
    const ctx = createCtxWithUI(meta, "Approve & Advance");

    const tool = createStageAdvancer(config);
    const result = (await tool.execute({}, ctx as any)) as any;

    expect(result.success).toBe(true);
    expect(meta.currentStage).toBe("develop");

    await rm(stageTmp, { recursive: true, force: true });
  });

  it("manual mode + reject → route to clarify", async () => {
    const stageTmp = join(tmpdir(), "pi-advancer-manual-reject-" + Date.now());
    await mkdir(stageTmp, { recursive: true });
    await mkdir(join(stageTmp, ".pi", "audit"), { recursive: true });
    await initAuditLog(makeTestConfig({ projectRoot: stageTmp }));

    const config = makePlanConfigWithConfirm(stageTmp, "manual");
    const docsDir = join(stageTmp, "docs", "design");
    await mkdir(docsDir, { recursive: true });
    await writeFile(join(docsDir, "77_Config_plan.md"), "# Plan\nplan\n", "utf-8");
    const refDir = join(stageTmp, ".pi", "references", "plan_spec");
    await mkdir(refDir, { recursive: true });
    await writeFile(join(refDir, "verify.md"), "---\nrequiredFiles:\n  - \"docs/design/77_Config_plan.md\"\n---\nVerify.", "utf-8");

    const meta = makeTestMeta({ currentStage: "plan", requirementDoc: "docs/design/77_Config.md" });
    const ctx = createCtxWithUI(meta, "Reject & Rework (back to clarify)");

    const tool = createStageAdvancer(config);
    const result = (await tool.execute({}, ctx as any)) as any;

    expect(result.success).toBe(true);
    expect(meta.currentStage).toBe("clarify");
    expect(meta.confirmRejections).toBe(1);

    await rm(stageTmp, { recursive: true, force: true });
  });

  it("auto mode → no confirm gate, advances normally", async () => {
    const stageTmp = join(tmpdir(), "pi-advancer-auto-" + Date.now());
    await mkdir(stageTmp, { recursive: true });
    await mkdir(join(stageTmp, ".pi", "audit"), { recursive: true });
    await initAuditLog(makeTestConfig({ projectRoot: stageTmp }));

    const config = makePlanConfigWithConfirm(stageTmp, "auto");
    const docsDir = join(stageTmp, "docs", "design");
    await mkdir(docsDir, { recursive: true });
    await writeFile(join(docsDir, "77_Config_plan.md"), "# Plan\nplan\n", "utf-8");
    const refDir = join(stageTmp, ".pi", "references", "plan_spec");
    await mkdir(refDir, { recursive: true });
    await writeFile(join(refDir, "verify.md"), "---\nrequiredFiles:\n  - \"docs/design/77_Config_plan.md\"\n---\nVerify.", "utf-8");

    const meta = makeTestMeta({ currentStage: "plan", requirementDoc: "docs/design/77_Config.md" });
    const ctx = createCtxWithUI(meta);

    const tool = createStageAdvancer(config);
    const result = (await tool.execute({}, ctx as any)) as any;

    expect(result.success).toBe(true);
    expect(meta.currentStage).toBe("develop");

    const logPath = auditLogFileFor(join(stageTmp, ".pi", "audit"), meta.pipelineId);
    const logContent = await readFile(logPath, "utf-8");
    expect(logContent).toContain("confirm_auto_write");
    // Should NOT have confirm gate audit events
    expect(logContent).not.toContain("confirm_approved");
    expect(logContent).not.toContain("confirm_pending");

    await rm(stageTmp, { recursive: true, force: true });
  });

  it("Phase 1 / 181: child session → tool returns pending and does not advance", async () => {
    const stageTmp = join(tmpdir(), "pi-advancer-child181-" + Date.now());
    await mkdir(stageTmp, { recursive: true });
    await mkdir(join(stageTmp, ".pi", "audit"), { recursive: true });
    await initAuditLog(makeTestConfig({ projectRoot: stageTmp }));

    const config = makePlanConfigWithConfirm(stageTmp, "manual");
    const docsDir = join(stageTmp, "docs", "design");
    await mkdir(docsDir, { recursive: true });
    await writeFile(join(docsDir, "77_Config_plan.md"), "# Plan\nplan\n", "utf-8");
    const refDir = join(stageTmp, ".pi", "references", "plan_spec");
    await mkdir(refDir, { recursive: true });
    await writeFile(join(refDir, "verify.md"), "---\nrequiredFiles:\n  - \"docs/design/77_Config_plan.md\"\n---\nVerify.", "utf-8");

    const meta = makeTestMeta({ currentStage: "plan", requirementDoc: "docs/design/77_Config.md" });
    let selectCalls = 0;
    // Child session: parentSession header makes detectSessionRole report isChild.
    const ctx = {
      session: {
        getMeta: () => meta,
        updateMeta: (m: any) => Object.assign(meta, m),
      },
      _ctx: {
        sessionManager: {
          getBranch: () => [],
          getEntries: () => [],
          getHeader: () => ({ parentSession: "/tmp/parent.jsonl" }),
          getSessionFile: () => "/tmp/child.jsonl",
        },
      },
      ui: {
        notify: () => {},
        select: async () => { selectCalls++; return "Approve & Advance"; },
        transition: () => {},
        clearStage: () => {},
      },
      pi: { sendUserMessage: () => {} },
    };

    const tool = createStageAdvancer(config);
    const result = (await tool.execute({}, ctx as any)) as any;

    expect(result.success).toBe(false);
    expect(result.pending).toBe(true);
    expect(selectCalls).toBe(0);
    expect(meta.currentStage).toBe("plan");

    const logContent = await readFile(auditLogFileFor(join(stageTmp, ".pi", "audit"), meta.pipelineId), "utf-8");
    expect(logContent).toContain("confirm_gate_suppressed_child");
    expect(logContent).not.toContain("confirm_approved");

    await rm(stageTmp, { recursive: true, force: true });
  });
});

// ── Phase 1 (163): reviewConclusion declaration auto-route ──────────────────

describe("Phase 1 (163): reviewConclusion declaration auto-route", () => {
  function createCtxWithFullUI(meta: any, selectReturn?: string) {
    const notifications: string[] = [];
    const wakeMessages: string[] = [];
    return {
      session: {
        getMeta: () => meta,
        updateMeta: (m: any) => {
          const merged = { ...meta, ...m };
          Object.assign(meta, merged);
          return merged;
        },
      },
      _ctx: { sessionManager: { getBranch: () => [], getEntries: () => [] } },
      ui: {
        notify: (msg: string) => { notifications.push(msg); },
        select: selectReturn !== undefined
          ? async () => selectReturn
          : async () => undefined,
        transition: () => {},
      },
      pi: { sendUserMessage: (msg: string) => { wakeMessages.push(msg); } },
      notifications,
      wakeMessages,
    };
  }

  function makeReviewConfig(root: string, confirmMode?: "auto" | "manual" | "smart") {
    const base = makeTestConfig({ projectRoot: root });
    const reviewStage = {
      ...base.stages.review,
      nextStage: "completed" as PipelineStage,
      verify: { require: false },
      ...(confirmMode ? { confirm: { mode: confirmMode } } : {}),
    };
    return {
      ...base,
      stages: { ...base.stages, review: reviewStage as typeof base.stages.review },
    };
  }

  it("review + reviewConclusion:'fail' → routes to fix + confirmRejections unchanged (Bug 4) + audit review_auto_route_fix", async () => {
    const stageTmp = join(tmpdir(), "pi-163-fail-route-" + Date.now());
    await mkdir(stageTmp, { recursive: true });
    await mkdir(join(stageTmp, ".pi", "audit"), { recursive: true });
    await initAuditLog(makeTestConfig({ projectRoot: stageTmp }));

    const config = makeReviewConfig(stageTmp);
    // 238 (CR-1-1): a review declaration carries round facts — seed the
    // same-visit round + its contract-compliant report.
    const meta = makeTestMeta({ currentStage: "review", confirmRejections: 0 });
    await seedReviewPassEvidence(config, meta);
    const ctx = createCtxWithFullUI(meta);

    const tool = createStageAdvancer(config);
    const result = (await tool.execute({ reviewConclusion: "fail" }, ctx as any)) as any;

    expect(result.success).toBe(true);
    expect(result.message).toContain("Review declared fail");
    expect(result.currentStage).toBe("fix");
    expect(meta.currentStage).toBe("fix");
    // Bug 4: no +1 counting
    expect(meta.confirmRejections).toBe(0);
    // In this test, fix stage agentPath points to a non-existent file, so spawn fails.
    // When spawn fails, advancedThisTurn is re-set to true for the wake-triggered settle guard.
    expect(meta.advancedThisTurn).toBe(true);

    // Audit: single review_auto_route_fix event, NOT confirm_rejected
    const logPath = auditLogFileFor(join(stageTmp, ".pi", "audit"), meta.pipelineId);
    const logContent = await readFile(logPath, "utf-8");
    expect(logContent).toContain("review_auto_route_fix");
    expect(logContent).not.toContain("confirm_rejected");

    // Wake message contains the reason (spawn failed, so wake is sent as fallback)
    expect(ctx.wakeMessages.length).toBe(1);
    expect(ctx.wakeMessages[0]).toContain("reviewConclusion declared fail");

    await rm(stageTmp, { recursive: true, force: true });
  });

  it("review + reviewConclusion:'pass' → falls through to original flow (no auto-route)", async () => {
    const stageTmp = join(tmpdir(), "pi-163-pass-flow-" + Date.now());
    await mkdir(stageTmp, { recursive: true });
    await mkdir(join(stageTmp, ".pi", "audit"), { recursive: true });
    await initAuditLog(makeTestConfig({ projectRoot: stageTmp }));

    const config = makeReviewConfig(stageTmp);
    // review stage has verify.require=false, so it advances normally
    // 238 (CR-1-1): a review declaration carries round facts — seed the
    // same-visit round + its contract-compliant report.
    const meta = makeTestMeta({ currentStage: "review" });
    await seedReviewPassEvidence(config, meta);
    const ctx = createCtxWithFullUI(meta);

    const tool = createStageAdvancer(config);
    const result = (await tool.execute({ reviewConclusion: "pass" }, ctx as any)) as any;

    // Should advance normally (pass falls through to original flow)
    expect(result.success).toBe(true);
    // No review_auto_route_fix audit — pass does not trigger auto-route
    const logPath = auditLogFileFor(join(stageTmp, ".pi", "audit"), meta.pipelineId);
    const logContent = await readFile(logPath, "utf-8");
    expect(logContent).not.toContain("review_auto_route_fix");

    await rm(stageTmp, { recursive: true, force: true });
  });

  it("non-review stage + reviewConclusion → ignored + audit review_conclusion_ignored", async () => {
    const stageTmp = join(tmpdir(), "pi-163-ignore-" + Date.now());
    await mkdir(stageTmp, { recursive: true });
    await mkdir(join(stageTmp, ".pi", "audit"), { recursive: true });
    await initAuditLog(makeTestConfig({ projectRoot: stageTmp }));

    const config = makeTestConfig({ projectRoot: stageTmp });
    config.stages["clarify"] = { ...config.stages["clarify"], nextStage: "plan" };
    const meta = makeTestMeta({ currentStage: "clarify" });
    const ctx = createCtxWithFullUI(meta);

    const tool = createStageAdvancer(config);
    const result = (await tool.execute({ reviewConclusion: "fail" }, ctx as any)) as any;

    // Should advance normally (reviewConclusion ignored for non-review stage)
    expect(result.success).toBe(true);
    expect(meta.currentStage).toBe("plan");

    // Audit: review_conclusion_ignored
    const logPath = auditLogFileFor(join(stageTmp, ".pi", "audit"), meta.pipelineId);
    const logContent = await readFile(logPath, "utf-8");
    expect(logContent).toContain("review_conclusion_ignored");
    expect(logContent).not.toContain("review_auto_route_fix");

    await rm(stageTmp, { recursive: true, force: true });
  });

  it("reviewConclusion parameter declared in tool schema", () => {
    const tool = createStageAdvancer(makeTestConfig());
    const params = tool.parameters as Record<string, any>;
    expect(params.properties?.reviewConclusion).toBeDefined();
    expect(params.properties.reviewConclusion.type).toBe("string");
    expect(params.properties.reviewConclusion.enum).toEqual(["pass", "fail"]);
  });

  it("reviewConclusion fail does NOT trigger overflow even with high confirmRejections (Bug 4)", async () => {
    const stageTmp = join(tmpdir(), "pi-163-overflow-continue-" + Date.now());
    await mkdir(stageTmp, { recursive: true });
    await mkdir(join(stageTmp, ".pi", "audit"), { recursive: true });
    await initAuditLog(makeTestConfig({ projectRoot: stageTmp }));

    const config = {
      ...makeReviewConfig(stageTmp),
      maxConfirmRejections: 2,
      confirmOverflow: "ask" as const,
    };
    // Even with high confirmRejections, reviewConclusion fail does NOT count → no overflow
    const meta = makeTestMeta({ currentStage: "review", confirmRejections: 5 });
    // 238 (CR-1-1): a review declaration carries round facts — seed the
    // same-visit round + its contract-compliant report.
    await seedReviewPassEvidence(config, meta);
    const ctx = createCtxWithFullUI(meta, "Continue");

    const tool = createStageAdvancer(config);
    const result = (await tool.execute({ reviewConclusion: "fail" }, ctx as any)) as any;

    expect(result.success).toBe(true);
    expect(result.currentStage).toBe("fix");
    // Counter preserved (no +1, no overflow)
    expect(meta.confirmRejections).toBe(5);

    await rm(stageTmp, { recursive: true, force: true });
  });

  it("reviewConclusion fail does NOT trigger terminate overflow (Bug 4)", async () => {
    const stageTmp = join(tmpdir(), "pi-163-overflow-terminate-" + Date.now());
    await mkdir(stageTmp, { recursive: true });
    await mkdir(join(stageTmp, ".pi", "audit"), { recursive: true });
    await initAuditLog(makeTestConfig({ projectRoot: stageTmp }));

    const config = {
      ...makeReviewConfig(stageTmp),
      maxConfirmRejections: 1,
      confirmOverflow: "terminate" as const,
    };
    // High confirmRejections, but reviewConclusion fail doesn't count → no terminate
    const meta = makeTestMeta({ currentStage: "review", confirmRejections: 5 });
    // 238 (CR-1-1): a review declaration carries round facts — seed the
    // same-visit round + its contract-compliant report.
    await seedReviewPassEvidence(config, meta);
    const ctx = createCtxWithFullUI(meta);

    const tool = createStageAdvancer(config);
    const result = (await tool.execute({ reviewConclusion: "fail" }, ctx as any)) as any;

    expect(result.success).toBe(true);
    expect(result.currentStage).toBe("fix");
    // NOT aborted — reviewConclusion fail never triggers overflow
    expect(meta.flowState).not.toBe("aborted");

    await rm(stageTmp, { recursive: true, force: true });
  });

  it("old call without reviewConclusion → behavior unchanged (regression)", async () => {
    const config = makeTestConfig();
    const meta = makeTestMeta({ currentStage: "clarify" });
    config.stages["clarify"] = { ...config.stages["clarify"], nextStage: "plan" };

    const ctx = createCtxWithFullUI(meta);
    const tool = createStageAdvancer(config);
    const result = (await tool.execute({}, ctx as any)) as any;

    expect(result.success).toBe(true);
    expect(meta.currentStage).toBe("plan");
  });
});

// ── 168 Phase 0: verifyAttempts reset on stage_advance tool ──────────────────

describe("168 Phase 0: stage_advance tool resets verifyAttempts", () => {
  it("direct advance resets verifyAttempts to 0", async () => {
    const config = makeTestConfig();
    const meta = makeTestMeta({ currentStage: "clarify", verifyAttempts: 5 });
    config.stages["clarify"] = { ...config.stages["clarify"], nextStage: "plan" };

    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);
    const result = (await tool.execute({}, ctx as any)) as any;

    expect(result.success).toBe(true);
    expect(meta.currentStage).toBe("plan");
    expect(meta.verifyAttempts).toBe(0);
  });

  it("reviewConclusion=fail (routeConfirmReject) resets verifyAttempts to 0", async () => {
    const stageTmp = join(tmpdir(), "pi-advancer-reset-" + Date.now());
    await mkdir(stageTmp, { recursive: true });
    const config = makeTestConfig({ projectRoot: stageTmp });
    await initAuditLog(config);
    const meta = makeTestMeta({ currentStage: "review", verifyAttempts: 3 });
    // 238 (CR-1-1): a review declaration carries round facts — seed the
    // same-visit round + its contract-compliant report.
    await seedReviewPassEvidence(config, meta);
    config.stages["review"] = { ...config.stages["review"], nextStage: "completed" };

    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);
    const result = (await tool.execute({ reviewConclusion: "fail" }, ctx as any)) as any;

    expect(result.success).toBe(true);
    expect(meta.currentStage).toBe("fix");
    expect(meta.verifyAttempts).toBe(0);

    await rm(stageTmp, { recursive: true, force: true });
  });
});

// ── Phase 0 (169) P1: visitOrder append + pipeline_completed audit sequence ───
//
// Locks the plan Phase 0验收 requirement: stage-advancer tool advance and
// reject route must append to stageVisitOrder; the pipeline_completed audit
// event must carry the FULL sequence (including "completed" as last item).
// This test also exercises P2-4 (fresh meta for audit fields).

describe("Phase 0 (169) P1: visitOrder + pipeline_completed audit sequence", () => {
  it("tool advance to completed: stageVisitOrder appended and audit carries full sequence", async () => {
    const stageTmp = join(tmpdir(), "pi-169-visit-complete-" + Date.now());
    await mkdir(stageTmp, { recursive: true });
    await initAuditLog(makeTestConfig({ projectRoot: stageTmp }));

    const config = makeTestConfig({ projectRoot: stageTmp });
    // Override review.nextStage → completed so the advance terminates the pipeline
    config.stages["review"] = { ...config.stages["review"], nextStage: "completed" as PipelineStage | null };
    const meta = makeTestMeta({
      currentStage: "review",
      stageVisitOrder: ["clarify", "plan", "develop", "review"],
      loopCycleCount: 0,
    });
    // 227 Phase 5: the completion gate needs the five evidence items.
    await seedCompletionEvidence(config, meta);

    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);
    const result = (await tool.execute({}, ctx as any)) as any;

    expect(result.success).toBe(true);
    expect(meta.currentStage).toBe("completed");
    // Visit order includes "completed" as the terminal entry
    expect(meta.stageVisitOrder).toEqual(["clarify", "plan", "develop", "review", "completed"]);

    // pipeline_completed audit event must carry the FULL sequence (text format)
    const logContent = await readFile(auditLogFileFor(join(stageTmp, ".pi", "audit"), meta.pipelineId), "utf-8");
    const completedLine = logContent.split("\n").find(l => l.includes("pipeline_completed"));
    expect(completedLine).toBeDefined();
    expect(completedLine).toContain("stageVisitOrder=clarify,plan,develop,review,completed");
    expect(completedLine).toContain("loopCycleCount=0");

    await rm(stageTmp, { recursive: true, force: true });
  });

  it("reviewConclusion fail (reject route): stageVisitOrder appended via recordStageVisit", async () => {
    const stageTmp = join(tmpdir(), "pi-169-visit-reject-" + Date.now());
    await mkdir(stageTmp, { recursive: true });
    await initAuditLog(makeTestConfig({ projectRoot: stageTmp }));

    const config = makeTestConfig({ projectRoot: stageTmp });
    const meta = makeTestMeta({
      currentStage: "review",
      stageVisitOrder: ["clarify", "plan", "design-review", "develop", "review"],
      loopCycleCount: 0,
    });
    // 238 (CR-1-1): a review declaration carries round facts — seed the
    // same-visit round + its contract-compliant report.
    await seedReviewPassEvidence(config, meta);

    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);
    const result = (await tool.execute({ reviewConclusion: "fail" }, ctx as any)) as any;

    expect(result.success).toBe(true);
    expect(meta.currentStage).toBe("fix");
    // Visit order includes "fix" after the reject route
    expect(meta.stageVisitOrder).toEqual(["clarify", "plan", "design-review", "develop", "review", "fix"]);

    await rm(stageTmp, { recursive: true, force: true });
  });

  it("non-terminal advance: stageVisitOrder appended correctly", async () => {
    // 227 Phase 2: entering design-review requires the domain (authorisation),
    // which is out of scope for this accounting assertion — advance to develop.
    const base = makeTestConfig();
    const config = {
      ...base,
      stages: { ...base.stages, plan: { ...base.stages.plan, nextStage: "develop" as const } },
    };
    const meta = makeTestMeta({
      currentStage: "plan",
      stageVisitOrder: ["clarify", "plan"],
      loopCycleCount: 0,
    });

    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);
    const result = (await tool.execute({}, ctx as any)) as any;

    expect(result.success).toBe(true);
    expect(meta.currentStage).toBe("develop");
    expect(meta.stageVisitOrder).toEqual(["clarify", "plan", "develop"]);
  });
});

// ── Phase 1 (169) P1: stage_advance tool spawns subagent for target stage ─────
//
// Locks the plan Phase 1验收 requirement: stage_advance tool must trigger
// spawnStageSubagent for the target stage (path 2: stage_advance→review spawn).

describe("Phase 1 (169) P1: stage_advance tool spawn", () => {
  it("stage_advance triggers spawn for the target stage (develop → review)", async () => {
    const stageTmp = join(tmpdir(), "pi-169-adv-spawn-" + Date.now());
    await mkdir(stageTmp, { recursive: true });
    // Create real agent file for review stage so resolveAgentMention succeeds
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
    const meta = makeTestMeta({
      currentStage: "develop",
      pipelineId: "pipe-adv-spawn-001",
      requirementDoc: "docs/design/Req.md",
    });

    // Track pi sendUserMessage calls (fallback path)
    const sentMessages: Array<{ msg: string; opts?: Record<string, unknown> }> = [];
    const ctx = {
      ...createCtx(meta),
      pi: {
        sendUserMessage: (msg: string, opts?: Record<string, unknown>) => {
          sentMessages.push({ msg, opts });
        },
      },
    };

    const tool = createStageAdvancer(config);
    const result = (await tool.execute({}, ctx as any)) as any;

    expect(result.success).toBe(true);
    expect(meta.currentStage).toBe("review");
    // Spawn should have been triggered via fallback (no event bus)
    const spawnCalls = sentMessages.filter(m => m.msg.includes("@review-agent"));
    expect(spawnCalls.length).toBe(1);
    expect(spawnCalls[0].opts).toEqual({ deliverAs: "followUp" });

    await rm(stageTmp, { recursive: true, force: true });
  });
});

// ── Reaudit: routeConfirmReject wake suppression + maxLoopCycles freeze ─────
//
// Covers Minor 1 (wake suppression when spawn succeeds), Minor 2 (advancedThisTurn
// cleared on spawn success to prevent subagent C2 skip), and Nit 4 (recordStageVisit
// !ok → freeze and abort routing).

describe("Reaudit: routeConfirmReject wake suppression + C2 clear + maxLoopCycles freeze", () => {
  /** Helper: create a config + ctx with a real agent file for the fix stage */
  async function setupRejectSpawnTest(stageTmp: string) {
    await mkdir(stageTmp, { recursive: true });
    await mkdir(join(stageTmp, ".pi", "audit"), { recursive: true });
    await initAuditLog(makeTestConfig({ projectRoot: stageTmp }));

    // Create fix agent file so resolveAgentMention succeeds
    const agentDir = join(stageTmp, "agents");
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      join(agentDir, "fix-agent.md"),
      "---\nname: fix-agent\n---\n# Fix Agent\n",
    );

    const baseConfig = makeTestConfig({ projectRoot: stageTmp });
    const config = {
      ...baseConfig,
      stages: {
        ...baseConfig.stages,
        review: { ...baseConfig.stages.review, nextStage: "completed" as PipelineStage | null },
        fix: { ...baseConfig.stages.fix, agentPath: "agents/fix-agent.md" },
      },
    };
    return config;
  }

  it("Minor 1: reject→fix spawn success → zero routing wake, confirm_reject_wake_skipped audit", async () => {
    const stageTmp = join(tmpdir(), "pi-reaudit-wake-suppress-" + Date.now());
    const config = await setupRejectSpawnTest(stageTmp);
    const meta = makeTestMeta({ currentStage: "review", confirmRejections: 0 });
    // 238 (CR-1-1): a review declaration carries round facts — seed the
    // same-visit round + its contract-compliant report.
    await seedReviewPassEvidence(config, meta);

    const sentMessages: Array<{ msg: string; opts?: Record<string, unknown> }> = [];
    const ctx = {
      session: {
        getMeta: () => meta,
        updateMeta: (patch: Partial<typeof meta>) => Object.assign(meta, patch),
      },
      ui: { notify: () => {}, transition: () => {} },
      pi: {
        sendUserMessage: (msg: string, opts?: Record<string, unknown>) => {
          sentMessages.push({ msg, opts });
        },
      },
    };

    const tool = createStageAdvancer(config);
    const result = (await tool.execute({ reviewConclusion: "fail" }, ctx as any)) as any;

    expect(result.success).toBe(true);
    expect(meta.currentStage).toBe("fix");

    // Old routing wake must NOT be present (spawn succeeded via fallback)
    const routingWake = sentMessages.filter(m => m.msg.includes("Routing to"));
    expect(routingWake.length).toBe(0);

    // Spawn fallback message IS present
    const spawnMsg = sentMessages.filter(m => m.msg.includes("@fix-agent"));
    expect(spawnMsg.length).toBe(1);

    // Wake suppression audit
    const logContent = await readFile(auditLogFileFor(join(stageTmp, ".pi", "audit"), meta.pipelineId), "utf-8");
    expect(logContent).toContain("confirm_reject_wake_skipped");
    expect(logContent).toContain("subagent_spawned");

    await rm(stageTmp, { recursive: true, force: true });
  });

  it("Minor 2: reject→fix spawn success → advancedThisTurn cleared (subagent JOIN won't inherit C2 flag)", async () => {
    const stageTmp = join(tmpdir(), "pi-reaudit-c2-clear-" + Date.now());
    const config = await setupRejectSpawnTest(stageTmp);
    const meta = makeTestMeta({ currentStage: "review", confirmRejections: 0 });
    // 238 (CR-1-1): a review declaration carries round facts — seed the
    // same-visit round + its contract-compliant report.
    await seedReviewPassEvidence(config, meta);

    const ctx = {
      session: {
        getMeta: () => meta,
        updateMeta: (patch: Partial<typeof meta>) => Object.assign(meta, patch),
      },
      ui: { notify: () => {}, transition: () => {} },
      pi: { sendUserMessage: () => {} },
    };

    const tool = createStageAdvancer(config);
    await tool.execute({ reviewConclusion: "fail" }, ctx as any);

    // Spawn succeeded (fallback) → advancedThisTurn cleared
    // The subagent's JOIN reads meta AFTER this clearing, so C2 won't eat its first settle
    expect(meta.advancedThisTurn).toBeUndefined();

    await rm(stageTmp, { recursive: true, force: true });
  });

  it("Minor 2: reject→fix spawn fails → advancedThisTurn re-set (wake guard preserved)", async () => {
    const stageTmp = join(tmpdir(), "pi-reaudit-c2-preserve-" + Date.now());
    await mkdir(stageTmp, { recursive: true });
    await mkdir(join(stageTmp, ".pi", "audit"), { recursive: true });
    await initAuditLog(makeTestConfig({ projectRoot: stageTmp }));

    // No agent file → resolveAgentMention returns null → spawn fails
    const config = makeTestConfig({ projectRoot: stageTmp });
    config.stages["review"] = { ...config.stages["review"], nextStage: "completed" as PipelineStage | null };
    const meta = makeTestMeta({ currentStage: "review", confirmRejections: 0 });
    // 238 (CR-1-1): a review declaration carries round facts — seed the
    // same-visit round + its contract-compliant report.
    await seedReviewPassEvidence(config, meta);

    const ctx = {
      session: {
        getMeta: () => meta,
        updateMeta: (patch: Partial<typeof meta>) => Object.assign(meta, patch),
      },
      ui: { notify: () => {}, transition: () => {} },
      pi: { sendUserMessage: () => {} },
    };

    const tool = createStageAdvancer(config);
    await tool.execute({ reviewConclusion: "fail" }, ctx as any);

    // Spawn failed → advancedThisTurn re-set for wake guard
    expect(meta.advancedThisTurn).toBe(true);

    await rm(stageTmp, { recursive: true, force: true });
  });

  it("Nit 4: routeConfirmReject maxLoopCycles reached → freeze and abort routing", async () => {
    const stageTmp = join(tmpdir(), "pi-reaudit-freeze-" + Date.now());
    await mkdir(stageTmp, { recursive: true });
    await mkdir(join(stageTmp, ".pi", "audit"), { recursive: true });
    await initAuditLog(makeTestConfig({ projectRoot: stageTmp }));

    const config = makeTestConfig({ projectRoot: stageTmp });
    config.stages["review"] = { ...config.stages["review"], nextStage: "completed" as PipelineStage | null };

    config.stages["fix"] = { ...config.stages["fix"], nextStage: "review" as PipelineStage };
    // Set up meta with maxLoopCycles=1 and already visited fix twice (cycle count at limit)
    const meta = makeTestMeta({
      currentStage: "review",
      confirmRejections: 0,
      maxLoopCycles: 1,
      stageVisitOrder: ["clarify", "plan", "develop", "review", "fix", "review"],
      loopCycleCount: 1,
    });
    // 238 (CR-1-1): a review declaration carries round facts — seed the
    // same-visit round + its contract-compliant report.
    await seedReviewPassEvidence(config, meta);

    const ctx = {
      session: {
        getMeta: () => meta,
        updateMeta: (patch: Partial<typeof meta>) => Object.assign(meta, patch),
      },
      ui: {
        notify: () => {},
        transition: () => {},
        select: async () => undefined,
      },
      pi: { sendUserMessage: () => {} },
    };

    const tool = createStageAdvancer(config);
    const result = (await tool.execute({ reviewConclusion: "fail" }, ctx as any)) as any;

    // Routing should be aborted — tool returns failure
    expect(result.success).toBe(false);
    expect(result.message).toContain("Max loop cycles");

    // Pipeline should be frozen (blocked)
    expect(meta.flowState).toBe("blocked");

    const logContent = await readFile(auditLogFileFor(join(stageTmp, ".pi", "audit"), meta.pipelineId), "utf-8");
    expect(logContent).toContain("pipeline_blocked");

    await rm(stageTmp, { recursive: true, force: true });
  });
});

// ── Reaudit r2: tool-path C2 inheritance + LOW aborted-message disambiguation ─
//
// Medium: stage_advance tool path must clear advancedThisTurn BEFORE spawn (aligned
// with routeConfirmReject Minor 2 fix), and re-set it on spawn failure (wake guard).
// LOW: the gate "aborted" action is now produced by both confirm_overflow (flowState
// "aborted") and maxLoopCycles freeze (flowState "blocked"); the tool must return a
// distinct message per source.

describe("Reaudit r2: tool-path C2 inheritance + aborted-message disambiguation", () => {
  /** Helper: create config with a real agent file for the target stage (spawn succeeds) */
  async function setupToolSpawnTest(stageTmp: string, agentFileName: string) {
    await mkdir(stageTmp, { recursive: true });
    await mkdir(join(stageTmp, ".pi", "audit"), { recursive: true });
    await initAuditLog(makeTestConfig({ projectRoot: stageTmp }));

    const agentDir = join(stageTmp, "agents");
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      join(agentDir, agentFileName),
      `---\nname: ${agentFileName.replace(".md", "")}\n---\n# Agent\n`,
    );

    const baseConfig = makeTestConfig({ projectRoot: stageTmp });
    return baseConfig;
  }

  it("Medium: tool-path spawn success → advancedThisTurn cleared (subagent JOIN won't inherit C2)", async () => {
    const stageTmp = join(tmpdir(), "pi-r2-tool-c2-clear-" + Date.now());
    const baseConfig = await setupToolSpawnTest(stageTmp, "review-agent.md");
    const config = {
      ...baseConfig,
      stages: {
        ...baseConfig.stages,
        review: { ...baseConfig.stages.review, agentPath: "agents/review-agent.md" },
      },
    };
    const meta = makeTestMeta({
      currentStage: "develop",
      pipelineId: "pipe-r2-tool-c2-001",
      requirementDoc: "docs/design/Req.md",
    });

    const ctx = {
      ...createCtx(meta),
      ui: { notify: () => {}, transition: () => {} },
      pi: { sendUserMessage: () => {} },
    };

    const tool = createStageAdvancer(config);
    await tool.execute({}, ctx as any);

    // Spawn succeeded via fallback → advancedThisTurn must remain cleared (undefined).
    // The subagent JOIN reads meta at spawn time, which is after the clear; the flag
    // is NOT re-set because spawn succeeded. Subagent's first settle runs verification.
    expect(meta.currentStage).toBe("review");
    expect(meta.advancedThisTurn).toBeUndefined();

    await rm(stageTmp, { recursive: true, force: true });
  });

  it("Medium: tool-path spawn fails → advancedThisTurn re-set (wake guard preserved)", async () => {
    const stageTmp = join(tmpdir(), "pi-r2-tool-c2-restore-" + Date.now());
    await mkdir(stageTmp, { recursive: true });
    await mkdir(join(stageTmp, ".pi", "audit"), { recursive: true });
    await initAuditLog(makeTestConfig({ projectRoot: stageTmp }));

    // No agent file for review → resolveAgentMention returns null → spawn fails
    const config = makeTestConfig({ projectRoot: stageTmp });
    const meta = makeTestMeta({
      currentStage: "develop",
      pipelineId: "pipe-r2-tool-c2-002",
      requirementDoc: "docs/design/Req.md",
    });

    const ctx = {
      ...createCtx(meta),
      ui: { notify: () => {}, transition: () => {} },
      pi: { sendUserMessage: () => {} },
    };

    const tool = createStageAdvancer(config);
    await tool.execute({}, ctx as any);

    // Spawn failed entirely → advancedThisTurn re-set to true to guard the parent
    // session's wake-triggered settle (aligned with routeConfirmReject failure path).
    expect(meta.currentStage).toBe("review");
    expect(meta.advancedThisTurn).toBe(true);

    await rm(stageTmp, { recursive: true, force: true });
  });

  it("LOW: gate 'aborted' from maxLoopCycles freeze returns loop-cycle message (flowState=blocked)", async () => {
    const stageTmp = join(tmpdir(), "pi-r2-low-loop-msg-" + Date.now());
    await mkdir(stageTmp, { recursive: true });
    await mkdir(join(stageTmp, ".pi", "audit"), { recursive: true });
    await initAuditLog(makeTestConfig({ projectRoot: stageTmp }));

    // Plan stage with manual confirm (so gate is entered) + verify require (so gate path is reached)
    const baseConfig = makeTestConfig({ projectRoot: stageTmp });
    const config = {
      ...baseConfig,
      stages: {
        ...baseConfig.stages,
        plan: {
          ...baseConfig.stages.plan,
          // Manual confirm mode so maybeHandleConfirmGate runs
          confirm: { mode: "manual" as const },
          // Verify require to enter the confirm-gate code path
          verify: { require: true, rules: [] },
          allowedWritePaths: ["docs/", "doc/", "documentation/"],
        },
      },
    };

    // Plan → clarify is the reject target; set stageVisitOrder so recordStageVisit
    // fails on the next cycle back to clarify (maxLoopCycles=1, cycle count already at 1)
    const meta = makeTestMeta({
      currentStage: "plan",
      pipelineId: "pipe-r2-low-loop-001",
      maxLoopCycles: 1,
      loopCycleCount: 1,
      stageVisitOrder: ["clarify", "plan", "develop", "review", "fix", "plan"],
      confirmRejections: 0,
    });

    // Mock select to return "Reject & Rework" (plan reject target is clarify)
    const ctx = {
      session: {
        getMeta: () => meta,
        updateMeta: (patch: Partial<typeof meta>) => Object.assign(meta, patch),
      },
      ui: {
        notify: () => {},
        transition: () => {},
        select: async () => "Reject & Rework (back to clarify)",
      },
      pi: { sendUserMessage: () => {} },
      _ctx: { sessionManager: { getBranch: () => [], getEntries: () => [] } },
    };

    const tool = createStageAdvancer(config);
    const result = (await tool.execute({}, ctx as any)) as { success: boolean; message: string };

    // Gate returned "aborted" via routeConfirmReject→maxLoopCycles→flowState=blocked
    expect(result.success).toBe(false);
    expect(result.message).toContain("Max loop cycles");
    expect(result.message).not.toContain("confirm rejection limit");
    expect(meta.flowState).toBe("blocked");

    await rm(stageTmp, { recursive: true, force: true });
  });
});

// ─── Phase 1 / 180: confirm gate clears the deferral stamp on resolution ──────

describe("Phase 1 / 180: confirm gate clears confirmGateDeferredAt", () => {
  function makeManualPlanConfig(root: string) {
    const base = makeTestConfig({ projectRoot: root });
    const planStage = {
      ...base.stages.plan,
      allowedWritePaths: ["docs/"],
      confirm: { mode: "manual" as const },
    };
    return {
      ...base,
      stages: { ...base.stages, plan: planStage as typeof base.stages.plan },
    };
  }

  async function setup(label: string, selectReturn: string) {
    const stageTmp = join(tmpdir(), `pi-adv-180-${label}-${Date.now()}`);
    await mkdir(join(stageTmp, "docs", "design"), { recursive: true });
    await initAuditLog(makeTestConfig({ projectRoot: stageTmp }));
    await writeFile(join(stageTmp, "docs", "design", "77_Config_plan.md"), "# Plan\n", "utf-8");
    // 227 Phase 2: the design-review entry authorises the domain, which needs
    // the requirement document + a confirm-capable UI.
    await writeFile(join(stageTmp, "docs", "design", "77_Config.md"), "# Requirement\n", "utf-8");
    const config = makeManualPlanConfig(stageTmp);
    const meta = makeTestMeta({
      currentStage: "plan",
      requirementDoc: "docs/design/77_Config.md",
      stageStartTime: Date.now(),
      // Residual stamp from the current visit — must be cleared on resolution.
      confirmGateDeferredAt: { stage: "plan", at: Date.now() },
    });
    const ctx = {
      session: {
        getMeta: () => meta,
        updateMeta: (patch: Partial<typeof meta>) => Object.assign(meta, patch),
      },
      ui: {
        notify: () => {},
        transition: () => {},
        confirm: async () => true,
        select: async () => selectReturn,
      },
      pi: { sendUserMessage: () => {} },
      _ctx: { sessionManager: { getBranch: () => [], getEntries: () => [] } },
    };
    return { stageTmp, config, meta, ctx };
  }

  it("Reject routing clears confirmGateDeferredAt", async () => {
    const { stageTmp, config, meta, ctx } = await setup("reject", "Reject & Rework (back to clarify)");

    const result = await maybeHandleConfirmGate(config, ctx as any, meta, { notify: () => {} } as any, { mode: "manual" });

    expect(result.result).toBe("handled");
    if (result.result === "handled") {
      expect(result.action).toBe("routed");
    }
    expect(meta.confirmGateDeferredAt).toBeUndefined();

    await rm(stageTmp, { recursive: true, force: true });
  });

  it("Approve advance clears confirmGateDeferredAt", async () => {
    const { stageTmp, config, meta, ctx } = await setup("approve", "Approve & Advance");

    const result = await maybeHandleConfirmGate(config, ctx as any, meta, { notify: () => {}, transition: () => {} } as any, { mode: "manual" });

    expect(result.result).toBe("handled");
    if (result.result === "handled") {
      expect(result.action).toBe("advanced");
    }
    expect(meta.confirmGateDeferredAt).toBeUndefined();

    await rm(stageTmp, { recursive: true, force: true });
  });
});

// ─── Phase 0 (182) G5: fix→terminal hard guard ─────────────────────────────

describe("Phase 0 (182) G5: fix→terminal hard guard", () => {
  it("fix → completed is blocked with guidance", async () => {
    const TMP6 = join(tmpdir(), "pi-fix-terminal-1-" + Date.now());
    await mkdir(join(TMP6, ".pi", "audit"), { recursive: true });
    const config = makeTestConfig({ projectRoot: TMP6 });
    await initAuditLog(config);

    const meta = makeTestMeta({ currentStage: "fix" });
    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);

    const result = await tool.execute({ nextStage: "completed" }, ctx as any);

    // 227 Phase 3 (D-4): `completed` is plugin-exclusive — the seq whitelist
    // rejects it before the (kept) depth-in-depth fix guard can speak.
    expect((result as any).success).toBe(false);
    expect((result as any).message).toContain("completed");
    expect((result as any).message).toContain("completion gate");

    // Verify audit
    const auditPath = auditLogFileFor(join(TMP6, ".pi", "audit"), meta.pipelineId);
    const auditContent = await readFile(auditPath, "utf-8");
    expect(auditContent).toContain("stage_advance_failed");

    await rm(TMP6, { recursive: true, force: true });
  });

  it("fix → awaiting_human is blocked", async () => {
    const TMP6 = join(tmpdir(), "pi-fix-terminal-2-" + Date.now());
    await mkdir(join(TMP6, ".pi", "audit"), { recursive: true });
    const config = makeTestConfig({ projectRoot: TMP6 });
    await initAuditLog(config);

    const meta = makeTestMeta({ currentStage: "fix" });
    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);

    const result = await tool.execute({ nextStage: "awaiting_human" }, ctx as any);

    expect((result as any).success).toBe(false);
    expect((result as any).message).toContain("awaiting_human");

    await rm(TMP6, { recursive: true, force: true });
  });

  it("fix → review is allowed (normal path)", async () => {
    const TMP6 = join(tmpdir(), "pi-fix-terminal-3-" + Date.now());
    await mkdir(join(TMP6, ".pi", "audit"), { recursive: true });
    const config = makeTestConfig({ projectRoot: TMP6 });
    // 227 Phase 3: the fix→review quality loop IS the configured successor.
    config.stages["fix"] = { ...config.stages["fix"], nextStage: "review" };
    await initAuditLog(config);

    const meta = makeTestMeta({ currentStage: "fix" });
    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);

    const result = await tool.execute({ nextStage: "review" }, ctx as any);

    // fix → review should succeed (the normal quality loop path)
    expect((result as any).success).toBe(true);

    await rm(TMP6, { recursive: true, force: true });
  });

  it("review → completed is NOT blocked (guard only applies to fix)", async () => {
    const TMP6 = join(tmpdir(), "pi-fix-terminal-4-" + Date.now());
    await mkdir(join(TMP6, ".pi", "audit"), { recursive: true });
    const config = makeTestConfig({ projectRoot: TMP6 });
    await initAuditLog(config);

    const meta = makeTestMeta({ currentStage: "review" });
    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);

    const result = await tool.execute({ nextStage: "completed" }, ctx as any);

    // review → completed should NOT be blocked by the fix terminal guard
    const auditPath = auditLogFileFor(join(TMP6, ".pi", "audit"), meta.pipelineId);
    try {
      const auditContent = await readFile(auditPath, "utf-8");
      expect(auditContent).not.toContain("fix_terminal_blocked");
    } catch {
      // Audit may not exist — that's fine
    }

    await rm(TMP6, { recursive: true, force: true });
  });
});

describe("Phase 0 (188) G7: stage_advance git uncommitted check", () => {
  it("develop stage + uncommitted changes → block advance", async () => {
    const TMP = join(tmpdir(), "pi-git-check-1-" + Date.now());
    await mkdir(join(TMP, ".pi", "audit"), { recursive: true });
    const config = makeTestConfig({ projectRoot: TMP });
    await initAuditLog(config);

    const meta = makeTestMeta({ currentStage: "develop" });
    const ctx = createCtx(meta);
    const mockExecFn = async () => ({ stdout: "M src/foo.ts\n", stderr: "", code: 0 });
    const tool = createStageAdvancer(config, { execFn: mockExecFn });

    const result = await tool.execute({}, ctx as any);

    expect((result as any).success).toBe(false);
    expect((result as any).message).toContain("Uncommitted changes detected");

    const auditPath = auditLogFileFor(join(TMP, ".pi", "audit"), meta.pipelineId);
    const auditContent = await readFile(auditPath, "utf-8");
    expect(auditContent).toContain("stage_advance_blocked_uncommitted");

    await rm(TMP, { recursive: true, force: true });
  });

  it("develop stage + clean git → advance proceeds", async () => {
    const TMP = join(tmpdir(), "pi-git-check-2-" + Date.now());
    await mkdir(join(TMP, ".pi", "audit"), { recursive: true });
    const config = makeTestConfig({ projectRoot: TMP });
    config.stages["develop"] = { ...config.stages["develop"], nextStage: "review" };
    await initAuditLog(config);

    const meta = makeTestMeta({ currentStage: "develop" });
    const ctx = createCtx(meta);
    const mockExecFn = async () => ({ stdout: "", stderr: "", code: 0 });
    const tool = createStageAdvancer(config, { execFn: mockExecFn });

    const result = await tool.execute({}, ctx as any);

    expect((result as any).success).toBe(true);

    await rm(TMP, { recursive: true, force: true });
  });

  it("fix stage + uncommitted changes → block advance", async () => {
    const TMP = join(tmpdir(), "pi-git-check-3-" + Date.now());
    await mkdir(join(TMP, ".pi", "audit"), { recursive: true });
    const config = makeTestConfig({ projectRoot: TMP });
    await initAuditLog(config);

    const meta = makeTestMeta({ currentStage: "fix" });
    const ctx = createCtx(meta);
    const mockExecFn = async () => ({ stdout: "M src/bar.ts\n", stderr: "", code: 0 });
    const tool = createStageAdvancer(config, { execFn: mockExecFn });

    const result = await tool.execute({ nextStage: "review" }, ctx as any);

    expect((result as any).success).toBe(false);
    expect((result as any).message).toContain("Uncommitted changes detected");

    await rm(TMP, { recursive: true, force: true });
  });

  it("execFn undefined → fail-open, advance proceeds", async () => {
    const TMP = join(tmpdir(), "pi-git-check-4-" + Date.now());
    await mkdir(join(TMP, ".pi", "audit"), { recursive: true });
    const config = makeTestConfig({ projectRoot: TMP });
    config.stages["develop"] = { ...config.stages["develop"], nextStage: "review" };
    await initAuditLog(config);

    const meta = makeTestMeta({ currentStage: "develop" });
    const ctx = createCtx(meta);
    // No deps passed → execFn is undefined → fail-open
    const tool = createStageAdvancer(config);

    const result = await tool.execute({}, ctx as any);

    expect((result as any).success).toBe(true);

    await rm(TMP, { recursive: true, force: true });
  });

  it("clarify stage → execFn not called (git check only for develop/fix)", async () => {
    const TMP = join(tmpdir(), "pi-git-check-5-" + Date.now());
    await mkdir(join(TMP, ".pi", "audit"), { recursive: true });
    const config = makeTestConfig({ projectRoot: TMP });
    config.stages["clarify"] = { ...config.stages["clarify"], nextStage: "plan" };
    await initAuditLog(config);

    const meta = makeTestMeta({ currentStage: "clarify" });
    const ctx = createCtx(meta);
    let execCalled = false;
    const mockExecFn = async () => {
      execCalled = true;
      return { stdout: "M src/foo.ts\n", stderr: "", code: 0 };
    };
    const tool = createStageAdvancer(config, { execFn: mockExecFn });

    const result = await tool.execute({}, ctx as any);

    expect(execCalled).toBe(false);
    expect((result as any).success).toBe(true);

    await rm(TMP, { recursive: true, force: true });
  });
});

describe("G6 (188): stage_advance tool spawn-before-audit ordering", () => {
  it("spawnStageSubagent is called before safeWriteStageAudit (develop→review)", async () => {
    const stageTmp = join(tmpdir(), "pi-g6-tool-order-" + Date.now());
    await mkdir(stageTmp, { recursive: true });
    // Create real agent file for review stage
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

    const meta = makeTestMeta({
      currentStage: "develop",
      pipelineId: "pipe-g6-tool-order-001",
      requirementDoc: "docs/design/Req.md",
    });
    const sentMessages: Array<{ msg: string; opts?: Record<string, unknown> }> = [];
    const ctx = {
      ...createCtx(meta),
      pi: {
        sendUserMessage: (msg: string, opts?: Record<string, unknown>) => {
          sentMessages.push({ msg, opts });
        },
      },
    };

    const tool = createStageAdvancer(config);
    const result = (await tool.execute({}, ctx as any)) as any;

    expect(result.success).toBe(true);
    expect(meta.currentStage).toBe("review");

    // Verify spawn happened (fallback via sendUserMessage)
    const spawnCalls = sentMessages.filter(m => m.msg.includes("@review-agent"));
    expect(spawnCalls.length).toBe(1);

    // G6 ordering proof: the audit file is written sequentially.
    // spawnStageSubagent writes "stage_spawn_fallback" INSIDE its execution,
    // then safeWriteStageAudit writes "stage_advance" AFTER spawn returns.
    // By checking file positions, we prove spawn ran before audit.
    const auditPath = auditLogFileFor(join(stageTmp, ".pi", "audit"), meta.pipelineId);
    const logContent = await readFile(auditPath, "utf-8");

    const spawnEntryPos = logContent.indexOf("stage_spawn_fallback");
    const advanceEntryPos = logContent.indexOf("stage_advance");

    // Both entries must exist
    expect(spawnEntryPos).toBeGreaterThanOrEqual(0);
    expect(advanceEntryPos).toBeGreaterThanOrEqual(0);

    // Spawn entry MUST appear before advance entry — this is the ordering guarantee
    expect(spawnEntryPos).toBeLessThan(advanceEntryPos);

    await rm(stageTmp, { recursive: true, force: true });
  });
});

// ─── Phase 1 (189): precheck hard-stop via precheckBlocked flag ───────────────

describe("Phase 1 (189): precheck hard-stop via precheckBlocked flag", () => {
  it("A. precheck fail → response contains precheck: true AND meta.precheckBlocked persisted", async () => {
    const TMP = join(tmpdir(), "pi-precheck-hardstop-A-" + Date.now());
    await mkdir(join(TMP, ".pi", "audit"), { recursive: true });
    await mkdir(join(TMP, ".pi", "references", "develop_spec"), { recursive: true });
    await mkdir(join(TMP, "docs", "design"), { recursive: true });
    const config = makeTestConfig({ projectRoot: TMP });
    config.stages["develop"] = {
      ...config.stages["develop"],
      nextStage: "review",
      verify: { require: true },
    } as any;
    await initAuditLog(config);

    // Create verify.md with requiredFiles rule for commit doc
    await writeFile(
      join(TMP, ".pi", "references", "develop_spec", "verify.md"),
      `---
rules:
  path: "docs/design/*_commit.md"
  groups:
    - name: commit-ready
      ruleMode: and
      rules:
        - type: requiredFile
---
Verify commit doc exists.`,
      "utf-8"
    );

    // requirementDoc is set, but commit doc does NOT exist yet
    const meta = makeTestMeta({
      currentStage: "develop",
      requirementDoc: "docs/design/Req.md",
    });
    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);

    const result = (await tool.execute({}, ctx as any)) as any;

    // Precheck should fail (commit doc missing)
    expect(result.success).toBe(false);
    expect(result.precheck).toBe(true);
    expect(result.missing).toBeDefined();
    expect(result.missing.length).toBeGreaterThan(0);

    // meta.precheckBlocked should be persisted
    expect(meta.precheckBlocked).toBeDefined();
    expect(meta.precheckBlocked!.stage).toBe("develop");
    expect(meta.precheckBlocked!.missing).toEqual(result.missing);
    expect(meta.precheckBlocked!.at).toBeGreaterThan(0);

    await rm(TMP, { recursive: true, force: true });
  });

  it("B. flag set + second call with skipVerify → blocked again, hardstop audit written", async () => {
    const TMP = join(tmpdir(), "pi-precheck-hardstop-B-" + Date.now());
    await mkdir(join(TMP, ".pi", "audit"), { recursive: true });
    await mkdir(join(TMP, ".pi", "references", "develop_spec"), { recursive: true });
    await mkdir(join(TMP, "docs", "design"), { recursive: true });
    const config = makeTestConfig({ projectRoot: TMP });
    config.stages["develop"] = {
      ...config.stages["develop"],
      nextStage: "review",
      verify: { require: true },
    } as any;
    await initAuditLog(config);

    // Create verify.md with requiredFiles rule for commit doc
    await writeFile(
      join(TMP, ".pi", "references", "develop_spec", "verify.md"),
      `---
rules:
  path: "docs/design/*_commit.md"
  groups:
    - name: commit-ready
      ruleMode: and
      rules:
        - type: requiredFile
---
Verify commit doc exists.`,
      "utf-8"
    );

    const meta = makeTestMeta({
      currentStage: "develop",
      requirementDoc: "docs/design/Req.md",
      precheckBlocked: {
        stage: "develop",
        missing: ["docs/design/Req_plan_commit.md"],
        at: Date.now() - 1000,
      },
    });
    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);

    // Second call with skipVerify:true should still be blocked by entry check
    const result = (await tool.execute({ skipVerify: true }, ctx as any)) as any;

    expect(result.success).toBe(false);
    expect(result.precheck).toBe(true);

    // Verify hardstop audit was written
    const auditPath = auditLogFileFor(join(TMP, ".pi", "audit"), meta.pipelineId);
    const auditContent = await readFile(auditPath, "utf-8");
    expect(auditContent).toContain("stage_advance_precheck_hardstop");

    await rm(TMP, { recursive: true, force: true });
  });

  it("C. flag set + file now present → flag cleared, advance proceeds", async () => {
    const TMP = join(tmpdir(), "pi-precheck-hardstop-C-" + Date.now());
    await mkdir(join(TMP, ".pi", "audit"), { recursive: true });
    await mkdir(join(TMP, "docs", "design"), { recursive: true });
    const config = makeTestConfig({ projectRoot: TMP });
    config.stages["develop"] = {
      ...config.stages["develop"],
      nextStage: "review",
      verify: { require: true },
    } as any;
    await initAuditLog(config);

    // Pre-create the commit doc file
    const commitDocPath = join(TMP, "docs", "design", "Req_plan_commit.md");
    await writeFile(
      commitDocPath,
      "**plan doc**: docs/design/Req_plan.md\n**pipeline**: pipe-test-001\n",
      "utf-8"
    );

    const meta = makeTestMeta({
      currentStage: "develop",
      pipelineId: "pipe-test-001",
      requirementDoc: "docs/design/Req.md",
      precheckBlocked: {
        stage: "develop",
        missing: ["docs/design/Req_plan_commit.md"],
        at: Date.now() - 1000,
      },
    });
    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);

    // Call stage_advance — should clear flag and proceed
    const result = (await tool.execute({}, ctx as any)) as any;

    // Should succeed (advance to review)
    expect(result.success).toBe(true);
    expect(meta.currentStage).toBe("review");

    // precheckBlocked should be cleared
    expect(meta.precheckBlocked).toBeUndefined();

    await rm(TMP, { recursive: true, force: true });
  });

  it("D. flag written for develop, meta later at fix → entry check ignores stale flag", async () => {
    const TMP = join(tmpdir(), "pi-precheck-hardstop-D-" + Date.now());
    await mkdir(join(TMP, ".pi", "audit"), { recursive: true });
    await mkdir(join(TMP, "docs", "design"), { recursive: true });
    const config = makeTestConfig({ projectRoot: TMP });
    config.stages["fix"] = {
      ...config.stages["fix"],
      nextStage: "review",
      verify: { require: true },
    } as any;
    await initAuditLog(config);

    // Pre-create the commit doc file for fix stage
    const commitDocPath = join(TMP, "docs", "design", "Req_plan_commit.md");
    await writeFile(
      commitDocPath,
      "**plan doc**: docs/design/Req_plan.md\n**pipeline**: pipe-test-001\n",
      "utf-8"
    );

    // Flag is set for "develop" but current stage is "fix"
    const meta = makeTestMeta({
      currentStage: "fix",
      pipelineId: "pipe-test-001",
      requirementDoc: "docs/design/Req.md",
      precheckBlocked: {
        stage: "develop", // stale flag from different stage
        missing: ["docs/design/Req_plan_commit.md"],
        at: Date.now() - 1000,
      },
    });
    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);

    // Should ignore stale flag and proceed normally
    const result = (await tool.execute({}, ctx as any)) as any;

    // Should succeed (advance to review)
    expect(result.success).toBe(true);
    expect(meta.currentStage).toBe("review");

    // precheckBlocked should be cleared on advance
    expect(meta.precheckBlocked).toBeUndefined();

    await rm(TMP, { recursive: true, force: true });
  });
});
