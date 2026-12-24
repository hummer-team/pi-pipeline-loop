/**
 * 206 Phase 1: tests for the shared stage-doc directory resolver and
 * candidate discovery module (doc-discovery.ts).
 *
 * Coverage per plan:
 * - Per-stage filter rules (positive/negative) incl. `206_Feat.md`,
 *   `204_Bug_Plan.md`, `Code_Review_*.md`.
 * - Candidate count cap = 5 and mtime-descending order.
 * - Missing directory → []; `history/` subdirectory files never selected.
 * - Edge cases: empty dir, only subdirs, non-.md files, `.MD` tolerance,
 *   docsStageDirs override vs auto-match fallback, archiveDirs fallback hit/miss.
 *
 * 213 Phase 2 (D15) additions:
 * - `resolveCurrentDocOption` truth table (rel/abs normalization, rule ① nulls).
 * - `listDocCandidates(..., currentDoc)`: pinned first row, stage-filter exemption,
 *   absolute-path dedupe, limit accounting, invalid-doc fallback, and the
 *   byte-identical behavior when `currentDoc` is absent.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fsp from "node:fs/promises";
import fsSync from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  listDocCandidates,
  findLatestDocForStage,
  resolveCurrentDocOption,
  resolveStageDocDir,
  stageDocCandidateFilter,
} from "../../core/doc-discovery";
import { makeTestConfig } from "../helpers";
import type { PipelineConfig } from "../../types";

let ROOT: string;
let config: PipelineConfig;

beforeEach(() => {
  ROOT = fsSync.mkdtempSync(path.join(os.tmpdir(), "pi-doc-disc-"));
  config = makeTestConfig({ projectRoot: ROOT });
});

afterEach(async () => {
  await fsp.rm(ROOT, { recursive: true, force: true });
});

async function touch(rel: string, mtimeMs: number, content = "x"): Promise<string> {
  const abs = path.join(ROOT, rel);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, content, "utf-8");
  await fsp.utimes(abs, new Date(mtimeMs), new Date(mtimeMs));
  return rel;
}

/** Fixed mtimes: file A newest, B middle, C oldest. */
const NOW = Date.now();

