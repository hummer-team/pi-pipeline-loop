import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  buildQualityScanContext,
  QUALITY_SCAN_SECTION_HEADER,
} from "../../core/quality/review-scan";
import { parseQualityConfig } from "../../core/quality/config";
import { createPromptInjector } from "../../core/prompt-injector";
import { resetPromptConfigCache } from "../../core/prompt-config";
import { __setSafeWriteAuditLogOverride } from "../../utils/auditLog";
import { makeTestConfig, makeTestMeta } from "../helpers";
import type { AuditLogLevel, ExecFn, SessionMeta } from "../../types";

type AuditEvent = { stage: string; message?: Record<string, string | boolean>; level?: AuditLogLevel };
let auditEvents: AuditEvent[] = [];
let root = "";

const blockingReport = {
  dashboardUrl: "http://localhost:9000/dashboard?id=pi-pipeline",
  issues: [
    { severity: "BLOCKER", file: "src/a.ts", line: 1, rule: "sonar:S1", message: "blocker message" },
    { severity: "CRITICAL", file: "src/b.ts", line: 2, rule: "sonar:S2", message: "second blocking" },
  ],
};

beforeEach(async () => {
  auditEvents = [];
  resetPromptConfigCache();
  __setSafeWriteAuditLogOverride(async (stage, message, level) => {
    auditEvents.push({ stage, message, level });
  });
  root = await mkdtemp(path.join(tmpdir(), "pi-268-review-scan-"));
});

afterEach(async () => {
  __setSafeWriteAuditLogOverride(null);
  resetPromptConfigCache();
  await rm(root, { recursive: true, force: true });
});

function makeQualityConfig(overrides: Record<string, unknown> = {}) {
  return parseQualityConfig({
    enabled: true,
    command: "scan-cmd --report .pi/quality-report.json",
    probe: "probe-cmd",
    reportPath: ".pi/quality-report.json",
    ...overrides,
  }).config!;
}

function makeConfig(qualityOverrides: Record<string, unknown> = {}) {
  return makeTestConfig({ projectRoot: root, quality: makeQualityConfig(qualityOverrides) });
}

function reviewMeta(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return makeTestMeta({
    pipelineId: "pipe-268-review",
    currentStage: "review",
    stageStartTime: 5000,
    flowState: "running",
    reviewRound: {
      index: 1,
      stageStartTime: 5000,
      enteredAt: 5000,
      pipelineId: "pipe-268-review",
    },
    ...overrides,
  });
}

function makeSession(meta: SessionMeta) {
  const updates: Array<Partial<SessionMeta>> = [];
  return {
    updates,
    session: {
      updateMeta: (patch: Partial<SessionMeta>) => {
        updates.push(patch);
        Object.assign(meta, patch);
        return meta;
      },
    },
  };
}

function scanExec(
  calls: Array<{ cmd: string; args: string[] }>,
  opts?: { blocked?: boolean; probeCode?: number },
): ExecFn {
  const payload = opts?.blocked === false ? { issues: [] } : blockingReport;
  return async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "git") return { stdout: "", stderr: "", code: 0 };
    if (cmd === "probe-cmd") return { stdout: "", stderr: "", code: opts?.probeCode ?? 0 };
    if (cmd === "scan-cmd") {
      await mkdir(path.join(root, ".pi"), { recursive: true });
      await writeFile(
        path.join(root, ".pi/quality-report.json"),
        JSON.stringify(payload),
        "utf-8",
      );
      return { stdout: "", stderr: "", code: 0 };
    }
    return { stdout: "", stderr: "", code: 0 };
  };
}

function scanCallCount(calls: Array<{ cmd: string }>): number {
  return calls.filter((c) => c.cmd === "scan-cmd").length;
}

