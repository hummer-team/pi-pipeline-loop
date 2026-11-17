import { describe, it, expect, beforeAll, beforeEach, afterEach } from "bun:test";
import { recordViolation, checkViolationBreaker } from "../../core/violation-tracker";
import { makeTestConfig, makeTestMeta } from "../helpers";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { initAuditLog, getDateAuditFileName, __resetAuditDirPath } from "../../utils/auditLog";
import type { SessionMeta, ViolationItem } from "../../types";
import { auditLogFileFor } from "../helpers";

const TMP = join(tmpdir(), "pi-violation-tracker-test-" + Date.now());

function createCtx(meta: SessionMeta) {
  const updates: SessionMeta[] = [];
  return {
    session: {
      getMeta: () => meta,
      updateMeta: (patch: Partial<SessionMeta>) => {
        const merged = { ...meta, ...patch };
        updates.push(merged);
        Object.assign(meta, merged);
        return merged;
      },
    },
    ui: {
      notify: (_msg: string) => {},
      select: async (_msg: string, _opts: string[]) => undefined,
    },
    updates,
  };
}

function makeViolation(type: ViolationItem["type"] = "write_protected"): Omit<ViolationItem, "timestamp"> {
  return { type, tool: "write", detail: `Test ${type} violation detail.` };
}

/**
 * 235 D6: three `read_only_path` rejections — the write-domain bucket that
 * reaches DEFAULT_MAX_VIOLATIONS. The bucket is what matters (the pre-235
 * fixture spread its items across read_only_path and legacy, which never
 * reached the limit).
 */
function threeReadOnlyRejections(): ViolationItem[] {
  return [
    { type: "write_protected", tool: "write", detail: "d1", timestamp: Date.now(), guardSource: "read_only_path" },
    { type: "write_protected", tool: "edit", detail: "d2", timestamp: Date.now(), guardSource: "read_only_path" },
    { type: "write_protected", tool: "write", detail: "d3", timestamp: Date.now(), guardSource: "read_only_path" },
  ];
}

beforeAll(async () => {
  await mkdir(TMP, { recursive: true });
  await initAuditLog(makeTestConfig({ projectRoot: TMP }));
});

afterEach(() => {
  __resetAuditDirPath();
});

describe("recordViolation", () => {
  it("appends violation item to meta.violations", async () => {
    const config = makeTestConfig();
    const meta = makeTestMeta();
    const ctx = createCtx(meta);

    const item: ViolationItem = { ...makeViolation("write_protected"), timestamp: Date.now() };
    await recordViolation(ctx as any, meta, item);

    expect(meta.violations).toBeDefined();
    expect(meta.violations!.length).toBe(1);
    expect(meta.violations![0].type).toBe("write_protected");
    expect(meta.violations![0].tool).toBe("write");
  });

  it("appends multiple violations cumulatively", async () => {
    const config = makeTestConfig();
    const meta = makeTestMeta();
    const ctx = createCtx(meta);

    await recordViolation(ctx as any, meta, { ...makeViolation("write_protected"), timestamp: Date.now() });
    await recordViolation(ctx as any, meta, { ...makeViolation("bash_destructive"), timestamp: Date.now() });
    await recordViolation(ctx as any, meta, { ...makeViolation("write_protected"), timestamp: Date.now() });

    expect(meta.violations!.length).toBe(3);
    expect(meta.violations!.map(v => v.type)).toEqual(["write_protected", "bash_destructive", "write_protected"]);
  });

  it("handles undefined initial violations array", async () => {
    const config = makeTestConfig();
    const meta = makeTestMeta({ violations: undefined });
    const ctx = createCtx(meta);

    await recordViolation(ctx as any, meta, { ...makeViolation(), timestamp: Date.now() });

    expect(meta.violations!.length).toBe(1);
  });

  it("writes pipeline_violation audit entry with correct fields", async () => {
    const config = makeTestConfig({ projectRoot: TMP });
    const meta = makeTestMeta();
    const ctx = createCtx(meta);

    // Re-init audit log for this specific projectRoot
    await initAuditLog(config);

    const item: ViolationItem = {
      type: "bash_destructive",
      tool: "bash",
      detail: "Bash command not allowed.",
      timestamp: Date.now(),
    };
    await recordViolation(ctx as any, meta, item);

    const logPath = auditLogFileFor(join(TMP, ".pi", "audit"));
    const logContent = await readFile(logPath, "utf-8");
    expect(logContent).toContain("pipeline_violation");
    expect(logContent).toContain("bash_destructive");
    expect(logContent).toContain("Bash command not allowed.");
    expect(logContent).toContain("count=1");
  });
});

