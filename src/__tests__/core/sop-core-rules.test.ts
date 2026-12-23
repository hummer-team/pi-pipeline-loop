import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import {
  extractMarkdownSection,
  STAGE_SOP_CORE_MAP,
  SOP_ANCHORS,
  buildSopCoreSection,
} from "../../core/sop-core-rules";
import { makeTestConfig, makeTestMeta, auditLogFileFor } from "../helpers";
import { mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { initAuditLog, __resetAuditDirPath } from "../../utils/auditLog";
import { __resetMemoryThrottle } from "../../utils/audit-throttle";
import type { PipelineStage } from "../../types";

const PLAN_FIXTURE_SOP = [
  "# SOP — Agent Pipeline Specification",
  "",
  "## Verification Budget (test flow)",
  "",
  "- PLAN-BUDGET-LINE",
  "",
  "### Sub budget detail",
  "sub line",
  "",
  "# Pillar 3 — Model Attention Points",
  "",
  "- S5-LINE-ONE",
  "- S5-LINE-TWO",
  "",
  "## PIPELINE AUTOMATION RULES",
  "",
  "### Model responsibilities (you MUST do these)",
  "- S6 responsibility",
  "",
  "### Agent Responsibility Summary",
  "- S6 summary",
  "",
  "# Pillar 4 — Other",
  "tail",
].join("\n");

const CONTRACT_FIXTURE = [
  "# Review Loop Contract",
  "",
  "## 7. Dispatch Ownership",
  "",
  "- C7-LINE",
  "",
  "## 9. Plan Contract",
  "",
  "- C9-LINE",
  "",
].join("\n");

async function writeDeployedRefs(root: string, sop = PLAN_FIXTURE_SOP, contract = CONTRACT_FIXTURE) {
  const refs = join(root, ".pi", "references");
  await mkdir(refs, { recursive: true });
  await writeFile(join(refs, "sop.md"), sop, "utf-8");
  await writeFile(join(refs, "review-loop-contract.md"), contract, "utf-8");
}

describe("261 W2: extractMarkdownSection", () => {
  const doc = [
    "# Top",
    "intro",
    "## Verification Budget (test flow)",
    "budget line",
    "### Child",
    "child line",
    "## Next Section",
    "next body",
    "# Last Pillar",
    "pillar body",
  ].join("\n");

  it("extracts the anchor section verbatim including sub-sections", () => {
    expect(extractMarkdownSection(doc, "## Verification Budget (test flow)")).toBe(
      [
        "## Verification Budget (test flow)",
        "budget line",
        "### Child",
        "child line",
      ].join("\n"),
    );
  });

  it("stops at the next same-level or higher heading", () => {
    expect(extractMarkdownSection(doc, "# Top")).toBe(
      ["# Top", "intro", "## Verification Budget (test flow)", "budget line", "### Child", "child line", "## Next Section", "next body"].join("\n"),
    );
    expect(extractMarkdownSection(doc, "# Last Pillar")).toBe("# Last Pillar\npillar body");
  });

  it("returns null when the anchor heading is absent", () => {
    expect(extractMarkdownSection(doc, "## Missing Heading")).toBeNull();
  });

  it("tolerates CRLF line endings and normalizes them to LF", () => {
    const crlf = doc.replace(/\n/g, "\r\n");
    expect(extractMarkdownSection(crlf, "## Verification Budget (test flow)")).toBe(
      [
        "## Verification Budget (test flow)",
        "budget line",
        "### Child",
        "child line",
      ].join("\n"),
    );
  });
});

describe("261 W2: STAGE_SOP_CORE_MAP", () => {
  it("maps each executing stage to its planned anchor set", () => {
    expect(STAGE_SOP_CORE_MAP.clarify).toEqual(["S5", "C7"]);
    expect(STAGE_SOP_CORE_MAP.plan).toEqual(["S5", "S2", "C7", "C9"]);
    expect(STAGE_SOP_CORE_MAP["design-review"]).toEqual([
      "S5", "C2", "C3", "C4", "C5.2", "C6", "C7", "C8",
    ]);
    expect(STAGE_SOP_CORE_MAP.develop).toEqual(["S5", "S2", "S6", "C7"]);
    expect(STAGE_SOP_CORE_MAP.review).toEqual([
      "S5", "S2", "C2", "C3", "C4", "C5.1", "C6", "C7", "C8",
    ]);
    expect(STAGE_SOP_CORE_MAP.fix).toEqual(["S5", "S2", "C2", "C4", "C5.1", "C7", "S6"]);
  });

  it("leaves awaiting_human and completed unmapped", () => {
    expect(STAGE_SOP_CORE_MAP["awaiting_human"]).toBeUndefined();
    expect(STAGE_SOP_CORE_MAP["completed"]).toBeUndefined();
  });

  it("every mapped anchor resolves to a defined anchor entry", () => {
    for (const ids of Object.values(STAGE_SOP_CORE_MAP)) {
      for (const id of ids ?? []) {
        expect(SOP_ANCHORS[id]).toBeDefined();
      }
    }
  });
});

describe("261 W2: buildSopCoreSection", () => {
  beforeEach(() => {
    __resetMemoryThrottle();
  });
  afterEach(() => {
    __resetAuditDirPath();
    __resetMemoryThrottle();
  });

  it("returns null when the sopCoreInline gate is false", async () => {
    const TMP = join(tmpdir(), "pi-w2-gate-" + Date.now());
    await writeDeployedRefs(TMP);
    const config = makeTestConfig({ projectRoot: TMP, sopCoreInline: false });
    const meta = makeTestMeta({ currentStage: "plan" });
    expect(await buildSopCoreSection(config, meta)).toBeNull();
    await rm(TMP, { recursive: true, force: true });
  });

  it("returns null for awaiting_human and completed", async () => {
    const TMP = join(tmpdir(), "pi-w2-dormant-" + Date.now());
    await writeDeployedRefs(TMP);
    const config = makeTestConfig({ projectRoot: TMP });
    for (const stage of ["awaiting_human", "completed"] as PipelineStage[]) {
      const meta = makeTestMeta({ currentStage: stage });
      expect(await buildSopCoreSection(config, meta)).toBeNull();
    }
    await rm(TMP, { recursive: true, force: true });
  });

  it("renders the header, source line and mapped sections verbatim from the deployed files", async () => {
    const TMP = join(tmpdir(), "pi-w2-render-" + Date.now());
    await writeDeployedRefs(TMP);
    const config = makeTestConfig({ projectRoot: TMP });
    const meta = makeTestMeta({ currentStage: "plan" });

    const section = await buildSopCoreSection(config, meta);
    expect(section).not.toBeNull();
    const text = section!;
    expect(text.startsWith("# SOP CORE RULES (PLAN)\n")).toBe(true);
    expect(text).toContain(".pi/references/sop.md");
    expect(text).toContain(".pi/references/review-loop-contract.md");
    // Order follows the D2 map: S5, S2, C7, C9.
    const idxS5 = text.indexOf("- S5-LINE-ONE");
    const idxS2 = text.indexOf("- PLAN-BUDGET-LINE");
    const idxC7 = text.indexOf("- C7-LINE");
    const idxC9 = text.indexOf("- C9-LINE");
    expect(idxS5).toBeGreaterThan(0);
    expect(idxS2).toBeGreaterThan(idxS5);
    expect(idxC7).toBeGreaterThan(idxS2);
    expect(idxC9).toBeGreaterThan(idxC7);

    // Verbatim single-source: each block equals the extraction from disk.
    const sopOnDisk = await readFile(join(TMP, ".pi", "references", "sop.md"), "utf-8");
    const contractOnDisk = await readFile(join(TMP, ".pi", "references", "review-loop-contract.md"), "utf-8");
    expect(text).toContain(extractMarkdownSection(sopOnDisk, SOP_ANCHORS.S5.heading)!);
    expect(text).toContain(extractMarkdownSection(sopOnDisk, SOP_ANCHORS.S2.heading)!);
    expect(text).toContain(extractMarkdownSection(contractOnDisk, SOP_ANCHORS.C7.heading)!);
    expect(text).toContain(extractMarkdownSection(contractOnDisk, SOP_ANCHORS.C9.heading)!);

    await rm(TMP, { recursive: true, force: true });
  });

  it("source file missing → throttled error audit + notify and returns null (fail-open)", async () => {
    const TMP = join(tmpdir(), "pi-w2-missing-" + Date.now());
    await mkdir(TMP, { recursive: true });
    const config = makeTestConfig({ projectRoot: TMP });
    await initAuditLog(config);
    const meta = makeTestMeta({ currentStage: "plan" });
    const notifications: string[] = [];

    const first = await buildSopCoreSection(config, meta, (m) => notifications.push(m));
    expect(first).toBeNull();
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toContain("sop.md");

    // Second call within the throttle window: no duplicate notify.
    const second = await buildSopCoreSection(config, meta, (m) => notifications.push(m));
    expect(second).toBeNull();
    expect(notifications).toHaveLength(1);

    const logFile = auditLogFileFor(join(TMP, ".pi", "audit"), meta.pipelineId);
    const log = await readFile(logFile, "utf-8");
    expect(log.match(/sop_core_source_unavailable/g)?.length ?? 0).toBe(1);
    expect(log).toContain("error");

    await rm(TMP, { recursive: true, force: true });
  });

  it("missing anchor warns with stage+anchor and keeps the remaining sections", async () => {
    const TMP = join(tmpdir(), "pi-w2-anchor-" + Date.now());
    // Remove the C9 heading from the contract fixture.
    const contractMissingC9 = CONTRACT_FIXTURE.replace("## 9. Plan Contract", "## 9. Renamed Contract");
    await writeDeployedRefs(TMP, PLAN_FIXTURE_SOP, contractMissingC9);
    const config = makeTestConfig({ projectRoot: TMP });
    await initAuditLog(config);
    const meta = makeTestMeta({ currentStage: "plan" });

    const section = await buildSopCoreSection(config, meta);
    expect(section).not.toBeNull();
    expect(section!).toContain("- C7-LINE");
    expect(section!).not.toContain("- C9-LINE");

    const logFile = auditLogFileFor(join(TMP, ".pi", "audit"), meta.pipelineId);
    const log = await readFile(logFile, "utf-8");
    expect(log).toContain("sop_core_section_missing");
    expect(log).toContain("stage=plan");
    expect(log).toContain("## 9. Plan Contract");

    await rm(TMP, { recursive: true, force: true });
  });

  it("notify omitted → still writes the error audit", async () => {
    const TMP = join(tmpdir(), "pi-w2-nonotify-" + Date.now());
    await mkdir(TMP, { recursive: true });
    const config = makeTestConfig({ projectRoot: TMP });
    await initAuditLog(config);
    const meta = makeTestMeta({ currentStage: "clarify" });

    expect(await buildSopCoreSection(config, meta)).toBeNull();

    const logFile = auditLogFileFor(join(TMP, ".pi", "audit"), meta.pipelineId);
    const log = await readFile(logFile, "utf-8");
    expect(log).toContain("sop_core_source_unavailable");

    await rm(TMP, { recursive: true, force: true });
  });
});