describe("resolveStageDocDir", () => {
  it("uses explicit docsStageDirs when configured", () => {
    const cfg = makeTestConfig({
      projectRoot: ROOT,
      docsStageDirs: { clarify: "custom/docs" },
    });
    expect(resolveStageDocDir(cfg, "clarify")).toEqual({ dir: "custom/docs", autoMatched: false });
  });

  it("falls back to built-in defaults with autoMatched=true", () => {
    expect(resolveStageDocDir(config, "clarify")).toEqual({ dir: "docs/design", autoMatched: true });
    expect(resolveStageDocDir(config, "fix")).toEqual({ dir: "docs/review", autoMatched: true });
    expect(resolveStageDocDir(config, "develop")).toEqual({ dir: "docs/design", autoMatched: true });
  });

  // ─── 222 Phase 2: menu directory follows the configured docs layout ────────

  it("follows an explicitly configured designDir (fix follows reviewDir)", () => {
    const cfg = makeTestConfig({
      projectRoot: ROOT,
      docsDirs: { designDir: "spec/design", reviewDir: "spec/review", jobsDir: "spec/jobs" },
    });
    expect(resolveStageDocDir(cfg, "clarify")).toEqual({ dir: "spec/design", autoMatched: true });
    expect(resolveStageDocDir(cfg, "plan")).toEqual({ dir: "spec/design", autoMatched: true });
    expect(resolveStageDocDir(cfg, "review")).toEqual({ dir: "spec/design", autoMatched: true });
    expect(resolveStageDocDir(cfg, "fix")).toEqual({ dir: "spec/review", autoMatched: true });
  });

  it("existing project: template-pinned DEFAULT stageDirs + designDir → designDir wins", () => {
    // This is the real migration scenario: an installed pipeline_loop.json still
    // carries the six legacy stageDirs values, all EQUAL to the built-in
    // defaults. They are boilerplate and must not mask the new key.
    const cfg = makeTestConfig({
      projectRoot: ROOT,
      docsStageDirs: {
        clarify: "docs/design",
        plan: "docs/design",
        "design-review": "docs/design",
        develop: "docs/design",
        review: "docs/design",
        fix: "docs/review",
      },
      docsDirs: { designDir: "spec/design", reviewDir: "spec/review", jobsDir: "spec/jobs" },
    });
    for (const stage of ["clarify", "plan", "design-review", "develop", "review"] as const) {
      expect(resolveStageDocDir(cfg, stage).dir).toBe("spec/design");
    }
    expect(resolveStageDocDir(cfg, "fix").dir).toBe("spec/review");
  });

  it("a NON-DEFAULT per-stage stageDirs entry still wins over designDir", () => {
    const cfg = makeTestConfig({
      projectRoot: ROOT,
      docsStageDirs: { review: "custom/review" },
      docsDirs: { designDir: "spec/design", reviewDir: "spec/review", jobsDir: "spec/jobs" },
    });
    expect(resolveStageDocDir(cfg, "review")).toEqual({ dir: "custom/review", autoMatched: false });
    // Other stages keep following the resolved directories.
    expect(resolveStageDocDir(cfg, "plan").dir).toBe("spec/design");
  });

  it("derives the menu directory from docsStageDirs when no explicit block exists", () => {
    const cfg = makeTestConfig({
      projectRoot: ROOT,
      docsStageDirs: { plan: "spec/design", fix: "spec/review" },
    });
    expect(resolveStageDocDir(cfg, "plan").dir).toBe("spec/design");
    expect(resolveStageDocDir(cfg, "develop").dir).toBe("spec/design");
    expect(resolveStageDocDir(cfg, "fix").dir).toBe("spec/review");
  });

  it("stages without a document kind still fall back to 'docs'", () => {
    const cfg = makeTestConfig({
      projectRoot: ROOT,
      docsDirs: { designDir: "spec/design", reviewDir: "spec/review", jobsDir: "spec/jobs" },
    });
    expect(resolveStageDocDir(cfg, "awaiting_human")).toEqual({ dir: "docs", autoMatched: true });
    expect(resolveStageDocDir(cfg, "completed")).toEqual({ dir: "docs", autoMatched: true });
  });

  // ─── 222 review issue 4: derived values get the same validation ────────────

  it("ignores an absolute or traversal docsStageDirs value (never leaves the root)", () => {
    for (const bad of ["../escape", "/tmp/abs-design", "C:\\abs\\design"]) {
      const cfg = makeTestConfig({ projectRoot: ROOT, docsStageDirs: { plan: bad } });
      // Not a customisation → falls through to the resolved directory, and the
      // menu keeps claiming auto-match.
      expect(resolveStageDocDir(cfg, "plan")).toEqual({
        dir: "docs/design",
        autoMatched: true,
      });
    }
  });

  it("never lets listDocCandidates readdir outside the project root", async () => {
    const outside = await fsp.mkdtemp(path.join(os.tmpdir(), "pi-doc-discovery-outside-"));
    try {
      await fsp.writeFile(path.join(outside, "999_Leak.md"), "x", "utf8");
      const cfg = makeTestConfig({
        projectRoot: ROOT,
        docsStageDirs: { clarify: outside },
      });
      expect(resolveStageDocDir(cfg, "clarify").dir).toBe("docs/design");
      const candidates = await listDocCandidates(cfg, "clarify");
      expect(candidates.every((c) => c.absPath.startsWith(ROOT))).toBe(true);
      expect(candidates.map((c) => c.relPath)).not.toContain("999_Leak.md");
    } finally {
      await fsp.rm(outside, { recursive: true, force: true });
    }
  });

  it("collapses separator/trailing-slash variants so no phantom menu dir appears", () => {
    const cfg = makeTestConfig({
      projectRoot: ROOT,
      // Same directory as the default, only written differently.
      docsStageDirs: { plan: "docs/design/", develop: "docs\\design" },
    });
    expect(resolveStageDocDir(cfg, "plan")).toEqual({ dir: "docs/design", autoMatched: true });
    expect(resolveStageDocDir(cfg, "develop")).toEqual({ dir: "docs/design", autoMatched: true });
  });

  it("still returns a NORMALIZED value for a genuine customisation", () => {
    const cfg = makeTestConfig({
      projectRoot: ROOT,
      docsStageDirs: { review: "custom\\review//" },
    });
    expect(resolveStageDocDir(cfg, "review")).toEqual({
      dir: "custom/review",
      autoMatched: false,
    });
  });
});

