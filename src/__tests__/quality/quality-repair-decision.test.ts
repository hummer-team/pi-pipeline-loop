import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  decideRepair,
  parseIssueSelection,
  qualityIssueKey,
  type RepairDecisionDeps,
  type RepairDecisionUi,
} from "../../core/quality/repair-decision";
import { parseQualityReport, selectBlockingIssues } from "../../core/quality/report-parser";
import type { QualityIssue, QualityReport } from "../../core/quality/types";
import { __setSafeWriteAuditLogOverride } from "../../utils/auditLog";
import type { AuditLogLevel } from "../../types";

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

const rawReport = {
  dashboardUrl: "http://localhost:9000/dashboard?id=pi-pipeline",
  issues: [
    { severity: "BLOCKER", file: "src/a.ts", line: 1, rule: "sonar:S1", message: "blocker" },
    { severity: "CRITICAL", file: "src/b.ts", line: 2, rule: "sonar:S2", message: "critical b" },
    { severity: "CRITICAL", file: "src/d.ts", line: 4, rule: "sonar:S4", message: "critical d" },
    { severity: "MAJOR", file: "src/c.ts", line: 3, rule: "sonar:S3", message: "major" },
  ],
};

const report: QualityReport = parseQualityReport(JSON.stringify(rawReport), "json").report;
const blocking: QualityIssue[] = selectBlockingIssues(report, "high");

function makeUi(opts: {
  selects?: Array<string | undefined>;
  inputs?: Array<string | undefined>;
  confirms?: boolean[];
}): { ui: RepairDecisionUi; calls: { select: string[]; input: string[]; confirm: Array<{ message: string; detail?: string }>; notify: string[] } } {
  const selects = [...(opts.selects ?? [])];
  const inputs = [...(opts.inputs ?? [])];
  const confirms = [...(opts.confirms ?? [])];
  const calls = {
    select: [] as string[],
    input: [] as string[],
    confirm: [] as Array<{ message: string; detail?: string }>,
    notify: [] as string[],
  };
  const ui: RepairDecisionUi = {
    select: async (message) => {
      calls.select.push(message);
      return selects.shift();
    },
    input: async (message) => {
      calls.input.push(message);
      return inputs.shift();
    },
    confirm: async (message, detail) => {
      calls.confirm.push({ message, ...(detail !== undefined ? { detail } : {}) });
      return confirms.shift() ?? false;
    },
    notify: (msg) => {
      calls.notify.push(msg);
    },
  };
  return { ui, calls };
}

function makeDeps(ui: RepairDecisionUi, projectRoot?: string): RepairDecisionDeps {
  return {
    ui,
    reportPath: "docs/review/quality-report-2.md",
    meta: { pipelineId: "pipe-267-repair", currentStage: "develop" },
    ...(projectRoot ? { projectRoot } : {}),
  };
}