describe("checkViolationBreaker", () => {
  it("does NOT freeze when violations count < DEFAULT_MAX_VIOLATIONS", async () => {
    const config = makeTestConfig();
    const meta = makeTestMeta({ violations: [
      { type: "write_protected", tool: "write", detail: "d1", timestamp: Date.now() },
      { type: "bash_destructive", tool: "bash", detail: "d2", timestamp: Date.now() },
    ]});
    const ctx = createCtx(meta);

    await checkViolationBreaker(ctx as any, meta, config);

    // Should not freeze (only 2 violations, threshold is 3)
    expect(meta.flowState).not.toBe("blocked");
    expect(meta.blockedReason).not.toBe("violation_overflow");
  });

  it("freezes with violation_overflow when violations count >= DEFAULT_MAX_VIOLATIONS", async () => {
    // 235 D6: the write-domain buckets notify by default, so the freeze is
    // requested explicitly — the capability itself keeps full coverage.
    const config = makeTestConfig({
      protect: { gitignore: true, paths: [], allow: [], blockedWriteBreaker: "freeze" },
    });
    const meta = makeTestMeta({ violations: threeReadOnlyRejections() });
    const ctx = createCtx(meta);

    await checkViolationBreaker(ctx as any, meta, config);

    expect(meta.flowState).toBe("blocked");
    expect(meta.blockedReason).toBe("violation_overflow");
  });

  it("does NOT freeze the same three write-domain rejections under the default config", async () => {
    // 235 D6: no explicit breaker ⇒ notify, not freeze.
    const config = makeTestConfig();
    const meta = makeTestMeta({ violations: threeReadOnlyRejections() });
    const ctx = createCtx(meta);

    await checkViolationBreaker(ctx as any, meta, config);

    expect(meta.flowState).not.toBe("blocked");
    expect(meta.blockedReason).not.toBe("violation_overflow");
  });

  it("is idempotent — second call does not re-freeze or re-audit", async () => {
    // 235 D6: freeze coverage is kept by requesting "freeze" explicitly.
    const config = makeTestConfig({
      protect: { gitignore: true, paths: [], allow: [], blockedWriteBreaker: "freeze" },
    });
    const meta = makeTestMeta({ violations: threeReadOnlyRejections() });
    const ctx = createCtx(meta);

    await checkViolationBreaker(ctx as any, meta, config);
    const updatesAfterFirst = ctx.updates.length;

    await checkViolationBreaker(ctx as any, meta, config);
    // freezeAndPrompt is idempotent: no additional state transitions
    expect(ctx.updates.length).toBe(updatesAfterFirst);
    expect(meta.flowState).toBe("blocked");
  });

  it("does NOT freeze when violations is undefined (no violations yet)", async () => {
    const config = makeTestConfig();
    const meta = makeTestMeta({ violations: undefined });
    const ctx = createCtx(meta);

    await checkViolationBreaker(ctx as any, meta, config);

    expect(meta.flowState).not.toBe("blocked");
  });
});

