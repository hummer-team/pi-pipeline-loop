/**
 * @module misrouted-turn-warning.test
 * 264 Phase 2 (R1-Q2-A): visible misrouted-turn warning in child sessions,
 * exercised through the REAL agent_settled hook path.
 *
 * Sealed contracts:
 * - incident scenario: a dormant old child session (and an active child)
 *   receiving a pipeline-shaped reply referencing another document (bare or
 *   @mention) issues a TUI notify + `misrouted_pipeline_turn_warned` audit;
 * - false-positive protection: the plugin's own dispatch prompt (bound
 *   pipeline id marker), non-pipeline chat and the owner session never warn;
 * - throttle: a repeated settle of the same text inside the window warns once;
 * - no side effects: zero meta writes, zero cross-session injection, and the
 *   dormant short-circuit still returns early after the warning.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { readFile, rm } from "node:fs/promises";
import { createAgentSettled } from "../../core/agent-settled";
import { makeTestConfig, makeTestMeta, createMockCtx, auditLogFileFor } from "../helpers";
import { initAuditLog, __resetAuditRoutingState } from "../../utils/auditLog";
import { __resetMemoryThrottle } from "../../utils/audit-throttle";
import type { SessionMeta } from "../../types";

const BOUND_DOC = "docs/design/101_Feat.md";
const OTHER_DOC = "docs/design/102_Feat.md";
const PID = "pipe-1797919243585-u0nye5";
const AGENT = "test-agent";

interface HarnessOpts {
  message: string;
  metaOverrides?: Partial<SessionMeta>;
  child?: boolean;
}

async function makeHarness(opts: HarnessOpts) {
  const root = fs.mkdtempSync(path.join(tmpdir(), "pi-264-misrouted-"));
  const agentDir = path.join(root, "agents");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, `${AGENT}.md`), `---\nname: ${AGENT}\n---\n`, "utf8");

  const config = makeTestConfig({ projectRoot: root });
  await initAuditLog(config);

  const meta = makeTestMeta({
    currentStage: "clarify",
    flowState: "running",
    requirementDoc: BOUND_DOC,
    pipelineId: PID,
    stageStartTime: 1760000000000,
    ...opts.metaOverrides,
  });
  const sent: Array<{ msg: string; opts?: Record<string, unknown> }> = [];
  const ctx = createMockCtx(meta, {
    ...(opts.child !== false ? { sessionHeader: { parentSession: "owner-session-1" } } : {}),
    pi: { sendUserMessage: (msg: string, sendOpts?: Record<string, unknown>) => sent.push({ msg, opts: sendOpts }) },
  });
  (ctx._ctx.sessionManager as { getBranch: () => unknown[] }).getBranch = () => [
    { type: "message", message: { role: "user", content: opts.message } },
  ];

  const auditPath = auditLogFileFor(path.join(root, ".pi", "audit"), meta.pipelineId);
  const readAudit = async (): Promise<string> => readFile(auditPath, "utf-8").catch(() => "");
  const settle = async (): Promise<void> => {
    await createAgentSettled(config).handler(ctx as never);
  };
  const warningNotifies = (): string[] =>
    ctx.notifications.filter((n) => n.includes("belongs to the pipeline of"));
  return { root, meta, ctx, sent, readAudit, settle, warningNotifies };
}

const cleanups: string[] = [];

beforeEach(() => {
  __resetMemoryThrottle();
});

afterEach(async () => {
  __resetAuditRoutingState();
  __resetMemoryThrottle();
  while (cleanups.length > 0) {
    await rm(cleanups.pop()!, { recursive: true, force: true });
  }
});

function track(root: string): string {
  cleanups.push(root);
  return root;
}

describe("264 Phase 2: misrouted pipeline turn warning (incident scenario)", () => {
  it("dormant old child session + bare reply referencing another doc → notify + audit", async () => {
    const h = await makeHarness({
      message: `${OTHER_DOC} 2 答`,
      metaOverrides: { flowState: "aborted" },
    });
    track(h.root);

    await h.settle();

    const audit = await h.readAudit();
    expect(audit).toContain("misrouted_pipeline_turn_warned");
    expect(audit).toContain(`referencedDoc=${OTHER_DOC}`);
    expect(audit).toContain("dormant=true");
    const notifies = h.warningNotifies();
    expect(notifies).toHaveLength(1);
    expect(notifies[0]).toContain(OTHER_DOC);
    expect(notifies[0]).toContain("main (owner) session");
  });

  it("active child session + bare reply referencing another doc → notify + audit (dormant=false)", async () => {
    const h = await makeHarness({ message: `${OTHER_DOC} 2 答` });
    track(h.root);

    await h.settle();

    const audit = await h.readAudit();
    expect(audit).toContain("misrouted_pipeline_turn_warned");
    expect(audit).toContain("dormant=false");
    expect(h.warningNotifies()).toHaveLength(1);
  });

  it("mention form referencing another doc → notify + audit", async () => {
    const h = await makeHarness({ message: `@${AGENT} ${OTHER_DOC} 2 答` });
    track(h.root);

    await h.settle();

    const audit = await h.readAudit();
    expect(audit).toContain("misrouted_pipeline_turn_warned");
    expect(audit).toContain(`referencedDoc=${OTHER_DOC}`);
    expect(h.warningNotifies()).toHaveLength(1);
  });
});

describe("264 Phase 2: false-positive protection", () => {
  it("own dispatch prompt with the bound pipeline id marker → no warning (even when dormant)", async () => {
    const h = await makeHarness({
      message: `${BOUND_DOC} 1 Pipeline: ${PID}`,
      metaOverrides: { flowState: "aborted" },
    });
    track(h.root);

    await h.settle();

    const audit = await h.readAudit();
    expect(audit).not.toContain("misrouted_pipeline_turn_warned");
    expect(h.warningNotifies()).toHaveLength(0);
  });

  it("non-pipeline chat in a child session → no warning", async () => {
    const h = await makeHarness({
      message: "hello, just chatting about the doc",
      metaOverrides: { flowState: "aborted" },
    });
    track(h.root);

    await h.settle();

    const audit = await h.readAudit();
    expect(audit).not.toContain("misrouted_pipeline_turn_warned");
    expect(h.warningNotifies()).toHaveLength(0);
  });

  it("owner session with a mismatched-doc reply → no warning", async () => {
    const h = await makeHarness({ message: `${OTHER_DOC} 2 答`, child: false });
    track(h.root);

    await h.settle();

    const audit = await h.readAudit();
    expect(audit).not.toContain("misrouted_pipeline_turn_warned");
    expect(h.warningNotifies()).toHaveLength(0);
  });
});

describe("264 Phase 2: throttle dedupe", () => {
  it("the same text settled twice inside the window warns once", async () => {
    const h = await makeHarness({ message: `${OTHER_DOC} 2 答` });
    track(h.root);

    await h.settle();
    await h.settle();

    const audit = await h.readAudit();
    expect((audit.match(/misrouted_pipeline_turn_warned/g) ?? []).length).toBe(1);
    expect(h.warningNotifies()).toHaveLength(1);
  });
});

describe("264 Phase 2: no side effects (no forwarding, dormant short-circuit intact)", () => {
  it("dormant child warning: zero meta writes, zero cross-session injection, still returns early", async () => {
    const h = await makeHarness({
      message: `${OTHER_DOC} 2 答`,
      metaOverrides: { flowState: "aborted" },
    });
    track(h.root);

    await h.settle();

    expect(h.ctx.metadataUpdates).toHaveLength(0);
    expect(h.sent).toHaveLength(0);
    expect(h.meta.flowState).toBe("aborted");
    expect(h.meta.currentStage).toBe("clarify");
    const audit = await h.readAudit();
    expect(audit).toContain("misrouted_pipeline_turn_warned");
    expect(audit).not.toContain("agent_settled");
  });
});
