import { describe, it, expect, beforeEach, afterEach, afterAll, mock } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import * as stageAdvancerReal from "../../core/stage-advancer";
import { createPipelineCodeScanCommand } from "../../commands/pipeline-code-scan";
import { parseQualityConfig } from "../../core/quality/config";
import { makeTestConfig, makeTestMeta } from "../helpers";
import { __setSafeWriteAuditLogOverride } from "../../utils/auditLog";
import type { AuditLogLevel, ExecFn, PipelineConfig, SessionMeta } from "../../types";

type AuditEvent = { stage: string; message?: Record<string, string | boolean>; level?: AuditLogLevel };
let auditEvents: AuditEvent[] = [];
let root = "";
let routeCalls: Array<Record<string, unknown>> = [];
let routeReturn = true;

const routeSpy = async (
  config: unknown,
  ctx: unknown,
  meta: unknown,
  ui: unknown,
  opts: unknown,
) => {
  routeCalls.push({ config, ctx, meta, ui, opts });
  return routeReturn;
};

mock.module("../../core/stage-advancer", () => ({
  ...stageAdvancerReal,
  routeReviewFailAuto: routeSpy,
}));

afterAll(() => {
  mock.module("../../core/stage-advancer", () => ({
    ...stageAdvancerReal,
    routeReviewFailAuto: stageAdvancerReal.routeReviewFailAuto,
  }));
});

beforeEach(async () => {
  auditEvents = [];
  routeCalls = [];
  routeReturn = true;
  __setSafeWriteAuditLogOverride(async (stage, message, level) => {
    auditEvents.push({ stage, message, level });
  });
  root = await mkdtemp(path.join(tmpdir(), "pi-268-code-scan-"));
});

afterEach(async () => {
  __setSafeWriteAuditLogOverride(null);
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

function makeConfig(overrides: Partial<PipelineConfig> = {}, qualityOverrides: Record<string, unknown> = {}) {
  return makeTestConfig({ projectRoot: root, quality: makeQualityConfig(qualityOverrides), ...overrides });
}

function makeCtx(meta: SessionMeta | undefined, opts?: { withSession?: boolean; withPi?: boolean }) {
  const notifications: string[] = [];
  const wakes: Array<{ msg: string; opts?: unknown }> = [];
  const updates: Array<Partial<SessionMeta>> = [];
  const withSession = opts?.withSession ?? true;
  const withPi = opts?.withPi ?? true;
  const session = {
    getMeta: () => meta,
    updateMeta: (patch: Partial<SessionMeta>) => {
      updates.push(patch);
      if (meta) Object.assign(meta, patch);
      return meta;
    },
  };
  const statuses: Array<{ key: string; text: string | undefined }> = [];
  const ctx: any = {
    ui: {
      notify: (msg: string) => notifications.push(msg),
      setStatus: (key: string, text: string | undefined) => {
        statuses.push({ key, text });
      },
    },
  };
  if (withSession) ctx.session = session;
  if (withPi) {
    ctx.pi = {
      sendUserMessage: (msg: string, o?: unknown) => {
        wakes.push({ msg, opts: o });
      },
    };
  }
  return { ctx, notifications, wakes, updates, statuses };
}

const blockingReport = {
  dashboardUrl: "http://localhost:9000/dashboard?id=pi-pipeline",
  issues: [
    { severity: "BLOCKER", file: "src/a.ts", line: 1, rule: "sonar:S1", message: "blocker message" },
  ],
};
const passingReport = { issues: [] };

function reportExec(
  payload: unknown,
  calls: Array<{ cmd: string; args: string[] }>,
): ExecFn {
  return async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "probe-cmd") return { stdout: "", stderr: "", code: 0 };
    if (cmd === "scan-cmd") {
      await mkdir(path.join(root, ".pi"), { recursive: true });
      await writeFile(path.join(root, ".pi/quality-report.json"), JSON.stringify(payload), "utf-8");
      return { stdout: "", stderr: "", code: 0 };
    }
    return { stdout: "", stderr: "unexpected cmd", code: 1 };
  };
}

function activeMeta(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return makeTestMeta({
    pipelineId: "pipe-268-scan",
    currentStage: "develop",
    flowState: "running",
    verifyAttempts: 2,
    ...overrides,
  });
}

