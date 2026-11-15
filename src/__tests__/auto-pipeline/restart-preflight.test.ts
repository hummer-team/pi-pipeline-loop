/**
 * 233 Phase 5 (D13/D14/R-4.1/R-4.3): the restart budget preflight.
 *
 * Cases 1–8 exercise the pure verdict + the REAL fact collection; case 9
 * drives the DRIFT entry through the command (blocked ⇒ honest
 * `{success:false}`, sidecar byte-identical, one audit row) plus its two
 * contrasts (cancel ⇒ "cancelled"; rebuild failure ⇒ `{success:false}` that is
 * neither "cancelled" nor the preflight copy, zero blocked-budget audits).
 *
 * NOT covered: the full `startAutoJob` restart flow (Phase 6 integration).
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { runPipelineAuto } from "../../commands/pipeline-auto";
import { scanJobFiles, formatJobMenuLabel } from "../../commands/pipeline-auto-menu";
import {
  collectRestartPreflightFacts,
  evaluateRestartPreflight,
  describeRestartBlock,
  type RestartPreflightFacts,
} from "../../core/auto-pipeline/restart-preflight";
import { isDesignReviewStageEnabled } from "../../core/design-review/authorization";
import { makeTestConfig } from "../helpers";
import type { PipelineConfig } from "../../types";
import { __setSafeWriteAuditLogOverride } from "../../utils/auditLog";
import { __resetAutoJobLockForTests } from "../../core/auto-pipeline/config-overlay";
import { __resetFinalizeStateForTests } from "../../core/auto-pipeline/finalize";
import { readJobState, createJobState, writeJobState } from "../../core/auto-pipeline/job-state";
import { hashJobBytes, parseAutoJob, type AutoJobConfig } from "../../core/auto-pipeline/job-schema";

let ROOT: string;
let config: PipelineConfig;
let audits: Array<{ event: string; message?: Record<string, unknown> }>;
let errorSpy: ReturnType<typeof spyOn>;

const DOC_A = "docs/design/a.md";
const DOC_B = "docs/design/b.md";
const JOB_YAML = [
  "version: 1",
  "enabled: true",
  "tier: rule",
  "docs:",
  "  list:",
  `    - doc: ${DOC_A}`,
  `    - doc: ${DOC_B}`,
].join("\n");

function writeReports(dirRel: string, reqBase: string, rounds: number[]): void {
  const abs = path.join(ROOT, dirRel);
  fs.mkdirSync(abs, { recursive: true });
  for (const n of rounds) {
    fs.writeFileSync(path.join(abs, `Design_Review_${n}_${reqBase}_Design.md`), "# r\n", "utf8");
  }
}

const baseFacts: RestartPreflightFacts = {
  derivedStartStage: "clarify",
  designReviewBranchEnabled: true,
  derivedConsumedRounds: 5,
  maxRounds: 3,
  firstDoc: DOC_A,
};

beforeEach(() => {
  ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "pi-233-preflight-"));
  config = makeTestConfig({ projectRoot: ROOT });
  audits = [];
  __resetAutoJobLockForTests();
  __resetFinalizeStateForTests();
  errorSpy = spyOn(console, "error").mockImplementation(() => undefined);
  __setSafeWriteAuditLogOverride(async (event, message) => {
    audits.push({ event, message: message as Record<string, unknown> | undefined });
  });
});

afterEach(() => {
  __setSafeWriteAuditLogOverride(null);
  errorSpy.mockRestore();
  __resetAutoJobLockForTests();
  __resetFinalizeStateForTests();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe("evaluateRestartPreflight — the pure verdict", () => {
  it("1. clarify + branch enabled + derived 5 / max 3 ⇒ blocked with facts, exits, and the R-4.3 scoping", () => {
    const verdict = evaluateRestartPreflight(baseFacts);
    expect(verdict.blocked).toBe(true);
    if (!verdict.blocked) return;
    expect(verdict.reason).toBe("budget_exhausted");
    expect(verdict.message).toContain("5");
    expect(verdict.message).toContain("3");
    expect(verdict.message).toContain("maxRounds");
    // Both exits (R-4.3 wording: the round-budget freeze is described, never
    // an "always freezes" absolute).
    expect(verdict.message).toContain("Raise designReview.maxRounds above 3");
    expect(verdict.message).toContain("change the job's start stage");
    expect(verdict.message).toContain("freeze before dispatching its first review");
    expect(/always|never freeze/i.test(verdict.message)).toBe(false);
    // The describe helper alone carries the same copy (one source).
    expect(describeRestartBlock(baseFacts)).toBe(verdict.message);
  });

  it("2. a develop start is NEVER blocked (late starts do not enter the budget)", () => {
    expect(evaluateRestartPreflight({ ...baseFacts, derivedStartStage: "develop" }).blocked).toBe(false);
  });

  it("3. a disabled design-review branch is NEVER blocked", () => {
    expect(
      evaluateRestartPreflight({ ...baseFacts, designReviewBranchEnabled: false }).blocked,
    ).toBe(false);
  });

  it("4. maxRounds missing / 0 ⇒ never blocked (budget not configured)", () => {
    expect(evaluateRestartPreflight({ ...baseFacts, maxRounds: undefined }).blocked).toBe(false);
    expect(evaluateRestartPreflight({ ...baseFacts, maxRounds: 0 }).blocked).toBe(false);
  });

  it("5. boundary: derived 3 / max 3 ⇒ blocked; derived 2 / max 3 ⇒ not (closed interval, round-budget semantics)", () => {
    expect(evaluateRestartPreflight({ ...baseFacts, derivedConsumedRounds: 3 }).blocked).toBe(true);
    expect(evaluateRestartPreflight({ ...baseFacts, derivedConsumedRounds: 2 }).blocked).toBe(false);
  });
});

describe("collectRestartPreflightFacts — real primitives, docs[0] scope", () => {
  function parsedJob(yaml = JOB_YAML): AutoJobConfig {
    const parsed = parseAutoJob(yaml, "docs/jobs/alpha_loop.yaml");
    if (!parsed.ok) throw new Error("fixture job invalid");
    return parsed.job;
  }

  it("6. R-4.1: only docs[0] is evaluated — a second doc with bigger disk rounds is ignored", async () => {
    writeReports("docs/design", "a", [1, 2, 3, 4, 5]); // docs[0]'s plan dir
    writeReports("docs/other", "b", [1, 2, 3, 4, 5, 6, 7, 8, 9]); // docs[1]'s plan dir
    const docs = [
      { doc: DOC_A, status: "failed" as const, updatedAt: 0 },
      { doc: "docs/other/b.md", status: "pending" as const, updatedAt: 0 },
    ];
    const facts = await collectRestartPreflightFacts(config, parsedJob(), JOB_YAML, docs as never);
    expect(facts.firstDoc).toBe(DOC_A);
    expect(facts.derivedConsumedRounds).toBe(5);
    expect(facts.derivedStartStage).toBe("clarify");
    expect(facts.designReviewBranchEnabled).toBe(isDesignReviewStageEnabled(config));
  });

  it("7. a confirmed plan derives the develop start ⇒ reachable-start check matches the runtime", async () => {
    const docsDir = path.join(ROOT, "docs", "design");
    fs.mkdirSync(docsDir, { recursive: true });
    fs.writeFileSync(path.join(docsDir, "a.md"), "# a\n", "utf8");
    fs.writeFileSync(path.join(docsDir, "a_Plan.md"), "# plan\n## User Confirmation\nok\n", "utf8");
    const AUTO_YAML = [
      "version: 1",
      "enabled: true",
      "tier: rule",
      "defaults:",
      "  startStage: auto",
      "docs:",
      "  list:",
      `    - doc: ${DOC_A}`,
      `    - doc: ${DOC_B}`,
    ].join("\n");
    const facts = await collectRestartPreflightFacts(
      config,
      parsedJob(AUTO_YAML),
      AUTO_YAML,
      [{ doc: DOC_A, status: "failed", updatedAt: 0 }] as never,
    );
    expect(facts.derivedStartStage).toBe("develop");
    expect(evaluateRestartPreflight(facts).blocked).toBe(false);
  });

  it("8. the rebuild-pre-evaluation口径: derived comes from the DISK floor only (never a sidecar count), and 5/3 blocks while 5/6 does not", async () => {
    writeReports("docs/design", "a", [1, 2, 3, 4, 5]);
    // A pre-rebuild sidecar carrying 7 exists — the preflight MUST assume the
    // rebuild's zeroed counter, so the derived value is 5, never 7.
    const raw = hashJobBytes(JOB_YAML);
    const sidecar = createJobState({
      jobId: "alpha_loop",
      jobPath: "docs/jobs/alpha_loop.yaml",
      jobHash: raw,
      docs: [{ doc: DOC_A }, { doc: DOC_B }],
    });
    await writeJobState(ROOT, {
      ...sidecar,
      counters: { ...sidecar.counters, designReviewRounds: { [DOC_A]: 7 } },
    } as never);
    const docs = readJobState(ROOT, "alpha_loop")!.docs;
    const facts = await collectRestartPreflightFacts(config, parsedJob(), JOB_YAML, docs);
    expect(facts.derivedConsumedRounds).toBe(5);
    expect(evaluateRestartPreflight(facts).blocked).toBe(true);
    expect(evaluateRestartPreflight({ ...facts, maxRounds: 6 }).blocked).toBe(false);
  });
});

describe("case 9 — the drift entry shares the preflight", () => {
  function writeJobFile(): void {
    const dir = path.join(ROOT, "docs", "jobs");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "alpha_loop.yaml"), JOB_YAML, "utf8");
  }

  async function seedDriftedSidecar(): Promise<void> {
    const base = createJobState({
      jobId: "alpha_loop",
      jobPath: "docs/jobs/alpha_loop.yaml",
      jobHash: hashJobBytes(JOB_YAML),
      docs: [{ doc: DOC_A }, { doc: DOC_B }],
    });
    await writeJobState(ROOT, { ...base, jobHash: "stale-hash" } as never);
  }

  function driftCtx(answers: Array<string | undefined>) {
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

  it("RESTART_CHOICE + exhausted budget ⇒ {success:false}, sidecar byte-identical, exactly one blocked-budget audit", async () => {
    writeJobFile();
    await seedDriftedSidecar();
    writeReports("docs/design", "a", [1, 2, 3, 4, 5]);
    const before = readJobState(ROOT, "alpha_loop");
    const beforeBytes = fs.readFileSync(
      path.join(ROOT, ".pi", "auto_pipeline", "alpha_loop", "state.json"),
    );

    const row = scanJobFiles(ROOT).rows[0]!;
    const { ctx, notified } = driftCtx([formatJobMenuLabel(row), "Restart job"]);
    const result = await runPipelineAuto(config, {}, ctx);

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain("Restart refused");
    // NOT the cancelled translation.
    expect(String(result.error)).not.toContain("cancelled");
    // ZERO sidecar effect.
    expect(fs.readFileSync(path.join(ROOT, ".pi", "auto_pipeline", "alpha_loop", "state.json"))).toEqual(beforeBytes);
    expect(readJobState(ROOT, "alpha_loop")?.jobHash).toBe(before?.jobHash);
    const blockedRows = audits.filter((a) => a.event === "auto_job_restart_blocked_budget");
    expect(blockedRows.length).toBe(1);
    expect(blockedRows[0]!.message).toMatchObject({
      jobId: "alpha_loop",
      doc: DOC_A,
      derivedRounds: "5",
      maxRounds: "3",
      startStage: "clarify",
    });
    // The operator SAW the refusal too.
    expect(notified.length).toBe(1);
  });

  it("contrast ①: CANCEL still returns the zero-drift 'cancelled' result", async () => {
    writeJobFile();
    await seedDriftedSidecar();
    writeReports("docs/design", "a", [1, 2, 3, 4, 5]);
    const row = scanJobFiles(ROOT).rows[0]!;
    const { ctx } = driftCtx([formatJobMenuLabel(row), "Cancel"]);
    const result = await runPipelineAuto(config, {}, ctx);
    expect(result.success).toBe(true);
    expect(result.message).toContain("cancelled");
    expect(audits.some((a) => a.event === "auto_job_restart_blocked_budget")).toBe(false);
  });

  it("contrast ②: rebuild failure ⇒ {success:false} that is neither 'cancelled' nor the preflight copy, ZERO blocked-budget audits", async () => {
    writeJobFile();
    await seedDriftedSidecar();
    // No reports ⇒ the preflight does NOT block; the REBUILD itself fails
    // (the sidecar write throws) ⇒ the `failed` kind.
    const originalRename = fs.promises.rename;
    (fs.promises as unknown as { rename: typeof originalRename }).rename = async (...args) => {
      throw new Error("disk full");
    };
    try {
      const row = scanJobFiles(ROOT).rows[0]!;
      const { ctx, notified } = driftCtx([formatJobMenuLabel(row), "Restart job"]);
      const result = await runPipelineAuto(config, {}, ctx);
      expect(result.success).toBe(false);
      expect(String(result.error)).not.toContain("cancelled");
      expect(String(result.error)).not.toContain("Restart refused");
      expect(String(result.error)).toContain("disk full");
      expect(audits.some((a) => a.event === "auto_job_restart_blocked_budget")).toBe(false);
      expect(notified.length).toBe(0);
    } finally {
      (fs.promises as unknown as { rename: typeof originalRename }).rename = originalRename;
    }
  });
});
