/**
 * 238 Phase 4: the SHARED fix-exit evidence guard (W9/W12).
 *
 * Covered (plan "两条通路 × 七种情形"):
 * - `checkFixExitEvidence` part matrix: whitelist refusal (protected edit),
 *   unresolved baseline (`fix_baseline_path_unresolved` — I8: no false pass
 *   when the round identity and the baseline source disagree), injected ids
 *   undefined (`fix_injected_ids_missing`, REVIEW-owned), injected `[]`
 *   (`fix_injected_ids_empty` marker, no violation), a MISSING injected row
 *   (`fix_disposition_missing`), an UNRESOLVED disposition
 *   (`fix_disposition_invalid`), and the commit/no-op pair (no ids + no no-op
 *   ⇒ `fix_commit_unproven`; a compliant no-op skips; a short reason ⇒
 *   `fix_no_op_invalid`);
 * - BOTH real exits run the SAME guard: the `stage_advance` direct exit and
 *   the `applyVerifyPass` (settle/verify) exit each refuse on a tampered
 *   report, and every violation is emitted as feedback BEFORE the refusal
 *   (I1: `meta.lastFeedback` matches the visit).
 */

import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { checkFixExitEvidence, readNoOpDeclaration } from "../../core/fix-exit-evidence";
import { checkFixReportWriteWhitelist } from "../../core/fix-report-write-guard";
import { createStageAdvancer } from "../../core/stage-advancer";
import { applyVerifyPass } from "../../core/verify-advance";
import { protectedFixReportHash } from "../../core/verifiers/fix-report-edit-verifier";
import { getDateAuditFileName, initAuditLog } from "../../utils/auditLog";
import { makeTestConfig, makeTestMeta } from "../helpers";
import type { PipelineConfig, SessionMeta } from "../../types";

let ROOT: string;
let config: PipelineConfig;

beforeEach(() => {
  ROOT = fs.mkdtempSync(path.join(tmpdir(), "fix-exit-evidence-"));
  config = makeTestConfig({ projectRoot: ROOT });
});

