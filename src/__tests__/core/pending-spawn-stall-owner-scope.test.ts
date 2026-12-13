/**
 * 240 Phase 2 (Goal 3, R1-Q3=A / DR-1-3): the owner-scoped stall watchdog.
 *
 * Incident: the stall deps were overwritten by whichever CHILD hook ran last;
 * after that child session quit, `deps.getMeta()` failed, `fire` returned
 * silently and a real stall was never reported.
 *
 * Covered here:
 * - install side: a child hook no longer overwrites the owner's deps (the
 *   stall report is attributed to the OWNER pipeline);
 * - fire side, three-step gradient:
 *   1. deps.getMeta() THROWS but the registry owner handle is readable ⇒ the
 *      stall is reported normally (the incident's recovery proof);
 *   2. deps readable, no owner handle ⇒ depsMeta is used (owner-scoped deps);
 *   3. BOTH unreadable ⇒ `pending_spawn_stall_stale_ctx` (error) with a reason
 *      of deps_unavailable / owner_unresolved / owner_meta_stale, no false
 *      `pending_spawn_stalled`, and NO `reportedStalls` record (re-arm works).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  armPendingSpawnStall,
  setPendingSpawnStallDeps,
  __resetPendingSpawnStall,
  type PendingSpawnStallDeps,
} from "../../core/pending-spawn-stall";
import {
  registerOwnerDelivery,
  unregisterOwnerDelivery,
  __resetOwnerDeliveryRegistry,
} from "../../core/owner-delivery-registry";
import { createPipeline } from "../../index";
// The composition root installs the fix-executor handler on the shared module —
// a file-local plugin instance must unregister it so later files see a clean
// registry (subagent-rpc's "initially handler is null" contract).
import { setFixExecutorCompletedHandler } from "../../utils/subagent-rpc";
import { PIPELINE_META_CUSTOM_TYPE } from "../../core/session-state";
import { initAuditLog } from "../../utils/auditLog";
import { makeTestConfig, makeTestMeta } from "../helpers";
import type { PipelineConfig, SessionMeta } from "../../types";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Concatenate every audit file under `root/.pi/audit` (any routing folder). */
function readAllAudit(root: string): string {
  const out: string[] = [];
  const walk = (dir: string): void => {
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, entry.name);
        if (entry.isDirectory()) walk(p);
        else out.push(readFileSync(p, "utf-8"));
      }
    } catch {
      // Missing audit directory ⇒ nothing to read.
    }
  };
  walk(join(root, ".pi", "audit"));
  return out.join("\n");
}

let projectRoot: string;
let config: PipelineConfig;
let meta: SessionMeta;
let audits: Array<{ event: string; payload: Record<string, unknown> }>;
let delivered: string[];
let fallbackNotified: string[];
let deps: PendingSpawnStallDeps;

const STALL_WINDOW_MS = 20;

beforeEach(async () => {
  projectRoot = mkdtempSync(join(tmpdir(), "stall-owner-scope-"));
  config = { ...makeTestConfig({ projectRoot }), spawnWaitTimeoutMs: STALL_WINDOW_MS } as PipelineConfig;
  await initAuditLog(config);
  __resetPendingSpawnStall();
  __resetOwnerDeliveryRegistry();

  meta = makeTestMeta({
    pipelineId: "pipe-owner-scope",
    currentStage: "fix",
    pendingSpawns: { fix: { agentName: "fix-agent", requestedAt: Date.now(), attempts: 0 } },
  });
  audits = [];
  delivered = [];
  fallbackNotified = [];
  deps = {
    getMeta: () => meta,
    getConfig: () => config,
    deliver: (summary, m) => {
      delivered.push(`${m.pipelineId}:${summary}`);
      return { delivered: true, via: "deps_fallback" };
    },
    fallbackNotify: (_stage, message) => { fallbackNotified.push(message); },
    audit: (event, payload) => { audits.push({ event, payload }); },
    updateMeta: (patch) => { Object.assign(meta, patch); },
  };
  setPendingSpawnStallDeps(deps);
});

afterEach(() => {
  __resetPendingSpawnStall();
  __resetOwnerDeliveryRegistry();
  setFixExecutorCompletedHandler(null);
  rmSync(projectRoot, { recursive: true, force: true });
});

function armFix(): number {
  const requestedAt = meta.pendingSpawns!.fix!.requestedAt;
  armPendingSpawnStall(meta.pipelineId!, "fix", requestedAt);
  return requestedAt;
}

