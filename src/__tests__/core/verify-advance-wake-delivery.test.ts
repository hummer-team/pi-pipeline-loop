/**
 * 232 Phase 2 (D1): `verify_fail_wake` delivery honesty in `applyVerifyFail`.
 *
 * The wake is now awaited through the shared `deliverOwnerMessage` verdict:
 * - a resolving (or sync-void) send ⇒ audit `verify_fail_wake`;
 * - a rejecting send ⇒ audit `verify_fail_wake_failed` carrying the host's
 *   original error — instead of an unhandled promise rejection that crashed
 *   the TUI.
 *
 * Kept out of `verify-advance.test.ts` on purpose (1500+ lines); this file
 * only pins the two audit events and the await semantics.
 */
import { describe, it, expect, beforeAll } from "bun:test";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { applyVerifyFail } from "../../core/verify-advance";
import { initAuditLog } from "../../utils/auditLog";
import { makeTestConfig, makeTestMeta, auditLogFileFor } from "../helpers";
import type { PipelineConfig, PipelineStage, SessionMeta } from "../../types";

const TMP = join(tmpdir(), "pi-232-verify-wake-" + Date.now());

const FORMAT_FAILURE = {
  structuredResult: {
    failures: [{ ruleType: "fileContentPattern", detail: "pattern not matched" }],
  },
  ruleMissing: [],
  verifyResult: null,
};

function createCtx(meta: SessionMeta, pi: unknown) {
  const notifications: string[] = [];
  const config = makeTestConfig({ maxVerifyAttempts: 5 });
  return {
    session: {
      getMeta: () => meta,
      updateMeta: (m: Partial<SessionMeta>) => {
        const merged = { ...meta, ...m } as SessionMeta;
        Object.assign(meta, merged);
        return merged;
      },
    },
    ui: { notify: (msg: string) => notifications.push(msg) },
    pi,
    config,
    notifications,
  };
}

async function readAudit(pipelineId: string): Promise<string> {
  try {
    return await readFile(auditLogFileFor(join(TMP, ".pi", "audit"), pipelineId), "utf-8");
  } catch {
    return "";
  }
}

beforeAll(async () => {
  await mkdir(TMP, { recursive: true });
  await initAuditLog(makeTestConfig({ projectRoot: TMP }));
});

describe("232 D1: verify_fail_wake delivery verdict", () => {
  it("a resolving send ⇒ verify_fail_wake (awaited, no unhandled rejection)", async () => {
    const meta = makeTestMeta({
      pipelineId: "pipe-wake-ok",
      currentStage: "develop",
      verifyAttempts: 0,
      violations: [],
    });
    const ctx = createCtx(meta, {
      sendUserMessage: () => Promise.resolve(),
    });

    await applyVerifyFail(
      ctx as never,
      meta,
      "develop" as PipelineStage,
      FORMAT_FAILURE as never,
      "rule",
      undefined,
      ctx.config as PipelineConfig,
    );

    const audit = await readAudit("pipe-wake-ok");
    expect(audit).toContain("verify_fail_wake ");
    expect(audit).not.toContain("verify_fail_wake_failed");
  });

  it("a rejecting send ⇒ verify_fail_wake_failed with the original error", async () => {
    const meta = makeTestMeta({
      pipelineId: "pipe-wake-fail",
      currentStage: "develop",
      verifyAttempts: 0,
      violations: [],
    });
    const ctx = createCtx(meta, {
      sendUserMessage: () =>
        Promise.reject(new Error("Agent is already processing a prompt")),
    });

    await applyVerifyFail(
      ctx as never,
      meta,
      "develop" as PipelineStage,
      FORMAT_FAILURE as never,
      "rule",
      undefined,
      ctx.config as PipelineConfig,
    );

    const audit = await readAudit("pipe-wake-fail");
    expect(audit).toContain("verify_fail_wake_failed");
    expect(audit).toContain("Agent is already processing a prompt");
    expect(audit).not.toContain("verify_fail_wake |");
  });
});
