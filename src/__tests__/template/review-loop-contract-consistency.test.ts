/**
 * 230 Phase 5: template-internal review-loop contract consistency.
 *
 * The shipped template must teach ONE set of review-loop criteria across its
 * skills, references, agents and stage prompts. This suite anchors the
 * semantics that drift most easily:
 *   - the deprecated Chinese SOP is gone (B9) and never resurrects;
 *   - the contract file exists, keeps its nine sections and carries no
 *     unresolvable placeholder tokens;
 *   - all six template skills reference that contract instead of restating it;
 *   - the design-review / review / fix criteria appear in every artifact that
 *     the plugin or the model reads (skill, agent, report template, stage
 *     prompt);
 *   - the SOP keeps the two orchestration sections while `sop.md`'s
 *     PIPELINE AUTOMATION RULES assertions stay in template-defaults.test.ts;
 *   - 242: the over-generation restraint doctrine ships non-empty and the
 *     template skills keep their deduped links, Critical Rules, ported test
 *     rule, repaired fix numbering and retained general review defaults.
 *
 * Scope: structure and semantic markers only — prose wording stays free so the
 * assets can be re-written without breaking this suite. Content assertions use
 * pure `fs` + `yaml` only. The one runtime import is allowed on purpose: the
 * plan-review artifact name is asserted against the REAL derivation
 * (`core/naming/doc-naming`) so the guard cannot drift with a hand-typed
 * string, and that module is a pure-function naming layer (no I/O, no state).
 * No other runtime module may be imported here, and the suite never reads
 * `.opencode` / `.pi`.
 */