afterEach(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const T = 1_760_000_000_000;

/** A fix-stage meta with an identity-bound baseline captured from `body`. */
function fixMeta(body: string, overrides?: Partial<SessionMeta>): SessionMeta {
  const reviewDir = path.join(ROOT, "docs", "review");
  fs.mkdirSync(reviewDir, { recursive: true });
  const report = path.join(reviewDir, "Code_Review_238_Bug_Develop_Commit_2.md");
  fs.writeFileSync(report, body, "utf-8");
  const meta = makeTestMeta({
    currentStage: "fix",
    stageStartTime: T,
    pipelineId: "pipe-fix-exit",
    requirementDoc: "docs/design/238_Bug.md",
    reviewRound: { index: 2, stageStartTime: T, enteredAt: T, pipelineId: "pipe-fix-exit" },
    reviewReportHashAtFixStart: protectedFixReportHash(body),
    reviewReportPathAtFixStart: report,
    fixInjectedOpenIds: [],
    summaries: {},
    ...overrides,
  });
  return meta;
}

function roundReportBody(status = "待修复"): string {
  return [
    "**pipeline**: pipe-fix-exit",
    "",
    "# Summary",
    "- Scope for this round: commits abc..def",
    "",
    "## Review发现以下问题",
    "None",
    "",
    "## Issue Ledger",
    "| ID | 等级 | 状态 | 证据 | Summary |",
    "| --- | --- | --- | --- | --- |",
    `| CR-2-1 | Blocker | ${status} | assertion | crash |`,
    "",
    "## 结论",
    "- 结论：不通过",
    "",
    "Open blocking: 1",
    "Open ids: CR-2-1",
  ].join("\n");
}

async function auditText(): Promise<string> {
  const logPath = path.join(ROOT, ".pi", "audit", "pipe-fix-exit", "log", getDateAuditFileName());
  try {
    return await fs.promises.readFile(logPath, "utf-8");
  } catch {
    return "";
  }
}

function tamper(meta: SessionMeta): void {
  const report = meta.reviewReportPathAtFixStart!;
  fs.writeFileSync(report, roundReportBody().replace("| crash |", "| crash!! CHANGED |"), "utf-8");
}

describe("238 Phase 4: checkFixExitEvidence — the seven cases", () => {
  it("a) protected-body edit ⇒ fix_report_edit_violation, feedback emitted (I1)", async () => {
    await initAuditLog(config);
    const meta = fixMeta(roundReportBody());
    tamper(meta);
    const violations = await checkFixExitEvidence(config, meta, {
      session: { updateMeta: (p) => Object.assign(meta, p) && meta },
    });
    expect(violations.map((v) => v.code)).toContain("fix_report_edit_violation");
    expect(violations[0]!.envelope.ownerStage).toBe("fix");
    expect(violations[0]!.envelope.fixTarget).toContain("restore");
    const text = await auditText();
    expect(text).toContain("feedback_emitted");
    expect(text).toContain("fix_exit_invalid");
    expect(meta.lastFeedback?.stageStartTime).toBe(T);
  });

  it("a) round identity vs baseline source mismatch ⇒ NO false pass (I8: fix_baseline_path_unresolved)", async () => {
    await initAuditLog(config);
    // Baseline captured for round 2, but the visit has NO reviewRound — the
    // guard cannot identity-bind ⇒ refuses instead of passing.
    const meta = fixMeta(roundReportBody(), { reviewRound: undefined });
    const violations = await checkFixExitEvidence(config, meta);
    expect(violations.map((v) => v.code)).toContain("fix_baseline_path_unresolved");
    // ... and an unchanged report does NOT pass either (the guard refuses on
    // the unresolved identity, never silently waves the exit through).
  });

  it("a) a captured baseline BODY names the FIRST protected difference (CR-1-3)", async () => {
    await initAuditLog(config);
    const body = roundReportBody();
    const meta = fixMeta(body, { reviewReportBodyAtFixStart: body });
    tamper(meta); // rewrites the ledger row's Summary cell — a PROTECTED line
    const violations = await checkFixExitEvidence(config, meta, {
      session: { updateMeta: (p) => Object.assign(meta, p) && meta },
    });
    const refusal = violations.find((v) => v.code === "fix_report_edit_violation");
    expect(refusal).toBeDefined();
    // The violation carries the line-level difference, not the generic hash complaint.
    expect(refusal!.detail).toContain("protected line CHANGED");
    expect(refusal!.detail).toContain("crash!! CHANGED");
  });

  it("b) injected ids present but NO review round ⇒ fix_injected_ids_missing owned by REVIEW, never a `?? 1` read (CR-1-5)", async () => {
    await initAuditLog(config);
    // A round-1 report with an OPEN CR-1-1 row exists on disk — the legacy
    // `?? 1` fallback would read IT and report a fake violation; the guard
    // must refuse without guessing instead.
    const reviewDir = path.join(ROOT, "docs", "review");
    fs.mkdirSync(reviewDir, { recursive: true });
    const round1 = path.join(reviewDir, "Code_Review_238_Bug_Develop_Commit_1.md");
    fs.writeFileSync(round1, roundReportBody(), "utf-8");
    const meta = fixMeta(roundReportBody(), {
      reviewRound: undefined,
      reviewReportPathAtFixStart: undefined,
      reviewReportHashAtFixStart: undefined,
      fixInjectedOpenIds: ["CR-2-1"],
    });
    const violations = await checkFixExitEvidence(config, meta, {
      session: { updateMeta: (p) => Object.assign(meta, p) && meta },
    });
    const missing = violations.find((v) => v.code === "fix_injected_ids_missing");
    expect(missing).toBeDefined();
    expect(missing!.envelope.ownerStage).toBe("review");
    expect(missing!.detail).toContain("no review round is recorded");
    // No fake violation was derived from the FOREIGN round-1 report.
    expect(violations.map((v) => v.code)).not.toContain("fix_disposition_invalid");
  });

  it("b) injected ids undefined ⇒ fix_injected_ids_missing owned by REVIEW (DR-2-6)", async () => {
    await initAuditLog(config);
    const meta = fixMeta(roundReportBody(), { fixInjectedOpenIds: undefined });
    const violations = await checkFixExitEvidence(config, meta);
    const missing = violations.find((v) => v.code === "fix_injected_ids_missing");
    expect(missing).toBeDefined();
    expect(missing!.envelope.ownerStage).toBe("review");
  });

  it("b) injected [] ⇒ captured with no debt: fix_injected_ids_empty marker, NO violation", async () => {
    await initAuditLog(config);
    const meta = fixMeta(roundReportBody(), { fixInjectedOpenIds: [] });
    const violations = await checkFixExitEvidence(config, meta);
    expect(violations.filter((v) => v.code.startsWith("fix_disposition") || v.code === "fix_injected_ids_missing")).toEqual([]);
    expect(await auditText()).toContain("fix_injected_ids_empty");
  });

  it("b) injected id MISSING from the report ledger ⇒ fix_disposition_missing", async () => {
    await initAuditLog(config);
    const meta = fixMeta(roundReportBody(), { fixInjectedOpenIds: ["CR-2-9"] });
    const violations = await checkFixExitEvidence(config, meta);
    expect(violations.map((v) => v.code)).toContain("fix_disposition_missing");
    expect(violations.find((v) => v.code === "fix_disposition_missing")!.envelope.fixTarget).toContain("CR-2-9");
  });

  it("b) injected id still OPEN (no three-value disposition) ⇒ fix_disposition_invalid", async () => {
    await initAuditLog(config);
    const meta = fixMeta(roundReportBody(), { fixInjectedOpenIds: ["CR-2-1"] });
    const violations = await checkFixExitEvidence(config, meta);
    expect(violations.map((v) => v.code)).toContain("fix_disposition_invalid");
    // The feedback names the three-value vocabulary + the dispute escalation.
    expect(violations.find((v) => v.code === "fix_disposition_invalid")!.envelope.fixTarget).toContain("Dispute");
  });

  it("c/d) no commit ids and no no-op ⇒ fix_commit_unproven; a COMPLIANT no-op passes; a short reason refuses", async () => {
    await initAuditLog(config);
    const summary = path.join(ROOT, "fix_summary.md");
    const meta = fixMeta(roundReportBody(), {
      summaries: { fix: { path: summary, hash: "h", status: "valid" } as never },
    });

    // No ids, no no-op.
    fs.writeFileSync(summary, "# fix summary\ndone\n", "utf-8");
    let violations = await checkFixExitEvidence(config, meta, { execFn: async () => { throw new Error("no shell"); } });
    expect(violations.map((v) => v.code)).toContain("fix_commit_unproven");

    // A compliant no-op (reason ≥10 chars) SKIPS the commit evidence.
    fs.writeFileSync(summary, "# fix summary\n**no-op**: verified the fix requires no commit; nothing changed\n", "utf-8");
    violations = await checkFixExitEvidence(config, meta, { execFn: async () => { throw new Error("no shell"); } });
    expect(violations.filter((v) => v.code === "fix_commit_unproven")).toEqual([]);

    // A too-short reason ⇒ fix_no_op_invalid.
    fs.writeFileSync(summary, "# fix summary\n**no-op**: ok\n", "utf-8");
    violations = await checkFixExitEvidence(config, meta, { execFn: async () => { throw new Error("no shell"); } });
    expect(violations.map((v) => v.code)).toContain("fix_no_op_invalid");
  });

  it("readNoOpDeclaration parses the standalone line (multiline flag)", () => {
    expect(readNoOpDeclaration("x\n**no-op**: nothing to commit here\ny")).toEqual({ reason: "nothing to commit here" });
    expect(readNoOpDeclaration("**no-op**:")).toBeNull();
    expect(readNoOpDeclaration("- **no-op**: inline bullet form is not the standalone contract")).toBeNull();
  });
});

describe("238 Phase 4: BOTH exits run the SAME guard", () => {
  it("the stage_advance DIRECT exit refuses a tampered report", async () => {
    await initAuditLog(config);
    const meta = fixMeta(roundReportBody());
    tamper(meta);
    const ctx = {
      session: {
        getMeta: () => meta,
        updateMeta: (p: Partial<SessionMeta>) => {
          Object.assign(meta, p);
          return meta;
        },
      },
      _ctx: { sessionManager: { getBranch: () => [], getEntries: () => [] } },
    };
    config.stages.fix.nextStage = "review";
    const tool = createStageAdvancer(config);
    const result = (await tool.execute({}, ctx as never)) as { success?: boolean; message?: string };
    expect(result.success).toBe(false);
    expect(result.message).toContain("write-scope violation");
    expect(meta.currentStage).toBe("fix"); // nothing advanced
  });

  it("the applyVerifyPass (settle/verify) exit refuses the SAME tampered report", async () => {
    await initAuditLog(config);
    const meta = fixMeta(roundReportBody());
    tamper(meta);
    const ctx = {
      session: {
        getMeta: () => meta,
        updateMeta: (p: Partial<SessionMeta>) => {
          Object.assign(meta, p);
          return meta;
        },
      },
      ui: { notify: () => {} },
      config,
    };
    const result = (await applyVerifyPass(
      ctx as never,
      meta,
      "fix",
      "review",
      { structuredResult: { failures: [] }, ruleMissing: [], verifyResult: { structured: { passed: true }, overallPassed: true }, rulesParsed: true },
      { method: "tool", returnResult: true, handleTerminal: false },
    )) as { success?: boolean; blockReason?: string };
    expect(result.success).toBe(false);
    expect(result.blockReason).toBe("fix_report_edit_violation");
    expect(meta.currentStage).toBe("fix");
  });
});

describe("238 Phase 4: the identity-bound baseline resolution (W11/DR-2-2)", () => {
  it("I8: an identity mismatch between the round and the baseline source NEVER falsely passes", async () => {
    await initAuditLog(config);
    // The baseline hash was captured from round-2 content; the CURRENT
    // round-2 report is a DIFFERENT round's text — the guard must refuse, not
    // silently pass because "a file exists".
    const meta = fixMeta(roundReportBody());
    fs.writeFileSync(meta.reviewReportPathAtFixStart!, "# a completely different report\n", "utf-8");
    const verdict = await checkFixReportWriteWhitelist(config, meta);
    expect(verdict).toContain("fix_report_edit_violation");
  });
});

describe("238 CR-2-1: the whitelist and the disposition check no longer mutually exclude", () => {
  it("a LEGAL ledger-cell rewrite (状态 → 已修复 + 证据 commit) passes BOTH the whitelist and the disposition check", async () => {
    await initAuditLog(config);
    const body = roundReportBody();
    const meta = fixMeta(body, { reviewReportBodyAtFixStart: body, fixInjectedOpenIds: ["CR-2-1"] });
    // The fixer's ONLY legal report edit: the 状态/证据 cells of the ledger
    // data row (round 2's own file on disk).
    const report = meta.reviewReportPathAtFixStart!;
    fs.writeFileSync(
      report,
      body.replace("| CR-2-1 | Blocker | 待修复 | assertion | crash |", "| CR-2-1 | Blocker | 已修复 | commit aa11 | crash |"),
      "utf-8",
    );
    const violations = await checkFixExitEvidence(config, meta, {
      session: { updateMeta: (p) => Object.assign(meta, p) && meta },
    });
    expect(violations.filter((v) => v.code === "fix_report_edit_violation")).toEqual([]);
    expect(violations.filter((v) => v.code === "fix_disposition_invalid")).toEqual([]);
    expect(violations.filter((v) => v.code === "fix_disposition_missing")).toEqual([]);
  });

  it("an UNDISPOSED debt (待修复) ⇒ fix_disposition_invalid is BLOCKING (ruling 2)", async () => {
    await initAuditLog(config);
    const meta = fixMeta(roundReportBody(), { fixInjectedOpenIds: ["CR-2-1"] });
    const violations = await checkFixExitEvidence(config, meta, {
      session: { updateMeta: (p) => Object.assign(meta, p) && meta },
    });
    const invalid = violations.find((v) => v.code === "fix_disposition_invalid");
    expect(invalid).toBeDefined();
    expect(invalid!.blocking).toBe(true);
    // The feedback names the CELL surface and explicitly FORBIDS a gate-data
    // sync (CR-2-2) — it must never instruct one.
    expect(invalid!.envelope.fixTarget).toContain("cells");
    expect(invalid!.envelope.fixTarget).toContain("never touch the Open blocking:/Open ids: lines");
    expect(invalid!.envelope.fixTarget.toLowerCase()).not.toContain("sync");
  });
});

describe("238 CR-2-1 ruling 2: undisposed debt BLOCKS BOTH fix exits", () => {
  function exitCtx(meta: SessionMeta) {
    return {
      session: {
        getMeta: () => meta,
        updateMeta: (p: Partial<SessionMeta>) => {
          Object.assign(meta, p);
          return meta;
        },
      },
      ui: { notify: () => {} },
      config,
      _ctx: { sessionManager: { getBranch: () => [], getEntries: () => [] } },
    };
  }

  it("the stage_advance DIRECT exit does not advance while the injected id is 待修复", async () => {
    await initAuditLog(config);
    const meta = fixMeta(roundReportBody(), { fixInjectedOpenIds: ["CR-2-1"] });
    const ctx = exitCtx(meta);
    config.stages.fix.nextStage = "review";
    const tool = createStageAdvancer(config);
    const result = (await tool.execute({}, ctx as never)) as { success?: boolean; message?: string };
    expect(result.success).toBe(false);
    // The refusal message carries the blocking violation's DETAIL.
    expect(result.message).toContain("still carries a non-disposition status");
    expect(meta.currentStage).toBe("fix"); // nothing advanced
  });

  it("the applyVerifyPass (settle/verify) exit does not pass while the injected id is 待修复", async () => {
    await initAuditLog(config);
    const meta = fixMeta(roundReportBody(), { fixInjectedOpenIds: ["CR-2-1"] });
    const ctx = exitCtx(meta);
    const result = (await applyVerifyPass(
      ctx as never,
      meta,
      "fix",
      "review",
      { structuredResult: { failures: [] }, ruleMissing: [], verifyResult: { structured: { passed: true }, overallPassed: true }, rulesParsed: true },
      { method: "tool", returnResult: true, handleTerminal: false },
    )) as { success?: boolean; message?: string };
    expect(result.success).toBe(false);
    // The shared fix-exit guard marker refuses; the message names the debt.
    expect(result.message).toContain("still carries a non-disposition status");
    expect(meta.currentStage).toBe("fix");
  });

  it("an injected id MISSING from the ledger ⇒ fix_disposition_missing BLOCKS + REVIEW-owned", async () => {
    await initAuditLog(config);
    const meta = fixMeta(roundReportBody(), { fixInjectedOpenIds: ["CR-2-9"] });
    const violations = await checkFixExitEvidence(config, meta, {
      session: { updateMeta: (p) => Object.assign(meta, p) && meta },
    });
    const missing = violations.find((v) => v.code === "fix_disposition_missing");
    expect(missing).toBeDefined();
    expect(missing!.blocking).toBe(true);
    expect(missing!.envelope.ownerStage).toBe("review");
  });
});

describe("238 CR-2-1 ruling 1: the disposition legacy seam (list-form baseline)", () => {
  it("a baseline body WITHOUT a ledger section ⇒ b) skipped + fix_disposition_legacy_seam_skipped, no blocking", async () => {
    await initAuditLog(config);
    const legacyBody = [
      "**pipeline**: pipe-fix-exit",
      "",
      "# Summary",
      "- Scope for this round: commits abc..def",
      "",
      "## Review发现以下问题",
      "### 问题 1",
      "- ID: CR-2-1",
      "- 问题: crash",
      "- 等级：Blocker",
      "- 状态：待修复",
      "- 证据：assertion",
    ].join("\n");
    const meta = fixMeta(legacyBody, {
      reviewReportBodyAtFixStart: legacyBody,
      fixInjectedOpenIds: ["CR-2-1"],
    });
    const violations = await checkFixExitEvidence(config, meta, {
      session: { updateMeta: (p) => Object.assign(meta, p) && meta },
    });
    expect(violations.filter((v) => v.code.startsWith("fix_disposition"))).toEqual([]);
    expect(await auditText()).toContain("fix_disposition_legacy_seam_skipped");
  });

  it("a hash-ONLY baseline (no body) ⇒ fix_disposition_ledger_presence_unverified and dispositions stay REQUIRED", async () => {
    await initAuditLog(config);
    // No reviewReportBodyAtFixStart — the pre-refresh hash-only baseline.
    const meta = fixMeta(roundReportBody(), {
      reviewReportBodyAtFixStart: undefined,
      fixInjectedOpenIds: ["CR-2-1"],
    });
    const violations = await checkFixExitEvidence(config, meta, {
      session: { updateMeta: (p) => Object.assign(meta, p) && meta },
    });
    expect(violations.map((v) => v.code)).toContain("fix_disposition_invalid");
    expect(await auditText()).toContain("fix_disposition_ledger_presence_unverified");
  });
});

describe("238 CR-2-2: the fix side never re-checks V7 (no gate-data violations at all)", () => {
  it("a stale-gate-data report after a LEGAL cell rewrite produces ZERO gate-data codes", async () => {
    await initAuditLog(config);
    const body = roundReportBody();
    const meta = fixMeta(body, { reviewReportBodyAtFixStart: body, fixInjectedOpenIds: ["CR-2-1"] });
    const report = meta.reviewReportPathAtFixStart!;
    // Legal cell edit; the write-protected gate-data lines are now stale
    // (they still say 1 / CR-2-1 while the ledger row is fixed).
    fs.writeFileSync(
      report,
      body.replace("| CR-2-1 | Blocker | 待修复 | assertion | crash |", "| CR-2-1 | Blocker | 已修复 | commit aa11 | crash |"),
      "utf-8",
    );
    const violations = await checkFixExitEvidence(config, meta, {
      session: { updateMeta: (p) => Object.assign(meta, p) && meta },
    });
    expect(violations.filter((v) => v.code === "open_blocking_mismatch" || v.code === "open_ids_mismatch")).toEqual([]);
  });
});
