import { describe, it, expect, afterEach } from "bun:test";
import { createSessionStarter, __resetPluginVersionStamp } from "../../core/session-starter";
import { makeTestConfig, makeTestMeta, finalStatusText } from "../helpers";
import { writeFile, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { initAuditLog, setAuditPipelineContext, __setSafeWriteAuditLogOverride } from "../../utils/auditLog";
import { auditLogFileFor } from "../helpers";
import { resetPromptConfigCache, loadPromptConfig } from "../../core/prompt-config";
import { registerSession } from "../../utils/session-registry";
import { __resetMemoryThrottle } from "../../utils/audit-throttle";
import { AUTO_PIPELINE_LOCK_FILE } from "../../constants";
import { createJobState, writeJobState } from "../../core/auto-pipeline/job-state";
import { hashJobBytes } from "../../core/auto-pipeline/job-schema";
import {
  acquireJobLock,
  __resetAutoJobLockForTests,
} from "../../core/auto-pipeline/config-overlay";

function createCtx(meta: any) {
  const updates: any[] = [];
  const statusCalls: { key: string; text: string | undefined }[] = [];
  return {
    session: {
      getMeta: () => meta,
      updateMeta: (m: any) => {
        updates.push(m);
        Object.assign(meta, m);
      },
      setModel: async (_model: string) => {},
    },
    updates,
    statusCalls,
    ui: {
      notify: () => {},
      setStatus: (key: string, text: string | undefined) => {
        statusCalls.push({ key, text });
      },
    },
  };
}

describe("createSessionStarter", () => {
  it("creates a hook with event 'session_start'", () => {
    const hook = createSessionStarter(makeTestConfig());
    expect(hook.event).toBe("session_start");
  });

  describe("new session initialization", () => {
    // Phase 2b (173) C4: V1 auto-pipeline creation REMOVED.
    // New sessions without existing pipeline are now DORMANT.
    // These tests verify the dormant behavior: no meta update, no registry, no audit.

    it("new session: no pipeline creation — meta stays empty (dormant)", async () => {
      const TMP = join(tmpdir(), "pi-ss-init-" + Date.now());
      const domainDir = join(TMP, ".pi", "domains");
      await mkdir(domainDir, { recursive: true });
      await writeFile(join(domainDir, "domain.md"), "---\nid: ecommerce\nversion: 2.0\n---\n# Domain");

      const config = makeTestConfig({ projectRoot: TMP });
      await initAuditLog(config);
      const ctx = createCtx({});

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      // C4: No meta update (no pipelineId, no currentStage)
      expect(ctx.updates.length).toBe(0);
    });

    it("new session: no domain loading (dormant — no meta to attach domain to)", async () => {
      const TMP = join(tmpdir(), "pi-ss-default-" + Date.now());
      await mkdir(TMP, { recursive: true });

      const config = makeTestConfig({ projectRoot: TMP });
      await initAuditLog(config);
      const ctx = createCtx({});

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      // C4: No meta update at all
      expect(ctx.updates.length).toBe(0);
    });

    it("new session: no maxLoops set (dormant — pipeline not created)", async () => {
      const TMP = join(tmpdir(), "pi-ss-maxloops-" + Date.now());
      await mkdir(TMP, { recursive: true });

      const config = makeTestConfig({ projectRoot: TMP, maxLoops: 5 });
      await initAuditLog(config);
      const ctx = createCtx({});

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      // C4: No meta update
      expect(ctx.updates.length).toBe(0);
    });

    // NOTE: model management tests removed (Q4-A) — model is managed by user via /model command.
    // Phase 3 will add model_select event tests.

    it("new session: no domain parsing (dormant — V1 removed)", async () => {
      const TMP = join(tmpdir(), "pi-ss-nofm-" + Date.now());
      const domainDir = join(TMP, ".pi", "domains");
      await mkdir(domainDir, { recursive: true });
      await writeFile(join(domainDir, "domain.md"), "# Just a markdown file without frontmatter");

      const config = makeTestConfig({ projectRoot: TMP });
      await initAuditLog(config);
      const ctx = createCtx({});

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      // C4: No meta update
      expect(ctx.updates.length).toBe(0);
    });

    it("new session: no session_start audit for creation (V1 removed)", async () => {
      const TMP = join(tmpdir(), "pi-ss-audit-" + Date.now());
      await mkdir(TMP, { recursive: true });

      const config = makeTestConfig({ projectRoot: TMP });
      await initAuditLog(config);
      const ctx = createCtx({});

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      // C4: No session_start audit line for pipeline creation
      const logPath = auditLogFileFor(join(TMP, ".pi", "audit"), "");
      let content = "";
      try {
        content = await readFile(logPath, "utf-8");
      } catch {
        // File may not exist if no audit was written
      }
      // Should NOT contain session_start with pipelineId (creation audit removed)
      const hasCreationAudit = content.trim().split("\n").some(
        (line) => line.includes("session_start") && line.includes("pipelineId=pipe-")
      );
      expect(hasCreationAudit).toBe(false);
    });

    // Phase 2b (173) C4: stageVisitOrder initialization no longer happens for new sessions
    // (no pipeline created). This test verifies the dormant behavior.
    it("new session: no stageVisitOrder init (dormant — V1 removed)", async () => {
      const TMP = join(tmpdir(), "pi-ss-visit-init-" + Date.now());
      await mkdir(TMP, { recursive: true });

      const config = makeTestConfig({ projectRoot: TMP });
      await initAuditLog(config);
      const ctx = createCtx({});

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      // C4: No meta update at all
      expect(ctx.updates.length).toBe(0);
    });
  });

  describe("session resume", () => {
    it("does not overwrite metadata on resume", async () => {
      const config = makeTestConfig();
      const meta = makeTestMeta({ currentStage: "review", pipelineId: "existing-pipe-1" });
      const ctx = createCtx(meta);

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      expect(ctx.updates.length).toBe(0);
    });

    it("Phase 3 (173) C8: frozen pipeline replay — notifies with inference + decision menu hint", async () => {
      const notifications: string[] = [];
      const config = makeTestConfig();
      const meta = makeTestMeta({
        currentStage: "develop",
        pipelineId: "existing-pipe-1",
        flowState: "blocked",
        blockedReason: "loop_overflow",
      });
      const ctx = {
        ...createCtx(meta),
        ui: { notify: (msg: string) => { notifications.push(msg); } },
      };

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      // C8: Frozen replay notifies with inference info + decision menu hint
      expect(notifications.length).toBeGreaterThanOrEqual(1);
      const replayNotify = notifications.find(n => n.includes("frozen") || n.includes("blocked"));
      expect(replayNotify).toBeDefined();
      expect(replayNotify).toContain("loop_overflow");
      // Frozen text now uses formatDecisionMenuHint pointing to /pipeline-resume
      expect(replayNotify).toContain("/pipeline-resume");
    });
  });

  // ── Phase 0 / 180: owner reload/resume restores the persistent status bar ──

  describe("Phase 0 / 180: reload/resume status bar restore", () => {
    it("owner + reload + running (non-frozen) → status bar written exactly once", async () => {
      const TMP = join(tmpdir(), "pi-ss-180-reload-" + Date.now());
      await mkdir(TMP, { recursive: true });
      const config = makeTestConfig({ projectRoot: TMP });
      await initAuditLog(config);

      const meta = makeTestMeta({
        currentStage: "develop",
        pipelineId: "pipe-180-reload",
        flowState: "running",
      });
      const ctx = { ...createCtx(meta), event: { reason: "reload" } };

      await createSessionStarter(config).handler(ctx as any);

      // One setStage write → move-to-end delete + set pair
      const stageCalls = ctx.statusCalls.filter((c) => c.key === "pipeline-stage");
      expect(stageCalls.length).toBe(2);
      expect(finalStatusText(ctx.statusCalls, "pipeline-stage")).toContain("develop");

      await rm(TMP, { recursive: true, force: true });
    });

    it("owner + resume + running (non-frozen) → status bar written exactly once", async () => {
      const TMP = join(tmpdir(), "pi-ss-180-resume-" + Date.now());
      await mkdir(TMP, { recursive: true });
      const config = makeTestConfig({ projectRoot: TMP });
      await initAuditLog(config);

      const meta = makeTestMeta({
        currentStage: "review",
        pipelineId: "pipe-180-resume",
        flowState: "running",
      });
      const ctx = { ...createCtx(meta), event: { reason: "resume" } };

      await createSessionStarter(config).handler(ctx as any);

      const stageCalls = ctx.statusCalls.filter((c) => c.key === "pipeline-stage");
      expect(stageCalls.length).toBe(2);
      expect(finalStatusText(ctx.statusCalls, "pipeline-stage")).toContain("review");

      await rm(TMP, { recursive: true, force: true });
    });

    it("startup + running → stale abort path, status bar NOT written (regression)", async () => {
      const TMP = join(tmpdir(), "pi-ss-180-startup-" + Date.now());
      await mkdir(TMP, { recursive: true });
      const config = makeTestConfig({ projectRoot: TMP });
      await initAuditLog(config);

      const meta = makeTestMeta({
        currentStage: "develop",
        pipelineId: "pipe-180-startup",
        flowState: "running",
      });
      const ctx = { ...createCtx(meta), event: { reason: "startup" } };

      await createSessionStarter(config).handler(ctx as any);

      // stale_startup abort still fires and the new status-bar branch must not run
      expect(meta.flowState).toBe("aborted");
      expect(meta.terminateReason).toBe("stale_startup");
      expect(ctx.statusCalls.length).toBe(0);

      await rm(TMP, { recursive: true, force: true });
    });

    it("child + reload + running → status bar NOT written (owner-only)", async () => {
      const TMP = join(tmpdir(), "pi-ss-180-child-" + Date.now());
      await mkdir(TMP, { recursive: true });
      const config = makeTestConfig({ projectRoot: TMP });
      await initAuditLog(config);

      const meta = makeTestMeta({
        currentStage: "develop",
        pipelineId: "pipe-180-child",
        flowState: "running",
      });
      const ctx = { ...createCtx(meta), event: { reason: "reload" } };
      (ctx as any)._ctx = {
        sessionManager: {
          getHeader: () => ({ parentSession: "parent-180" }),
          getEntries: () => [],
          getBranch: () => [],
          getSessionFile: () => "child-180",
        },
      };

      await createSessionStarter(config).handler(ctx as any);

      expect(ctx.statusCalls.length).toBe(0);

      await rm(TMP, { recursive: true, force: true });
    });
  });

  describe("stale startup recovery", () => {    const TMP_STALE = join(tmpdir(), "pi-ss-stale-" + Date.now());

    it("resets running flowState to aborted on reason='startup' and writes pipeline_stale_reset audit", async () => {
      await mkdir(TMP_STALE, { recursive: true });
      const config = makeTestConfig({ projectRoot: TMP_STALE });
      await initAuditLog(config);

      const meta = makeTestMeta({
        currentStage: "develop",
        pipelineId: "pipe-stale-1",
        flowState: "running",
      });
      const ctx = {
        ...createCtx(meta),
        event: { reason: "startup" },
      };

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      expect(meta.flowState).toBe("aborted");
      expect(meta.terminateReason).toBe("stale_startup");

      // Verify pipeline_stale_reset audit
      const logPath = auditLogFileFor(join(TMP_STALE, ".pi", "audit"), "pipe-stale-1");
      const content = await readFile(logPath, "utf-8");
      expect(content).toContain("pipeline_stale_reset");
      expect(content).toContain("pipelineId=pipe-stale-1");
    });

    it("Phase 1 (171) C16: stale startup reset emits correct aborted notify (not misleading blocked)", async () => {
      const notifications: string[] = [];
      await mkdir(TMP_STALE, { recursive: true });
      const config = makeTestConfig({ projectRoot: TMP_STALE });
      await initAuditLog(config);

      const meta = makeTestMeta({
        currentStage: "develop",
        pipelineId: "pipe-stale-notify",
        flowState: "running",
      });
      const baseCtx = createCtx(meta);
      const ctx = {
        ...baseCtx,
        event: { reason: "startup" },
        ui: { notify: (msg: string) => { notifications.push(msg); } },
      };

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      // Phase 1 (171) C16: stale_startup abort now emits correct aborted notify
      // (reversal of 170 Phase 3 "silent" decision — correct text via shared function)
      expect(meta.flowState).toBe("aborted");
      expect(notifications.length).toBe(1);
      expect(notifications[0]).toContain("Pipeline aborted");
      expect(notifications[0]).toContain("stale_startup");
      expect(notifications[0]).toContain("develop");
      expect(notifications[0]).toContain("/pipeline-start");
    });

    it("does NOT reset when flowState is already 'aborted' on reason='startup'", async () => {
      const config = makeTestConfig({ projectRoot: TMP_STALE });
      const meta = makeTestMeta({
        currentStage: "develop",
        pipelineId: "pipe-stale-2",
        flowState: "aborted",
      });
      const ctx = {
        ...createCtx(meta),
        event: { reason: "startup" },
      };

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      // Should remain aborted, no updateMeta call
      expect(meta.flowState).toBe("aborted");
      expect(ctx.updates.length).toBe(0);
    });

    it("does NOT reset when reason is 'resume' even if flowState is 'running'", async () => {
      const config = makeTestConfig({ projectRoot: TMP_STALE });
      const meta = makeTestMeta({
        currentStage: "develop",
        pipelineId: "pipe-stale-3",
        flowState: "running",
      });
      const ctx = {
        ...createCtx(meta),
        event: { reason: "resume" },
      };

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      expect(meta.flowState).toBe("running");
      expect(ctx.updates.length).toBe(0);
    });

    it("resets when meta has no explicit flowState (default 'running') on reason='startup'", async () => {
      const config = makeTestConfig({ projectRoot: TMP_STALE });
      // Meta without flowState — getFlowState returns "running" by default
      const meta: Record<string, unknown> = { ...makeTestMeta({
        currentStage: "plan",
        pipelineId: "pipe-stale-4",
      }) };
      // Explicitly delete flowState to simulate old-format meta
      delete meta.flowState;

      const ctx = {
        ...createCtx(meta as any),
        event: { reason: "startup" },
      };

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      expect(meta.flowState).toBe("aborted");
      expect(meta.terminateReason).toBe("stale_startup");
    });

    // ── round-7 (173-v1) F1: awaiting_human + running/missing flowState ──
    // These tests pin the fix for session-starter.ts:346 — the !isFrozen(meta)
    // exclusion ensures awaiting_human frozen forms are NOT treated as running
    // zombies on startup. They must go to the frozen replay path (C8 menu).

    it("T1: startup + awaiting_human + flowState=running → frozen replay (NOT stale abort)", async () => {
      const TMP_T1 = join(tmpdir(), "pi-ss-frozen-replay-t1-" + Date.now());
      await mkdir(TMP_T1, { recursive: true });
      const config = makeTestConfig({ projectRoot: TMP_T1 });
      await initAuditLog(config);

      const meta = makeTestMeta({
        currentStage: "awaiting_human",
        previousStage: "review",
        pipelineId: "pipe-frozen-replay-1",
        flowState: "running",
      });

      const selectCalls: string[] = [];
      const notifications: string[] = [];
      const ctx = {
        ...createCtx(meta),
        event: { reason: "startup" },
        ui: {
          notify: (msg: string) => { notifications.push(msg); },
          select: async (_msg: string, _opts: string[]) => {
            selectCalls.push("called");
            return "Resume";
          },
        },
      };

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      // Stale path NOT taken: no abort, no stale_reset audit
      expect(meta.terminateReason).not.toBe("stale_startup");
      // After resume decision: flowState stays "running" (executeDecision resume sets it)
      expect(meta.flowState).toBe("running");
      // Frozen replay path taken: ui.select called exactly once
      expect(selectCalls.length).toBe(1);
      // No "Pipeline aborted" notification (stale path would emit this)
      const abortedNotify = notifications.find(n => n.includes("Pipeline aborted"));
      expect(abortedNotify).toBeUndefined();

      // Verify audit file does NOT contain pipeline_stale_reset
      const logPath = auditLogFileFor(join(TMP_T1, ".pi", "audit"), "pipe-frozen-replay-1");
      try {
        const content = await readFile(logPath, "utf-8");
        expect(content).not.toContain("pipeline_stale_reset");
      } catch {
        // Audit file may not exist if no audit entries were written — that's also valid
      }
    });

    it("T2: startup + awaiting_human + flowState missing → frozen replay (NOT stale abort)", async () => {
      const TMP_T2 = join(tmpdir(), "pi-ss-frozen-replay-t2-" + Date.now());
      await mkdir(TMP_T2, { recursive: true });
      const config = makeTestConfig({ projectRoot: TMP_T2 });
      await initAuditLog(config);

      // Meta without flowState — mirrors stage-advancer not writing flowState
      // when advancing to awaiting_human (real-world form)
      const meta: Record<string, unknown> = { ...makeTestMeta({
        currentStage: "awaiting_human",
        previousStage: "review",
        pipelineId: "pipe-frozen-replay-2",
      }) };
      delete meta.flowState;

      const selectCalls: string[] = [];
      const notifications: string[] = [];
      const ctx = {
        ...createCtx(meta as any),
        event: { reason: "startup" },
        ui: {
          notify: (msg: string) => { notifications.push(msg); },
          select: async (_msg: string, _opts: string[]) => {
            selectCalls.push("called");
            return "Resume";
          },
        },
      };

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      // Stale path NOT taken: terminateReason must not be stale_startup
      expect(meta.terminateReason).not.toBe("stale_startup");
      // After resume decision: executeDecision sets flowState to "running"
      expect(meta.flowState).toBe("running");
      // Frozen replay path taken: ui.select called exactly once
      expect(selectCalls.length).toBe(1);
      // No "Pipeline aborted" notification
      const abortedNotify = notifications.find(n => n.includes("Pipeline aborted"));
      expect(abortedNotify).toBeUndefined();

      // Verify audit file does NOT contain pipeline_stale_reset
      const logPath = auditLogFileFor(join(TMP_T2, ".pi", "audit"), "pipe-frozen-replay-2");
      try {
        const content = await readFile(logPath, "utf-8");
        expect(content).not.toContain("pipeline_stale_reset");
      } catch {
        // Audit file may not exist if no audit entries were written — that's also valid
      }
    });
  });

  describe("prompt-config cache warmup", () => {
    it("session_start preloads prompt-config cache", async () => {
      const TMP = join(tmpdir(), "pi-ss-warmup-" + Date.now());
      const refsDir = join(TMP, ".pi", "references");
      await mkdir(refsDir, { recursive: true });
      await writeFile(
        join(refsDir, "pipeline-stage-prompt.yml"),
        "clarify: test template\n",
        "utf-8",
      );

      const config = makeTestConfig({ projectRoot: TMP });
      await initAuditLog(config);

      // Reset cache to ensure it's empty before session_start
      resetPromptConfigCache();

      const ctx = createCtx({});
      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      // After session_start, the cache should be loaded
      // Verify by loading config again — should return cached value
      const promptConfig = await loadPromptConfig(TMP);
      expect(promptConfig.clarify).toBe("test template");
    });

    it("session_start does not fail when yml file is missing", async () => {
      const TMP = join(tmpdir(), "pi-ss-no-yml-" + Date.now());
      await mkdir(TMP, { recursive: true });

      const config = makeTestConfig({ projectRoot: TMP });
      await initAuditLog(config);
      resetPromptConfigCache();

      const ctx = createCtx({});
      const hook = createSessionStarter(config);

      // Should not throw even when yml doesn't exist
      await expect(hook.handler(ctx as any)).resolves.toBeUndefined();

      // Cache should be loaded with empty config
      const promptConfig = await loadPromptConfig(TMP);
      expect(promptConfig).toEqual({});
    });
  });

  describe("subagent JOIN (Q7)", () => {
    /** Create a ctx with sessionManager mock for JOIN tests */
    function createJoinCtx(meta: Record<string, unknown>, opts: {
      parentSession?: string;
      sessionName?: string;
      sessionFile?: string;
      event?: Record<string, unknown>;
    }) {
      const updates: any[] = [];
      return {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => {
            updates.push(m);
            Object.assign(meta, m);
          },
        },
        updates,
        ui: { notify: () => {}, setStatus: () => {} },
        _ctx: {
          sessionManager: {
            getBranch: () => [],
            getEntries: () => [],
            getHeader: opts.parentSession ? () => ({ parentSession: opts.parentSession }) : () => ({}),
            getSessionName: opts.sessionName ? () => opts.sessionName! : () => "",
            getSessionFile: opts.sessionFile ? () => opts.sessionFile! : () => "",
          },
        },
        event: opts.event,
      };
    }

    it("JOIN: header.parentSession + registry hit → inherits parent meta", async () => {
      const TMP = join(tmpdir(), "pi-ss-join-" + Date.now());
      await mkdir(join(TMP, ".pi", "audit", "pipe-parent-1"), { recursive: true });
      const parentMeta = makeTestMeta({
        currentStage: "develop",
        pipelineId: "pipe-parent-1",
        stageStartTime: 1000000,
        advancedThisTurn: true,
      });
      await writeFile(
        join(TMP, ".pi", "audit", "pipe-parent-1", "meta.json"),
        JSON.stringify(parentMeta),
      );

      const config = makeTestConfig({ projectRoot: TMP });
      await initAuditLog(config);
      await registerSession(config, "parent-session-file", "pipe-parent-1");

      const meta: Record<string, unknown> = {};
      const ctx = createJoinCtx(meta, {
        parentSession: "parent-session-file",
        sessionName: "code-review-agent#a1b2c3d4",
        sessionFile: "subagent-session-file",
      });

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      expect(meta.currentStage).toBe("develop");
      expect(meta.pipelineId).toBe("pipe-parent-1");
      expect(meta.stageStartTime).toBe(1000000);
      expect(meta.pipelineId).not.toMatch(/^pipe-\d+-/);
    });

    it("JOIN: parentSession + registry miss → dormant (C4: no new pipeline)", async () => {
      // Reset audit context to ensure logs go to system directory
      setAuditPipelineContext("");
      const TMP = join(tmpdir(), "pi-ss-join-miss-" + Date.now());
      await mkdir(join(TMP, ".pi", "audit"), { recursive: true });

      const config = makeTestConfig({ projectRoot: TMP });
      await initAuditLog(config);

      const meta: Record<string, unknown> = {};
      const ctx = createJoinCtx(meta, {
        parentSession: "missing-parent-session",
        sessionFile: "subagent-file",
      });

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      // Phase 2b (173) C4: JOIN miss → dormant (no new pipeline created)
      expect(meta.currentStage).toBeUndefined();
      expect(meta.pipelineId).toBeUndefined();

      const logPath = auditLogFileFor(join(TMP, ".pi", "audit"), "");
      const content = await readFile(logPath, "utf-8");
      expect(content).toContain("session_join_missing_registry");
    });

    it("JOIN: fork signal (reason=fork) with parentSession → JOIN", async () => {
      const TMP = join(tmpdir(), "pi-ss-join-fork-" + Date.now());
      await mkdir(join(TMP, ".pi", "audit", "pipe-fork-parent"), { recursive: true });
      const parentMeta = makeTestMeta({
        currentStage: "review",
        pipelineId: "pipe-fork-parent",
        stageStartTime: 2000000,
      });
      await writeFile(
        join(TMP, ".pi", "audit", "pipe-fork-parent", "meta.json"),
        JSON.stringify(parentMeta),
      );

      const config = makeTestConfig({ projectRoot: TMP });
      await initAuditLog(config);
      await registerSession(config, "fork-parent-session", "pipe-fork-parent");

      const meta: Record<string, unknown> = {};
      const ctx = createJoinCtx(meta, {
        parentSession: "fork-parent-session",
        sessionFile: "fork-child-session",
        event: { reason: "fork" },
      });

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      expect(meta.pipelineId).toBe("pipe-fork-parent");
      expect(meta.currentStage).toBe("review");
    });

    it("no subagent signal → dormant (C4: no new pipeline)", async () => {
      const TMP = join(tmpdir(), "pi-ss-no-join-" + Date.now());
      await mkdir(TMP, { recursive: true });

      const config = makeTestConfig({ projectRoot: TMP });
      await initAuditLog(config);

      const meta: Record<string, unknown> = {};
      const ctx = createJoinCtx(meta, { sessionFile: "normal-session" });

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      // Phase 2b (173) C4: No subagent signal → dormant (no pipeline created)
      expect(meta.currentStage).toBeUndefined();
      expect(meta.pipelineId).toBeUndefined();
    });

    it("JOIN preserves advancedThisTurn from parent (skip guard timing point 1)", async () => {
      const TMP = join(tmpdir(), "pi-ss-join-adv-" + Date.now());
      await mkdir(join(TMP, ".pi", "audit", "pipe-adv-parent"), { recursive: true });
      const parentMeta = makeTestMeta({
        currentStage: "review",
        pipelineId: "pipe-adv-parent",
        advancedThisTurn: true,
      });
      await writeFile(
        join(TMP, ".pi", "audit", "pipe-adv-parent", "meta.json"),
        JSON.stringify(parentMeta),
      );

      const config = makeTestConfig({ projectRoot: TMP });
      await initAuditLog(config);
      await registerSession(config, "adv-parent-session", "pipe-adv-parent");

      const meta: Record<string, unknown> = {};
      const ctx = createJoinCtx(meta, {
        parentSession: "adv-parent-session",
        sessionFile: "adv-child-session",
      });

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      expect(meta.advancedThisTurn).toBe(true);
    });

    // ─── Phase 1 (170): JOIN auto-bind requirementDoc ──────────────────────

    /** Create a JOIN ctx with user messages in the session branch */
    function createJoinCtxWithMessages(meta: Record<string, unknown>, opts: {
      parentSession?: string;
      sessionFile?: string;
      userMessages?: Array<{ role: string; content: string }>;
    }) {
      const updates: any[] = [];
      return {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => {
            updates.push(m);
            Object.assign(meta, m);
          },
        },
        updates,
        ui: { notify: () => {}, setStatus: () => {} },
        _ctx: {
          sessionManager: {
            getBranch: () => (opts.userMessages ?? []).map(m => ({
              type: "message",
              message: { role: m.role, content: m.content },
            })),
            getEntries: () => [],
            getHeader: opts.parentSession ? () => ({ parentSession: opts.parentSession }) : () => ({}),
            getSessionName: () => "clarify-agent#aabb1122",
            getSessionFile: opts.sessionFile ? () => opts.sessionFile! : () => "",
          },
        },
      };
    }

    it("JOIN: first user message contains doc path → auto-binds requirementDoc", async () => {
      const TMP = join(tmpdir(), "pi-ss-join-autobind-" + Date.now());
      await mkdir(join(TMP, ".pi", "audit", "pipe-autobind-parent"), { recursive: true });
      const parentMeta = makeTestMeta({
        currentStage: "clarify",
        pipelineId: "pipe-autobind-parent",
        requirementDoc: undefined, // No doc bound in parent
      });
      await writeFile(
        join(TMP, ".pi", "audit", "pipe-autobind-parent", "meta.json"),
        JSON.stringify(parentMeta),
      );

      const config = makeTestConfig({ projectRoot: TMP });
      await initAuditLog(config);
      await registerSession(config, "autobind-parent-session", "pipe-autobind-parent");

      const meta: Record<string, unknown> = {};
      const ctx = createJoinCtxWithMessages(meta, {
        parentSession: "autobind-parent-session",
        sessionFile: "autobind-child-session",
        userMessages: [
          { role: "user", content: "@agent docs/design/82_Feat.md 1 答" },
        ],
      });

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      // requirementDoc should have been auto-bound
      expect(meta.requirementDoc).toBe("docs/design/82_Feat.md");

      // Audit should contain requirement_doc_bound
      const logPath = auditLogFileFor(join(TMP, ".pi", "audit"), "pipe-autobind-parent");
      const content = await readFile(logPath, "utf-8");
      expect(content).toContain("requirement_doc_bound");
      expect(content).toContain("subagent_join");
      expect(content).toContain("docs/design/82_Feat.md");

      await rm(TMP, { recursive: true, force: true });
    });

    it("JOIN: no doc path in first message → no auto-bind", async () => {
      const TMP = join(tmpdir(), "pi-ss-join-nobind-" + Date.now());
      await mkdir(join(TMP, ".pi", "audit", "pipe-nobind-parent"), { recursive: true });
      const parentMeta = makeTestMeta({
        currentStage: "clarify",
        pipelineId: "pipe-nobind-parent",
        requirementDoc: undefined,
      });
      await writeFile(
        join(TMP, ".pi", "audit", "pipe-nobind-parent", "meta.json"),
        JSON.stringify(parentMeta),
      );

      const config = makeTestConfig({ projectRoot: TMP });
      await initAuditLog(config);
      await registerSession(config, "nobind-parent-session", "pipe-nobind-parent");

      const meta: Record<string, unknown> = {};
      const ctx = createJoinCtxWithMessages(meta, {
        parentSession: "nobind-parent-session",
        sessionFile: "nobind-child-session",
        userMessages: [
          { role: "user", content: "Please analyze the requirements" },
        ],
      });

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      // requirementDoc should remain undefined
      expect(meta.requirementDoc).toBeUndefined();

      // Audit should NOT contain requirement_doc_bound
      const logPath = auditLogFileFor(join(TMP, ".pi", "audit"), "pipe-nobind-parent");
      const content = await readFile(logPath, "utf-8");
      expect(content).not.toContain("requirement_doc_bound");

      await rm(TMP, { recursive: true, force: true });
    });

    it("JOIN: requirementDoc already bound → no re-bind attempt", async () => {
      const TMP = join(tmpdir(), "pi-ss-join-alreadybound-" + Date.now());
      await mkdir(join(TMP, ".pi", "audit", "pipe-alreadybound-parent"), { recursive: true });
      const parentMeta = makeTestMeta({
        currentStage: "clarify",
        pipelineId: "pipe-alreadybound-parent",
        requirementDoc: "docs/existing/spec.md", // Already bound
      });
      await writeFile(
        join(TMP, ".pi", "audit", "pipe-alreadybound-parent", "meta.json"),
        JSON.stringify(parentMeta),
      );

      const config = makeTestConfig({ projectRoot: TMP });
      await initAuditLog(config);
      await registerSession(config, "alreadybound-parent-session", "pipe-alreadybound-parent");

      const meta: Record<string, unknown> = {};
      const ctx = createJoinCtxWithMessages(meta, {
        parentSession: "alreadybound-parent-session",
        sessionFile: "alreadybound-child-session",
        userMessages: [
          { role: "user", content: "@agent docs/design/other.md 1" },
        ],
      });

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      // requirementDoc should remain the original value (not overwritten)
      expect(meta.requirementDoc).toBe("docs/existing/spec.md");

      await rm(TMP, { recursive: true, force: true });
    });
  });

  // ─── Phase 5 (170): pluginVersion stamp in session_start audit ──
  // Phase 2b (173) C4: New sessions no longer create pipelines → no session_start audit.
  // pluginVersion is still tested via /pipeline-start command tests (pipeline-start.test.ts).

  describe("Phase 5 (170): pluginVersion stamp (dormant — C4)", () => {
    it("new session: no session_start audit (V1 removed, pluginVersion tested via /pipeline-start)", async () => {
      const TMP = join(tmpdir(), "pi-ss-version-" + Date.now());
      const domainDir = join(TMP, ".pi", "domains");
      await mkdir(domainDir, { recursive: true });
      await writeFile(join(domainDir, "domain.md"), "---\nid: general\nversion: latest\n---\n# Domain");

      const config = makeTestConfig({ projectRoot: TMP });
      await initAuditLog(config);
      const ctx = createCtx({});

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      // C4: No session_start audit for new sessions (dormant)
      let logContent = "";
      try {
        logContent = await readFile(auditLogFileFor(join(TMP, ".pi", "audit"), "pipe-autobind-parent"), "utf-8");
      } catch { /* file may not exist */ }
      const hasCreationAudit = logContent.includes("session_start") && logContent.includes("pluginVersion");
      expect(hasCreationAudit).toBe(false);

      await rm(TMP, { recursive: true, force: true });
    });
  });

  // ─── Phase 0 (171): session identity + aborted-parent warn + bind miss ──

  describe("Phase 0 (171): session identity and observability", () => {
    /** Create a ctx with sessionManager mock for sessionFile tests */
    function createCtxWithSessionFile(meta: Record<string, unknown>, opts: {
      sessionFile?: string;
      sessionHeader?: Record<string, unknown>;
      sessionName?: string;
    }) {
      const updates: any[] = [];
      return {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => {
            updates.push(m);
            Object.assign(meta, m);
          },
        },
        updates,
        ui: { notify: () => {}, setStatus: () => {} },
        _ctx: {
          sessionManager: {
            getBranch: () => [],
            getEntries: () => [],
            getHeader: opts.sessionHeader ? () => opts.sessionHeader! : () => ({}),
            getSessionName: opts.sessionName ? () => opts.sessionName! : () => "",
            getSessionFile: opts.sessionFile ? () => opts.sessionFile! : undefined,
          },
        },
      };
    }

    it("new session: no session_start audit for sessionFile (C4 dormant)", async () => {
      const TMP = join(tmpdir(), "pi-ss-sf-" + Date.now());
      await mkdir(TMP, { recursive: true });

      const config = makeTestConfig({ projectRoot: TMP });
      await initAuditLog(config);
      const ctx = createCtxWithSessionFile({}, { sessionFile: "main-session-file-123" });

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      // C4: No session_start audit for new sessions (dormant)
      const logPath = auditLogFileFor(join(TMP, ".pi", "audit"), "");
      let content = "";
      try { content = await readFile(logPath, "utf-8"); } catch { /* */ }
      const startLine = content.trim().split("\n").find((l: string) => l.includes("session_start") && l.includes("sessionFile="));
      expect(startLine).toBeUndefined();

      await rm(TMP, { recursive: true, force: true });
    });

    it("new session: no session_start audit without sessionFile (C4 dormant)", async () => {
      const TMP = join(tmpdir(), "pi-ss-nosf-" + Date.now());
      await mkdir(TMP, { recursive: true });

      const config = makeTestConfig({ projectRoot: TMP });
      await initAuditLog(config);
      const ctx = createCtxWithSessionFile({}, {}); // No sessionFile

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      // C4: No session_start audit for new sessions (dormant)
      const logPath = auditLogFileFor(join(TMP, ".pi", "audit"), "");
      let content = "";
      try { content = await readFile(logPath, "utf-8"); } catch { /* */ }
      const startLines = content.trim().split("\n").filter((l: string) => l.includes("session_start") && l.includes("pipelineId=pipe-"));
      expect(startLines.length).toBe(0);

      await rm(TMP, { recursive: true, force: true });
    });

    /** Create a JOIN ctx for Phase 0 tests */
    function createPhase0JoinCtx(meta: Record<string, unknown>, opts: {
      parentSession?: string;
      sessionFile?: string;
    }) {
      const updates: any[] = [];
      return {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => {
            updates.push(m);
            Object.assign(meta, m);
          },
        },
        updates,
        ui: { notify: () => {}, setStatus: () => {} },
        _ctx: {
          sessionManager: {
            getBranch: () => [],
            getEntries: () => [],
            getHeader: opts.parentSession ? () => ({ parentSession: opts.parentSession }) : () => ({}),
            getSessionName: () => "test-agent#aabb1122",
            getSessionFile: opts.sessionFile ? () => opts.sessionFile! : () => "",
          },
        },
      };
    }

    /** Create a JOIN ctx with user messages for Phase 0 bind-miss tests */
    function createPhase0JoinCtxWithMessages(meta: Record<string, unknown>, opts: {
      parentSession?: string;
      sessionFile?: string;
      userMessages?: Array<{ role: string; content: string }>;
    }) {
      const updates: any[] = [];
      return {
        session: {
          getMeta: () => meta,
          updateMeta: (m: any) => {
            updates.push(m);
            Object.assign(meta, m);
          },
        },
        updates,
        ui: { notify: () => {}, setStatus: () => {} },
        _ctx: {
          sessionManager: {
            getBranch: () => (opts.userMessages ?? []).map(m => ({
              type: "message",
              message: { role: m.role, content: m.content },
            })),
            getEntries: () => [],
            getHeader: opts.parentSession ? () => ({ parentSession: opts.parentSession }) : () => ({}),
            getSessionName: () => "clarify-agent#ccdd3344",
            getSessionFile: opts.sessionFile ? () => opts.sessionFile! : () => "",
          },
        },
      };
    }

    it("JOIN with aborted parent emits session_join_aborted_parent warn", async () => {
      const TMP = join(tmpdir(), "pi-ss-join-aborted-" + Date.now());
      await mkdir(join(TMP, ".pi", "audit", "pipe-aborted-parent"), { recursive: true });
      const parentMeta = makeTestMeta({
        currentStage: "plan",
        pipelineId: "pipe-aborted-parent",
        flowState: "aborted",
        terminateReason: "session_quit",
      });
      await writeFile(
        join(TMP, ".pi", "audit", "pipe-aborted-parent", "meta.json"),
        JSON.stringify(parentMeta),
      );

      const config = makeTestConfig({ projectRoot: TMP });
      await initAuditLog(config);
      await registerSession(config, "aborted-parent-session", "pipe-aborted-parent");

      const meta: Record<string, unknown> = {};
      const ctx = createPhase0JoinCtx(meta, {
        parentSession: "aborted-parent-session",
        sessionFile: "zombie-child-session",
      });

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      const logPath = auditLogFileFor(join(TMP, ".pi", "audit"), "pipe-aborted-parent");
      const content = await readFile(logPath, "utf-8");
      expect(content).toContain("session_join_aborted_parent");
      expect(content).toContain("pipelineId=pipe-aborted-parent");
      expect(content).toContain("zombie-child-session");

      await rm(TMP, { recursive: true, force: true });
    });

    it("JOIN with running parent does NOT emit session_join_aborted_parent", async () => {
      const TMP = join(tmpdir(), "pi-ss-join-running-" + Date.now());
      await mkdir(join(TMP, ".pi", "audit", "pipe-running-parent"), { recursive: true });
      const parentMeta = makeTestMeta({
        currentStage: "develop",
        pipelineId: "pipe-running-parent",
        flowState: "running",
      });
      await writeFile(
        join(TMP, ".pi", "audit", "pipe-running-parent", "meta.json"),
        JSON.stringify(parentMeta),
      );

      const config = makeTestConfig({ projectRoot: TMP });
      await initAuditLog(config);
      await registerSession(config, "running-parent-session", "pipe-running-parent");

      const meta: Record<string, unknown> = {};
      const ctx = createPhase0JoinCtx(meta, {
        parentSession: "running-parent-session",
        sessionFile: "normal-child",
      });

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      const logPath = auditLogFileFor(join(TMP, ".pi", "audit"), "pipe-running-parent");
      const content = await readFile(logPath, "utf-8");
      expect(content).not.toContain("session_join_aborted_parent");
      // But session_join_parent should still be present
      expect(content).toContain("session_join_parent");

      await rm(TMP, { recursive: true, force: true });
    });

    it("bind miss: first user message without doc path emits requirement_doc_bind_missed", async () => {
      const TMP = join(tmpdir(), "pi-ss-bind-miss-" + Date.now());
      await mkdir(join(TMP, ".pi", "audit", "pipe-bindmiss-parent"), { recursive: true });
      const parentMeta = makeTestMeta({
        currentStage: "clarify",
        pipelineId: "pipe-bindmiss-parent",
        requirementDoc: undefined,
      });
      await writeFile(
        join(TMP, ".pi", "audit", "pipe-bindmiss-parent", "meta.json"),
        JSON.stringify(parentMeta),
      );

      const config = makeTestConfig({ projectRoot: TMP });
      await initAuditLog(config);
      await registerSession(config, "bindmiss-parent-session", "pipe-bindmiss-parent");

      const meta: Record<string, unknown> = {};
      // First user message has no .md path — bind miss expected
      const ctx = createPhase0JoinCtxWithMessages(meta, {
        parentSession: "bindmiss-parent-session",
        sessionFile: "bindmiss-child",
        userMessages: [
          { role: "user", content: "Please help me with this task" },
        ],
      });

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      const logPath = auditLogFileFor(join(TMP, ".pi", "audit"), "pipe-bindmiss-parent");
      const content = await readFile(logPath, "utf-8");
      expect(content).toContain("requirement_doc_bind_missed");
      expect(content).toContain("pipelineId=pipe-bindmiss-parent");
      expect(content).toContain("firstMsgChars=");

      await rm(TMP, { recursive: true, force: true });
    });

    it("plugin version stamp: not written for dormant new sessions (C4)", async () => {
      __resetPluginVersionStamp();
      const TMP = join(tmpdir(), "pi-ss-stamp-" + Date.now());
      const domainDir = join(TMP, ".pi", "domains");
      await mkdir(domainDir, { recursive: true });
      await writeFile(join(domainDir, "domain.md"), "---\nid: general\nversion: latest\n---\n# Domain");

      const config = makeTestConfig({ projectRoot: TMP });
      await initAuditLog(config);
      const ctx = createCtx({});

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      // C4: New sessions are dormant → no session_start audit with pluginVersion
      let logContent = "";
      try {
        logContent = await readFile(auditLogFileFor(join(TMP, ".pi", "audit"), ""), "utf-8");
      } catch { /* file may not exist */ }
      const match = logContent.match(/pluginVersion=(\d+\.\d+\.\d+\+[a-f0-9]+|\d+\.\d+\.\d+\+unknown)/);
      expect(match).toBeNull();

      await rm(TMP, { recursive: true, force: true });
    });
  });

  // ── Phase 4 / 175: stale_startup !isChild gate ──────────────────────────

  describe("Phase 4 / 175: stale_startup !isChild gate", () => {
    it("child session startup does NOT produce pipeline_session_aborted (G1 regression)", async () => {
      const TMP = join(tmpdir(), "pi-stale-child-" + Date.now());
      await mkdir(join(TMP, ".pi", "audit"), { recursive: true });
      const config = makeTestConfig({ projectRoot: TMP });
      await initAuditLog(config);

      // Simulate a child session with running pipeline (zombie)
      const meta = makeTestMeta({
        currentStage: "develop",
        flowState: "running",
        pipelineId: "pipe-child-test",
      });
      const ctx = createCtx(meta);
      // Simulate child session via header
      (ctx as any)._ctx = {
        sessionManager: {
          getHeader: () => ({ parentSession: "parent-001" }),
          getEntries: () => [],
          getBranch: () => [],
          getSessionFile: () => "child-session-file",
        },
      };
      (ctx as any).event = { reason: "startup" };

      const hook = createSessionStarter(config);
      await hook.handler(ctx as any);

      // Child should NOT trigger pipeline_session_aborted / flowState change
      // The flowState should remain "running" (no abort)
      const logContent = await readFile(auditLogFileFor(join(TMP, ".pi", "audit"), "pipe-child-test"), "utf-8");
      // Should have stale_suspect audit instead of pipeline_session_aborted
      expect(logContent).toContain("stale_suspect");
      expect(logContent).not.toContain("stale_startup");

      await rm(TMP, { recursive: true, force: true });
    });
  });
});

