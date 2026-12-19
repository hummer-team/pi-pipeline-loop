/**
 * 230 Phase 6: cross-line skill parity.
 *
 * The plugin repo maintains THREE asset lines that must stay semantically
 * identical: the OpenCode host (`.opencode`), the pi host (`.pi`) and the
 * shipped business template (`src/template`). Both host directories are
 * gitignored (they are local development assets, never shipped), so this suite
 * SKIPS itself whenever either directory is absent — a fresh clone must stay
 * green.
 *
 * Asserted invariants:
 *   1. the three contract copies are byte-identical (one semantic source);
 *   2. all 18 skills exist and reference that contract;
 *   3. the stage → skill mapping holds on every line: the six pipeline
 *      directories are present, nothing unregistered appears, and a registered
 *      host-local skill is tolerated but never required (a fresh clone without
 *      it must stay green);
 *   4. no skill self-dispatches the next stage (`subagent_type` / `task tool`);
 *   5. all three SOPs carry the two orchestration sections;
 *   6. host differences stay inside the registered whitelist and every entry
 *      carries an explanation (a new difference cannot be added silently).
 *
 * Boundary: read-only, no network, no temp files; the whitelist is `as const`
 * so the type of every dimension is checked by tsc.
 */

import { describe, it, expect } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "../..");

/** The three asset lines, in the fixed order used by every assertion. */
const LINES = ["opencode", "pi", "template"] as const;
type LineName = (typeof LINES)[number];

/** Project-root-relative skill directories per line, keyed by pipeline stage. */
const STAGE_SKILLS = {
  clarify: { opencode: "design-und", pi: "design", template: "design" },
  plan: { opencode: "design-plan", pi: "plan", template: "plan" },
  "design-review": { opencode: "design-review", pi: "design-review", template: "design-review" },
  develop: { opencode: "fast-develop", pi: "develop", template: "develop" },
  review: { opencode: "code-review", pi: "review", template: "review" },
  fix: { opencode: "code-review-withfix", pi: "fix", template: "fix" },
} as const;

/** Project-root-relative roots of each line's assets. */
const LINE_ROOTS = {
  opencode: ".opencode",
  pi: ".pi",
  template: "src/template",
} as const;

/**
 * Registered host-local skill directories: extra skill folders that may exist on
 * a development host but are NOT part of the six pipeline skills. They are
 * tolerated when listed here and are OPTIONAL — a machine that lacks them must
 * stay green (a fresh clone ships neither). An unregistered addition or a rename
 * still fails the parity assertion below (230 CR-1-10 / CR-2-4).
 */
const HOST_LOCAL_SKILLS: Record<LineName, readonly string[]> = {
  opencode: ["ui-ux-pro-max"],
  pi: [],
  template: [],
} as const;

/** Registered host differences. Every dimension MUST carry a non-empty
 * explanation: adding a difference without registering it here fails the
 * contract (§7 keeps dispatch with the orchestrator; the rest are host APIs).
 */
const HOST_DIFFERENCES = {
  skillName: {
    opencode: "design-und / design-plan / fast-develop / code-review-withfix",
    pi: "design / plan / develop / review / fix",
    template: "design / plan / develop / review / fix",
    explanation: "Skill directory names are host-specific and are never renamed (R4-Q2).",
  },
  toolSyntax: {
    opencode: "task tool with subagent_type (main agent only)",
    pi: "no spawn tool on the stage; the plugin calls spawnStageSubagent",
    template: "no spawn tool on the stage; the plugin calls spawnStageSubagent",
    explanation: "Each host exposes a different dispatch API.",
  },
  dispatch: {
    opencode: "main agent dispatches via task after acceptance",
    pi: "plugin dispatches and routes after report validation",
    template: "plugin dispatches and routes after report validation",
    explanation: "Contract §7 assigns dispatch to the orchestrator; the host decides who that is.",
  },
  pathPrefix: {
    opencode: ".opencode/references/",
    pi: ".pi/references/",
    template: ".pi/references/",
    explanation: "Reference links resolve against the installed asset root: the shipped template installs to .pi/.",
  },
  verifier: {
    opencode: "self-check list plus on-disk acceptance by the main agent",
    pi: "plugin verifiers (design-review report, ledger closure, fix-report edit)",
    template: "plugin verifiers (design-review report, ledger closure, fix-report edit)",
    explanation: "Only the plugin hosts can enforce the report contract mechanically.",
  },
} as const satisfies Record<string, Record<LineName | "explanation", string>>;

