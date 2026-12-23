/**
 * 262 (Q2-A → Q2-B): the confirm-gate "Approve & Complete" path consumes the
 * completion gate ④ failure (`fix_commit_unproven`) and routes review → fix
 * (entry: "confirm_approve") instead of dead-ending pending. Since Phase 2 the
 * redirect is performed by the `autoAdvanceAfterVerify` sink; the built-in
 * `routeConfirmReject` guards are reused, so a refused route stays pending with
 * zero routing side effects.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { maybeHandleConfirmGate } from "../../core/stage-advancer";
import { __setSafeWriteAuditLogOverride, initAuditLog } from "../../utils/auditLog";
import {
  makeTestConfig,
  makeTestMeta,
  createMockCtx,
  seedCompletionEvidence,
  auditLogFileFor,
} from "../helpers";
import type { PipelineConfig, SessionMeta } from "../../types";

interface AuditRow {
  event: string;
  message?: Record<string, string | boolean>;
}
let audits: AuditRow[] = [];
let roots: string[] = [];

beforeEach(() => {
  audits = [];
  roots = [];
  __setSafeWriteAuditLogOverride(async (event, message) => {
    audits.push({ event, ...(message !== undefined ? { message } : {}) });
  });
});

afterEach(async () => {
  __setSafeWriteAuditLogOverride(null);
  while (roots.length > 0) {
    await fs.rm(roots.pop()!, { recursive: true, force: true });
  }
});

function reviewConfirmConfig(root: string): PipelineConfig {
  const base = makeTestConfig({ projectRoot: root });
  const reviewStage = {
    ...base.stages.review,
    allowedWritePaths: ["docs/"],
    confirm: { mode: "manual" as const },
  };
  return { ...base, stages: { ...base.stages, review: reviewStage as typeof base.stages.review } };
}

async function makeGateBlockedReview(): Promise<{
  root: string;
  config: PipelineConfig;
  meta: SessionMeta;
  ctx: ReturnType<typeof createMockCtx>;
}> {
  const root = await fs.mkdtemp(path.join(tmpdir(), "pi-262-confirm-redirect-"));
  roots.push(root);
  const config = reviewConfirmConfig(root);
  await initAuditLog(config);
  const meta = makeTestMeta({
    currentStage: "review",
    pipelineId: "pipe-262-confirm-redirect",
    requirementDoc: "docs/design/262_Feat.md",
    stageStartTime: Date.now(),
    stageVisitOrder: ["plan", "review", "fix"],
  });
  // The harness seeds a fix summary with NO commit ids ⇒ evidence ④ fires.
  await seedCompletionEvidence(config, meta);
  const ctx = createMockCtx(meta, { selectReturn: "Approve & Complete" });
  return { root, config, meta, ctx };
}

const UI = { notify: () => {}, transition: () => {} };

describe("262 Phase 1: confirm_approve consumes the completion gate ④ redirect", () => {
  it("④ blocked + Approve routes review → fix with entry=confirm_approve and reports routed", async () => {
    const { config, meta, ctx } = await makeGateBlockedReview();

    const result = await maybeHandleConfirmGate(config, ctx, meta, UI, { mode: "manual" });

    expect(result).toEqual({ result: "handled", action: "routed", toStage: "fix" });
    const persisted = ctx.session.getMeta() as SessionMeta;
    expect(persisted.currentStage).toBe("fix");
    expect(persisted.previousStage).toBe("review");
    const rows = audits.filter(
      (r) => r.event === "completion_gate_fix_redirect" && r.message?.entry === "confirm_approve",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.message?.code).toBe("fix_commit_unproven");
  });

  it("a refused route (recheck barrier) stays pending with zero routing side effects", async () => {
    const { root, config, meta, ctx } = await makeGateBlockedReview();
    meta.designReviewRecheck = {
      pipelineId: meta.pipelineId,
      planDoc: "docs/design/262_Feat_Plan.md",
    };

    const result = await maybeHandleConfirmGate(config, ctx, meta, UI, { mode: "manual" });

    expect(result).toEqual({ result: "handled", action: "pending" });
    const persisted = ctx.session.getMeta() as SessionMeta;
    expect(persisted.currentStage).toBe("review");
    const content = await fs.readFile(auditLogFileFor(path.join(root, ".pi", "audit")), "utf-8");
    expect(content).toContain("design_review_recheck_forward_release_blocked");
  });
});
