import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { maybeTriggerManualClarify } from "../../core/manual-clarify-trigger";
import { createAgentSettled } from "../../core/agent-settled";
import { makeTestConfig, makeTestMeta, createMockCtx, auditLogFileFor, type MockRuntimeCtx } from "../helpers";
import { initAuditLog, __resetAuditDirPath } from "../../utils/auditLog";
import { __resetMemoryThrottle } from "../../utils/audit-throttle";
import { loadJsonConfig, resolvePipelineConfig } from "../../core/json-config-loader";
import type { PipelineConfig, SessionMeta } from "../../types";

const DOC = "docs/design/x.md";
const AGENT = "feat-design-plan-agent";

/** Same runtime-contract anchors the clarify await-answer precheck reads. */
const CLARIFY_VERIFY_MD = `---
rules:
  path: "{requirementDoc}"
  groups:
    - name: round-well-formed
      when: "^#{1,2}\\\\s*(?:第\\\\s*(?<roundZh>\\\\d+)\\\\s*轮澄清|[Rr]ound\\\\s+(?<roundEn>\\\\d+))"
      runtime: roundHeading
      scope: section
      ruleMode: and
      rules:
        - type: fileContentPattern
          patterns: ["^- \\\\*{0,2}(?:方案|Option|Plan)[ \\\\t]*[A-Z]"]
        - type: fileContentPattern
          mode: or
          runtime: answerField
          patterns:
            - "答\\\\s*[:：]|\\\\*{2}答\\\\*{2}"
            - "Answer\\\\s*:"
    - name: full-und-confirmed
      ruleMode: and
      rules:
        - type: fileContentPattern
          mode: or
          runtime: modelConfirm
          patterns:
            - "^##\\\\s*模型确认"
---
clarify verification
`;

async function writeClarifyVerifyMd(root: string): Promise<void> {
  const dir = join(root, ".pi", "references", "clarify_spec");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "verify.md"), CLARIFY_VERIFY_MD, "utf-8");
}

async function writeAgentFile(root: string): Promise<void> {
  const dir = join(root, "agents");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "test-agent.md"), `---\nname: ${AGENT}\n---\n`, "utf-8");
}

function makeConfig(root: string): PipelineConfig {
  return makeTestConfig({ projectRoot: root });
}

function entry(text: string, id?: string): Record<string, unknown> {
  return {
    ...(id !== undefined ? { id } : {}),
    type: "message",
    message: { role: "user", content: text },
  };
}

function makeCtx(
  meta: SessionMeta,
  message: string | { text: string; id?: string },
  opts?: Parameters<typeof createMockCtx>[1],
): MockRuntimeCtx {
  const ctx = createMockCtx(meta, opts) as unknown as MockRuntimeCtx;
  const e = typeof message === "string" ? entry(message) : entry(message.text, message.id);
  (ctx._ctx.sessionManager as unknown as { getBranch: () => unknown[] }).getBranch = () => [e];
  return ctx;
}

function baseMeta(overrides?: Partial<SessionMeta>): SessionMeta {
  return makeTestMeta({
    currentStage: "clarify",
    requirementDoc: DOC,
    ...overrides,
  });
}

async function readAudit(root: string, pipelineId: string): Promise<string> {
  const file = auditLogFileFor(join(root, ".pi", "audit"), pipelineId);
  return readFile(file, "utf-8").catch(() => "");
}

