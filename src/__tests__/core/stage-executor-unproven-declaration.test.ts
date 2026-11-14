/**
 * 232 Phase 1 (D0 / R4-Q4-A): the auto-track SOFT declaration for an unbound
 * child at the C5 caller gate.
 *
 * Coverage matrix (authorization boundary):
 * - unbound child (role `unknown`) + autoJob + non-handoff tool ⇒
 *   `success:true / pending:true / action:"awaiting-owner"` — deferred, not
 *   rejected, with ZERO side effects (one audit line, no meta write);
 * - the same caller WITHOUT an autoJob track ⇒ the legacy fail-closed refusal;
 * - `child-stale` + autoJob ⇒ STILL refused (stale is a different evidence
 *   state — the softening is authorized ONLY for the unbound state);
 * - `pipeline_handoff` + unbound child + autoJob ⇒ STILL refused.
 *
 * NOT covered: the real `globalThis` registry (cannot be constructed stably in
 * a unit test — integration scope).
 */

import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { createSessionState, __resetSharedStateDir } from "../../core/session-state";
import { gateStageToolCall, type StageToolGateDeps } from "../../core/stage-executor/tool-consumption";
import { initAuditLog, __resetAuditDirPath } from "../../utils/auditLog";
import { makeMockSessionManager } from "../helpers";
import type { PipelineConfig, SessionMeta, StageExecutorBinding, StageExecutorRun } from "../../types";

const AGENT = "01a11bbb-c3b4-72bc-9397-4f5b9881be41";
const OWNER_FILE = "/sessions/owner.jsonl";
const CHILD_FILE = "/sessions/child.jsonl";
const VISIT = 1_700_000_000_000;

function makeBinding(overrides?: Partial<StageExecutorBinding>): StageExecutorBinding {
  return {
    runId: "run-1",
    pipelineId: "pipe-exec-1",
    ownerSessionFile: OWNER_FILE,
    stage: "develop",
    stageVisitId: VISIT,
    operationId: "op-1",
    agentId: AGENT,
    executorSessionFile: CHILD_FILE,
    ...overrides,
  };
}

function makeRun(bindingOverrides?: Partial<StageExecutorBinding>): StageExecutorRun {
  return {
    binding: makeBinding(bindingOverrides),
    status: "running",
    recovery: "none",
    consecutiveFailures: 0,
    terminalConsumed: false,
  };
}

function baseMeta(overrides?: Partial<SessionMeta>): SessionMeta {
  return {
    currentStage: "develop",
    previousStage: "plan",
    stageStartTime: VISIT,
    pipelineId: "pipe-exec-1",
    domain: { id: "general", version: "latest", skillPath: "/tmp/domain.md" },
    summaries: {},
    loopCount: 0,
    currentStepIndex: 0,
    maxLoops: 3,
    ...overrides,
  };
}

const AUTO_JOB: NonNullable<SessionMeta["autoJob"]> = {
  jobId: "job-232",
  jobPath: "/tmp/.pi/auto_pipeline/job-232",
  docIndex: 0,
  totalDocs: 2,
};

/** Owner sessionManager: session file proves ownership, NO parent header. */
function ownerManager(entries: unknown[] = []) {
  return {
    ...makeMockSessionManager(entries),
    getSessionFile: () => OWNER_FILE,
    getSessionName: () => "owner-session",
    getHeader: () => undefined,
  };
}

/**
 * Child sessionManager with a parent header and the subagent name pattern but
 * NO recorded executor binding (the `unknown` unbound-child evidence state).
 */
function unboundChildManager() {
  return {
    ...makeMockSessionManager([]),
    getSessionFile: () => CHILD_FILE,
    getSessionName: () => "develop-executor#a1b2c3d4",
    getHeader: () => ({ parentSession: OWNER_FILE }),
  };
}

interface Harness {
  session: ReturnType<typeof createSessionState>;
  proxy: {
    session: {
      getMeta(): SessionMeta | undefined;
      updateMeta(patch: Partial<SessionMeta>): SessionMeta | undefined;
      updateMetaVerified(patch: Partial<SessionMeta>, expected: any): any;
    };
    calls: { plain: number; verified: number };
  };
  config: PipelineConfig;
  projectRoot: string;
  cleanup: () => Promise<void>;
}

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.cleanup();
  harness = undefined;
  __resetAuditDirPath();
});

async function makeHarness(): Promise<Harness> {
  const projectRoot = fs.mkdtempSync(path.join(tmpdir(), "unproven-declaration-"));
  const auditDir = ".pi/audit";
  const entries: unknown[] = [];
  const pi = { appendEntry: (customType: string, data: unknown) => {
    entries.push({ type: "custom", customType, data });
  } };
  const session = createSessionState(pi as never, { sessionManager: makeMockSessionManager(entries) } as never, {
    projectRoot,
    auditDir,
  });
  const calls = { plain: 0, verified: 0 };
  const proxy = {
    session: {
      getMeta: () => session.getMeta(),
      updateMeta: (patch: Partial<SessionMeta>) => {
        calls.plain++;
        return session.updateMeta(patch);
      },
      updateMetaVerified: (patch: Partial<SessionMeta>, expected: any) => {
        calls.verified++;
        return session.updateMetaVerified!(patch, expected);
      },
    },
    calls,
  };
  const config = {
    projectRoot,
    auditDir,
    maxLoopCycles: 3,
    stages: {
      clarify: { nextStage: "plan" },
      plan: { nextStage: "develop" },
      develop: { nextStage: "review" },
      review: { nextStage: "completed" },
      fix: { nextStage: "review" },
      completed: { nextStage: null },
    },
  } as unknown as PipelineConfig;
  await initAuditLog(config);
  return {
    session,
    proxy,
    config,
    projectRoot,
    cleanup: async () => {
      __resetSharedStateDir();
      fs.rmSync(projectRoot, { recursive: true, force: true });
    },
  };
}

