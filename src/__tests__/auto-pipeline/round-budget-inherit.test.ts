/**
 * 229 Phase 4 (B10): the design-review round-budget INHERITANCE across
 * re-runs of the SAME doc (sidecar lifetime) and the mirror write contract.
 *
 * Boundaries covered (plan Phase 4 "单元测试目标，边界"):
 * - `buildAutoJobMeta` writes the inherited rounds + watermark verbatim
 *   (default 0 for fresh docs / human tracks);
 * - `noteDesignReviewDispatch` stays PURE (invariant: budget counting is
 *   meta-only) and remains monotonic over an inherited watermark;
 * - the sidecar mirror is monotonic (never refunds) and inert without an
 *   active job.
 *
 * 233 Phase 3 (R3/D9/D12): the inherited value is the DISK FLOOR —
 * `max(sidecar counter, on-disk report max round)` — computed BEFORE the doc
 * start and folded into the SAME meta commit (§2.1), so the entry freeze
 * predicate sees it pre-dispatch.
 */

import { describe, expect, it, beforeEach, afterEach, afterAll, mock } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { buildAutoJobMeta } from "../../commands/pipeline-auto-menu";
import { noteDesignReviewDispatch } from "../../core/auto-pipeline/round-budget";
import { mirrorSidecarDesignReviewRounds } from "../../core/auto-pipeline/review-no-progress";
import { makeTestMeta } from "../helpers";
import { startAutoJob } from "../../commands/pipeline-auto";
import * as pipelineStartReal from "../../commands/pipeline-start";
import { resolvePipelineConfig } from "../../core/json-config-loader";
import type { PipelineJsonConfig } from "../../types";
import {
  __resetAutoJobLockForTests,
} from "../../core/auto-pipeline/config-overlay";
import { __resetFinalizeStateForTests } from "../../core/auto-pipeline/finalize";
import { __setSafeWriteAuditLogOverride, setAuditPipelineContext } from "../../utils/auditLog";
import { clearAllDecisionTimers } from "../../core/flow-state";

describe("229 Phase 4: budget inheritance (B10)", () => {
  it("buildAutoJobMeta inherits the sidecar round count + watermark", () => {
    const meta = buildAutoJobMeta({
      jobId: "j1",
      jobPath: "/x/job.yaml",
      docIndex: 0,
      totalDocs: 1,
      designReviewMaxRounds: 3,
      inheritedDesignReviewRounds: 2,
      inheritedLastCountedDesignReviewRound: 2,
    });
    expect(meta.designReviewRounds).toBe(2);
    expect(meta.lastCountedDesignReviewRound).toBe(2);
  });

  it("fresh docs / human tracks default to a zero budget (B10: no resetOnStart key)", () => {
    const meta = buildAutoJobMeta({
      jobId: "j1",
      jobPath: "/x/job.yaml",
      docIndex: 0,
      totalDocs: 1,
      designReviewMaxRounds: 3,
    });
    expect(meta.designReviewRounds).toBe(0);
    expect("resetOnStart" in meta).toBe(false);
  });

  it("noteDesignReviewDispatch stays PURE and monotonic over the inherited watermark", () => {
    const base = makeTestMeta({
      autoJob: {
        jobId: "j1",
        jobPath: "/x/job.yaml",
        docIndex: 0,
        totalDocs: 1,
        designReviewMaxRounds: 3,
        designReviewRounds: 2,
        lastCountedDesignReviewRound: 2,
      },
    });
    // a round <= watermark is deduped (same dispatch or rewind — no refund)
    expect(noteDesignReviewDispatch(base, 2)).toBeNull();
    const next = noteDesignReviewDispatch(base, 3);
    expect(next?.autoJob?.designReviewRounds).toBe(3);
    expect(next?.autoJob?.lastCountedDesignReviewRound).toBe(3);
  });

  it("the sidecar mirror is inert without an active job and never throws", () => {
    const root = path.join("__tests__fixtures_nonexistent_229", "x");
    expect(() => mirrorSidecarDesignReviewRounds({ projectRoot: root } as never, 3)).not.toThrow();
  });
});

