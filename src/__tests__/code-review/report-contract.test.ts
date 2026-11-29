/**
 * 238 Phase 1: the code-review report contract validator (pure).
 *
 * Boundaries covered (plan "单元测试目标、边界"): every violation code
 * V1–V11 + V14 has at least one case; `Accepted risk` (contract §5.1) is
 * legal while lowercase `accepted risk` is a `status_unknown` violation
 * (paired); the strict ledger parse never generates mechanical ids and never
 * downgrades unknown statuses. Content quality, fix-side fields, I/O and
 * routing are NOT covered here.
 */

import { describe, expect, it } from "bun:test";
import {
  parseLedgerStrict,
  validateCodeReviewReport,
} from "../../core/code-review/report-contract";

/** Valid round-2 FAIL report (Chinese template shape) with round-1 debt restated. */
function validZhReport(): string {
  return [
    "**pipeline**: pipe-1",
    "",
    "# Summary",
    "- Scope for this round: commits abc123..def456; files src/x.ts",
    "- docs/design/X_Plan.md",
    "- 复审上一轮修复",
    "",
    "## Review发现以下问题",
    "### 问题 1",
    "- ID: CR-2-1",
    "- 问题: src/x.ts:45 实现仍不全",
    "- 等级：Blocker",
    "- 状态：待修复",
    "- 证据：bun test src/x.test.ts 失败",
    "",
    "## Issue Ledger",
    "| ID | 等级 | 状态 | 证据 | Summary |",
    "| --- | --- | --- | --- | --- |",
    "| CR-1-1 | High | 已修复 | commit aa11 | 上一轮问题已修 |",
    "| CR-2-1 | Blocker | 待修复 | bun test src/x.test.ts 失败 | 实现仍不全 |",
    "",
    "## 结论",
    "- 结论：不通过",
    "",
    "Open blocking: 1",
    "Open ids: CR-2-1",
  ].join("\n");
}

/** Valid round-1 PASS report (English shape, no issues). */
function validEnPassReport(): string {
  return [
    "**pipeline**: pipe-1",
    "",
    "# Summary",
    "- Scope for this round: commits abc123..def456; files src/x.ts",
    "",
    "## Issues",
    "None",
    "",
    "## Issue Ledger",
    "| ID | Severity | Status | Evidence | Summary |",
    "| --- | --- | --- | --- | --- |",
    "",
    "## Conclusion",
    "Verdict: PASS",
    "",
    "Open blocking: 0",
    "Open ids: None",
  ].join("\n");
}

const BASE = { content: validZhReport(), pipelineId: "pipe-1", round: 2, injectedOpenIds: ["CR-1-1"] as string[], gateData: "check" as const };

describe("238 Phase 1: valid reports produce ZERO violations", () => {
  it("Chinese FAIL report with restated round-1 ledger — zero violations", () => {
    expect(validateCodeReviewReport(BASE)).toEqual([]);
  });

  it("English PASS report with None sentinel — zero violations", () => {
    const violations = validateCodeReviewReport({
      content: validEnPassReport(),
      pipelineId: "pipe-1",
      round: 1,
      injectedOpenIds: [],
      gateData: "check",
    });
    expect(violations).toEqual([]);
  });
});

