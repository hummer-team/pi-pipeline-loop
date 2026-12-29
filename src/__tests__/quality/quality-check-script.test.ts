import { describe, it, expect, beforeAll } from "bun:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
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
  parseCliArgs(argv: string[]): {
    reportPath: string;
    scannerCmd: string;
    files: string[];
  };
  buildScannerArgs(scannerCmd: string, projectKey: string): string[];
  chunkFileList(files: string[], size?: number): string[][];
  buildIssueSearchUrl(
    hostUrl: string,
    projectKey: string,
    files: string[],
    page: number,
  ): string;
  findMissingEnvVars(env: Record<string, string | undefined>): string[];
  preflightQualityCheck(env: Record<string, string | undefined>, cwd: string): Promise<void>;
  runQualityCheck(
    argv: string[],
    env: Record<string, string | undefined>,
    cwd: string,
  ): Promise<{ dashboardUrl: string; issues: NormalizedIssue[] }>;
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

describe("quality-check.mjs — --files scope and projectKey forwarding", () => {
  it("parses --files into a trimmed deduplicated list", () => {
    const parsed = mod.parseCliArgs(["--report", "r.json", "--files", "a.ts, b.ts,,a.ts"]);
    expect(parsed.reportPath).toBe("r.json");
    expect(parsed.files).toEqual(["a.ts", "b.ts"]);
  });

  it("treats a missing or empty --files value as no scope filter", () => {
    expect(mod.parseCliArgs(["--report", "r.json"]).files).toEqual([]);
    expect(mod.parseCliArgs(["--report", "r.json", "--files", " , "]).files).toEqual([]);
  });

  it("appends -Dsonar.projectKey to the scanner argv", () => {
    expect(mod.buildScannerArgs("npx @sonar/scan", "k")).toEqual([
      "npx",
      "@sonar/scan",
      "-Dsonar.projectKey=k",
    ]);
    expect(mod.buildScannerArgs("sonar-scanner", "pi-pipeline")).toEqual([
      "sonar-scanner",
      "-Dsonar.projectKey=pi-pipeline",
    ]);
  });

  it("chunks the file list at 50 entries by default", () => {
    const files = Array.from({ length: 120 }, (_, i) => `src/f${i}.ts`);
    const chunks = mod.chunkFileList(files);
    expect(chunks.map((c) => c.length)).toEqual([50, 50, 20]);
    expect(mod.chunkFileList(["a.ts", "b.ts"], 1)).toEqual([["a.ts"], ["b.ts"]]);
  });

  it("builds the full-project URL with componentKeys when no files are given", () => {
    const url = mod.buildIssueSearchUrl("http://localhost:9000/", "pi-pipeline", [], 1);
    expect(url).toBe(
      "http://localhost:9000/api/issues/search?componentKeys=pi-pipeline&resolved=false&ps=500&p=1",
    );
  });

  it("builds scoped URLs with file and directory components", () => {
    const url = mod.buildIssueSearchUrl(
      "http://localhost:9000",
      "k",
      ["src/a.ts", "src/core"],
      2,
    );
    expect(url).toContain(
      `components=${encodeURIComponent("k:src/a.ts,k:src/core")}`,
    );
    expect(url).toContain("resolved=false&ps=500&p=2");
  });
});

describe("quality-check.mjs — sonar preflight", () => {
  it("rejects with Step 1 guidance listing the missing env variable names", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "pi-269-preflight-env-"));
    try {
      await expect(
        mod.runQualityCheck(
          ["--report", "r.json"],
          { SONAR_HOST_URL: "http://localhost:9000" },
          cwd,
        ),
      ).rejects.toThrow(/Step 1\./);
      try {
        await mod.runQualityCheck(
          ["--report", "r.json"],
          { SONAR_HOST_URL: "http://localhost:9000" },
          cwd,
        );
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        expect(message).toContain("SONAR_TOKEN");
        expect(message).toContain("SONAR_PROJECT_KEY");
        expect(message).not.toContain("SONAR_HOST_URL,");
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("rejects with sonar-project.properties guidance when the file is missing", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "pi-269-preflight-props-"));
    const env = {
      SONAR_HOST_URL: "http://localhost:9000",
      SONAR_TOKEN: "token",
      SONAR_PROJECT_KEY: "pi-pipeline",
    };
    try {
      await expect(
        mod.runQualityCheck(["--report", "r.json"], env, cwd),
      ).rejects.toThrow(/sonar-project\.properties/);
      try {
        await mod.runQualityCheck(["--report", "r.json"], env, cwd);
      } catch (err: unknown) {
        expect(err instanceof Error ? err.message : String(err)).toContain("Step 1.");
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("passes preflight when env is complete and sonar-project.properties exists", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "pi-269-preflight-ok-"));
    try {
      await writeFile(path.join(cwd, "sonar-project.properties"), "sonar.projectKey=pi-pipeline\n", "utf-8");
      await expect(
        mod.preflightQualityCheck(
          {
            SONAR_HOST_URL: "http://localhost:9000",
            SONAR_TOKEN: "token",
            SONAR_PROJECT_KEY: "pi-pipeline",
          },
          cwd,
        ),
      ).resolves.toBeUndefined();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
