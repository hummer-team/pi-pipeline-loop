import { describe, it, expect } from "bun:test";
import { parseQualityReport } from "../../core/quality/report-parser";
import { parseRepairMarks, renderHumanReport } from "../../core/quality/report-renderer";

const sampleReport = parseQualityReport(
  JSON.stringify({
    dashboardUrl: "http://localhost:9000/dashboard?id=pi-pipeline",
    issues: [
      { severity: "BLOCKER", file: "src/core/foo.ts", line: 42, rule: "sonar:S1234", message: "Null pointer risk: 'x' may be undefined" },
      { severity: "CRITICAL", file: "src/a.ts", line: 1, rule: "sonar:S2", message: "critical issue" },
      { severity: "MAJOR", file: "src/b.ts", line: 2, rule: "sonar:S3", message: "major issue" },
    ],
  }),
  "json",
).report;

describe("renderHumanReport", () => {
  it("renders summary, full dashboard link, ordered grouped entries with global indices and default marks", () => {
    const md = renderHumanReport(sampleReport, { threshold: "high", round: 2 });
    expect(md).toContain("# Quality Report (round 2)");
    expect(md).toContain("Summary: 2 blocking / 3 total (threshold: high)");
    expect(md).toContain("Sonar: http://localhost:9000/dashboard?id=pi-pipeline");
    expect(md).toContain("## BLOCKER");
    expect(md).toContain("## CRITICAL");
    expect(md).toContain("## MAJOR");
    expect(md).toContain("1. BLOCKER src/core/foo.ts:42 sonar:S1234");
    expect(md).toMatch(/1\. BLOCKER[^\n]*\n    Null pointer risk[^\n]*\n    - Fix required: Y/);
    expect(md).toContain("2. CRITICAL src/a.ts:1 sonar:S2");
    expect(md).toContain("3. MAJOR src/b.ts:2 sonar:S3");
    expect(md).toMatch(/3\. MAJOR[^\n]*\n    major issue\n    - Fix required: N/);
    expect(md).not.toContain("需要修复");
  });

  it("uses the option dashboardUrl override and omits the link when absent", () => {
    const noUrlReport = parseQualityReport(
      JSON.stringify({ issues: [{ severity: "INFO", file: "a.ts", line: 1, rule: "r", message: "m" }] }),
      "json",
    ).report;
    const withOverride = renderHumanReport(noUrlReport, {
      threshold: "high",
      round: 1,
      dashboardUrl: "http://sonar/project",
    });
    expect(withOverride).toContain("Sonar: http://sonar/project");
    const withoutUrl = renderHumanReport(noUrlReport, { threshold: "high", round: 1 });
    expect(withoutUrl).not.toContain("Sonar:");
  });

  it("groups SARIF native level verbatim and falls back to normalized name when rawLevel is absent", () => {
    const sarifReport = parseQualityReport(
      JSON.stringify({
        runs: [
          {
            results: [
              { ruleId: "r1", level: "error", message: { text: "sarif error" } },
              { ruleId: "r2", message: { text: "no level" } },
            ],
          },
        ],
      }),
      "sarif",
    ).report;
    const md = renderHumanReport(sarifReport, { threshold: "high", round: 1 });
    expect(md).toContain("## error");
    expect(md).toContain("## INFO");
    expect(md).toContain("1. error :0 r1");
  });
});