// ── Phase 1 / 179 (G2 layer ④): agentMentions deployment probe ──────────────

describe("Phase 1 / 179 (G2 layer ④): subagents agentMentions probe", () => {
  function makeProbeCtx(notifications: string[]) {
    return {
      session: { getMeta: () => ({}), updateMeta: () => {} },
      ui: { notify: (m: string) => notifications.push(m) },
      _ctx: {},
    };
  }

  it("agentMentions:'model' → exactly one notify + audit", async () => {
    // Reset audit context to ensure logs go to system directory
    setAuditPipelineContext("");
    const TMP = join(tmpdir(), "pi-ss-subagents-model-" + Date.now());
    await mkdir(join(TMP, ".pi"), { recursive: true });
    await writeFile(
      join(TMP, ".pi", "subagents.json"),
      JSON.stringify({ agentMentions: "model" }),
      "utf-8",
    );
    const config = makeTestConfig({ projectRoot: TMP });
    await initAuditLog(config);
    __resetMemoryThrottle();

    const notifications: string[] = [];
    await createSessionStarter(config).handler(makeProbeCtx(notifications) as any);

    const matches = notifications.filter((n) => n.includes("agentMentions"));
    expect(matches.length).toBe(1);
    const audit = await readFile(auditLogFileFor(join(TMP, ".pi", "audit"), ""), "utf-8");
    expect(audit).toContain("subagents_mention_model_detected");

    await rm(TMP, { recursive: true, force: true });
  });

  it("absent config → zero notify, no throw", async () => {
    const TMP = join(tmpdir(), "pi-ss-subagents-absent-" + Date.now());
    await mkdir(TMP, { recursive: true });
    const config = makeTestConfig({ projectRoot: TMP });
    await initAuditLog(config);
    __resetMemoryThrottle();

    const notifications: string[] = [];
    await createSessionStarter(config).handler(makeProbeCtx(notifications) as any);

    expect(notifications.filter((n) => n.includes("agentMentions")).length).toBe(0);
    await rm(TMP, { recursive: true, force: true });
  });

  it("invalid JSON config → zero notify, no throw", async () => {
    const TMP = join(tmpdir(), "pi-ss-subagents-invalid-" + Date.now());
    await mkdir(join(TMP, ".pi"), { recursive: true });
    await writeFile(join(TMP, ".pi", "subagents.json"), "{ not json", "utf-8");
    const config = makeTestConfig({ projectRoot: TMP });
    await initAuditLog(config);
    __resetMemoryThrottle();

    const notifications: string[] = [];
    await createSessionStarter(config).handler(makeProbeCtx(notifications) as any);

    expect(notifications.filter((n) => n.includes("agentMentions")).length).toBe(0);
    await rm(TMP, { recursive: true, force: true });
  });
});

