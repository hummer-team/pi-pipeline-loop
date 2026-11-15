/**
 * 192 Phase 5 (K01/K11) + 193 Phase 4 (task 2): template asset consistency.
 *
 * The SHIPPED assets must satisfy the runtime contracts they will face:
 * - pipeline-stage-prompt.yml `design_review_update_prompt` renders cleanly
 *   through the strict renderer (only declared tokens, exact association
 *   fields, non-brace example fields);
 * - design-review verify.md anchors load and expose verdict + issueHeading
 *   runtime patterns;
 * - the report template carries ALL identity header rows the verifier
 *   enforces;
 * - the update Markdown is NO LONGER part of the runtime selection: deleting
 *   it cannot change what gets dispatched;
 * - a business-level custom YAML value is what wins (single source);
 * - 193: the shipped SKILL/agent/template/YML assets teach EXACTLY the
 *   confirmed decision semantics (issues precedence, four sections, mode
 *   routing owned by the plugin, report-only write scope) and the shipped
 *   smart YAML key stays in sync with the built-in default;
 * - 194 (C1): BOTH shipped update-template sources carry the REQUIRED
 *   `{updateReceiptDoc}` token, the receipt is never proxy-verified through
 *   the ordinary completion-marker machinery, and the ordinary confirm/SOP
 *   assets (clarify marker, manual/auto confirms, develop's real nextStage)
 *   remain untouched.
 */

import { describe, it, expect } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadVerifyContractAnchors } from "../../utils/contract-loader";
import {
  renderDesignReviewUpdatePromptText,
  DESIGN_REVIEW_UPDATE_PROMPT_KEY,
  REQUIRED_UPDATE_PROMPT_TOKEN,
} from "../../core/design-review/prompt";
import type { DesignReviewUpdatePromptParams } from "../../core/design-review/prompt";
import {
  DESIGN_REVIEW_SMART_DECISION_PROMPT_KEY,
  renderDesignReviewSmartTemplateText,
} from "../../core/design-review/smart-prompt";
import type { DesignReviewSmartPromptParams } from "../../core/design-review/smart-prompt";
import {
  DEFAULT_DESIGN_REVIEW_SMART_DECISION_PROMPT,
  DEFAULT_DESIGN_REVIEW_UPDATE_PROMPT,
} from "../../constants";
import { buildDesignReviewAuthorisationPrompt } from "../../core/design-review/authorization";
import { resetPromptConfigCache } from "../../core/prompt-config";
import { makeTestConfig } from "../helpers";
import { computeHash } from "../../core/design-review/state";
import type { ConfirmMode } from "../../types";
// 193 fix (review issue 3): heading-tolerance parity between the deployed
// verify.md declarations and the trusted domain contract.
import { parseFrontmatter } from "../../core/verify-frontmatter";
import { requiredReportSections } from "../../core/design-review/report-contract";
import { DEFAULT_ISSUE_HEADING_PATTERN } from "../../core/design-review/report-sections";

const TEMPLATE_ROOT = path.join(__dirname, "..", "..", "template");

function readTemplate(rel: string): string {
  return fs.readFileSync(path.join(TEMPLATE_ROOT, rel), "utf-8");
}

function params(): DesignReviewUpdatePromptParams {
  return {
    pipelineId: "pipe-tpl",
    planDoc: "/abs/docs/X_plan.md",
    reviewDoc: "/abs/docs/review-design-1-X_plan.md",
    round: 1,
    operationId: "op-tpl-update",
    baselinePlanHash: "a".repeat(64),
    issues: ["issue one"],
    // 194 Phase 1 (C1): the standalone receipt document path is required.
    updateReceiptDoc: "/abs/docs/X_plan/plan-update-1-op-tpl-update-X_plan.md",
  };
}