describe("261 W3: maybeTriggerManualClarify — trigger + args hygiene", () => {
  beforeEach(() => __resetMemoryThrottle());
  afterEach(() => {
    __resetAuditDirPath();
    __resetMemoryThrottle();
  });

  async function run(
    message: string | { text: string; id?: string },
    metaOverrides?: Partial<SessionMeta>,
  ) {
    const root = join(tmpdir(), "pi-w3-unit-" + Date.now() + "-" + Math.random().toString(36).slice(2));
    await mkdir(root, { recursive: true });
    await writeAgentFile(root);
    const config = makeConfig(root);
    await initAuditLog(config);
    const meta = baseMeta(metaOverrides);
    const ctx = makeCtx(meta, message);
    const result = await maybeTriggerManualClarify(ctx, config, meta);
    const audit = await readAudit(root, meta.pipelineId);
    return { result, meta, config, audit, root };
  }

  it("bare `doc 2 答` → queues pending spawn, reserved evidence, and audit", async () => {
    const { result, meta, audit } = await run(`${DOC} 2 答`);
    expect(result).toBe("queued");
    expect(meta.pendingSpawns?.clarify?.agentName).toBe(AGENT);
    expect(meta.pendingSpawns?.clarify?.extraArgs).toBe(" 2 答");
    expect(meta.activeSpawns?.clarify?.reserved).toBe(true);
    expect(meta.activeSpawns?.clarify?.agentId).toMatch(/^manual-clarify-/);
    expect(meta.activeSpawns?.clarify?.agentName).toBe(AGENT);
    expect(meta.lastManualClarifyTrigger).toBeDefined();
    expect(audit).toContain("manual_clarify_trigger_queued");
  });

  it("mention `@agent doc 2 答` → queues with normalized extraArgs", async () => {
    const { result, meta } = await run(`@${AGENT} ${DOC} 2 答`);
    expect(result).toBe("queued");
    expect(meta.pendingSpawns?.clarify?.extraArgs).toBe(" 2 答");
  });

  it("`full-und?` and first-round `1` both trigger", async () => {
    const full = await run(`${DOC} full-und?`);
    expect(full.result).toBe("queued");
    expect(full.meta.pendingSpawns?.clarify?.extraArgs).toBe(" full-und?");

    const first = await run(`${DOC} 1`);
    expect(first.result).toBe("queued");
    expect(first.meta.pendingSpawns?.clarify?.extraArgs).toBe(" 1");
  });

  it("bare args with following prose → extraArgs carries only the round token", async () => {
    const a = await run(`${DOC} 2 答\n\nSure, working on it.`);
    expect(a.result).toBe("queued");
    expect(a.meta.pendingSpawns?.clarify?.extraArgs).toBe(" 2 答");

    const b = await run(`${DOC} full-und?\n\nfinalising now`);
    expect(b.result).toBe("queued");
    expect(b.meta.pendingSpawns?.clarify?.extraArgs).toBe(" full-und?");

    const c = await run(`${DOC} 2 答 and some same-line prose`);
    expect(c.result).toBe("queued");
    expect(c.meta.pendingSpawns?.clarify?.extraArgs).toBe(" 2 答");
  });

  it("mention args with trailing prose → normalized to the leading round token", async () => {
    const { result, meta } = await run(`@${AGENT} ${DOC} 2 答 正文`);
    expect(result).toBe("queued");
    expect(meta.pendingSpawns?.clarify?.extraArgs).toBe(" 2 答");
  });

  it("mention with a non-round token → skipped with reason not_round_args", async () => {
    const { result, meta, audit } = await run(`@${AGENT} ${DOC} hello`);
    expect(result).toBe("skipped");
    expect(meta.pendingSpawns?.clarify).toBeUndefined();
    expect(audit).toContain("manual_clarify_trigger_skipped");
    expect(audit).toContain("reason=not_round_args");
  });
});