describe("decideRepair — menu actions", () => {
  it("returns fix-all for the Fix all option", async () => {
    const { ui, calls } = makeUi({ selects: ["Fix all"] });
    expect(await decideRepair(report, blocking, makeDeps(ui))).toEqual({ kind: "fix-all" });
    expect(calls.select.length).toBe(1);
    expect(calls.select[0]).toContain("3 blocking issue(s)");
    expect(calls.select[0]).toContain("Report: docs/review/quality-report-2.md");
    expect(calls.select[0]).toContain("http://localhost:9000/dashboard?id=pi-pipeline");
  });

  it("routes Filter through numeric input and confirm", async () => {
    const { ui, calls } = makeUi({ selects: ["Filter"], inputs: ["1,2"], confirms: [true] });
    const decision = await decideRepair(report, blocking, makeDeps(ui));
    expect(decision).toEqual({
      kind: "filter",
      keys: [blocking[0], blocking[1]].map(qualityIssueKey),
      indices: [1, 2],
    });
    expect(calls.confirm.length).toBe(1);
  });

  it("handles Skip with secondary confirmation and accepted-risk audit", async () => {
    const { ui, calls } = makeUi({ selects: ["Skip (accept risk)"], confirms: [true] });
    const decision = await decideRepair(report, blocking, makeDeps(ui));
    expect(decision).toEqual({ kind: "skip" });
    expect(calls.confirm.length).toBe(1);
    const audit = auditEvents.find((e) => e.stage === "quality_accepted_risk");
    expect(audit?.message?.scope).toBe("skip");
    expect(audit?.message?.count).toBe("3");
    expect(audit?.message?.reportPath).toBe("docs/review/quality-report-2.md");
  });

  it("returns to menu when Skip confirmation is declined", async () => {
    const { ui, calls } = makeUi({ selects: ["Skip (accept risk)", "Fix all"], confirms: [false] });
    const decision = await decideRepair(report, blocking, makeDeps(ui));
    expect(decision).toEqual({ kind: "fix-all" });
    expect(calls.select.length).toBe(2);
    expect(auditEvents.some((e) => e.stage === "quality_accepted_risk")).toBe(false);
  });

  it("handles Cancel with notify, quality_deferred audit and defer result", async () => {
    const { ui, calls } = makeUi({ selects: ["Cancel (defer)"] });
    const decision = await decideRepair(report, blocking, makeDeps(ui));
    expect(decision).toEqual({ kind: "defer" });
    expect(calls.notify).toContain(
      "Quality gate deferred — you will be asked again after the next settle.",
    );
    const audit = auditEvents.find((e) => e.stage === "quality_deferred");
    expect(audit?.message?.count).toBe("3");
    expect(audit?.message?.reportPath).toBe("docs/review/quality-report-2.md");
  });
});

describe("parseIssueSelection", () => {
  it("parses comma-separated and ranged indices", () => {
    expect(parseIssueSelection("1,3,5-7", 8)).toEqual([1, 3, 5, 6, 7]);
    expect(parseIssueSelection("2，4", 5)).toEqual([2, 4]);
  });

  it("returns null for out-of-range or malformed selections", () => {
    expect(parseIssueSelection("", 5)).toBeNull();
    expect(parseIssueSelection("0", 5)).toBeNull();
    expect(parseIssueSelection("6", 5)).toBeNull();
    expect(parseIssueSelection("4-2", 5)).toBeNull();
    expect(parseIssueSelection("abc", 5)).toBeNull();
    expect(parseIssueSelection("1-9", 5)).toBeNull();
  });
});