describe("stageDocCandidateFilter", () => {
  it("clarify/plan accept numbered requirement docs and exclude _Plan/Code_Review", () => {
    const f = stageDocCandidateFilter("clarify");
    expect(f("206_Feat.md")).toBe(true);
    expect(f("206_Feat.MD")).toBe(true);
    expect(f("206_Feat_Plan.md")).toBe(false);
    expect(f("Code_Review_206_Feat_Develop_Commit_1.md")).toBe(false);
    expect(f("notes.md")).toBe(false);
    expect(f("README.txt")).toBe(false);
  });

  it("204_Bug_Plan.md misses for clarify but hits for design-review/develop", () => {
    expect(stageDocCandidateFilter("clarify")("204_Bug_Plan.md")).toBe(false);
    expect(stageDocCandidateFilter("plan")("204_Bug_Plan.md")).toBe(false);
    expect(stageDocCandidateFilter("design-review")("204_Bug_Plan.md")).toBe(true);
    expect(stageDocCandidateFilter("develop")("204_Bug_Plan.md")).toBe(true);
  });

  it("review accepts *_Develop_Commit.md only", () => {
    const f = stageDocCandidateFilter("review");
    expect(f("204_Bug_Develop_Commit.md")).toBe(true);
    expect(f("204_Bug_Plan.md")).toBe(false);
    expect(f("Code_Review_204_Bug_Develop_Commit_1.md")).toBe(false);
  });

  it("fix accepts Code_Review_*_Develop_Commit_N.md only", () => {
    const f = stageDocCandidateFilter("fix");
    expect(f("Code_Review_204_Bug_Develop_Commit_1.md")).toBe(true);
    expect(f("204_Bug.md")).toBe(false);
    expect(f("204_Bug_Plan.md")).toBe(false);
  });

  it("other stages always return false", () => {
    expect(stageDocCandidateFilter("awaiting_human")("anything.md")).toBe(false);
    expect(stageDocCandidateFilter("completed")("206_Feat.md")).toBe(false);
  });
});

// ─── 263 (R1-Q2-A / G1): develop-commit docs are not clarify/plan candidates ──

describe("263 commit-doc exclusion", () => {
  it("clarify filter rejects new/legacy commit docs, still accepts requirement docs", () => {
    const f = stageDocCandidateFilter("clarify");
    expect(f("263_Feat_Develop_Commit.md")).toBe(false);
    expect(f("263_Feat_commit.md")).toBe(false);
    expect(f("263_Feat.md")).toBe(true);
  });

  it("plan filter rejects new/legacy commit docs too (shared filter)", () => {
    const f = stageDocCandidateFilter("plan");
    expect(f("263_Feat_Develop_Commit.md")).toBe(false);
    expect(f("263_Feat_commit.md")).toBe(false);
    expect(f("263_Feat.md")).toBe(true);
  });

  it("other stage filters are unchanged (commit docs stay legal for review etc.)", () => {
    const commitDoc = "263_Feat_Develop_Commit.md";
    expect(stageDocCandidateFilter("review")(commitDoc)).toBe(true);
    expect(stageDocCandidateFilter("design-review")("263_Feat_Plan.md")).toBe(true);
    expect(stageDocCandidateFilter("design-review")(commitDoc)).toBe(false);
    expect(stageDocCandidateFilter("develop")("263_Feat_Plan.md")).toBe(true);
    expect(stageDocCandidateFilter("develop")(commitDoc)).toBe(false);
    expect(stageDocCandidateFilter("fix")("Code_Review_263_Feat_Develop_Commit_1.md")).toBe(true);
  });

  it("findLatestDocForStage channel-1 skips commit docs and picks the newest requirement doc", async () => {
    await touch("docs/design/263_Feat_Develop_Commit.md", NOW);
    await touch("docs/design/263_Feat_commit.md", NOW - 200);
    await touch("docs/design/263_Feat.md", NOW - 1000);
    const latest = await findLatestDocForStage(config, "clarify");
    expect(latest?.relPath).toBe("docs/design/263_Feat.md");
  });

  it("findLatestDocForStage cross-archive fallback skips commit docs too", async () => {
    // Stage dir empty → channel 2 scans archiveDirs recursively.
    await touch("docs/archive/263_Feat_Develop_Commit.md", NOW);
    await touch("docs/archive/263_Feat_commit.md", NOW - 200);
    await touch("docs/archive/263_Feat.md", NOW - 1000);
    const cfg = makeTestConfig({ projectRoot: ROOT, archiveDirs: ["docs/archive"] });
    const latest = await findLatestDocForStage(cfg, "clarify");
    expect(latest?.relPath).toBe("docs/archive/263_Feat.md");
  });
});