describe("261 W3: maybeTriggerManualClarify — guard matrix", () => {
  beforeEach(() => __resetMemoryThrottle());
  afterEach(() => {
    __resetAuditDirPath();
    __resetMemoryThrottle();
  });

  async function expectSkip(
    message: string,
    reason: string,
    metaOverrides?: Partial<SessionMeta>,
    ctxOpts?: Parameters<typeof createMockCtx>[1],
  ) {
    const root = join(tmpdir(), "pi-w3-guard-" + Date.now() + "-" + Math.random().toString(36).slice(2));
    await mkdir(root, { recursive: true });
    await writeAgentFile(root);
    const config = makeConfig(root);
    await initAuditLog(config);
    const meta = baseMeta(metaOverrides);
    const ctx = makeCtx(meta, message, ctxOpts);
    const result = await maybeTriggerManualClarify(ctx, config, meta);
    const audit = await readAudit(root, meta.pipelineId);
    expect(result).toBe("skipped");
    expect(meta.pendingSpawns?.clarify).toBeUndefined();
    expect(audit).toContain("manual_clarify_trigger_skipped");
    expect(audit).toContain(`reason=${reason}`);
  }

  it("child session → skipped child", async () => {
    await expectSkip(`${DOC} 2 答`, "child", undefined, { sessionHeader: { parentSession: "parent-1" } });
  });

  it("frozen pipeline → skipped frozen", async () => {
    await expectSkip(`${DOC} 2 答`, "frozen", { flowState: "blocked", blockedReason: "loop_overflow" });
  });

  it("unbound requirement doc → skipped unbound", async () => {
    await expectSkip(`${DOC} 2 答`, "unbound", { requirementDoc: undefined });
  });

  it("ordinary chat → skipped not_pipeline_turn", async () => {
    await expectSkip("hello, just chatting", "not_pipeline_turn");
  });

  it("doc ownership mismatch (`other.md 2 答`) → skipped not_pipeline_turn", async () => {
    await expectSkip("docs/design/other.md 2 答", "not_pipeline_turn");
    __resetMemoryThrottle();
    await expectSkip(`@${AGENT} docs/design/other.md 2 答`, "not_pipeline_turn");
  });

  it("owner wake turn → skipped wake_turn", async () => {
    await expectSkip(`pi-pipeline:owner-wake wake-1\n${DOC} 2 答`, "wake_turn");
  });

  it("already queued executor (takeover collision) → skipped queued, entry preserved", async () => {
    const root = join(tmpdir(), "pi-w3-guard-queued-" + Date.now());
    await mkdir(root, { recursive: true });
    await writeAgentFile(root);
    const config = makeConfig(root);
    await initAuditLog(config);
    const meta = baseMeta({
      pendingSpawns: {
        clarify: { agentName: AGENT, requestedAt: Date.now(), attempts: 0, extraArgs: " 2 答" },
      },
    });
    const ctx = makeCtx(meta, `${DOC} 2 答`);
    const result = await maybeTriggerManualClarify(ctx, config, meta);
    expect(result).toBe("skipped");
    expect(meta.pendingSpawns?.clarify?.extraArgs).toBe(" 2 答");
    const audit = await readAudit(root, meta.pipelineId);
    expect(audit).toContain("reason=queued");
  });

  it("live/reserved spawn evidence → skipped live", async () => {
    await expectSkip(`${DOC} 2 答`, "live", {
      activeSpawns: {
        clarify: { agentName: AGENT, agentId: "takeover-clarify-1", startedAt: Date.now(), reserved: true },
      },
    });
  });

  it("same messageKey inside the 30s dedupe window → skipped dedupe", async () => {
    const root = join(tmpdir(), "pi-w3-guard-dedupe-" + Date.now());
    await mkdir(root, { recursive: true });
    await writeAgentFile(root);
    const config = makeConfig(root);
    await initAuditLog(config);
    const meta = baseMeta();
    const ctx = makeCtx(meta, { text: `${DOC} 2 答`, id: "msg-1" });
    const first = await maybeTriggerManualClarify(ctx, config, meta);
    expect(first).toBe("queued");
    expect(meta.lastManualClarifyTrigger?.messageKey).toBe("msg-1");

    // Simulate the settle-tail consume clearing the queue/live guards.
    meta.pendingSpawns = { clarify: undefined };
    meta.activeSpawns = { clarify: undefined };
    const second = await maybeTriggerManualClarify(ctx, config, meta);
    expect(second).toBe("skipped");
    const audit = await readAudit(root, meta.pipelineId);
    expect(audit).toContain("reason=dedupe");

    // A different message id is not deduped.
    const ctx2 = makeCtx(meta, { text: `${DOC} 2 答`, id: "msg-2" });
    const third = await maybeTriggerManualClarify(ctx2, config, meta);
    expect(third).toBe("queued");
  });
});

