import { describe, it, expect } from "bun:test";
import {
  buildScanGuidance,
  classifyScanFailure,
  resolveScriptPath,
  type ScanFailureClass,
} from "../../core/quality/scan-diagnostics";

describe("classifyScanFailure", () => {
  const cases: Array<[ScanFailureClass, { reason: string; stderrTail?: string }]> = [
    ["script_missing", { reason: "scan script missing: .pi/references/quality/quality-check.mjs" }],
    [
      "env_missing",
      {
        reason: "scan command exited with code 1",
        stderrTail: "Missing required environment variable SONAR_TOKEN",
      },
    ],
    [
      "properties_missing",
      {
        reason: "scan command exited with code 1",
        stderrTail: "sonar-project.properties not found in project root",
      },
    ],
    [
      "auth_401",
      { reason: "scan command exited with code 1", stderrTail: "HTTP 401 Unauthorized" },
    ],
    [
      "sonarcloud_organization",
      {
        reason: "scan command exited with code 1",
        stderrTail: "Could not find the organization on SonarCloud",
      },
    ],
    [
      "jgit_missing_blob",
      {
        reason: "scan command exited with code 1",
        stderrTail: "org.eclipse.jgit.errors.MissingObjectException: Missing blob deadbeef",
      },
    ],
    [
      "unknown",
      { reason: "scan command exited with code 1", stderrTail: "something unexpected happened" },
    ],
  ];

  for (const [expected, input] of cases) {
    it(`classifies ${expected}`, () => {
      expect(classifyScanFailure(input)).toBe(expected);
    });
  }
});

describe("buildScanGuidance", () => {
  const ctx = { command: "node script.mjs", reportPath: ".pi/quality-report.json" };
  const allClasses: ScanFailureClass[] = [
    "script_missing",
    "env_missing",
    "properties_missing",
    "auth_401",
    "sonarcloud_organization",
    "jgit_missing_blob",
    "unknown",
  ];

  it("returns Step-N English guidance for every class", () => {
    for (const cls of allClasses) {
      const guidance = buildScanGuidance(cls, ctx);
      expect(guidance).toContain("Step 1.");
      expect(guidance).toContain("Step 2.");
    }
  });

  it("guides jgit_missing_blob to GIT_NATIVE_BLAME and core.multiPackIndex", () => {
    const guidance = buildScanGuidance("jgit_missing_blob", ctx);
    expect(guidance).toContain("sonar.scm.use.blame.algorithm=GIT_NATIVE_BLAME");
    expect(guidance).toContain("core.multiPackIndex false");
  });

  it("lists required SONAR variables for env_missing", () => {
    const guidance = buildScanGuidance("env_missing", ctx);
    expect(guidance).toContain("SONAR_HOST_URL");
    expect(guidance).toContain("SONAR_TOKEN");
    expect(guidance).toContain("SONAR_PROJECT_KEY");
  });

  it("includes stderr tail and audit log path for unknown", () => {
    const guidance = buildScanGuidance("unknown", {
      ...ctx,
      stderrTail: "boom tail",
      auditLogPath: "/project/.pi/audit/pipe/log/20261229_audit.log",
    });
    expect(guidance).toContain("boom tail");
    expect(guidance).toContain("/project/.pi/audit/pipe/log/20261229_audit.log");
    expect(guidance).toContain(".pi/quality-report.json");
  });
});

describe("resolveScriptPath", () => {
  it("returns the relative script for node <relative .mjs>", () => {
    expect(
      resolveScriptPath("node .pi/references/quality/quality-check.mjs --report .pi/quality-report.json"),
    ).toBe(".pi/references/quality/quality-check.mjs");
  });

  it("accepts .js scripts invoked with node", () => {
    expect(resolveScriptPath("node scripts/check.js")).toBe("scripts/check.js");
  });

  it("returns undefined for non-node commands", () => {
    expect(resolveScriptPath("bash scripts/check.sh")).toBeUndefined();
    expect(resolveScriptPath("npm run quality")).toBeUndefined();
  });

  it("returns undefined for absolute script paths", () => {
    expect(resolveScriptPath("node /opt/scripts/quality-check.mjs")).toBeUndefined();
  });

  it("returns undefined for non-script second tokens", () => {
    expect(resolveScriptPath("node --version")).toBeUndefined();
    expect(resolveScriptPath("node scripts/check.ts")).toBeUndefined();
  });

  it("returns undefined when shell operators are present", () => {
    expect(resolveScriptPath("node scripts/check.mjs && echo done")).toBeUndefined();
    expect(resolveScriptPath("node scripts/check.mjs | tee log")).toBeUndefined();
  });
});