describe("listDocCandidates", () => {
  it("returns newest-first candidates from the stage dir", async () => {
    await touch("docs/design/201_Old.md", NOW - 3000);
    await touch("docs/design/203_Mid.md", NOW - 1000);
    await touch("docs/design/204_New.md", NOW);

    const result = await listDocCandidates(config, "clarify");
    expect(result.map((c) => c.relPath)).toEqual([
      "docs/design/204_New.md",
      "docs/design/203_Mid.md",
      "docs/design/201_Old.md",
    ]);
  });

  it("caps candidates at 5", async () => {
    for (let i = 1; i <= 8; i++) {
      await touch(`docs/design/${100 + i}_Doc.md`, NOW - i * 1000);
    }
    const result = await listDocCandidates(config, "clarify");
    expect(result).toHaveLength(5);
    // Newest kept
    expect(result[0].relPath).toBe("docs/design/101_Doc.md");
  });

  it("empty dir → []", async () => {
    await fsp.mkdir(path.join(ROOT, "docs/design"), { recursive: true });
    expect(await listDocCandidates(config, "clarify")).toEqual([]);
  });

  it("missing dir → []", async () => {
    expect(await listDocCandidates(config, "clarify")).toEqual([]);
  });

  it("non-.md files and subdirectories (history/) are excluded", async () => {
    await touch("docs/design/204_Feat.md", NOW);
    await touch("docs/design/notes.txt", NOW);
    await touch("docs/design/history/200_Old.md", NOW + 1000);

    const result = await listDocCandidates(config, "clarify");
    expect(result).toHaveLength(1);
    expect(result[0].relPath).toBe("docs/design/204_Feat.md");
  });

  it("respects explicit docsStageDirs override", async () => {
    await touch("custom/docs/300_X.md", NOW);
    await touch("docs/design/301_Y.md", NOW);
    const cfg = makeTestConfig({
      projectRoot: ROOT,
      docsStageDirs: { clarify: "custom/docs" },
    });
    const result = await listDocCandidates(cfg, "clarify");
    expect(result.map((c) => c.relPath)).toEqual(["custom/docs/300_X.md"]);
  });
});

describe("findLatestDocForStage", () => {
  it("channel 1: newest candidate in stage dir", async () => {
    await touch("docs/design/203_Mid.md", NOW - 1000);
    await touch("docs/design/204_New.md", NOW);
    const latest = await findLatestDocForStage(config, "clarify");
    expect(latest?.relPath).toBe("docs/design/204_New.md");
  });

  it("channel 2: fallback across archiveDirs finds newest match", async () => {
    // Stage dir absent entirely
    await fsp.mkdir(path.join(ROOT, "docs/design"), { recursive: true });
    await touch("docs/elsewhere/202_Found.md", NOW - 5000);
    const cfg = makeTestConfig({ projectRoot: ROOT, archiveDirs: ["docs/elsewhere", "docs/other"] });
    const latest = await findLatestDocForStage(cfg, "clarify");
    expect(latest?.relPath).toBe("docs/elsewhere/202_Found.md");
  });

  it("channel 2 recurses into subdirectories and picks newest across scopes", async () => {
    await touch("docs/design/history/198_A.md", NOW - 9000);
    await touch("docs/review/deep/199_B.md", NOW - 2000);
    const cfg = makeTestConfig({ projectRoot: ROOT, archiveDirs: ["docs/design", "docs/review"] });
    const latest = await findLatestDocForStage(cfg, "clarify");
    expect(latest?.relPath).toBe("docs/review/deep/199_B.md");
  });

  it("no candidates anywhere → null", async () => {
    const cfg = makeTestConfig({ projectRoot: ROOT });
    expect(await findLatestDocForStage(cfg, "clarify")).toBeNull();
  });

  it("fix stage fallback picks newest Code_Review report from archiveDirs", async () => {
    // fix stage dir = docs/review (leave it empty); fallback scans archiveDirs
    await touch("docs/other/Code_Review_204_Bug_Develop_Commit_1.md", NOW - 4000);
    await touch("docs/design/Code_Review_204_Bug_Develop_Commit_2.md", NOW - 1000);
    const cfg = makeTestConfig({ projectRoot: ROOT, archiveDirs: ["docs/design", "docs/other"] });
    const latest = await findLatestDocForStage(cfg, "fix");
    expect(latest?.relPath).toBe("docs/design/Code_Review_204_Bug_Develop_Commit_2.md");
  });
});

// ─── 213 Phase 2 (D15): the current requirement doc as a first-class candidate ─