function seed(h: Harness, meta: SessionMeta): void {
  h.session.updateMeta(meta);
  if (h.session.getMeta()?.pipelineId !== meta.pipelineId) {
    throw new Error("seed failed: shared store did not adopt the meta");
  }
}

function gateDeps(overrides: Partial<StageToolGateDeps>): StageToolGateDeps {
  const h = harness!;
  return {
    tool: "pipeline_verify",
    config: h.config,
    session: h.proxy.session as never,
    meta: h.session.getMeta()!,
    args: {},
    runtimeCtx: {
      session: h.proxy.session,
      _ctx: { sessionManager: unboundChildManager() },
    },
    issueDeclarationId: (() => {
      let n = 0;
      return () => `decl-${++n}`;
    })(),
    ...overrides,
  };
}

/** Fire-and-forget audit writes need one tick before the file is readable. */
async function readAuditLog(): Promise<string> {
  await new Promise((resolve) => setTimeout(resolve, 25));
  const auditRoot = path.join(harness!.projectRoot, ".pi", "audit");
  const parts: string[] = [];
  const walk = (dir: string): void => {
    let list: fs.Dirent[];
    try {
      list = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of list) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith("_audit.log")) parts.push(fs.readFileSync(full, "utf-8"));
    }
  };
  walk(auditRoot);
  return parts.join("");
}

describe("232 Phase 1 D0: unbound child on the auto track defers to the owner", () => {
  it("unbound child + autoJob ⇒ awaiting-owner soft declaration, zero meta writes", async () => {
    harness = await makeHarness();
    seed(harness, baseMeta({ stageExecutorRun: makeRun(), autoJob: AUTO_JOB }));
    const res = await gateStageToolCall(gateDeps({}));
    expect(res.kind).toBe("return");
    if (res.kind !== "return") return;
    expect(res.result).toMatchObject({
      success: true,
      pending: true,
      action: "awaiting-owner",
      reason: "executor_identity_unproven",
    });
    // Soft branch is ZERO side effect: no meta write of any kind.
    expect(harness.proxy.calls).toEqual({ plain: 0, verified: 0 });
    // Exactly one audit line marks the deferred declaration.
    const audit = await readAuditLog();
    expect(audit).toContain("executor_binding_unproven");
    expect(audit).toContain("awaiting_owner");
  });

  it("unbound child WITHOUT autoJob ⇒ legacy caller_refused (fail-closed)", async () => {
    harness = await makeHarness();
    seed(harness, baseMeta({ stageExecutorRun: makeRun() }));
    const res = await gateStageToolCall(gateDeps({}));
    expect(res.kind).toBe("return");
    if (res.kind !== "return") return;
    expect(res.result).toMatchObject({
      success: false,
      action: "caller_refused",
      reason: "caller_identity_unproven",
    });
    expect(harness.proxy.calls).toEqual({ plain: 0, verified: 0 });
    const audit = await readAuditLog();
    expect(audit).not.toContain("executor_binding_unproven");
  });

  it("child-stale stays caller_refused (232 authorization boundary)", async () => {
    harness = await makeHarness();
    seed(harness, baseMeta({ stageExecutorRun: makeRun(), autoJob: AUTO_JOB }));
    const staleCtx = {
      session: harness.proxy.session,
      _ctx: { sessionManager: {
        ...makeMockSessionManager([{
          type: "custom",
          customType: "pi-pipeline:executor-binding",
          data: makeBinding({ runId: "run-old" }),
        }]),
        getSessionFile: () => CHILD_FILE,
        getSessionName: () => "develop-executor#a1b2c3d4",
        getHeader: () => ({ parentSession: OWNER_FILE }),
      } },
    };
    const res = await gateStageToolCall(gateDeps({ runtimeCtx: staleCtx }));
    expect(res.kind).toBe("return");
    if (res.kind !== "return") return;
    expect(res.result).toMatchObject({
      success: false,
      action: "caller_refused",
      reason: "stale_executor_binding",
    });
    expect(harness.proxy.calls).toEqual({ plain: 0, verified: 0 });
    const audit = await readAuditLog();
    expect(audit).not.toContain("executor_binding_unproven");
  });

  it("pipeline_handoff + unbound child + autoJob ⇒ still caller_refused", async () => {
    harness = await makeHarness();
    seed(harness, baseMeta({ stageExecutorRun: makeRun(), autoJob: AUTO_JOB }));
    const res = await gateStageToolCall(gateDeps({
      tool: "pipeline_handoff",
      args: { nextStage: "review" },
    }));
    expect(res.kind).toBe("return");
    if (res.kind !== "return") return;
    expect(res.result).toMatchObject({
      success: false,
      action: "caller_refused",
      reason: "caller_identity_unproven",
    });
    expect(harness.proxy.calls).toEqual({ plain: 0, verified: 0 });
    const audit = await readAuditLog();
    expect(audit).not.toContain("executor_binding_unproven");
  });
});