describe("parseRepairMarks", () => {
  it("round-trips the rendered report using blocking defaults", () => {
    const md = renderHumanReport(sampleReport, { threshold: "high", round: 1 });
    const { marks, warnings } = parseRepairMarks(md);
    expect(warnings).toEqual([]);
    expect(marks.get(1)).toBe(true);
    expect(marks.get(2)).toBe(true);
    expect(marks.get(3)).toBe(false);
  });

  it("reads the legacy Chinese marker as a compatibility alias", () => {
    const md = [
      "# Quality Report (round 1)",
      "Summary: 1 blocking / 2 total (threshold: high)",
      "",
      "## CRITICAL",
      "[1] CRITICAL src/a.ts:1 sonar:S1",
      "    critical issue",
      "    - 需要修复： n",
      "",
      "## MAJOR",
      "[2] MAJOR src/b.ts:2 sonar:S2",
      "    major issue",
      "    需要修复: yes",
    ].join("\n");
    const { marks, warnings } = parseRepairMarks(md);
    expect(marks.get(1)).toBe(false);
    expect(marks.get(2)).toBe(false);
    expect(warnings.some((w) => w.includes("yes"))).toBe(true);
  });

  it("tolerates English case, full-width colon, list prefixes and user edits", () => {
    const md = [
      "# Quality Report (round 1)",
      "Summary: 1 blocking / 2 total (threshold: high)",
      "",
      "## CRITICAL",
      "[1] CRITICAL src/a.ts:1 sonar:S1",
      "    critical issue",
      "    - fix required： n",
      "",
      "## MAJOR",
      "[2] MAJOR src/b.ts:2 sonar:S2",
      "    major issue",
      "    FIX REQUIRED: Y",
    ].join("\n");
    const { marks, warnings } = parseRepairMarks(md);
    expect(marks.get(1)).toBe(false);
    expect(marks.get(2)).toBe(true);
    expect(warnings).toEqual([]);
  });

  it("reads mixed ordered and legacy entry formats consistently", () => {
    const md = [
      "Summary: 1 blocking / 3 total (threshold: high)",
      "## BLOCKER",
      "1. BLOCKER src/a.ts:1 sonar:S1",
      "    blocker issue",
      "    - Fix required: N",
      "",
      "[2] CRITICAL src/b.ts:2 sonar:S2",
      "    critical issue",
      "    - Fix required: Y",
      "## MAJOR",
      "3. MAJOR src/c.ts:3 sonar:S3",
      "    major issue",
      "    - Fix required: Y",
    ].join("\n");
    const { marks, warnings } = parseRepairMarks(md);
    expect(warnings).toEqual([]);
    expect(marks.get(1)).toBe(false);
    expect(marks.get(2)).toBe(true);
    expect(marks.get(3)).toBe(true);
  });

  it("does not treat an indented message line starting with a digit as a new entry", () => {
    const md = [
      "Summary: 1 blocking / 1 total (threshold: high)",
      "## BLOCKER",
      "1. BLOCKER src/a.ts:1 sonar:S1",
      "    2. this is the issue message, not a new entry",
      "    - Fix required: N",
    ].join("\n");
    const { marks, warnings } = parseRepairMarks(md);
    expect(warnings).toEqual([]);
    expect([...marks.keys()]).toEqual([1]);
    expect(marks.get(1)).toBe(false);
  });

  it("falls back to defaults for a missing mark in the ordered format", () => {
    const md = [
      "Summary: 1 blocking / 2 total (threshold: high)",
      "## BLOCKER",
      "1. BLOCKER src/a.ts:1 sonar:S1",
      "    blocker issue",
      "## MAJOR",
      "2. MAJOR src/b.ts:2 sonar:S2",
      "    major issue",
    ].join("\n");
    const { marks, warnings } = parseRepairMarks(md);
    expect(marks.get(1)).toBe(true);
    expect(marks.get(2)).toBe(false);
    expect(warnings.filter((w) => w.includes("missing repair mark")).length).toBe(2);
  });

  it("falls back to defaults with warnings for missing marks", () => {
    const md = [
      "Summary: 1 blocking / 2 total (threshold: high)",
      "## BLOCKER",
      "[1] BLOCKER src/a.ts:1 sonar:S1",
      "    blocker issue",
      "## MAJOR",
      "[2] MAJOR src/b.ts:2 sonar:S2",
      "    major issue",
    ].join("\n");
    const { marks, warnings } = parseRepairMarks(md);
    expect(marks.get(1)).toBe(true);
    expect(marks.get(2)).toBe(false);
    expect(warnings.filter((w) => w.includes("missing repair mark")).length).toBe(2);
  });
});
