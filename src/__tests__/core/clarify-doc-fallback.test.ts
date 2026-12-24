/**
 * @module clarify-doc-fallback.test
 * 264 Phase 1: clarify document-state fallback through the REAL agent_settled
 * hook path.
 *
 * Sealed contracts:
 * - incident reproduction (RC1): a confirmed requirement document + a human
 *   wake last-user-message lets the owner settle fall through to verify and
 *   advance to `plan` (no `agent_settled_non_pipeline_turn`);
 * - double-key one-shot guard: a failing verify runs ONCE per stage visit +
 *   document hash; the next settle restores `non_pipeline_turn`; a document
 *   hash change or a new stage visit re-arms;
 * - narrow gate: fresh / await-answer / full-und? documents, autoJob meta,
 *   child sessions, unbound requirement docs and unreadable docs never
 *   trigger (the pre-existing non-pipeline behaviour stays byte-identical).
 */
import { describe, it, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { readFile, rm } from "node:fs/promises";
import { createAgentSettled } from "../../core/agent-settled";
import { maybeTriggerClarifyDocFallback } from "../../core/clarify-doc-fallback";
import { makeTestConfig, makeTestMeta, createMockCtx, auditLogFileFor } from "../helpers";
import { initAuditLog, __resetAuditRoutingState } from "../../utils/auditLog";
import type { PipelineConfig, SessionMeta } from "../../types";

const SRC_ROOT = path.resolve(__dirname, "..", "..", "..");
const DOC = "docs/design/264_Feat.md";
const PID = "pipe-264-fallback";
const STAGE_START = 1760000000000;

/** The human-track terminal wake literal (matches the incident's last user message). */
const HUMAN_WAKE =
  `Subagent "agent-264" (stage: clarify) has reached terminal state. ` +
  `The current stage has not been closed yet. Pipeline: ${PID} ` +
  `Please review and take appropriate action.`;

/** Confirmed document satisfying the deployed clarify verify.md template rules. */
const CONFIRMED_DOC = [
  "# 第 1 轮澄清",
  "- 方案 A：foo",
  "- 答：方案 A",
  "",
  "full-und? 理解确认：是",
  "",
  "## 模型确认",
  "- confirmed",
].join("\n");

const FRESH_DOC = "# 264_Feat\nNo clarification rounds yet\n";

/** Latest round has no answer marker → await-answer. */
const AWAIT_ANSWER_DOC = "# 第 1 轮澄清\n- 方案 A：foo\n";

/** Answer present, no confirmation marker → full-und?. */
const FULL_UND_DOC = "# 第 1 轮澄清\n- 方案 A：foo\n- 答：方案 A\n";

/**
 * The deployed template verify.md plus an extra always-failing group: keeps
 * the runtime anchors (confirmed derivation) while forcing rule verification
 * to fail (retry-storm fixture).
 */
function failingVerifyMd(): string {
  const template = fs.readFileSync(
    path.join(SRC_ROOT, "src", "template", "references", "clarify_spec", "verify.md"),
    "utf8",
  );
  return template.replace(
    "\n---\n",
    [
      "",
      "    - name: always-fail",
      "      ruleMode: and",
      "      rules:",
      "        - type: fileContentPattern",
      '          patterns: ["SDK_NEVER_PRESENT_MARKER_264"]',
      "---",
      "",
    ].join("\n"),
  );
}

interface HarnessOpts {
  doc?: string;
  writeDoc?: boolean;
  verifyMd?: string;
  metaOverrides?: Partial<SessionMeta>;
  message?: string;
  ctxOpts?: Parameters<typeof createMockCtx>[1];
}

async function makeHarness(opts: HarnessOpts = {}) {
  const root = fs.mkdtempSync(path.join(tmpdir(), "pi-264-fallback-"));
  const verifyTarget = path.join(root, ".pi", "references", "clarify_spec", "verify.md");
  fs.mkdirSync(path.dirname(verifyTarget), { recursive: true });
  if (opts.verifyMd !== undefined) {
    fs.writeFileSync(verifyTarget, opts.verifyMd, "utf8");
  } else {
    fs.copyFileSync(
      path.join(SRC_ROOT, "src", "template", "references", "clarify_spec", "verify.md"),
      verifyTarget,
    );
  }
  const docPath = path.join(root, DOC);
  if (opts.writeDoc !== false) {
    fs.mkdirSync(path.dirname(docPath), { recursive: true });
    fs.writeFileSync(docPath, opts.doc ?? CONFIRMED_DOC, "utf8");
  }

  const base = makeTestConfig({ projectRoot: root });
  const config: PipelineConfig = {
    ...base,
    stages: {
      ...base.stages,
      clarify: { ...base.stages.clarify!, verify: { require: true } },
    },
  } as PipelineConfig;
  await initAuditLog(config);

  const meta = makeTestMeta({
    currentStage: "clarify",
    flowState: "running",
    requirementDoc: DOC,
    pipelineId: PID,
    stageStartTime: STAGE_START,
    ...opts.metaOverrides,
  });
  const message = opts.message ?? HUMAN_WAKE;
  const ctx = createMockCtx(meta, opts.ctxOpts);
  (ctx._ctx.sessionManager as { getBranch: () => unknown[] }).getBranch = () => [
    { type: "message", message: { role: "user", content: message } },
  ];

  const auditPath = auditLogFileFor(path.join(root, ".pi", "audit"), PID);
  const readAudit = async (): Promise<string> => readFile(auditPath, "utf-8").catch(() => "");
  const settle = async (): Promise<void> => {
    await createAgentSettled(config).handler(ctx as never);
  };
  const writeDoc = (content: string): void => {
    fs.writeFileSync(docPath, content, "utf8");
  };
  return { root, config, meta, ctx, readAudit, settle, writeDoc };
}

const cleanups: string[] = [];

afterEach(async () => {
  __resetAuditRoutingState();
  while (cleanups.length > 0) {
    const root = cleanups.pop()!;
    await rm(root, { recursive: true, force: true });
  }
});

function track(root: string): string {
  cleanups.push(root);
  return root;
}

describe("264 Phase 1: incident reproduction (confirmed doc + human wake settles through verify)", () => {
  it("falls through to verify and advances clarify → plan without the non-pipeline audit", async () => {
    const h = await makeHarness();
    track(h.root);

    await h.settle();

    const audit = await h.readAudit();
    expect(audit).toContain("clarify_doc_fallback_triggered");
    expect(audit).toContain("auto_verify_pass");
    expect(audit).not.toContain("agent_settled_non_pipeline_turn");
    expect(audit).not.toContain("agent_settled_bare_turn_matched");
    expect(h.meta.currentStage).toBe("plan");
    expect(h.meta.clarifyDocFallback?.stageStartTime).toBe(STAGE_START);
    expect(h.meta.clarifyDocFallback?.docHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("264 Phase 1: double-key one-shot guard (retry-storm protection)", () => {
  it("same visit + same doc hash → guard_active restores non_pipeline_turn and verify runs once", async () => {
    const h = await makeHarness({ verifyMd: failingVerifyMd() });
    track(h.root);

    await h.settle();
    const firstAudit = await h.readAudit();
    expect(firstAudit).toContain("clarify_doc_fallback_triggered");
    expect(firstAudit).not.toContain("agent_settled_non_pipeline_turn");
    expect(h.meta.currentStage).toBe("clarify");
    expect(h.meta.verifyAttempts).toBe(1);
    const stampAt = h.meta.clarifyDocFallback?.at;

    await h.settle();
    const secondAudit = await h.readAudit();
    expect(secondAudit).toContain("agent_settled_non_pipeline_turn");
    expect((secondAudit.match(/clarify_doc_fallback_triggered/g) ?? []).length).toBe(1);
    expect(h.meta.verifyAttempts).toBe(1);
    expect(h.meta.clarifyDocFallback?.at).toBe(stampAt);

    const probe = await maybeTriggerClarifyDocFallback(h.ctx as never, h.config, h.meta);
    expect(probe).toEqual({ triggered: false, reason: "guard_active" });
  });

  it("document content change (new hash) re-arms the fallback", async () => {
    const h = await makeHarness({ verifyMd: failingVerifyMd() });
    track(h.root);

    await h.settle();
    expect(h.meta.verifyAttempts).toBe(1);

    h.writeDoc(`${CONFIRMED_DOC}\n- revised after failure\n`);
    await h.settle();

    const audit = await h.readAudit();
    expect((audit.match(/clarify_doc_fallback_triggered/g) ?? []).length).toBe(2);
    expect(h.meta.verifyAttempts).toBe(2);
  });

  it("new stage visit (stageStartTime change) re-arms the fallback", async () => {
    const h = await makeHarness({ verifyMd: failingVerifyMd() });
    track(h.root);

    await h.settle();
    expect(h.meta.verifyAttempts).toBe(1);

    h.meta.stageStartTime = STAGE_START + 1000;
    await h.settle();

    const audit = await h.readAudit();
    expect((audit.match(/clarify_doc_fallback_triggered/g) ?? []).length).toBe(2);
    expect(h.meta.verifyAttempts).toBe(2);
  });
});

describe("264 Phase 1: narrow gate boundaries (non-triggering states stay byte-identical)", () => {
  async function expectNonTrigger(opts: HarnessOpts): Promise<Awaited<ReturnType<typeof makeHarness>>> {
    const h = await makeHarness(opts);
    track(h.root);
    await h.settle();
    const audit = await h.readAudit();
    expect(audit).toContain("agent_settled_non_pipeline_turn");
    expect(audit).not.toContain("clarify_doc_fallback_triggered");
    expect(audit).not.toContain("auto_verify_pass");
    expect(h.meta.currentStage).toBe("clarify");
    expect(h.meta.verifyAttempts ?? 0).toBe(0);
    expect(h.meta.clarifyDocFallback).toBeUndefined();
    return h;
  }

  it("fresh document", async () => {
    await expectNonTrigger({ doc: FRESH_DOC });
  });

  it("await-answer document", async () => {
    await expectNonTrigger({ doc: AWAIT_ANSWER_DOC });
  });

  it("full-und? document (answered, not confirmed)", async () => {
    await expectNonTrigger({ doc: FULL_UND_DOC });
  });

  it("autoJob meta", async () => {
    await expectNonTrigger({
      metaOverrides: {
        autoJob: {
          jobId: "alpha_loop",
          jobPath: "docs/jobs/alpha_loop.yaml",
          docIndex: 0,
          totalDocs: 1,
        },
      } as Partial<SessionMeta>,
    });
  });

  it("child session", async () => {
    await expectNonTrigger({ ctxOpts: { sessionHeader: { parentSession: "owner-session-1" } } });
  });

  it("unbound requirement document", async () => {
    await expectNonTrigger({ metaOverrides: { requirementDoc: undefined } });
  });

  it("unreadable document fails open: error audit + non-pipeline audit, settle completes", async () => {
    const h = await expectNonTrigger({ writeDoc: false });
    const audit = await h.readAudit();
    expect(audit).toContain("clarify_doc_fallback_error");
  });
});
