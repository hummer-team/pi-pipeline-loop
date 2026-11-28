/**
 * 238 Phase 0: the FeedbackEnvelope infrastructure.
 *
 * Boundaries covered (plan "单元测试目标、边界"):
 * - the happy path: six complete fields ⇒ `renderFeedback` renders EXACTLY
 *   six lines, each prefixed by its field name (`code` / `location` never
 *   merged);
 * - incompleteness: any missing / empty / `<unspecified>` field ⇒
 *   `isCompleteFeedback === false` and the emission audits
 *   `feedback_incomplete` BEFORE still emitting;
 * - attribution: `feedback_emitted` carries `pipelineId` / `stage` /
 *   `stageStartTime` and truncates `actual` to 500 chars;
 * - the per-visit marker: with a `session`, `meta.lastFeedback` is written
 *   and `hasFeedbackForVisit` turns true; WITHOUT one,
 *   `feedback_marker_skipped` is audited and `hasFeedbackForVisit` stays
 *   false; markers of different `stageStartTime`s never cross-match.
 */

import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import {
  FEEDBACK_REQUIRED_FIELDS,
  emitFeedback,
  hasFeedbackForVisit,
  isCompleteFeedback,
  renderFeedback,
  type FeedbackEnvelope,
} from "../../core/feedback/envelope";
import { initAuditLog, safeWriteAuditLog } from "../../utils/auditLog";
import { getDateAuditFileName } from "../../utils/auditLog";
import { makeTestConfig, makeTestMeta } from "../helpers";
import type { SessionMeta } from "../../types";

function completeEnvelope(overrides?: Partial<FeedbackEnvelope>): FeedbackEnvelope {
  return {
    code: "test_code",
    expected: "the report must carry a verdict",
    actual: "the verdict line is missing",
    location: "docs/review/Code_Review_X_Develop_Commit_1.md:12",
    fixTarget: "append the verdict line to the report",
    ownerStage: "review",
    ...overrides,
  };
}

function makeSession() {
  const meta = makeTestMeta();
  const updates: SessionMeta[] = [];
  return {
    meta,
    updates,
    session: {
      updateMeta: (patch: Partial<SessionMeta>) => {
        Object.assign(meta, patch);
        updates.push({ ...meta });
        return meta;
      },
    },
  };
}

async function readAuditLines(root: string, pipelineId: string): Promise<string[]> {
  const logPath = path.join(root, ".pi/audit", pipelineId, "log", getDateAuditFileName());
  if (!fs.existsSync(logPath)) return [];
  return (await fs.promises.readFile(logPath, "utf-8")).split("\n").filter((l) => l.trim() !== "");
}

describe("238 Phase 0: renderFeedback / isCompleteFeedback (pure)", () => {
  it("a complete envelope renders EXACTLY six lines, one per field", () => {
    const text = renderFeedback(completeEnvelope());
    const lines = text.split("\n");
    expect(lines).toHaveLength(6);
    expect(lines[0]!.startsWith("code:")).toBe(true);
    expect(lines[1]!.startsWith("expected:")).toBe(true);
    expect(lines[2]!.startsWith("actual:")).toBe(true);
    expect(lines[3]!.startsWith("location:")).toBe(true);
    expect(lines[4]!.startsWith("fix:")).toBe(true);
    expect(lines[5]!.startsWith("owner:")).toBe(true);
  });

  it("code and location stay SEPARATE lines (never merged)", () => {
    const text = renderFeedback(completeEnvelope());
    const codeLine = text.split("\n").find((l) => l.startsWith("code:"))!;
    expect(codeLine).not.toContain("location");
    expect(text.split("\n").filter((l) => l.startsWith("location:"))).toHaveLength(1);
  });

  it("all six required fields are declared", () => {
    expect([...FEEDBACK_REQUIRED_FIELDS]).toEqual([
      "code",
      "expected",
      "actual",
      "location",
      "fixTarget",
      "ownerStage",
    ]);
  });

  it("a fully specified envelope is complete", () => {
    expect(isCompleteFeedback(completeEnvelope())).toBe(true);
  });

  it.each([
    "code",
    "expected",
    "actual",
    "location",
    "fixTarget",
  ] as const)("missing/empty/<unspecified> %s ⇒ isCompleteFeedback=false", (field) => {
    expect(isCompleteFeedback(completeEnvelope({ [field]: "" }))).toBe(false);
    expect(isCompleteFeedback(completeEnvelope({ [field]: "<unspecified>" }))).toBe(false);
    const removed = completeEnvelope();
    delete (removed as unknown as Record<string, unknown>)[field];
    expect(isCompleteFeedback(removed)).toBe(false);
  });
});

