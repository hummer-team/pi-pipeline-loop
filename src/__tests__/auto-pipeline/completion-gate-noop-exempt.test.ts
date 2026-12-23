/**
 * 262 Phase 1 (Q1=A): completion gate evidence ④ honors a compliant
 * `**no-op**` fix declaration through the SAME single source as the fix exit
 * (`readNoOpDeclaration` + `NO_OP_REASON_MIN`), auditing
 * `completion_gate_noop_exempt`; non-compliant or absent declarations keep the
 * strict commit-id path (fail-visible).
 */
import { describe, it, expect, afterEach } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { evaluateCompletionGate } from "../../core/auto-pipeline/completion-gate";
import { __setSafeWriteAuditLogOverride } from "../../utils/auditLog";
import { makeTestConfig, makeTestMeta, seedReviewPassEvidence } from "../helpers";
import type { PipelineConfig, SessionMeta } from "../../types";

const START = 1_700_000_000_000;
let seq = 0;
const roots: string[] = [];

interface AuditRow {
  event: string;
  message?: Record<string, string | boolean>;
}
let audits: AuditRow[] = [];

afterEach(async () => {
  __setSafeWriteAuditLogOverride(null);
  audits = [];
  while (roots.length > 0) {
    await rm(roots.pop()!, { recursive: true, force: true });
  }
});

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

interface Env {
  config: PipelineConfig;
  meta: SessionMeta;
  session: {
    getMeta: () => SessionMeta;
    updateMeta: (patch: Partial<SessionMeta>) => SessionMeta;
  };
}

async function makeFixGateEnv(
  summaryBody: string | null,
  opts?: { unreadable?: boolean },
): Promise<Env> {
  const root = join(tmpdir(), `pi-262-gate-noop-${Date.now()}-${++seq}`);
  roots.push(root);
  await mkdir(join(root, "docs", "design"), { recursive: true });
  await mkdir(join(root, ".pi", "audit"), { recursive: true });
  const config = makeTestConfig({ projectRoot: root });
  const meta = makeTestMeta({
    currentStage: "review",
    pipelineId: `pipe-262-noop-${seq}`,
    requirementDoc: "docs/design/262_Feat.md",
    stageStartTime: START,
    pipelineStartedAt: START - 60_000,
    stageVisitOrder: ["plan", "review", "fix"],
    summaries: {},
  });
  await seedReviewPassEvidence(config, meta);

  const reviewContent = "---\n{}\n---\n# review\n";
  const reviewPath = join(root, "docs", "design", "review_summary.md");
  await writeFile(reviewPath, reviewContent, "utf-8");
  meta.summaries = { review: { path: reviewPath, hash: sha256(reviewContent), status: "valid" } };

  const fixPath = join(root, "docs", "design", "fix_summary.md");
  if (opts?.unreadable) {
    // Path recorded but the file does not exist — ④ must stay fail-visible.
    meta.summaries.fix = { path: fixPath, hash: "deadbeef", status: "valid" };
  } else {
    const body = summaryBody ?? "";
    await writeFile(fixPath, body, "utf-8");
    meta.summaries.fix = { path: fixPath, hash: sha256(body), status: "valid" };
  }
  meta.stageStats = { fix: { durationMs: 1, verifyAttempts: 0, confirmRejections: 0, startedAt: START } };

  const session = {
    getMeta: () => meta,
    updateMeta: (patch: Partial<SessionMeta>) => {
      Object.assign(meta, patch);
      return meta;
    },
  };
  return { config, meta, session };
}

describe("262 Phase 1: evidence ④ no-op exemption", () => {
  it("a compliant no-op (reason ≥ 10) without ids passes and audits completion_gate_noop_exempt", async () => {
    audits = [];
    __setSafeWriteAuditLogOverride(async (event, message) => {
      audits.push({ event, ...(message !== undefined ? { message } : {}) });
    });
    const env = await makeFixGateEnv(
      "---\n{}\n---\n# fix\n**no-op**: checked the call sites; no code change was required\n",
    );

    const result = await evaluateCompletionGate({
      config: env.config,
      meta: env.meta,
      session: env.session,
    });

    expect(result.ok).toBe(true);
    const row = audits.find((r) => r.event === "completion_gate_noop_exempt");
    expect(row).toBeDefined();
    expect(row?.message?.pipelineId).toBe(env.meta.pipelineId);
    expect(row?.message?.stage).toBe("fix");
    expect(row?.message?.summaryPath).toBe(env.meta.summaries?.fix?.path);
  });

  it("a reason shorter than 10 characters still fails with fix_commit_unproven", async () => {
    audits = [];
    __setSafeWriteAuditLogOverride(async (event, message) => {
      audits.push({ event, ...(message !== undefined ? { message } : {}) });
    });
    const env = await makeFixGateEnv("---\n{}\n---\n# fix\n**no-op**: too short\n");

    const result = await evaluateCompletionGate({
      config: env.config,
      meta: env.meta,
      session: env.session,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.code).toBe("fix_commit_unproven");
    expect(audits.some((r) => r.event === "completion_gate_noop_exempt")).toBe(false);
  });

  it("no declaration and no ids fails; an unreadable summary also fails", async () => {
    const noDecl = await makeFixGateEnv("---\n{}\n---\n# fix\nno declaration here\n");
    const noDeclResult = await evaluateCompletionGate({
      config: noDecl.config,
      meta: noDecl.meta,
      session: noDecl.session,
    });
    expect(noDeclResult.ok).toBe(false);
    if (!noDeclResult.ok) expect(noDeclResult.failure.code).toBe("fix_commit_unproven");

    const unreadable = await makeFixGateEnv(null, { unreadable: true });
    const unreadableResult = await evaluateCompletionGate({
      config: unreadable.config,
      meta: unreadable.meta,
      session: unreadable.session,
    });
    expect(unreadableResult.ok).toBe(false);
    if (!unreadableResult.ok) expect(unreadableResult.failure.code).toBe("fix_commit_unproven");
  });

  it("a compliant no-op coexisting with commit ids exempts (aligned with the fix exit single source)", async () => {
    audits = [];
    __setSafeWriteAuditLogOverride(async (event, message) => {
      audits.push({ event, ...(message !== undefined ? { message } : {}) });
    });
    const env = await makeFixGateEnv(
      '---\n{"commit_ids": ["abc1234"]}\n---\n# fix\n**no-op**: no source file changed; docs directory is gitignored\n',
    );

    // No execFn: the exempt path never reaches git reconciliation.
    const result = await evaluateCompletionGate({
      config: env.config,
      meta: env.meta,
      session: env.session,
    });

    expect(result.ok).toBe(true);
    expect(audits.filter((r) => r.event === "completion_gate_noop_exempt")).toHaveLength(1);
  });
});