describe("buildQualityScanContext — gating and memoization", () => {
  it("returns null outside review or when quality is disabled without running the gate", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const execFn = scanExec(calls);
    expect(
      await buildQualityScanContext(makeConfig(), makeTestMeta({ currentStage: "develop" }), execFn),
    ).toBeNull();
    const disabledConfig = makeTestConfig({
      projectRoot: root,
      quality: makeQualityConfig({ enabled: false }),
    });
    expect(await buildQualityScanContext(disabledConfig, reviewMeta(), execFn)).toBeNull();
    expect(calls).toEqual([]);
  });

  it("returns byte-identical rendered text on the same visit with zero extra scans, persists the fact, and keeps the exit report untouched", async () => {
    await mkdir(path.join(root, "docs/review"), { recursive: true });
    const exitReport = path.join(root, "docs/review/quality-report-1.md");
    await writeFile(exitReport, "EXIT REPORT", "utf-8");

    const calls: Array<{ cmd: string; args: string[] }> = [];
    const execFn = scanExec(calls);
    const meta = reviewMeta();
    const h = makeSession(meta);

    const first = await buildQualityScanContext(makeConfig(), meta, execFn, h.session);
    const second = await buildQualityScanContext(makeConfig(), meta, execFn, h.session);

    expect(first).not.toBeNull();
    expect(second).toBe(first);
    expect(scanCallCount(calls)).toBe(1);
    expect(first!).toContain(QUALITY_SCAN_SECTION_HEADER);
    expect(first!).toContain("[1] BLOCKER src/a.ts:1 sonar:S1 - blocker message");
    expect(first!).toContain("[2] CRITICAL src/b.ts:2 sonar:S2 - second blocking");
    expect(first!).toContain("Report: docs/review/quality-report-review-1.md");
    expect(first!).toContain("Sonar: http://localhost:9000/dashboard?id=pi-pipeline");
    expect(first!).toContain("CR issue");
    expect(first!).toContain("FAIL");

    const fact = meta.qualityReviewScan!;
    expect(fact.status).toBe("findings");
    expect(fact.blockingCount).toBe(2);
    expect(fact.totalCount).toBe(2);
    expect(fact.rendered).toBe(first!);
    expect(fact.reportPath).toBe("docs/review/quality-report-review-1.md");
    expect(meta.verifyFailures).toBeUndefined();
    expect(h.updates.every((u) => Object.keys(u).join(",") === "qualityReviewScan")).toBe(true);

    // Review-entry report is its own file family; the exit report is intact.
    const reviewReport = await readFile(
      path.join(root, "docs/review/quality-report-review-1.md"),
      "utf-8",
    );
    expect(reviewReport).toContain("Fix required: Y");
    expect(await readFile(exitReport, "utf-8")).toBe("EXIT REPORT");
  });

  it("treats a rebased stageStartTime (resume) as a new visit and rescans once", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const execFn = scanExec(calls);
    const meta = reviewMeta();
    const h = makeSession(meta);

    await buildQualityScanContext(makeConfig(), meta, execFn, h.session);
    expect(scanCallCount(calls)).toBe(1);

    meta.stageStartTime = 9000;
    await buildQualityScanContext(makeConfig(), meta, execFn, h.session);
    expect(scanCallCount(calls)).toBe(2);
    expect(meta.qualityReviewScan?.stageStartTime).toBe(9000);
  });
});

