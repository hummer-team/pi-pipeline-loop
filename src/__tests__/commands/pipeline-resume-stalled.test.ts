/**
 * 233 Phase 4 (D7/D11/DR-2-3): the `/pipeline-resume` running branch wires the
 * ONE resumability predicate:
 * 1. `running` + no spawn/pending ⇒ the stalled skeleton gains the restore row
 *    while the default row STAYS Continue;
 * 2. a LIVE executor ⇒ no restore row (today's skeleton verbatim);
 * 3. `currentStage = completed` ⇒ explicit refusal (`cannot be resumed`), zero
 *    writes, one `pipeline_resume_failed`;
 * 4. `isChild` ⇒ no restore row and no destructive row;
 * 5. lock evidence never oversteps onto the human track (DR-2-3);
 * 6. `design-review` + stalled ⇒ restorable (R1's main scene has a human exit).
 *
 * NOT covered: real probe IPC (a module-seam stub stands in for
 * `probeAgentState`).
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, mock } from "bun:test";
import * as fsSync from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createPipelineResumeCommand } from "../../commands/pipeline-resume";
import * as introspectReal from "../../utils/subagents-introspect";
import {
  acquireJobLock,
  __resetAutoJobLockForTests,
} from "../../core/auto-pipeline/config-overlay";
import {
  __setSafeWriteAuditLogOverride,
  initAuditLog,
  __resetAuditDirPath,
  setAuditPipelineContext,
} from "../../utils/auditLog";
import { auditLogFileFor, makeTestConfig, makeTestMeta } from "../helpers";
import type { PipelineConfig, SessionMeta } from "../../types";

// ─── probe seam ──────────────────────────────────────────────────────────────

const REAL_PROBE = introspectReal.probeAgentState;
let probeOverride: ((agentId: string) => "live" | "settled" | "unknown") | null = null;

mock.module("../../utils/subagents-introspect", () => ({
  ...introspectReal,
  probeAgentState: (agentId: string) =>
    probeOverride ? probeOverride(agentId) : REAL_PROBE(agentId),
}));

afterAll(() => {
  mock.module("../../utils/subagents-introspect", () => ({
    ...introspectReal,
    probeAgentState: REAL_PROBE,
  }));
});

// ─── harness ─────────────────────────────────────────────────────────────────

let TMP = "";
let config: PipelineConfig;

beforeEach(async () => {
  TMP = fsSync.mkdtempSync(path.join(os.tmpdir(), "pi-233-stalled-"));
  config = makeTestConfig({ projectRoot: TMP });
  await initAuditLog(config);
  probeOverride = null;
  __resetAutoJobLockForTests();
});

afterEach(async () => {
  __setSafeWriteAuditLogOverride(null);
  __resetAuditDirPath();
  setAuditPipelineContext(null);
  __resetAutoJobLockForTests();
  await fsp.rm(TMP, { recursive: true, force: true });
});

interface SelectCall {
  title: string;
  options: string[];
}

function makeRunningCtx(meta: SessionMeta, answers: Array<string | undefined> = []) {
  const selects: SelectCall[] = [];
  const notifications: string[] = [];
  const updates: Array<Partial<SessionMeta>> = [];
  let idx = 0;
  const ctx = {
    session: {
      getMeta: (): SessionMeta => meta,
      updateMeta: (patch: Partial<SessionMeta>): SessionMeta => {
        updates.push({ ...patch });
        Object.assign(meta, patch);
        return meta;
      },
    },
    ui: {
      notify: (msg: string) => {
        notifications.push(msg);
      },
      setStatus: () => {},
      select: async (title: string, options: string[]) => {
        selects.push({ title, options: [...options] });
        const answer = idx < answers.length ? answers[idx] : undefined;
        idx++;
        return answer;
      },
      confirm: async () => false,
    },
    _ctx: { sessionManager: { getSessionFile: () => "owner-session-file", getHeader: () => undefined } },
  };
  return { ctx, selects, notifications, updates };
}

function runningMeta(overrides?: Partial<SessionMeta>): SessionMeta {
  return makeTestMeta({
    pipelineId: "pipe-233-stalled-001",
    flowState: undefined, // running
    requirementDoc: `docs/design/233_S.md`,
    ...overrides,
  });
}

async function stageAudits(): Promise<Array<Record<string, unknown>>> {
  try {
    const file = auditLogFileFor(path.join(TMP, ".pi", "audit"), "pipe-233-stalled-001");
    const text = await fsp.readFile(file, "utf-8");
    return text
      .split("\n")
      .filter((l) => l.includes("pipeline_resume_failed"))
      .map((line) => {
        const message: Record<string, unknown> = {};
        for (const part of line.split(" | ").slice(1)) {
          const eq = part.indexOf("=");
          if (eq > 0) message[part.slice(0, eq)] = part.slice(eq + 1);
        }
        return message;
      });
  } catch {
    return [];
  }
}

const cmd = () => createPipelineResumeCommand(config);

describe("233 Phase 4 — the running branch reads the resumability predicate", () => {
  it("1. stalled running ⇒ restore row appended, default row STILL Continue", async () => {
    const meta = runningMeta({ currentStage: "review" });
    const h = makeRunningCtx(meta, [undefined]);

    await cmd().execute({}, h.ctx as never);

    expect(h.selects.length).toBe(1);
    const options = h.selects[0]!.options;
    expect(options[0]).toContain("Continue current stage");
    expect(options[0]).toContain("(default)");
    const restoreIdx = options.findIndex((o) => o.startsWith("Restore interrupted stage"));
    expect(restoreIdx).toBe(1);
    expect(h.selects[0]!.title).toContain("(recorded running, no live executor)");
    // Zero writes on a cancelled skeleton.
    expect(h.updates.length).toBe(0);
  });

  it("2. a LIVE executor ⇒ NO restore row, today's skeleton (Continue present)", async () => {
    const meta = runningMeta({
      currentStage: "review",
      activeSpawns: {
        review: { agentName: "reviewer", agentId: "agent-live-e2e", startedAt: Date.now() - 1000, source: "rpc" },
      },
    });
    probeOverride = () => "live";
    const h = makeRunningCtx(meta, [undefined]);

    await cmd().execute({}, h.ctx as never);

    expect(h.selects.length).toBe(1);
    const options = h.selects[0]!.options;
    expect(options[0]).toContain("Continue current stage");
    expect(options.some((o) => o.startsWith("Restore interrupted stage"))).toBe(false);
    expect(h.updates.length).toBe(0);
  });

  it("3. running + currentStage completed ⇒ explicit refusal, zero writes, one audit", async () => {
    const meta = runningMeta({ currentStage: "completed" });
    const h = makeRunningCtx(meta);

    const result = (await cmd().execute({}, h.ctx as never)) as { message: string };

    expect(result.message).toContain("cannot be resumed");
    expect(result.message).toContain("stage_not_resumable");
    expect(result.message).toContain("Restart job");
    expect(result.message).toContain("/pipeline-start");
    // No running-skeleton copy leaked into the refusal.
    expect(result.message).not.toContain("Continue current stage");
    // Zero menus, zero writes.
    expect(h.selects.length).toBe(0);
    expect(h.updates.length).toBe(0);
    const failed = await stageAudits();
    expect(failed.length).toBe(1);
    expect(String(failed[0]!.reason)).toContain("stage_not_resumable");
  });

  it("4. isChild ⇒ no restore row, no destructive row", async () => {
    const meta = runningMeta({ currentStage: "review" });
    const h = makeRunningCtx(meta, [undefined]);
    (h.ctx as Record<string, unknown>)._ctx = {
      sessionManager: {
        getSessionFile: () => "child-file",
        getHeader: () => ({ parentSession: "owner" }),
      },
    };

    await cmd().execute({}, h.ctx as never);

    expect(h.selects.length).toBe(1);
    const options = h.selects[0]!.options;
    expect(options[0]).toContain("Continue current stage");
    expect(options.some((o) => o.startsWith("Restore interrupted stage"))).toBe(false);
    expect(options.some((o) => o.startsWith("Start a new pipeline"))).toBe(false);
  });

  it("5. lock evidence stays on the auto track (DR-2-3): another job's lock never refuses a human run", async () => {
    const lock = acquireJobLock({ projectRoot: TMP, jobId: "other-job-233" });
    expect(lock.ok).toBe(true);
    // (a) human run WITHOUT meta.autoJob ⇒ NOT run_active: stalled skeleton.
    const humanMeta = runningMeta({ currentStage: "review" });
    const h1 = makeRunningCtx(humanMeta, [undefined]);
    await cmd().execute({}, h1.ctx as never);
    expect(h1.selects.length).toBe(1);
    expect(h1.selects[0]!.options.some((o) => o.startsWith("Restore interrupted stage"))).toBe(true);
    expect(h1.updates.length).toBe(0);
    // (b) the SAME scene with the lock held by THIS run's own job ⇒ likewise
    // not refused (the skeleton is the running one either way).
    const ownMeta = runningMeta({
      currentStage: "review",
      autoJob: { jobId: "other-job-233", jobPath: "j.yaml", docIndex: 0, totalDocs: 1 },
    });
    const h2 = makeRunningCtx(ownMeta, [undefined]);
    await cmd().execute({}, h2.ctx as never);
    expect(h2.selects.length).toBe(1);
    expect(h2.selects[0]!.options[0]).toContain("Continue current stage");
    expect(h2.updates.length).toBe(0);
  });

  it("6. design-review + stalled ⇒ restorable: restore row present, default still Continue", async () => {
    const meta = runningMeta({ currentStage: "design-review" }); // no domain ⇒ no coordinator
    const h = makeRunningCtx(meta, [undefined]);

    await cmd().execute({}, h.ctx as never);

    expect(h.selects.length).toBe(1);
    const options = h.selects[0]!.options;
    expect(options[0]).toContain("Continue current stage");
    expect(options.some((o) => o.startsWith("Restore interrupted stage"))).toBe(true);
    expect(h.updates.length).toBe(0);
  });
});
