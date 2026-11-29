/**
 * 238 CR-2-1 (plan rev5 / Phase 4 task 5+7): the fix-stage review-report
 * write whitelist is CELL-level — the ONLY fix-editable surface is the
 * `状态` / `证据` columns of the `## Issue Ledger` table DATA rows.
 *
 * Paired cases (plan "成对白名单用例"):
 * - LEGAL (must verify `ok: true`): a `状态` cell → `已修复`; an `证据` cell
 *   gains the commit id; both cells at once; every row rewritten; the edited
 *   report still parses with ZERO strict-ledger violations;
 * - ILLEGAL (must verify `ok: false` + `fix_report_edit_violation` naming the
 *   first difference): the ID / 等级 / Summary cells of the same row, the
 *   header row, the separator row, added rows, deleted rows, the
 *   `Open blocking:` / `Open ids:` gate-data lines, any non-ledger line
 *   (including an Issues-block `- 状态：` line — the legacy whole-line strip
 *   does NOT apply when a ledger exists), and deleting the whole ledger
 *   section;
 * - BLOCKING attribution (CR-2-1 ruling 2): exactly the four codes
 *   (`fix_report_edit_violation` / `fix_baseline_path_unresolved` /
 *   `fix_disposition_missing` / `fix_disposition_invalid`) are blocking;
 *   `fix_commit_unproven` / `fix_no_op_invalid` are not.
 */

import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import {
  protectedFixReportHash,
  verifyFixReportEdits,
} from "../../core/verifiers/fix-report-edit-verifier";
import { parseLedgerStrict } from "../../core/code-review/report-contract";
import { checkFixExitEvidence } from "../../core/fix-exit-evidence";
import { getDateAuditFileName, initAuditLog } from "../../utils/auditLog";
import { makeTestConfig, makeTestMeta } from "../helpers";
import type { PipelineConfig, SessionMeta } from "../../types";

/** Template-shape round report: Issues blocks + a 3-row table ledger + gate data. */
function ledgerReport(): string {
  return [
    "**pipeline**: pipe-cells",
    "",
    "# Summary",
    "- Scope for this round: commits abc..def; files src/x.ts",
    "",
    "## Review发现以下问题",
    "### 问题 1",
    "- ID: CR-1-1",
    "- 问题: src/x.ts:45 实现不全",
    "- 等级：Blocker",
    "- 状态：待修复",
    "- 证据：bun test src/x.test.ts 失败",
    "",
    "### 问题 2",
    "- ID: CR-1-2",
    "- 问题: lint 风格违例",
    "- 等级：High",
    "- 状态：待修复",
    "- 证据：bun run lint 失败",
    "",
    "### 问题 3",
    "- ID: CR-1-3",
    "- 问题: 低危项",
    "- 等级：Low",
    "- 状态：待修复",
    "- 证据：n/a",
    "",
    "## Issue Ledger",
    "| ID | 等级 | 状态 | 证据 | Summary |",
    "| --- | --- | --- | --- | --- |",
    "| CR-1-1 | Blocker | 待修复 | bun test src/x.test.ts 失败 | 实现不全 |",
    "| CR-1-2 | High | 待修复 | bun run lint 失败 | 风格违例 |",
    "| CR-1-3 | Low | 待修复 | n/a | 低危项 |",
    "",
    "## 结论",
    "- 结论：不通过",
    "",
    "Open blocking: 3",
    "Open ids: CR-1-1,CR-1-2,CR-1-3",
  ].join("\n");
}

const ROW_1 = "| CR-1-1 | Blocker | 待修复 | bun test src/x.test.ts 失败 | 实现不全 |";