describe("261 W3: agent_settled wiring (post-G2, config-orthogonal, migration)", () => {
  beforeEach(() => __resetMemoryThrottle());
  afterEach(() => {
    __resetAuditDirPath();
    __resetMemoryThrottle();
  });

  async function settle(opts: {
    message: string;
    configure?: (config: PipelineConfig) => void;
  }) {
    const root = join(tmpdir(), "pi-w3-hook-" + Date.now() + "-" + Math.random().toString(36).slice(2));
    await mkdir(root, { recursive: true });
    await writeAgentFile(root);
    await writeClarifyVerifyMd(root);
    await mkdir(join(root, "docs", "design"), { recursive: true });
    await writeFile(
      join(root, DOC),
      "# 第 1 轮澄清\n## 问题 1\n- 方案 A：foo\n- 方案 B：bar\n",
      "utf-8",
    );
    const config = makeConfig(root);
    opts.configure?.(config);
    await initAuditLog(config);
    const meta = baseMeta();
    const sent: Array<{ msg: string; opts?: Record<string, unknown> }> = [];
    const ctx = makeCtx(meta, opts.message, {
      pi: { sendUserMessage: (msg: string, opts?: Record<string, unknown>) => sent.push({ msg, opts }) },
    });
    await createAgentSettled(config).handler(ctx as never);
    const audit = await readAudit(root, meta.pipelineId);
    return { config, meta, ctx, sent, audit, root };
  }

  it("default path: settle-tail consume dispatches the queued clarify executor with verbatim args", async () => {
    const { sent, audit } = await settle({ message: `${DOC} 2 答` });
    expect(sent).toHaveLength(1);
    expect(sent[0].msg).toContain(`[plugin auto-handoff] @${AGENT} ${DOC} 2 答`);
    expect(sent[0].msg).not.toContain("Sure");
    expect(audit).toContain("manual_clarify_trigger_queued");
  });

  it("verify.mode:'tool' → still triggers", async () => {
    const { sent, audit } = await settle({
      message: `${DOC} 2 答`,
      configure: (config) => {
        config.stages.clarify = { ...config.stages.clarify, verify: { require: true, mode: "tool" } } as typeof config.stages.clarify;
      },
    });
    expect(sent).toHaveLength(1);
    expect(audit).toContain("manual_clarify_trigger_queued");
  });

  it("confirm.mode:'smart' → still triggers", async () => {
    const { sent, audit } = await settle({
      message: `${DOC} 2 答`,
      configure: (config) => {
        config.stages.clarify = {
          ...config.stages.clarify,
          verify: { require: true },
          confirm: { mode: "smart" },
        } as typeof config.stages.clarify;
      },
    });
    expect(sent).toHaveLength(1);
    expect(audit).toContain("manual_clarify_trigger_queued");
  });

  it("verify.require:false → still triggers", async () => {
    const { sent, audit } = await settle({
      message: `${DOC} 2 答`,
      configure: (config) => {
        config.stages.clarify = {
          ...config.stages.clarify,
          verify: { require: false },
        } as typeof config.stages.clarify;
      },
    });
    expect(sent).toHaveLength(1);
    expect(audit).toContain("manual_clarify_trigger_queued");
  });

  it("manualClarifyAutoDispatch:false → no trigger, legacy await-answer hint path runs", async () => {
    const { sent, ctx, meta } = await settle({
      message: `@${AGENT} ${DOC} 1 答`,
      configure: (config) => {
        config.manualClarifyAutoDispatch = false;
        config.stages.clarify = {
          ...config.stages.clarify,
          verify: { require: true },
        } as typeof config.stages.clarify;
      },
    });
    expect(sent).toHaveLength(0);
    expect(meta.pendingSpawns?.clarify).toBeUndefined();
    expect(ctx.notifications.some((n) => n.includes("awaiting your answer"))).toBe(true);
  });

  it("behavior migration: default gate queues the human round and suppresses the await-answer hint", async () => {
    const { sent, ctx, audit } = await settle({
      message: `@${AGENT} ${DOC} 1 答`,
      configure: (config) => {
        config.stages.clarify = {
          ...config.stages.clarify,
          verify: { require: true },
        } as typeof config.stages.clarify;
      },
    });
    expect(sent).toHaveLength(1);
    expect(sent[0].msg).toContain(`@${AGENT} ${DOC} 1 答`);
    expect(ctx.notifications.some((n) => n.includes("awaiting your answer"))).toBe(false);
    expect(audit).toContain("manual_clarify_trigger_queued");
  });

  it("ordinary chat on clarify → no trigger and no queued spawn", async () => {
    const { sent, audit } = await settle({ message: "hello there, just a question" });
    expect(sent).toHaveLength(0);
    expect(audit).not.toContain("manual_clarify_trigger_queued");
  });
});