describe("fire-time fallback gradient", () => {
  it("deps.getMeta THROWS but the owner handle is readable ⇒ the stall IS reported", async () => {
    const ownerMeta: SessionMeta = {
      ...meta,
      pipelineId: "pipe-owner-scope",
      pendingSpawns: { fix: { agentName: "fix-agent", requestedAt: 1760000000000, attempts: 0 } },
    };
    registerOwnerDelivery({
      sessionFile: "/sessions/live-owner.jsonl",
      isChild: false,
      getMeta: () => ownerMeta,
      sendFollowUp: () => true,
      notify: () => {},
      audit: () => {},
    });
    // The stale deps is exactly the incident shape: a dead child's session.
    setPendingSpawnStallDeps({
      ...deps,
      getMeta: () => { throw new Error("session state unavailable"); },
      updateMeta: (patch) => { Object.assign(ownerMeta, patch); },
    });

    armPendingSpawnStall("pipe-owner-scope", "fix", 1760000000000);
    await sleep(STALL_WINDOW_MS + 40);

    expect(audits.map((a) => a.event)).toContain("pending_spawn_stalled");
    expect(delivered).toHaveLength(1);
    // The authorization stamp landed on the OWNER meta (the readable source).
    expect(ownerMeta.pendingSpawns!.fix!.stalledAt).toBeDefined();
    expect(ownerMeta.pendingSpawns!.fix!.dispatchAuthorizedAt).toBe(
      ownerMeta.pendingSpawns!.fix!.stalledAt,
    );
    // No stale-ctx audit: the recovery path was used, not the failure path.
    expect(readAllAudit(projectRoot)).not.toContain("pending_spawn_stall_stale_ctx");
  });

  it("deps readable + NO owner handle ⇒ depsMeta is used (owner-scoped install)", async () => {
    armFix();
    await sleep(STALL_WINDOW_MS + 40);

    expect(audits.map((a) => a.event)).toContain("pending_spawn_stalled");
    expect(meta.pendingSpawns!.fix!.stalledAt).toBeDefined();
    expect(fallbackNotified).toHaveLength(1);
  });

  it("deps CLEARED but the owner handle is readable ⇒ reported, never deps_unavailable (CR-1-3)", async () => {
    const ownerAudits: Array<{ event: string; payload: Record<string, unknown> }> = [];
    const ownerNotified: string[] = [];
    const ownerMeta: SessionMeta = {
      ...meta,
      pendingSpawns: { fix: { agentName: "fix-agent", requestedAt: 1760000001000, attempts: 0 } },
    };
    registerOwnerDelivery({
      sessionFile: "/sessions/live-owner.jsonl",
      isChild: false,
      getMeta: () => ownerMeta,
      sendFollowUp: () => true,
      notify: (message) => { ownerNotified.push(message); },
      audit: (event, payload) => { ownerAudits.push({ event, payload }); },
    });

    // Arm while deps still carry the tiny window, then drop them entirely: the
    // registry owner is the only surviving source (Step 2 must still run).
    armPendingSpawnStall("pipe-owner-scope", "fix", 1760000001000);
    setPendingSpawnStallDeps(null);
    await sleep(STALL_WINDOW_MS + 40);

    // Not misattributed: no stale-ctx audit, a REAL report through the handle.
    expect(readAllAudit(projectRoot)).not.toContain("pending_spawn_stall_stale_ctx");
    expect(ownerAudits.map((a) => a.event)).toContain("pending_spawn_stalled");
    expect(ownerAudits[0]!.payload.pipelineId).toBe("pipe-owner-scope");
    expect(ownerNotified).toHaveLength(1);
    // No deps write channel ⇒ no authorization stamp is claimed.
    expect(ownerAudits[0]!.payload.dispatchAuthorization).toBe("unstamped_no_deps_write_channel");
  });
});