describe("238 CR-2-1: LEGAL — 状态/证据 CELL edits of ledger data rows pass", () => {
  it("the 状态 cell → 已修复 is accepted (ok: true)", () => {
    const current = ledgerReport().replace(ROW_1, ROW_1.replace("| 待修复 |", "| 已修复 |"));
    expect(verifyFixReportEdits({ baseline: ledgerReport(), current }).ok).toBe(true);
  });

  it("the 证据 cell gains the commit id is accepted (ok: true)", () => {
    const current = ledgerReport().replace(ROW_1, ROW_1.replace("| bun test src/x.test.ts 失败 |", "| commit aa11 bb22 |"));
    expect(verifyFixReportEdits({ baseline: ledgerReport(), current }).ok).toBe(true);
  });

  it("BOTH cells of the same row at once are accepted (ok: true)", () => {
    const current = ledgerReport().replace(
      ROW_1,
      "| CR-1-1 | Blocker | 已修复 | commit aa11 | 实现不全 |",
    );
    expect(verifyFixReportEdits({ baseline: ledgerReport(), current }).ok).toBe(true);
  });

  it("every data row rewritten at once is accepted (ok: true)", () => {
    const current = ledgerReport()
      .replace(ROW_1, "| CR-1-1 | Blocker | 已修复 | commit aa11 | 实现不全 |")
      .replace("| CR-1-2 | High | 待修复 | bun run lint 失败 | 风格违例 |", "| CR-1-2 | High | 已修复 | commit cc33 | 风格违例 |")
      .replace("| CR-1-3 | Low | 待修复 | n/a | 低危项 |", "| CR-1-3 | Low | 接受风险 | risk note | 低危项 |");
    expect(verifyFixReportEdits({ baseline: ledgerReport(), current }).ok).toBe(true);
  });

  it("the legally edited report still parses with ZERO strict-ledger violations", () => {
    const current = ledgerReport()
      .replace(ROW_1, "| CR-1-1 | Blocker | 已修复 | commit aa11 | 实现不全 |")
      .replace("Open blocking: 3", "Open blocking: 2")
      .replace("Open ids: CR-1-1,CR-1-2,CR-1-3", "Open ids: CR-1-2,CR-1-3");
    const parsed = parseLedgerStrict(current, 1);
    expect(parsed.violations).toEqual([]);
    expect(parsed.records.map((r) => r.status)).toEqual(["fixed", "open", "open"]);
  });

  it("a hash baseline round-trips the legal cell edits (protectedFixReportHash parity)", () => {
    const current = ledgerReport().replace(ROW_1, ROW_1.replace("| 待修复 |", "| 已修复 |"));
    const h = protectedFixReportHash(ledgerReport());
    expect(h).toBe(protectedFixReportHash(current));
  });
});

