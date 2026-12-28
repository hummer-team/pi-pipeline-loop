import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { parseQualityConfig } from "../../core/quality/config";
import { mergeGateOutcome, runQualityGate } from "../../core/quality/gate";
import type { QualityGateDeps } from "../../core/quality/gate";
import type { QualityConfig, QualityGateOutcome } from "../../core/quality/types";
import { runVerification } from "../../core/auto-verifier";
import type { VerificationRunResult } from "../../core/auto-verifier";
import { makeTestConfig, makeTestMeta } from "../helpers";
import { __setSafeWriteAuditLogOverride } from "../../utils/auditLog";
import type { AuditLogLevel, ExecFn, ExecOptions } from "../../types";
import type { EmitFeedbackInput } from "../../core/feedback/envelope";

type AuditEvent = { stage: string; message?: Record<string, string | boolean>; level?: AuditLogLevel };
let auditEvents: AuditEvent[] = [];

beforeEach(() => {
  auditEvents = [];
  __setSafeWriteAuditLogOverride(async (stage, message, level) => {
    auditEvents.push({ stage, message, level });
  });
});

afterEach(() => {
  __setSafeWriteAuditLogOverride(null);
});

function makeQualityConfig(overrides: Record<string, unknown> = {}): QualityConfig {
  const { config } = parseQualityConfig({
    enabled: true,
    command: "scan-cmd --report out.json",
    probe: "probe-cmd --ping",
    reportPath: ".pi/quality-report.json",
    ...overrides,
  });
  return config!;
}

async function makeRoot(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "pi-267-quality-gate-"));
}

function makeCtx(root: string, reviewDir = "docs/review", round = 2) {
  return {
    projectRoot: root,
    reviewDir,
    round,
    meta: makeTestMeta({ pipelineId: `pipe-267-${Date.now()}-${Math.random()}`, currentStage: "develop" }),
  };
}

function makeExec(
  handler: (cmd: string, args: string[], cwd: string, opts?: ExecOptions) => Promise<{
    stdout: string;
    stderr: string;
    code: number;
    killed?: boolean;
  }>,
): ExecFn {
  return async (cmd, args, cwd, opts) => handler(cmd, args, cwd, opts);
}

function reportWriterExec(
  root: string,
  payload: unknown,
  onScan?: (opts?: ExecOptions) => void,
): ExecFn {
  return makeExec(async (cmd, _args, _cwd, opts) => {
    if (cmd === "probe-cmd") return { stdout: "", stderr: "", code: 0 };
    onScan?.(opts);
    await mkdir(path.join(root, ".pi"), { recursive: true });
    const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
    await writeFile(path.join(root, ".pi/quality-report.json"), raw, "utf-8");
    return { stdout: "", stderr: "", code: 0 };
  });
}

function probeFailExec(): ExecFn {
  return makeExec(async (cmd) => {
    if (cmd === "probe-cmd") return { stdout: "", stderr: "down", code: 1 };
    return { stdout: "", stderr: "", code: 0 };
  });
}

const passingReport = { issues: [] };
const blockingReport = {
  dashboardUrl: "http://localhost:9000/dashboard?id=pi-pipeline",
  issues: [
    { severity: "BLOCKER", file: "src/a.ts", line: 1, rule: "sonar:S1", message: "blocker message" },
    { severity: "CRITICAL", file: "src/b.ts", line: 2, rule: "sonar:S2", message: "x".repeat(200) },
    { severity: "CRITICAL", file: "src/c.ts", line: 3, rule: "sonar:S3", message: "third blocking" },
    { severity: "MAJOR", file: "src/d.ts", line: 4, rule: "sonar:S4", message: "non blocking" },
  ],
};

async function runDegradedSetup(execFn: ExecFn, qualityOverrides: Record<string, unknown> = {}) {
  const root = await makeRoot();
  const ctx = makeCtx(root);
  const outcome = await runQualityGate(makeQualityConfig(qualityOverrides), ctx, { execFn });
  return { root, ctx, outcome };
}