describe("238 Phase 0: emitFeedback (audit + per-visit meta marker)", () => {
  it("audits feedback_emitted with full visit attribution and truncates actual to 500", async () => {
    const config = makeTestConfig();
    await initAuditLog(config);
    const { session } = makeSession();
    const meta = makeTestMeta({ pipelineId: "pipe-env-1", currentStage: "review", stageStartTime: 111 });
    await emitFeedback({
      envelope: completeEnvelope({ actual: "x".repeat(900) }),
      meta,
      session,
    });
    const lines = await readAuditLines(config.projectRoot, "pipe-env-1");
    const emitted = lines.find((l) => l.includes("feedback_emitted"));
    expect(emitted).toBeDefined();
    expect(emitted).toContain("pipelineId=pipe-env-1");
    expect(emitted).toContain("stage=review");
    expect(emitted).toContain("stageStartTime=111");
    expect(emitted).toContain("code=test_code");
    expect(emitted).toContain("ownerStage=review");
    expect(emitted).toContain("location=");
    expect(emitted!.length).toBeLessThan(1200);
    expect(emitted).toContain("x".repeat(500));
    expect(emitted).not.toContain("x".repeat(501));
  });

  it("with a session: meta.lastFeedback is written and hasFeedbackForVisit turns true", async () => {
    const config = makeTestConfig();
    await initAuditLog(config);
    const { session, meta } = makeSession();
    meta.currentStage = "fix";
    meta.stageStartTime = 222;
    await emitFeedback({ envelope: completeEnvelope({ code: "c1" }), meta, session });
    expect(meta.lastFeedback).toBeDefined();
    expect(meta.lastFeedback!.code).toBe("c1");
    expect(meta.lastFeedback!.stage).toBe("fix");
    expect(meta.lastFeedback!.stageStartTime).toBe(222);
    expect(hasFeedbackForVisit(meta)).toBe(true);
  });

  it("WITHOUT a session: feedback_marker_skipped is audited and hasFeedbackForVisit stays false", async () => {
    const config = makeTestConfig();
    await initAuditLog(config);
    const meta = makeTestMeta({ pipelineId: "pipe-env-2", currentStage: "review", stageStartTime: 333 });
    await emitFeedback({ envelope: completeEnvelope({ code: "c2" }), meta });
    const lines = await readAuditLines(config.projectRoot, "pipe-env-2");
    expect(lines.some((l) => l.includes("feedback_marker_skipped") && l.includes("code=c2"))).toBe(true);
    expect(hasFeedbackForVisit(meta)).toBe(false);
  });

  it("an incomplete envelope audits feedback_incomplete FIRST and still emits", async () => {
    const config = makeTestConfig();
    await initAuditLog(config);
    const { session, meta } = makeSession();
    meta.pipelineId = "pipe-env-3";
    await emitFeedback({
      envelope: completeEnvelope({ fixTarget: "", actual: "observed" }),
      meta,
      session,
    });
    const lines = await readAuditLines(config.projectRoot, "pipe-env-3");
    const incompleteIdx = lines.findIndex((l) => l.includes("feedback_incomplete"));
    const emittedIdx = lines.findIndex((l) => l.includes("feedback_emitted"));
    expect(incompleteIdx).toBeGreaterThanOrEqual(0);
    expect(emittedIdx).toBeGreaterThan(incompleteIdx);
  });

  it("markers of different stageStartTime never cross-match", async () => {
    const config = makeTestConfig();
    await initAuditLog(config);
    const { session, meta } = makeSession();
    meta.stageStartTime = 444;
    await emitFeedback({ envelope: completeEnvelope({ code: "c3" }), meta, session });
    expect(hasFeedbackForVisit(meta)).toBe(true);
    // A new visit (routing/resume rebases the clock) invalidates the marker.
    meta.stageStartTime = 555;
    expect(hasFeedbackForVisit(meta)).toBe(false);
  });
});
