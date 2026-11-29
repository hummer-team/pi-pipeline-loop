/**
 * 238 Phase 2: the `stage_advance` review-declaration REPORT gate (W4/W8).
 *
 * Boundaries covered (plan "单元测试目标、边界"):
 * - an INVALID report ⇒ immediate `reviewReportInvalid` failure with
 *   executable feedback, and NO round facts: `meta.reviewLedger` deep-equal
 *   unchanged, `reviewRound.index` unchanged, no freeze (I2);
 * - a bare `stage_advance({})` (no reviewConclusion) advancing via the
 *   configured successor is gated TOO (DR-1-9 — decoupled from the verdict
 *   declaration);
 * - `nextStage:"fix"` from review without a fail declaration keeps the
 *   `not_successor` refusal and the message NAMES the legal spelling (I6/W8);
 * - round=1 while the disk only has `_3.md` ⇒ `round_identity_mismatch`
 *   (DR-1-6);
 * - `reviewRound` missing (with reports on disk) ⇒ `round_identity_mismatch`,
 *   NEVER the mechanical `?? 1` (DR-3-9);
 * - a contract-COMPLIANT report takes the original path.
 *
 * Settle fallback (Phase 3), fix-side fields (Phase 4) NOT covered here.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStageAdvancer } from "../../core/stage-advancer";
import { getDateAuditFileName, initAuditLog } from "../../utils/auditLog";
import { makeTestConfig, makeTestMeta } from "../helpers";
import type { PipelineConfig, PipelineStage, SessionMeta } from "../../types";

let projectRoot: string;
let config: PipelineConfig;

beforeEach(() => {
  projectRoot = fs.mkdtempSync(join(tmpdir(), "review-report-gate-"));
  config = makeTestConfig({ projectRoot });
  fs.mkdirSync(join(projectRoot, "docs", "review"), { recursive: true });
});

afterEach(() => {
  fs.rmSync(projectRoot, { recursive: true, force: true });
});

function createCtx(meta: SessionMeta) {
  const updates: SessionMeta[] = [];
  return {
    session: {
      getMeta: () => meta,
      updateMeta: (patch: Partial<SessionMeta>) => {
        Object.assign(meta, patch);
        updates.push({ ...meta });
        return meta;
      },
    },
    updates,
    _ctx: { sessionManager: { getBranch: () => [], getEntries: () => [] } },
  };
}

function reviewMeta(overrides?: Partial<SessionMeta>): SessionMeta {
  const meta = makeTestMeta({
    currentStage: "review" as PipelineStage,
    stageStartTime: 1760000000000,
    requirementDoc: "docs/design/238_Bug.md",
    ...overrides,
  });
  return meta;
}

function sameVisitRound(meta: SessionMeta, index = 1): SessionMeta {
  return {
    ...meta,
    reviewRound: { index, stageStartTime: meta.stageStartTime, enteredAt: meta.stageStartTime, pipelineId: meta.pipelineId },
  };
}

function writeReport(index: number, body: string): void {
  fs.writeFileSync(
    join(projectRoot, "docs", "review", `Code_Review_238_Bug_Develop_Commit_${index}.md`),
    body,
    "utf-8",
  );
}

/** A contract-COMPLIANT round-1 FAIL report. */
function validFailReport(pipelineId: string): string {
  return [
    `**pipeline**: ${pipelineId}`,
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
    "## Issue Ledger",
    "| ID | 等级 | 状态 | 证据 | Summary |",
    "| --- | --- | --- | --- | --- |",
    "| CR-1-1 | Blocker | 待修复 | bun test src/x.test.ts 失败 | 实现不全 |",
    "",
    "## 结论",
    "- 结论：不通过",
    "",
    "Open blocking: 1",
    "Open ids: CR-1-1",
  ].join("\n");
}

async function auditLines(pipelineId: string): Promise<string[]> {
  const logPath = join(projectRoot, ".pi", "audit", pipelineId, "log", getDateAuditFileName());
  if (!fs.existsSync(logPath)) return [];
  return (await fs.promises.readFile(logPath, "utf-8")).split("\n");
}

