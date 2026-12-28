import { describe, it, expect } from "bun:test";
import { parseCommandArgs } from "../../utils/command-args";

/**
 * Parameterized contract tests for parseCommandArgs.
 *
 * The registered command names (hyphenated) MUST match the case labels inside
 * parseCommandArgs. This file guards against the 136_E2E_Bug regression where
 * "pipeline_start" / "pipeline_status" (underscore) drifted from the actual
 * registration names "pipeline-start" / "pipeline-status", causing the
 * doc_file argument to silently fall into the default branch.
 */

// Registered command names as declared in src/commands/*.ts (name field).
// If a new command is added, append it here so the drift-guard loop covers it.
const REGISTERED_COMMAND_NAMES: string[] = [
  "pipeline-init",
  "pipeline-start",
  "pipeline-resume",
  "pipeline-status",
  "pipeline-quit",
  "pipeline-code-scan",
];

// Underscore variants that MUST fall through to default (proves hyphen is required).
const UNDERSCORE_VARIANTS: string[] = ["pipeline_start", "pipeline_status"];

describe("parseCommandArgs", () => {
  // ─── Core regression: the 136 bug ────────────────────────────────────────
  it("returns { file, forwardArgs, raw } for pipeline-start with a doc path (136_E2E_Bug regression)", () => {
    const result = parseCommandArgs("pipeline-start", "docs/design/76_E2E_Feat.md");
    expect(result).toEqual({ file: "docs/design/76_E2E_Feat.md", forwardArgs: "", raw: "docs/design/76_E2E_Feat.md" });
    // Critical: file MUST NOT be undefined — that was the bug.
    expect(result.file).toBeDefined();
    expect(typeof result.file).toBe("string");
  });

  it("returns { file: '', forwardArgs: '' } for pipeline-start with empty args", () => {
    expect(parseCommandArgs("pipeline-start", "")).toEqual({ file: "", forwardArgs: "", raw: "" });
  });

  it("trims whitespace around file argument", () => {
    expect(parseCommandArgs("pipeline-start", "  docs/req.md  ")).toEqual({
      file: "docs/req.md",
      forwardArgs: "",
      raw: "  docs/req.md  ",
    });
  });

  // ─── Phase 3 (171): pipeline-start tail parameter split ──

  it("Phase 3 (171): pipeline-start splits file from forwardArgs (simple)", () => {
    expect(parseCommandArgs("pipeline-start", "docs/design/82_Feat.md 1")).toEqual({
      file: "docs/design/82_Feat.md",
      forwardArgs: "1",
      raw: "docs/design/82_Feat.md 1",
    });
  });

  it("Phase 3 (171): pipeline-start splits file from forwardArgs (full-und?)", () => {
    expect(parseCommandArgs("pipeline-start", "docs/design/82_Feat.md full-und?")).toEqual({
      file: "docs/design/82_Feat.md",
      forwardArgs: "full-und?",
      raw: "docs/design/82_Feat.md full-und?",
    });
  });

  it("Phase 3 (171): pipeline-start splits file from forwardArgs (1 答)", () => {
    expect(parseCommandArgs("pipeline-start", "docs/design/82_Feat.md 1 答")).toEqual({
      file: "docs/design/82_Feat.md",
      forwardArgs: "1 答",
      raw: "docs/design/82_Feat.md 1 答",
    });
  });

  it("Phase 3 (171): pipeline-start with multiple spaces preserves forwardArgs", () => {
    expect(parseCommandArgs("pipeline-start", "docs/spec.md   full-und?  ")).toEqual({
      file: "docs/spec.md",
      forwardArgs: "full-und?",
      raw: "docs/spec.md   full-und?  ",
    });
  });

  // ─── pipeline-init ────────────────────────────────────────────────────────
  it("returns { sub } for pipeline-init with a subcommand", () => {
    expect(parseCommandArgs("pipeline-init", "1")).toEqual({ sub: "1" });
  });

  it("returns { sub: '' } for pipeline-init with empty args", () => {
    expect(parseCommandArgs("pipeline-init", "")).toEqual({ sub: "" });
  });

  // ─── Phase 1 / 175: pipeline-resume forwardArgs ───────────────────────────
  it("Phase 1 / 175: pipeline-resume parses forwardArgs from args", () => {
    expect(parseCommandArgs("pipeline-resume", "2 答")).toEqual({
      forwardArgs: "2 答",
      forceResume: false,
      raw: "2 答",
    });
  });

  it("Phase 1 / 175: pipeline-resume with empty args → forwardArgs=''", () => {
    expect(parseCommandArgs("pipeline-resume", "")).toEqual({
      forwardArgs: "",
      forceResume: false,
      raw: "",
    });
  });

  it("Phase 1 / 175: pipeline-resume with whitespace-only → forwardArgs=''", () => {
    expect(parseCommandArgs("pipeline-resume", "   ")).toEqual({
      forwardArgs: "",
      forceResume: false,
      raw: "   ",
    });
  });

  it("Phase 1 / 175: pipeline-resume trims multi-space args", () => {
    expect(parseCommandArgs("pipeline-resume", "  full-und?  ")).toEqual({
      forwardArgs: "full-und?",
      forceResume: false,
      raw: "  full-und?  ",
    });
  });

  // ─── Phase 0 (182): pipeline-resume --force-resume flag ─────────────────
  it("Phase 0 (182): --force-resume sets forceResume=true and strips flag from forwardArgs", () => {
    expect(parseCommandArgs("pipeline-resume", "--force-resume")).toEqual({
      forwardArgs: "",
      forceResume: true,
      raw: "--force-resume",
    });
  });

  it("Phase 0 (182): --force-resume coexists with forwardArgs", () => {
    expect(parseCommandArgs("pipeline-resume", "--force-resume 2 答")).toEqual({
      forwardArgs: "2 答",
      forceResume: true,
      raw: "--force-resume 2 答",
    });
  });

  it("Phase 0 (182): --force-resume in middle of args", () => {
    expect(parseCommandArgs("pipeline-resume", "focus text --force-resume more")).toEqual({
      forwardArgs: "focus text more",
      forceResume: true,
      raw: "focus text --force-resume more",
    });
  });

  // ─── 268: pipeline-code-scan paths ────────────────────────────────────────
  it("returns paths:[] for pipeline-code-scan with empty args", () => {
    expect(parseCommandArgs("pipeline-code-scan", "")).toEqual({ paths: [], raw: "" });
    expect(parseCommandArgs("pipeline-code-scan", "   ")).toEqual({ paths: [], raw: "   " });
  });

  it("splits multiple path arguments and preserves directory paths verbatim", () => {
    expect(parseCommandArgs("pipeline-code-scan", "src/a.ts src/core")).toEqual({
      paths: ["src/a.ts", "src/core"],
      raw: "src/a.ts src/core",
    });
  });

  // ─── pipeline-status / pipeline-quit (no-arg commands) ───────────────────
  it("returns {} for pipeline-status regardless of args", () => {
    expect(parseCommandArgs("pipeline-status", "")).toEqual({});
    expect(parseCommandArgs("pipeline-status", "ignored")).toEqual({});
  });

  it("returns {} for pipeline-quit regardless of args", () => {
    expect(parseCommandArgs("pipeline-quit", "")).toEqual({});
    expect(parseCommandArgs("pipeline-quit", "ignored")).toEqual({});
  });

  // ─── Default branch (unknown commands) ───────────────────────────────────
  it("returns { raw } for unknown command names (default branch)", () => {
    expect(parseCommandArgs("unknown-cmd", "x")).toEqual({ raw: "x" });
    expect(parseCommandArgs("pipeline_start", "y")).toEqual({ raw: "y" });
    expect(parseCommandArgs("pipeline_status", "z")).toEqual({ raw: "z" });
  });

  // ─── Drift guard: every registered command must have an explicit case ────
  // If this loop ever fails, it means the parseCommandArgs switch is out of
  // sync with command registration — exactly the 136 bug pattern.
  for (const cmdName of REGISTERED_COMMAND_NAMES) {
    it(`drift guard: '${cmdName}' has an explicit case (not default branch)`, () => {
      const result = parseCommandArgs(cmdName, "sentinel-value");
      // pipeline-start has a "raw" field but all other explicit cases don't.
      // The key property is that the command has an explicit case (produces `file`
      // or `sub`) rather than falling to default (only produces `raw`).
      if (cmdName === "pipeline-start") {
        expect(result.file).toBeDefined();
      } else if (cmdName === "pipeline-init") {
        expect(result.sub).toBeDefined();
      } else if (cmdName === "pipeline-resume") {
        // pipeline-resume has forwardArgs (Phase 1 / 175) and forceResume (Phase 0 / 182)
        expect(result.forwardArgs).toBeDefined();
        expect(result.forceResume).toBeDefined();
      } else if (cmdName === "pipeline-code-scan") {
        // 268: explicit case produces paths (not the default `{ raw }` shape)
        expect(result.paths).toBeDefined();
      } else {
        // pipeline-status / pipeline-quit: explicit case returns {}, default returns {raw}
        expect(result.raw).toBeUndefined();
      }
    });
  }

  // Underscore variants (the bug pattern) MUST fall through to default.
  for (const underscoreName of UNDERSCORE_VARIANTS) {
    it(`underscore variant '${underscoreName}' falls through to default (proves hyphen is required)`, () => {
      const result = parseCommandArgs(underscoreName, "data");
      expect(result).toEqual({ raw: "data" });
      expect(result.file).toBeUndefined();
      expect(result.sub).toBeUndefined();
    });
  }
});
