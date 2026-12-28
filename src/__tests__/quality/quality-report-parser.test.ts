import { describe, it, expect } from "bun:test";
import { parseQualityReport, selectBlockingIssues } from "../../core/quality/report-parser";

describe("parseQualityReport — SARIF", () => {
  it("normalizes results, preserves rawLevel, and sorts by severity then location", () => {
    const sarif = JSON.stringify({
      runs: [
        {
          results: [
            {
              ruleId: "sonar:Minor1",
              level: "note",
              message: { text: "minor issue" },
              locations: [{ physicalLocation: { artifactLocation: { uri: "src/b.ts" }, region: { startLine: 9 } } }],
            },
            {
              ruleId: "sonar:S1234",
              level: "error",
              properties: { sonarSeverity: "BLOCKER" },
              message: { text: "null pointer risk" },
              locations: [{ physicalLocation: { artifactLocation: { uri: "src/a.ts" }, region: { startLine: 42 } } }],
            },
            {
              ruleId: "sonar:S2",
              level: "error",
              message: { text: "syntax issue" },
              locations: [{ physicalLocation: { artifactLocation: { uri: "src/a.ts" }, region: { startLine: 7 } } }],
            },
          ],
        },
      ],
    });

    const { report, warnings } = parseQualityReport(sarif, "sarif");
    expect(warnings).toEqual([]);
    expect(report.issues.map((i) => i.index)).toEqual([1, 2, 3]);
    expect(report.issues[0]).toMatchObject({
      index: 1,
      severity: "blocker",
      rawLevel: "BLOCKER",
      file: "src/a.ts",
      line: 42,
      rule: "sonar:S1234",
      message: "null pointer risk",
    });
    expect(report.issues[1]).toMatchObject({
      index: 2,
      severity: "high",
      rawLevel: "error",
      file: "src/a.ts",
      line: 7,
    });
    expect(report.issues[2]).toMatchObject({
      index: 3,
      severity: "low",
      rawLevel: "note",
      file: "src/b.ts",
    });
  });

  it("maps SARIF levels and defaults missing level to info", () => {
    const sarif = JSON.stringify({
      runs: [
        {
          results: [
            { ruleId: "r1", level: "error", message: { text: "e" }, locations: [] },
            { ruleId: "r2", level: "warning", message: { text: "w" }, locations: [] },
            { ruleId: "r3", level: "note", message: { text: "n" }, locations: [] },
            { ruleId: "r4", level: "none", message: { text: "x" }, locations: [] },
            { ruleId: "r5", message: { text: "m" }, locations: [] },
          ],
        },
      ],
    });
    const { report, warnings } = parseQualityReport(sarif, "sarif");
    expect(warnings).toEqual([]);
    const byRule = new Map(report.issues.map((i) => [i.rule, i]));
    expect(byRule.get("r1")?.severity).toBe("high");
    expect(byRule.get("r2")?.severity).toBe("medium");
    expect(byRule.get("r3")?.severity).toBe("low");
    expect(byRule.get("r4")?.severity).toBe("info");
    expect(byRule.get("r4")?.rawLevel).toBe("none");
    expect(byRule.get("r5")?.severity).toBe("info");
    expect(byRule.get("r5")?.rawLevel).toBeUndefined();
  });

  it("lets sonarSeverity override level and warns on unknown values", () => {
    const sarif = JSON.stringify({
      runs: [
        {
          results: [
            {
              ruleId: "r1",
              level: "error",
              properties: { sonarSeverity: "critical" },
              message: { text: "c" },
            },
            {
              ruleId: "r2",
              level: "note",
              properties: { sonarSeverity: "MYSTERY" },
              message: { text: "u" },
            },
          ],
        },
      ],
    });
    const { report, warnings } = parseQualityReport(sarif, "sarif");
    const byRule = new Map(report.issues.map((i) => [i.rule, i]));
    expect(byRule.get("r1")?.severity).toBe("high");
    expect(byRule.get("r1")?.rawLevel).toBe("critical");
    expect(byRule.get("r2")?.severity).toBe("medium");
    expect(byRule.get("r2")?.rawLevel).toBe("MYSTERY");
    expect(warnings.some((w) => w.includes("MYSTERY"))).toBe(true);
  });
});