describe("238 Phase 1: identity and scope (V3/V10/V14)", () => {
  it("missing `**pipeline**` row → pipeline_identity_missing", () => {
    const content = validZhReport().replace("**pipeline**: pipe-1\n", "");
    const violations = validateCodeReviewReport({ ...BASE, content });
    expect(violations.map((v) => v.code)).toContain("pipeline_identity_missing");
  });

  it("a `**pipeline**` row bound to ANOTHER pipeline → pipeline_identity_missing", () => {
    const content = validZhReport().replace("**pipeline**: pipe-1", "**pipeline**: pipe-other");
    const violations = validateCodeReviewReport({ ...BASE, content });
    expect(violations.some((v) => v.code === "pipeline_identity_missing" && v.actual.includes("pipe-other"))).toBe(true);
  });

  it("missing `Scope for this round` → scope_missing", () => {
    const content = validZhReport().replace("- Scope for this round: commits abc123..def456; files src/x.ts\n", "");
    const violations = validateCodeReviewReport({ ...BASE, content });
    expect(violations.map((v) => v.code)).toContain("scope_missing");
  });

  it("on-disk rounds not containing the meta round → round_identity_mismatch", () => {
    const violations = validateCodeReviewReport({ ...BASE, siblingRoundIndices: [1, 3] });
    expect(violations.map((v) => v.code)).toContain("round_identity_mismatch");
    expect(violations.filter((v) => v.code === "round_identity_mismatch")).toHaveLength(1);
  });

  it("sibling rounds containing the meta round stay clean", () => {
    const violations = validateCodeReviewReport({ ...BASE, siblingRoundIndices: [1, 2] });
    expect(violations).toEqual([]);
  });
});

describe("238 Phase 1: ledger vocabulary (V4) — the paired incident case", () => {
  const rowFor = (status: string) =>
    [
      "**pipeline**: pipe-1",
      "",
      "# Summary",
      "- Scope for this round: commits abc..def",
      "",
      "## Review发现以下问题",
      "### 问题 1",
      "- ID: CR-1-5",
      "- 问题: 低危项",
      "- 等级：Low",
      "- 状态：" + status,
      "- 证据：n/a",
      "",
      "## Issue Ledger",
      "| ID | 等级 | 状态 | 证据 | Summary |",
      "| --- | --- | --- | --- | --- |",
      "| CR-1-5 | Low | " + status + " | n/a | 低危项 |",
      "",
      "## 结论",
      "- 结论：通过",
      "",
      "Open blocking: 0",
      "Open ids: None",
    ].join("\n");

  it("`Accepted risk` (contract §5.1 spelling) is LEGAL — zero status_unknown", () => {
    const violations = validateCodeReviewReport({
      content: rowFor("Accepted risk"),
      pipelineId: "pipe-1",
      round: 1,
      injectedOpenIds: [],
      gateData: "check",
    });
    expect(violations.filter((v) => v.code === "status_unknown")).toEqual([]);
    expect(violations).toEqual([]);
  });

  it("lowercase `accepted risk` (the incident spelling) is ILLEGAL — status_unknown with the vocabulary", () => {
    const violations = validateCodeReviewReport({
      content: rowFor("accepted risk"),
      pipelineId: "pipe-1",
      round: 1,
      injectedOpenIds: [],
      gateData: "check",
    });
    const statusViolations = violations.filter((v) => v.code === "status_unknown");
    expect(statusViolations).toHaveLength(1);
    expect(statusViolations[0]!.actual).toBe("accepted risk");
    expect(statusViolations[0]!.expected).toContain("accepted-risk");
  });

  it("`resolved` / `done` / `N/A` are rejected as status_unknown", () => {
    for (const word of ["resolved", "done", "N/A"]) {
      const violations = validateCodeReviewReport({
        content: rowFor(word),
        pipelineId: "pipe-1",
        round: 1,
        injectedOpenIds: [],
        gateData: "check",
      });
      expect(violations.some((v) => v.code === "status_unknown")).toBe(true);
    }
  });
});

