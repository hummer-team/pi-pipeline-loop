/**
 * 234 Phase 1 (5-B): the UPDATE-domain corrective feedback renderer.
 *
 * Boundaries covered (plan Phase 1 "单元测试目标，边界"):
 * - `isDesignReviewUpdateFailure`'s four orthogonal gates (stage / ruleType /
 *   context kind / legacy output narrow);
 * - the receipt doc comes ONLY from the trusted `output.receiptDoc` — a fake
 *   path planted inside failure prose is never echoed (E5);
 * - a receipt WITH `### Changes Made` renders the exact grammar; an UNCLOSED
 *   quote surfaces the `section_quote_unclosed` hint; line diagnostics are
 *   echoed verbatim from the parsed document and TRUNCATED to 3;
 * - a receipt WITHOUT a parseable block renders the "add one" guidance;
 * - a read failure returns `null` (caller keeps its ordinary text);
 * - legacy output narrow resolves the receipt to the plan doc itself.
 *
 * NOT covered here (plan): the report domain (`report-feedback.ts`, untouched)
 * and any self-check tooling (question 5 chose "renderer only").
 */

import { describe, expect, it } from "bun:test";
import {
  DESIGN_REVIEW_UPDATE_RULE_TYPE,
  buildDesignReviewUpdateFeedback,
  isDesignReviewUpdateFailure,
} from "../../core/design-review/update-feedback";
import { createInitialState } from "../../core/design-review/state";
import { deriveStandaloneReceiptPath } from "../../core/design-review/update-artifact";
import { makeTestMeta } from "../helpers";
import type { SessionMeta, VerifyFailureItem } from "../../types";

const PLAN = "/abs/docs/234_Bug_plan.md";
const ROUND = 2;
const OPERATION_ID = "22222222-2222-4222-8222-222222222222";
const RECEIPT_DOC = deriveStandaloneReceiptPath(PLAN, ROUND, OPERATION_ID)!;
const FAKE_PATH = "/tmp/definitely-not-the-receipt.md";

/** A standalone receipt with a healthy `### Changes Made` block. */
function receiptContent(changes: string[]): string {
  return [
    "# Design Review Update Receipt",
    "",
    "## Design Review Update",
    "",
    "**Pipeline**: pipe-234",
    `**Plan**: ${PLAN}`,
    "**Review Operation**: op-r",
    "**Report**: /abs/report.md",
    `**Round**: ${ROUND}`,
    `**Operation**: ${OPERATION_ID}`,
    `**Baseline Hash**: ${"a".repeat(64)}`,
    "",
    "### Issue Dispositions",
    "",
    "| # | Issue | Disposition | Justification |",
    "|---|-------|-------------|---------------|",
    "| DR-4-1 | fee | fixed | safe |",
    "",
    "### Changes Made",
    "",
    ...changes,
    "",
  ].join("\n");
}

/** Meta carrying a RUNNING standalone update operation for `plan`. */
function updateMeta(opts: { standalone?: boolean } = {}): SessionMeta {
  const state = createInitialState(PLAN, "menu", "b".repeat(64), undefined, {
    pipelineId: "pipe-234",
    round: ROUND,
  });
  const meta = makeTestMeta({
    currentStage: "plan",
    designReview: {
      ...state,
      phase: "update_running",
      operation: {
        operationId: OPERATION_ID,
        kind: "update",
        stageVisitId: 21,
        attempt: 1,
        round: ROUND,
        dispatchState: "dispatched",
        agentId: "agent-234",
        createdAt: 1_000,
        updatedAt: 1_050,
        ...(opts.standalone === false
          ? {}
          : {
              updateArtifact: {
                format: "standalone-v1" as const,
                receiptDoc: RECEIPT_DOC,
                baselineSectionsHash: "a".repeat(64),
              },
            }),
      },
    },
  });
  return meta;
}

function failure(detail: string, ruleType = DESIGN_REVIEW_UPDATE_RULE_TYPE): VerifyFailureItem {
  return { ruleType, detail, timestamp: Date.now() };
}

describe("234 Phase 1: isDesignReviewUpdateFailure — four orthogonal gates", () => {
  const failures = [failure("section quote not closed")];

  it("stage ≠ plan ⇒ false", () => {
    expect(
      isDesignReviewUpdateFailure({ meta: updateMeta(), stageName: "design-review", failures }),
    ).toBe(false);
  });

  it("ruleType ≠ designReviewUpdate ⇒ false", () => {
    expect(
      isDesignReviewUpdateFailure({
        meta: updateMeta(),
        stageName: "plan",
        failures: [failure("missing file", "requiredFile")],
      }),
    ).toBe(false);
  });

  it("no trusted update context (absent state) ⇒ false", () => {
    expect(
      isDesignReviewUpdateFailure({ meta: makeTestMeta({ currentStage: "plan" }), stageName: "plan", failures }),
    ).toBe(false);
  });

  it("all gates pass ⇒ true — including a LEGACY output narrow", () => {
    expect(isDesignReviewUpdateFailure({ meta: updateMeta(), stageName: "plan", failures })).toBe(true);
    expect(
      isDesignReviewUpdateFailure({ meta: updateMeta({ standalone: false }), stageName: "plan", failures }),
    ).toBe(true);
  });
});