// ─── 233 Phase 3: the start stamps the disk-floor budget in the SAME commit ──

// Seam: capture `startNewPipeline`'s entryAuth (the runner's computed budget)
// without running the real start machinery. Captured BEFORE mock.module.
const REAL_START_NEW = pipelineStartReal.startNewPipeline;
const SRC_ROOT = path.resolve(__dirname, "..", "..", "..");

interface CapturedStart {
  doc: string;
  startStage: string;
  entryAuth?: {
    autoJobId?: string;
    autoJob?: { designReviewRounds?: number; lastCountedDesignReviewRound?: number };
  };
}
let capturedStarts: CapturedStart[] = [];
let captureOnly: boolean;

mock.module("../../commands/pipeline-start", () => ({
  ...pipelineStartReal,
  startNewPipeline: (
    ctx: unknown,
    config: unknown,
    ui: unknown,
    file: string,
    startStage: string,
    existingMeta: unknown,
    forwardArgs: unknown,
    startedBy: string,
    entryAuth?: CapturedStart["entryAuth"],
  ) => {
    if (captureOnly) {
      capturedStarts.push({ doc: file, startStage, entryAuth });
      // `clarifyAdvancePending` keeps the runner's post-start dispatch blocks
      // inert so the capture stays the sole subject.
      return Promise.resolve({
        success: true,
        pipelineId: "pipe-233-capture",
        currentStage: startStage,
        clarifyAdvancePending: true as const,
      });
    }
    return REAL_START_NEW(
      ctx as never, config as never, ui as never, file,
      startStage as never, existingMeta as never, forwardArgs as never,
      startedBy as never, entryAuth as never,
    );
  },
}));

afterAll(() => {
  mock.module("../../commands/pipeline-start", () => ({
    ...pipelineStartReal,
    startNewPipeline: REAL_START_NEW,
  }));
});

const RUN_DOC = "docs/design/200_Feat.md";
const RUN_REQ_BASE = "200_Feat";

interface RunnerAudit {
  event: string;
  message?: Record<string, string | boolean>;
}

function prepareRunnerCase(input: {
  reports: number[];
  sidecarCounter?: number;
  startStage?: string;
  freezePolicyExtra?: string[];
}): { config: ReturnType<typeof resolvePipelineConfig>; jobYamlPath: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-233-inherit-"));
  // Stage agent fixtures: `checkStartDispatchable` resolves the @mention from
  // the deployed agent file — a missing file fails the pre-start dispatch gate.
  const agentsDir = path.join(root, ".pi", "agents");
  fs.mkdirSync(agentsDir, { recursive: true });
  for (const name of [
    "feat-design-plan-agent",
    "design-review-agent",
    "develop-agent",
    "code-review-agent",
    "code-review-withfix-agent",
  ]) {
    fs.copyFileSync(
      path.join(SRC_ROOT, "src", "template", "agents", `${name}.md`),
      path.join(agentsDir, `${name}.md`),
    );
  }
  // Requirement + plan (+ strictly-named reports).
  const docsDir = path.join(root, "docs", "design");
  fs.mkdirSync(docsDir, { recursive: true });
  fs.writeFileSync(path.join(docsDir, `${RUN_REQ_BASE}.md`), "# doc\n", "utf8");
  fs.writeFileSync(path.join(docsDir, `${RUN_REQ_BASE}_Plan.md`), "# plan\n## User Confirmation\nok\n", "utf8");
  for (const n of input.reports) {
    fs.writeFileSync(
      path.join(docsDir, `Design_Review_${n}_${RUN_REQ_BASE}_Design.md`),
      "# report\n",
      "utf8",
    );
  }
  // Job yaml: a one-doc job; the v1 default `designReview.maxRounds` is 3.
  const jobPath = path.join(root, "docs", "jobs", "alpha_loop.yaml");
  fs.mkdirSync(path.dirname(jobPath), { recursive: true });
  fs.writeFileSync(
    jobPath,
    [
      "version: 1",
      "enabled: true",
      "tier: rule",
      "docs:",
      "  list:",
      `    - doc: ${RUN_DOC}`,
      `      startStage: ${input.startStage ?? "clarify"}`,
      ...(input.freezePolicyExtra ?? []),
      "chain:",
      "  newSession: false",
    ].join("\n"),
    "utf8",
  );
  // JSON config (the shipped template reaches design-review; tier rule needs
  // no verify blocks).
  const template = JSON.parse(
    fs.readFileSync(path.join(SRC_ROOT, "src", "template", "pipeline_loop.json"), "utf8"),
  ) as PipelineJsonConfig;
  const json: PipelineJsonConfig = { ...structuredClone(template), projectRoot: root };
  const jsonPath = path.join(root, ".pi", "pipeline_loop.json");
  fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
  fs.writeFileSync(jsonPath, JSON.stringify(json, null, 2), "utf8");
  const resolved = resolvePipelineConfig(json);
  for (const stageConfig of Object.values(resolved.stages)) {
    if (stageConfig) delete (stageConfig as { verify?: unknown }).verify;
  }
  return { config: { ...resolved, configSourcePath: jsonPath }, jobYamlPath: jobPath };
}

