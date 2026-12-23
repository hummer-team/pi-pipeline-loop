import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { createPromptInjector } from "../../core/prompt-injector";
import { makeTestConfig, makeTestMeta, writePromptYml, auditLogFileFor } from "../helpers";
import { writeFile, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resetGitignoreCache } from "../../utils/gitignore";
import { resetPromptConfigCache } from "../../core/prompt-config";
import { initAuditLog, __resetAuditDirPath } from "../../utils/auditLog";
import { __resetMemoryThrottle } from "../../utils/audit-throttle";
import { loadJsonConfig, resolvePipelineConfig } from "../../core/json-config-loader";

const SOP_MD = [
  "# SOP — Agent Pipeline Specification",
  "",
  "## Verification Budget (test flow)",
  "",
  "- BUDGET-UNIQUE-TOKEN",
  "",
  "# Pillar 3 — Model Attention Points",
  "",
  "- ATTENTION-UNIQUE-TOKEN",
  "",
  "## PIPELINE AUTOMATION RULES",
  "",
  "- AUTOMATION-UNIQUE-TOKEN",
  "",
].join("\n");

const CONTRACT_MD = [
  "# Review Loop Contract",
  "",
  "## 7. Dispatch Ownership",
  "",
  "- DISPATCH-UNIQUE-TOKEN",
  "",
  "## 9. Plan Contract",
  "",
  "- PLANC-CONTRACT-UNIQUE-TOKEN",
  "",
].join("\n");