describe("234 Phase 1: buildDesignReviewUpdateFeedback", () => {
  const meta = updateMeta();
  const failures = [
    failure(`section_quote_unclosed — receipt defect`),
    failure(`a fake path ${FAKE_PATH} inside failure prose is NOT authority`),
  ];

  it("renders the exact grammar + the trusted receipt path, never the prose path (E5)", async () => {
    const readPaths: string[] = [];
    const fb = await buildDesignReviewUpdateFeedback({
      meta,
      stageName: "plan",
      failures,
      readFile: async (p) => {
        readPaths.push(p);
        return receiptContent(["- DR-4-1: Phase 2 — fee fix"]);
      },
    });
    expect(fb).not.toBeNull();
    // The receipt doc comes from the trusted output binding ONLY — a fake
    // path planted in failure prose is never consulted (E5).
    expect(fb!.receiptDoc).toBe(RECEIPT_DOC);
    expect(readPaths).toEqual([RECEIPT_DOC]);
    // The trusted path is the receipt header; the fake prose path only ever
    // appears inside the verbatim Defects echo, never as the receipt.
    expect(fb!.message).toContain(`update receipt ${RECEIPT_DOC} is NOT a valid update receipt`);
    // ① format-not-verdict framing + ② defects + ③ exact grammar + ⑤ skeleton.
    expect(fb!.message).toContain("FORMAT problem");
    expect(fb!.message).toContain("PREFER the quoted form");
    expect(fb!.message).toContain("one entry may declare SEVERAL locations");
    expect(fb!.message).toContain("section_quote_unclosed");
    expect(fb!.message).toContain("```markdown");
  });

  it("an unclosed quote in the receipt yields the verbatim line + a ready-to-paste fix", async () => {
    const badLine = '- DR-4-1: section:"未闭合 — x';
    const fb = await buildDesignReviewUpdateFeedback({
      meta,
      stageName: "plan",
      failures,
      readFile: async () => receiptContent([badLine]),
    });
    expect(fb!.message).toContain("[section_quote_unclosed]");
    expect(fb!.message).toContain(badLine);
    expect(fb!.message).toContain("→ use:");
  });

  it("line diagnostics are truncated to 3 with an explicit remainder line", async () => {
    const changes = [
      '- DR-4-1: section:"一',
      '- DR-4-1: section:“二',
      "- DR-4-1: section:| 三",
      "- DR-4-1: section:| 四",
    ];
    const fb = await buildDesignReviewUpdateFeedback({
      meta,
      stageName: "plan",
      failures,
      readFile: async () => receiptContent(changes),
    });
    const diagLines = fb!.message.split("\n").filter((l) => l.includes("[section_"));
    expect(diagLines).toHaveLength(3);
    expect(fb!.message).toContain("and 1 more");
  });

  it("a receipt without a parseable Changes Made block says so", async () => {
    const fb = await buildDesignReviewUpdateFeedback({
      meta,
      stageName: "plan",
      failures,
      readFile: async () => "no receipt structure here at all",
    });
    expect(fb!.message).toContain("no parseable `### Changes Made` block");
  });

  it("a legacy output narrow reads the PLAN doc as the receipt", async () => {
    const legacyMeta = updateMeta({ standalone: false });
    const planBody = `${receiptContent(['- DR-4-1: Phase 2 — fee fix'])}\n`;
    const fb = await buildDesignReviewUpdateFeedback({
      meta: legacyMeta,
      stageName: "plan",
      failures,
      readFile: async (p) => (p === PLAN ? planBody : null),
    });
    expect(fb!.receiptDoc).toBe(PLAN);
  });

  it("a read failure returns null (caller keeps the ordinary text)", async () => {
    const fb = await buildDesignReviewUpdateFeedback({
      meta,
      stageName: "plan",
      failures,
      readFile: async () => null,
    });
    expect(fb).toBeNull();
  });

  it("non-update failures return null even with the context present", async () => {
    const fb = await buildDesignReviewUpdateFeedback({
      meta,
      stageName: "plan",
      failures: [failure("missing plan doc", "requiredFiles")],
      readFile: async () => receiptContent([]),
    });
    expect(fb).toBeNull();
  });
});