describe("238 Phase 1: ledger structure (V5/V11)", () => {
  it("missing ID column → id_missing; empty ID cell → id_missing", () => {
    const noColumn = validZhReport().replace(
      "| ID | 等级 | 状态 | 证据 | Summary |",
      "| 等级 | 状态 | 证据 | Summary |",
    );
    expect(validateCodeReviewReport({ ...BASE, content: noColumn }).map((v) => v.code))
      .toContain("id_missing");

    const emptyCell = validZhReport().replace(
      "| CR-2-1 | Blocker | 待修复 | bun test src/x.test.ts 失败 | 实现仍不全 |",
      "|  | Blocker | 待修复 | bun test src/x.test.ts 失败 | 实现仍不全 |",
    );
    expect(validateCodeReviewReport({ ...BASE, content: emptyCell }).map((v) => v.code))
      .toContain("id_missing");
  });

  it("non-CR id → id_malformed", () => {
    const content = validZhReport().replace("| CR-2-1 |", "| ISSUE-7 |");
    expect(validateCodeReviewReport({ ...BASE, content }).map((v) => v.code)).toContain("id_malformed");
  });

  it("missing severity → severity_missing; Blocker/High with empty evidence → evidence_missing", () => {
    const noSeverity = validZhReport().replace(
      "| CR-2-1 | Blocker | 待修复 | bun test src/x.test.ts 失败 | 实现仍不全 |",
      "| CR-2-1 |  | 待修复 | bun test src/x.test.ts 失败 | 实现仍不全 |",
    );
    expect(validateCodeReviewReport({ ...BASE, content: noSeverity }).map((v) => v.code))
      .toContain("severity_missing");

    const noEvidence = validZhReport().replace(
      "| CR-2-1 | Blocker | 待修复 | bun test src/x.test.ts 失败 | 实现仍不全 |",
      "| CR-2-1 | Blocker | 待修复 |  | 实现仍不全 |",
    );
    expect(validateCodeReviewReport({ ...BASE, content: noEvidence }).map((v) => v.code))
      .toContain("evidence_missing");
  });

  it("an unreadable row is never repaired: no mechanical id, no status downgrade", () => {
    const result = parseLedgerStrict(
      [
        "## Issue Ledger",
        "| 等级 | 状态 | 证据 | Summary |",
        "| --- | --- | --- | --- |",
        "| High | nonsense | ev | text |",
      ].join("\n"),
      1,
    );
    expect(result.records).toHaveLength(1);
    expect(result.records[0]!.id).toBeUndefined();
    expect(result.records[0]!.status).toBeUndefined();
    expect(result.violations.map((v) => v.code).sort()).toEqual(["id_missing", "status_unknown"]);
  });
});

describe("238 Phase 1: injected ids and gate data (V6/V7/V8/V9/V2)", () => {
  it("an injected open id not restated → ledger_missing_injected_id", () => {
    const violations = validateCodeReviewReport({ ...BASE, injectedOpenIds: ["CR-1-1", "CR-1-9"] });
    expect(violations.map((v) => v.code)).toContain("ledger_missing_injected_id");
    expect(violations.filter((v) => v.code === "ledger_missing_injected_id")).toHaveLength(1);
    expect(violations.find((v) => v.code === "ledger_missing_injected_id")!.actual).toContain("CR-1-9");
  });

  it("`Open blocking` disagreeing with the ledger → open_blocking_mismatch", () => {
    const content = validZhReport().replace("Open blocking: 1", "Open blocking: 2");
    expect(validateCodeReviewReport({ ...BASE, content }).map((v) => v.code))
      .toContain("open_blocking_mismatch");
  });

  it("a missing `Open blocking` line → open_blocking_mismatch; a missing `Open ids` line → open_ids_mismatch", () => {
    const withoutBlocking = validZhReport().replace("Open blocking: 1\n", "");
    expect(validateCodeReviewReport({ ...BASE, content: withoutBlocking }).map((v) => v.code))
      .toContain("open_blocking_mismatch");
    const withoutIds = validZhReport().replace("Open ids: CR-2-1", "");
    expect(validateCodeReviewReport({ ...BASE, content: withoutIds }).map((v) => v.code))
      .toContain("open_ids_mismatch");
  });

  it("`Open ids` disagreeing with the ledger → open_ids_mismatch", () => {
    const content = validZhReport().replace("Open ids: CR-2-1", "Open ids: CR-2-1,CR-2-2");
    expect(validateCodeReviewReport({ ...BASE, content }).map((v) => v.code))
      .toContain("open_ids_mismatch");
  });

  it("`通过` (PASS) with blocking>0 → verdict_blocking_conflict", () => {
    const content = validZhReport()
      .replace("- 结论：不通过", "- 结论：通过")
      .replace("Open blocking: 1", "Open blocking: 1");
    const violations = validateCodeReviewReport({ ...BASE, content });
    expect(violations.map((v) => v.code)).toContain("verdict_blocking_conflict");
    expect(violations.filter((v) => v.code === "verdict_blocking_conflict")).toHaveLength(1);
  });

  it("no parseable verdict line → verdict_unparsable", () => {
    const content = validZhReport().replace("- 结论：不通过", "- 结论：待定");
    expect(validateCodeReviewReport({ ...BASE, content }).map((v) => v.code))
      .toContain("verdict_unparsable");
  });

  it("an empty Issues section without `None` → issues_empty_without_none", () => {
    const content = validZhReport().replace(
      "### 问题 1\n- ID: CR-2-1\n- 问题: src/x.ts:45 实现仍不全\n- 等级：Blocker\n- 状态：待修复\n- 证据：bun test src/x.test.ts 失败\n",
      "",
    );
    expect(validateCodeReviewReport({ ...BASE, content }).map((v) => v.code))
      .toContain("issues_empty_without_none");
  });
});

