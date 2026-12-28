import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { startNewPipeline } from "../../commands/pipeline-start";
import { createPipelineUI } from "../../core/pipeline-ui";
import { initAuditLog, __resetAuditDirPath, __setSafeWriteAuditLogOverride, setAuditPipelineContext } from "../../utils/auditLog";
import { clearAllDecisionTimers } from "../../core/flow-state";
import { clearStageWatchdog } from "../../core/stage-watchdog";
import { makeTestConfig, makeTestMeta } from "../helpers";
import { parseQualityConfig } from "../../core/quality/config";
import type { ExecFn, PipelineConfig, SessionMeta } from "../../types";

let root = "";

function makeCtx(meta: SessionMeta) {
  const updates: Array<Partial<SessionMeta>> = [];
  const session = {
    getMeta: (): SessionMeta => meta,
    updateMeta: (patch: Partial<SessionMeta>): SessionMeta => {
      updates.push(patch);
      Object.assign(meta, patch);
      return meta;
    },
  };
  return {
    ctx: {
      session,
      ui: { notify: () => {}, setStatus: () => {} },
      _ctx: { sessionManager: { getSessionFile: () => undefined, getHeader: () => undefined } },
    },
    updates,
  };
}

async function scaffoldRequirement(config: PipelineConfig): Promise<void> {
  const dir = path.join(config.projectRoot, "docs", "design");
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, "268_Test.md"), "# 268 test requirement\n", "utf-8");
}

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), "pi-268-baseline-"));
  __setSafeWriteAuditLogOverride(async () => {});
});

afterEach(async () => {
  __setSafeWriteAuditLogOverride(null);
  __resetAuditDirPath();
  setAuditPipelineContext(null);
  clearAllDecisionTimers();
  await fsp.rm(root, { recursive: true, force: true });
});

describe("startNewPipeline — quality baseline sampling", () => {
  it("samples git HEAD into the committed meta when quality is enabled", async () => {
    const quality = parseQualityConfig({
      enabled: true,
      command: "scan-cmd",
      probe: "probe-cmd",
      reportPath: ".pi/quality-report.json",
    }).config!;
    const config = makeTestConfig({ projectRoot: root, quality });
    await scaffoldRequirement(config);
    await initAuditLog(config);

    const meta = makeTestMeta({ pipelineId: "pipe-old", currentStage: "clarify", flowState: "aborted" });
    const h = makeCtx(meta);
    const calls: Array<{ cmd: string; args: string[]; cwd: string }> = [];
    const execFn: ExecFn = async (cmd, args, cwd) => {
      calls.push({ cmd, args, cwd });
      return { stdout: "1234567890abcdef\n", stderr: "", code: 0 };
    };

    const result = await startNewPipeline(
      h.ctx as never,
      config,
      createPipelineUI(config),
      "docs/design/268_Test.md",
      "plan",
      meta,
      undefined,
      "human",
      undefined,
      { execFn },
    );

    expect(result.success).toBe(true);
    expect(calls).toEqual([{ cmd: "git", args: ["rev-parse", "HEAD"], cwd: root }]);
    expect(h.updates.at(-1)?.qualityBaselineCommit).toBe("1234567890abcdef");
    clearStageWatchdog(result.pipelineId ?? "");
  });

  it("does not sample git when quality is disabled", async () => {
    const config = makeTestConfig({ projectRoot: root });
    await scaffoldRequirement(config);
    await initAuditLog(config);

    const meta = makeTestMeta({ pipelineId: "pipe-old", currentStage: "clarify", flowState: "aborted" });
    const h = makeCtx(meta);
    let calls = 0;
    const execFn: ExecFn = async () => {
      calls += 1;
      return { stdout: "", stderr: "", code: 0 };
    };

    const result = await startNewPipeline(
      h.ctx as never,
      config,
      createPipelineUI(config),
      "docs/design/268_Test.md",
      "plan",
      meta,
      undefined,
      "human",
      undefined,
      { execFn },
    );

    expect(result.success).toBe(true);
    expect(calls).toBe(0);
    expect(h.updates.at(-1)?.qualityBaselineCommit).toBeUndefined();
    clearStageWatchdog(result.pipelineId ?? "");
  });

  it("does not block the start when execFn is missing", async () => {
    const quality = parseQualityConfig({
      enabled: true,
      command: "scan-cmd",
      probe: "probe-cmd",
      reportPath: ".pi/quality-report.json",
    }).config!;
    const config = makeTestConfig({ projectRoot: root, quality });
    await scaffoldRequirement(config);
    await initAuditLog(config);

    const meta = makeTestMeta({ pipelineId: "pipe-old", currentStage: "clarify", flowState: "aborted" });
    const h = makeCtx(meta);

    const result = await startNewPipeline(
      h.ctx as never,
      config,
      createPipelineUI(config),
      "docs/design/268_Test.md",
      "plan",
      meta,
    );

    expect(result.success).toBe(true);
    expect(h.updates.at(-1)?.qualityBaselineCommit).toBeUndefined();
    clearStageWatchdog(result.pipelineId ?? "");
  });
});