describe("resolveCurrentDocOption (213 Phase 2 / D15)", () => {
  it("relative path inside the project → posix relPath + absolute absPath", async () => {
    const rel = await touch("docs/design/204_Bug_Plan.md", NOW);
    expect(await resolveCurrentDocOption(config, rel)).toEqual({
      relPath: "docs/design/204_Bug_Plan.md",
      absPath: path.join(ROOT, "docs/design/204_Bug_Plan.md"),
    });
  });

  it("absolute path inside the project → stored back as project-relative posix", async () => {
    await touch("docs/design/204_Bug_Plan.md", NOW);
    const got = await resolveCurrentDocOption(config, path.join(ROOT, "docs/design/204_Bug_Plan.md"));
    expect(got?.relPath).toBe("docs/design/204_Bug_Plan.md");
  });

  it("missing file / directory / blank / undefined → null (rule ①: invalid never lists)", async () => {
    expect(await resolveCurrentDocOption(config, "docs/design/ghost.md")).toBeNull();
    await fsp.mkdir(path.join(ROOT, "docs/design"), { recursive: true });
    expect(await resolveCurrentDocOption(config, "docs/design")).toBeNull();
    expect(await resolveCurrentDocOption(config, "   ")).toBeNull();
    expect(await resolveCurrentDocOption(config, undefined)).toBeNull();
  });
});

describe("listDocCandidates with currentDoc (213 Phase 2 / D15)", () => {
  it("pins the current doc FIRST and EXEMPT from the stage filter", async () => {
    // design-review candidates are *_Plan.md; a requirement doc does not match
    await touch("docs/design/14_Feat.md", NOW - 500);
    await touch("docs/design/13_Other_Plan.md", NOW);
    const result = await listDocCandidates(config, "design-review", 5, "docs/design/14_Feat.md");
    expect(result[0]!.relPath).toBe("docs/design/14_Feat.md");
    expect(result[0]!.isCurrent).toBe(true);
    expect(result[1]!.relPath).toBe("docs/design/13_Other_Plan.md");
    expect(result[1]!.isCurrent).toBeUndefined();
    expect(result).toHaveLength(2);
  });

  it("deduplicates by ABSOLUTE path — absolute + relative spellings yield one row", async () => {
    const rel = await touch("docs/design/204_Bug_Plan.md", NOW);
    await touch("docs/design/203_Old_Plan.md", NOW - 1000);
    const result = await listDocCandidates(config, "design-review", 5, path.join(ROOT, rel));
    // The pinned row displays project-relative posix; the discovered twin is gone.
    expect(result.map((c) => c.relPath)).toEqual([
      "docs/design/204_Bug_Plan.md",
      "docs/design/203_Old_Plan.md",
    ]);
    expect(result[0]!.isCurrent).toBe(true);
  });

  it("counts toward the limit: 1 pinned + at most limit-1 discovered", async () => {
    await touch("docs/design/14_Feat.md", NOW);
    for (let i = 1; i <= 6; i++) {
      await touch(`docs/design/${200 + i}_Plan.md`, NOW - i * 1000);
    }
    const result = await listDocCandidates(config, "design-review", 5, "docs/design/14_Feat.md");
    expect(result).toHaveLength(5);
    expect(result.map((c) => c.relPath)).toEqual([
      "docs/design/14_Feat.md",
      "docs/design/201_Plan.md",
      "docs/design/202_Plan.md",
      "docs/design/203_Plan.md",
      "docs/design/204_Plan.md",
    ]);
  });

  it("invalid currentDoc → no pinned row, discovered list unchanged (rule ①)", async () => {
    await touch("docs/design/204_Bug_Plan.md", NOW);
    const without = await listDocCandidates(config, "design-review");
    const withGhost = await listDocCandidates(config, "design-review", 5, "docs/design/ghost_Plan.md");
    expect(withGhost).toEqual(without);
    expect(withGhost.some((c) => c.isCurrent === true)).toBe(false);
  });

  it("explicit `undefined` currentDoc → the legacy path unchanged (incl. findLatestDocForStage)", async () => {
    await touch("docs/design/201_Old.md", NOW - 3000);
    await touch("docs/design/204_New.md", NOW);
    const legacy = await listDocCandidates(config, "clarify");
    const explicit = await listDocCandidates(config, "clarify", 5, undefined);
    expect(explicit).toEqual(legacy);
    // findLatestDocForStage never passes currentDoc → channel-1 rows carry no isCurrent.
    const latest = await findLatestDocForStage(config, "clarify");
    expect(latest?.relPath).toBe("docs/design/204_New.md");
    expect(latest?.isCurrent).toBeUndefined();
  });
});