describe("261 W3: gate production chain (loadJsonConfig → resolvePipelineConfig)", () => {
  it("explicit false survives the real chain", async () => {
    const TMP = join(tmpdir(), "pi-w3-chain-false-" + Date.now());
    await mkdir(TMP, { recursive: true });
    const jsonPath = join(TMP, "pipeline_loop.json");
    await writeFile(
      jsonPath,
      JSON.stringify({ stages: { clarify: { require: true } }, projectRoot: TMP, manualClarifyAutoDispatch: false }),
      "utf-8",
    );
    const json = loadJsonConfig(jsonPath);
    expect(json.manualClarifyAutoDispatch).toBe(false);
    const config = resolvePipelineConfig(json);
    expect(config.manualClarifyAutoDispatch).toBe(false);
    await rm(TMP, { recursive: true, force: true });
  });

  it("invalid value warns, is ignored, and the key is absent at both levels", async () => {
    const TMP = join(tmpdir(), "pi-w3-chain-invalid-" + Date.now());
    await mkdir(TMP, { recursive: true });
    const jsonPath = join(TMP, "pipeline_loop.json");
    await writeFile(
      jsonPath,
      JSON.stringify({ stages: { clarify: { require: true } }, projectRoot: TMP, manualClarifyAutoDispatch: "false" }),
      "utf-8",
    );
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
    try {
      const json = loadJsonConfig(jsonPath);
      expect("manualClarifyAutoDispatch" in json).toBe(false);
      const config = resolvePipelineConfig(json);
      expect("manualClarifyAutoDispatch" in config).toBe(false);
    } finally {
      console.warn = origWarn;
    }
    expect(warnings.some((w) => w.includes("manualClarifyAutoDispatch"))).toBe(true);
    await rm(TMP, { recursive: true, force: true });
  });

  it("unconfigured → the key is absent from both objects", async () => {
    const TMP = join(tmpdir(), "pi-w3-chain-unset-" + Date.now());
    await mkdir(TMP, { recursive: true });
    const jsonPath = join(TMP, "pipeline_loop.json");
    await writeFile(
      jsonPath,
      JSON.stringify({ stages: { clarify: { require: true } }, projectRoot: TMP }),
      "utf-8",
    );
    const json = loadJsonConfig(jsonPath);
    expect("manualClarifyAutoDispatch" in json).toBe(false);
    const config = resolvePipelineConfig(json);
    expect("manualClarifyAutoDispatch" in config).toBe(false);
    await rm(TMP, { recursive: true, force: true });
  });
});