describe("238 CR-2-1: ILLEGAL — every other edit is refused and named", () => {
  const expectRefused = (current: string, token: string): void => {
    const verdict = verifyFixReportEdits({ baseline: ledgerReport(), current });
    expect(verdict.ok).toBe(false);
    const violation = verdict.violations.join(" ");
    expect(violation).toContain("fix_report_edit_violation");
    expect(violation).toContain("first difference");
    expect(violation).toContain("protected line CHANGED");
    expect(violation).toContain(token);
  };

  it("the ID cell of the same row", () => {
    expectRefused(ledgerReport().replace(ROW_1, ROW_1.replace("| CR-1-1 |", "| CR-1-9 |")), "CR-1-9");
  });

  it("the 等级 (severity) cell of the same row", () => {
    expectRefused(ledgerReport().replace(ROW_1, ROW_1.replace("| Blocker |", "| Medium |")), "Medium");
  });

  it("the Summary cell of the same row", () => {
    expectRefused(ledgerReport().replace(ROW_1, ROW_1.replace("| 实现不全 |", "| rewritten |")), "rewritten");
  });

  it("the header row", () => {
    expectRefused(
      ledgerReport().replace("| ID | 等级 | 状态 | 证据 | Summary |", "| ID | 等级 | 状态 | Evidence | Summary |"),
      "Evidence",
    );
  });

  it("the separator row", () => {
    expectRefused(
      ledgerReport().replace("| --- | --- | --- | --- | --- |", "| :--- | --- | --- | --- | --- |"),
      ":---",
    );
  });

  it("an ADDED data row", () => {
    const current = ledgerReport().replace(
      "| CR-1-3 | Low | 待修复 | n/a | 低危项 |",
      "| CR-1-3 | Low | 待修复 | n/a | 低危项 |\n| CR-1-4 | Low | 待修复 | n/a | 新行 |",
    );
    const verdict = verifyFixReportEdits({ baseline: ledgerReport(), current });
    expect(verdict.ok).toBe(false);
    // The rows below the insertion shift up — the first position-wise
    // difference is the shifted line CARRYING the inserted row's content.
    expect(verdict.violations.join(" ")).toContain("protected line CHANGED");
    expect(verdict.violations.join(" ")).toContain("新行");
  });

  it("a DELETED data row", () => {
    const current = ledgerReport().replace(`| CR-1-3 | Low | 待修复 | n/a | 低危项 |\n`, "");
    const verdict = verifyFixReportEdits({ baseline: ledgerReport(), current });
    expect(verdict.ok).toBe(false);
    // The rows below the deletion shift up — the first position-wise
    // difference is the line that lost the deleted row's content.
    expect(verdict.violations.join(" ")).toContain("protected line CHANGED");
    expect(verdict.violations.join(" ")).toContain("低危项");
  });

  it("the `Open blocking:` gate-data line (write-protected — never a fix-editable field)", () => {
    expectRefused(ledgerReport().replace("Open blocking: 3", "Open blocking: 0"), "Open blocking: 0");
  });

  it("the `Open ids:` gate-data line (write-protected)", () => {
    expectRefused(ledgerReport().replace("Open ids: CR-1-1,CR-1-2,CR-1-3", "Open ids: None"), "Open ids: None");
  });

  it("an Issues-block `- 状态：` line — the legacy whole-line strip does NOT apply when a ledger exists", () => {
    expectRefused(
      ledgerReport().replace("- 状态：待修复\n- 证据：bun test src/x.test.ts 失败", "- 状态：已修复\n- 证据：bun test src/x.test.ts 失败"),
      "已修复",
    );
  });

  it("an Issues-block `- 证据：` line", () => {
    expectRefused(ledgerReport().replace("- 证据：bun run lint 失败", "- 证据：commit zz99"), "commit zz99");
  });

  it("deleting the whole `## Issue Ledger` section", () => {
    const current = ledgerReport().replace(/## Issue Ledger[\s\S]*?(?=## 结论)/, "");
    expect(verifyFixReportEdits({ baseline: ledgerReport(), current }).ok).toBe(false);
  });
});

describe("238 CR-2-1 ruling 2: BLOCKING attribution of the fix-exit codes", () => {
  let ROOT: string;
  let config: PipelineConfig;

  beforeEach(() => {
    ROOT = fs.mkdtempSync(path.join(tmpdir(), "fix-cell-blocking-"));
    config = makeTestConfig({ projectRoot: ROOT });
  });

  afterEach(() => {
    fs.rmSync(ROOT, { recursive: true, force: true });
  });

  async function violationsFor(meta: SessionMeta) {
    return checkFixExitEvidence(config, meta, {
      execFn: async () => {
        throw new Error("no shell");
      },
    });
  }

  function cellMeta(reportBody: string, overrides?: Partial<SessionMeta>): SessionMeta {
    const reviewDir = path.join(ROOT, "docs", "review");
    fs.mkdirSync(reviewDir, { recursive: true });
    const report = path.join(reviewDir, "Code_Review_238_Bug_Develop_Commit_1.md");
    fs.writeFileSync(report, reportBody, "utf-8");
    return makeTestMeta({
      currentStage: "fix",
      stageStartTime: 1_760_000_000_000,
      pipelineId: "pipe-cells",
      requirementDoc: "docs/design/238_Bug.md",
      reviewRound: { index: 1, stageStartTime: 1_760_000_000_000, enteredAt: 1_760_000_000_000, pipelineId: "pipe-cells" },
      reviewReportHashAtFixStart: protectedFixReportHash(reportBody),
      reviewReportPathAtFixStart: report,
      fixInjectedOpenIds: ["CR-1-1"],
      summaries: {},
      ...overrides,
    });
  }

  it("fix_disposition_invalid is BLOCKING (undisposed debt cannot leave fix)", async () => {
    await initAuditLog(config);
    const violations = await violationsFor(cellMeta(ledgerReport()));
    const invalid = violations.find((v) => v.code === "fix_disposition_invalid");
    expect(invalid).toBeDefined();
    expect(invalid!.blocking).toBe(true);
  });

  it("fix_disposition_missing is BLOCKING and REVIEW-owned", async () => {
    await initAuditLog(config);
    const violations = await violationsFor(cellMeta(ledgerReport(), { fixInjectedOpenIds: ["CR-1-9"] }));
    const missing = violations.find((v) => v.code === "fix_disposition_missing");
    expect(missing).toBeDefined();
    expect(missing!.blocking).toBe(true);
    expect(missing!.envelope.ownerStage).toBe("review");
  });

  it("fix_report_edit_violation is BLOCKING; fix_baseline_path_unresolved is BLOCKING", async () => {
    await initAuditLog(config);
    const meta = cellMeta(ledgerReport());
    const report = meta.reviewReportPathAtFixStart!;
    fs.writeFileSync(report, ledgerReport().replace(ROW_1, ROW_1.replace("| 实现不全 |", "| rewritten |")), "utf-8");
    const violations = await violationsFor(meta);
    expect(violations.find((v) => v.code === "fix_report_edit_violation")!.blocking).toBe(true);

    const roundless = cellMeta(ledgerReport(), { reviewRound: undefined });
    const unresolved = await violationsFor(roundless);
    expect(unresolved.find((v) => v.code === "fix_baseline_path_unresolved")!.blocking).toBe(true);
  });

  it("fix_commit_unproven and fix_no_op_invalid are NON-blocking", async () => {
    await initAuditLog(config);
    const summary = path.join(ROOT, "fix_summary.md");
    fs.writeFileSync(summary, "# fix summary\ndone\n", "utf-8");
    const meta = cellMeta(ledgerReport(), { summaries: { fix: { path: summary, hash: "h", status: "valid" } as never } });

    const unproven = await violationsFor(meta);
    expect(unproven.find((v) => v.code === "fix_commit_unproven")!.blocking).toBe(false);

    fs.writeFileSync(summary, "# fix summary\n**no-op**: ok\n", "utf-8");
    const noOp = await violationsFor(meta);
    expect(noOp.find((v) => v.code === "fix_no_op_invalid")!.blocking).toBe(false);
  });
});
