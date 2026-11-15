import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { createPipelineStartCommand, buildStartMeta, buildResumeMeta } from "../../commands/pipeline-start";
import { makeTestConfig, createMockCtx, createMockRuntimeCtx, makeTestMeta, finalStatusText, auditLogFileFor } from "../helpers";
import { initAuditLog, getDateAuditFileName, __resetAuditDirPath, setAuditPipelineContext } from "../../utils/auditLog";

let TMP: string;
let docPath: string;

beforeEach(async () => {
  TMP = path.join(tmpdir(), "pi-start-" + Date.now());
  await fs.mkdir(TMP, { recursive: true });
  docPath = path.join(TMP, "req.md");
});

afterEach(async () => {
  await fs.rm(TMP, { recursive: true, force: true });
});

describe("createPipelineStartCommand", () => {
  it("starts a pipeline with a valid doc file", async () => {
    await fs.writeFile(docPath, "# My Requirements\nDo X and Y", "utf-8");
    const config = makeTestConfig({ projectRoot: TMP });
    const meta = makeTestMeta({ currentStage: "", pipelineId: "" } as any);
    const ctx = createMockRuntimeCtx(meta);

    const cmd = createPipelineStartCommand(config);
    const result: any = await cmd.execute({ file: "req.md" }, ctx);

    expect(result.success).toBe(true);
    expect(result.pipelineId).toMatch(/^pipe-/);
    expect(result.currentStage).toBe("clarify");
    expect(result.requirementContent).toContain("# My Requirements");
    expect(ctx.metadataUpdates.length).toBeGreaterThan(0);
    const finalMeta = ctx.session.getMeta()!;
    expect(finalMeta.currentStage).toBe("clarify");
    expect(finalMeta.requirementDoc).toBe("req.md");
  });

  it("returns error when file is missing", async () => {
    const config = makeTestConfig({ projectRoot: TMP });
    const meta = makeTestMeta({ currentStage: "", pipelineId: "" } as any);
    const ctx = createMockRuntimeCtx(meta);

    const cmd = createPipelineStartCommand(config);
    const result: any = await cmd.execute({ file: "nonexistent.md" }, ctx);

    expect(result.success).toBe(false);
    expect(result.error).toContain("File not found");
  });

  // Phase 5 (Bug 5): aborted restart with empty requirementDoc is rejected
  it("aborted restart + empty requirementDoc + no file → returns /pipeline-start hint", async () => {
    const config = makeTestConfig({ projectRoot: TMP });
    const meta = makeTestMeta({
      flowState: "aborted",
      // requirementDoc intentionally omitted (undefined)
    });
    let updatedMeta: any = null;
    const ctx = {
      session: {
        getMeta: () => meta,
        updateMeta: (m: any) => { updatedMeta = m; Object.assign(meta, m); return meta; },
      },
    };

    const cmd = createPipelineStartCommand(config);
    const result: any = await cmd.execute({ file: "" }, ctx as any);

    expect(result.success).toBe(false);
    expect(result.error).toContain("/pipeline-start");
    expect(result.error).toContain("run /pipeline-start <doc_file>");
    expect(updatedMeta).toBeNull();
  });

  // Phase 5 (Bug 5) → Phase 142: aborted restart with non-empty requirementDoc now resumes
  it("aborted restart + requirementDoc preserved + no file → resume preserves stage position", async () => {
    const config = makeTestConfig({ projectRoot: TMP });
    const meta = makeTestMeta({
      flowState: "aborted",
      requirementDoc: "docs/design/req.md",
    });
    const originalPipelineId = meta.pipelineId;
    let updatedMeta: any = null;
    const ctx = {
      session: {
        getMeta: () => meta,
        updateMeta: (m: any) => { updatedMeta = m; Object.assign(meta, m); return meta; },
      },
    };

    const cmd = createPipelineStartCommand(config);
    const result: any = await cmd.execute({ file: "" }, ctx as any);

    expect(result.success).toBe(true);
    // Phase 142: resume semantics (not restart) — stage position preserved
    expect(result.message).toContain("resumed");
    expect(updatedMeta).not.toBeNull();
    expect(updatedMeta.currentStage).toBe("develop"); // preserved from meta
    expect(updatedMeta.pipelineId).toBe(originalPipelineId); // pipelineId preserved
    expect(updatedMeta.requirementDoc).toBe("docs/design/req.md"); // requirementDoc preserved
    expect(updatedMeta.flowState).toBe("running");
  });

  // Medium fix #3: aborted restart + empty requirementDoc + new file → uses new file
  it("aborted restart + empty requirementDoc + file provided → adopts new file (no silent discard)", async () => {
    await fs.writeFile(docPath, "new content", "utf-8");
    const config = makeTestConfig({ projectRoot: TMP });
    const meta = makeTestMeta({
      flowState: "aborted",
      // requirementDoc intentionally omitted (undefined)
    });
    let updatedMeta: any = null;
    const ctx = {
      session: {
        getMeta: () => meta,
        updateMeta: (m: any) => { updatedMeta = m; Object.assign(meta, m); return meta; },
      },
    };

    const cmd = createPipelineStartCommand(config);
    const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

    expect(result.success).toBe(true);
    expect(result.message).toContain("restarted");
    expect(updatedMeta).not.toBeNull();
    // The new file must be adopted (not silently discarded)
    expect(updatedMeta.requirementDoc).toBe("req.md");
  });

  // Medium fix #4 → Phase 142: DRY — both restart paths split into resume (path1) and new (path2)
  it("aborted restart (both paths): path1 resumes stage position, path2 opens new pipeline", async () => {
    await fs.writeFile(docPath, "content", "utf-8");
    const config = makeTestConfig({ projectRoot: TMP, maxLoops: 5, maxLoopCycles: 7 });

    // Path 1: no-file restart (requirementDoc from meta) → resume (currentStage preserved)
    const meta1 = makeTestMeta({
      flowState: "aborted",
      requirementDoc: "existing.md",
    });
    const originalPipelineId1 = meta1.pipelineId;
    let updatedMeta1: any = null;
    const ctx1 = {
      session: {
        getMeta: () => meta1,
        updateMeta: (m: any) => { updatedMeta1 = m; Object.assign(meta1, m); return meta1; },
      },
    };
    const cmd1 = createPipelineStartCommand(config);
    const r1: any = await cmd1.execute({ file: "" }, ctx1 as any);

    // Path 2: with-file restart (requirementDoc from file, overrides empty meta) → open new
    const meta2 = makeTestMeta({
      flowState: "aborted",
      // no requirementDoc
    });
    const originalPipelineId2 = meta2.pipelineId;
    let updatedMeta2: any = null;
    const ctx2 = {
      session: {
        getMeta: () => meta2,
        updateMeta: (m: any) => { updatedMeta2 = m; Object.assign(meta2, m); return meta2; },
      },
    };
    const cmd2 = createPipelineStartCommand(config);
    const r2: any = await cmd2.execute({ file: "req.md" }, ctx2 as any);

    expect(r1.success).toBe(true);
    expect(r2.success).toBe(true);

    // Path 1: resume — stage position preserved, pipelineId preserved
    expect(r1.message).toContain("resumed");
    expect(updatedMeta1.currentStage).toBe("develop"); // preserved from meta
    expect(updatedMeta1.pipelineId).toBe(originalPipelineId1); // preserved
    expect(updatedMeta1.requirementDoc).toBe("existing.md");
    expect(updatedMeta1.flowState).toBe("running");

    // Path 2: open new — currentStage=clarify, new pipelineId
    expect(r2.message).toContain("restarted");
    expect(updatedMeta2.currentStage).toBe("clarify");
    expect(updatedMeta2.pipelineId).not.toBe(originalPipelineId2); // new pipelineId
    expect(updatedMeta2.requirementDoc).toBe("req.md");
    expect(updatedMeta2.flowState).toBe("running");

    // Shared structural fields for both paths
    for (const m of [updatedMeta1, updatedMeta2]) {
      expect(m.loopCount).toBe(0);
      expect(m.currentStepIndex).toBe(0);
      expect(m.verifyAttempts).toBe(0);
      expect(m.verifyFailures).toEqual([]);
      expect(m.blockedReason).toBeUndefined();
      expect(m.terminated).toBeUndefined();
      expect(m.terminateReason).toBeUndefined();
      expect(m.maxLoops).toBe(5);
      expect(m.maxLoopCycles).toBe(7);
      expect(m.pipelineId).toMatch(/^pipe-/);
    }
  });

  // Phase 5 (Bug 5): fresh start without doc_file is rejected
  it("no file → returns error with /pipeline-start <doc_file> hint (no state machine initialized)", async () => {
    const config = makeTestConfig({ projectRoot: TMP });
    const meta = makeTestMeta({ currentStage: "", pipelineId: "" } as any);
    const ctx = createMockRuntimeCtx(meta);

    const cmd = createPipelineStartCommand(config);
    const result: any = await cmd.execute({ file: "" }, ctx);

    // Phase 5: no file → rejection, meta NOT initialized
    expect(result.success).toBe(false);
    expect(result.error).toContain("/pipeline-start");
    expect(result.error).toContain("run /pipeline-start <doc_file>");
    expect(ctx.metadataUpdates.length).toBe(0);
  });

  it("returns error when pipeline already running", async () => {
    await fs.writeFile(docPath, "content", "utf-8");
    const config = makeTestConfig({ projectRoot: TMP });
    const meta = makeTestMeta();
    const ctx = createMockCtx(meta);

    const cmd = createPipelineStartCommand(config);
    const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

    expect(result.success).toBe(false);
    expect(result.error).toContain("already running");
  });

  it("allows restart when pipeline is aborted", async () => {
    await fs.writeFile(docPath, "content", "utf-8");
    const config = makeTestConfig({ projectRoot: TMP });
    const meta = makeTestMeta({
      flowState: "aborted",
      requirementDoc: "old-req.md",
    });
    const ctx = createMockCtx(meta);

    const cmd = createPipelineStartCommand(config);
    const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

    expect(result.success).toBe(true);
    expect(result.message).toContain("restarted");
  });

  // Regression: aborted restart resets verifyAttempts/verifyFailures/terminated (Medium #9)
  it("aborted restart resets verifyAttempts, verifyFailures, terminated, terminateReason", async () => {
    await fs.writeFile(docPath, "content", "utf-8");
    const config = makeTestConfig({ projectRoot: TMP });
    const meta = makeTestMeta({
      flowState: "aborted",
      terminated: true,
      terminateReason: "user_abort",
      verifyAttempts: 5,
      verifyFailures: [{ ruleType: "test", detail: "fail", timestamp: 0 }],
      blockedReason: "verify_attempt_overflow",
    });
    let updatedMeta: any = null;
    const ctx = {
      session: {
        getMeta: () => meta,
        updateMeta: (m: any) => { updatedMeta = m; Object.assign(meta, m); return meta; },
      },
    };

    const cmd = createPipelineStartCommand(config);
    const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

    expect(result.success).toBe(true);
    expect(updatedMeta).not.toBeNull();
    expect(updatedMeta.flowState).toBe("running");
    expect(updatedMeta.verifyAttempts).toBe(0);
    expect(updatedMeta.verifyFailures).toEqual([]);
    expect(updatedMeta.terminated).toBeUndefined();
    expect(updatedMeta.terminateReason).toBeUndefined();
    expect(updatedMeta.blockedReason).toBeUndefined();
  });

  it("rejects when pipeline is blocked with decision menu hint", async () => {
    await fs.writeFile(docPath, "content", "utf-8");
    const config = makeTestConfig({ projectRoot: TMP });
    const meta = makeTestMeta({ flowState: "blocked" });
    // Use a ctx without ui.select to test the no-UI degradation path
    const ctx = {
      session: {
        getMeta: () => meta,
        updateMeta: (m: any) => { Object.assign(meta, m); },
      },
    };

    const cmd = createPipelineStartCommand(config);
    const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

    expect(result.success).toBe(false);
    // blocked state returns frozen hint with /pipeline-resume reference
    expect(result.error).toContain("decision menu");
    expect(result.error).toContain("/pipeline-resume");
  });

  it("handles empty file content", async () => {
    await fs.writeFile(docPath, "", "utf-8");
    const config = makeTestConfig({ projectRoot: TMP });
    const meta = makeTestMeta({ currentStage: "", pipelineId: "" } as any);
    const ctx = createMockRuntimeCtx(meta);

    const cmd = createPipelineStartCommand(config);
    const result: any = await cmd.execute({ file: "req.md" }, ctx);

    expect(result.success).toBe(true);
    expect(result.requirementContent).toBe("");
    expect(ctx.session.getMeta()!.requirementDoc).toBe("req.md");
  });

  it("returns error when verify.md is missing for stages with verify.require", async () => {
    await fs.writeFile(docPath, "content", "utf-8");
    const config = makeTestConfig({
      projectRoot: TMP,
      stages: Object.fromEntries(
        ["clarify", "plan", "design-review", "develop", "review", "fix", "awaiting_human", "completed"].map(
          (s, i, a) => [
            s,
            {
              agentPath: "a.md",
              skillPath: "s.md",
              nextStage: a[i + 1] ?? null,
              requireDomain: false,
              verify:
                s === "develop" || s === "review"
                  ? { require: true }
                  : undefined,
            },
          ],
        ),
      ) as any,
    });

    const meta = makeTestMeta({ currentStage: "", pipelineId: "" } as any);
    const ctx = createMockRuntimeCtx(meta);

    const cmd = createPipelineStartCommand(config);
    const result: any = await cmd.execute({ file: "req.md" }, ctx);

    expect(result.success).toBe(false);
    expect(result.error).toContain("verify.md missing");
    expect(result.missingStages).toContain("develop");
    expect(result.missingStages).toContain("review");
    expect(result.suggestion).toContain("/pipeline-init 1");
  });

  it("starts normally when all verify.md files exist", async () => {
    await fs.writeFile(docPath, "content", "utf-8");

    // Create verify.md files for stages that require them
    const developVerifyDir = path.join(TMP, ".pi", "references", "develop_spec");
    await fs.mkdir(developVerifyDir, { recursive: true });
    await fs.writeFile(path.join(developVerifyDir, "verify.md"), "---\nrules:\n  keywords: []\n---\n", "utf-8");

    const config = makeTestConfig({
      projectRoot: TMP,
      stages: Object.fromEntries(
        ["clarify", "plan", "design-review", "develop", "review", "fix", "awaiting_human", "completed"].map(
          (s, i, a) => [
            s,
            {
              agentPath: "a.md",
              skillPath: "s.md",
              nextStage: a[i + 1] ?? null,
              requireDomain: false,
              verify: s === "develop" ? { require: true } : undefined,
            },
          ],
        ),
      ) as any,
    });

    const meta = makeTestMeta({ currentStage: "", pipelineId: "" } as any);
    const ctx = createMockRuntimeCtx(meta);

    const cmd = createPipelineStartCommand(config);
    const result: any = await cmd.execute({ file: "req.md" }, ctx);

    expect(result.success).toBe(true);
    expect(ctx.metadataUpdates.length).toBeGreaterThan(0);
  });

  it("writes pipeline_start_error to audit when file is missing", async () => {
    // Reset audit context to ensure logs go to system directory
    setAuditPipelineContext("");
    // Set up audit log to a temp directory
    const auditDir = path.join(TMP, ".pi", "audit");
    await fs.mkdir(auditDir, { recursive: true });
    const config = makeTestConfig({ projectRoot: TMP, auditDir: ".pi/audit" });
    await initAuditLog(config);

    const meta = makeTestMeta({ currentStage: "", pipelineId: "" } as any);
    const ctx = createMockRuntimeCtx(meta);

    const cmd = createPipelineStartCommand(config);
    const result: any = await cmd.execute({ file: "nonexistent.md" }, ctx);

    expect(result.success).toBe(false);
    expect(result.error).toContain("File not found");

    // Read the audit log and verify
    const logFile = auditLogFileFor(auditDir, meta.pipelineId);
    const logContent = await fs.readFile(logFile, "utf-8");

    expect(logContent).toContain("pipeline_start_error");
    expect(logContent).toContain("[ERROR]");
    expect(logContent).toContain("nonexistent.md");

    // Clean up audit state
    __resetAuditDirPath();
  });

  // ─── Phase 0: TUI status bar sync on pipeline-start ──────────────────────────
  describe("TUI status bar sync (Phase 0)", () => {
    it("with-file branch → writes unified format status bar, no notify", async () => {
      await fs.writeFile(docPath, "# Req\nDo X", "utf-8");
      const config = makeTestConfig({ projectRoot: TMP });
      const meta = makeTestMeta({ currentStage: "", pipelineId: "" } as any);
      const ctx = createMockCtx(meta);

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

      expect(result.success).toBe(true);
      // Status bar must use unified format: [ {pipelineId} • clarify -> plan ]
      // pipelineId is dynamically generated, so match with regex
      const grayOpen = "\x1b[90m";
      const grayClose = "\x1b[0m";
      const statusText = finalStatusText(ctx.statusCalls, "pipeline-stage");
      expect(statusText).toMatch(new RegExp(`^\\[ pipe-.+ • clarify ${grayOpen.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-> plan${grayClose.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\]$`));
      // setStage uses setStatus only (no notify); ensure notifications don't echo the bar text
      expect(ctx.notifications.some(n => n.includes("clarify"))).toBe(false);
    });

    // Phase 5 (Bug 5): no-file fresh start is rejected — status bar NOT written
    it("no-file fresh start → rejected with /pipeline-start hint, status bar unchanged", async () => {
      const config = makeTestConfig({ projectRoot: TMP });
      const meta = makeTestMeta({ currentStage: "", pipelineId: "" } as any);
      const ctx = createMockCtx(meta);

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "" }, ctx as any);

      expect(result.success).toBe(false);
      expect(result.error).toContain("/pipeline-start");
      expect(result.error).toContain("run /pipeline-start <doc_file>");
      // Status bar must remain untouched (no pipeline init)
      expect(ctx.statusCalls).toEqual([]);
    });

    it("aborted restart branch → writes unified format status bar", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      const config = makeTestConfig({ projectRoot: TMP });
      const meta = makeTestMeta({ flowState: "aborted" });
      const ctx = createMockCtx(meta);

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

      expect(result.success).toBe(true);
      expect(result.message).toContain("restarted");
      // Status bar uses unified format with dynamic pipelineId
      const grayOpen = "\x1b[90m";
      const grayClose = "\x1b[0m";
      const statusText = finalStatusText(ctx.statusCalls, "pipeline-stage");
      expect(statusText).toMatch(new RegExp(`^\\[ pipe-.+ • clarify ${grayOpen.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-> plan${grayClose.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\]$`));
    });

    it("already-running branch → does NOT write status bar (stage unchanged)", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      const config = makeTestConfig({ projectRoot: TMP });
      const meta = makeTestMeta();
      const ctx = createMockCtx(meta);

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

      expect(result.success).toBe(false);
      expect(result.error).toContain("already running");
      // Status bar must remain untouched
      expect(ctx.statusCalls).toEqual([]);
    });
  });

  // ─── Phase 1 (140): agentPath validation on pipeline-start ────────────────────
  describe("agentPath validation (Phase 1)", () => {
    it("missing agentPath for active stages → returns error and does not initialize meta", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      const config = makeTestConfig({
        projectRoot: TMP,
        stages: Object.fromEntries(
          ["clarify", "plan", "design-review", "develop", "review", "fix", "awaiting_human", "completed"].map(
            (s, i, a) => [
              s,
              {
                // plan and fix have no agentPath
                agentPath: s === "plan" || s === "fix" ? undefined : "a.md",
                skillPath: "s.md",
                nextStage: a[i + 1] ?? null,
                requireDomain: false,
              },
            ],
          ),
        ) as any,
      });
      const meta = makeTestMeta({ currentStage: "", pipelineId: "" } as any);
      const ctx = createMockRuntimeCtx(meta);

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx);

      expect(result.success).toBe(false);
      expect(result.error).toContain("missing agentPath");
      expect(result.error).toContain("plan");
      expect(result.error).toContain("fix");
      expect(result.error).toContain(".pi/agents/develop-agent.md");
      // Meta must NOT be initialized
      expect(ctx.metadataUpdates.length).toBe(0);
    });

    it("all active stages have agentPath → start proceeds normally", async () => {
      await fs.writeFile(docPath, "# Req\nDo X", "utf-8");
      const config = makeTestConfig({ projectRoot: TMP });
      // makeTestConfig sets agentPath for all stages via helpers.ts
      const meta = makeTestMeta({ currentStage: "", pipelineId: "" } as any);
      const ctx = createMockRuntimeCtx(meta);

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx);

      expect(result.success).toBe(true);
      expect(ctx.metadataUpdates.length).toBeGreaterThan(0);
      expect(ctx.session.getMeta()!.currentStage).toBe("clarify");
    });

    it("missing agentPath also blocks aborted restart", async () => {
      const config = makeTestConfig({
        projectRoot: TMP,
        stages: Object.fromEntries(
          ["clarify", "plan", "design-review", "develop", "review", "fix", "awaiting_human", "completed"].map(
            (s, i, a) => [
              s,
              {
                agentPath: s === "develop" ? undefined : "a.md",
                skillPath: "s.md",
                nextStage: a[i + 1] ?? null,
                requireDomain: false,
              },
            ],
          ),
        ) as any,
      });
      const meta = makeTestMeta({
        flowState: "aborted",
        requirementDoc: "docs/design/req.md",
      });
      let updatedMeta: any = null;
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { updatedMeta = m; Object.assign(meta, m); return meta; },
        },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "" }, ctx as any);

      expect(result.success).toBe(false);
      expect(result.error).toContain("missing agentPath");
      expect(result.error).toContain("develop");
      expect(updatedMeta).toBeNull();
    });

    it("disabled stage (require: false) with missing agentPath → start proceeds normally", async () => {
      await fs.writeFile(docPath, "# Req\nDo X", "utf-8");
      // Simulate a disabled stage (like json-config-loader does for require: false)
      const config = makeTestConfig({
        projectRoot: TMP,
        stages: Object.fromEntries(
          ["clarify", "plan", "design-review", "develop", "review", "fix", "awaiting_human", "completed"].map(
            (s, i, a) => [
              s,
              {
                // review is disabled: no agentPath, but disabled: true
                agentPath: s === "review" ? undefined : "a.md",
                skillPath: "s.md",
                nextStage: a[i + 1] ?? null,
                requireDomain: false,
                disabled: s === "review" ? true : undefined,
              },
            ],
          ),
        ) as any,
      });
      const meta = makeTestMeta({ currentStage: "", pipelineId: "" } as any);
      const ctx = createMockRuntimeCtx(meta);

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx);

      // Should succeed because disabled stage is skipped in validation
      expect(result.success).toBe(true);
      expect(ctx.metadataUpdates.length).toBeGreaterThan(0);
      expect(ctx.session.getMeta()!.currentStage).toBe("clarify");
    });
  });

  // ─── Phase 142: Resume / New decision matrix ──────────────────────────────────
  describe("resume/new decision matrix (Phase 142)", () => {
    // Case 1: aborted + plan + file empty + requirementDoc → resume to plan
    it("aborted + plan + no file + requirementDoc → resumes to plan", async () => {
      const config = makeTestConfig({ projectRoot: TMP });
      const meta = makeTestMeta({
        currentStage: "plan",
        previousStage: "clarify",
        flowState: "aborted",
        requirementDoc: "docs/design/req.md",
      });
      const originalPipelineId = meta.pipelineId;
      let updatedMeta: any = null;
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { updatedMeta = m; Object.assign(meta, m); return meta; },
        },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "" }, ctx as any);

      expect(result.success).toBe(true);
      expect(result.message).toContain("resumed");
      expect(result.currentStage).toBe("plan");
      expect(updatedMeta).not.toBeNull();
      expect(updatedMeta.currentStage).toBe("plan");
      expect(updatedMeta.flowState).toBe("running");
      expect(updatedMeta.pipelineId).toBe(originalPipelineId);
      expect(updatedMeta.requirementDoc).toBe("docs/design/req.md");
    });

    // Case 2: aborted + plan + file===requirementDoc → resume to plan
    it("aborted + plan + file === requirementDoc → resumes to plan", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      const config = makeTestConfig({ projectRoot: TMP });
      const meta = makeTestMeta({
        currentStage: "plan",
        previousStage: "clarify",
        flowState: "aborted",
        requirementDoc: "req.md",
      });
      const originalPipelineId = meta.pipelineId;
      let updatedMeta: any = null;
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { updatedMeta = m; Object.assign(meta, m); return meta; },
        },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

      expect(result.success).toBe(true);
      expect(result.message).toContain("resumed");
      expect(result.currentStage).toBe("plan");
      expect(updatedMeta.currentStage).toBe("plan");
      expect(updatedMeta.pipelineId).toBe(originalPipelineId);
    });

    // Case 3: aborted + plan + file!==requirementDoc → open new clarify
    // Medium #1 fix: unified path now re-reads the new file and adopts it as requirementDoc
    it("aborted + plan + file !== requirementDoc → opens new pipeline at clarify", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      const config = makeTestConfig({ projectRoot: TMP });
      const meta = makeTestMeta({
        currentStage: "plan",
        flowState: "aborted",
        requirementDoc: "old-doc.md",
      });
      const originalPipelineId = meta.pipelineId;
      let updatedMeta: any = null;
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { updatedMeta = m; Object.assign(meta, m); return meta; },
        },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

      expect(result.success).toBe(true);
      expect(result.message).toContain("restarted");
      expect(result.currentStage).toBe("clarify");
      expect(updatedMeta.currentStage).toBe("clarify");
      expect(updatedMeta.pipelineId).not.toBe(originalPipelineId);
      // Medium #1 fix: new file is re-read and adopted as requirementDoc (no longer preserves old doc)
      expect(updatedMeta.requirementDoc).toBe("req.md");
    });

    // Case 3b (Medium fix #1 — RC3 on "start new" branch): opening a new pipeline
    // via /pipeline-start <different-file> must clear the old stage-chain residue
    // (stageVisitOrder/contextFiles/previousStage/violations/advancedThisTurn/
    // loopCycleCount/verifyConfigError) so the new clarify run starts fresh.
    it("start-new branch (file !== requirementDoc) clears old stage-chain fields (RC3)", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      const config = makeTestConfig({ projectRoot: TMP });
      const meta = makeTestMeta({
        currentStage: "plan",
        previousStage: "clarify",
        flowState: "aborted",
        requirementDoc: "old-doc.md",
        stageVisitOrder: ["clarify", "plan"],
        contextFiles: { plan: ["/tmp/old-context.md"] },
        violations: [{ type: "write_protected", detail: "blocked", timestamp: 0 }],
        loopCount: 2,
        loopCycleCount: 1,
        advancedThisTurn: true,
        verifyConfigError: true,
        verifyAttempts: 3,
        verifyFailures: [{ ruleType: "test", detail: "fail", timestamp: 0 }],
        blockedReason: "verify_overflow",
        terminated: true,
        terminateReason: "user_abort",
      });
      let updatedMeta: any = null;
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { updatedMeta = m; Object.assign(meta, m); return meta; },
        },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

      expect(result.success).toBe(true);
      expect(updatedMeta).not.toBeNull();
      expect(updatedMeta.currentStage).toBe("clarify");

      // RC3 — old stage-chain fields must be cleared (undefined, not stale values)
      // Phase 0 (169): stageVisitOrder now initialized to ["clarify"] on new start
      expect(updatedMeta.previousStage).toBeUndefined();
      expect(updatedMeta.stageVisitOrder).toEqual(["clarify"]);
      expect(updatedMeta.contextFiles).toBeUndefined();
      expect(updatedMeta.violations).toEqual([]);
      expect(updatedMeta.advancedThisTurn).toBeUndefined();
      // 203_Bug Phase 1: 统一复位口径 — new-period reset zeroes loopCycleCount
      expect(updatedMeta.loopCycleCount).toBe(0);
      expect(updatedMeta.verifyConfigError).toBeUndefined();

      // Counter / transient fields must also be reset
      expect(updatedMeta.loopCount).toBe(0);
      expect(updatedMeta.currentStepIndex).toBe(0);
      expect(updatedMeta.verifyAttempts).toBe(0);
      expect(updatedMeta.verifyFailures).toEqual([]);
      expect(updatedMeta.blockedReason).toBeUndefined();
      expect(updatedMeta.terminated).toBeUndefined();
      expect(updatedMeta.terminateReason).toBeUndefined();
    });

    // Case 4: aborted + completed → Phase 2b (173) D2: completed allows fresh start
    it("completed → D2: allows fresh start (no error)", async () => {
      const config = makeTestConfig({ projectRoot: TMP });
      const meta = makeTestMeta({
        currentStage: "completed",
        flowState: "aborted",
        requirementDoc: "docs/design/req.md",
      });
      let updatedMeta: any = null;
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { updatedMeta = m; Object.assign(meta, m); return meta; },
        },
      };

      const cmd = createPipelineStartCommand(config);
      // D2: completed no longer returns error — falls through to fresh start
      // Without a file, it will fail with "run /pipeline-start <doc_file>" error
      // but NOT with "Pipeline already completed" error
      const result: any = await cmd.execute({ file: "" }, ctx as any);

      // Should NOT contain "completed" error (D2: completed = dormant, can wake)
      expect(result.error).not.toContain("already completed");
    });

    // Case 4b (review round 5 issue 1): D2 positive assertion — completed wake-up with
    // valid file actually starts a fresh pipeline and emits "superseded by new run" message.
    it("completed + valid file → D2: fresh start succeeds with superseded message and new pipelineId", async () => {
      await fs.writeFile(docPath, "# Fresh Requirement\nDo something new", "utf-8");
      const config = makeTestConfig({ projectRoot: TMP });
      const oldPipelineId = "pipe-completed-old-001";
      const meta = makeTestMeta({
        currentStage: "completed",
        flowState: "aborted",
        pipelineId: oldPipelineId,
        requirementDoc: "docs/design/old-req.md",
      });
      const ctx = createMockRuntimeCtx(meta);

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx);

      // D2: completed wake-up succeeds (not rejected)
      expect(result.success).toBe(true);
      // New pipelineId assigned (different from old)
      expect(result.pipelineId).toMatch(/^pipe-/);
      expect(result.pipelineId).not.toBe(oldPipelineId);
      // Superseded message (D2 text from pipeline-start.ts:697-698)
      expect(result.message).toContain("superseded by new run");
      // Fresh start at clarify stage
      expect(result.currentStage).toBe("clarify");
    });

    // Case 4c (review round 5 issue 2): C10① command layer UI wiring — blocked state
    // with ui.select available prompts decision menu exactly once and returns success.
    it("blocked + ui.select available → C10①: prompts decision menu once and returns decided", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      const config = makeTestConfig({ projectRoot: TMP });
      const meta = makeTestMeta({
        currentStage: "develop",
        flowState: "blocked",
        blockedReason: "loop_overflow",
        pipelineId: "pipe-blocked-001",
      });
      let selectCalls = 0;
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { Object.assign(meta, m); },
        },
        ui: {
          select: async (_message: string, _options: string[]) => {
            selectCalls++;
            return "Resume"; // pick first option → resume decision
          },
          notify: () => {},
          setStatus: () => {},
        },
        _ctx: {
          sessionManager: {
            getBranch: () => [],
            getEntries: () => [],
          },
        },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

      // C10①: command layer prompts decision menu exactly once via ctx.ui.select
      expect(selectCalls).toBe(1);
      // Resume decision succeeded → command returns decided outcome
      expect(result.success).toBe(true);
      expect(result.message).toContain("Decision executed");
    });

    // Case 4d (review round 6 fix): awaiting_human with flowState="running" → prompts menu once
    // Review round 6 discovered that awaiting_human can exist with flowState="running" 
    // (stage-advancer transitions to awaiting_human without setting flowState). The old test
    // used flowState:"blocked" which hit the blocked branch first, not the awaiting_human branch.
    // This test now uses flowState:"running" to ensure the awaiting_human branch is reached.
    it("awaiting_human (flowState=running) + ui.select → C10①: prompts decision menu once", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      const config = makeTestConfig({ projectRoot: TMP });
      const meta = makeTestMeta({
        currentStage: "awaiting_human",
        previousStage: "develop",
        flowState: "running",
        pipelineId: "pipe-awaiting-001",
      });
      let selectCalls = 0;
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { Object.assign(meta, m); },
        },
        ui: {
          select: async (_message: string, _options: string[]) => {
            selectCalls++;
            return "Resume";
          },
          notify: () => {},
          setStatus: () => {},
        },
        _ctx: {
          sessionManager: {
            getBranch: () => [],
            getEntries: () => [],
          },
        },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

      // awaiting_human branch must be reached even when flowState="running"
      expect(selectCalls).toBe(1);
      expect(result.success).toBe(true);
      expect(result.message).toContain("Decision executed");
    });

    // Case 4d-alt: awaiting_human with flowState="blocked" → also prompts menu (existing behavior)
    it("awaiting_human (flowState=blocked) + ui.select → prompts decision menu once", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      const config = makeTestConfig({ projectRoot: TMP });
      const meta = makeTestMeta({
        currentStage: "awaiting_human",
        previousStage: "develop",
        flowState: "blocked",
        blockedReason: "ask_user",
        pipelineId: "pipe-awaiting-002",
      });
      let selectCalls = 0;
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { Object.assign(meta, m); },
        },
        ui: {
          select: async (_message: string, _options: string[]) => {
            selectCalls++;
            return "Resume";
          },
          notify: () => {},
          setStatus: () => {},
        },
        _ctx: {
          sessionManager: {
            getBranch: () => [],
            getEntries: () => [],
          },
        },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

      // awaiting_human with flowState="blocked" also prompts menu
      expect(selectCalls).toBe(1);
      expect(result.success).toBe(true);
      expect(result.message).toContain("Decision executed");
    });

    // Case 5: aborted + awaiting_human → error with decision menu hint
    it("aborted + awaiting_human → returns error with decision menu hint", async () => {
      const config = makeTestConfig({ projectRoot: TMP });
      const meta = makeTestMeta({
        currentStage: "awaiting_human",
        flowState: "aborted",
        requirementDoc: "docs/design/req.md",
      });
      let updatedMeta: any = null;
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { updatedMeta = m; Object.assign(meta, m); return meta; },
        },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "" }, ctx as any);

      expect(result.success).toBe(false);
      expect(result.error).toContain("awaiting_human");
      expect(result.error).toContain("decision menu");
      expect(result.error).toContain("/pipeline-resume");
      expect(updatedMeta).toBeNull();
    });

    // Case 6: aborted + no requirementDoc + file empty → error with /pipeline-start hint
    it("aborted + no requirementDoc + no file → returns error with /pipeline-start hint", async () => {
      const config = makeTestConfig({ projectRoot: TMP });
      const meta = makeTestMeta({
        currentStage: "develop",
        flowState: "aborted",
        // no requirementDoc
      });
      let updatedMeta: any = null;
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { updatedMeta = m; Object.assign(meta, m); return meta; },
        },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "" }, ctx as any);

      expect(result.success).toBe(false);
      expect(result.error).toContain("/pipeline-start");
      expect(updatedMeta).toBeNull();
    });

    // Case 7: Field rebuild — resume to plan rebuilds stage chain fields, clears counters
    it("resume rebuilds stage chain fields and clears transient state", async () => {
      const config = makeTestConfig({ projectRoot: TMP });
      const meta = makeTestMeta({
        currentStage: "plan",
        previousStage: "clarify",
        flowState: "aborted",
        requirementDoc: "docs/design/req.md",
        contextFiles: { clarify: ["/tmp/ctx1.md"] },
        summaries: { clarify: { path: "/tmp/s.md", hash: "abc", status: "valid" } },
        verifyAttempts: 5,
        verifyFailures: [{ ruleType: "test", detail: "fail", timestamp: 0 }],
        violations: [{ type: "write_protected", detail: "blocked", timestamp: 0 }],
        loopCount: 3,
        loopCycleCount: 2,
        advancedThisTurn: true,
        verifyConfigError: true,
        blockedReason: "verify_overflow",
        terminated: true,
        terminateReason: "user_abort",
      });
      let updatedMeta: any = null;
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { updatedMeta = m; Object.assign(meta, m); return meta; },
        },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "" }, ctx as any);

      expect(result.success).toBe(true);
      expect(updatedMeta).not.toBeNull();

      // Preserved fields
      expect(updatedMeta.currentStage).toBe("plan");
      expect(updatedMeta.requirementDoc).toBe("docs/design/req.md");
      expect(updatedMeta.contextFiles).toEqual({ clarify: ["/tmp/ctx1.md"] });
      expect(updatedMeta.summaries).toEqual({ clarify: { path: "/tmp/s.md", hash: "abc", status: "valid" } });

      // Rebuilt fields
      expect(updatedMeta.previousStage).toBe("clarify"); // clarify.nextStage === plan
      expect(updatedMeta.stageVisitOrder).toEqual(["clarify", "plan"]);

      // Cleared counters / transient state
      expect(updatedMeta.verifyAttempts).toBe(0);
      expect(updatedMeta.verifyFailures).toEqual([]);
      expect(updatedMeta.violations).toEqual([]);
      expect(updatedMeta.loopCount).toBe(0);
      expect(updatedMeta.currentStepIndex).toBe(0);
      expect(updatedMeta.advancedThisTurn).toBeUndefined();
      // 203_Bug Phase 1: 统一复位口径 — buildResumeMeta now resets loopCycleCount
      expect(updatedMeta.loopCycleCount).toBe(0);
      expect(updatedMeta.verifyConfigError).toBeUndefined();
      expect(updatedMeta.blockedReason).toBeUndefined();
      expect(updatedMeta.terminated).toBeUndefined();
      expect(updatedMeta.terminateReason).toBeUndefined();
      expect(updatedMeta.flowState).toBe("running");
    });

    // Case 8: Audit — resume produces pipeline_start (mode=resume) + pipeline_resumed events
    it("resume writes pipeline_start (mode=resume) and pipeline_resumed audit events", async () => {
      const auditDir = path.join(TMP, ".pi", "audit");
      await fs.mkdir(auditDir, { recursive: true });
      const config = makeTestConfig({ projectRoot: TMP, auditDir: ".pi/audit" });
      await initAuditLog(config);

      const meta = makeTestMeta({
        currentStage: "plan",
        flowState: "aborted",
        requirementDoc: "docs/design/req.md",
      });
      // Set audit context to match the pipelineId in meta
      setAuditPipelineContext(meta.pipelineId);
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { Object.assign(meta, m); return meta; },
        },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "" }, ctx as any);
      expect(result.success).toBe(true);

      // Read audit log
      const logFile = auditLogFileFor(auditDir, meta.pipelineId);
      const logContent = await fs.readFile(logFile, "utf-8");

      // pipeline_start event with mode=resume (audit format: pipe-separated key=value)
      expect(logContent).toContain("pipeline_start");
      expect(logContent).toContain("mode=resume");

      // pipeline_resumed event with fromStage/toStage/requirementDoc
      expect(logContent).toContain("pipeline_resumed");
      expect(logContent).toContain("fromStage=plan");
      expect(logContent).toContain("toStage=plan");
      expect(logContent).toContain("docs/design/req.md");

      // Clean up audit state
      __resetAuditDirPath();
    });

    // Case 9: TUI — resume branch writes unified format status bar with resumed stage
    it("resume branch → writes unified format status bar with resumed stage", async () => {
      const config = makeTestConfig({ projectRoot: TMP });
      const meta = makeTestMeta({
        currentStage: "plan",
        flowState: "aborted",
        requirementDoc: "docs/design/req.md",
      });
      const ctx = createMockCtx(meta);

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "" }, ctx as any);

      expect(result.success).toBe(true);
      expect(result.message).toContain("resumed");

      // Status bar must reflect resumed stage: plan -> design-review
      const grayOpen = "\x1b[90m";
      const grayClose = "\x1b[0m";
      const statusText = finalStatusText(ctx.statusCalls, "pipeline-stage");
      expect(statusText).toMatch(new RegExp(`^\\[ pipe-.+ • plan ${grayOpen.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-> design-review${grayClose.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\]$`));
    });
  });

  // ─── Phase 144: confirm mode ──────────────────────────────────────────────────
  describe("confirm mode (Phase 144)", () => {
    it("aborted + resumable + confirm(true) → resume preserves stage position and pipelineId", async () => {
      const config = makeTestConfig({ projectRoot: TMP, startStageMode: "confirm" });
      const meta = makeTestMeta({
        currentStage: "plan",
        flowState: "aborted",
        requirementDoc: "docs/design/req.md",
      });
      const originalPipelineId = meta.pipelineId;
      const ctx = createMockCtx(meta, { confirmReturn: true });

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "" }, ctx as any);

      expect(result.success).toBe(true);
      expect(result.message).toContain("resumed");
      expect(result.currentStage).toBe("plan");
      expect(result.pipelineId).toBe(originalPipelineId);
    });

    it("aborted + resumable + confirm(false) → cancelled, meta not changed", async () => {
      const config = makeTestConfig({ projectRoot: TMP, startStageMode: "confirm" });
      const meta = makeTestMeta({
        currentStage: "plan",
        flowState: "aborted",
        requirementDoc: "docs/design/req.md",
      });
      let updatedMeta: any = null;
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { updatedMeta = m; Object.assign(meta, m); return meta; },
        },
        ui: {
          notify: () => {},
          setStatus: () => {},
          confirm: async () => false,
        },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "" }, ctx as any);

      expect(result.success).toBe(false);
      expect(result.error).toContain("cancelled");
      expect(updatedMeta).toBeNull();
    });

    it("aborted + not resumable (awaiting_human) → no confirm, returns awaiting_human error", async () => {
      const config = makeTestConfig({ projectRoot: TMP, startStageMode: "confirm" });
      const meta = makeTestMeta({
        currentStage: "awaiting_human",
        flowState: "aborted",
        requirementDoc: "docs/design/req.md",
      });
      const ctx = createMockCtx(meta, { confirmReturn: true });

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "" }, ctx as any);

      expect(result.success).toBe(false);
      expect(result.error).toContain("awaiting_human");
    });

    it("fresh + confirm mode → no confirm dialog, starts new pipeline at clarify", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      const config = makeTestConfig({ projectRoot: TMP, startStageMode: "confirm" });
      const meta = makeTestMeta({ currentStage: "", pipelineId: "" } as any);
      let confirmCalled = false;
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { Object.assign(meta, m); return meta; },
        },
        ui: {
          notify: () => {},
          setStatus: () => {},
          confirm: async () => { confirmCalled = true; return true; },
        },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

      expect(result.success).toBe(true);
      expect(result.currentStage).toBe("clarify");
      expect(confirmCalled).toBe(false);
    });

    // Medium #5 fix: confirm A3 degradation emits notify
    it("A3: confirm unavailable → notify + fallback to auto", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      const config = makeTestConfig({ projectRoot: TMP, startStageMode: "confirm" });
      const meta = makeTestMeta({
        currentStage: "plan",
        flowState: "aborted",
        requirementDoc: "req.md",
      });
      const notifyMessages: string[] = [];
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { Object.assign(meta, m); return meta; },
        },
        ui: {
          notify: (msg: string) => { notifyMessages.push(msg); },
          setStatus: () => {},
          // No confirm function (A3)
        },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "" }, ctx as any);

      // Should fall back to auto mode (resume since same doc)
      expect(result.success).toBe(true);
      // Medium #5 fix: notify emitted on degradation
      expect(notifyMessages.some(m => m.includes("falling back to auto mode"))).toBe(true);
    });
  });

  // ─── Phase 144: ask mode ──────────────────────────────────────────────────────
  describe("ask mode (Phase 144)", () => {
    it("fresh + file → select called with 3 options (no resume for fresh)", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      const config = makeTestConfig({ projectRoot: TMP, startStageMode: "ask" });
      const meta = makeTestMeta({ currentStage: "", pipelineId: "" } as any);
      let selectOptions: string[] = [];
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { Object.assign(meta, m); return meta; },
        },
        ui: {
          notify: () => {},
          setStatus: () => {},
          select: async (_msg: string, opts: string[]) => {
            selectOptions = opts;
            return "New pipeline";
          },
        },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

      expect(result.success).toBe(true);
      expect(selectOptions).toContain("New pipeline");
      expect(selectOptions).toContain("Spec stage");
      expect(selectOptions).toContain("Cancel");
      expect(selectOptions).not.toContain("Resume stage (develop)");
    });

    it("ask → select Spec stage → second select excludes awaiting_human/completed", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      const config = makeTestConfig({ projectRoot: TMP, startStageMode: "ask" });
      const meta = makeTestMeta({ currentStage: "", pipelineId: "" } as any);
      let stageOptions: string[] = [];
      let selectCallCount = 0;
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { Object.assign(meta, m); return meta; },
        },
        ui: {
          notify: () => {},
          setStatus: () => {},
          select: async (_msg: string, opts: string[]) => {
            selectCallCount++;
            if (selectCallCount === 1) return "Spec stage";
            // Second select: stage list
            stageOptions = opts;
            return "Start at: develop";
          },
        },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

      expect(result.success).toBe(true);
      expect(result.currentStage).toBe("develop");
      expect(stageOptions).toContain("Start at: clarify");
      expect(stageOptions).toContain("Start at: plan");
      expect(stageOptions).toContain("Start at: develop");
      expect(stageOptions).toContain("Start at: review");
      expect(stageOptions).toContain("Start at: fix");
      expect(stageOptions.some(o => o.includes("awaiting_human"))).toBe(false);
      expect(stageOptions.some(o => o.includes("completed"))).toBe(false);
    });

    it("ask → spec select develop → previousStage=design-review, stageVisitOrder=[clarify,plan,design-review,develop], new pipelineId", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      const config = makeTestConfig({ projectRoot: TMP, startStageMode: "ask" });
      const meta = makeTestMeta({ currentStage: "", pipelineId: "" } as any);
      let updatedMeta: any = null;
      let selectCallCount = 0;
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { updatedMeta = m; Object.assign(meta, m); return meta; },
        },
        ui: {
          notify: () => {},
          setStatus: () => {},
          select: async (_msg: string, _opts: string[]) => {
            selectCallCount++;
            if (selectCallCount === 1) return "Spec stage";
            return "Start at: develop";
          },
        },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

      expect(result.success).toBe(true);
      expect(result.currentStage).toBe("develop");
      expect(updatedMeta.currentStage).toBe("develop");
      expect(updatedMeta.previousStage).toBe("design-review");
      expect(updatedMeta.stageVisitOrder).toEqual(["clarify", "plan", "design-review", "develop"]);
      expect(updatedMeta.pipelineId).toMatch(/^pipe-/);
      expect(updatedMeta.requirementDoc).toBe("req.md");
    });

    it("ask → spec select plan → previousStage=clarify, stageVisitOrder=[clarify,plan]", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      const config = makeTestConfig({ projectRoot: TMP, startStageMode: "ask" });
      const meta = makeTestMeta({ currentStage: "", pipelineId: "" } as any);
      let updatedMeta: any = null;
      let selectCallCount = 0;
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { updatedMeta = m; Object.assign(meta, m); return meta; },
        },
        ui: {
          notify: () => {},
          setStatus: () => {},
          select: async (_msg: string, _opts: string[]) => {
            selectCallCount++;
            if (selectCallCount === 1) return "Spec stage";
            return "Start at: plan";
          },
        },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

      expect(result.success).toBe(true);
      expect(updatedMeta.previousStage).toBe("clarify");
      expect(updatedMeta.stageVisitOrder).toEqual(["clarify", "plan"]);
    });

    it("ask → select Cancel / undefined → cancelled, meta not changed", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      const config = makeTestConfig({ projectRoot: TMP, startStageMode: "ask" });
      const meta = makeTestMeta({ currentStage: "", pipelineId: "" } as any);
      let updatedMeta: any = null;
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { updatedMeta = m; Object.assign(meta, m); return meta; },
        },
        ui: {
          notify: () => {},
          setStatus: () => {},
          select: async () => undefined,
        },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

      expect(result.success).toBe(false);
      expect(result.error).toContain("cancelled");
      expect(updatedMeta).toBeNull();
    });

    it("aborted + resumable → select includes resume item; select Resume → resume", async () => {
      const config = makeTestConfig({ projectRoot: TMP, startStageMode: "ask" });
      const meta = makeTestMeta({
        currentStage: "plan",
        flowState: "aborted",
        requirementDoc: "docs/design/req.md",
      });
      const originalPipelineId = meta.pipelineId;
      let selectOptions: string[] = [];
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { Object.assign(meta, m); return meta; },
        },
        ui: {
          notify: () => {},
          setStatus: () => {},
          select: async (_msg: string, opts: string[]) => {
            selectOptions = opts;
            return "Resume stage (plan)";
          },
          confirm: async () => true,
        },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "" }, ctx as any);

      expect(result.success).toBe(true);
      expect(result.message).toContain("resumed");
      expect(result.currentStage).toBe("plan");
      expect(result.pipelineId).toBe(originalPipelineId);
      expect(selectOptions[0]).toContain("Resume stage");
    });

    it("A3: no ui.select → degrades to auto + notify", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      const config = makeTestConfig({ projectRoot: TMP, startStageMode: "ask" });
      const meta = makeTestMeta({ currentStage: "", pipelineId: "" } as any);
      let notifyCalled = false;
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { Object.assign(meta, m); return meta; },
        },
        ui: {
          notify: () => { notifyCalled = true; },
          setStatus: () => {},
          // No select function (A3)
        },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

      expect(result.success).toBe(true);
      expect(notifyCalled).toBe(true);
    });

    // Medium #2 fix: ask mode resume option NOT shown when user provides different doc
    it("ask aborted + different doc → resume option NOT shown, New pipeline first", async () => {
      await fs.writeFile(docPath, "new content", "utf-8");
      const config = makeTestConfig({ projectRoot: TMP, startStageMode: "ask" });
      const meta = makeTestMeta({
        currentStage: "plan",
        flowState: "aborted",
        requirementDoc: "old-doc.md",
      });
      let selectOptions: string[] = [];
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { Object.assign(meta, m); return meta; },
        },
        ui: {
          notify: () => {},
          setStatus: () => {},
          select: async (_msg: string, opts: string[]) => {
            selectOptions = opts;
            return "New pipeline";
          },
          confirm: async () => true,
        },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

      expect(result.success).toBe(true);
      // Medium #2 fix: different doc → resume not eligible, no resume option
      expect(selectOptions.some(o => o.startsWith("Resume stage"))).toBe(false);
      expect(selectOptions[0]).toBe("New pipeline");
    });

    // Medium #6: A1 discard confirm → confirm(true) starts new pipeline
    it("A1: aborted + New pipeline + confirm(true) → new pipeline", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      const config = makeTestConfig({ projectRoot: TMP, startStageMode: "ask" });
      const meta = makeTestMeta({
        currentStage: "plan",
        flowState: "aborted",
        requirementDoc: "old-doc.md",
      });
      const originalPipelineId = meta.pipelineId;
      let updatedMeta: any = null;
      let confirmCalled = false;
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { updatedMeta = m; Object.assign(meta, m); return meta; },
        },
        ui: {
          notify: () => {},
          setStatus: () => {},
          select: async (_msg: string, _opts: string[]) => "New pipeline",
          confirm: async (_msg: string) => { confirmCalled = true; return true; },
        },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

      expect(result.success).toBe(true);
      expect(confirmCalled).toBe(true);
      expect(updatedMeta).not.toBeNull();
      expect(updatedMeta.pipelineId).not.toBe(originalPipelineId);
      expect(updatedMeta.currentStage).toBe("clarify");
    });

    // Medium #6: A1 discard confirm → confirm(false) cancels
    it("A1: aborted + New pipeline + confirm(false) → cancelled, meta unchanged", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      const config = makeTestConfig({ projectRoot: TMP, startStageMode: "ask" });
      const meta = makeTestMeta({
        currentStage: "plan",
        flowState: "aborted",
        requirementDoc: "old-doc.md",
      });
      let updatedMeta: any = null;
      let confirmCalled = false;
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { updatedMeta = m; Object.assign(meta, m); return meta; },
        },
        ui: {
          notify: () => {},
          setStatus: () => {},
          select: async (_msg: string, _opts: string[]) => "New pipeline",
          confirm: async (_msg: string) => { confirmCalled = true; return false; },
        },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

      expect(result.success).toBe(false);
      expect(result.error).toContain("cancelled");
      expect(confirmCalled).toBe(true);
      expect(updatedMeta).toBeNull();
    });

    // Medium #6: A1 discard confirm for Spec stage
    it("A1: aborted + Spec stage + confirm(true) → new pipeline at selected stage", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      const config = makeTestConfig({ projectRoot: TMP, startStageMode: "ask" });
      const meta = makeTestMeta({
        currentStage: "plan",
        flowState: "aborted",
        requirementDoc: "old-doc.md",
      });
      const originalPipelineId = meta.pipelineId;
      let updatedMeta: any = null;
      let selectCallCount = 0;
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { updatedMeta = m; Object.assign(meta, m); return meta; },
        },
        ui: {
          notify: () => {},
          setStatus: () => {},
          select: async (_msg: string, _opts: string[]) => {
            selectCallCount++;
            if (selectCallCount === 1) return "Spec stage";
            return "Start at: develop";
          },
          confirm: async () => true,
        },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

      expect(result.success).toBe(true);
      expect(result.currentStage).toBe("develop");
      expect(updatedMeta.pipelineId).not.toBe(originalPipelineId);
      expect(updatedMeta.currentStage).toBe("develop");
      expect(updatedMeta.previousStage).toBe("design-review");
      expect(updatedMeta.stageVisitOrder).toEqual(["clarify", "plan", "design-review", "develop"]);
    });

    // Medium #6: A1 Spec stage + confirm(false) → cancelled
    it("A1: aborted + Spec stage + confirm(false) → cancelled", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      const config = makeTestConfig({ projectRoot: TMP, startStageMode: "ask" });
      const meta = makeTestMeta({
        currentStage: "plan",
        flowState: "aborted",
        requirementDoc: "old-doc.md",
      });
      let updatedMeta: any = null;
      let selectCallCount = 0;
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { updatedMeta = m; Object.assign(meta, m); return meta; },
        },
        ui: {
          notify: () => {},
          setStatus: () => {},
          select: async (_msg: string, _opts: string[]) => {
            selectCallCount++;
            if (selectCallCount === 1) return "Spec stage";
            return "Start at: develop";
          },
          confirm: async () => false,
        },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

      expect(result.success).toBe(false);
      expect(result.error).toContain("cancelled");
      expect(updatedMeta).toBeNull();
    });
  });

  // ─── Phase 144: checkVerifyFiles start-stage aware ─────────────────────────────
  describe("checkVerifyFiles start-stage aware (Phase 144)", () => {
    it("spec start develop → only checks develop+ (skips clarify/plan verify.md)", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      // Create develop and fix verify.md but NOT clarify/plan/review
      const developVerifyDir = path.join(TMP, ".pi", "references", "develop_spec");
      await fs.mkdir(developVerifyDir, { recursive: true });
      await fs.writeFile(path.join(developVerifyDir, "verify.md"), "---\nrules:\n---\n", "utf-8");
      const fixVerifyDir = path.join(TMP, ".pi", "references", "fix_spec");
      await fs.mkdir(fixVerifyDir, { recursive: true });
      await fs.writeFile(path.join(fixVerifyDir, "verify.md"), "---\nrules:\n---\n", "utf-8");

      const config = makeTestConfig({
        projectRoot: TMP,
        startStageMode: "ask",
        stages: Object.fromEntries(
          ["clarify", "plan", "design-review", "develop", "review", "fix", "awaiting_human", "completed"].map(
            (s, i, a) => [
              s,
              {
                agentPath: "a.md",
                skillPath: "s.md",
                nextStage: a[i + 1] ?? null,
                requireDomain: false,
                verify: (s === "develop" || s === "fix") ? { require: true } : undefined,
              },
            ],
          ),
        ) as any,
      });
      const meta = makeTestMeta({ currentStage: "", pipelineId: "" } as any);
      let updatedMeta: any = null;
      let selectCallCount = 0;
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { updatedMeta = m; Object.assign(meta, m); return meta; },
        },
        ui: {
          notify: () => {},
          setStatus: () => {},
          select: async (_msg: string, _opts: string[]) => {
            selectCallCount++;
            if (selectCallCount === 1) return "Spec stage";
            return "Start at: develop";
          },
        },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

      // Should succeed — clarify/plan verify.md not required when starting at develop
      expect(result.success).toBe(true);
      expect(updatedMeta.currentStage).toBe("develop");
    });

    it("start at clarify → checks ALL stages with verify.require=true", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      // No verify.md files exist at all
      const config = makeTestConfig({
        projectRoot: TMP,
        stages: Object.fromEntries(
          ["clarify", "plan", "design-review", "develop", "review", "fix", "awaiting_human", "completed"].map(
            (s, i, a) => [
              s,
              {
                agentPath: "a.md",
                skillPath: "s.md",
                nextStage: a[i + 1] ?? null,
                requireDomain: false,
                verify: (s === "develop" || s === "fix") ? { require: true } : undefined,
              },
            ],
          ),
        ) as any,
      });
      const meta = makeTestMeta({ currentStage: "", pipelineId: "" } as any);
      const ctx = createMockRuntimeCtx(meta);

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx);

      // Should fail — develop and fix verify.md missing when starting at clarify
      expect(result.success).toBe(false);
      expect(result.missingStages).toContain("develop");
      expect(result.missingStages).toContain("fix");
    });
  });

  // ─── Phase 144 Phase 2: clarify auto-launch injection ──────────────────────────
  describe("clarify auto-launch injection (Phase 144 Phase 2)", () => {
    it("fresh clarify + agentPath with frontmatter name → sendUserMessage called with @mention", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      // Create agent file with frontmatter name
      const agentDir = path.join(TMP, ".pi", "agents");
      await fs.mkdir(agentDir, { recursive: true });
      await fs.writeFile(
        path.join(agentDir, "clarify-agent.md"),
        "---\nname: feat-design-plan-agent\n---\n# Clarify Agent\n",
        "utf-8",
      );

      const config = makeTestConfig({
        projectRoot: TMP,
        stages: Object.fromEntries(
          ["clarify", "plan", "design-review", "develop", "review", "fix", "awaiting_human", "completed"].map(
            (s, i, a) => [
              s,
              {
                agentPath: s === "clarify" ? ".pi/agents/clarify-agent.md" : "a.md",
                skillPath: "s.md",
                nextStage: a[i + 1] ?? null,
                requireDomain: false,
              },
            ],
          ),
        ) as any,
      });
      const meta = makeTestMeta({ currentStage: "", pipelineId: "" } as any);
      const sentMessages: string[] = [];
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { Object.assign(meta, m); return meta; },
        },
        ui: { notify: () => {}, setStatus: () => {} },
        pi: { sendUserMessage: (msg: string) => { sentMessages.push(msg); } },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

      expect(result.success).toBe(true);
      expect(sentMessages).toHaveLength(1);
      expect(sentMessages[0]).toMatch(/^@feat-design-plan-agent req\.md 1 Pipeline: pipe-\d+-[a-z0-9]{6}$/);
    });

    it("agentPath file without frontmatter name → fallback to basename", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      // Create agent file WITHOUT frontmatter
      const agentDir = path.join(TMP, ".pi", "agents");
      await fs.mkdir(agentDir, { recursive: true });
      await fs.writeFile(
        path.join(agentDir, "my-clarify-agent.md"),
        "# Clarify Agent\nNo frontmatter here\n",
        "utf-8",
      );

      const config = makeTestConfig({
        projectRoot: TMP,
        stages: Object.fromEntries(
          ["clarify", "plan", "design-review", "develop", "review", "fix", "awaiting_human", "completed"].map(
            (s, i, a) => [
              s,
              {
                agentPath: s === "clarify" ? ".pi/agents/my-clarify-agent.md" : "a.md",
                skillPath: "s.md",
                nextStage: a[i + 1] ?? null,
                requireDomain: false,
              },
            ],
          ),
        ) as any,
      });
      const meta = makeTestMeta({ currentStage: "", pipelineId: "" } as any);
      const sentMessages: string[] = [];
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { Object.assign(meta, m); return meta; },
        },
        ui: { notify: () => {}, setStatus: () => {} },
        pi: { sendUserMessage: (msg: string) => { sentMessages.push(msg); } },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

      expect(result.success).toBe(true);
      expect(sentMessages).toHaveLength(1);
      expect(sentMessages[0]).toMatch(/^@my-clarify-agent req\.md 1 Pipeline: pipe-\d+-[a-z0-9]{6}$/);
    });

    // Medium #4 fix: agentPath file missing → no @mention inject, notify fallback only
    it("agentPath file missing → no inject, notify fallback, still returns success", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      const config = makeTestConfig({
        projectRoot: TMP,
        stages: Object.fromEntries(
          ["clarify", "plan", "design-review", "develop", "review", "fix", "awaiting_human", "completed"].map(
            (s, i, a) => [
              s,
              {
                // clarify agentPath points to non-existent file
                agentPath: s === "clarify" ? ".pi/agents/nonexistent.md" : "a.md",
                skillPath: "s.md",
                nextStage: a[i + 1] ?? null,
                requireDomain: false,
              },
            ],
          ),
        ) as any,
      });
      const meta = makeTestMeta({ currentStage: "", pipelineId: "" } as any);
      const sentMessages: string[] = [];
      let notifyMsg = "";
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { Object.assign(meta, m); return meta; },
        },
        ui: { notify: (msg: string) => { notifyMsg = msg; }, setStatus: () => {} },
        pi: { sendUserMessage: (msg: string) => { sentMessages.push(msg); } },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

      // Should succeed (fallback doesn't block)
      expect(result.success).toBe(true);
      // Medium #4 fix: file missing → no @mention inject, notify only
      expect(sentMessages).toHaveLength(0);
      expect(notifyMsg).toContain("@");
      expect(notifyMsg).toContain("req.md");
    });

    it("pi undefined → no throw, notify hint, still returns success", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      const config = makeTestConfig({ projectRoot: TMP });
      const meta = makeTestMeta({ currentStage: "", pipelineId: "" } as any);
      let notifyMsg = "";
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { Object.assign(meta, m); return meta; },
        },
        ui: { notify: (msg: string) => { notifyMsg = msg; }, setStatus: () => {} },
        // No pi object (undefined)
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

      expect(result.success).toBe(true);
      expect(notifyMsg).toContain("@");
      expect(notifyMsg).toContain("req.md");
    });

    // Medium #3 fix: spec→plan emits a notify hint
    it("spec→plan → notify emitted, no sendUserMessage", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      const config = makeTestConfig({
        projectRoot: TMP,
        startStageMode: "ask",
        stages: Object.fromEntries(
          ["clarify", "plan", "design-review", "develop", "review", "fix", "awaiting_human", "completed"].map(
            (s, i, a) => [
              s,
              {
                agentPath: "a.md",
                skillPath: "s.md",
                nextStage: a[i + 1] ?? null,
                requireDomain: false,
              },
            ],
          ),
        ) as any,
      });
      const meta = makeTestMeta({ currentStage: "", pipelineId: "" } as any);
      const sentMessages: string[] = [];
      const notifyMessages: string[] = [];
      let selectCallCount = 0;
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { Object.assign(meta, m); return meta; },
        },
        ui: {
          notify: (msg: string) => { notifyMessages.push(msg); },
          setStatus: () => {},
          select: async (_msg: string, _opts: string[]) => {
            selectCallCount++;
            if (selectCallCount === 1) return "Spec stage";
            return "Start at: plan";
          },
        },
        pi: { sendUserMessage: (msg: string) => { sentMessages.push(msg); } },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

      expect(result.success).toBe(true);
      expect(result.currentStage).toBe("plan");
      // No sendUserMessage for spec→plan (plan agent is task-invoked)
      expect(sentMessages).toHaveLength(0);
      // Medium #3 fix: notify hint for plan stage
      expect(notifyMessages.some(m => m.includes("plan"))).toBe(true);
    });

    it("spec→develop → no sendUserMessage call (no clarify inject)", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      // Create verify.md for develop and fix
      for (const s of ["develop", "fix"]) {
        const dir = path.join(TMP, ".pi", "references", `${s}_spec`);
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, "verify.md"), "---\n---\n", "utf-8");
      }

      const config = makeTestConfig({
        projectRoot: TMP,
        startStageMode: "ask",
        stages: Object.fromEntries(
          ["clarify", "plan", "design-review", "develop", "review", "fix", "awaiting_human", "completed"].map(
            (s, i, a) => [
              s,
              {
                agentPath: "a.md",
                skillPath: "s.md",
                nextStage: a[i + 1] ?? null,
                requireDomain: false,
              },
            ],
          ),
        ) as any,
      });
      const meta = makeTestMeta({ currentStage: "", pipelineId: "" } as any);
      const sentMessages: string[] = [];
      let selectCallCount = 0;
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { Object.assign(meta, m); return meta; },
        },
        ui: {
          notify: () => {},
          setStatus: () => {},
          select: async (_msg: string, _opts: string[]) => {
            selectCallCount++;
            if (selectCallCount === 1) return "Spec stage";
            return "Start at: develop";
          },
        },
        pi: { sendUserMessage: (msg: string) => { sentMessages.push(msg); } },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

      expect(result.success).toBe(true);
      expect(result.currentStage).toBe("develop");
      // No sendUserMessage for spec→develop
      expect(sentMessages).toHaveLength(0);
    });

    it("spec→clarify → injects sendUserMessage", async () => {
      await fs.writeFile(docPath, "content", "utf-8");
      // Medium #4 fix: agent file must exist for resolveAgentMention to inject @mention
      const agentDir = path.join(TMP, ".pi", "agents");
      await fs.mkdir(agentDir, { recursive: true });
      await fs.writeFile(
        path.join(agentDir, "clarify-agent.md"),
        "---\nname: clarify-agent\n---\n# Clarify\n",
        "utf-8",
      );
      const config = makeTestConfig({
        projectRoot: TMP,
        startStageMode: "ask",
        stages: Object.fromEntries(
          ["clarify", "plan", "design-review", "develop", "review", "fix", "awaiting_human", "completed"].map(
            (s, i, a) => [
              s,
              {
                agentPath: s === "clarify" ? ".pi/agents/clarify-agent.md" : "a.md",
                skillPath: "s.md",
                nextStage: a[i + 1] ?? null,
                requireDomain: false,
              },
            ],
          ),
        ) as any,
      });
      const meta = makeTestMeta({ currentStage: "", pipelineId: "" } as any);
      const sentMessages: string[] = [];
      let selectCallCount = 0;
      const ctx = {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => { Object.assign(meta, m); return meta; },
        },
        ui: {
          notify: () => {},
          setStatus: () => {},
          select: async (_msg: string, _opts: string[]) => {
            selectCallCount++;
            if (selectCallCount === 1) return "Spec stage";
            return "Start at: clarify";
          },
        },
        pi: { sendUserMessage: (msg: string) => { sentMessages.push(msg); } },
      };

      const cmd = createPipelineStartCommand(config);
      const result: any = await cmd.execute({ file: "req.md" }, ctx as any);

      expect(result.success).toBe(true);
      expect(result.currentStage).toBe("clarify");
      expect(sentMessages).toHaveLength(1);
      expect(sentMessages[0]).toMatch(/^@clarify-agent req\.md 1 Pipeline: pipe-\d+-[a-z0-9]{6}$/);
    });
  });
});

// ─── 187: pendingSpawns cleanup at lifecycle entry points ────────────────────

describe("187: pendingSpawns cleanup at lifecycle entry points", () => {
  it("buildStartMeta returns pendingSpawns: {}", () => {
    const config = makeTestConfig();
    const existingMeta = makeTestMeta({
      pendingSpawns: { develop: { agentName: "develop-agent", requestedAt: Date.now(), attempts: 0 } },
    });
    const { newMeta } = buildStartMeta(existingMeta, config, "req.md");
    expect(newMeta.pendingSpawns).toEqual({});
  });

  it("buildResumeMeta returns pendingSpawns: {}", () => {
    const config = makeTestConfig();
    const meta = makeTestMeta({
      currentStage: "develop",
      pendingSpawns: { review: { agentName: "review-agent", requestedAt: Date.now(), attempts: 0 } },
    });
    const newMeta = buildResumeMeta(meta, config);
    expect(newMeta.pendingSpawns).toEqual({});
  });
});