async function runRunnerCase(input: {
  reports: number[];
  sidecarCounter?: number;
  startStage?: string;
  freezePolicyExtra?: string[];
  realStart: boolean;
}): Promise<{ audits: RunnerAudit[]; meta: Record<string, unknown> | undefined }> {
  const { config, jobYamlPath } = prepareRunnerCase(input);
  const projectRoot = (config as unknown as { projectRoot: string }).projectRoot;
  __resetAutoJobLockForTests();
  __resetFinalizeStateForTests();
  // Seed the sidecar so the runner re-reads the SAME job bytes and any
  // pre-existing counter (the monotonic "sidecar wins" case).
  if (input.sidecarCounter !== undefined) {
    const { createJobState, writeJobState } = await import("../../core/auto-pipeline/job-state");
    const { hashJobBytes } = await import("../../core/auto-pipeline/job-schema");
    const raw = fs.readFileSync(jobYamlPath, "utf8");
    const base = createJobState({
      jobId: "alpha_loop",
      jobPath: "docs/jobs/alpha_loop.yaml",
      jobHash: hashJobBytes(raw),
      docs: [{ doc: RUN_DOC }],
    });
    await writeJobState(projectRoot, {
      ...base,
      status: "running",
      counters: { ...base.counters, designReviewRounds: { [RUN_DOC]: input.sidecarCounter } },
    } as never);
  }
  capturedStarts = [];
  captureOnly = !input.realStart;
  const audits: RunnerAudit[] = [];
  __setSafeWriteAuditLogOverride(async (event, message) => {
    audits.push({ event, message: message as Record<string, string | boolean> | undefined });
  });
  let meta: Record<string, unknown> | undefined;
  const ctx = {
    session: {
      getMeta: () => meta as never,
      updateMeta: (patch: Record<string, unknown>) => {
        meta = { ...(meta ?? {}), ...patch };
        return meta;
      },
    },
    ui: { notify: () => {}, select: async () => undefined },
    pi: { sendUserMessage: () => {} },
  };
  try {
    await startAutoJob({
      config: config as never,
      ctx: ctx as never,
      jobId: "alpha_loop",
    });
    return { audits, meta };
  } finally {
    __resetAutoJobLockForTests();
    __resetFinalizeStateForTests();
    __setSafeWriteAuditLogOverride(null);
    setAuditPipelineContext(null);
    clearAllDecisionTimers();
  }
}