async function deployRefs(root: string): Promise<void> {
  const refs = join(root, ".pi", "references");
  await mkdir(refs, { recursive: true });
  await writeFile(join(refs, "sop.md"), SOP_MD, "utf-8");
  await writeFile(join(refs, "review-loop-contract.md"), CONTRACT_MD, "utf-8");
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

async function runHook(opts: {
  root: string;
  stage?: "plan" | "develop" | "clarify";
  sopCoreInline?: boolean;
  basePrompt?: string;
  withUi?: boolean;
}) {
  const stage = opts.stage ?? "plan";
  const config = makeTestConfig({ projectRoot: opts.root });
  if (opts.sopCoreInline !== undefined) config.sopCoreInline = opts.sopCoreInline;
  await initAuditLog(config);
  const meta = makeTestMeta({ currentStage: stage });
  const notifications: string[] = [];
  const ctx: Record<string, unknown> = {
    session: { getMeta: () => meta, updateMeta: () => meta },
    getSystemPrompt: () => opts.basePrompt ?? "base prompt",
    _ctx: { sessionManager: { getBranch: () => [], getEntries: () => [] } },
  };
  if (opts.withUi !== false) {
    ctx.ui = { notify: (msg: string) => notifications.push(msg), setStatus: () => {} };
  }
  const hook = createPromptInjector(config);
  const result = (await hook.handler(ctx as any)) as { systemPrompt?: string } | undefined;
  return { prompt: result?.systemPrompt ?? "", notifications, meta };
}

describe("261 W2: prompt-injector SOP core inline", () => {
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

  it("default path injects the SOP core section exactly once with verbatim deployed text", async () => {
    const TMP = join(tmpdir(), "pi-w2-default-" + Date.now());
    await deployRefs(TMP);

    const { prompt } = await runHook({ root: TMP, stage: "develop" });

    expect(countOccurrences(prompt, "# SOP CORE RULES (DEVELOP)")).toBe(1);
    expect(prompt).toContain("ATTENTION-UNIQUE-TOKEN");
    expect(prompt).toContain("BUDGET-UNIQUE-TOKEN");
    expect(prompt).toContain("AUTOMATION-UNIQUE-TOKEN");
    expect(prompt).toContain("DISPATCH-UNIQUE-TOKEN");
    // Single-source auto-turn parity: the injected block equals the deployed file section.
    const sopOnDisk = await readFile(join(TMP, ".pi", "references", "sop.md"), "utf-8");
    expect(prompt).toContain("## Verification Budget (test flow)\n\n- BUDGET-UNIQUE-TOKEN");
    expect(sopOnDisk).toContain("- BUDGET-UNIQUE-TOKEN");
    // Suffix follows the plugin prompt region, separated by the shared separator.
    expect(prompt.indexOf("# SOP CORE RULES (DEVELOP)")).toBeGreaterThan(prompt.indexOf("Pipeline Status"));

    await rm(TMP, { recursive: true, force: true });
  });

  it("yml rendering path injects the SOP core section exactly once", async () => {
    const TMP = join(tmpdir(), "pi-w2-yml-" + Date.now());
    await mkdir(TMP, { recursive: true });
    await deployRefs(TMP);
    await writePromptYml(
      TMP,
      ["develop: |", "  {{pipeline_status}}", "  ---", "  {{loop_status}}", "  ---", "  {{stage_executor}}", ""].join("\n"),
    );

    const { prompt } = await runHook({ root: TMP, stage: "develop" });

    expect(countOccurrences(prompt, "# SOP CORE RULES (DEVELOP)")).toBe(1);
    expect(prompt).toContain("ATTENTION-UNIQUE-TOKEN");

    await rm(TMP, { recursive: true, force: true });
  });

  it("fallback rendering path (yml missing critical placeholder) injects the SOP core section exactly once", async () => {
    const TMP = join(tmpdir(), "pi-w2-fallback-" + Date.now());
    await mkdir(TMP, { recursive: true });
    await deployRefs(TMP);
    await writePromptYml(TMP, ["develop: |", "  {{context_reference}}", ""].join("\n"));

    const { prompt } = await runHook({ root: TMP, stage: "develop" });

    expect(countOccurrences(prompt, "# SOP CORE RULES (DEVELOP)")).toBe(1);
    expect(prompt).toContain("LOOP ENGINEERING STATUS");
    expect(prompt).toContain("ATTENTION-UNIQUE-TOKEN");

    await rm(TMP, { recursive: true, force: true });
  });

  it("repeated injection does not stack the SOP core section (boundary strips then re-wraps)", async () => {
    const TMP = join(tmpdir(), "pi-w2-stack-" + Date.now());
    await deployRefs(TMP);

    const first = await runHook({ root: TMP, stage: "plan" });
    expect(countOccurrences(first.prompt, "# SOP CORE RULES (PLAN)")).toBe(1);

    // Feed the previous final prompt back as the base: boundary must strip it.
    const second = await runHook({ root: TMP, stage: "plan", basePrompt: first.prompt });
    expect(countOccurrences(second.prompt, "# SOP CORE RULES (PLAN)")).toBe(1);

    await rm(TMP, { recursive: true, force: true });
  });

  it("sopCoreInline: false is byte-identical to the pre-feature baseline (no SOP CORE RULES)", async () => {
    const TMP = join(tmpdir(), "pi-w2-bytegate-" + Date.now());
    await deployRefs(TMP);

    // Baseline: same config with the references unavailable means the builder
    // contributes nothing (the pre-feature prompt bytes).
    const baselineRoot = join(tmpdir(), "pi-w2-baseline-" + Date.now());
    await mkdir(baselineRoot, { recursive: true });
    const baseline = await runHook({ root: baselineRoot, stage: "plan" });

    const gated = await runHook({ root: TMP, stage: "plan", sopCoreInline: false });

    expect(gated.prompt).not.toContain("# SOP CORE RULES");
    expect(gated.prompt).not.toContain("ATTENTION-UNIQUE-TOKEN");
    expect(gated.prompt).toBe(baseline.prompt);

    await rm(TMP, { recursive: true, force: true });
    await rm(baselineRoot, { recursive: true, force: true });
  });

  it("missing deployed source → error audit + notify, injection still succeeds (fail-open)", async () => {
    const TMP = join(tmpdir(), "pi-w2-srcmissing-" + Date.now());
    await mkdir(TMP, { recursive: true });

    const { prompt, notifications, meta } = await runHook({ root: TMP, stage: "plan" });

    expect(prompt).toContain("Pipeline Status");
    expect(prompt).not.toContain("# SOP CORE RULES");
    expect(notifications.filter((n) => n.includes("SOP core rules skipped"))).toHaveLength(1);

    const logFile = auditLogFileFor(join(TMP, ".pi", "audit"), meta.pipelineId);
    const log = await readFile(logFile, "utf-8");
    expect(log).toContain("sop_core_source_unavailable");

    await rm(TMP, { recursive: true, force: true });
  });

  describe("gate production chain (loadJsonConfig → resolvePipelineConfig)", () => {
    it("explicit false survives the real chain", async () => {
      const TMP = join(tmpdir(), "pi-w2-chain-false-" + Date.now());
      await mkdir(TMP, { recursive: true });
      const jsonPath = join(TMP, "pipeline_loop.json");
      await writeFile(
        jsonPath,
        JSON.stringify({ stages: { clarify: { require: true } }, projectRoot: TMP, sopCoreInline: false }),
        "utf-8",
      );

      const json = loadJsonConfig(jsonPath);
      expect(json.sopCoreInline).toBe(false);
      const config = resolvePipelineConfig(json);
      expect(config.sopCoreInline).toBe(false);

      await rm(TMP, { recursive: true, force: true });
    });

    it("invalid value warns, is ignored, and the key is absent at both levels", async () => {
      const TMP = join(tmpdir(), "pi-w2-chain-invalid-" + Date.now());
      await mkdir(TMP, { recursive: true });
      const jsonPath = join(TMP, "pipeline_loop.json");
      await writeFile(
        jsonPath,
        JSON.stringify({ stages: { clarify: { require: true } }, projectRoot: TMP, sopCoreInline: "false" }),
        "utf-8",
      );
      const warnings: string[] = [];
      const origWarn = console.warn;
      console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
      try {
        const json = loadJsonConfig(jsonPath);
        expect("sopCoreInline" in json).toBe(false);
        const config = resolvePipelineConfig(json);
        expect("sopCoreInline" in config).toBe(false);
      } finally {
        console.warn = origWarn;
      }
      expect(warnings.some((w) => w.includes("sopCoreInline"))).toBe(true);

      await rm(TMP, { recursive: true, force: true });
    });

    it("unconfigured → the key is absent from both objects", async () => {
      const TMP = join(tmpdir(), "pi-w2-chain-unset-" + Date.now());
      await mkdir(TMP, { recursive: true });
      const jsonPath = join(TMP, "pipeline_loop.json");
      await writeFile(
        jsonPath,
        JSON.stringify({ stages: { clarify: { require: true } }, projectRoot: TMP }),
        "utf-8",
      );

      const json = loadJsonConfig(jsonPath);
      expect("sopCoreInline" in json).toBe(false);
      const config = resolvePipelineConfig(json);
      expect("sopCoreInline" in config).toBe(false);

      await rm(TMP, { recursive: true, force: true });
    });
  });
});