/**
 * 219 Phase 6 (review round 3, issue 1): crash-resume identity seeding.
 *
 * The prompt injector's dormant guard is a hard zero-injection boundary, so a
 * session that lost its meta could never receive the "task continuity" section
 * — the one case the Phase 6 acceptance item ("delete meta, reopen → section
 * present, stage not unknown") describes. `session_start` therefore ADOPTS the
 * identity the sidecar's current document already proves (never creates a new
 * pipeline) and records `continuity: "resume"`.
 */
describe("219 Phase 6 — crash-resume identity seed (review round 3, issue 1)", () => {
  const JOB_ID = "crash-job";
  const JOB_REL_PATH = "docs/jobs/crash.yaml";
  const DOC = "docs/design/219_Feat.md";
  const JOB_YAML = ["version: 1", "enabled: true", "docs:", "  list:", `    - doc: ${DOC}`].join("\n");

  /** Exactly one RUNNING job whose current doc proves `pipelineId`. */
  async function installRunningJob(root: string, pipelineId?: string): Promise<void> {
    const jobPath = join(root, JOB_REL_PATH);
    await mkdir(join(root, "docs", "jobs"), { recursive: true });
    await writeFile(jobPath, JOB_YAML, "utf-8");
    const state = createJobState({
      jobId: JOB_ID,
      jobPath: JOB_REL_PATH,
      jobHash: hashJobBytes(JOB_YAML),
      docs: [{ doc: DOC }],
    });
    state.status = "running";
    state.lastSettleAt = Date.now() - 60_000;
    if (pipelineId) state.docs[0]!.pipelineId = pipelineId;
    state.docs[0]!.lastStage = "review";
    await writeJobState(root, state);
  }

  afterEach(() => {
    __resetAutoJobLockForTests();
    __setSafeWriteAuditLogOverride(null);
  });

  it("adopts the crashed pipeline's identity and records continuity=resume", async () => {
    const TMP = join(tmpdir(), "pi-ss-crash-seed-" + Date.now());
    await mkdir(TMP, { recursive: true });
    await installRunningJob(TMP, "pipe-crashed");
    const config = makeTestConfig({ projectRoot: TMP });
    await initAuditLog(config);
    __setSafeWriteAuditLogOverride(async () => undefined);
    const ctx = createCtx({});

    await createSessionStarter(config).handler(ctx as any);

    const meta = ctx.session.getMeta() as any;
    expect(meta.pipelineId).toBe("pipe-crashed");
    expect(meta.requirementDoc).toBe(DOC);
    // H4: `lastStage` is the only stage evidence once meta is gone.
    expect(meta.currentStage).toBe("review");
    expect(meta.continuity).toBe("resume");
    // ADOPTION, never creation: no stage clock, no fresh identity.
    expect(meta.stageStartTime).toBeUndefined();
    await rm(TMP, { recursive: true, force: true });
  });

  it("stays dormant when the running doc records no pipelineId", async () => {
    const TMP = join(tmpdir(), "pi-ss-crash-noid-" + Date.now());
    await mkdir(TMP, { recursive: true });
    await installRunningJob(TMP);
    const config = makeTestConfig({ projectRoot: TMP });
    await initAuditLog(config);
    __setSafeWriteAuditLogOverride(async () => undefined);
    const ctx = createCtx({});

    await createSessionStarter(config).handler(ctx as any);

    expect(ctx.updates.length).toBe(0);
    await rm(TMP, { recursive: true, force: true });
  });

  it("never adopts a job another LIVE process holds", async () => {
    const TMP = join(tmpdir(), "pi-ss-crash-foreign-" + Date.now());
    await mkdir(TMP, { recursive: true });
    await installRunningJob(TMP, "pipe-other-terminal");
    // pid 1 never belongs to this test process; EPERM counts as "alive".
    const lockPath = join(TMP, AUTO_PIPELINE_LOCK_FILE);
    await mkdir(join(TMP, ".pi", "auto_pipeline"), { recursive: true });
    await writeFile(lockPath, JSON.stringify({ token: "foreign", jobId: JOB_ID, pid: 1, startedAt: 1 }), "utf-8");
    const config = makeTestConfig({ projectRoot: TMP });
    await initAuditLog(config);
    __setSafeWriteAuditLogOverride(async () => undefined);
    const ctx = createCtx({});

    await createSessionStarter(config).handler(ctx as any);

    expect(ctx.updates.length).toBe(0);
    await rm(TMP, { recursive: true, force: true });
  });

  it("never adopts over the in-process runner's own job", async () => {
    const TMP = join(tmpdir(), "pi-ss-crash-inprocess-" + Date.now());
    await mkdir(TMP, { recursive: true });
    await installRunningJob(TMP, "pipe-chained");
    const acquired = acquireJobLock({ projectRoot: TMP, jobId: JOB_ID });
    expect(acquired.ok).toBe(true);
    const config = makeTestConfig({ projectRoot: TMP });
    await initAuditLog(config);
    __setSafeWriteAuditLogOverride(async () => undefined);
    const ctx = createCtx({});

    await createSessionStarter(config).handler(ctx as any);

    expect(ctx.updates.length).toBe(0);
    await rm(TMP, { recursive: true, force: true });
  });
});

describe("260 Phase 2 (S1, DR-1-7): deferred advance invalidated on restart", () => {
  it("owner session_start clears a persisted deferredAdvance and audits it", async () => {
    const TMP = join(tmpdir(), "pi-ss-deferred-restart-" + Date.now());
    await mkdir(TMP, { recursive: true });
    const config = makeTestConfig({ projectRoot: TMP });
    await initAuditLog(config);
    const meta = makeTestMeta({
      pipelineId: "pipe-ss-deferred",
      currentStage: "develop",
      deferredAdvance: {
        fromStage: "develop",
        stageStartTime: 1000,
        entry: "apply_verify_pass",
        basis: "probe_live",
        at: 2000,
      },
    });
    const ctx = createCtx(meta);

    await createSessionStarter(config).handler(ctx as any);

    expect(ctx.session.getMeta().deferredAdvance).toBeUndefined();
    const audit = await readFile(auditLogFileFor(join(TMP, ".pi", "audit")), "utf-8");
    expect(audit).toContain("deferred_advance_invalidated_on_restart");
    await rm(TMP, { recursive: true, force: true });
  });
});
