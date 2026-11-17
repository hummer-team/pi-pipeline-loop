/**
 * 235 Phase 1 (D5): the read-only stages' default write domain is
 * "the project minus the code write-deny paths".
 *
 * Named acceptance cases (plan §Phase 1 验收):
 * - `plan stage refuses src/ writes by DEFAULT config`
 * - `plan stage refuses scripts/ writes by DEFAULT config`
 * - `plan stage allows docs/design writes by DEFAULT config`
 * - `an explicit allowedReadOnlyPaths REPLACES the default`
 * - `develop keeps its full write scope and the plan glob`
 *
 * Unit-test targets (plan 单元测试目标):
 * - `buildStageTypeToolDefaults` four-stage returns
 * - `STAGE_TYPE_TOOL_DEFAULTS` baseline consistency (incl. scripts/)
 * - explicit-config override · develop/fix unchanged
 * - `READ_ONLY_WRITE_DOMAIN_STAGES` exactly four stages, no develop/fix
 */

import { describe, expect, it, test } from "bun:test";
import {
  DEFAULT_CODE_WRITE_DENY,
  DEFAULT_READONLY_WRITE_PATHS,
  READ_ONLY_WRITE_DOMAIN_STAGES,
  STAGE_TYPE_TOOL_DEFAULTS,
  ALLOWED_WRITE_ALL,
} from "../../constants";
import { buildStageTypeToolDefaults, DEFAULT_DOCS_DIRS } from "../../docs-paths";
import { resolveStageCodeDeny, matchCodeDeny } from "../../core/write-scope/code-deny";
import { isPathReadOnly } from "../../utils/protect";
import { resolvePipelineConfig } from "../../core/json-config-loader";
import type { PipelineJsonConfig, PipelineConfig } from "../../types";

const READ_ONLY = ["clarify", "plan", "design-review", "review"] as const;

describe("235 D5 defaults — stage code write-deny", () => {
  /** resolvePipelineConfig only materializes stages listed in the map. */
  const defaultConfig = () =>
    resolvePipelineConfig({
      stages: { plan: {}, develop: {}, fix: {} },
    } as PipelineJsonConfig);

  test("plan stage refuses src/ writes by DEFAULT config", () => {
    const plan = defaultConfig().stages["plan"];
    expect(plan.allowedWritePaths).toEqual([ALLOWED_WRITE_ALL]);
    expect(plan.allowedReadOnlyPaths).toEqual([...DEFAULT_CODE_WRITE_DENY]);
    expect(isPathReadOnly("src/app.ts", plan.allowedReadOnlyPaths)).toBe(true);
  });

  test("plan stage refuses scripts/ writes by DEFAULT config", () => {
    expect(isPathReadOnly("scripts/build.sh", defaultConfig().stages["plan"].allowedReadOnlyPaths)).toBe(true);
  });

  test("plan stage allows docs/design writes by DEFAULT config", () => {
    expect(isPathReadOnly("docs/design/235_Bug_Plan.md", defaultConfig().stages["plan"].allowedReadOnlyPaths)).toBe(false);
  });

  test("an explicit allowedReadOnlyPaths REPLACES the default", () => {
    const config = resolvePipelineConfig({
      stages: { plan: { allowedReadOnlyPaths: ["lib/"] } },
    } as PipelineJsonConfig);
    expect(config.stages["plan"].allowedReadOnlyPaths).toEqual(["lib/"]);
    expect(isPathReadOnly("src/app.ts", config.stages["plan"].allowedReadOnlyPaths)).toBe(false);
    expect(isPathReadOnly("lib/x.ts", config.stages["plan"].allowedReadOnlyPaths)).toBe(true);
  });

  test("develop keeps its full write scope and the plan glob", () => {
    const config = defaultConfig();
    expect(config.stages["develop"].allowedWritePaths).toEqual([ALLOWED_WRITE_ALL]);
    expect(config.stages["develop"].allowedReadOnlyPaths).toEqual(["docs/design/*_Plan.md"]);
    expect(config.stages["fix"].allowedReadOnlyPaths).toEqual(["docs/design/*_Plan.md"]);
  });
});

describe("STAGE_TYPE_TOOL_DEFAULTS baseline consistency (235 D5)", () => {
  it("all four read-only stages carry [\"**\"] + the code-deny default", () => {
    for (const stage of READ_ONLY) {
      expect(STAGE_TYPE_TOOL_DEFAULTS[stage].allowedWritePaths).toEqual([ALLOWED_WRITE_ALL]);
      expect(STAGE_TYPE_TOOL_DEFAULTS[stage].allowedReadOnlyPaths).toEqual([...DEFAULT_CODE_WRITE_DENY]);
    }
  });

  it("buildStageTypeToolDefaults returns the same shape for the four stages", () => {
    const built = buildStageTypeToolDefaults(DEFAULT_DOCS_DIRS);
    for (const stage of READ_ONLY) {
      expect(built[stage]!.allowedWritePaths).toEqual([ALLOWED_WRITE_ALL]);
      expect(built[stage]!.allowedReadOnlyPaths).toEqual([...DEFAULT_CODE_WRITE_DENY]);
    }
  });

  it("DEFAULT_READONLY_WRITE_PATHS is still exported for its legacy consumers", () => {
    expect(DEFAULT_READONLY_WRITE_PATHS).toContain("docs/");
  });

  it("READ_ONLY_WRITE_DOMAIN_STAGES is exactly the four read-only stages", () => {
    expect([...READ_ONLY_WRITE_DOMAIN_STAGES].sort()).toEqual(
      ["clarify", "design-review", "plan", "review"],
    );
    expect(READ_ONLY_WRITE_DOMAIN_STAGES).not.toContain("develop");
    expect(READ_ONLY_WRITE_DOMAIN_STAGES).not.toContain("fix");
  });
});

describe("resolveStageCodeDeny / matchCodeDeny (single source)", () => {
  it("explicit config wins; absence falls back to the default", () => {
    expect(resolveStageCodeDeny({ stages: { plan: { allowedReadOnlyPaths: ["app/"] } } }, "plan")).toEqual(["app/"]);
    expect(resolveStageCodeDeny({ stages: {} }, "plan")).toEqual([...DEFAULT_CODE_WRITE_DENY]);
    expect(resolveStageCodeDeny({ stages: {} }, "develop")).toEqual([...DEFAULT_CODE_WRITE_DENY]);
  });

  it("matchCodeDeny hits directory prefixes and globs, returning the ORIGINAL entry", () => {
    expect(matchCodeDeny("src/core/tool-guard.ts", ["src/", "scripts/"])).toBe("src/");
    expect(matchCodeDeny("scripts/build.sh", ["src/", "scripts/"])).toBe("scripts/");
    expect(matchCodeDeny("docs/x.md", ["src/", "scripts/"])).toBe(null);
    expect(matchCodeDeny("lib/deep/a.ts", ["lib/**/*.ts"])).toBe("lib/**/*.ts");
  });
});