/** Absolute path of a line's root directory. */
function lineRoot(line: LineName): string {
  return path.join(ROOT, LINE_ROOTS[line]);
}

/** True when both local host asset directories exist (this repo only). */
function hasLocalHostLines(): boolean {
  return fs.existsSync(lineRoot("opencode")) && fs.existsSync(lineRoot("pi"));
}

/** Absolute path of a stage skill document on a line. */
function skillPath(line: LineName, stage: keyof typeof STAGE_SKILLS): string {
  return path.join(lineRoot(line), "skills", STAGE_SKILLS[stage][line], "SKILL.md");
}

/** Reads a UTF-8 file. */
function readFile(absolutePath: string): string {
  return fs.readFileSync(absolutePath, "utf-8");
}

/** SHA-256 hex digest of a file's bytes. */
function fileDigest(absolutePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(absolutePath)).digest("hex");
}

/** Sorted skill directory names actually present on a line. */
function skillDirectories(line: LineName): string[] {
  const skillsRoot = path.join(lineRoot(line), "skills");
  return fs
    .readdirSync(skillsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/**
 * The parity suite only runs in the development repo. Both host directories are
 * gitignored, so a shallow environment must skip instead of failing.
 */
const parityDescribe = hasLocalHostLines() ? describe : describe.skip;

// ─── 231: reference-link policy ──────────────────────────────────────────────
//
// Six rules that keep every reference to a line's own `references/` asset in the
// `verb + [<basename>.md](<anchor>/references/<basename>)` form. The rules are
// evaluated by one collector so the report of a regression is the violation
// list itself (rule number + document position).

/** Repo-root-relative form of an absolute path (stable across platforms). */
function repoRelativePath(absolutePath: string): string {
  return path.relative(ROOT, absolutePath).split(path.sep).join("/");
}

/** Minimal file record: document path plus its lines, 1-based for reporting. */
interface ScannedDocument {
  readonly relPath: string;
  readonly lines: readonly string[];
}

/** Recursive file listing under a directory (absolute paths, sorted). */
function listFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const child = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...listFiles(child));
    } else if (entry.isFile()) {
      found.push(child);
    }
  }
  return found.sort();
}

/**
 * Every asset file under a line's `references/` directory, as
 * `references/`-relative POSIX paths (nested `*_spec/` files included).
 */
function referenceAssetPaths(line: LineName): Set<string> {
  const referencesRoot = path.join(lineRoot(line), "references");
  const assets = new Set<string>();
  for (const file of listFiles(referencesRoot)) {
    assets.add(path.relative(referencesRoot, file).split(path.sep).join("/"));
  }
  return assets;
}

/**
 * Scan surface (R2-Q1-A): the six stage skills, `agents/*.md` and every file
 * under `references/`. Never `readdir(skills/)`: host-local skills such as
 * `ui-ux-pro-max` are not plugin assets.
 */
function scannedDocuments(line: LineName): ScannedDocument[] {
  const documents: ScannedDocument[] = [];
  const addFile = (absolutePath: string): void => {
    documents.push({
      relPath: repoRelativePath(absolutePath),
      lines: readFile(absolutePath).split("\n"),
    });
  };
  for (const stage of Object.keys(STAGE_SKILLS) as (keyof typeof STAGE_SKILLS)[]) {
    addFile(skillPath(line, stage));
  }
  for (const file of listFiles(path.join(lineRoot(line), "agents"))) {
    if (file.endsWith(".md")) addFile(file);
  }
  for (const file of listFiles(path.join(lineRoot(line), "references"))) addFile(file);
  return documents;
}

/**
 * Strips `@`, `./`, the line anchor and a leading `references/` so the result
 * can be compared with `referenceAssetPaths` (B5 — relative path, never the
 * bare basename: six `*_spec/verify.md` files share one basename).
 */