import { describe, it, expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { parse as yamlParse } from "yaml";
import { designReviewDocFileName, NEW_DESIGN_REVIEW_RE } from "../../core/naming/doc-naming";

const TEMPLATE_DIR = path.resolve(__dirname, "../../template");
const REFERENCES_DIR = path.join(TEMPLATE_DIR, "references");
const SKILLS_DIR = path.join(TEMPLATE_DIR, "skills");

const CONTRACT_FILE = "review-loop-contract.md";
const SKILL_NAMES = ["design", "plan", "design-review", "develop", "review", "fix"] as const;
const FORBIDDEN_CONTRACT_TOKENS = ["{designDir}", "{reviewDir}", "{jobsDir}", "Template-TODO"] as const;

/** Reads a file relative to the template root (UTF-8). */
function readTemplate(relativePath: string): string {
  return fs.readFileSync(path.join(TEMPLATE_DIR, relativePath), "utf-8");
}

/** Reads a skill document by its directory name. */
function readSkill(name: string): string {
  return fs.readFileSync(path.join(SKILLS_DIR, name, "SKILL.md"), "utf-8");
}

/** Returns the value of a top-level `key: |` YAML block from the stage prompt file. */
function readYamlBlock(yml: string, key: string): string {
  const parsed = yamlParse(yml) as Record<string, unknown>;
  const value = parsed[key];
  if (typeof value !== "string") {
    throw new Error(`Missing YAML block: ${key}`);
  }
  return value;
}

describe("230 Phase 5: review-loop contract consistency (template)", () => {
  it("does not ship the deprecated Chinese SOP", () => {
    expect(fs.existsSync(path.join(REFERENCES_DIR, "sop_CN.md"))).toBe(false);
  });

  it("ships the shared contract with its nine sections and no unresolved tokens", () => {
    const contract = fs.readFileSync(path.join(REFERENCES_DIR, CONTRACT_FILE), "utf-8");
    expect(contract.match(/^## /gm)?.length ?? 0).toBe(9);
    for (const token of FORBIDDEN_CONTRACT_TOKENS) {
      expect(contract).not.toContain(token);
    }
    // host-neutral: the contract must not name either development host
    expect(contract).not.toContain(".opencode");
    expect(contract).not.toContain(".pi/");
  });

  it("has every template skill reference the shared contract", () => {
    for (const name of SKILL_NAMES) {
      expect(readSkill(name)).toContain(CONTRACT_FILE);
    }
  });

  it("teaches the blocking set and the ledger in every design-review artifact", () => {
    const artifacts = [
      readSkill("design-review"),
      readTemplate(path.join("agents", "design-review-agent.md")),
      readTemplate(path.join("references", "design_review_report_template.md")),
      readYamlBlock(readTemplate(path.join("references", "pipeline-stage-prompt.yml")), "stage_deliverable_design-review"),
    ];
    for (const artifact of artifacts) {
      expect(artifact).toContain("BLOCKING");
      expect(artifact).toContain("Issue Ledger");
    }
  });

  it("gives code review stable CR ids and a ledger", () => {
    const reviewSkill = readSkill("review");
    const reportTemplate = readTemplate(path.join("references", "review_report_template.md"));
    for (const artifact of [reviewSkill, reportTemplate]) {
      expect(artifact).toContain("CR-<round>-");
      expect(artifact).toContain("Issue Ledger");
    }
  });

  it("keeps the code-review report template code block in step with the review skill fields", () => {
    // CR-3-1: the agent copies the template's code block verbatim, so a field
    // the skill requires but the block omits is silently lost from every round
    // report. The block itself (not just the surrounding prose) must carry the
    // same field set the review skill asks for.
    const reportTemplate = readTemplate(path.join("references", "review_report_template.md"));
    const block = /```[\s\S]*?```/.exec(reportTemplate)?.[0] ?? "";
    expect(block.length).toBeGreaterThan(0);
    for (const field of ["Scope for this round", "new / regression", "Open blocking:", "Open ids:"]) {
      expect(block).toContain(field);
    }
    // ... and the review skill must actually require them, so the assertion
    // above cannot silently outlive the skill's own requirement
    const reviewSkill = readSkill("review");
    for (const required of ["Scope for this round", "Open blocking", "Open ids", "regression"]) {
      expect(reviewSkill).toContain(required);
    }
    // the field contract table must register the new/regression field too
    expect(reportTemplate).toMatch(/\|\s*`new \/ regression`\s*\|/);
  });

  it("records the three-value fix disposition and the write protection", () => {
    const fixSkill = readSkill("fix");
    expect(fixSkill).toContain("Accepted risk");
    expect(fixSkill).toContain("write-protected");
  });

  it("parses the stage prompt YAML and keeps the DR id/ledger contract in the design-review deliverable", () => {
    const yml = readTemplate(path.join("references", "pipeline-stage-prompt.yml"));
    const deliverable = readYamlBlock(yml, "stage_deliverable_design-review");
    expect(deliverable).toContain("DR-<round>-n");
    expect(deliverable).toContain("## Issue Ledger");
    // stage_deliverable_review teaches the CR ids of the code-review loop
    expect(readYamlBlock(yml, "stage_deliverable_review")).toContain("CR-<round>-n");
  });

  it("keeps both orchestration sections in the SOP", () => {
    const sop = readTemplate(path.join("references", "sop.md"));
    expect(sop).toContain("## Review Loop Contract");
    expect(sop).toContain("## Master Agent Orchestration Contract");
    // the chain must list design-review between plan and develop
    expect(sop).toMatch(/design-plan\s*→\s*design-review\s*→\s*develop/);
  });

  it("names the plan-review artifact with the runtime derivation, never the plan basename", () => {
    // CR-2-1: the contract §8 row is repeated verbatim by the SOP, the design
    // plan/review skills and the guide. All of them must teach the SAME family
    // the plugin derives, otherwise the report never matches
    // NEW_DESIGN_REVIEW_RE and the cross-round ledger closure is skipped.
    const runtimeName = designReviewDocFileName("230_Feat", 2);
    expect(runtimeName).toBe("Design_Review_2_230_Feat_Design.md");
    expect(NEW_DESIGN_REVIEW_RE.test(runtimeName)).toBe(true);
    // the plan-basename shape does not belong to the recognized family
    expect(NEW_DESIGN_REVIEW_RE.test("Design_Review_2_230_Feat_Plan.md")).toBe(false);

    // The contract and the SOP teach the name; the skill defers to the spawn
    // context but must never teach the plan-basename shape either.
    for (const artifact of [
      readTemplate(path.join("references", "review-loop-contract.md")),
      readTemplate(path.join("references", "sop.md")),
    ]) {
      expect(artifact).toContain("Design_Review_{index}_{reqBase}_Design.md");
    }
    for (const artifact of [
      readTemplate(path.join("references", "review-loop-contract.md")),
      readTemplate(path.join("references", "sop.md")),
      readSkill("design-review"),
    ]) {
      expect(artifact).not.toContain("Design_Review_{index}_{docBase}");
    }
  });

  it("makes the Issue Ledger mandatory in every round", () => {
    // CR-2-2: the template must never teach omitting the ledger — the verifier
    // requires it as soon as a previous report is readable.
    const reportTemplate = readTemplate(path.join("references", "design_review_report_template.md"));
    expect(reportTemplate).toContain("## Issue Ledger");
    expect(reportTemplate).toMatch(/never optional/i);
    expect(reportTemplate).not.toMatch(/\(omit it\)/i);
    expect(reportTemplate.toLowerCase()).not.toContain("stays empty");
    expect(reportTemplate).toMatch(/EVERY round/);
  });
});

describe("242: over-generation restraint doctrine and skill simplification (template)", () => {
  it("ships a non-empty antipatterns doctrine with smells, preconditions and anchors", () => {
    const content = readTemplate(path.join("references", "antipatterns.md"));
    expect(content.trim().length).toBeGreaterThan(0);
    for (const smell of [
      "Speculative Generality",
      "Data Class",
      "Comments-as-deodorant",
      "Large Class",
      "Duplicated Code",
      "Dead Code",
    ]) {
      expect(content).toContain(smell);
    }
    expect(content.toLowerCase()).toContain("judgment signal");
    expect(content.toLowerCase()).toContain("precondition");
    expect(content).toContain("500");
    expect(content).toContain("1000");
  });

  it("dedupes the YAGNI ladder into the doctrine link on plan/develop/review", () => {
    const link = "[antipatterns.md](.pi/references/antipatterns.md)";
    for (const name of ["plan", "develop", "review"]) {
      const skill = readSkill(name);
      expect(skill).toContain(link);
      expect(skill).not.toContain("If solvable by the standard library, use the standard library.");
    }
  });

  it("ships Critical Rules and the ported Unit Tests Core rule in develop", () => {
    const skill = readSkill("develop");
    expect(skill).toContain("## Critical Rules (Always Apply)");
    expect(skill).toContain(
      "**Unit Tests**: Must follow the requirements in plan `Unit Tests Core`, no self-inferred or speculative implementation.",
    );
  });

  it("repairs the fix skill item numbering", () => {
    const skill = readSkill("fix");
    expect(skill).not.toContain("it 5. references");
    expect(skill).toContain("it references does not exist");
  });

  it("requires a necessity rationale for Unit Tests Core in plan", () => {
    const skill = readSkill("plan");
    expect(skill).toContain("behavior or risk it verifies");
    expect(skill).toContain("PO/DTO");
  });

  it("retains the general review defaults and the {stack} fill-in instruction", () => {
    const skill = readSkill("review");
    expect(skill).toContain("NonNull check");
    expect(skill).toContain("failure in batch processing");
    expect(skill).toContain("replace `{stack}` with the project stack");
  });
});

describe("243: minimal-diagram SOP restructure (template)", () => {
  /** Extracts the single fenced mermaid block of a SOP, or null when missing or duplicated. */
  function extractMermaidBlock(sop: string): string | null {
    const blocks = [...sop.matchAll(/```mermaid\n([\s\S]*?)```/g)];
    return blocks.length === 1 ? (blocks[0][1] ?? null) : null;
  }

  it("ships exactly one high-level review-loop diagram with the locked shape", () => {
    const sop = readTemplate(path.join("references", "sop.md"));
    // A second diagram would recreate the double-notation redundancy the restructure removed.
    expect([...sop.matchAll(/```mermaid\n/g)].length).toBe(1);
    const block = extractMermaidBlock(sop);
    expect(block).not.toBeNull();
    const source = block ?? "";
    const lines = source.split("\n").map((line) => line.trim());
    expect(lines[0]).toBe("sequenceDiagram");
    expect(lines.filter((line) => line.startsWith("participant ")).length).toBeLessThanOrEqual(3);
    expect(lines.filter((line) => line.includes("->>") || line.includes("-->>")).length).toBeLessThanOrEqual(10);
    expect(lines.filter((line) => line.startsWith("alt ")).length).toBe(1);
    expect(lines.filter((line) => line === "end").length).toBe(1);
    // The link-policy scan has no code-block exemption: backticks, links and asset
    // paths inside the mermaid source would leak asset names or render broken links.
    expect(source).not.toContain("`");
    expect(source).not.toContain("](");
    expect(source).not.toContain("references/");
  });

  it("states the full-suite budget exactly once (§Verification Budget #3 only)", () => {
    const sop = readTemplate(path.join("references", "sop.md"));
    expect(sop.match(/exactly twice/g)?.length ?? 0).toBe(1);
  });

  it("declares the test-budget ownership boundary in the SOP", () => {
    const sop = readTemplate(path.join("references", "sop.md"));
    expect(sop).toContain("sole anchor");
  });

  it("groups the SOP into the three approved pillars", () => {
    const sop = readTemplate(path.join("references", "sop.md"));
    for (const heading of [
      "# Pillar 1 — Process Norms",
      "# Pillar 2 — Master & Sub-Agent Responsibilities",
      "# Pillar 3 — Model Attention Points",
    ]) {
      expect(sop).toContain(heading);
    }
  });
});