/**
 * 235 Phase 3 (D11): during a paused/blocked design-review lifecycle the
 * in-project write domain stays frozen, but out-of-root targets follow the
 * SAME governed outside-root channel both `write` and `bash` use in-root —
 * one verdict for both tools.
 *
 * Named acceptance cases (plan §Phase 3 验收):
 * - `a paused loop refuses write into the project root`
 * - `a paused loop does NOT refuse write under the OS temp root` (write AND
 *   bash, same verdict)
 * - `a paused loop still refuses an out-of-root target that is NOT under an
 *   allowed root` (write AND bash; DR-2-3 negative)
 * - `a blocked (unprovable identity) loop still refuses in-root writes`
 * - `a decision-pending window still refuses EVERYTHING` (I2)
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { createToolGuard } from "../../core/tool-guard";
import { createMockCtx, makeTestConfig, makeTestMeta, auditLogFileFor } from "../helpers";
import { resetGitignoreCache } from "../../utils/gitignore";
import { __resetMemoryThrottle } from "../../utils/audit-throttle";
import { initAuditLog } from "../../utils/auditLog";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DesignReviewState, DesignReviewPhase, PipelineConfig, PipelineStage, SessionMeta } from "../../types";

let TMP: string;

beforeEach(() => {
  resetGitignoreCache();
  __resetMemoryThrottle();
  TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-235-paused-")));
  fs.mkdirSync(path.join(TMP, "docs"), { recursive: true });
  fs.mkdirSync(path.join(TMP, "src"), { recursive: true });
});

afterEach(() => {
  __resetMemoryThrottle();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
});

const PLAN_DOC = () => path.join(TMP, "docs", "design", "235_Bug_Plan.md");

function drState(
  phase: DesignReviewPhase,
  operation: DesignReviewState["operation"],
  extra?: Partial<DesignReviewState>,
): DesignReviewState {
  return {
    phase,
    round: 1,
    planDoc: PLAN_DOC(),
    authorizationId: "auth-235",
    ...extra,
    ...(operation ? { operation } : {}),
  } as DesignReviewState;
}

function op(kind: "review" | "update") {
  const now = Date.now();
  return {
    operationId: "op-235-paused",
    kind,
    stageVisitId: now,
    attempt: 1,
    dispatchState: "dispatched" as const,
    agentId: "agent-235",
    inputHash: "h235",
    round: 1,
    createdAt: now,
    updatedAt: now,
  };
}

/** plan stage in the post-D5 shape, whitelistMiss deny for deterministic refusals. */
function planConfig(): PipelineConfig {
  const config = makeTestConfig({ projectRoot: TMP });
  config.stages["plan"] = {
    ...config.stages["plan"],
    allowedWritePaths: ["**"],
    allowedReadOnlyPaths: ["src/", "scripts/"],
  } as PipelineConfig["stages"][PipelineStage];
  config.protect = { ...config.protect, whitelistMiss: "deny" };
  return config;
}

function pausedMeta(overrides?: Partial<DesignReviewState>): SessionMeta {
  return makeTestMeta({
    currentStage: "plan",
    pipelineId: "pipe-235-paused",
    designReview: drState("paused", op("update"), { pauseReason: "executor-failed", ...overrides }),
  });
}

function blockedMeta(): SessionMeta {
  // unprovable identity: empty authorizationId with a bound operation
  return makeTestMeta({
    currentStage: "plan",
    pipelineId: "pipe-235-paused",
    designReview: {
      ...drState("update_running", op("update")),
      authorizationId: "",
    } as DesignReviewState,
  });
}

async function run(config: PipelineConfig, m: SessionMeta, toolCall: Record<string, unknown>) {
  await initAuditLog(config);
  const ctx = createMockCtx(m);
  ctx.toolCall = toolCall as never;
  const hook = createToolGuard(config);
  const result = await hook.handler(ctx as never) as { block?: boolean; reason?: string } | undefined;
  return result;
}

describe("235 D11: paused/blocked keep the outside-root channel open", () => {
  it("a paused loop refuses write into the project root", async () => {
    const cfg = planConfig();
    const m = pausedMeta();
    const write = await run(cfg, m, { name: "write", arguments: { file_path: path.join(TMP, "docs", "note.md"), content: "x" } });
    expect(write?.block).toBe(true);
    expect(write?.reason).toContain("lifecycle");
    const bash = await run(cfg, m, { name: "bash", arguments: { command: `echo x > ${path.join(TMP, "docs", "note.md")}` } });
    expect(bash?.block).toBe(true);
  });

  it("a paused loop does NOT refuse write under the OS temp root", async () => {
    const cfg = planConfig();
    const m = pausedMeta();
    const write = await run(cfg, m, { name: "write", arguments: { file_path: "/tmp/x.ts", content: "x" } });
    expect(write).toBeUndefined();
    // bash reaches the SAME verdict through the redirect path (E3 untouched)
    const bash = await run(cfg, m, { name: "bash", arguments: { command: "echo x > /tmp/x.ts" } });
    expect(bash).toBeUndefined();
  });

  it("a paused loop still refuses an out-of-root target that is NOT under an allowed root", async () => {
    const cfg = planConfig();
    const m = pausedMeta();
    const outside = path.join(os.homedir(), ".ssh", "config");
    const write = await run(cfg, m, { name: "write", arguments: { file_path: outside, content: "x" } });
    expect(write?.block).toBe(true);
    expect(write?.reason).toContain("allowed outside roots");
    const bash = await run(cfg, m, { name: "bash", arguments: { command: `tee ${outside} < /dev/null` } });
    expect(bash?.block).toBe(true);
  });

  it("a blocked (unprovable identity) loop still refuses in-root writes", async () => {
    const cfg = planConfig();
    const m = blockedMeta();
    const write = await run(cfg, m, { name: "write", arguments: { file_path: path.join(TMP, "docs", "note.md"), content: "x" } });
    expect(write?.block).toBe(true);
    const bash = await run(cfg, m, { name: "bash", arguments: { command: `echo x > ${path.join(TMP, "docs", "note.md")}` } });
    expect(bash?.block).toBe(true);
  });

  it("a decision-pending window still refuses EVERYTHING", async () => {
    const cfg = planConfig();
    const m = pausedMeta({ pauseReason: "decision-pending" });
    const write = await run(cfg, m, { name: "write", arguments: { file_path: "/tmp/x.ts", content: "x" } });
    expect(write?.block).toBe(true);
    const bash = await run(cfg, m, { name: "bash", arguments: { command: "echo x > /tmp/x.ts" } });
    expect(bash?.block).toBe(true);
  });

  it("the paused refusal copy names the outside-root escape route", async () => {
    const cfg = planConfig();
    const m = pausedMeta();
    const write = await run(cfg, m, { name: "write", arguments: { file_path: path.join(TMP, "docs", "note.md"), content: "x" } });
    expect(write?.reason).toContain("protect.allowOutsideRoot");
  });
});