describe("238 Phase 2: stage_advance review-report gate", () => {
  it("invalid report ⇒ reviewReportInvalid refusal; reviewLedger deep-equal unchanged, round index unchanged (I2)", async () => {
    await initAuditLog(config);
    const ledger = {
      loop: "reviewFix" as const,
      roundIndex: 1,
      pipelineId: "pipe-test-001",
      openIds: ["CR-0-1"],
      severityCounts: { High: 1 },
      streak: 0,
    };
    let meta = reviewMeta({ reviewLedger: ledger });
    meta = sameVisitRound(meta);
    writeReport(1, validFailReport("pipe-test-001").replace("待修复 | bun test", "accepted risk | bun test"));
    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);

    const result = (await tool.execute({ reviewConclusion: "pass" }, ctx as any)) as Record<string, unknown>;

    expect(result.success).toBe(false);
    expect(result.reviewReportInvalid).toBe(true);
    // I2: the refusal produced NO round facts — the ledger object was never
    // rewritten (deep-equal to the preset, streak untouched).
    expect(meta.reviewLedger).toEqual(ledger);
    expect(meta.reviewLedger?.streak).toBe(0);
    expect(meta.reviewRound?.index).toBe(1);
    expect(meta.currentStage).toBe("review");
    // Executable feedback was emitted (envelope + audit).
    expect(String(result.message)).toContain("status_unknown");
    const lines = await auditLines(meta.pipelineId);
    expect(lines.some((l) => l.includes("feedback_emitted") && l.includes("code=review_report_invalid"))).toBe(true);
    expect(lines.some((l) => l.includes("review_report_gate_blocked"))).toBe(true);
  });

  it("bare stage_advance({}) (no reviewConclusion) is gated TOO (DR-1-9)", async () => {
    await initAuditLog(config);
    config.stages["review"] = { ...config.stages["review"], nextStage: "completed" as PipelineStage | null };
    let meta = reviewMeta();
    meta = sameVisitRound(meta);
    // INVALID: pipeline identity row missing.
    writeReport(1, validFailReport("pipe-test-001").replace("**pipeline**: pipe-test-001\n", ""));
    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);

    const result = (await tool.execute({}, ctx as any)) as Record<string, unknown>;

    expect(result.success).toBe(false);
    expect(result.reviewReportInvalid).toBe(true);
    expect(meta.currentStage).toBe("review"); // no advance happened
    expect(String(result.message)).toContain("pipeline_identity_missing");
  });

  it("nextStage:'fix' from review keeps not_successor and the message names reviewConclusion (I6/W8)", async () => {
    config.stages["review"] = { ...config.stages["review"], nextStage: "completed" as PipelineStage | null };
    const meta = reviewMeta();
    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);

    const result = (await tool.execute({ nextStage: "fix" }, ctx as any)) as Record<string, unknown>;

    expect(result.success).toBe(false);
    expect(String(result.message)).toMatch(/reviewConclusion/);
    expect(String(result.message)).toContain('stage_advance({ reviewConclusion: "fail" })');
  });

  it("round=1 while the disk only has _3.md ⇒ round_identity_mismatch (DR-1-6)", async () => {
    await initAuditLog(config);
    let meta = reviewMeta();
    meta = sameVisitRound(meta, 1);
    writeReport(3, validFailReport("pipe-test-001")); // only round 3 on disk
    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);

    const result = (await tool.execute({ reviewConclusion: "fail" }, ctx as any)) as Record<string, unknown>;

    expect(result.success).toBe(false);
    expect(result.reviewReportInvalid).toBe(true);
    expect(String(result.message)).toContain("round identity mismatch");
    expect(String(result.message)).toContain("3");
    const lines = await auditLines(meta.pipelineId);
    expect(lines.some((l) => l.includes("review_report_gate_blocked") && l.includes("round_identity_mismatch"))).toBe(true);
  });

  it("reviewRound missing (reports on disk) ⇒ round_identity_mismatch, never ?? 1 (DR-3-9)", async () => {
    await initAuditLog(config);
    const meta = reviewMeta(); // NO reviewRound
    writeReport(1, validFailReport("pipe-test-001"));
    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);

    const result = (await tool.execute({ reviewConclusion: "fail" }, ctx as any)) as Record<string, unknown>;

    expect(result.success).toBe(false);
    expect(result.reviewReportInvalid).toBe(true);
    expect(String(result.message)).toContain("no review round is recorded");
    expect(meta.currentStage).toBe("review"); // nothing routed
  });

  it("reviewRound missing AND no reports on disk ⇒ STILL refused (CR-1-1: no zero-report bypass)", async () => {
    await initAuditLog(config);
    const meta = reviewMeta(); // NO reviewRound, docs/review EMPTY
    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);

    const result = (await tool.execute({ reviewConclusion: "fail" }, ctx as any)) as Record<string, unknown>;

    expect(result.success).toBe(false);
    expect(result.reviewReportInvalid).toBe(true);
    expect(String(result.message)).toContain("no review round is recorded");
    expect(meta.currentStage).toBe("review"); // nothing routed — no silent advance to fix
    const lines = await auditLines(meta.pipelineId);
    expect(lines.some((l) => l.includes("review_report_gate_blocked") && l.includes("round_identity_mismatch"))).toBe(true);
    expect(lines.some((l) => l.includes("feedback_emitted"))).toBe(true);
  });

  it("a contract-compliant report takes the ORIGINAL path", async () => {
    config.stages["review"] = { ...config.stages["review"], nextStage: "completed" as PipelineStage | null };
    let meta = reviewMeta();
    meta = sameVisitRound(meta);
    writeReport(
      1,
      [
        "**pipeline**: pipe-test-001",
        "",
        "# Summary",
        "- Scope for this round: commits abc..def; files src/x.ts",
        "",
        "## Review发现以下问题",
        "None",
        "",
        "## Issue Ledger",
        "| ID | 等级 | 状态 | 证据 | Summary |",
        "| --- | --- | --- | --- | --- |",
        "",
        "## 结论",
        "- 结论：通过",
        "",
        "Open blocking: 0",
        "Open ids: None",
      ].join("\n"),
    );
    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);

    const result = (await tool.execute({}, ctx as any)) as Record<string, unknown>;

    // The gate passed the report through — the advance proceeds (completion
    // gate here is not configured to refuse: no fix visited).
    expect(result.success).toBe(true);
    expect(meta.currentStage).toBe("completed");
  });
});

