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
  it("renders summary, full dashboard link, groups by rawLevel and defaults marks", () => {
    const md = renderHumanReport(sampleReport, { threshold: "high", round: 2 });
    expect(md).toContain("# Quality Report (round 2)");
    expect(md).toContain("Summary: 2 blocking / 3 total (threshold: high)");
    expect(md).toContain("Sonar: http://localhost:9000/dashboard?id=pi-pipeline");
    expect(md).toContain("## BLOCKER");
    expect(md).toContain("## CRITICAL");
    expect(md).toContain("## MAJOR");
    expect(md).toContain("[1] BLOCKER src/core/foo.ts:42 sonar:S1234");
    expect(md).toMatch(/\[1\][^\n]*\n\s+Null pointer risk[^\n]*\n\s+Fix required: Y/);
    expect(md).toMatch(/\[3\][^\n]*\n\s+major issue\n\s+Fix required: N/);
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
    expect(md).toContain("[1] error :0 r1");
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