function referenceRelativePath(raw: string, prefix: string): string {
  let token = raw.trim().replace(/^@/, "").replace(/^\.\//, "");
  if (token.startsWith(prefix)) token = token.slice(prefix.length);
  if (token.startsWith("references/")) token = token.slice("references/".length);
  return token;
}

/**
 * True when a token is meant to name a concrete asset (B11). Convention tokens
 * (`references/...`, `<anchor>/references/`) are shape-exempt: they document the
 * anchor convention itself, so an existence check would be meaningless.
 */
function hasAssetShape(token: string): boolean {
  if (!token.includes("references/")) return false;
  if (!/\.(?:md|yml)$/.test(token)) return false;
  if (token.endsWith("/")) return false;
  return !/\.\.\.|[{}*<>]|\s/.test(token);
}

/** Rule 1/6 shared test: a concrete asset-shaped token that must resolve. */
function isReferenceAsset(raw: string, prefix: string, assets: Set<string>): boolean {
  return hasAssetShape(raw) && assets.has(referenceRelativePath(raw, prefix));
}

/**
 * Rule 6 test (B11): only asset-shaped tokens are existence-checked. A
 * convention token (`references/...`, `<anchor>/references/`) is skipped
 * instead of reported, so documenting the anchor convention stays legal.
 */
function isMissingReferenceAsset(raw: string, prefix: string, assets: Set<string>): boolean {
  return hasAssetShape(raw) && !assets.has(referenceRelativePath(raw, prefix));
}

/**
 * Top-level `.md` asset basenames of a line. A bare basename is only
 * unambiguous because no basename repeats between top-level and `*_spec/`
 * assets (six `*_spec/verify.md` files share a basename, but that name is not a
 * top-level asset), so a bare name resolves to exactly one target (B5).
 */
function topLevelAssetBasenames(line: LineName): Set<string> {
  const referencesRoot = path.join(lineRoot(line), "references");
  const names = new Set<string>();
  for (const entry of fs.readdirSync(referencesRoot, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".md")) names.add(entry.name);
  }
  return names;
}

/** A `[text](target)` markdown link found in one line. */
interface MarkdownLink {
  readonly text: string;
  readonly target: string;
}

/** Extracts every inline markdown link of a line (no nested-bracket support). */
function markdownLinks(line: string): MarkdownLink[] {
  const links: MarkdownLink[] = [];
  const pattern = /\[([^\]]*)\]\(([^)\s]*)\)/g;
  let match = pattern.exec(line);
  while (match !== null) {
    links.push({ text: match[1] ?? "", target: match[2] ?? "" });
    match = pattern.exec(line);
  }
  return links;
}

/** Extracts every single-backtick inline-code fragment of a line. */
function inlineCodeFragments(line: string): string[] {
  return [...line.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? "");
}

/** Rule 3: a `@`-prefixed reference path (host-neutral, anchor-optional). */
const AT_REFERENCE = /@(?:\.opencode|\.pi|src\/template)?\/references\//;

/** Rule 5: a manual host tool instruction, not the natural phrase `… tools`. */
const MANUAL_TOOL_INSTRUCTION = /`(?:read|write|edit|grep)`\s+tool\b/i;

/**
 * Collects every violation of rules 1-6 across all three lines. An empty array
 * means the policy holds; the element strings double as the assertion message.
 */
function collectReferenceViolations(): string[] {
  const violations: string[] = [];
  for (const line of LINES) {
    const prefix = HOST_DIFFERENCES.pathPrefix[line];
    const assets = referenceAssetPaths(line);
    const topLevelAssets = topLevelAssetBasenames(line);
    for (const document of scannedDocuments(line)) {
      document.lines.forEach((text, index) => {
        const where = `${document.relPath}:${index + 1}`;
        const report = (rule: number, detail: string): void => {
          violations.push(`${where} rule${rule} ${detail}`);
        };
        // Rule 3 + rule 5 apply to the whole line, not only inline code.
        if (AT_REFERENCE.test(text)) report(3, "raw @-prefixed reference");
        if (MANUAL_TOOL_INSTRUCTION.test(text)) report(5, "manual tool instruction");
        // Rule 1: a concrete asset named in inline code must be a link instead.
        // Both the path form (`references/x.md`) and the bare basename form
        // (`develop_commit_template.md`) are covered.
        for (const fragment of inlineCodeFragments(text)) {
          const token = fragment.trim();
          if (token.endsWith(".md") && topLevelAssets.has(token)) {
            report(1, `unlinked reference ${token}`);
            continue;
          }
          if (!isReferenceAsset(token, prefix, assets) || !token.endsWith(".md")) continue;
          report(1, `unlinked reference ${referenceRelativePath(token, prefix)}`);
        }
        for (const link of markdownLinks(text)) {
          if (!link.target.includes("references/")) continue;
          // Rule 2: the link text must be the target's basename with `.md`.
          if (link.text !== path.posix.basename(link.target)) {
            report(2, `link text misses .md: ${link.text}`);
          }
          // Rule 4: the target must start with the registered anchor.
          if (!link.target.startsWith(prefix)) report(4, `wrong anchor ${link.target}`);
          // Rule 6: an asset-shaped target must exist on this line.
          if (isMissingReferenceAsset(link.target, prefix, assets)) {
            report(6, `missing reference asset ${referenceRelativePath(link.target, prefix)}`);
          }
        }
        // Rule 6 also covers asset-shaped inline-code paths (never a bare
        // basename: a bare name carries no anchor, so it is rule 1's surface).
        for (const fragment of inlineCodeFragments(text)) {
          const token = fragment.trim();
          if (!token.includes("references/")) continue;
          if (isMissingReferenceAsset(token, prefix, assets)) {
            report(6, `missing reference asset ${referenceRelativePath(token, prefix)}`);
          }
        }
      });
    }
  }
  return violations;
}