describe("pipeline-code-scan — entry matrix", () => {
  it("scans when quality is disabled but required fields are complete", async () => {
    const config = makeConfig({}, { enabled: false });
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const cmd = createPipelineCodeScanCommand(config, { execFn: reportExec(passingReport, calls) });
    const meta = activeMeta();
    const h = makeCtx(meta);
    const result = (await cmd.execute({ paths: [] }, h.ctx)) as { success: boolean };
    expect(result.success).toBe(true);
    expect(calls.map((c) => c.cmd)).toEqual(["probe-cmd", "scan-cmd"]);
    expect(h.notifications.some((m) => m.includes("Quality scan passed"))).toBe(true);
  });

  it("refuses with Step 1 guidance and zero exec calls when the quality block is missing", async () => {
    const config = makeTestConfig({ projectRoot: root });
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const cmd = createPipelineCodeScanCommand(config, { execFn: reportExec(passingReport, calls) });
    const h = makeCtx(activeMeta());
    const result = (await cmd.execute({ paths: [] }, h.ctx)) as { success: boolean };
    expect(result.success).toBe(false);
    expect(calls).toEqual([]);
    expect(h.notifications.some((m) => m.includes("Step 1."))).toBe(true);
    const audit = auditEvents.find((e) => e.stage === "quality_manual_scan_admission_refused");
    expect(audit?.message?.reason).toBe("missing_block");
  });

  it("refuses incomplete quality fields listing the missing names", async () => {
    const incomplete = parseQualityConfig({
      enabled: false,
      command: "scan-cmd --report .pi/quality-report.json",
    }).config!;
    const config = makeTestConfig({ projectRoot: root, quality: incomplete });
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const cmd = createPipelineCodeScanCommand(config, { execFn: reportExec(passingReport, calls) });
    const h = makeCtx(activeMeta());
    const result = (await cmd.execute({ paths: [] }, h.ctx)) as { success: boolean };
    expect(result.success).toBe(false);
    expect(calls).toEqual([]);
    const msg = h.notifications.find((m) => m.includes("Step 1.")) ?? "";
    expect(msg).toContain("reportPath");
    expect(msg).toContain("probe");
    const audit = auditEvents.find((e) => e.stage === "quality_manual_scan_admission_refused");
    expect(audit?.message?.reason).toBe("incomplete_fields");
    expect(audit?.message?.missingFields).toBe("reportPath,probe");
  });

  it("applies the same admission matrix to the standalone branch", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const disabledConfig = makeConfig({}, { enabled: false });
    const disabledCmd = createPipelineCodeScanCommand(disabledConfig, {
      execFn: reportExec(passingReport, calls),
    });
    const standalone = makeCtx(undefined, { withSession: false });
    await disabledCmd.execute({ paths: [] }, standalone.ctx);
    expect(calls.map((c) => c.cmd)).toEqual(["probe-cmd", "scan-cmd"]);

    const missingCalls: Array<{ cmd: string; args: string[] }> = [];
    const missingCmd = createPipelineCodeScanCommand(makeTestConfig({ projectRoot: root }), {
      execFn: reportExec(passingReport, missingCalls),
    });
    const refused = makeCtx(undefined, { withSession: false });
    const result = (await missingCmd.execute({ paths: [] }, refused.ctx)) as { success: boolean };
    expect(result.success).toBe(false);
    expect(missingCalls).toEqual([]);
    expect(refused.notifications.some((m) => m.includes("Step 1."))).toBe(true);
  });

  it("shows a Scanning... progress hint and stops it after the scan", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const cmd = createPipelineCodeScanCommand(makeConfig(), { execFn: reportExec(passingReport, calls) });
    const h = makeCtx(activeMeta());
    await cmd.execute({ paths: [] }, h.ctx);
    expect(h.statuses.some((s) => typeof s.text === "string" && s.text.includes("Scanning..."))).toBe(true);
    expect(h.statuses.at(-1)?.text).toBe("Pipeline → code-scan");
  });

  it("stops the progress hint when the gate throws", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const cmd = createPipelineCodeScanCommand(makeConfig(), { execFn: reportExec(passingReport, calls) });
    const h = makeCtx(activeMeta());
    const result = (await cmd.execute({ paths: ["src/missing.ts"] }, h.ctx)) as { success: boolean };
    expect(result.success).toBe(false);
    expect(h.statuses.some((s) => typeof s.text === "string" && s.text.includes("Scanning..."))).toBe(true);
    expect(h.statuses.at(-1)?.text).toBe("Pipeline → code-scan");
  });

  it("notifies an availability hint for frozen, terminal and out-of-scope stages without scanning", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const cmd = createPipelineCodeScanCommand(makeConfig(), { execFn: reportExec(passingReport, calls) });

    const blocked = makeCtx(activeMeta({ flowState: "blocked" }));
    await cmd.execute({ paths: [] }, blocked.ctx);
    expect(blocked.notifications.some((m) => m.includes("/pipeline-resume"))).toBe(true);

    const completed = makeCtx(activeMeta({ currentStage: "completed", flowState: "running" }));
    await cmd.execute({ paths: [] }, completed.ctx);
    expect(completed.notifications.some((m) => m.includes("/pipeline-start"))).toBe(true);

    const clarify = makeCtx(activeMeta({ currentStage: "clarify" }));
    await cmd.execute({ paths: [] }, clarify.ctx);
    expect(clarify.notifications.some((m) => m.includes("develop, review or fix"))).toBe(true);

    expect(calls).toEqual([]);
  });

  it("runs a standalone scan after pipeline quit (aborted meta) without routing or meta writes", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const cmd = createPipelineCodeScanCommand(makeConfig(), { execFn: reportExec(passingReport, calls) });
    const meta = activeMeta({ flowState: "aborted", currentStage: "develop" });
    const h = makeCtx(meta);
    await cmd.execute({ paths: [] }, h.ctx);

    expect(calls.map((c) => c.cmd)).toEqual(["probe-cmd", "scan-cmd"]);
    expect(routeCalls.length).toBe(0);
    expect(h.updates.length).toBe(0);
    expect(h.notifications.some((m) => m.includes("Quality scan passed"))).toBe(true);
    await access(path.join(root, "docs/review/quality-report-1.md"));
    const passAudit = auditEvents.find((e) => e.stage === "quality_gate_pass");
    expect(passAudit?.message?.trigger).toBe("manual-scan");
    const scanAudit = auditEvents.find((e) => e.stage === "quality_manual_scan");
    expect(scanAudit?.message?.routed).toBe(false);
  });

  it("runs a standalone scan with no session and never routes even when blocked", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const cmd = createPipelineCodeScanCommand(makeConfig(), { execFn: reportExec(blockingReport, calls) });
    const h = makeCtx(undefined, { withSession: false });
    const result = (await cmd.execute({ paths: [] }, h.ctx)) as { success: boolean };
    expect(result.success).toBe(true);
    expect(calls.map((c) => c.cmd)).toEqual(["probe-cmd", "scan-cmd"]);
    expect(routeCalls.length).toBe(0);
    expect(h.wakes.length).toBe(0);
    expect(h.notifications.some((m) => m.includes("Quality scan found 1 blocking"))).toBe(true);
    expect(h.notifications.some((m) => m.includes("quality-report-1.md"))).toBe(true);
  });
});