describe("buildQualityScanContext — outcome rendering and side-effect boundaries", () => {
  it("renders clean when no issue reaches the threshold", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const meta = reviewMeta();
    const h = makeSession(meta);
    const rendered = await buildQualityScanContext(
      makeConfig(),
      meta,
      scanExec(calls, { blocked: false }),
      h.session,
    );
    expect(meta.qualityReviewScan?.status).toBe("clean");
    expect(rendered).toContain("no above-threshold findings");
    expect(rendered).toContain("Report: docs/review/quality-report-review-1.md");
    expect(rendered).not.toContain("conclude FAIL");
  });

  it("renders degraded visibly with audit-only side effects on review-entry (DR-1-6)", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const meta = reviewMeta();
    const h = makeSession(meta);
    const rendered = await buildQualityScanContext(
      makeConfig(),
      meta,
      scanExec(calls, { probeCode: 1 }),
      h.session,
    );
    expect(meta.qualityReviewScan?.status).toBe("degraded");
    expect(rendered).toContain("Quality scan unavailable");
    expect(rendered).toContain("does NOT apply");

    const degradedAudit = auditEvents.find((e) => e.stage === "quality_scanner_degraded");
    expect(degradedAudit?.message?.trigger).toBe("review-entry");
    expect(auditEvents.some((e) => e.stage === "feedback_emitted")).toBe(false);
    expect(auditEvents.some((e) => e.stage === "feedback_marker_skipped")).toBe(false);
    expect(auditEvents.some((e) => e.stage === "quality_feedback_channel_missing")).toBe(false);
    expect(meta.lastFeedback).toBeUndefined();
    expect(h.updates.every((u) => Object.keys(u).join(",") === "qualityReviewScan")).toBe(true);
  });

  it("renders skipped on an incremental empty diff and disables the MUST clause", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const meta = reviewMeta({ qualityBaselineCommit: "abc123" });
    const h = makeSession(meta);
    const rendered = await buildQualityScanContext(
      makeConfig({ scanScope: "incremental" }),
      meta,
      scanExec(calls),
      h.session,
    );
    expect(meta.qualityReviewScan?.status).toBe("skipped");
    expect(rendered).toContain("skipped");
    expect(rendered).toContain("does NOT apply");
    expect(scanCallCount(calls)).toBe(0);
    expect(calls.some((c) => c.cmd === "probe-cmd")).toBe(false);
    const skipAudit = auditEvents.find((e) => e.stage === "quality_scan_skipped_empty_diff");
    expect(skipAudit?.message?.trigger).toBe("review-entry");
  });

  it("forces repairMode auto without any ask fallback audit", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const meta = reviewMeta();
    const h = makeSession(meta);
    const rendered = await buildQualityScanContext(
      makeConfig({ repairMode: "ask" }),
      meta,
      scanExec(calls),
      h.session,
    );
    expect(meta.qualityReviewScan?.status).toBe("findings");
    expect(rendered).toContain("[1] BLOCKER");
    expect(auditEvents.some((e) => e.stage === "quality_ask_fallback_auto")).toBe(false);
  });

  it("renders a visible unavailable section when execFn is absent", async () => {
    const meta = reviewMeta();
    const h = makeSession(meta);
    const rendered = await buildQualityScanContext(makeConfig(), meta, undefined, h.session);
    expect(meta.qualityReviewScan?.status).toBe("degraded");
    expect(rendered).toContain("Quality scan unavailable");
    expect(rendered).toContain("does NOT apply");
  });
});

describe("prompt-injector wiring — quality_scan_context", () => {
  async function invokeReviewInjector(
    config: ReturnType<typeof makeTestConfig>,
    meta: SessionMeta,
    execFn: ExecFn,
  ): Promise<string> {
    const hook = createPromptInjector(config, { execFn });
    const ctx = {
      session: {
        getMeta: () => meta,
        updateMeta: (patch: Partial<SessionMeta>) => {
          Object.assign(meta, patch);
          return meta;
        },
      },
      getSystemPrompt: () => "BASE PROMPT",
      ui: { notify: () => {} },
    };
    const result = (await hook.handler(ctx as any)) as { systemPrompt?: string } | undefined;
    expect(result?.systemPrompt).toBeDefined();
    return result!.systemPrompt!;
  }

  it("injects the quality scan section into the review prompt", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const meta = reviewMeta();
    const prompt = await invokeReviewInjector(makeConfig(), meta, scanExec(calls));
    expect(prompt).toContain(QUALITY_SCAN_SECTION_HEADER);
    expect(prompt).toContain("[1] BLOCKER src/a.ts:1 sonar:S1");
    expect(scanCallCount(calls)).toBe(1);
  });

  it("appends the section once when a legacy custom template lacks the placeholder", async () => {
    const templateYml = path.join(__dirname, "../../template/references/pipeline-stage-prompt.yml");
    const ymlDir = path.join(root, ".pi/references");
    await mkdir(ymlDir, { recursive: true });
    const content = fs
      .readFileSync(templateYml, "utf-8")
      .replace("  ---\n  {{quality_scan_context}}\n", "");
    expect(content).not.toContain("\n  ---\n  {{quality_scan_context}}");
    await writeFile(path.join(ymlDir, "pipeline-stage-prompt.yml"), content, "utf-8");
    resetPromptConfigCache();

    const calls: Array<{ cmd: string; args: string[] }> = [];
    const meta = reviewMeta();
    const prompt = await invokeReviewInjector(makeConfig(), meta, scanExec(calls));
    expect(prompt).toContain(QUALITY_SCAN_SECTION_HEADER);
    expect(prompt.split(QUALITY_SCAN_SECTION_HEADER).length - 1).toBe(1);
  });
});