describe("decideRepair — Filter channels", () => {
  it("retries invalid numeric input at most 3 times before returning to the menu", async () => {
    const { ui, calls } = makeUi({
      selects: ["Filter", "Fix all"],
      inputs: ["99", "abc", "0"],
    });
    const decision = await decideRepair(report, blocking, makeDeps(ui));
    expect(decision).toEqual({ kind: "fix-all" });
    expect(calls.input.length).toBe(3);
    expect(calls.select.length).toBe(2);
    expect(calls.notify.some((m) => m.includes("Too many invalid selections"))).toBe(true);
  });

  it("reads marks from an edited report document and intersects with the blocking set", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pi-267-repair-doc-"));
    const doc = [
      "# Quality Report (round 1)",
      "Summary: 3 blocking / 4 total (threshold: high)",
      "",
      "## BLOCKER",
      "[1] BLOCKER src/a.ts:1 sonar:S1",
      "    blocker",
      "    需要修复: N",
      "## CRITICAL",
      "[2] CRITICAL src/b.ts:2 sonar:S2",
      "    critical b",
      "    需要修复: Y",
      "[3] CRITICAL src/d.ts:4 sonar:S4",
      "    critical d",
      "    需要修复: N",
      "## MAJOR",
      "[4] MAJOR src/c.ts:3 sonar:S3",
      "    major",
      "    需要修复: Y",
    ].join("\n");
    await writeFile(path.join(root, "edited.md"), doc, "utf-8");
    const { ui } = makeUi({ selects: ["Filter"], inputs: ["edited.md"], confirms: [true] });
    const decision = await decideRepair(report, blocking, makeDeps(ui, root));
    expect(decision).toEqual({
      kind: "filter",
      keys: [blocking[1]].map(qualityIssueKey),
      indices: [2],
    });
  });

  it("reads marks from an edited report in the ordered-list format", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pi-269-repair-doc-"));
    const doc = [
      "# Quality Report (round 1)",
      "Summary: 3 blocking / 4 total (threshold: high)",
      "",
      "## BLOCKER",
      "1. BLOCKER src/a.ts:1 sonar:S1",
      "    blocker",
      "    - Fix required: N",
      "## CRITICAL",
      "2. CRITICAL src/b.ts:2 sonar:S2",
      "    critical b",
      "    - Fix required: Y",
      "",
      "3. CRITICAL src/d.ts:4 sonar:S4",
      "    critical d",
      "    - Fix required: N",
      "## MAJOR",
      "4. MAJOR src/c.ts:3 sonar:S3",
      "    major",
      "    - Fix required: Y",
    ].join("\n");
    await writeFile(path.join(root, "edited-ordered.md"), doc, "utf-8");
    const { ui } = makeUi({ selects: ["Filter"], inputs: ["edited-ordered.md"], confirms: [true] });
    const decision = await decideRepair(report, blocking, makeDeps(ui, root));
    expect(decision).toEqual({
      kind: "filter",
      keys: [blocking[1]].map(qualityIssueKey),
      indices: [2],
    });
  });

  it("returns to the menu when the document selects no blocking issue", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pi-267-repair-doc-empty-"));
    const doc = [
      "Summary: 3 blocking / 4 total (threshold: high)",
      "[1] BLOCKER src/a.ts:1 sonar:S1",
      "    需要修复: N",
      "[2] CRITICAL src/b.ts:2 sonar:S2",
      "    需要修复: N",
      "[3] CRITICAL src/d.ts:4 sonar:S4",
      "    需要修复: N",
      "[4] MAJOR src/c.ts:3 sonar:S3",
      "    需要修复: Y",
    ].join("\n");
    await writeFile(path.join(root, "edited.md"), doc, "utf-8");
    const { ui, calls } = makeUi({
      selects: ["Filter", "Fix all"],
      inputs: ["edited.md"],
      confirms: [true],
    });
    const decision = await decideRepair(report, blocking, makeDeps(ui, root));
    expect(decision).toEqual({ kind: "fix-all" });
    expect(calls.notify.some((m) => m.includes("No blocking issues selected"))).toBe(true);
    expect(calls.confirm.length).toBe(0);
    expect(calls.select.length).toBe(2);
  });

  it("echoes count and first three issues in the confirmation preview", async () => {
    const fourBlocking = parseQualityReport(
      JSON.stringify({
        issues: [
          { severity: "BLOCKER", file: "src/a.ts", line: 1, rule: "r1", message: "m1" },
          { severity: "BLOCKER", file: "src/b.ts", line: 2, rule: "r2", message: "m2" },
          { severity: "BLOCKER", file: "src/c.ts", line: 3, rule: "r3", message: "m3" },
          { severity: "BLOCKER", file: "src/d.ts", line: 4, rule: "r4", message: "m4" },
        ],
      }),
      "json",
    ).report;
    const fourBlockingIssues = selectBlockingIssues(fourBlocking, "high");
    const { ui, calls } = makeUi({ selects: ["Filter"], inputs: ["1-4"], confirms: [true] });
    const decision = await decideRepair(fourBlocking, fourBlockingIssues, makeDeps(ui));
    expect(decision.kind).toBe("filter");
    const confirm = calls.confirm[0];
    expect(confirm.message).toContain("4 selected blocking issue(s)");
    expect(confirm.detail).toContain("[1] BLOCKER src/a.ts:1 r1");
    expect(confirm.detail).toContain("[2] BLOCKER src/b.ts:2 r2");
    expect(confirm.detail).toContain("[3] BLOCKER src/c.ts:3 r3");
    expect(confirm.detail).not.toContain("[4]");
  });
});
