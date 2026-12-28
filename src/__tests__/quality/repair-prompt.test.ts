import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  renderQualityRepairPrompt,
  resolveQualityRepairDetail,
} from "../../core/quality/repair-prompt";
import { buildQualityFailureDetail } from "../../core/quality/feedback";
import { parseQualityReport, selectBlockingIssues } from "../../core/quality/report-parser";
import { resetPromptConfigCache } from "../../core/prompt-config";
import { __setSafeWriteAuditLogOverride } from "../../utils/auditLog";
import type { AuditLogLevel } from "../../types";

type AuditEvent = { stage: string; message?: Record<string, string | boolean>; level?: AuditLogLevel };
let auditEvents: AuditEvent[] = [];
let root = "";

const report = parseQualityReport(
  JSON.stringify({
    dashboardUrl: "http://localhost:9000/dashboard?id=pi-pipeline",
    issues: [
      { severity: "BLOCKER", file: "src/a.ts", line: 1, rule: "sonar:S1", message: "blocker message" },
      { severity: "CRITICAL", file: "src/b.ts", line: 2, rule: "sonar:S2", message: "second blocking" },
    ],
  }),
  "json",
).report;
const blocking = selectBlockingIssues(report, "high");

const BASE_OPTS = {
  maxIssuesInPrompt: 20,
  reportPath: "docs/review/quality-report-2.md",
  threshold: "high" as const,
};

async function writePromptYml(content: string, workDir = ".pi"): Promise<void> {
  const dir = path.join(root, workDir, "references");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "pipeline-stage-prompt.yml"), content, "utf-8");
  resetPromptConfigCache();
}

beforeEach(async () => {
  resetPromptConfigCache();
  auditEvents = [];
  __setSafeWriteAuditLogOverride(async (stage, message, level) => {
    auditEvents.push({ stage, message, level });
  });
  root = await mkdtemp(path.join(tmpdir(), "pi-268-repair-prompt-"));
});

afterEach(async () => {
  __setSafeWriteAuditLogOverride(null);
  resetPromptConfigCache();
  await rm(root, { recursive: true, force: true });
});

function fallbackAudits(): AuditEvent[] {
  return auditEvents.filter((e) => e.stage === "quality_repair_prompt_fallback");
}

describe("renderQualityRepairPrompt", () => {
  it("substitutes all five placeholders and preserves unknown tokens", () => {
    const rendered = renderQualityRepairPrompt(
      "count={issueCount} threshold={threshold} report={reportPath} url={dashboardUrl} keep={other}\n{issues}",
      {
        issueCount: 2,
        issues: "[1] BLOCKER x",
        reportPath: "docs/review/quality-report-2.md",
        dashboardUrl: "http://sonar/d",
        threshold: "high",
      },
    );
    expect(rendered).toBe(
      "count=2 threshold=high report=docs/review/quality-report-2.md url=http://sonar/d keep={other}\n[1] BLOCKER x",
    );
  });

  it("renders a missing dashboard URL as an empty string", () => {
    const rendered = renderQualityRepairPrompt("Sonar: {dashboardUrl}", {
      issueCount: 0,
      issues: "",
      reportPath: "r.md",
      threshold: "high",
    });
    expect(rendered).toBe("Sonar: ");
  });
});

describe("resolveQualityRepairDetail — strict-read fallback matrix", () => {
  it("renders a custom yml template with all placeholder data", async () => {
    await writePromptYml(
      "quality_repair_prompt: |\n  CUSTOM {issueCount}/{threshold} {reportPath} {dashboardUrl}\n  {issues}\n",
    );
    const detail = await resolveQualityRepairDetail(root, ".pi", report, blocking, BASE_OPTS);
    expect(detail).toContain(
      "CUSTOM 2/high docs/review/quality-report-2.md http://localhost:9000/dashboard?id=pi-pipeline",
    );
    expect(detail).toContain("[1] BLOCKER src/a.ts:1 sonar:S1 - blocker message");
    expect(detail).toContain("[2] CRITICAL src/b.ts:2 sonar:S2 - second blocking");
    expect(fallbackAudits()).toEqual([]);
  });

  it("respects a custom workDir when locating the yml", async () => {
    await writePromptYml("quality_repair_prompt: |\n  CUSTOM-WORKDIR {issues}\n", "custom-assets");
    const detail = await resolveQualityRepairDetail(root, "custom-assets", report, blocking, BASE_OPTS);
    expect(detail).toContain("CUSTOM-WORKDIR [1] BLOCKER");
  });

  it("falls back to the built-in detail without audit when the key or file is missing", async () => {
    const expected = buildQualityFailureDetail(report, blocking, {
      maxIssuesInPrompt: BASE_OPTS.maxIssuesInPrompt,
      reportPath: BASE_OPTS.reportPath,
      dashboardUrl: report.dashboardUrl,
    });
    // missing file
    expect(await resolveQualityRepairDetail(root, ".pi", report, blocking, BASE_OPTS)).toBe(expected);
    expect(fallbackAudits()).toEqual([]);
    // missing key
    await writePromptYml("some_other_key: |\n  hello\n");
    expect(await resolveQualityRepairDetail(root, ".pi", report, blocking, BASE_OPTS)).toBe(expected);
    expect(fallbackAudits()).toEqual([]);
  });

  it("falls back to the built-in detail with a warn audit for malformed config states", async () => {
    const expected = buildQualityFailureDetail(report, blocking, {
      maxIssuesInPrompt: BASE_OPTS.maxIssuesInPrompt,
      reportPath: BASE_OPTS.reportPath,
      dashboardUrl: report.dashboardUrl,
    });
    const cases: Array<{ name: string; yml: string; reason: string }> = [
      { name: "empty", yml: 'quality_repair_prompt: "   "\n', reason: "invalid-value:empty" },
      { name: "non-string", yml: "quality_repair_prompt: 123\n", reason: "invalid-value:non-string" },
      { name: "parse-error", yml: "quality_repair_prompt: [unclosed\n", reason: "parse-error" },
      { name: "shape-error", yml: "- just\n- a-list\n", reason: "shape-error" },
    ];
    for (const c of cases) {
      auditEvents = [];
      await writePromptYml(c.yml);
      const detail = await resolveQualityRepairDetail(root, ".pi", report, blocking, BASE_OPTS);
      expect(detail).toBe(expected);
      const audits = fallbackAudits();
      expect(audits.length).toBe(1);
      expect(audits[0].message?.reason).toBe(c.reason);
      expect(audits[0].level).toBe("warn");
    }
  });

  it("falls back with an audit when the template lacks the {issues} placeholder", async () => {
    await writePromptYml("quality_repair_prompt: |\n  Only {issueCount} issues\n");
    const detail = await resolveQualityRepairDetail(root, ".pi", report, blocking, BASE_OPTS);
    expect(detail).toContain("Quality gate blocked: 2 issue(s)");
    const audits = fallbackAudits();
    expect(audits.length).toBe(1);
    expect(audits[0].message?.reason).toBe("missing_issues_placeholder");
  });
});