describe("pipeline-code-scan — scope and invalid paths", () => {
  it("passes explicit directory paths to the scanner and overrides scanScope=project", async () => {
    await mkdir(path.join(root, "src/core"), { recursive: true });
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const cmd = createPipelineCodeScanCommand(makeConfig({}, { scanScope: "project" }), {
      execFn: reportExec(passingReport, calls),
    });
    const h = makeCtx(activeMeta());
    await cmd.execute({ paths: ["src/core"] }, h.ctx);
    const scan = calls.find((c) => c.cmd === "scan-cmd");
    expect(scan?.args).toEqual(["--report", ".pi/quality-report.json", "--files", "src/core"]);
    const scanAudit = auditEvents.find((e) => e.stage === "quality_manual_scan");
    expect(scanAudit?.message?.scope).toBe("files");
  });

  it("aborts with notify + audit and zero exec calls for a non-existent path", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const cmd = createPipelineCodeScanCommand(makeConfig(), { execFn: reportExec(passingReport, calls) });
    const h = makeCtx(activeMeta());
    await cmd.execute({ paths: ["src/missing.ts"] }, h.ctx);
    expect(calls).toEqual([]);
    expect(routeCalls.length).toBe(0);
    expect(h.notifications.some((m) => m.includes("Quality scan aborted") && m.includes("src/missing.ts"))).toBe(true);
    const audit = auditEvents.find((e) => e.stage === "quality_manual_scan_invalid_path");
    expect(audit?.level).toBe("warn");
    expect(audit?.message?.input).toBe("src/missing.ts");
  });
});