describe("192 Phase 5: shipped design-review assets", () => {
  it("report template carries every identity header row the verifier enforces", () => {
    const tpl = readTemplate(path.join("references", "design_review_report_template.md"));
    for (const row of ["**pipeline**", "**plan**", "**round**", "**operationId**", "**baselinePlanHash**"]) {
      expect(tpl).toContain(row);
    }
    // issues sentinel guidance
    expect(tpl.toLowerCase()).toContain("none");
  });

  it("update prompt YAML key renders through the STRICT renderer (no unknown/brace-example tokens)", () => {
    const yml = readTemplate(path.join("references", "pipeline-stage-prompt.yml"));
    const lines = yml.split("\n");
    const startIdx = lines.findIndex((l) => l === `${DESIGN_REVIEW_UPDATE_PROMPT_KEY}: |`);
    expect(startIdx).toBeGreaterThan(-1);
    const block: string[] = [];
    for (let i = startIdx + 1; i < lines.length; i++) {
      const line = lines[i]!;
      if (line.trim() !== "" && !/^[ \t]/.test(line)) break;
      block.push(line);
    }
    const body = block.map((l) => (l.startsWith("   ") ? l.slice(3) : l)).join("\n").trimEnd();
    const rendered = renderDesignReviewUpdatePromptText(body, params());
    expect(rendered).toContain("**Round**: 1");
    expect(rendered).toContain("op-tpl-update");
    expect(rendered).toContain("/abs/docs/review-design-1-X_plan.md");
    // no leftover runtime braces
    expect(rendered).not.toMatch(/\{\{?\s*(operationId|round|reviewDoc|planDoc|pipelineId|baselinePlanHash)\s*\}?\}/);
  });

  it("verify.md anchors load with verdict + issueHeading pattern sets", async () => {
    // Point the contract loader at the shipped template dir
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dr-assets-"));
    try {
      const dest = path.join(projectRoot, ".pi", "references", "design-review_spec");
      fs.mkdirSync(dest, { recursive: true });
      fs.copyFileSync(
        path.join(TEMPLATE_ROOT, "references", "design-review_spec", "verify.md"),
        path.join(dest, "verify.md"),
      );
      const config = makeTestConfig({ projectRoot });
      const { anchors, issues } = await loadVerifyContractAnchors(config, "design-review");
      expect(issues).toEqual([]);
      expect(anchors.verdict?.patterns.length).toBeGreaterThan(0);
      // every verdict pattern exposes capture group 1
      for (const p of anchors.verdict!.patterns) {
        const re = new RegExp(`${p}|`);
        expect(re.exec("")!.length - 1).toBeGreaterThanOrEqual(1);
      }
      // 193 fix (review issue 3): the anchor carries the contract's tolerance
      // (levels 1–4 + bilingual aliases) — assert it BEHAVES like the default,
      // not that it contains a literal label.
      const anchor = anchors.issueHeading?.patterns[0] ?? "";
      expect(new RegExp(anchor, "im").test("## Issues")).toBe(true);
      expect(new RegExp(anchor, "im").test("### 问题")).toBe(true);
      expect(new RegExp(anchor, "im").test("## 问题列表")).toBe(true);
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("the historical update Markdown is not part of the runtime selection", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dr-assets-md-"));
    try {
      // .pi exists but NO YAML file → selection falls to constants default;
      // presence/absence of the Markdown must not change the content hash.
      fs.mkdirSync(path.join(projectRoot, ".pi", "references"), { recursive: true });
      const config = makeTestConfig({ projectRoot });
      const { selectDesignReviewUpdateTemplate } = await import("../../core/design-review/prompt");
      resetPromptConfigCache();
      const sel1 = await selectDesignReviewUpdateTemplate(config);
      fs.writeFileSync(
        path.join(projectRoot, ".pi", "references", "design-review-update-prompt.md"),
        "LEGACY MARKDOWN MUST NOT BE READ",
        "utf-8",
      );
      resetPromptConfigCache();
      const sel2 = await selectDesignReviewUpdateTemplate(config);
      expect(sel2.source).toBe("default");
      expect(sel2.contentHash).toBe(sel1.contentHash);
      expect(computeHash("LEGACY MARKDOWN MUST NOT BE READ")).not.toBe(sel2.contentHash);
    } finally {
      resetPromptConfigCache();
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("business-custom YAML value beats the default (single custom source, K04)", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dr-assets-yml-"));
    try {
      const dir = path.join(projectRoot, ".pi", "references");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "pipeline-stage-prompt.yml"),
        `${DESIGN_REVIEW_UPDATE_PROMPT_KEY}: |\n   CUSTOM BUSINESS TEXT {operationId}\n`,
        "utf-8",
      );
      const config = makeTestConfig({ projectRoot });
      const { selectDesignReviewUpdateTemplate } = await import("../../core/design-review/prompt");
      resetPromptConfigCache();
      const sel = await selectDesignReviewUpdateTemplate(config);
      expect(sel.source).toBe("yaml");
      expect(sel.templateText).toContain("CUSTOM BUSINESS TEXT");
    } finally {
      resetPromptConfigCache();
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

// ─── 193 Phase 4 (task 2): decision-contract asset consistency ───────────────

/** Extract a YAML block-scalar body by key, auto-dedenting its base indent. */
function extractYamlBlock(yml: string, key: string): string {
  const lines = yml.split("\n");
  const startIdx = lines.findIndex((l) => l === `${key}: |`);
  expect(startIdx).toBeGreaterThan(-1);
  const block: string[] = [];
  let indent = -1;
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "") {
      block.push("");
      continue;
    }
    const m = /^[ \t]+/.exec(line);
    if (!m) break; // next top-level key ends the block
    if (indent === -1) indent = m[0].length;
    block.push(line.slice(indent));
  }
  return block.join("\n").trimEnd();
}

function smartParams(): DesignReviewSmartPromptParams {
  return {
    pipelineId: "pipe-tpl",
    planDoc: "/abs/docs/193_Feat_plan.md",
    round: 1,
    operationId: "op-tpl-smart",
    inputHash: "f".repeat(64),
    reportDoc: "/abs/docs/review-design-1-193_Feat_plan.md",
  };
}

describe("193 Phase 4: decision-contract asset consistency", () => {
  it("report template: four mandatory sections, five identities, INERT smart example", () => {
    const tpl = readTemplate(path.join("references", "design_review_report_template.md"));
    for (const heading of ["## Summary", "## Recommendations", "## Verdict", "## Issues"]) {
      expect(tpl).toContain(heading);
    }
    // canonical identity labels shipped; legacy aliases documented as accepted
    for (const row of ["**pipeline**", "**plan**", "**round**", "**operation**", "**input hash**"]) {
      expect(tpl).toContain(row);
    }
    expect(tpl).toContain("**operationId**"); // legacy alias guidance present
    expect(tpl).toContain("None"); // empty-issues sentinel
    expect(tpl).toContain("ISSUES TAKE PRECEDENCE");
    // The Plan Revision Decision example EXISTS but only inside HTML
    // comments: a real report body must never start with a canned decision.
    expect(tpl).toContain("## Plan Revision Decision");
    const stripped = tpl.replace(/<!--[\s\S]*?-->/g, "");
    expect(stripped).not.toContain("## Plan Revision Decision");
    expect(stripped).not.toMatch(/^\s*\*\*action\*\*:/m);
    expect(stripped).not.toMatch(/revise-plan|request-human|proceed-develop/i);
  });

  it("SKILL.md and agent md teach the blocking-set rule + report-only writes (229 :249 rewrite)", () => {
    const skill = readTemplate(path.join("skills", "design-review", "SKILL.md"));
    const agent = readTemplate(path.join("agents", "design-review-agent.md"));
    for (const doc of [skill, agent]) {
      // the forbidden severity-threshold verdict rule is GONE
      expect(doc).not.toContain("No Blocker or High severity");
      // 229 Phase 7 (F7): the pre-229 "any valid issue ⇒ FAIL" verdict rule is
      // REPLACED by the blocking set — Skill/Agent teach the new criteria and
      // the two-part contract.
      expect(doc).toMatch(/BLOCKING SET/i);
      expect(doc).toMatch(/## Issue Ledger/);
      expect(doc).toMatch(/revise-plan/);
      expect(doc).toMatch(/request-human/);
      expect(doc).toContain("Do NOT approve stages");
      for (const heading of ["## Summary", "## Recommendations", "## Verdict", "## Issues"]) {
        expect(doc).toContain(heading);
      }
    }
    // the blanket read-only contradiction is replaced by a report-only scope
    expect(agent).not.toContain("read-only tools only");
    expect(skill).toMatch(/ONLY the current review report/i);
    expect(agent).toMatch(/Writable scope/i);
    // smart mode never self-releases a FAIL
    expect(skill).toMatch(/NEVER releases a FAIL automatically/i);
    expect(skill).toMatch(/does NOT pre-approve any future FAIL/);
  });

  it("YAML ships the strict smart key; renders through the STRICT renderer in sync with the default", () => {
    const yml = readTemplate(path.join("references", "pipeline-stage-prompt.yml"));
    const body = extractYamlBlock(yml, DESIGN_REVIEW_SMART_DECISION_PROMPT_KEY);
    // declared tokens only — the strict renderer accepts it without throwing
    const rendered = renderDesignReviewSmartTemplateText(body, smartParams());
    expect(rendered).toContain("op-tpl-smart");
    expect(rendered).toContain("revise-plan");
    expect(rendered).toContain("request-human");
    expect(rendered).not.toMatch(/\{[a-zA-Z]/); // every token substituted
    // shipped YAML and the built-in default render IDENTICALLY (sync guard)
    const defaultRendered = renderDesignReviewSmartTemplateText(
      DEFAULT_DESIGN_REVIEW_SMART_DECISION_PROMPT,
      smartParams(),
    );
    expect(rendered).toBe(defaultRendered);
  });

  it("YAML design-review executor/deliverables match the plugin-enforced semantics", () => {
    const yml = readTemplate(path.join("references", "pipeline-stage-prompt.yml"));
    const executor = extractYamlBlock(yml, "stage_executor_design-review");
    expect(executor).toContain("never routes its own verdict");
    expect(executor).not.toContain("main thread calls stage_advance");
    expect(executor).not.toContain("On FAIL, advance to plan for revision");
    expect(executor).toContain("NEVER releases a FAIL automatically");
    const deliverable = extractYamlBlock(yml, "stage_deliverable_design-review");
    for (const heading of ["## Summary", "## Recommendations", "## Verdict", "## Issues"]) {
      expect(deliverable).toContain(heading);
    }
    expect(deliverable).toContain("`None`");
    // 229 Phase 7 (F7): the deliverable teaches the blocking-set rule and the
    // two-part report contract (ledger restatement duty).
    expect(deliverable).toMatch(/BLOCKING `## Issues` entry/i);
    expect(deliverable).toContain("## Issue Ledger");
    expect(deliverable).toContain("request-human");
    // the placeholder inventory comment counts the two design-review keys
    expect(yml).toContain("Available placeholders (13 total)");
    expect(yml).toContain("{{design_review_smart_guidance}}");
  });

  it("shipped pipeline_loop.json pins the design-review example to auto confirm", () => {
    const cfg = JSON.parse(readTemplate("pipeline_loop.json")) as {
      stages: Record<string, { confirm?: { mode?: string }; nextStage?: string }>;
    };
    expect(cfg.stages["design-review"].confirm?.mode).toBe("auto");
    expect(cfg.stages["design-review"].nextStage).toBe("develop");
  });

  it("authorisation prompt is mode-aware and never pre-approves a FAIL", () => {
    const modes: ConfirmMode[] = ["auto", "manual", "smart"];
    const byMode = new Map(modes.map((m) => [m, buildDesignReviewAuthorisationPrompt(m)]));
    for (const text of byMode.values()) {
      // PASS → develop in EVERY mode
      expect(text).toContain("automatically proceed to develop");
      expect(text).toContain("does NOT pre-approve any future FAIL");
    }
    expect(byMode.get("auto")).toContain("authorized automatic update");
    expect(byMode.get("auto")).not.toContain("Proceed to Develop"); // menu is manual-only
    expect(byMode.get("manual")).toContain("Revise Plan / Proceed to Develop / Cancel");
    expect(byMode.get("smart")).toContain("revise-plan");
    expect(byMode.get("smart")).toContain("request-human");
    expect(byMode.get("smart")).toContain("NEVER releases a FAIL automatically");
  });

  it("verify.md declares the same four contract sections as the template", async () => {
    // Fix for a failure pre-existing at baseline d1ae498: since the deployed
    // anchors were made heading-tolerant (levels 1-4, bilingual aliases, case
    // written inline because the groups engine compiles these patterns with the
    // "m" flag only), a literal `Summary` / `Recommendations` / `Issues` string
    // no longer appears in verify.md. The contract the assertion guards is the
    // PARITY between the asset's declarations and the trusted domain contract —
    // so assert BEHAVIOUR (every mandatory section has exactly one deployed
    // anchor that accepts its canonical heading), not literal source text.
    const verifyText = readTemplate(path.join("references", "design-review_spec", "verify.md"));
    const frontmatter = verifyText.split(/^---\s*$/m)[1]?.trim() ?? "";
    const rules = await parseFrontmatter(frontmatter);
    if (!rules) throw new Error("verify.md frontmatter unparsable");
    const group = rules.groups?.[0];
    if (!group) throw new Error("verify.md groups missing");
    const nodes = group.rules.filter(
      (n) => n.type === "fileContentPattern" && (n.patterns?.length ?? 0) > 0,
    );
    for (const spec of requiredReportSections()) {
      const canonical = `## ${spec.label}`;
      const anchors = nodes.filter((n) =>
        spec.key === "issues"
          ? n.runtime === "issueHeading"
          : n.runtime === undefined && new RegExp(n.patterns![0]!, "m").test(canonical),
      );
      // exactly one declaration per section, and it accepts the canonical heading
      expect(anchors.length).toBe(1);
      expect(new RegExp(anchors[0]!.patterns![0]!, "m").test(canonical)).toBe(true);
    }
  });
});

// ─── 193 fix (review issue 3): heading-tolerance parity ──────────────────────
// The deployed verify.md declarations are evaluated by the groups engine with
// the "m" flag ONLY, while the trusted domain contract compiles its patterns
// with "i". A heading accepted by the contract but rejected by the declaration
// would degrade the corrective guidance to the generic template (the ruleType
// would be fileContentPattern, not designReviewReport) — so both sides MUST
// accept exactly the same set of headings.
describe("193 fix (review issue 3): deployed heading declarations match the domain contract tolerance", () => {
  /** Heading forms spanning levels 1–5, casing, spacing and every alias. */
  const HEADING_SAMPLES: readonly string[] = [
    "# Summary", "## Summary", "### Summary", "#### Summary", "##### Summary",
    "## summary", "## SUMMARY", "##SuMmArY", "## 摘要", "## 总结", "## 概要", "Summary",
    "## Recommendations", "## Recommendation", "### recommendations", "## Suggestions",
    "## suggestion", "## SUGGESTIONS", "## 建议", "## 修改建议", "## 改进建议", "## 意见",
    "## Verdict", "## verdict", "### VERDICT", "## Conclusion", "## conclusion",
    "## 结论", "## 判定", "## Judgement",
    "## Issues", "## issues", "### Issues", "#### ISSUESS", "## 问题", "## 问题列表",
    "## Issue", "## Problems",
  ];

  async function deployedHeadingNodes(): Promise<
    Array<{ patterns?: string[]; runtime?: string; type: string }>
  > {
    const raw = readTemplate(path.join("references", "design-review_spec", "verify.md"));
    const frontmatter = raw.split(/^---\s*$/m)[1]?.trim() ?? "";
    const rules = await parseFrontmatter(frontmatter);
    if (!rules) throw new Error("verify.md frontmatter unparsable");
    const group = rules.groups?.[0];
    if (!group) throw new Error("verify.md groups missing");
    return group.rules.filter(
      (n) => n.type === "fileContentPattern" && (n.patterns?.length ?? 0) > 0,
    );
  }

  it("each mandatory section: the deployed pattern (engine 'm') agrees with the contract pattern ('i') on every sampled heading", async () => {
    const nodes = await deployedHeadingNodes();
    // 229 Phase 0 (F2): parity is asserted over the MANDATORY sections — the
    // optional cross-round `Issue Ledger` has no deployed anchor yet (229
    // Phase 7 rewrites the assets).
    for (const spec of requiredReportSections().filter((s) => s.key !== "issues")) {
      const contractRe = new RegExp(spec.headingPattern, "i");
      const canonical = `## ${spec.label}`;
      const matches = nodes.filter((n) => {
        if (n.runtime !== undefined) return false;
        return new RegExp(n.patterns![0]!, "m").test(canonical);
      });
      expect(matches.length).toBe(1);
      const deployedRe = new RegExp(matches[0]!.patterns![0]!, "m");
      for (const heading of HEADING_SAMPLES) {
        expect(deployedRe.test(heading)).toBe(contractRe.test(heading));
      }
    }
  });

  it("the issueHeading anchor keeps the contract default's full tolerance (levels 1–4 + bilingual aliases)", async () => {
    const nodes = await deployedHeadingNodes();
    const anchors = nodes.filter((n) => n.runtime === "issueHeading");
    expect(anchors.length).toBe(1);
    const deployedRe = new RegExp(anchors[0]!.patterns![0]!, "m");
    const defaultRe = new RegExp(DEFAULT_ISSUE_HEADING_PATTERN, "i");
    for (const heading of HEADING_SAMPLES) {
      expect(deployedRe.test(heading)).toBe(defaultRe.test(heading));
    }
  });

  it("the review's reproduction case — '### Summary' — is now accepted by the deployed declaration", async () => {
    const nodes = await deployedHeadingNodes();
    const summaryNode = nodes.find(
      (n) => n.runtime === undefined && new RegExp(n.patterns![0]!, "m").test("## Summary"),
    );
    expect(summaryNode).toBeDefined();
    expect(new RegExp(summaryNode!.patterns![0]!, "m").test("### Summary")).toBe(true);
    expect(new RegExp(summaryNode!.patterns![0]!, "m").test("##### Summary")).toBe(false);
  });
});

// ─── 194 Phase 4 (task 3): standalone update-receipt asset consistency ───────
// C1 moved the update receipt OUT of the plan body into a plugin-derived
// standalone document. These guards pin the SHIPPED assets to that contract:
// both template sources carry the required token, no ordinary completion
// marker can proxy-verify an update, and the untouched confirm/SOP assets
// still describe the pre-194 interactive semantics.
describe("194 Phase 4: standalone update-receipt asset consistency", () => {
  /** The receipt path the shared `params()` fixture supplies. */
  const RECEIPT_PATH = "/abs/docs/X_plan/plan-update-1-op-tpl-update-X_plan.md";

  it("both shipped update sources carry the REQUIRED receipt token and render it", () => {
    const yml = readTemplate(path.join("references", "pipeline-stage-prompt.yml"));
    const yamlBody = extractYamlBlock(yml, DESIGN_REVIEW_UPDATE_PROMPT_KEY);

    // The token the dispatch guard demands from ANY custom template
    // (REQUIRED_UPDATE_PROMPT_TOKEN, prompt.ts C1/C2) is present in both.
    expect(yamlBody).toContain(`{${REQUIRED_UPDATE_PROMPT_TOKEN}}`);
    expect(DEFAULT_DESIGN_REVIEW_UPDATE_PROMPT).toContain(`{${REQUIRED_UPDATE_PROMPT_TOKEN}}`);

    // The strict renderer resolves it end to end in BOTH sources and both
    // teach the standalone-only receipt contract.
    const renderedYaml = renderDesignReviewUpdatePromptText(yamlBody, params());
    const renderedDefault = renderDesignReviewUpdatePromptText(
      DEFAULT_DESIGN_REVIEW_UPDATE_PROMPT,
      params(),
    );
    for (const rendered of [renderedYaml, renderedDefault]) {
      expect(rendered).toContain(RECEIPT_PATH);
      expect(rendered).not.toMatch(/\{\{?\s*updateReceiptDoc\s*\}?\}/);
      expect(rendered).toContain("the ONLY place your process receipt goes");
      // The plan body must never carry the receipt section — no plan marker
      // can stand in for the receipt.
      expect(rendered).toMatch(
        /plan body must NOT gain or edit any `## Design Review Update` protocol section/,
      );
    }
  });

  it("the update receipt can never be proxy-verified by the ordinary completion marker", () => {
    const cfg = JSON.parse(readTemplate("pipeline_loop.json")) as {
      stages: Record<
        string,
        { nextStage?: string; confirm?: { mode?: string }; verify?: { require?: boolean; completionMarker?: string } }
      >;
    };
    // The completion-marker precheck stays EXCLUSIVE to the interactive
    // clarify stage; design-review (which routes updates) verifies by
    // contract, never by a marker.
    const withMarker = Object.entries(cfg.stages)
      .filter(([, stage]) => stage.verify?.completionMarker !== undefined)
      .map(([name]) => name);
    expect(withMarker).toEqual(["clarify"]);
    // 221 Phase 1: the shipped marker is a bilingual alias ARRAY whose first
    // entry is still the Chinese primary (human prompts stay unchanged).
    const clarifyMarker = cfg.stages["clarify"]!.verify?.completionMarker;
    expect(Array.isArray(clarifyMarker)).toBe(true);
    if (!Array.isArray(clarifyMarker)) throw new Error("clarify completionMarker must be an array");
    expect(clarifyMarker[0]).toBe("## 模型确认");
    expect(clarifyMarker).toContain("## Model Confirmation");

    // No shipped asset turns the receipt heading into a marker-like proxy:
    // neither the loop config, the design-review verify contract, nor the
    // agent/skill documents teach the retired embedded-receipt section.
    expect(readTemplate("pipeline_loop.json")).not.toContain("Design Review Update");
    expect(readTemplate(path.join("references", "design-review_spec", "verify.md"))).not.toContain(
      "Design Review Update",
    );
    for (const doc of [
      readTemplate(path.join("skills", "design-review", "SKILL.md")),
      readTemplate(path.join("agents", "design-review-agent.md")),
    ]) {
      expect(doc).not.toContain("## Design Review Update");
    }
  });

  it("ordinary confirm/SOP assets stay untouched by the receipt contract", () => {
    const cfg = JSON.parse(readTemplate("pipeline_loop.json")) as {
      stages: Record<string, { nextStage?: string; confirm?: { mode?: string } }>;
    };
    // Interactive clarify SOP and the manual plan gate keep their 193 shapes.
    expect(cfg.stages["clarify"]!.nextStage).toBe("plan");
    expect(cfg.stages["plan"]!.confirm?.mode).toBe("manual");
    expect(cfg.stages["plan"]!.nextStage).toBe("develop");
    expect(cfg.stages["design-review"]!.confirm?.mode).toBe("auto");
    expect(cfg.stages["design-review"]!.nextStage).toBe("develop");
    // 194's closed loop rides the REAL develop exit — the shipped config keeps
    // `review` (the chain tests forbid hiding consumption behind a null).
    expect(cfg.stages["develop"]!.nextStage).toBe("review");

    // The YAML's clarify return-protocol guidance still teaches the marker
    // auto-verification SOP — 221 moved the literal behind the configured
    // primary placeholder so English projects are asked for their own marker.
    const yml = readTemplate(path.join("references", "pipeline-stage-prompt.yml"));
    expect(yml).toContain("`{completionMarker}` marker");
    expect(yml).toContain("auto-verifies (completionMarker)");
  });

  it("234: BOTH update sources teach the section declaration syntax, line-by-line in sync", () => {
    const yml = readTemplate(path.join("references", "pipeline-stage-prompt.yml"));
    const yamlBody = extractYamlBlock(yml, DESIGN_REVIEW_UPDATE_PROMPT_KEY);

    // Both sources carry the quoted `section:` form …
    expect(yamlBody).toContain('section:"');
    expect(DEFAULT_DESIGN_REVIEW_UPDATE_PROMPT).toContain('section:"');
    // … and NEVER teach the over-tight "quotes REQUIRED" wording (the bare
    // form stays legal — frozen decision 4a-④ / review DR-1-7).
    expect(yamlBody).not.toMatch(/quotes are REQUIRED/i);
    expect(DEFAULT_DESIGN_REVIEW_UPDATE_PROMPT).not.toMatch(/quotes are REQUIRED/i);

    // The 234 `### Changes Made` syntax segment is IDENTICAL in both sources
    // (after dedenting the YAML block) — the existing YAML ↔ default
    // line-by-line sync contract extends to the appended segment.
    const syntaxSegment = [
      '- <issueId>: Phase <n> — <note>                                  (plan Phase sections)',
      '- <issueId>: section:"<exact `## <heading>` text>" — <note>       (non-Phase top-level sections; PREFER the quoted form — the only form that can declare ANY heading verbatim, incl. ASCII , ; | —)',
      '- one entry may declare SEVERAL locations: `- DR-2-1: Phase 3, section:"前置实测（A，B）"`',
      '- quotes: ASCII "…" or full-width “…” (same pair to open/close); an unclosed quote is an ERROR (section_quote_unclosed), never silently ignored',
      "- the bare form `section:<heading>` still works, but its title stops at ASCII , ; | — or line end (Chinese ，。 belong to the title)",
    ];
    const yamlSegment = extractSegmentAfter(yamlBody, "### Changes Made");
    const defaultSegment = extractSegmentAfter(DEFAULT_DESIGN_REVIEW_UPDATE_PROMPT, "### Changes Made");
    for (const syntaxLine of syntaxSegment) {
      expect(yamlSegment).toContain(syntaxLine);
      expect(defaultSegment).toContain(syntaxLine);
    }
  });
});

/** Dedented content lines of the block following `heading` (until a blank tail/next heading). */
function extractSegmentAfter(source: string, heading: string): string[] {
  const lines = source.split("\n");
  const start = lines.findIndex((l) => l.trim() === heading);
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!.replace(/^ {3}/, "").trimEnd(); // dedent the YAML 3-space block
    if (line === "```" || line === "..." || /^#{1,3} /.test(line)) break;
    if (line.trim() === "") continue;
    out.push(line);
  }
  return out;
}