describe("runQualityGate — degraded exits", () => {
  it("degrades when the probe exits non-zero", async () => {
    const { outcome } = await runDegradedSetup(probeFailExec());
    expect(outcome.status).toBe("degraded");
    expect(outcome.failure).toBeUndefined();
    expect(outcome.reason).toContain("probe");
  });

  it("degrades when the scan exits non-zero", async () => {
    const execFn = makeExec(async (cmd) => {
      if (cmd === "probe-cmd") return { stdout: "", stderr: "", code: 0 };
      return { stdout: "", stderr: "scan failed", code: 2 };
    });
    const { outcome } = await runDegradedSetup(execFn);
    expect(outcome.status).toBe("degraded");
    expect(outcome.failure).toBeUndefined();
    expect(outcome.reason).toContain("code 2");
  });

  it("degrades when the scan is killed by timeout", async () => {
    const execFn = makeExec(async (cmd) => {
      if (cmd === "probe-cmd") return { stdout: "", stderr: "", code: 0 };
      return { stdout: "", stderr: "", code: 0, killed: true };
    });
    const { outcome } = await runDegradedSetup(execFn);
    expect(outcome.status).toBe("degraded");
    expect(outcome.failure).toBeUndefined();
    expect(outcome.reason).toContain("killed");
  });

  it("degrades when the report is missing after an exit-0 scan", async () => {
    const execFn = makeExec(async (cmd) => {
      if (cmd === "probe-cmd") return { stdout: "", stderr: "", code: 0 };
      return { stdout: "", stderr: "", code: 0 };
    });
    const { outcome } = await runDegradedSetup(execFn);
    expect(outcome.status).toBe("degraded");
    expect(outcome.failure).toBeUndefined();
    expect(outcome.reason).toContain("missing");
  });

  it("degrades when the report fails to parse", async () => {
    const root = await makeRoot();
    const execFn = reportWriterExec(root, "{invalid json");
    const outcome = await runQualityGate(makeQualityConfig(), makeCtx(root), { execFn });
    expect(outcome.status).toBe("degraded");
    expect(outcome.failure).toBeUndefined();
    expect(outcome.reason).toContain("parse failed");
  });

  it("removes a stale report before scanning so an exit-0 no-write scan degrades", async () => {
    const root = await makeRoot();
    await mkdir(path.join(root, ".pi"), { recursive: true });
    await writeFile(path.join(root, ".pi/quality-report.json"), JSON.stringify(passingReport), "utf-8");
    const execFn = makeExec(async (cmd) => {
      if (cmd === "probe-cmd") return { stdout: "", stderr: "", code: 0 };
      return { stdout: "", stderr: "", code: 0 };
    });
    const outcome = await runQualityGate(makeQualityConfig(), makeCtx(root), { execFn });
    expect(outcome.status).toBe("degraded");
    expect(outcome.failure).toBeUndefined();
    expect(outcome.reason).toContain("missing");
  });

  it("degrades when no execFn is available", async () => {
    const root = await makeRoot();
    const outcome = await runQualityGate(makeQualityConfig(), makeCtx(root), {});
    expect(outcome.status).toBe("degraded");
    expect(outcome.failure).toBeUndefined();
    expect(outcome.reason).toContain("pi.exec");
  });
});

describe("runQualityGate — pass and blocked", () => {
  it("passes and renders the human report when no issue reaches the threshold", async () => {
    const root = await makeRoot();
    const seenTimeouts: Array<number | undefined> = [];
    const execFn = reportWriterExec(
      root,
      { issues: [{ severity: "MAJOR", file: "src/a.ts", line: 1, rule: "r", message: "m" }] },
      (opts) => seenTimeouts.push(opts?.timeoutMs),
    );
    const config = makeQualityConfig({ timeoutMs: 12345 });
    const ctx = makeCtx(root);
    const outcome = await runQualityGate(config, ctx, { execFn });
    expect(outcome.status).toBe("pass");
    expect(outcome.blocking).toEqual([]);
    expect(outcome.failure).toBeUndefined();
    expect(outcome.reportPath).toBe(path.join("docs/review", "quality-report-2.md"));
    expect(seenTimeouts).toEqual([12345]);
    const md = await readFile(path.join(root, "docs/review/quality-report-2.md"), "utf-8");
    expect(md).toContain("# Quality Report (round 2)");
    expect(md).toContain("Summary: 0 blocking / 1 total (threshold: high)");
  });

  it("produces one countable failure with capped list, path, link and truncated message", async () => {
    const root = await makeRoot();
    const outcome = await runQualityGate(
      makeQualityConfig({ maxIssuesInPrompt: 2 }),
      makeCtx(root),
      { execFn: reportWriterExec(root, blockingReport) },
    );
    expect(outcome.status).toBe("blocked");
    expect(outcome.failure?.ruleType).toBe("quality");
    expect(outcome.failure?.nonCountable).toBeUndefined();
    const detail = outcome.failure?.detail ?? "";
    expect(detail).toContain("[1] BLOCKER src/a.ts:1 sonar:S1");
    expect(detail).toContain("[2] CRITICAL src/b.ts:2 sonar:S2");
    expect(detail).not.toContain("[3]");
    expect(detail).toContain("and 1 more");
    expect(detail).toContain(`Report: ${path.join("docs/review", "quality-report-2.md")}`);
    expect(detail).toContain("http://localhost:9000/dashboard?id=pi-pipeline");
    expect(detail).toContain("x".repeat(117) + "...");
    expect(detail).not.toContain("x".repeat(121));
  });
});