describe("pipeline-code-scan — blocked routing per stage", () => {
  it("review blocked with a round routes via routeReviewFailAuto with manual reason/auditEvent", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const cmd = createPipelineCodeScanCommand(makeConfig(), { execFn: reportExec(blockingReport, calls) });
    const meta = activeMeta({
      currentStage: "review",
      reviewRound: {
        index: 2,
        stageStartTime: 1000,
        enteredAt: 1000,
        pipelineId: "pipe-268-scan",
      },
    });
    const h = makeCtx(meta);
    await cmd.execute({ paths: [] }, h.ctx);
    expect(routeCalls.length).toBe(1);
    expect(routeCalls[0].opts).toEqual({
      reason: "manual quality scan found blocking issues",
      auditEvent: "quality_manual_scan_route_fix",
    });
    expect(h.updates.length).toBe(0);
    const scanAudit = auditEvents.find((e) => e.stage === "quality_manual_scan");
    expect(scanAudit?.message?.routed).toBe(true);
  });

  it("review blocked with route deferred notifies conditional wording and audits the deferral", async () => {
    routeReturn = false;
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const cmd = createPipelineCodeScanCommand(makeConfig(), { execFn: reportExec(blockingReport, calls) });
    const meta = activeMeta({
      currentStage: "review",
      reviewRound: {
        index: 2,
        stageStartTime: 1000,
        enteredAt: 1000,
        pipelineId: "pipe-268-scan",
      },
    });
    const h = makeCtx(meta);
    await cmd.execute({ paths: [] }, h.ctx);
    const msg = h.notifications.find((m) => m.includes("routing to fix is deferred"));
    expect(msg).toBeDefined();
    expect(msg).toContain("If this review round concludes FAIL");
    expect(msg).not.toContain("re-routes automatically on executor settle");
    const audit = auditEvents.find((e) => e.stage === "quality_manual_scan_route_deferred");
    expect(audit?.level).toBe("warn");
    expect(audit?.message?.stage).toBe("review");
    expect(audit?.message?.blockingCount).toBe("1");
    expect(String(audit?.message?.reportPath)).toContain("quality-report-3.md");
  });

  it("review blocked without a review round does not route and audits quality_manual_scan_no_round", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const cmd = createPipelineCodeScanCommand(makeConfig(), { execFn: reportExec(blockingReport, calls) });
    const h = makeCtx(activeMeta({ currentStage: "review", reviewRound: undefined }));
    await cmd.execute({ paths: [] }, h.ctx);
    expect(routeCalls.length).toBe(0);
    expect(h.notifications.some((m) => m.includes("Review round not established yet"))).toBe(true);
    const audit = auditEvents.find((e) => e.stage === "quality_manual_scan_no_round");
    expect(audit?.level).toBe("warn");
    expect(audit?.message?.stage).toBe("review");
  });

  it("develop and fix blocked wake the model in-stage with no stage change", async () => {
    for (const stage of ["develop", "fix"] as const) {
      const calls: Array<{ cmd: string; args: string[] }> = [];
      const cmd = createPipelineCodeScanCommand(makeConfig(), { execFn: reportExec(blockingReport, calls) });
      const meta = activeMeta({ currentStage: stage, verifyAttempts: 2 });
      const h = makeCtx(meta);
      await cmd.execute({ paths: [] }, h.ctx);
      expect(h.wakes.length).toBe(1);
      expect(h.wakes[0].msg).toContain("Quality gate blocked");
      expect(h.wakes[0].opts).toEqual({ deliverAs: "followUp" });
      expect(routeCalls.length).toBe(0);
      expect(meta.currentStage).toBe(stage);
      expect(h.updates.length).toBe(0);
      const scanAudit = auditEvents.filter((e) => e.stage === "quality_manual_scan").at(-1);
      expect(scanAudit?.message?.routed).toBe(false);
      expect(scanAudit?.message?.stage).toBe(stage);
    }
  });

  it("develop blocked without pi falls back to notifying the detail with an audit", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const cmd = createPipelineCodeScanCommand(makeConfig(), { execFn: reportExec(blockingReport, calls) });
    const h = makeCtx(activeMeta({ currentStage: "develop" }), { withPi: false });
    await cmd.execute({ paths: [] }, h.ctx);
    expect(h.notifications.some((m) => m.includes("Quality gate blocked"))).toBe(true);
    expect(auditEvents.some((e) => e.stage === "quality_manual_scan_no_pi" && e.level === "warn")).toBe(true);
  });
});