describe("238 CR-2-2: V7 is evaluated ONCE at the declaration gate and ARCHIVED", () => {
  it("a compliant report declared once ⇒ EXACTLY 1 review_gate_data_verified with derived + declared + round", async () => {
    await initAuditLog(config);
    const meta = sameVisitRound(reviewMeta());
    writeReport(1, validFailReport("pipe-test-001"));
    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);

    await tool.execute({ reviewConclusion: "fail" }, ctx as any);

    const lines = await auditLines(meta.pipelineId);
    const verified = lines.filter((l) => l.includes("review_gate_data_verified"));
    expect(verified).toHaveLength(1);
    expect(verified[0]).toContain("round=1");
    expect(verified[0]).toContain("ok=true");
    // Ledger-derived values (1 open Blocker, CR-1-1) next to the declared raw lines.
    expect(verified[0]).toContain("derivedOpenBlocking=1");
    expect(verified[0]).toContain("derivedOpenIds=CR-1-1");
    expect(verified[0]).toContain("declaredOpenBlocking=1");
    expect(verified[0]).toContain("declaredOpenIds=CR-1-1");
    expect(lines.some((l) => l.includes("review_gate_data_mismatch"))).toBe(false);
  });

  it("a gate-data MISMATCH ⇒ refused + exactly 1 review_gate_data_mismatch (warn), zero verified", async () => {
    await initAuditLog(config);
    const meta = sameVisitRound(reviewMeta());
    // The ledger derives 1 open Blocker / CR-1-1, but the report claims 0 / None.
    writeReport(1, validFailReport("pipe-test-001").replace("Open blocking: 1", "Open blocking: 0").replace("Open ids: CR-1-1", "Open ids: None"));
    const ctx = createCtx(meta);
    const tool = createStageAdvancer(config);

    const result = (await tool.execute({ reviewConclusion: "fail" }, ctx as any)) as Record<string, unknown>;

    expect(result.success).toBe(false);
    expect(result.reviewReportInvalid).toBe(true);
    const lines = await auditLines(meta.pipelineId);
    const mismatch = lines.filter((l) => l.includes("review_gate_data_mismatch"));
    expect(mismatch).toHaveLength(1);
    expect(mismatch[0]).toContain("round=1");
    expect(mismatch[0]).toContain("ok=false");
    expect(mismatch[0]).toContain("derivedOpenBlocking=1");
    expect(mismatch[0]).toContain("declaredOpenBlocking=0");
    expect(lines.some((l) => l.includes("review_gate_data_verified"))).toBe(false);
  });
});