describe("parseQualityReport — minimal JSON", () => {
  it("normalizes Sonar native and normalized severities and keeps dashboardUrl", () => {
    const json = JSON.stringify({
      dashboardUrl: "http://localhost:9000/dashboard?id=pi-pipeline",
      issues: [
        { severity: "BLOCKER", file: "src/a.ts", line: 10, rule: "sonar:S1", message: "b" },
        { severity: "CRITICAL", file: "src/a.ts", line: 5, rule: "sonar:S2", message: "c" },
        { severity: "MAJOR", file: "src/b.ts", line: 1, rule: "sonar:S3", message: "m" },
        { severity: "MINOR", file: "src/c.ts", line: 2, rule: "sonar:S4", message: "n" },
        { severity: "INFO", file: "src/d.ts", line: 3, rule: "sonar:S5", message: "i" },
        { severity: "high", file: "src/a.ts", line: 1, rule: "r6", message: "h" },
      ],
    });
    const { report, warnings } = parseQualityReport(json, "json");
    expect(warnings).toEqual([]);
    expect(report.dashboardUrl).toBe("http://localhost:9000/dashboard?id=pi-pipeline");
    const byRule = new Map(report.issues.map((i) => [i.rule, i]));
    expect(byRule.get("sonar:S1")).toMatchObject({ severity: "blocker", rawLevel: "BLOCKER" });
    expect(byRule.get("sonar:S2")).toMatchObject({ severity: "high", rawLevel: "CRITICAL" });
    expect(byRule.get("sonar:S3")).toMatchObject({ severity: "medium", rawLevel: "MAJOR" });
    expect(byRule.get("sonar:S4")).toMatchObject({ severity: "low", rawLevel: "MINOR" });
    expect(byRule.get("sonar:S5")).toMatchObject({ severity: "info", rawLevel: "INFO" });
    expect(byRule.get("r6")).toMatchObject({ severity: "high", rawLevel: "high" });
    expect(report.issues[0].index).toBe(1);
  });

  it("maps unknown severity to medium with a warning", () => {
    const json = JSON.stringify({
      issues: [{ severity: "WEIRD", file: "a.ts", line: 1, rule: "r", message: "m" }],
    });
    const { report, warnings } = parseQualityReport(json, "json");
    expect(report.issues[0].severity).toBe("medium");
    expect(report.issues[0].rawLevel).toBe("WEIRD");
    expect(warnings.some((w) => w.includes("WEIRD"))).toBe(true);
  });
});

describe("parseQualityReport — invalid structures", () => {
  it("throws on malformed JSON", () => {
    expect(() => parseQualityReport("{not json", "json")).toThrow();
  });

  it("throws on missing required arrays or fields", () => {
    expect(() => parseQualityReport("{}", "json")).toThrow(/issues/);
    expect(() => parseQualityReport("{}", "sarif")).toThrow(/runs/);
    expect(() =>
      parseQualityReport(JSON.stringify({ issues: [{ severity: "high" }] }), "json"),
    ).toThrow(/issue\.file/);
  });
});

describe("selectBlockingIssues", () => {
  it("returns issues at or above the threshold preserving order", () => {
    const json = JSON.stringify({
      issues: [
        { severity: "CRITICAL", file: "a.ts", line: 1, rule: "r1", message: "m" },
        { severity: "MAJOR", file: "a.ts", line: 2, rule: "r2", message: "m" },
        { severity: "BLOCKER", file: "b.ts", line: 1, rule: "r3", message: "m" },
      ],
    });
    const { report } = parseQualityReport(json, "json");
    const blocking = selectBlockingIssues(report, "high");
    expect(blocking.map((i) => i.rule)).toEqual(["r3", "r1"]);
  });
});