parityDescribe("230 Phase 6: cross-line skill parity", () => {
  it("ships three byte-identical copies of the review-loop contract", () => {
    const digests = LINES.map((line) => fileDigest(path.join(lineRoot(line), "references", "review-loop-contract.md")));
    expect(new Set(digests).size).toBe(1);
  });

  it("has all 18 skills and every skill references the shared contract", () => {
    for (const line of LINES) {
      for (const stage of Object.keys(STAGE_SKILLS) as (keyof typeof STAGE_SKILLS)[]) {
        const target = skillPath(line, stage);
        expect(fs.existsSync(target)).toBe(true);
        expect(readFile(target)).toContain("review-loop-contract.md");
      }
    }
  });

  it("maps every stage to exactly one skill directory per line", () => {
    for (const line of LINES) {
      const expected: string[] = Object.values(STAGE_SKILLS)
        .map((mapping) => mapping[line])
        .sort();
      const actual = skillDirectories(line);
      // (1) The six pipeline directories MUST be present with their registered
      // names — a rename or a missing pipeline skill fails here.
      for (const name of expected) {
        expect(actual).toContain(name);
      }
      // (2) Nothing unregistered may appear: the difference between what is on
      // disk and the six registered names MUST stay inside the host-local
      // whitelist, so an unregistered addition still fails.
      const extras = actual.filter((name) => !expected.includes(name));
      const unregistered = extras.filter((name) => !HOST_LOCAL_SKILLS[line].includes(name));
      expect(unregistered).toEqual([]);
      // (3) A registered host-local skill is OPTIONAL: it may be absent on a
      // machine that never installed it, so presence is tolerated, never
      // required (a fresh clone must stay green — B12).
    }
  });

  it("has no skill self-dispatching the next stage", () => {
    for (const line of LINES) {
      for (const stage of Object.keys(STAGE_SKILLS) as (keyof typeof STAGE_SKILLS)[]) {
        const content = readFile(skillPath(line, stage));
        expect(content).not.toContain("subagent_type");
        expect(content).not.toContain("task tool");
      }
    }
  });

  it("keeps both orchestration sections in all three SOPs", () => {
    for (const line of LINES) {
      const sop = readFile(path.join(lineRoot(line), "references", "sop.md"));
      expect(sop).toContain("## Review Loop Contract");
      expect(sop).toContain("## Master Agent Orchestration Contract");
    }
  });

  it("registers every host difference with an explanation and covers all lines", () => {
    const dimensions = Object.keys(HOST_DIFFERENCES);
    expect(dimensions.sort()).toEqual(["dispatch", "pathPrefix", "skillName", "toolSyntax", "verifier"]);
    for (const entry of Object.values(HOST_DIFFERENCES)) {
      expect(entry.explanation.length).toBeGreaterThan(0);
      for (const line of LINES) {
        expect(entry[line].length).toBeGreaterThan(0);
      }
    }
  });

  it("keeps every reference asset a verb-and-link reference on all three lines", () => {
    expect(collectReferenceViolations()).toEqual([]);
  });
});

