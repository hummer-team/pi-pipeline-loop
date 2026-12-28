import { describe, it, expect, beforeAll } from "bun:test";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

interface NormalizedIssue {
  severity: string;
  file: string;
  line: number;
  rule: string;
  message: string;
}

interface QualityCheckModule {
  normalizeSonarIssues(rawIssues: unknown[], projectKey: string): NormalizedIssue[];
  buildDashboardUrl(hostUrl: string, projectKey: string): string;
  aggregateSonarIssuePages(pages: Array<{ issues?: unknown[] }>, projectKey: string): NormalizedIssue[];
  parseReportTaskProperties(content: string): Record<string, string>;
}

const SCRIPT_PATH = path.join(
  __dirname,
  "..",
  "..",
  "template",
  "references",
  "quality",
  "quality-check.mjs",
);

let mod: QualityCheckModule;

beforeAll(async () => {
  // Importing must not trigger main (guarded by process.argv[1]); no env vars set.
  mod = (await import(pathToFileURL(SCRIPT_PATH).href)) as QualityCheckModule;
});

describe("quality-check.mjs — pure helpers", () => {
  it("normalizes Sonar issue fields with severity passthrough and line fallbacks", () => {
    const issues = mod.normalizeSonarIssues(
      [
        {
          rule: "typescript:S1234",
          severity: "BLOCKER",
          component: "pi-pipeline:src/foo.ts",
          line: 42,
          message: "Null pointer risk",
          textRange: { startLine: 10 },
        },
        {
          rule: "typescript:S2",
          severity: "MAJOR",
          component: "pi-pipeline:src/bar.ts",
          message: "missing line",
          textRange: { startLine: 7 },
        },
        {
          rule: "typescript:S3",
          severity: "MINOR",
          component: "otherproj:src/baz.ts",
          message: "no line info",
        },
      ],
      "pi-pipeline",
    );

    expect(issues).toEqual([
      {
        severity: "BLOCKER",
        file: "src/foo.ts",
        line: 42,
        rule: "typescript:S1234",
        message: "Null pointer risk",
      },
      {
        severity: "MAJOR",
        file: "src/bar.ts",
        line: 7,
        rule: "typescript:S2",
        message: "missing line",
      },
      {
        severity: "MINOR",
        file: "otherproj:src/baz.ts",
        line: 0,
        rule: "typescript:S3",
        message: "no line info",
      },
    ]);
  });

  it("builds the dashboard URL and strips trailing host slashes", () => {
    expect(mod.buildDashboardUrl("http://localhost:9000/", "pi-pipeline")).toBe(
      "http://localhost:9000/dashboard?id=pi-pipeline",
    );
    expect(mod.buildDashboardUrl("https://sonar.example.com", "my project")).toBe(
      "https://sonar.example.com/dashboard?id=my%20project",
    );
  });

  it("aggregates paginated issue pages in order", () => {
    const pages = [
      {
        issues: [
          {
            rule: "typescript:S1",
            severity: "CRITICAL",
            component: "pi-pipeline:src/a.ts",
            line: 1,
            message: "first",
          },
          {
            rule: "typescript:S2",
            severity: "MINOR",
            component: "pi-pipeline:src/b.ts",
            line: 2,
            message: "second",
          },
        ],
      },
      {
        issues: [
          {
            rule: "typescript:S3",
            severity: "MAJOR",
            component: "pi-pipeline:src/c.ts",
            line: 3,
            message: "third",
          },
        ],
      },
    ];
    const aggregated = mod.aggregateSonarIssuePages(pages, "pi-pipeline");
    expect(aggregated.map((issue) => issue.rule)).toEqual([
      "typescript:S1",
      "typescript:S2",
      "typescript:S3",
    ]);
    expect(aggregated[0]).toMatchObject({ file: "src/a.ts", line: 1, severity: "CRITICAL" });
  });

  it("parses report-task.properties content", () => {
    const props = mod.parseReportTaskProperties(
      "projectKey=pi-pipeline\nserverUrl=http://localhost:9000\nceTaskId=AX123\n",
    );
    expect(props.ceTaskId).toBe("AX123");
    expect(props.projectKey).toBe("pi-pipeline");
  });
});
