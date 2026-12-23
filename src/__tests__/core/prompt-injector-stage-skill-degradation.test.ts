import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { createPromptInjector } from "../../core/prompt-injector";
import { makeTestConfig, makeTestMeta, auditLogFileFor } from "../helpers";
import { writeFile, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resetGitignoreCache } from "../../utils/gitignore";
import { resetPromptConfigCache } from "../../core/prompt-config";
import { initAuditLog, __resetAuditDirPath } from "../../utils/auditLog";
import { __resetMemoryThrottle } from "../../utils/audit-throttle";

/**
 * W1: stage skill delivery degradation is fail-visible (throttled error audit +
 * throttled notify) while injection still proceeds (fail-open).
 */
describe("W1: stage skill degradation observability", () => {
  beforeEach(() => {
    resetGitignoreCache();
    resetPromptConfigCache();
    __resetMemoryThrottle();
  });

  afterEach(() => {
    resetPromptConfigCache();
    __resetAuditDirPath();
    __resetMemoryThrottle();
  });

  async function runHook(opts: {
    projectRoot: string;
    stage: "clarify" | "plan" | "develop" | "fix" | "review";
    skillPath?: string;
    withUi?: boolean;
  }) {
    const config = makeTestConfig({ projectRoot: opts.projectRoot });
    if (opts.skillPath !== undefined) {
      config.stages[opts.stage] = {
        ...config.stages[opts.stage],
        skillPath: opts.skillPath,
      } as any;
    }
    await initAuditLog(config);
    const meta = makeTestMeta({ currentStage: opts.stage });
    const notifications: string[] = [];
    const ctx: Record<string, unknown> = {
      session: { getMeta: () => meta, updateMeta: () => meta },
      getSystemPrompt: () => "base prompt",
      _ctx: { sessionManager: { getBranch: () => [], getEntries: () => [] } },
    };
    if (opts.withUi !== false) {
      ctx.ui = { notify: (msg: string) => notifications.push(msg), setStatus: () => {} };
    }
    const hook = createPromptInjector(config);
    const result = (await hook.handler(ctx as any)) as { systemPrompt?: string } | undefined;
    const logFile = auditLogFileFor(join(opts.projectRoot, ".pi", "audit"), meta.pipelineId);
    let log = "";
    try {
      log = await readFile(logFile, "utf-8");
    } catch {
      log = "";
    }
    return { result, notifications, log, config, meta };
  }

  it("missing skill file → one throttled error audit + notify, injection continues", async () => {
    const TMP = join(tmpdir(), "pi-w1-missing-" + Date.now());
    await mkdir(TMP, { recursive: true });

    const { result, notifications, log } = await runHook({
      projectRoot: TMP,
      stage: "develop",
      skillPath: "missing-skill/SKILL.md",
    });

    expect(result?.systemPrompt).toBeDefined();
    expect(result?.systemPrompt).not.toContain("STAGE-SPECIFIC RULES");
    // Fail-open: the rest of the prompt is still injected.
    expect(result?.systemPrompt).toContain("Pipeline Status");
    expect(result?.systemPrompt).toContain("LOOP ENGINEERING STATUS");

    expect(log).toContain("stage_skill_degraded");
    expect(log).toContain("reason=missing");
    expect(log.match(/stage_skill_degraded/g)?.length ?? 0).toBe(1);
    expect(notifications.filter((n) => n.includes("Stage skill degraded"))).toHaveLength(1);
    expect(notifications[0]).toContain("missing");
    expect(notifications[0]).toContain("missing-skill/SKILL.md");
    expect(notifications[0]).toContain("/pipeline-init");

    await rm(TMP, { recursive: true, force: true });
  });

  it("empty skill file → reason=empty audit + notify", async () => {
    const TMP = join(tmpdir(), "pi-w1-empty-" + Date.now());
    const skillDir = join(TMP, ".pi", "skills", "empty-skill");
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, "SKILL.md"), "   \n\t\n", "utf-8");

    const { notifications, log } = await runHook({
      projectRoot: TMP,
      stage: "clarify",
      skillPath: "empty-skill/SKILL.md",
    });

    expect(log).toContain("stage_skill_degraded");
    expect(log).toContain("reason=empty");
    expect(notifications.filter((n) => n.includes("Stage skill degraded"))).toHaveLength(1);

    await rm(TMP, { recursive: true, force: true });
  });

  it("frontmatter-only skill file → reason=frontmatter_only audit + notify", async () => {
    const TMP = join(tmpdir(), "pi-w1-fm-" + Date.now());
    const skillDir = join(TMP, ".pi", "skills", "fm-skill");
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, "SKILL.md"), "---\nname: fm\n---\n   \n", "utf-8");

    const { notifications, log } = await runHook({
      projectRoot: TMP,
      stage: "plan",
      skillPath: "fm-skill/SKILL.md",
    });

    expect(log).toContain("stage_skill_degraded");
    expect(log).toContain("reason=frontmatter_only");
    expect(notifications.filter((n) => n.includes("Stage skill degraded"))).toHaveLength(1);

    await rm(TMP, { recursive: true, force: true });
  });

  it("read error (skill path is a directory) → reason=read_error audit + notify", async () => {
    const TMP = join(tmpdir(), "pi-w1-readerr-" + Date.now());
    const skillPathIsDir = join(TMP, ".pi", "skills", "dir-skill", "SKILL.md");
    await mkdir(skillPathIsDir, { recursive: true });

    const { result, notifications, log } = await runHook({
      projectRoot: TMP,
      stage: "fix",
      skillPath: "dir-skill/SKILL.md",
    });

    expect(result?.systemPrompt).toContain("Pipeline Status");
    expect(log).toContain("stage_skill_degraded");
    expect(log).toContain("reason=read_error");
    expect(log).toContain("error=");
    expect(notifications.filter((n) => n.includes("Stage skill degraded"))).toHaveLength(1);

    await rm(TMP, { recursive: true, force: true });
  });

  it("second degradation within the throttle window does not emit again", async () => {
    const TMP = join(tmpdir(), "pi-w1-throttle-" + Date.now());
    await mkdir(TMP, { recursive: true });

    const first = await runHook({
      projectRoot: TMP,
      stage: "develop",
      skillPath: "missing-skill/SKILL.md",
    });
    const second = await runHook({
      projectRoot: TMP,
      stage: "develop",
      skillPath: "missing-skill/SKILL.md",
    });

    expect(second.log.match(/stage_skill_degraded/g)?.length ?? 0).toBe(1);
    expect(first.notifications.filter((n) => n.includes("Stage skill degraded"))).toHaveLength(1);
    expect(second.notifications.filter((n) => n.includes("Stage skill degraded"))).toHaveLength(0);
    // Injection still fail-open on the suppressed repeat.
    expect(second.result?.systemPrompt).toContain("Pipeline Status");

    await rm(TMP, { recursive: true, force: true });
  });

  it("idempotent skip (skill already preloaded in base) emits zero audit and zero notify", async () => {
    const TMP = join(tmpdir(), "pi-w1-idem-" + Date.now());
    const skillDir = join(TMP, ".pi", "skills", "preloaded-skill");
    await mkdir(skillDir, { recursive: true });
    const body = "# Preloaded Skill Body\n" + "x".repeat(250);
    await writeFile(join(skillDir, "SKILL.md"), body, "utf-8");

    const config = makeTestConfig({ projectRoot: TMP });
    config.stages.develop = {
      ...config.stages.develop,
      skillPath: "preloaded-skill/SKILL.md",
    } as any;
    await initAuditLog(config);
    const meta = makeTestMeta({ currentStage: "develop" });
    const notifications: string[] = [];
    const ctx = {
      session: { getMeta: () => meta, updateMeta: () => meta },
      ui: { notify: (msg: string) => notifications.push(msg), setStatus: () => {} },
      // Channel-B preload marker: the skill is already present in base.
      getSystemPrompt: () => "base prompt\n# Preloaded Skill: preloaded-skill\n" + body,
      _ctx: { sessionManager: { getBranch: () => [], getEntries: () => [] } },
    };
    const hook = createPromptInjector(config);
    const result = (await hook.handler(ctx as any)) as { systemPrompt?: string };

    expect(result.systemPrompt).not.toContain("STAGE-SPECIFIC RULES");
    const logFile = auditLogFileFor(join(TMP, ".pi", "audit"), meta.pipelineId);
    const log = await readFile(logFile, "utf-8").catch(() => "");
    expect(log).not.toContain("stage_skill_degraded");
    expect(notifications.filter((n) => n.includes("Stage skill degraded"))).toHaveLength(0);

    await rm(TMP, { recursive: true, force: true });
  });

  it("notify omitted (no ui) → still writes the error audit", async () => {
    const TMP = join(tmpdir(), "pi-w1-noui-" + Date.now());
    await mkdir(TMP, { recursive: true });

    const { result, log } = await runHook({
      projectRoot: TMP,
      stage: "develop",
      skillPath: "missing-skill/SKILL.md",
      withUi: false,
    });

    expect(result?.systemPrompt).toContain("Pipeline Status");
    expect(log).toContain("stage_skill_degraded");
    expect(log).toContain("reason=missing");

    await rm(TMP, { recursive: true, force: true });
  });
});
