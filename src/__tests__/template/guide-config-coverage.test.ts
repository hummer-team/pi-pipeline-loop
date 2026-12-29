/**
 * 235 Phase 8 (tasks 2/3/4): the shipped TEXT carriers must agree with the
 * shipped CODE contract.
 *
 * Three carriers are pinned here:
 * - `src/template/guide.md` must document EVERY `protect` key the loader
 *   accepts. The key list is read from `src/types.ts` (`ProtectConfig`) at test
 *   time, never hand-copied, so a new key cannot ship undocumented.
 * - the D5 deliverable (DR-1-10): a copyable `allowedReadOnlyPaths` JSON
 *   fragment naming `scripts/` — the snippet a project copies to declare its
 *   own code directories.
 * - `src/template/pipeline_loop.json`: every `_comment_*` annotation must map
 *   to a real sibling key (no comment without a key), and the two 235 switch
 *   keys must keep their shipped default values.
 *
 * Why a separate file: the plan names this path explicitly for the coverage
 * cases, and `design-review-assets.test.ts` already carries a different
 * concern (design-review prompt/report asset parity).
 */

import { describe, it, expect } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const TEMPLATE_ROOT = path.join(__dirname, "..", "..", "template");
const TYPES_SOURCE = path.join(__dirname, "..", "..", "types.ts");

function readTemplate(rel: string): string {
  return fs.readFileSync(path.join(TEMPLATE_ROOT, rel), "utf-8");
}

/**
 * The `ProtectConfig` field names, parsed from the interface BODY in
 * `src/types.ts`. Parsing the declaration (instead of importing the type, which
 * TypeScript erases at runtime) keeps this list in lock-step with the compiler:
 * adding a field to the interface fails this test until the guide documents it.
 */
function protectConfigKeys(): string[] {
  const source = fs.readFileSync(TYPES_SOURCE, "utf-8");
  const start = source.indexOf("export interface ProtectConfig {");
  if (start < 0) throw new Error("ProtectConfig interface not found in src/types.ts");
  const rest = source.slice(start);
  // The interface body ends at the first `}` in column 0.
  const end = rest.indexOf("\n}");
  if (end < 0) throw new Error("ProtectConfig interface body not terminated");
  const body = rest.slice(0, end);
  const keys = [...body.matchAll(/^ {2}([A-Za-z_][A-Za-z0-9_]*)\??\s*:/gm)].map((m) => m[1]!);
  if (keys.length === 0) throw new Error("ProtectConfig interface contains no parsable fields");
  return keys;
}

/** Whole-word occurrence (a bare `gitignore` must not be satisfied by `gitignoreModify`). */
function mentions(text: string, word: string): boolean {
  return new RegExp(`(^|[^A-Za-z0-9_])${word}([^A-Za-z0-9_]|$)`, "m").test(text);
}

describe("235 Phase 8: guide.md documents the whole protect surface", () => {
  it("the guide documents every protect key the loader accepts", () => {
    const guide = readTemplate("guide.md");
    const keys = protectConfigKeys();
    // Guard the parser itself: the two 235 additions must be in the list, so a
    // silently-empty parse can never make this test vacuously pass.
    expect(keys).toContain("gitignoreModify");
    expect(keys).toContain("blockedWriteBreaker");
    expect(keys.length).toBeGreaterThanOrEqual(12);

    const undocumented = keys.filter((key) => !mentions(guide, key));
    expect(undocumented).toEqual([]);
  });

  it("the guide ships a copyable allowedReadOnlyPaths snippet naming scripts/", () => {
    const guide = readTemplate("guide.md");
    // JSON-shaped: a quoted key followed by an array literal that names the
    // shipped default code directory (D5's default set is ["src/","scripts/"]).
    const snippets = [
      ...guide.matchAll(/"allowedReadOnlyPaths"\s*:\s*\[[^\]]*\]/g),
    ].map((m) => m[0]);
    expect(snippets.length).toBeGreaterThan(0);
    expect(snippets.some((s) => s.includes('"scripts/"'))).toBe(true);
  });

  it("the guide states the three D5 migration notes (default set / replacement / probe)", () => {
    const guide = readTemplate("guide.md");
    // (1) the default set is exactly ["src/", "scripts/"]
    expect(guide).toContain('["src/", "scripts/"]');
    // (2) an explicit value REPLACES the default (not appends)
    expect(guide).toMatch(/整体替换/);
    // (3) the probe method: write <code-dir>/__probe.ts
    expect(guide).toContain("__probe.ts");
    // (DR-2-3) out-of-project behaviour is NOT widened by D5
    expect(guide).toMatch(/DR-2-3/);
    expect(guide).toMatch(/allowOutsideRoot/);
  });
});

describe("235 Phase 8: pipeline_loop.json annotations map to real keys", () => {
  /** Every `_comment_<x>` in the object must have a sibling `<x>` (recursively). */
  function orphanComments(node: unknown, trail: string, out: string[]): void {
    if (node === null || typeof node !== "object" || Array.isArray(node)) return;
    const entries = Object.entries(node as Record<string, unknown>);
    const keys = entries.filter(([k]) => !k.startsWith("_comment")).map(([k]) => k);
    for (const [key] of entries) {
      if (!key.startsWith("_comment")) continue;
      const target = key.replace(/^_comment_?/, "");
      // The file-level `_comment` documents the document as a whole.
      if (target === "" || target === "_") continue;
      if (!keys.includes(target)) out.push(`${trail ? `${trail}.` : ""}${key}`);
    }
    for (const [key, value] of entries) {
      if (key.startsWith("_comment")) continue;
      orphanComments(value, trail ? `${trail}.${key}` : key, out);
    }
  }

  it("every _comment_<key> has a sibling <key> (no comment without a key)", () => {
    const json = JSON.parse(readTemplate("pipeline_loop.json")) as unknown;
    const orphans: string[] = [];
    orphanComments(json, "", orphans);
    expect(orphans).toEqual([]);
  });

  it("documents the 268 quality carriers (scanScope, pipeline-code-scan, quality_repair_prompt, Fix required)", () => {
    const guide = readTemplate("guide.md");
    for (const word of ["scanScope", "pipeline-code-scan", "quality_repair_prompt", "Fix required"]) {
      expect(mentions(guide, word)).toBe(true);
    }
  });

  it("ships the 269 quality default command at .pi/references/quality", () => {
    const json = JSON.parse(readTemplate("pipeline_loop.json")) as {
      quality: { command: string };
    };
    expect(json.quality.command).toBe(
      "node .pi/references/quality/quality-check.mjs --report .pi/quality-report.json",
    );
    const guide = readTemplate("guide.md");
    expect(guide).toContain(
      "node .pi/references/quality/quality-check.mjs --report .pi/quality-report.json",
    );
  });

  it("ships the 235 switch defaults (gitignoreModify protect / blockedWriteBreaker notify)", () => {
    const json = JSON.parse(readTemplate("pipeline_loop.json")) as {
      protect: Record<string, unknown>;
    };
    expect(json.protect.gitignoreModify).toBe("protect");
    expect(json.protect.blockedWriteBreaker).toBe("notify");
    // …and both are annotated (task 2's other direction).
    expect(json.protect._comment_gitignoreModify).toBeDefined();
    expect(json.protect._comment_blockedWriteBreaker).toBeDefined();
  });
});