describe("violations lifecycle — cleared on transition", () => {
  it("resume clears violations (flow-state executeDecision)", async () => {
    const { executeDecision } = await import("../../core/flow-state");
    const config = makeTestConfig();
    const meta = makeTestMeta({
      flowState: "blocked",
      blockedReason: "violation_overflow",
      violations: [
        { type: "write_protected", tool: "write", detail: "d1", timestamp: Date.now() },
        { type: "bash_destructive", tool: "bash", detail: "d2", timestamp: Date.now() },
        { type: "write_protected", tool: "edit", detail: "d3", timestamp: Date.now() },
      ],
    });
    const ctx = createCtx(meta);

    await initAuditLog(config);
    await executeDecision(ctx as any, meta, "resume", config);

    expect(meta.flowState).toBe("running");
    expect(meta.violations).toEqual([]);
  });

  it("skip clears violations (flow-state executeDecision)", async () => {
    const { executeDecision } = await import("../../core/flow-state");
    const config = makeTestConfig();
    const meta = makeTestMeta({
      currentStage: "clarify",
      flowState: "blocked",
      blockedReason: "violation_overflow",
      violations: [
        { type: "write_protected", tool: "write", detail: "d1", timestamp: Date.now() },
        { type: "bash_destructive", tool: "bash", detail: "d2", timestamp: Date.now() },
        { type: "write_protected", tool: "edit", detail: "d3", timestamp: Date.now() },
      ],
    });
    const ctx = createCtx(meta);

    await initAuditLog(config);
    await executeDecision(ctx as any, meta, "skip", config);

    expect(meta.flowState).toBe("running");
    expect(meta.violations).toEqual([]);
    expect(meta.currentStage).toBe("plan"); // skipped clarify → plan
  });

  it("rollback clears violations (flow-state executeDecision)", async () => {
    const { executeDecision } = await import("../../core/flow-state");
    const config = makeTestConfig();
    const meta = makeTestMeta({
      currentStage: "develop",
      previousStage: "plan",
      flowState: "blocked",
      blockedReason: "violation_overflow",
      violations: [
        { type: "write_protected", tool: "write", detail: "d1", timestamp: Date.now() },
        { type: "bash_destructive", tool: "bash", detail: "d2", timestamp: Date.now() },
        { type: "write_protected", tool: "edit", detail: "d3", timestamp: Date.now() },
      ],
    });
    const ctx = createCtx(meta);

    await initAuditLog(config);
    await executeDecision(ctx as any, meta, "rollback", config);

    expect(meta.flowState).toBe("running");
    expect(meta.violations).toEqual([]);
    expect(meta.currentStage).toBe("plan"); // rolled back to plan
  });

  it("restart clears violations (flow-state executeDecision)", async () => {
    const { executeDecision } = await import("../../core/flow-state");
    const config = makeTestConfig();
    const meta = makeTestMeta({
      flowState: "blocked",
      blockedReason: "violation_overflow",
      violations: [
        { type: "write_protected", tool: "write", detail: "d1", timestamp: Date.now() },
        { type: "bash_destructive", tool: "bash", detail: "d2", timestamp: Date.now() },
        { type: "write_protected", tool: "edit", detail: "d3", timestamp: Date.now() },
      ],
    });
    const ctx = createCtx(meta);

    await initAuditLog(config);
    await executeDecision(ctx as any, meta, "restart", config);

    expect(meta.flowState).toBe("running");
    expect(meta.currentStage).toBe("clarify");
    expect(meta.violations).toEqual([]);
  });

  it("stage_advance clears violations (stage-advancer updateMeta)", async () => {
    const { applyVerifyPass } = await import("../../core/verify-advance");
    const config = makeTestConfig();
    const meta = makeTestMeta({
      currentStage: "clarify",
      violations: [
        { type: "write_protected", tool: "write", detail: "d1", timestamp: Date.now() },
      ],
    });
    const ctx = createCtx(meta);
    const pipelineUI = { notify: () => {}, setStatus: () => {}, transition: () => {}, clearStage: () => {} };

    await applyVerifyPass(
      ctx as any,
      meta,
      "clarify",
      "plan",
      { ruleMissing: [], verifyResult: { structured: { passed: true }, overallPassed: true } },
      { method: "rule", handleTerminal: false, returnResult: false, ui: pipelineUI as any },
    );

    expect(meta.violations).toEqual([]);
    expect(meta.currentStage).toBe("plan");
  });
});
