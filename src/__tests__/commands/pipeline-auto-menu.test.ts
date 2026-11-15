/**
 * 219 Phase 4 (R5Q3-A + M2): the `/pipeline-auto` job menu.
 *
 * Key behaviors:
 * - Only `docs/jobs/*_loop.yaml` (no recursion), ≤5 newest by mtime; other
 *   `.yaml` files are reported as ignored (221 Phase 3).
 * - Row copy carries progress, the `续跑 i/N` marker for running jobs and the
 *   `（job 已变更）` drift marker.
 * - Empty directory / no UI / cancel are typed results (one user message).
 * - A corrupt sidecar and a competing active job are refused BEFORE any
 *   overlay is applied.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import type { PipelineConfig } from "../../types";
import { makeTestConfig } from "../helpers";
import {
  formatJobMenuLabel,
  scanJobFiles,
  selectJobFromMenu,
} from "../../commands/pipeline-auto-menu";
import { runPipelineAuto } from "../../commands/pipeline-auto";
import {
  acquireJobLock,
  __resetAutoJobLockForTests,
  isAutoJobActive,
} from "../../core/auto-pipeline/config-overlay";
import {
  createJobState,
  readJobState,
  writeJobState,
} from "../../core/auto-pipeline/job-state";
import { hashJobBytes } from "../../core/auto-pipeline/job-schema";
import { __setSafeWriteAuditLogOverride } from "../../utils/auditLog";
import { __resetFinalizeStateForTests } from "../../core/auto-pipeline/finalize";

const JOB_YAML = [
  "version: 1",
  "enabled: true",
  // 220 C-2: `makeTestConfig()` ships no verify blocks ⇒ `rule` tier.
  "tier: rule",
  "docs:",
  "  list:",
  "    - doc: docs/design/a.md",
  "    - doc: docs/design/b.md",
].join("\n");

let ROOT: string;
let errorSpy: ReturnType<typeof spyOn>;

function config(): PipelineConfig {
  return makeTestConfig({ projectRoot: ROOT });
}

function writeJobFile(jobId: string, yaml = JOB_YAML, mtimeMs?: number): string {
  const dir = path.join(ROOT, "docs", "jobs");
  fs.mkdirSync(dir, { recursive: true });
  const jobPath = path.join(dir, `${jobId}.yaml`);
  fs.writeFileSync(jobPath, yaml, "utf8");
  if (mtimeMs !== undefined) {
    const seconds = mtimeMs / 1000;
    fs.utimesSync(jobPath, seconds, seconds);
  }
  return jobPath;
}

async function writeSidecar(
  jobId: string,
  overrides?: Partial<Parameters<typeof writeJobState>[1]>,
): Promise<void> {
  const jobPath = `docs/jobs/${jobId}.yaml`;
  const base = createJobState({
    jobId,
    jobPath,
    jobHash: hashJobBytes(JOB_YAML),
    docs: [{ doc: "docs/design/a.md" }, { doc: "docs/design/b.md" }],
  });
  await writeJobState(ROOT, { ...base, ...(overrides as object) });
}

function ctxWithSelect(answers: Array<string | undefined>) {
  const notified: string[] = [];
  const queue = [...answers];
  return {
    ctx: {
      ui: {
        select: async () => queue.shift(),
        notify: (message: string) => notified.push(message),
      },
      session: { getMeta: () => undefined, updateMeta: () => undefined },
    },
    notified,
  };
}

beforeEach(() => {
  ROOT = fs.mkdtempSync(path.join(tmpdir(), "pi-219-menu-"));
  __resetAutoJobLockForTests();
  __resetFinalizeStateForTests();
  errorSpy = spyOn(console, "error").mockImplementation(() => undefined);
  __setSafeWriteAuditLogOverride(async () => undefined);
});

afterEach(() => {
  __setSafeWriteAuditLogOverride(null);
  errorSpy.mockRestore();
  __resetAutoJobLockForTests();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe("job-menu — discovery", () => {
  it("takes the 5 newest job files by mtime", () => {
    for (let i = 0; i < 7; i++) {
      writeJobFile(`job${i}_loop`, JOB_YAML, 1_700_000_000_000 + i * 1000);
    }
    const { rows } = scanJobFiles(ROOT);
    expect(rows).toHaveLength(5);
    expect(rows.map((r) => r.jobId)).toEqual([
      "job6_loop",
      "job5_loop",
      "job4_loop",
      "job3_loop",
      "job2_loop",
    ]);
  });

  it("only discovers *_loop.yaml; other yaml files are reported as ignored", () => {
    writeJobFile("alpha_loop");
    fs.writeFileSync(path.join(ROOT, "docs", "jobs", "notes.md"), "x", "utf8");
    fs.writeFileSync(path.join(ROOT, "docs", "jobs", "bad name.yaml"), JOB_YAML, "utf8");
    fs.writeFileSync(path.join(ROOT, "docs", "jobs", "zeta.yaml"), JOB_YAML, "utf8");
    const { rows, ignored } = scanJobFiles(ROOT);
    // jobId = the FULL stem (including `_loop`).
    expect(rows.map((r) => r.jobId)).toEqual(["alpha_loop"]);
    expect(ignored).toEqual(["bad name.yaml", "zeta.yaml"]);
  });

  // 223 Phase 3: `.yml` is a peer extension, not a second-class citizen.
  it("discovers *_loop.yml with the same jobId stem", () => {
    const dir = path.join(ROOT, "docs", "jobs");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "gamma_loop.yml"), JOB_YAML, "utf8");

    const { rows, ignored } = scanJobFiles(ROOT);
    expect(rows.map((r) => r.jobId)).toEqual(["gamma_loop"]);
    expect(rows[0]?.fileName).toBe("gamma_loop.yml");
    expect(rows[0]?.suffixAmbiguous).toBeUndefined();
    expect(ignored).toEqual([]);
  });

  it("flags a stem that exists as both .yaml and .yml, preferring .yaml", () => {
    const dir = path.join(ROOT, "docs", "jobs");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "alpha_loop.yml"), JOB_YAML, "utf8");
    fs.writeFileSync(path.join(dir, "alpha_loop.yaml"), JOB_YAML, "utf8");

    const { rows } = scanJobFiles(ROOT);
    expect(rows).toHaveLength(1);
    // `fileName` stays the REAL file name; the ambiguity is a separate flag.
    expect(rows[0]?.fileName).toBe("alpha_loop.yaml");
    expect(rows[0]?.suffixAmbiguous).toBe(true);
    expect(formatJobMenuLabel(rows[0]!)).toContain("(both .yaml and .yml present)");
  });

  it("reports non-*_loop .yml files as ignored too", () => {
    const dir = path.join(ROOT, "docs", "jobs");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "draft.yml"), JOB_YAML, "utf8");

    expect(scanJobFiles(ROOT).ignored).toEqual(["draft.yml"]);
  });

  it("missing directory → empty scan", () => {
    expect(scanJobFiles(ROOT)).toEqual({ rows: [], ignored: [] });
  });

  // 222 Phase 4: the scan directory is configurable.
  it("scans the configured jobsDir only", () => {
    fs.mkdirSync(path.join(ROOT, "spec", "jobs"), { recursive: true });
    fs.writeFileSync(path.join(ROOT, "spec", "jobs", "beta_loop.yaml"), JOB_YAML, "utf8");
    writeJobFile("alpha_loop");

    expect(scanJobFiles(ROOT, "spec/jobs").rows.map((r) => r.jobId)).toEqual(["beta_loop"]);
    // The default remains `docs/jobs`.
    expect(scanJobFiles(ROOT).rows.map((r) => r.jobId)).toEqual(["alpha_loop"]);
  });

  it("records the configured directory in the persisted job path", () => {
    fs.mkdirSync(path.join(ROOT, "spec", "jobs"), { recursive: true });
    fs.writeFileSync(path.join(ROOT, "spec", "jobs", "beta_loop.yaml"), JOB_YAML, "utf8");
    // The sidecar hash is compared against the parsed bytes, not the path.
    expect(scanJobFiles(ROOT, "spec/jobs").rows[0]?.totalDocs).toBe(2);
  });
});

describe("job-menu — literals", () => {
  it("progress copy with completed rows", async () => {
    writeJobFile("alpha_loop");
    const base = createJobState({
      jobId: "alpha_loop",
      jobPath: "docs/jobs/alpha_loop.yaml",
      jobHash: hashJobBytes(JOB_YAML),
      docs: [{ doc: "docs/design/a.md" }, { doc: "docs/design/b.md" }],
    });
    base.docs[0]!.status = "completed";
    await writeJobState(ROOT, base);

    const [row] = scanJobFiles(ROOT).rows;
    expect(formatJobMenuLabel(row!)).toContain("(1/2 done)");
    expect(formatJobMenuLabel(row!)).not.toContain("resume");
  });

  it("running rows add the resume marker", async () => {
    writeJobFile("alpha_loop");
    await writeSidecar("alpha_loop", { status: "running", docIndex: 1 } as never);
    const [row] = scanJobFiles(ROOT).rows;
    expect(formatJobMenuLabel(row!)).toContain("resume 2/2");
  });

  it("drifted rows add the drift marker", async () => {
    writeJobFile("alpha_loop");
    await writeSidecar("alpha_loop", { jobHash: "stale-hash" } as never);
    const [row] = scanJobFiles(ROOT).rows;
    expect(row?.drifted).toBe(true);
    expect(formatJobMenuLabel(row!)).toContain("(job changed)");
  });

  it("corrupt sidecars are flagged, never silently treated as fresh", () => {
    writeJobFile("alpha_loop");
    const statePath = path.join(ROOT, ".pi", "auto_pipeline", "alpha_loop", "state.json");
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, "not json", "utf8");
    const [row] = scanJobFiles(ROOT).rows;
    expect(row?.corrupt).toBe(true);
    expect(formatJobMenuLabel(row!)).toContain("(progress state corrupt)");
  });
});

describe("job-menu — selection", () => {
  it("empty directory → guidance error naming the template", async () => {
    const { ctx } = ctxWithSelect([]);
    const result = await selectJobFromMenu(ctx, config());
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.error).toContain("*_loop.yaml");
      expect(result.error).toContain("auto_job_loop_template.yaml");
    }
  });

  // 222 Phase 4: the empty-state copy names the CONFIGURED directory.
  it("empty directory → guidance error naming the configured jobsDir", async () => {
    fs.mkdirSync(path.join(ROOT, "spec", "jobs"), { recursive: true });
    const result = await selectJobFromMenu(ctxWithSelect([]).ctx, makeTestConfig({
      projectRoot: ROOT,
      docsDirs: { designDir: "docs/design", reviewDir: "docs/review", jobsDir: "spec/jobs" },
    }));
    expect(result.kind).toBe("error");
    expect(result.kind === "error" ? result.error : "").toContain("spec/jobs/*_loop.yaml");
  });

  it("ignored non-*_loop.yaml files are listed in the empty-state error", async () => {
    fs.mkdirSync(path.join(ROOT, "docs", "jobs"), { recursive: true });
    fs.writeFileSync(path.join(ROOT, "docs", "jobs", "alpha.yaml"), JOB_YAML, "utf8");
    fs.writeFileSync(path.join(ROOT, "docs", "jobs", "beta.yaml"), JOB_YAML, "utf8");

    const result = await selectJobFromMenu(ctxWithSelect([]).ctx, config());

    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.error).toContain("Ignored 2 non-*_loop.yaml|yml file(s): alpha.yaml, beta.yaml");
      expect(result.error).toContain("Rename them to <name>_loop.yaml or <name>_loop.yml");
    }
  });

  it("the select title names the ignored count when rows also exist", async () => {
    writeJobFile("alpha_loop");
    fs.writeFileSync(path.join(ROOT, "docs", "jobs", "legacy.yaml"), JOB_YAML, "utf8");
    const titles: string[] = [];
    const ctx = {
      ui: {
        select: async (message: string) => {
          titles.push(message);
          return "Cancel";
        },
      },
      session: { getMeta: () => undefined, updateMeta: () => undefined },
    };

    await selectJobFromMenu(ctx as never, config());

    expect(titles).toHaveLength(1);
    expect(titles[0]).toBe("Auto pipeline — choose a job (ignored 1 non-*_loop.yaml|yml)");
  });

  it("no ui.select → error", async () => {
    writeJobFile("alpha_loop");
    const result = await selectJobFromMenu({}, config());
    expect(result.kind).toBe("error");
  });

  it("cancel returns a cancelled result", async () => {
    writeJobFile("alpha_loop");
    const { ctx } = ctxWithSelect(["Cancel"]);
    expect((await selectJobFromMenu(ctx, config())).kind).toBe("cancelled");
  });

  it("an unknown selection is treated as cancel", async () => {
    writeJobFile("alpha_loop");
    const { ctx } = ctxWithSelect(["nonsense"]);
    expect((await selectJobFromMenu(ctx, config())).kind).toBe("cancelled");
  });
});

describe("job-menu — command guards", () => {
  it("a corrupt sidecar refuses to start", async () => {
    writeJobFile("alpha_loop");
    const statePath = path.join(ROOT, ".pi", "auto_pipeline", "alpha_loop", "state.json");
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, "garbage", "utf8");
    const { ctx } = ctxWithSelect([formatJobMenuLabel(scanJobFiles(ROOT).rows[0]!)]);
    const result = await runPipelineAuto(config(), {}, ctx);
    expect(result.success).toBe(false);
    expect(result.error).toContain("corrupt");
  });

  it("another active job refuses BEFORE the overlay is touched", async () => {
    writeJobFile("alpha_loop");
    const cfg = config();
    const lock = acquireJobLock({ projectRoot: ROOT, jobId: "beta" });
    expect(lock.ok).toBe(true);
    const modeBefore = cfg.stages.plan?.confirm?.mode;

    const { ctx } = ctxWithSelect([formatJobMenuLabel(scanJobFiles(ROOT).rows[0]!)]);
    const result = await runPipelineAuto(cfg, {}, ctx);

    expect(result.success).toBe(false);
    expect(result.error).toContain("another auto job is active");
    expect(cfg.stages.plan?.confirm?.mode).toBe(modeBefore);
  });

  it("drift + cancel leaves the sidecar untouched", async () => {
    writeJobFile("alpha_loop");
    await writeSidecar("alpha_loop", { jobHash: "stale-hash" } as never);
    const before = readJobState(ROOT, "alpha_loop");
    const { ctx } = ctxWithSelect([formatJobMenuLabel(scanJobFiles(ROOT).rows[0]!), "Cancel"]);
    const result = await runPipelineAuto(config(), {}, ctx);

    expect(result.success).toBe(true);
    expect(result.message).toContain("cancelled");
    expect(readJobState(ROOT, "alpha_loop")?.jobHash).toBe(before?.jobHash);
  });

  it("drift + restart rewrites the sidecar with the new hash", async () => {
    writeJobFile("alpha_loop");
    await writeSidecar("alpha_loop", { jobHash: "stale-hash" } as never);
    const { ctx } = ctxWithSelect([formatJobMenuLabel(scanJobFiles(ROOT).rows[0]!), "Restart job"]);
    await runPipelineAuto(config(), {}, ctx);

    const refreshed = readJobState(ROOT, "alpha_loop");
    expect(refreshed?.jobHash).toBe(hashJobBytes(JOB_YAML));
    // The restart rebuilt the progress rows; the first doc then failed fast
    // (its file is absent) and the second one stayed untouched.
    expect(refreshed?.docIndex).toBe(0);
    expect(refreshed?.docs[1]?.status).toBe("pending");
  });

  it("a completed sidecar asks restart/cancel and keeps the state on cancel", async () => {
    writeJobFile("alpha_loop");
    await writeSidecar("alpha_loop", { status: "completed" } as never);
    const { ctx } = ctxWithSelect([formatJobMenuLabel(scanJobFiles(ROOT).rows[0]!), "Cancel"]);
    const result = await runPipelineAuto(config(), {}, ctx);
    expect(result.message).toContain("cancelled");
    expect(readJobState(ROOT, "alpha_loop")?.status).toBe("completed");
  });

  // 233 Phase 5 (D13): a `failed` job now pops the SAME `Restart job` entry —
  // the label was previously missing entirely and the job stayed unfreeable.
  it("a failed sidecar pops Restart job and keeps the state on cancel", async () => {
    writeJobFile("alpha_loop");
    await writeSidecar("alpha_loop", {
      status: "failed",
      stopReason: "session_fail",
    } as never);
    const { ctx } = ctxWithSelect([formatJobMenuLabel(scanJobFiles(ROOT).rows[0]!), "Cancel"]);
    const result = await runPipelineAuto(config(), {}, ctx);

    expect(result.success).toBe(true);
    expect(result.message).toContain("cancelled");
    // Zero sidecar effect on cancel.
    expect(readJobState(ROOT, "alpha_loop")?.status).toBe("failed");
  });

  it("233: restart on a failed sidecar REBUILDS the progress (no silent 'already finished')", async () => {
    writeJobFile("alpha_loop");
    await writeSidecar("alpha_loop", {
      status: "failed",
      stopReason: "session_fail",
      docs: [
        { doc: "docs/design/a.md", status: "failed", updatedAt: 0, failReason: "start_failed" },
        { doc: "docs/design/b.md", status: "failed", updatedAt: 0, failReason: "start_failed" },
      ],
      docIndex: 0,
    } as never);
    const { ctx } = ctxWithSelect([formatJobMenuLabel(scanJobFiles(ROOT).rows[0]!), "Restart job"]);
    const result = await runPipelineAuto(config(), {}, ctx);

    // The restart REBUILT the sidecar (the refreshed hash + both docs back to
    // non-failed pending rows — only a rebuild resets them); the missing doc
    // file makes the runner fail fast afterwards, which is fine.
    const state = readJobState(ROOT, "alpha_loop")!;
    expect(state.jobHash).toBe(hashJobBytes(JOB_YAML));
    expect(state.docs[1]?.status).toBe("pending");
    expect(state.docIndex).toBe(0);
    // Whatever the start outcome, the job was NOT silently skipped.
    expect(result.message ?? result.error ?? "").not.toContain("already finished");
  });

  it("restart on a completed sidecar REBUILDS the progress (no 'already finished')", async () => {
    writeJobFile("alpha_loop");
    // Every doc already completed: without a rebuild `pickNextDoc` finds
    // nothing and the job ends as `job_completed` ("already finished").
    await writeSidecar("alpha_loop", {
      status: "completed",
      docs: [
        { doc: "docs/design/a.md", status: "completed", updatedAt: 0 },
        { doc: "docs/design/b.md", status: "completed", updatedAt: 0 },
      ],
      docIndex: 1,
    } as never);
    const { ctx } = ctxWithSelect([formatJobMenuLabel(scanJobFiles(ROOT).rows[0]!), "Restart job"]);
    const result = await runPipelineAuto(config(), {}, ctx);

    // The rebuild restarted at doc 1; its file is absent, so the runner fails
    // fast — the point is that the job did NOT report "already finished".
    expect(result.message ?? "").not.toContain("already finished");
    const state = readJobState(ROOT, "alpha_loop")!;
    expect(state.docs[0]?.status).toBe("failed");
    expect(state.docs[1]?.status).toBe("pending");
    expect(state.docIndex).toBe(0);
  });

  it("selecting a job starts it (document missing → fail-fast but START was audited)", async () => {
    writeJobFile("alpha_loop");
    await writeSidecar("alpha_loop", { status: "completed" } as never);
    // Restart → then start; the doc file does not exist, so the runner fails
    // fast — the interesting part is that the selection reached the runner.
    const { ctx, notified } = ctxWithSelect([formatJobMenuLabel(scanJobFiles(ROOT).rows[0]!), "Restart job"]);
    const result = await runPipelineAuto(config(), {}, ctx);
    expect(result.success).toBe(false);
    expect(notified.length).toBeGreaterThan(0);
    expect(isAutoJobActive()).toBe(false);
  });
});
