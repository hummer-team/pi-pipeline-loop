/**
 * 233 Phase 6: the TWO-STAGE refusal chain, end to end (the "never stuck"
 * proof, plan §Phase 6 走查表 steps 0–5):
 *
 *   /pipeline-resume refuses a dead run (step 1)
 *     → /pipeline-auto "Restart job" refuses a necessarily-frozen rebuild
 *       (step 2)
 *     → raising `designReview.maxRounds` re-arms `Restart job` through the
 *       `job_hash_drift` menu (steps 3–4)
 *     → the rebuilt job starts with the disk-floor budget stamp (step 5).
 *
 * Fixtures reuse the auto-harness conventions (deployed template agents,
 * `createSessionStub`-shaped sessions, one requirement/plan/report现场).
 * NOT covered: real TUI interactions, real subagent spawn, 30s/rollover audit
 * files.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import * as fsSync from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { runPipelineAuto } from "../../commands/pipeline-auto";
import { scanJobFiles, formatJobMenuLabel } from "../../commands/pipeline-auto-menu";
import { createPipelineResumeCommand } from "../../commands/pipeline-resume";
import { deployHarnessAgents } from "../auto-pipeline/auto-harness";
import { resolvePipelineConfig } from "../../core/json-config-loader";
import type { PipelineJsonConfig } from "../../types";
import { readRunMeta } from "../../core/resume/run-lookup";
import { readJobState, createJobState, writeJobState } from "../../core/auto-pipeline/job-state";
import { hashJobBytes } from "../../core/auto-pipeline/job-schema";
import {
  __setSafeWriteAuditLogOverride,
  initAuditLog,
  __resetAuditDirPath,
  setAuditPipelineContext,
} from "../../utils/auditLog";
import { __resetAutoJobLockForTests } from "../../core/auto-pipeline/config-overlay";
import { __resetFinalizeStateForTests } from "../../core/auto-pipeline/finalize";
import { clearAllDecisionTimers } from "../../core/flow-state";
import { auditLogFileFor, makeTestConfig } from "../helpers";
import { getFlowState } from "../../core/flow-state";
import type { PipelineConfig, SessionMeta } from "../../types";

const DOC = "docs/design/18_Feat.md";
const REQ_BASE = "18_Feat";
const POINTER_ID = "dlegu5";
const JOB_ID = "alpha_loop";

let ROOT: string;
let config: PipelineConfig;
let audits: Array<{ event: string; message?: Record<string, unknown> }>;
let errorSpy: ReturnType<typeof spyOn>;

function jobYaml(maxRounds: number): string {
  return [
    "version: 1",
    "enabled: true",
    "tier: rule",
    "docs:",
    "  list:",
    `    - doc: ${DOC}`,
    "      startStage: clarify",
    "designReview:",
    `  maxRounds: ${maxRounds}`,
    "chain:",
    "  newSession: false",
  ].join("\n");
}

async function buildScene(maxRounds: number): Promise<string> {
  // Requirement + plan + five on-disk review reports (the disk floor).
  const docsDir = path.join(ROOT, "docs", "design");
  await fsp.mkdir(docsDir, { recursive: true });
  await fsp.writeFile(path.join(docsDir, `${REQ_BASE}.md`), `# ${REQ_BASE}\n`, "utf-8");
  await fsp.writeFile(path.join(docsDir, `${REQ_BASE}_Plan.md`), "# plan\n", "utf-8");
  for (const n of [1, 2, 3, 4, 5]) {
    await fsp.writeFile(
      path.join(docsDir, `Design_Review_${n}_${REQ_BASE}_Design.md`),
      "# report\n",
      "utf-8",
    );
  }
  // The interrupted run's disk meta: terminal stage recorded as RUNNING.
  const runDir = path.join(ROOT, ".pi", "audit", POINTER_ID);
  await fsp.mkdir(runDir, { recursive: true });
  await fsp.writeFile(
    path.join(runDir, "meta.json"),
    JSON.stringify({
      pipelineId: POINTER_ID,
      currentStage: "completed",
      flowState: "running",
      requirementDoc: DOC,
      loopCount: 0,
      maxLoops: 3,
    } satisfies Partial<SessionMeta>),
    "utf-8",
  );
  // Agent fixtures (the runner's dispatch preflight resolves @mentions there).
  deployHarnessAgents({ root: ROOT });
  const yaml = jobYaml(maxRounds);
  const jobPath = path.join(ROOT, "docs", "jobs", `${JOB_ID}.yaml`);
  await fsp.mkdir(path.dirname(jobPath), { recursive: true });
  await fsp.writeFile(jobPath, yaml, "utf-8");
  // Sidecar: FAILED job, doc 0 failed with the pointer, finalizeKey stamped.
  const base = createJobState({
    jobId: JOB_ID,
    jobPath: `docs/jobs/${JOB_ID}.yaml`,
    jobHash: hashJobBytes(yaml),
    docs: [{ doc: DOC }],
  });
  await writeJobState(ROOT, {
    ...base,
    status: "failed",
    stopReason: "session_fail",
    docs: [
      {
        ...base.docs[0]!,
        status: "failed",
        failReason: "session_quit",
        pipelineId: POINTER_ID,
        lastStage: "review",
        finalizeKey: `${JOB_ID}:0:failed`,
      },
    ],
    counters: { ...base.counters, designReviewRounds: {} },
  });
  // Config: the shipped template, verify blocks stripped (transaction scope).
  const template = JSON.parse(
    fsSync.readFileSync(
      path.resolve(__dirname, "..", "..", "..", "src", "template", "pipeline_loop.json"),
      "utf8",
    ),
  ) as PipelineJsonConfig;
  const json: PipelineJsonConfig = { ...structuredClone(template), projectRoot: ROOT };
  const jsonPath = path.join(ROOT, ".pi", "pipeline_loop.json");
  await fsp.mkdir(path.dirname(jsonPath), { recursive: true });
  await fsp.writeFile(jsonPath, JSON.stringify(json, null, 2), "utf-8");
  const resolved = resolvePipelineConfig(json);
  for (const stageConfig of Object.values(resolved.stages)) {
    if (stageConfig) delete (stageConfig as { verify?: unknown }).verify;
  }
  config = { ...resolved, configSourcePath: jsonPath } as PipelineConfig;
  return jobPath;
}

/** The `/pipeline-resume` ctx: the session view IS the disk run's meta. */
function resumeCtx(diskMeta: SessionMeta) {
  const updates: Array<Partial<SessionMeta>> = [];
  const notifications: string[] = [];
  const ctx = {
    session: {
      getMeta: (): SessionMeta => diskMeta,
      updateMeta: (patch: Partial<SessionMeta>): SessionMeta => {
        updates.push({ ...patch });
        Object.assign(diskMeta, patch);
        return diskMeta;
      },
    },
    ui: {
      notify: (msg: string) => {
        notifications.push(msg);
      },
      setStatus: () => {},
      select: async () => undefined,
    },
    _ctx: { sessionManager: { getSessionFile: () => "owner-session-file", getHeader: () => undefined } },
  };
  return { ctx, updates, notifications };
}