describe("233 Phase 3: the start stamps the disk-floor budget (same commit)", () => {
  beforeEach(() => {
    captureOnly = true;
  });

  it("sidecar counters empty + disk reports 1..5 ⇒ the runner derives 5 (case 1)", async () => {
    const { audits } = await runRunnerCase({ reports: [1, 2, 3, 4, 5], realStart: false });
    expect(capturedStarts.length).toBe(1);
    expect(capturedStarts[0]!.entryAuth?.autoJobId).toBe("alpha_loop");
    expect(capturedStarts[0]!.entryAuth?.autoJob?.designReviewRounds).toBe(5);
    expect(capturedStarts[0]!.entryAuth?.autoJob?.lastCountedDesignReviewRound).toBe(5);
    // The stale post-start backfill is gone: no second updateMeta write of the
    // budget outside the start commit.
    expect(audits.some((a) => a.event === "pipeline_auto_start_stage_rejected")).toBe(false);
  });

  it("sidecar=7 + disk 1..5 ⇒ still 7 (monotonic, never below either input, case 3)", async () => {
    await runRunnerCase({ reports: [1, 2, 3, 4, 5], sidecarCounter: 7, realStart: false });
    expect(capturedStarts.length).toBe(1);
    expect(capturedStarts[0]!.entryAuth?.autoJob?.designReviewRounds).toBe(7);
  });

  it("no disk evidence on disk (scan finds nothing) ⇒ inherited falls back to the sidecar counter, no throw (case 4)", async () => {
    // No reports on disk ⇒ diskRounds = []; the sidecar value (4) survives
    // untouched — the derivation never throws and never regresses.
    const { audits } = await runRunnerCase({ reports: [], sidecarCounter: 4, realStart: false });
    expect(audits.some((a) => a.event === "pipeline_auto_start_stage_rejected")).toBe(false);
    expect(capturedStarts.length).toBe(1);
    expect(capturedStarts[0]!.entryAuth?.autoJob?.designReviewRounds).toBe(4);
  });

  it("unreadable plan directory ⇒ the disk scan degrades to [] and the sidecar value stands (case 4, scan-failure arm)", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-233-inherit-unreadable-"));
    const docsDir = path.join(root, "docs", "design");
    fs.mkdirSync(docsDir, { recursive: true });
    fs.writeFileSync(path.join(docsDir, "203_Bug_Plan.md"), "# plan\n", "utf8");
    fs.chmodSync(docsDir, 0o000);
    try {
      const { collectDiskReviewRounds } = await import("../../core/auto-pipeline/review-round-derivation");
      const config = { projectRoot: root } as never;
      expect(() => collectDiskReviewRounds(config, "docs/design/203_Bug_Plan.md")).not.toThrow();
      expect(collectDiskReviewRounds(config, "docs/design/203_Bug_Plan.md")).toEqual([]);
      const { deriveInheritedReviewRounds } = await import("../../core/auto-pipeline/review-round-derivation");
      expect(deriveInheritedReviewRounds({ sidecarCounter: 4, diskRounds: [] })).toBe(4);
    } finally {
      fs.chmodSync(docsDir, 0o755);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("coordinator freezes PRE-DISPATCH with the stamped derived budget (case 2)", async () => {
    // `stop-and-report` is the freeze policy under which the start-time freeze
    // terminates the job inside `startNewPipeline` (the existing honest exit,
    // plan §2.1 item 5.4) — the runner's post-start re-read then never
    // re-enters the coordinator, so the pre-dispatch row is EXACTLY one.
    const { audits, meta } = await runRunnerCase({
      reports: [1, 2, 3, 4, 5],
      startStage: "design-review",
      freezePolicyExtra: ["freezePolicy:", "  onFreeze: stop-and-report"],
      realStart: true,
    });
    // The stamped value really reached the coordinator.
    expect((meta as { autoJob?: { designReviewRounds?: number } } | undefined)?.autoJob?.designReviewRounds).toBe(5);
    const budgetRows = audits.filter(
      (a) =>
        a.event === "design_review_coordinator"
        && a.message?.action === "auto_round_budget_exceeded_before_review",
    );
    expect(budgetRows.length).toBe(1);
    // String-typed values (the coordinator writes them with String(...)).
    expect(budgetRows[0]!.message?.designReviewRounds).toBe("5");
    expect(budgetRows[0]!.message?.maxRounds).toBe("3");
  });
});
