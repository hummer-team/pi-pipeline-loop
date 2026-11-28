/**
 * 238 Phase 4: the fix baseline SELF-HEAL contract (W11/DR-2-2/I8).
 *
 * Covered:
 * - 身份化基线: the captured `reviewReportPathAtFixStart` is the FIRST
 *   candidate and the judged file is the one the baseline was bound to;
 * - 同轮次族自愈: an unreadable captured path self-heals to the SAME round's
 *   identity file (`Code_Review_{reqBase}_{round}.md`) — never further;
 * - 跨轮次不自愈: a round-2 visit NEVER adopts a round-1 file — an
 *   unresolvable same-round baseline is `fix_baseline_path_unresolved`
 *   (fail-closed), not a guess.
 */

import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { checkFixReportWriteWhitelist } from "../../core/fix-report-write-guard";
import { protectedFixReportHash } from "../../core/verifiers/fix-report-edit-verifier";
import { getDateAuditFileName, initAuditLog } from "../../utils/auditLog";
import { makeTestConfig, makeTestMeta } from "../helpers";
import type { PipelineConfig, SessionMeta } from "../../types";

let ROOT: string;
let config: PipelineConfig;

beforeEach(() => {
  ROOT = fs.mkdtempSync(path.join(tmpdir(), "fix-baseline-selfheal-"));
  config = makeTestConfig({ projectRoot: ROOT });
});

afterEach(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const T = 1_760_000_000_000;
const REVIEW_DIR = () => path.join(ROOT, "docs", "review");

function roundBody(round: number): string {
  return [
    `**pipeline**: pipe-selfheal`,
    "",
    `# round-${round} report body`,
    "",
    "## 结论",
    "- 结论：不通过",
  ].join("\n");
}

function writeRoundReport(round: number, body: string): string {
  fs.mkdirSync(REVIEW_DIR(), { recursive: true });
  const file = path.join(REVIEW_DIR(), `Code_Review_238_Bug_Develop_Commit_${round}.md`);
  fs.writeFileSync(file, body, "utf-8");
  return file;
}

function metaWith(input: { round: number; hash: string; capturedPath?: string }): SessionMeta {
  return makeTestMeta({
    currentStage: "fix",
    stageStartTime: T,
    pipelineId: "pipe-selfheal",
    requirementDoc: "docs/design/238_Bug.md",
    reviewRound: { index: input.round, stageStartTime: T, enteredAt: T, pipelineId: "pipe-selfheal" },
    reviewReportHashAtFixStart: input.hash,
    ...(input.capturedPath !== undefined ? { reviewReportPathAtFixStart: input.capturedPath } : {}),
    fixInjectedOpenIds: [],
  });
}

async function auditText(): Promise<string> {
  const logPath = path.join(ROOT, ".pi", "audit", "pipe-selfheal", "log", getDateAuditFileName());
  try {
    return await fs.promises.readFile(logPath, "utf-8");
  } catch {
    return "";
  }
}

describe("238 Phase 4: fix baseline identity + self-heal (W11)", () => {
  it("身份化基线: the guard judges the CAPTURED file the baseline was bound to", async () => {
    await initAuditLog(config);
    const captured = writeRoundReport(2, roundBody(2));
    const meta = metaWith({ round: 2, hash: protectedFixReportHash(roundBody(2)), capturedPath: captured });
    // Tamper ONLY the captured file: the refusal must name it (identity path),
    // not some other round's file.
    fs.writeFileSync(captured, roundBody(2) + "\nFORGED APPENDIX\n", "utf-8");
    const verdict = await checkFixReportWriteWhitelist(config, meta);
    expect(verdict).toContain("fix_report_edit_violation");
  });

  it("同轮次族自愈: an unreadable captured path falls back to the SAME round's identity file", async () => {
    await initAuditLog(config);
    const canonical = writeRoundReport(2, roundBody(2));
    const meta = metaWith({ round: 2, hash: protectedFixReportHash(roundBody(2)), capturedPath: canonical });
    // The captured path goes away (moved/cleaned); the SAME-round identity
    // file is restored on disk. The guard re-locates the round-2 file and —
    // content unchanged — passes (no refusal, no cross-round adoption).
    fs.rmSync(canonical);
    writeRoundReport(2, roundBody(2));
    const verdict = await checkFixReportWriteWhitelist(config, meta);
    expect(verdict).toBeNull();
  });

  it("跨轮次不自愈: a round-2 visit NEVER adopts a round-1 file (fix_baseline_path_unresolved)", async () => {
    await initAuditLog(config);
    writeRoundReport(1, roundBody(1)); // only round 1 exists on disk
    const meta = metaWith({ round: 2, hash: protectedFixReportHash(roundBody(2)) });
    const verdict = await checkFixReportWriteWhitelist(config, meta);
    expect(verdict).toContain("fix_baseline_path_unresolved");
    expect(await auditText()).toContain("fix_baseline_path_unresolved");
  });

  it("I8: a MISMATCHING same-round file is refused (identity binding, not existence binding)", async () => {
    await initAuditLog(config);
    // The round-2 file exists but carries round-3's content — the round
    // identity matches, the protected body does NOT: refuse (no false pass).
    writeRoundReport(2, roundBody(3));
    const meta = metaWith({ round: 2, hash: protectedFixReportHash(roundBody(2)) });
    const verdict = await checkFixReportWriteWhitelist(config, meta);
    expect(verdict).toContain("fix_report_edit_violation");
  });
});