describe("238 CR-1-2: the ledger is the debt authority (empty/missing ledger never zeroes debt)", () => {
  /** The incident shape: issues declared in the list form, `## Issue Ledger` EMPTY (template header only). */
  const emptyLedgerReport = (): string =>
    [
      "**pipeline**: pipe-1",
      "",
      "# Summary",
      "- Scope for this round: commits abc..def",
      "",
      "## Review发现以下问题",
      "### 问题 1",
      "- ID: CR-1-1",
      "- 问题: src/x.ts:10 实现与规划不一致",
      "- 等级：Blocker",
      "- 状态：待修复",
      "- 证据：bun test src/x.test.ts 失败",
      "",
      "## Issue Ledger",
      "| ID | 等级 | 状态 | 证据 | Summary |",
      "| --- | --- | --- | --- | --- |",
      "",
      "## 结论",
      "- 结论：不通过",
      "",
      "Open blocking: 0",
      "Open ids: None",
    ].join("\n");

  it("an EMPTY ledger table with declared issues → ledger_missing_issue_id with an executable expected", () => {
    const violations = validateCodeReviewReport({
      content: emptyLedgerReport(),
      pipelineId: "pipe-1",
      round: 1,
      injectedOpenIds: [],
      gateData: "check",
    });
    const coverage = violations.filter((v) => v.code === "ledger_missing_issue_id");
    expect(coverage).toHaveLength(1);
    expect(coverage[0]!.actual).toContain("CR-1-1");
    expect(coverage[0]!.expected).toContain("add the row for \"CR-1-1\"");
    expect(coverage[0]!.expected).toContain("Severity");
  });

  it("parseLedgerStrict ITSELF reports the uncovered declared issue (the settle seam)", () => {
    const result = parseLedgerStrict(emptyLedgerReport(), 1);
    expect(result.violations.map((v) => v.code)).toContain("ledger_missing_issue_id");
  });

  it("a list-form report WITHOUT any ledger section → ledger_missing_issue_id (contract §4 requires the section)", () => {
    const content = emptyLedgerReport().replace(
      /## Issue Ledger[\s\S]*?(?=## 结论)/,
      "",
    );
    const violations = validateCodeReviewReport({
      content,
      pipelineId: "pipe-1",
      round: 1,
      injectedOpenIds: [],
      gateData: "check",
    });
    expect(violations.map((v) => v.code)).toContain("ledger_missing_issue_id");
  });

  it("a block WITHOUT an explicit id is covered by its MECHANICAL CR-<round>-<n> id", () => {
    const content = emptyLedgerReport().replace("- ID: CR-1-1\n", "");
    const violations = validateCodeReviewReport({
      content,
      pipelineId: "pipe-1",
      round: 1,
      injectedOpenIds: [],
      gateData: "check",
    });
    const coverage = violations.filter((v) => v.code === "ledger_missing_issue_id");
    expect(coverage).toHaveLength(1);
    expect(coverage[0]!.actual).toContain("CR-1-1");
  });

  it("a compliant report whose ledger RESTATES every declared issue stays clean", () => {
    const content = emptyLedgerReport().replace(
      "| --- | --- | --- | --- | --- |",
      "| --- | --- | --- | --- | --- |\n| CR-1-1 | Blocker | 待修复 | bun test src/x.test.ts 失败 | 实现与规划不一致 |",
    ).replace("Open blocking: 0", "Open blocking: 1").replace("Open ids: None", "Open ids: CR-1-1");
    expect(validateCodeReviewReport({ content, pipelineId: "pipe-1", round: 1, injectedOpenIds: [], gateData: "check" })).toEqual([]);
  });
});

