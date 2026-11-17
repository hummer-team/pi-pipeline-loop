/**
 * 235 Phase 0 (D4): `protect.gitignoreModify`.
 *
 * Covers:
 * - the SINGLE gitignore-modify predicate `isGitignoreModifyProtected` and
 *   `isPathProtectedForModify` truth tables (protect / allow / absent states)
 * - `isPathProtectedForGit` refuses the SAME path in BOTH modes (the git
 *   add/commit chain never honours `gitignoreModify`)
 * - loader three states: valid "allow" / invalid value warns + falls back to
 *   "protect" / absent → default "protect"
 * - GUARD-LEVEL wiring (DR-2-1: a pure-function-only pass cannot catch an
 *   unwired inline chain): a FULL-mode stage (`allowedWritePaths: ["**"]`,
 *   the post-D5 read-only shape) writes a gitignored path when
 *   `gitignoreModify: "allow"`, is refused with the default, and the code
 *   write-deny layer still runs FIRST over the gitignore layer.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { createToolGuard } from "../../core/tool-guard";
import { loadJsonConfig, resolvePipelineConfig } from "../../core/json-config-loader";
import {
  resolveProtectConfig,
  isPathProtectedForModify,
  isPathProtectedForGit,
  isGitignoreModifyProtected,
} from "../../utils/protect";
import { isGitignoreModifyAllowedGrant } from "../../utils/protect-audit";
import { makeTestConfig, makeTestMeta, createMockCtx, auditLogFileFor } from "../helpers";
import { loadGitignoreInfo, resetGitignoreCache, isGitignored } from "../../utils/gitignore";
import type { GitignoreInfo } from "../../utils/gitignore";
import { __resetMemoryThrottle } from "../../utils/audit-throttle";
import { initAuditLog, setAuditPipelineContext } from "../../utils/auditLog";
import { writeFile, mkdir, readFile } from "node:fs/promises";
import { writeFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { PipelineConfig } from "../../types";
import type { ProtectState } from "../../utils/protect";

function makeState(gitignore: GitignoreInfo | null, gitignoreModify?: "protect" | "allow"): ProtectState {
  const cfg = makeTestConfig(
    gitignoreModify
      ? { protect: { gitignore: true, gitignoreModify } }
      : { protect: { gitignore: true } },
  );
  return resolveProtectConfig(cfg, gitignore);
}

// ─── Pure predicate truth table ───────────────────────────────────────────────

describe("isGitignoreModifyProtected / isPathProtectedForModify — 235 D4 truth table", () => {
  let TMP: string;

  beforeEach(async () => {
    resetGitignoreCache();
    __resetMemoryThrottle();
    TMP = join(tmpdir(), `pi-235-d4-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(TMP, { recursive: true });
    writeFileSync(join(TMP, ".gitignore"), "scratch\n", "utf8");
  });

  afterEach(() => {
    try { rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  it("allow lets a gitignored file be modified", async () => {
    const info = await loadGitignoreInfo(TMP);
    if (!info) throw new Error("fixture .gitignore must parse");
    expect(isGitignored(info, "scratch/file.ts")).toBe(true);
    const cfg = makeTestConfig({ protect: { gitignore: true, gitignoreModify: "allow" } });
    const state = resolveProtectConfig(cfg, info);

    expect(isGitignoreModifyProtected("scratch/file.ts", state)).toBe(false);
    expect(isPathProtectedForModify("scratch/file.ts", state)).toBe(false);
  });

  it("default keeps the pre-235 refusal", async () => {
    const info = await loadGitignoreInfo(TMP);
    if (!info) throw new Error("fixture .gitignore must parse");
    // Absent key → "protect"
    const absent = resolveProtectConfig(makeTestConfig({ protect: { gitignore: true } }), info);
    expect(absent.gitignoreModify).toBe("protect");
    expect(isGitignoreModifyProtected("scratch/file.ts", absent)).toBe(true);
    expect(isPathProtectedForModify("scratch/file.ts", absent)).toBe(true);
    // Explicit "protect" → identical
    const explicit = resolveProtectConfig(
      makeTestConfig({ protect: { gitignore: true, gitignoreModify: "protect" } }),
      info,
    );
    expect(isPathProtectedForModify("scratch/file.ts", explicit)).toBe(true);
    // gitignore disabled → the layer is inert in every mode
    expect(isGitignoreModifyProtected("scratch/file.ts", makeState(null))).toBe(false);
  });

  it("git protection refuses the same path in BOTH modes", async () => {
    const info = await loadGitignoreInfo(TMP);
    if (!info) throw new Error("fixture .gitignore must parse");
    const protectState = resolveProtectConfig(makeTestConfig({ protect: { gitignore: true } }), info);
    const allowState = resolveProtectConfig(
      makeTestConfig({ protect: { gitignore: true, gitignoreModify: "allow" } }),
      info,
    );
    expect(isPathProtectedForGit("scratch/file.ts", protectState)).toBe(true);
    expect(isPathProtectedForGit("scratch/file.ts", allowState)).toBe(true);
  });

  it("audit trigger fires only for allow-mode gitignored grants", async () => {
    const info = await loadGitignoreInfo(TMP);
    expect(isGitignoreModifyAllowedGrant({ gitignore: info, gitignoreModify: "allow" }, "scratch/file.ts")).toBe(true);
    expect(isGitignoreModifyAllowedGrant({ gitignore: info, gitignoreModify: "protect" }, "scratch/file.ts")).toBe(false);
    expect(isGitignoreModifyAllowedGrant({ gitignore: null, gitignoreModify: "allow" }, "scratch/file.ts")).toBe(false);
  });
});

// ─── Loader three states ──────────────────────────────────────────────────────

describe("protect.gitignoreModify — json-config-loader", () => {
  let TMP: string;
  let warns: string[];
  const origWarn = console.warn;

  beforeEach(() => {
    TMP = join(tmpdir(), `pi-235-d4-loader-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(join(TMP, ".pi"), { recursive: true });
    warns = [];
    console.warn = (msg: string) => { warns.push(msg); };
    resetGitignoreCache();
    __resetMemoryThrottle();
  });

  afterEach(() => {
    console.warn = origWarn;
    try { rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  function writeConfig(json: Record<string, unknown>): string {
    const p = join(TMP, "pipeline_loop.json");
    writeFileSync(p, JSON.stringify(json), "utf8");
    return p;
  }

  function minimalStages(): Record<string, unknown> {
    return Object.fromEntries(
      ["clarify", "plan", "design-review", "develop", "review", "fix", "awaiting_human", "completed"].map((s) => [
        s,
        { agentPath: "./agents/test-agent.md", skillPath: "test-skill/SKILL.md", nextStage: "plan" },
      ]),
    );
  }

  it("an invalid config value warns and falls back to protect", () => {
    const p = writeConfig({
      stages: minimalStages(),
      protect: { gitignoreModify: "writable" },
    });
    const json = loadJsonConfig(p);
    expect(json.protect?.gitignoreModify).toBeUndefined();
    expect(warns.some((w) => w.includes("protect.gitignoreModify"))).toBe(true);
    const config = resolvePipelineConfig(json);
    expect(config.protect?.gitignoreModify).toBe("protect");
  });

  it("valid allow survives load + resolve; absent key defaults to protect", () => {
    const allow = resolvePipelineConfig(loadJsonConfig(writeConfig({
      stages: minimalStages(),
      protect: { gitignoreModify: "allow" },
    })));
    expect(allow.protect?.gitignoreModify).toBe("allow");

    const absent = resolvePipelineConfig(loadJsonConfig(writeConfig({
      stages: minimalStages(),
      protect: { ask: false },
    })));
    expect(absent.protect?.gitignoreModify).toBe("protect");
  });
});

// ─── GUARD-level wiring (DR-2-1) ─────────────────────────────────────────────

describe("tool-guard gitignore-modify wiring — FULL-mode read-only stage", () => {
  let TMP: string;

  beforeEach(async () => {
    resetGitignoreCache();
    __resetMemoryThrottle();
    TMP = join(tmpdir(), `pi-235-d4-guard-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(join(TMP, "scratch"), { recursive: true });
    writeFileSync(join(TMP, ".gitignore"), "scratch\n", "utf8");
    writeFileSync(join(TMP, "scratch", "file.ts"), "seed\n", "utf8");
  });

  afterEach(() => {
    try { rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  /** FULL-mode plan stage: `allowedWritePaths: ["**"]` (the post-D5 read-only shape). */
  function fullModeConfig(protect: PipelineConfig["protect"]): PipelineConfig {
    return makeTestConfig({
      projectRoot: TMP,
      protect,
      stages: Object.fromEntries(
        ["clarify", "plan", "design-review", "develop", "review", "fix", "awaiting_human", "completed"].map((s) => [
          s,
          { agentPath: "./agents/test-agent.md", skillPath: "test-skill/SKILL.md", nextStage: "plan" },
        ]),
      ) as PipelineConfig["stages"],
    });
  }

  async function runWrite(cfg: PipelineConfig, target: string) {
    await initAuditLog(cfg);
    setAuditPipelineContext("pipe-235-d4");
    const meta = makeTestMeta({ currentStage: "plan", pipelineId: "pipe-235-d4" });
    const ctx = createMockCtx(meta);
    ctx.toolCall = { name: "write", arguments: { file_path: join(TMP, target) } };
    const hook = createToolGuard(cfg);
    const result = await hook.handler(ctx as unknown as Parameters<typeof hook.handler>[0]);
    const logPath = auditLogFileFor(join(TMP, ".pi", "audit"), "pipe-235-d4");
    const log = existsSync(logPath) ? await readFile(logPath, "utf-8") : "";
    return { result, log };
  }

  it("a FULL-mode stage (post-D5 read-only) writes a gitignored path when gitignoreModify is allow", async () => {
    const { result, log } = await runWrite(
      fullModeConfig({ gitignore: true, gitignoreModify: "allow" }),
      join("scratch", "file.ts"),
    );
    expect(result).toBeUndefined();
    expect(log).toContain("gitignore_modify_allowed");
  });

  it("the same FULL-mode write is refused when gitignoreModify is the default", async () => {
    const { result, log } = await runWrite(
      fullModeConfig({ gitignore: true }),
      join("scratch", "file.ts"),
    );
    expect(result).toEqual(expect.objectContaining({ block: true }));
    expect((result as { reason: string }).reason).toContain("gitignore protected");
    expect(log).not.toContain("gitignore_modify_allowed");
  });

  it("a gitignored src/ path is still refused in allow mode because the code write-deny layer runs first", async () => {
    writeFileSync(join(TMP, ".gitignore"), "scratch\nsrc\n", "utf8");
    resetGitignoreCache();
    const cfg = fullModeConfig({ gitignore: true, gitignoreModify: "allow" });
    cfg.stages!.plan!.allowedReadOnlyPaths = ["src/"];
    const { result, log } = await runWrite(cfg, join("src", "x.ts"));
    expect(result).toEqual(expect.objectContaining({ block: true }));
    // Read-only (code write-deny) reason — NOT the gitignore reason
    expect((result as { reason: string }).reason).toContain("read-only paths");
    expect((result as { reason: string }).reason).not.toContain("gitignore protected");
    expect(log).not.toContain("gitignore_modify_allowed");
  });
});