describe("both sources unreadable ⇒ explicit stale audit (never silent)", () => {
  it("deps unusable + registry has no handle ⇒ reason=owner_unresolved", async () => {
    unregisterOwnerDelivery("/sessions/live-owner.jsonl");
    setPendingSpawnStallDeps({ ...deps, getMeta: () => undefined });

    armFix();
    await sleep(STALL_WINDOW_MS + 40);

    const audit = readAllAudit(projectRoot);
    expect(audit).toContain("pending_spawn_stall_stale_ctx");
    expect(audit).toContain("reason=owner_unresolved");
    // No false positive report and no delivery to a guessed target.
    expect(audits).toHaveLength(0);
    expect(delivered).toHaveLength(0);
  });

  it("owner handle exists but its meta is unreadable + deps throws ⇒ reason=owner_meta_stale", async () => {
    registerOwnerDelivery({
      sessionFile: "/sessions/dead-owner.jsonl",
      isChild: false,
      getMeta: () => { throw new Error("owner session gone"); },
      sendFollowUp: () => false,
      notify: () => {},
      audit: () => {},
    });
    setPendingSpawnStallDeps({ ...deps, getMeta: () => { throw new Error("child session gone"); } });

    armFix();
    await sleep(STALL_WINDOW_MS + 40);

    const audit = readAllAudit(projectRoot);
    expect(audit).toContain("pending_spawn_stall_stale_ctx");
    expect(audit).toContain("reason=owner_meta_stale");
    expect(audits).toHaveLength(0);
  });

  it("no deps installed at all ⇒ reason=deps_unavailable", async () => {
    // Arm while deps are still installed (the tiny window is computed from
    // config), then drop them: `fire` must still be explicit, never silent.
    armFix();
    setPendingSpawnStallDeps(null);
    await sleep(STALL_WINDOW_MS + 40);

    const audit = readAllAudit(projectRoot);
    expect(audit).toContain("pending_spawn_stall_stale_ctx");
    expect(audit).toContain("reason=deps_unavailable");
  });

  it("a stale fire does NOT consume the ONE-shot record: a later valid arm reports", async () => {
    setPendingSpawnStallDeps({ ...deps, getMeta: () => undefined });
    armFix();
    await sleep(STALL_WINDOW_MS + 40);
    expect(audits).toHaveLength(0);

    // The same key becomes readable again (deps repaired / owner re-registered).
    setPendingSpawnStallDeps(deps);
    armFix();
    await sleep(STALL_WINDOW_MS + 40);

    expect(audits.map((a) => a.event)).toContain("pending_spawn_stalled");
  });
});

describe("owner-scoped install at the composition root", () => {
  /** Minimal pi double that records hook registrations. */
  function makeMockPi() {
    const registeredEvents: Array<{ event: string; handler: (e: unknown, c: unknown) => Promise<unknown> }> = [];
    return {
      pi: {
        on: (event: string, handler: (e: unknown, c: unknown) => Promise<unknown>) => {
          registeredEvents.push({ event, handler });
        },
        registerTool: () => {},
        registerCommand: () => {},
        registerShortcut: () => {},
        appendEntry: () => {},
        exec: undefined,
      } as never,
      registeredEvents,
    };
  }

  function extCtx(sessionMeta: SessionMeta, sessionFile: string, child: boolean) {
    return {
      ui: { notify: () => {}, setStatus: () => {} },
      sessionManager: {
        getEntries: () => [
          { type: "custom", customType: PIPELINE_META_CUSTOM_TYPE, data: sessionMeta },
        ],
        getBranch: () => [],
        getSessionFile: () => sessionFile,
        getSessionName: () => (child ? "fix-executor#deadbeef" : "owner-session"),
        getHeader: () => (child ? { parentSession: "/sessions/owner.jsonl" } : undefined),
      },
    } as never;
  }

  it("a CHILD hook does not overwrite the owner's stall deps (report keeps the owner attribution)", async () => {
    const { pi, registeredEvents } = makeMockPi();
    await createPipeline(config)(pi);
    const hook = registeredEvents.find((e) => e.event === "message_end");
    expect(hook).toBeDefined();

    const requestedAt = Date.now();
    const ownerMeta = makeTestMeta({
      pipelineId: "pipe-install-owner",
      currentStage: "fix",
      pendingSpawns: { fix: { agentName: "fix-agent", requestedAt, attempts: 0 } },
    });
    const childMeta = makeTestMeta({
      pipelineId: "pipe-install-child",
      currentStage: "fix",
      pendingSpawns: { fix: { agentName: "fix-agent", requestedAt, attempts: 0 } },
    });

    // Owner hook first (installs deps), then the child hook (must not replace).
    await hook!.handler({ type: "message_end" }, extCtx(ownerMeta, "/sessions/owner.jsonl", false));
    await hook!.handler({ type: "message_end" }, extCtx(childMeta, "/sessions/child.jsonl", true));

    armPendingSpawnStall("pipe-install-owner", "fix", requestedAt);
    await sleep(STALL_WINDOW_MS + 80);

    const audit = readAllAudit(projectRoot);
    expect(audit).toContain("pending_spawn_stalled");
    // The report is attributed to the OWNER pipeline — the deps were NOT
    // replaced by the child session's meta.
    expect(audit).toContain("pipelineId=pipe-install-owner");
    expect(audit).not.toContain("pipelineId=pipe-install-child");
  });
});