describe("238 CR-1-6: the gate data counts rows whose Status is `open` (disputed/carry-over excluded)", () => {
  const rowFor = (status: string, blocking: number, ids: string): string =>
    [
      "**pipeline**: pipe-1",
      "",
      "# Summary",
      "- Scope for this round: commits abc..def",
      "",
      "## Review发现以下问题",
      "### 问题 1",
      "- ID: CR-1-1",
      "- 问题: 阻断项",
      "- 等级：Blocker",
      `- 状态：${status}`,
      "- 证据：assertion",
      "",
      "## Issue Ledger",
      "| ID | 等级 | 状态 | 证据 | Summary |",
      "| --- | --- | --- | --- | --- |",
      `| CR-1-1 | Blocker | ${status} | assertion | 阻断项 |`,
      "",
      "## 结论",
      "- 结论：不通过",
      "",
      `Open blocking: ${String(blocking)}`,
      `Open ids: ${ids}`,
    ].join("\n");

  it("a `Disputed` Blocker row + `Open blocking: 0` is contract-VALID (the template's literal shape)", () => {
    const violations = validateCodeReviewReport({
      content: rowFor("争议", 0, "None"),
      pipelineId: "pipe-1",
      round: 1,
      injectedOpenIds: [],
      gateData: "check",
    });
    expect(violations).toEqual([]);
  });

  it("a `carry-over` Blocker row + `Open blocking: 0` is contract-VALID", () => {
    const violations = validateCodeReviewReport({
      content: rowFor("carry-over", 0, "None"),
      pipelineId: "pipe-1",
      round: 1,
      injectedOpenIds: [],
      gateData: "check",
    });
    expect(violations).toEqual([]);
  });

  it("an `open` Blocker row with `Open blocking: 0` is still a MISMATCH", () => {
    const violations = validateCodeReviewReport({
      content: rowFor("待修复", 0, "None"),
      pipelineId: "pipe-1",
      round: 1,
      injectedOpenIds: [],
      gateData: "check",
    });
    expect(violations.map((v) => v.code)).toContain("open_blocking_mismatch");
    expect(violations.map((v) => v.code)).toContain("open_ids_mismatch");
  });
});