/** The `/pipeline-auto` ctx: menu answers + a live session view. */
function autoCtx(answers: Array<string | undefined>) {
  const queue = [...answers];
  const selects: Array<{ title: string; options: string[] }> = [];
  const notified: string[] = [];
  let meta: SessionMeta | undefined;
  const ctx = {
    session: {
      getMeta: () => meta,
      updateMeta: (patch: Partial<SessionMeta>) => {
        meta = { ...(meta ?? ({} as SessionMeta)), ...patch } as SessionMeta;
        return meta;
      },
      updateMetaVerified: (patch: Partial<SessionMeta>) => {
        meta = { ...(meta ?? ({} as SessionMeta)), ...patch } as SessionMeta;
        return { status: "persisted", meta } as never;
      },
    },
    ui: {
      notify: (message: string) => {
        notified.push(message);
      },
      select: async (title: string, options: string[]) => {
        selects.push({ title, options: [...options] });
        return queue.shift();
      },
    },
    pi: { sendUserMessage: () => {} },
  };
  return { ctx, selects, notified, meta: () => meta };
}

beforeEach(async () => {
  ROOT = fsSync.mkdtempSync(path.join(os.tmpdir(), "pi-233-chain-"));
  audits = [];
  __resetAutoJobLockForTests();
  __resetFinalizeStateForTests();
  config = makeTestConfig({ projectRoot: ROOT });
  await initAuditLog(config);
  errorSpy = spyOn(console, "error").mockImplementation(() => undefined);
  __setSafeWriteAuditLogOverride(async (event, message) => {
    audits.push({ event, message: (message ?? {}) as Record<string, unknown> });
  });
});