parityDescribe("242 Phase 1: cross-line restraint doctrine and live-line locks", () => {
  it("keeps opencode and template antipatterns.md byte-identical", () => {
    const opencode = path.join(lineRoot("opencode"), "references", "antipatterns.md");
    const template = path.join(lineRoot("template"), "references", "antipatterns.md");
    expect(fileDigest(opencode)).toBe(fileDigest(template));
  });

  it("links the doctrine from the live plan, develop and review skills", () => {
    const link = "[antipatterns.md](.opencode/references/antipatterns.md)";
    for (const stage of ["plan", "develop", "review"] as const) {
      expect(readFile(skillPath("opencode", stage))).toContain(link);
    }
  });

  it("relaxes the live code-review suggestion restriction", () => {
    const review = readFile(skillPath("opencode", "review"));
    expect(review).not.toContain("Improvement suggestions are limited to");
  });

  it("ships Critical Rules and the Unit Tests Core rule in both develop skills", () => {
    for (const line of ["opencode", "template"] as const) {
      const develop = readFile(skillPath(line, "develop"));
      expect(develop).toContain("Critical Rules");
      expect(develop).toContain("Must follow the requirements in plan `Unit Tests Core`");
    }
  });

  it("locks the Unit Tests Core necessity rationale on the live plan skill", () => {
    const plan = readFile(skillPath("opencode", "plan"));
    // The behavior-less PO/DTO rule must stay readable; a dropped negation
    // character once broke the sentence without failing any test (CR-1-1).
    expect(plan).toContain("necessity rationale");
    expect(plan).toContain("不为无行为的数据载体（PO/DTO）规划测试");
  });
});

parityDescribe("243: cross-line SOP restructure locks", () => {
  /** Reads one asset line's SOP document. */
  function readSop(line: LineName): string {
    return readFile(path.join(lineRoot(line), "references", "sop.md"));
  }

  /** Extracts the single fenced mermaid block of a SOP, or null when missing or duplicated. */
  function extractMermaidBlock(sop: string): string | null {
    const blocks = [...sop.matchAll(/```mermaid\n([\s\S]*?)```/g)];
    return blocks.length === 1 ? (blocks[0][1] ?? null) : null;
  }

  it("keeps pi/template mermaid identical and the opencode diagram fully named", () => {
    const pair = (["pi", "template"] as const).map((line) => {
      const sop = readSop(line);
      expect([...sop.matchAll(/```mermaid\n/g)].length).toBe(1);
      return extractMermaidBlock(sop) ?? "";
    });
    expect(pair[0].length).toBeGreaterThan(0);
    expect(pair[0]).toBe(pair[1]);
    const opencode = readSop("opencode");
    expect([...opencode.matchAll(/```mermaid\n/g)].length).toBe(1);
    const block = extractMermaidBlock(opencode) ?? "";
    const participants = block.split("\n").filter((l) => l.trimStart().startsWith("participant "));
    expect(participants.length).toBe(7);
    for (const name of ["User", "Main Agent", "feat-design-plan-agent", "design-review-agent",
      "develop-agent", "code-review-agent", "code-review-withfix-agent"]) {
      expect(participants.some((l) => l.includes(name))).toBe(true);
    }
  });

  it("keeps the host-scoped plugin trims in both directions", () => {
    const opencode = readSop("opencode");
    expect(opencode).not.toContain("pending_spawn_stalled");
    expect(opencode).not.toContain("onExhausted");
    expect(opencode).not.toContain("requiredCommands");
    for (const line of ["pi", "template"] as const) {
      const sop = readSop(line);
      expect(sop).toContain("pending_spawn_stalled");
      expect(sop).toContain("onExhausted");
    }
  });

  it("keeps the three-consecutive-failures hard stop in exactly one place per SOP", () => {
    for (const line of LINES) {
      const sop = readSop(line);
      expect(sop.match(/Three consecutive failures/g)?.length ?? 0).toBe(1);
    }
  });

  it("carries the approved structure headings on every line", () => {
    for (const line of ["pi", "template"] as const) {
      const sop = readSop(line);
      for (const heading of [
        "# Pillar 1 — Process Norms",
        "# Pillar 2 — Master & Sub-Agent Responsibilities",
        "# Pillar 3 — Model Attention Points",
      ]) {
        expect(sop).toContain(heading);
      }
    }
    const opencode = readSop("opencode");
    for (const heading of ["# Dispatch Flow", "# Agent Responsibility Norms", "## Verification Budget"]) {
      expect(opencode).toContain(heading);
    }
  });
});