describe("runQualityGate — feedback traces and fallbacks", () => {
  it("emits feedback, notify and wake on degradation", async () => {
    const root = await makeRoot();
    const emitted: EmitFeedbackInput[] = [];
    const notified: string[] = [];
    const woken: string[] = [];
    const deps: QualityGateDeps = {
      execFn: probeFailExec(),
      emitFeedback: async (input) => {
        emitted.push(input);
      },
      notify: (msg) => notified.push(msg),
      wake: async (text) => {
        woken.push(text);
      },
    };
    const outcome = await runQualityGate(makeQualityConfig(), makeCtx(root), deps);
    expect(outcome.status).toBe("degraded");
    expect(emitted.length).toBe(1);
    expect(emitted[0].envelope.code).toBe("QUALITY_SCANNER_DEGRADED");
    expect(Object.values(emitted[0].envelope).every((v) => typeof v === "string" && v.length > 0)).toBe(true);
    expect(notified.length).toBe(1);
    expect(woken.length).toBe(1);
    expect(auditEvents.some((e) => e.stage === "quality_scanner_degraded" && e.level === "warn")).toBe(true);
  });

  it("audits degradation only when qualityUi and session are missing", async () => {
    const root = await makeRoot();
    const outcome = await runQualityGate(makeQualityConfig(), makeCtx(root), {
      execFn: probeFailExec(),
    });
    expect(outcome.status).toBe("degraded");
    const stages = auditEvents.map((e) => e.stage);
    expect(stages).toContain("quality_scanner_degraded");
    expect(stages).toContain("feedback_emitted");
    expect(stages).toContain("feedback_marker_skipped");
    expect(stages).toContain("quality_feedback_channel_missing");
  });

  it("falls back to auto with an audit event when ask has no interactive UI", async () => {
    const root = await makeRoot();
    const outcome = await runQualityGate(
      makeQualityConfig({ repairMode: "ask" }),
      makeCtx(root),
      { execFn: reportWriterExec(root, blockingReport) },
    );
    expect(outcome.status).toBe("blocked");
    expect(auditEvents.some((e) => e.stage === "quality_ask_fallback_auto")).toBe(true);
  });
});

describe("mergeGateOutcome", () => {
  const blockedOutcome: QualityGateOutcome = {
    status: "blocked",
    failure: { ruleType: "quality", detail: "quality blocked" },
  };
  const base: VerificationRunResult = { rulePassed: true, ruleMissing: [] };

  it("leaves pass, skipped and degraded results untouched", () => {
    for (const status of ["pass", "skipped", "degraded"] as const) {
      const result = { ...base };
      expect(mergeGateOutcome(result, { status })).toBe(result);
    }
  });

  it("synthesizes structuredResult when the base short-circuited (DR-2-1)", () => {
    const merged = mergeGateOutcome(base, blockedOutcome);
    expect(merged.rulePassed).toBe(false);
    expect(merged.structuredResult?.passed).toBe(false);
    expect(merged.structuredResult?.failures).toEqual([
      { ruleType: "quality", detail: "quality blocked" },
    ]);
    expect(merged.verifyResult?.overallPassed).toBe(false);
  });

  it("appends to an existing structuredResult failure list", () => {
    const result: VerificationRunResult = {
      rulePassed: true,
      ruleMissing: [],
      structuredResult: { passed: true, failures: [{ ruleType: "fileContentPattern", detail: "existing" }] },
    };
    const merged = mergeGateOutcome(result, blockedOutcome);
    expect(merged.structuredResult?.failures.map((f) => f.ruleType)).toEqual(["fileContentPattern", "quality"]);
  });

  it("propagates nonCountable for deferred outcomes", () => {
    const merged = mergeGateOutcome(base, {
      status: "deferred",
      failure: { ruleType: "quality", detail: "deferred", nonCountable: true },
    });
    expect(merged.structuredResult?.failures[0].nonCountable).toBe(true);
    expect(merged.rulePassed).toBe(false);
  });
});

describe("quality gate trigger wiring", () => {
  it("runs on verify.require=false develop stage and blocks via synthesized structuredResult", async () => {
    const root = await makeRoot();
    const config = makeTestConfig({ projectRoot: root, quality: makeQualityConfig() });
    config.stages.develop.verify = { require: false };
    const meta = makeTestMeta({ currentStage: "develop", verifyAttempts: 0 });
    const result = await runVerification(config, meta, [], {
      execFn: reportWriterExec(root, blockingReport),
    });
    expect(result.rulePassed).toBe(false);
    expect(result.structuredResult?.passed).toBe(false);
    expect(result.structuredResult?.failures.length).toBe(1);
    expect(result.structuredResult?.failures[0].ruleType).toBe("quality");
  });

  it("does not run for a non-gate stage or a disabled quality block", async () => {
    const root = await makeRoot();
    let calls = 0;
    const execFn = makeExec(async () => {
      calls += 1;
      return { stdout: "", stderr: "", code: 0 };
    });

    const enabledConfig = makeTestConfig({ projectRoot: root, quality: makeQualityConfig() });
    enabledConfig.stages.review.verify = { require: false };
    await runVerification(
      enabledConfig,
      makeTestMeta({ currentStage: "review" }),
      [],
      { execFn },
    );
    expect(calls).toBe(0);

    const disabledConfig = makeTestConfig({
      projectRoot: root,
      quality: makeQualityConfig({ enabled: false }),
    });
    disabledConfig.stages.develop.verify = { require: false };
    await runVerification(
      disabledConfig,
      makeTestMeta({ currentStage: "develop" }),
      [],
      { execFn },
    );
    expect(calls).toBe(0);
  });
});