afterEach(async () => {
  __setSafeWriteAuditLogOverride(null);
  errorSpy.mockRestore();
  __resetAuditDirPath();
  setAuditPipelineContext(null);
  clearAllDecisionTimers();
  __resetAutoJobLockForTests();
  __resetFinalizeStateForTests();
  await fsp.rm(ROOT, { recursive: true, force: true });
});

function countAudits(event: string, match?: (m: Record<string, unknown>) => boolean): number {
  return audits.filter((a) => a.event === event && (!match || match(a.message ?? {}))).length;
}

describe("233 Phase 6 — the refusal-then-config chain", () => {
  it("walkthrough steps 0–5: refuse → refuse → raise maxRounds → rebuild → disk-floor stamp", async () => {
    // ── Step 0: the scene is readable and the derived start is clarify ──
    const jobPath = await buildScene(3);
    const state0 = readJobState(ROOT, JOB_ID)!;
    expect(state0.status).toBe("failed");
    expect(state0.docs[0]!.status).toBe("failed");
    expect(readRunMeta(config, POINTER_ID).meta?.currentStage).toBe("completed");
    // 派生起点 = clarify（预检的可达性前提成立）。
    const facts = (await import("../../core/auto-pipeline/restart-preflight"))
      .collectRestartPreflightFacts;
    const { parseAutoJob } = await import("../../core/auto-pipeline/job-schema");
    const parsedJob = parseAutoJob(jobYaml(3), jobPath);
    if (!parsedJob.ok) {
      throw new Error(`job yaml failed to parse: ${parsedJob.errors.join("; ")}`);
    }
    const preflightFacts = await facts(config, parsedJob.job, jobYaml(3), state0.docs);
    expect(preflightFacts.derivedStartStage).toBe("clarify");
    expect(preflightFacts.derivedConsumedRounds).toBe(5);

    // ── Step 1: /pipeline-resume refuses the dead run (the disk meta IS the
    // session view) ──
    const diskMeta = JSON.parse(
      await fsp.readFile(
        path.join(ROOT, ".pi", "audit", POINTER_ID, "meta.json"),
        "utf-8",
      ),
    ) as SessionMeta;
    const r = resumeCtx(diskMeta);
    const resumeResult = (await createPipelineResumeCommand(config).execute(
      {},
      r.ctx as never,
    )) as { message: string };

    expect(resumeResult.message).toContain("cannot be resumed");
    expect(resumeResult.message).toContain("stage_not_resumable");
    expect(resumeResult.message).toContain("Restart job");
    expect(resumeResult.message).toContain("/pipeline-start");
    // No running-skeleton copy for a dead run.
    expect(resumeResult.message).not.toContain("Continue current stage");
    // Zero writes, no resume audit, exactly one refusal audit.
    expect(r.updates.length).toBe(0);
    expect(countAudits("pipeline_resumed")).toBe(0);
    const failedRows = await (async () => {
      try {
        const text = await fsp.readFile(
          auditLogFileFor(path.join(ROOT, ".pi", "audit"), POINTER_ID),
          "utf-8",
        );
        return text.split("\n").filter((l) => l.includes("pipeline_resume_failed"));
      } catch {
        return [];
      }
    })();
    expect(failedRows.length).toBe(1);
    expect(failedRows[0]).toContain("stage_not_resumable");
    expect(failedRows[0]).not.toContain('Pipeline is running at "completed"');

    // ── Step 2: /pipeline-auto → Restart job ⇒ the preflight refuses ──
    const a1 = autoCtx([formatJobMenuLabel(scanJobFiles(ROOT).rows[0]!), "Restart job"]);
    const beforeBytes = await fsp.readFile(
      path.join(ROOT, ".pi", "auto_pipeline", JOB_ID, "state.json"),
    );
    const autoResult1 = await runPipelineAuto(config, {}, a1.ctx as never);

    expect(autoResult1.success).toBe(false);
    expect(String(autoResult1.error)).toContain("Restart refused");
    expect(countAudits("auto_job_restart_blocked_budget")).toBe(1);
    // sidecar untouched: status / finalizeKey / doc status all intact.
    const afterStep2 = readJobState(ROOT, JOB_ID)!;
    expect(afterStep2.status).toBe("failed");
    expect(afterStep2.docs[0]!.finalizeKey).toBe(`${JOB_ID}:0:failed`);
    expect(afterStep2.docs[0]!.status).toBe("failed");
    expect(
      await fsp.readFile(path.join(ROOT, ".pi", "auto_pipeline", JOB_ID, "state.json")),
    ).toEqual(beforeBytes);
    // No new pipeline was started (only the pointer run's dir exists).
    const auditDirs = fsSync
      .readdirSync(path.join(ROOT, ".pi", "audit"), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
    expect(auditDirs).toEqual([POINTER_ID]);

    // ── Step 3: raise designReview.maxRounds ⇒ job_hash_drift re-arms the menu ──
    await fsp.writeFile(jobPath, jobYaml(6), "utf-8");
    const a2 = autoCtx([formatJobMenuLabel(scanJobFiles(ROOT).rows[0]!), "Cancel"]);
    await runPipelineAuto(config, {}, a2.ctx as never);
    expect(
      countAudits("pipeline_auto_decision", (m) => m.gate === "job_hash_drift"),
    ).toBe(1);
    // The drift menu still offers Restart job (three branches).
    expect(a2.selects.length).toBe(2);
    expect(a2.selects[1]!.options).toContain("Restart job");

    // ── Step 4: Restart job AGAIN ⇒ the preflight passes and rebuilds ──
    const blockedBefore = countAudits("auto_job_restart_blocked_budget");
    const a3 = autoCtx([formatJobMenuLabel(scanJobFiles(ROOT).rows[0]!), "Restart job"]);
    const autoResult2 = await runPipelineAuto(config, {}, a3.ctx as never);

    expect(countAudits("auto_job_restart_blocked_budget")).toBe(blockedBefore);
    const rebuilt = readJobState(ROOT, JOB_ID)!;
    expect(rebuilt.jobHash).toBe(hashJobBytes(jobYaml(6)));
    expect(rebuilt.status).toBe("running");
    expect(rebuilt.docs[0]!.finalizeKey).toBeUndefined();
    expect(rebuilt.counters.designReviewRounds).toEqual({});
    // The rebuild reset the docs to pending; the chained start then advanced
    // doc 0 to running under a NEW pipelineId (the old pointer is gone).
    expect(rebuilt.docs[0]!.status).toBe("running");
    expect(rebuilt.docs[0]!.pipelineId).toBeDefined();
    expect(rebuilt.docs[0]!.pipelineId).not.toBe(POINTER_ID);

    // ── Step 5 (closing snapshot): the doc start stamps the DISK-FLOOR
    // budget with the SAME commit, and the raised budget keeps the entry
    // passable at runtime ──
    expect(a3.meta()?.autoJob?.designReviewRounds).toBe(5);
    expect(a3.meta()?.autoJob?.designReviewMaxRounds).toBe(6);
    expect(getFlowState(a3.meta()!)).toBe("running");
  });
});
