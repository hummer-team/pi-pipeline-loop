import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { parseQualityConfig } from "../../core/quality/config";
import { mergeGateOutcome, runQualityGate } from "../../core/quality/gate";
import { resetPromptConfigCache } from "../../core/prompt-config";
import type { QualityGateDeps } from "../../core/quality/gate";
import type { QualityConfig, QualityGateOutcome } from "../../core/quality/types";
import { runVerification } from "../../core/auto-verifier";
import type { VerificationRunResult } from "../../core/auto-verifier";
import { makeTestConfig, makeTestMeta } from "../helpers";
import { __setSafeWriteAuditLogOverride } from "../../utils/auditLog";
import type { AuditLogLevel, ExecFn, ExecOptions, SessionMeta } from "../../types";
import type { QualityUi } from "../../core/quality/types";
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

describe("runQualityGate — scan diagnostics", () => {
  it("records stderr tail and failure class in the degraded audit payload", async () => {
    const root = await makeRoot();
    const execFn = makeExec(async (cmd) => {
      if (cmd === "probe-cmd") return { stdout: "", stderr: "", code: 0 };
      return {
        stdout: "",
        stderr: "org.eclipse.jgit.errors.MissingObjectException: Missing blob deadbeef",
        code: 1,
      };
    });
    const notified: string[] = [];
    const outcome = await runQualityGate(makeQualityConfig(), makeCtx(root), {
      execFn,
      emitFeedback: async () => {},
      notify: (msg) => notified.push(msg),
    });
    expect(outcome.status).toBe("degraded");
    const degraded = auditEvents.find((e) => e.stage === "quality_scanner_degraded");
    expect(degraded?.message?.failureClass).toBe("jgit_missing_blob");
    expect(String(degraded?.message?.stderrTail)).toContain("MissingObjectException");
    expect(notified[0]).toContain("Quality gate degraded:");
    expect(notified[0]).toContain("Step 1.");
  });

  it("short-circuits with guidance when the configured script is missing", async () => {
    const root = await makeRoot();
    let calls = 0;
    const execFn = makeExec(async () => {
      calls += 1;
      return { stdout: "", stderr: "", code: 0 };
    });
    const notified: string[] = [];
    const outcome = await runQualityGate(
      makeQualityConfig({
        command: "node .pi/references/quality/quality-check.mjs --report .pi/quality-report.json",
      }),
      makeCtx(root),
      {
        execFn,
        emitFeedback: async () => {},
        notify: (msg) => notified.push(msg),
      },
    );
    expect(calls).toBe(0);
    expect(outcome.status).toBe("degraded");
    expect(outcome.reason).toContain("scan script missing");
    expect(outcome.reason).toContain(".pi/references/quality/quality-check.mjs");
    expect(notified[0]).toContain("Step 1.");
    const degraded = auditEvents.find((e) => e.stage === "quality_scanner_degraded");
    expect(degraded?.message?.failureClass).toBe("script_missing");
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

function makeSession(meta: SessionMeta) {
  const updates: Array<Partial<SessionMeta>> = [];
  return {
    session: {
      updateMeta: (patch: Partial<SessionMeta>) => {
        updates.push(patch);
        Object.assign(meta, patch);
        return meta;
      },
    },
    updates,
  };
}

const KEY1 = "sonar:S1|src/a.ts|1";
const KEY2 = "sonar:S2|src/b.ts|2";
const KEY3 = "sonar:S3|src/c.ts|3";

describe("quality gate — selection filtering and ask mode", () => {
  it("re-verify with a valid selection blocks only selected keys", async () => {
    const root = await makeRoot();
    const meta = makeTestMeta({ currentStage: "develop", stageStartTime: 1000 });
    meta.qualitySelection = { stage: "develop", stageStartTime: 1000, keys: [KEY2], reportRound: 1 };
    const outcome = await runQualityGate(
      makeQualityConfig(),
      { projectRoot: root, reviewDir: "docs/review", round: 2, meta },
      { execFn: reportWriterExec(root, blockingReport), ...makeSession(meta) },
    );
    expect(outcome.status).toBe("blocked");
    expect(outcome.blocking?.map((i) => i.index)).toEqual([2]);
    expect(outcome.failure?.detail).toContain("[2] CRITICAL src/b.ts:2");
    expect(outcome.failure?.detail).not.toContain("[1] BLOCKER");
    expect(outcome.report?.issues.length).toBe(4);
  });

  it("passes and clears selection when selected keys disappear", async () => {
    const root = await makeRoot();
    const meta = makeTestMeta({ currentStage: "develop", stageStartTime: 1000 });
    meta.qualitySelection = { stage: "develop", stageStartTime: 1000, keys: ["sonar:S9|src/z.ts|9"], reportRound: 1 };
    const session = makeSession(meta);
    const outcome = await runQualityGate(
      makeQualityConfig(),
      { projectRoot: root, reviewDir: "docs/review", round: 2, meta },
      { execFn: reportWriterExec(root, blockingReport), ...session },
    );
    expect(outcome.status).toBe("pass");
    expect(outcome.failure).toBeUndefined();
    expect(session.updates.some((u) => u.qualitySelection === undefined)).toBe(true);
  });

  it("treats line drift as resolved and clears the selection", async () => {
    const root = await makeRoot();
    const meta = makeTestMeta({ currentStage: "develop", stageStartTime: 1000 });
    // Same rule/file as KEY2 but line drifted from 2 to 1.
    meta.qualitySelection = { stage: "develop", stageStartTime: 1000, keys: ["sonar:S2|src/b.ts|1"], reportRound: 1 };
    const session = makeSession(meta);
    const outcome = await runQualityGate(
      makeQualityConfig(),
      { projectRoot: root, reviewDir: "docs/review", round: 2, meta },
      { execFn: reportWriterExec(root, blockingReport), ...session },
    );
    expect(outcome.status).toBe("pass");
    expect(session.updates.some((u) => u.qualitySelection === undefined)).toBe(true);
  });

  it("ignores and clears a stale selection from another stage or visit", async () => {
    const root = await makeRoot();
    const cases = [
      { stage: "fix", stageStartTime: 1000 },
      { stage: "develop", stageStartTime: 999 },
    ];
    for (const stale of cases) {
      const meta = makeTestMeta({ currentStage: "develop", stageStartTime: 1000 });
      meta.qualitySelection = { ...stale, keys: [KEY2], reportRound: 1 };
      const session = makeSession(meta);
      const outcome = await runQualityGate(
        makeQualityConfig(),
        { projectRoot: root, reviewDir: "docs/review", round: 2, meta },
        { execFn: reportWriterExec(root, blockingReport), ...session },
      );
      expect(outcome.status).toBe("blocked");
      expect(outcome.blocking?.length).toBe(3);
      expect(session.updates.some((u) => u.qualitySelection === undefined)).toBe(true);
    }
  });

  it("filter persists selection, audits excluded blocking issues and narrows the failure", async () => {
    const root = await makeRoot();
    const meta = makeTestMeta({ currentStage: "develop", stageStartTime: 555 });
    const session = makeSession(meta);
    const ui: QualityUi = {
      hasInteractiveUi: true,
      select: async () => "Filter",
      input: async () => "1",
      confirm: async () => true,
      notify: () => {},
    };
    const outcome = await runQualityGate(
      makeQualityConfig({ repairMode: "ask" }),
      { projectRoot: root, reviewDir: "docs/review", round: 2, meta },
      { execFn: reportWriterExec(root, blockingReport), ui, ...session },
    );
    expect(outcome.status).toBe("blocked");
    expect(outcome.blocking?.map((i) => i.index)).toEqual([1]);
    const written = session.updates.find((u) => u.qualitySelection !== undefined)?.qualitySelection;
    expect(written).toEqual({
      stage: "develop",
      stageStartTime: 555,
      keys: [KEY1],
      reportRound: 2,
    });
    const riskAudit = auditEvents.find(
      (e) => e.stage === "quality_accepted_risk" && e.message?.scope === "filter-excluded",
    );
    expect(riskAudit?.message?.count).toBe("2");
    expect(riskAudit?.message?.keys).toContain(KEY2);
    expect(riskAudit?.message?.keys).toContain(KEY3);
    expect(riskAudit?.message?.reportPath).toBe(path.join("docs/review", "quality-report-2.md"));
    expect(outcome.failure?.detail).not.toContain("[2] CRITICAL");
  });

  it("defer produces a non-countable failure and records quality_deferred", async () => {
    const root = await makeRoot();
    const meta = makeTestMeta({ currentStage: "develop" });
    const ui: QualityUi = {
      hasInteractiveUi: true,
      select: async () => "Cancel (defer)",
      input: async () => undefined,
      confirm: async () => false,
      notify: () => {},
    };
    const outcome = await runQualityGate(
      makeQualityConfig({ repairMode: "ask" }),
      { projectRoot: root, reviewDir: "docs/review", round: 2, meta },
      { execFn: reportWriterExec(root, blockingReport), ui },
    );
    expect(outcome.status).toBe("deferred");
    expect(outcome.failure).toEqual({
      ruleType: "quality",
      detail: "quality gate deferred by user; re-decide on next settle",
      nonCountable: true,
    });
    expect(auditEvents.some((e) => e.stage === "quality_deferred")).toBe(true);
  });

  it("skip clears selection, records accepted risk and produces no failure", async () => {
    const root = await makeRoot();
    const meta = makeTestMeta({ currentStage: "develop", stageStartTime: 777 });
    const session = makeSession(meta);
    const ui: QualityUi = {
      hasInteractiveUi: true,
      select: async () => "Skip (accept risk)",
      input: async () => undefined,
      confirm: async () => true,
      notify: () => {},
    };
    const outcome = await runQualityGate(
      makeQualityConfig({ repairMode: "ask" }),
      { projectRoot: root, reviewDir: "docs/review", round: 2, meta },
      { execFn: reportWriterExec(root, blockingReport), ui, ...session },
    );
    expect(outcome.status).toBe("pass");
    expect(outcome.failure).toBeUndefined();
    expect(session.updates.some((u) => u.qualitySelection === undefined)).toBe(true);
    const riskAudit = auditEvents.find(
      (e) => e.stage === "quality_accepted_risk" && e.message?.scope === "skip",
    );
    expect(riskAudit?.message?.count).toBe("3");
  });
});

describe("quality gate — scan scope wiring", () => {
  it("skips on incremental empty diff without scanning or deleting the previous report", async () => {
    const root = await makeRoot();
    await mkdir(path.join(root, "docs/review"), { recursive: true });
    const oldReport = path.join(root, "docs/review/quality-report-2.md");
    await writeFile(oldReport, "previous report", "utf-8");
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const execFn = makeExec(async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "git") return { stdout: "", stderr: "", code: 0 };
      return { stdout: "", stderr: "", code: 0 };
    });
    const meta = makeTestMeta({ currentStage: "develop", qualityBaselineCommit: "abc123" });
    const outcome = await runQualityGate(
      makeQualityConfig({ scanScope: "incremental" }),
      { projectRoot: root, reviewDir: "docs/review", round: 2, meta },
      { execFn },
    );
    expect(outcome).toEqual({ status: "skipped", reason: "empty_diff" });
    expect(calls.some((c) => c.cmd === "scan-cmd")).toBe(false);
    expect(calls.some((c) => c.cmd === "probe-cmd")).toBe(false);
    expect(await readFile(oldReport, "utf-8")).toBe("previous report");
    expect(auditEvents.some((e) => e.stage === "quality_scan_skipped_empty_diff")).toBe(true);
  });

  it("passes --files to the scan command in incremental files mode", async () => {
    const root = await makeRoot();
    const scanArgs: string[][] = [];
    let wroteReport = false;
    const execFn = makeExec(async (cmd, args) => {
      if (cmd === "git") {
        if (args[0] === "diff") return { stdout: "src/a.ts\n", stderr: "", code: 0 };
        return { stdout: "", stderr: "", code: 0 };
      }
      if (cmd === "probe-cmd") return { stdout: "", stderr: "", code: 0 };
      scanArgs.push(args);
      if (!wroteReport) {
        wroteReport = true;
        await mkdir(path.join(root, ".pi"), { recursive: true });
        await writeFile(path.join(root, ".pi/quality-report.json"), JSON.stringify(passingReport), "utf-8");
      }
      return { stdout: "", stderr: "", code: 0 };
    });
    const meta = makeTestMeta({ currentStage: "develop", qualityBaselineCommit: "abc123" });
    const outcome = await runQualityGate(
      makeQualityConfig({ scanScope: "incremental" }),
      { projectRoot: root, reviewDir: "docs/review", round: 2, meta },
      { execFn },
    );
    expect(outcome.status).toBe("pass");
    expect(scanArgs[0]).toEqual(["--report", "out.json", "--files", "src/a.ts"]);
  });

  it("lets explicit paths override scanScope=project", async () => {
    const root = await makeRoot();
    await mkdir(path.join(root, "src"), { recursive: true });
    const scanArgs: string[][] = [];
    const execFn = makeExec(async (cmd, args) => {
      if (cmd === "probe-cmd") return { stdout: "", stderr: "", code: 0 };
      scanArgs.push(args);
      await mkdir(path.join(root, ".pi"), { recursive: true });
      await writeFile(path.join(root, ".pi/quality-report.json"), JSON.stringify(passingReport), "utf-8");
      return { stdout: "", stderr: "", code: 0 };
    });
    const outcome = await runQualityGate(
      makeQualityConfig({ scanScope: "project" }),
      { projectRoot: root, reviewDir: "docs/review", round: 2, meta: makeTestMeta(), explicitPaths: ["src"] },
      { execFn },
    );
    expect(outcome.status).toBe("pass");
    expect(scanArgs[0]).toEqual(["--report", "out.json", "--files", "src"]);
  });

  it("tags gate audit events with the configured trigger", async () => {
    const root = await makeRoot();
    const outcome = await runQualityGate(
      makeQualityConfig(),
      {
        projectRoot: root,
        reviewDir: "docs/review",
        round: 2,
        meta: makeTestMeta(),
        trigger: "manual-scan",
      },
      { execFn: reportWriterExec(root, passingReport) },
    );
    expect(outcome.status).toBe("pass");
    const passAudit = auditEvents.find((e) => e.stage === "quality_gate_pass");
    expect(passAudit?.message?.trigger).toBe("manual-scan");
  });
});

describe("quality gate — configurable repair prompt", () => {
  it("uses a custom quality_repair_prompt template for the blocked detail", async () => {
    const root = await makeRoot();
    await mkdir(path.join(root, ".pi/references"), { recursive: true });
    await writeFile(
      path.join(root, ".pi/references/pipeline-stage-prompt.yml"),
      "quality_repair_prompt: |\n  CUSTOM blocked: {issueCount} at {threshold} ({reportPath})\n  {issues}\n",
      "utf-8",
    );
    resetPromptConfigCache();
    try {
      const outcome = await runQualityGate(
        makeQualityConfig(),
        makeCtx(root),
        { execFn: reportWriterExec(root, blockingReport) },
      );
      expect(outcome.status).toBe("blocked");
      const detail = outcome.failure?.detail ?? "";
      expect(detail).toContain("CUSTOM blocked: 3 at high (docs/review/quality-report-2.md)");
      expect(detail).toContain("[1] BLOCKER src/a.ts:1 sonar:S1");
    } finally {
      resetPromptConfigCache();
    }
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
