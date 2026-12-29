import { describe, it, expect } from "bun:test";
import { parseQualityConfig, qualityGateApplies, splitCommandLine } from "../../core/quality/config";

const validBlock = {
  enabled: true,
  command: "node scripts/quality-check.mjs --report .pi/quality-report.json",
  reportPath: ".pi/quality-report.json",
  probe: "node scripts/quality-check.mjs --probe",
};

describe("parseQualityConfig", () => {
  it("leaves config undefined when no block is supplied", () => {
    const result = parseQualityConfig(undefined);
    expect(result.config).toBeUndefined();
    expect(result.warnings).toEqual([]);
  });

  it("fills defaults for an empty block", () => {
    const { config, warnings } = parseQualityConfig({});
    expect(warnings).toEqual([]);
    expect(config).toEqual({
      enabled: false,
      command: "",
      reportPath: "",
      probe: "",
      reportFormat: "json",
      severityThreshold: "high",
      timeoutMs: 300000,
      repairMode: "auto",
      maxIssuesInPrompt: 20,
      scanScope: "project",
      missingRequiredFields: ["command", "reportPath", "probe"],
    });
  });

  it("records missingRequiredFields regardless of enabled", () => {
    expect(parseQualityConfig(validBlock).config?.missingRequiredFields).toBeUndefined();

    const disabledIncomplete = parseQualityConfig({
      enabled: false,
      command: "scan-cmd",
      reportPath: ".pi/quality-report.json",
    });
    expect(disabledIncomplete.config?.enabled).toBe(false);
    expect(disabledIncomplete.config?.missingRequiredFields).toEqual(["probe"]);

    const enabledIncomplete = parseQualityConfig({ ...validBlock, probe: undefined });
    expect(enabledIncomplete.config?.enabled).toBe(false);
    expect(enabledIncomplete.config?.missingRequiredFields).toEqual(["probe"]);
  });

  it("parses scanScope: default project, valid incremental, invalid falls back with warning", () => {
    expect(parseQualityConfig({}).config?.scanScope).toBe("project");
    expect(parseQualityConfig({ scanScope: "incremental" }).config?.scanScope).toBe("incremental");
    const invalid = parseQualityConfig({ scanScope: "partial" });
    expect(invalid.config?.scanScope).toBe("project");
    expect(invalid.warnings.some((w) => w.includes("quality.scanScope"))).toBe(true);
  });

  it("disables the gate with warnings when enabled misses a required field", () => {
    for (const missing of ["command", "reportPath", "probe"] as const) {
      const raw: Record<string, unknown> = { ...validBlock };
      delete raw[missing];
      const { config, warnings } = parseQualityConfig(raw);
      expect(config?.enabled).toBe(false);
      expect(warnings.some((w) => w.includes(`quality.${missing}`))).toBe(true);
    }
  });

  it("rejects shell operators in command and probe", () => {
    const badCommand = parseQualityConfig({
      ...validBlock,
      command: "node scripts/x.mjs | tee out.log",
    });
    expect(badCommand.config?.enabled).toBe(false);
    expect(badCommand.warnings.some((w) => w.includes("shell operators"))).toBe(true);

    const badProbe = parseQualityConfig({
      ...validBlock,
      probe: "test -f report && echo ok",
    });
    expect(badProbe.config?.enabled).toBe(false);
    expect(badProbe.warnings.some((w) => w.includes("shell operators"))).toBe(true);
  });

  it("splits a single-string command on whitespace", () => {
    expect(splitCommandLine("node scripts/x.mjs --report a.json")).toEqual({
      cmd: "node",
      args: ["scripts/x.mjs", "--report", "a.json"],
    });
  });

  it("falls back to defaults with warnings for invalid enums and numbers", () => {
    const { config, warnings } = parseQualityConfig({
      reportFormat: "xml",
      severityThreshold: "critical",
      timeoutMs: -1,
      repairMode: "manual",
      maxIssuesInPrompt: 1.5,
    });
    expect(config?.reportFormat).toBe("json");
    expect(config?.severityThreshold).toBe("high");
    expect(config?.timeoutMs).toBe(300000);
    expect(config?.repairMode).toBe("auto");
    expect(config?.maxIssuesInPrompt).toBe(20);
    expect(warnings.length).toBe(5);
  });

  it("warns on unknown keys", () => {
    const { config, warnings } = parseQualityConfig({ ...validBlock, bogus: true });
    expect(config?.enabled).toBe(true);
    expect(warnings.some((w) => w.includes("bogus"))).toBe(true);
  });

  it("ignores _comment_* annotations without warnings", () => {
    const { config, warnings } = parseQualityConfig({ ...validBlock, _comment_command: "doc" });
    expect(config?.enabled).toBe(true);
    expect(warnings).toEqual([]);
  });
});

describe("qualityGateApplies", () => {
  const config = parseQualityConfig(validBlock).config!;

  it("applies to develop and fix when enabled", () => {
    expect(qualityGateApplies({ quality: config }, "develop")).toBe(true);
    expect(qualityGateApplies({ quality: config }, "fix")).toBe(true);
  });

  it("does not apply to other stages", () => {
    expect(qualityGateApplies({ quality: config }, "review")).toBe(false);
    expect(qualityGateApplies({ quality: config }, "plan")).toBe(false);
  });

  it("does not apply when disabled or absent", () => {
    expect(qualityGateApplies({ quality: { ...config, enabled: false } }, "develop")).toBe(false);
    expect(qualityGateApplies({}, "develop")).toBe(false);
  });
});