describe("238 CR-2-2: the REQUIRED gateData parameter — check vs skip (paired)", () => {
  /** Compliant ledger + verdict, but the trailing gate-data lines are STALE. */
  const staleGateReport = (): string =>
    [
      "**pipeline**: pipe-1",
      "",
      "# Summary",
      "- Scope for this round: commits abc..def",
      "",
      "## Review发现以下问题",
      "### 问题 1",
      "- ID: CR-1-1",
      "- 问题: 阻断项",
      "- 等级：Blocker",
      "- 状态：待修复",
      "- 证据：assertion",
      "",
      "## Issue Ledger",
      "| ID | 等级 | 状态 | 证据 | Summary |",
      "| --- | --- | --- | --- | --- |",
      "| CR-1-1 | Blocker | 待修复 | assertion | 阻断项 |",
      "",
      "## 结论",
      "- 结论：不通过",
      "",
      "Open blocking: 0",
      "Open ids: None",
    ].join("\n");

  it("`check` + ledger/gate-data disagreement ⇒ open_blocking_mismatch AND open_ids_mismatch", () => {
    const violations = validateCodeReviewReport({
      content: staleGateReport(),
      pipelineId: "pipe-1",
      round: 1,
      injectedOpenIds: [],
      gateData: "check",
    });
    expect(violations.filter((v) => v.code === "open_blocking_mismatch")).toHaveLength(1);
    expect(violations.filter((v) => v.code === "open_ids_mismatch")).toHaveLength(1);
  });

  it("`skip` ⇒ ZERO gate-data violations and every OTHER violation byte-identical (skip only turns off V7)", () => {
    const check = validateCodeReviewReport({
      content: staleGateReport(),
      pipelineId: "pipe-1",
      round: 1,
      injectedOpenIds: [],
      gateData: "check",
    });
    const skip = validateCodeReviewReport({
      content: staleGateReport(),
      pipelineId: "pipe-1",
      round: 1,
      injectedOpenIds: [],
      gateData: "skip",
    });
    expect(skip.filter((v) => v.code === "open_blocking_mismatch" || v.code === "open_ids_mismatch")).toEqual([]);
    expect(skip).toEqual([]);
    // On a report with OTHER defects, skip leaves them byte-identical.
    const broken = staleGateReport().replace("**pipeline**: pipe-1\n", "").replace("- 结论：不通过", "- 结论：待定");
    const brokenCheck = validateCodeReviewReport({ ...{ content: broken, pipelineId: "pipe-1", round: 1, injectedOpenIds: [] }, gateData: "check" });
    const brokenSkip = validateCodeReviewReport({ ...{ content: broken, pipelineId: "pipe-1", round: 1, injectedOpenIds: [] }, gateData: "skip" });
    const gateCodes = new Set(["open_blocking_mismatch", "open_ids_mismatch"]);
    expect(brokenSkip).toEqual(brokenCheck.filter((v) => !gateCodes.has(v.code)));
    expect(brokenCheck.length - brokenSkip.length).toBe(2); // exactly the V7 pair dropped
  });

  it("a LEGAL ledger-cell rewrite (待修复 → 已修复): parseLedgerStrict still zero violations; check ⇒ mismatch, skip ⇒ none", () => {
    // The report was CONSISTENT at declaration time (declared 1 / CR-1-1).
    const consistent = staleGateReport()
      .replace("Open blocking: 0", "Open blocking: 1")
      .replace("Open ids: None", "Open ids: CR-1-1");
    expect(validateCodeReviewReport({ content: consistent, pipelineId: "pipe-1", round: 1, injectedOpenIds: [], gateData: "check" })).toEqual([]);
    // The fixer legally rewrites the 状态/证据 cells — the write-protected
    // gate-data lines are now STALE: V7 flags them ONLY at a declaration gate
    // ("check"); post-review consumers ("skip") never re-condemn the report.
    const rewritten = consistent
      .replace("| CR-1-1 | Blocker | 待修复 | assertion | 阻断项 |", "| CR-1-1 | Blocker | 已修复 | commit aa11 | 阻断项 |");
    // The strict parser (the b) disposition read source) still reads the row cleanly.
    expect(parseLedgerStrict(rewritten, 1).violations).toEqual([]);
    const check = validateCodeReviewReport({ content: rewritten, pipelineId: "pipe-1", round: 1, injectedOpenIds: [], gateData: "check" });
    expect(check.map((v) => v.code)).toContain("open_blocking_mismatch");
    expect(check.map((v) => v.code)).toContain("open_ids_mismatch");
    const skip = validateCodeReviewReport({ content: rewritten, pipelineId: "pipe-1", round: 1, injectedOpenIds: [], gateData: "skip" });
    expect(skip).toEqual([]);
  });
});
