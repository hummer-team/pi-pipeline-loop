/**
 * 235 Phase 6 (D6 + D7): the violation breaker became adjudicable.
 *
 * Unit targets (plan 单元测试目标):
 * - `resolveBreakerAction` truth table: bucket × role × config.
 * - `checkViolationBreaker` notify branch: no freeze, one audit per throttle
 *   window, the bucket count keeps growing, every full bucket is processed.
 * - `bash_destructive` still never freezes.
 * - `formatViolationConsequence()`'s D6 facts (notify is the default /
 *   `git_policy` still freezes / explicit "freeze" restores it) and the
 *   reference consistency of its three `describe*` consumers (DR-3-2).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import {
  recordViolation,
  checkViolationBreaker,
  resolveBreakerAction,
  type GuardSource,
} from "../../core/violation-tracker";
import {
  formatViolationConsequence,
  describeReadOnlyWriteConflict,
  describeEmptyWriteScopeConflict,
  describeFrozenBlocked,
} from "../../utils/guard-conflict-report";
import { parseAutoJob, hashJobBytes } from "../../core/auto-pipeline/job-schema";
import { overlayJobOnJson } from "../../core/auto-pipeline/config-overlay";
import { resolvePipelineConfig, loadJsonConfig } from "../../core/json-config-loader";
import { makeTestConfig, makeTestMeta, auditLogFileFor, createMockCtx } from "../helpers";
import { DEFAULT_MAX_VIOLATIONS } from "../../constants";
import { initAuditLog, __resetAuditDirPath } from "../../utils/auditLog";
import { __resetMemoryThrottle } from "../../utils/audit-throttle";
import { clearAllDecisionTimers } from "../../core/flow-state";
import type { PipelineConfig, SessionMeta, ViolationItem } from "../../types";

// ─── fixtures ───────────────────────────────────────────────────────────────

const TMP = path.join(tmpdir(), `pi-235-p6-breaker-${Date.now()}`);

/**
 * Ctx with a notification sink and NO session manager (⇒ owner role).
 *
 * Deliberately WITHOUT `ui.select`: the freeze cases only assert the verdict
 * (`flowState`/`blockedReason`), and a menu-capable UI would arm the 5 s
 * decision-retry backoff — process-global state that can bleed into the next
 * test's wall clock. The notify channel is what the write-domain cases read.
 */
function ownerCtx(meta: SessionMeta) {
  const notifications: string[] = [];
  return {
    session: {
      getMeta: () => meta,
      updateMeta: (patch: Partial<SessionMeta>) => Object.assign(meta, patch) && meta,
    },
    ui: {
      notify: (msg: string) => { notifications.push(msg); },
    },
    notifications,
  };
}

function violation(
  guardSource: GuardSource,
  type: ViolationItem["type"] = "write_protected",
): ViolationItem {
  return {
    type,
    tool: "write",
    detail: `235-p6 ${guardSource}`,
    timestamp: Date.now(),
    guardSource,
  };
}

function fullBucket(guardSource: GuardSource, count = DEFAULT_MAX_VIOLATIONS): ViolationItem[] {
  return Array.from({ length: count }, () => violation(guardSource));
}

function configWith(breaker?: "notify" | "freeze"): PipelineConfig {
  const base = makeTestConfig();
  return {
    ...base,
    protect: { ...base.protect, ...(breaker ? { blockedWriteBreaker: breaker } : {}) },
  };
}

function auditLines(): string[] {
  const p = auditLogFileFor(path.join(TMP, ".pi", "audit"));
  if (!fs.existsSync(p)) return [];
  const raw = fs.readFileSync(p, "utf-8").trim();
  return raw.length === 0 ? [] : raw.split("\n");
}

function breakerNotifyLines(): string[] {
  return auditLines().filter((l) => l.includes("protect_breaker_notify"));
}

beforeEach(async () => {
  fs.mkdirSync(TMP, { recursive: true });
  await initAuditLog(makeTestConfig({ projectRoot: TMP }));
  __resetMemoryThrottle();
  // A fresh audit file per test so `breakerNotifyLines()` counts only this test.
  const log = auditLogFileFor(path.join(TMP, ".pi", "audit"));
  fs.rmSync(log, { force: true });
});

afterEach(() => {
  __resetAuditDirPath();
  __resetMemoryThrottle();
  // The freeze cases arm the decision-menu retry backoff (5 s) — clear it so a
  // leftover timer can never bleed into the next test's wall clock.
  clearAllDecisionTimers();
});

// ─── 1. the truth table ─────────────────────────────────────────────────────

describe("235 D6/D7: resolveBreakerAction truth table (bucket × role × config)", () => {
  it("freezes only for the non-write-domain buckets, whatever the role and config", () => {
    const configs: Array<{ label: string; config: PipelineConfig }> = [
      { label: "default", config: configWith() },
      { label: "notify", config: configWith("notify") },
      { label: "freeze", config: configWith("freeze") },
    ];
    const roles: Array<"owner" | "child"> = ["owner", "child"];

    for (const { label, config } of configs) {
      for (const hostRole of roles) {
        expect(resolveBreakerAction({ guardSource: "git_policy", hostRole, config })).toBe("freeze");
        expect(resolveBreakerAction({ guardSource: "legacy", hostRole, config })).toBe("freeze");
        // write-domain buckets: owner follows the config, child is pinned to notify
        const expectedWriteDomain = hostRole === "child"
          ? "notify"
          : label === "freeze" ? "freeze" : "notify";
        expect(resolveBreakerAction({ guardSource: "dynamic_write_scope", hostRole, config }))
          .toBe(expectedWriteDomain);
        expect(resolveBreakerAction({ guardSource: "read_only_path", hostRole, config }))
          .toBe(expectedWriteDomain);
      }
    }
  });

  it("an UNSET blockedWriteBreaker resolves to notify (the default is not a freeze)", () => {
    const config = makeTestConfig();
    expect(config.protect?.blockedWriteBreaker).toBeUndefined();
    expect(resolveBreakerAction({
      guardSource: "read_only_path", hostRole: "owner", config,
    })).toBe("notify");
  });
});

// ─── 2. the notify branch ───────────────────────────────────────────────────

describe("235 D6: checkViolationBreaker notify branch", () => {
  it("the third dynamic_write_scope rejection does not freeze an owner under the default config", async () => {
    const config = configWith(); // no blockedWriteBreaker ⇒ default "notify"
    const meta = makeTestMeta({ violations: fullBucket("dynamic_write_scope") });
    const ctx = ownerCtx(meta);

    await checkViolationBreaker(ctx as never, meta, config);

    expect(meta.flowState).not.toBe("blocked");
    expect(meta.blockedReason).not.toBe("violation_overflow");
    // ONE throttled audit + ONE actionable hint, both carrying the facts.
    expect(breakerNotifyLines()).toHaveLength(1);
    expect(breakerNotifyLines()[0]).toContain("guardSource=dynamic_write_scope");
    expect(breakerNotifyLines()[0]).toContain("hostRole=owner");
    expect(ctx.notifications).toHaveLength(1);
    expect(ctx.notifications[0]).toContain("stays RUNNING");
  });

  it("blockedWriteBreaker=freeze restores the pre-235 freeze", async () => {
    const config = configWith("freeze");
    const meta = makeTestMeta({ violations: fullBucket("dynamic_write_scope") });
    const ctx = ownerCtx(meta);

    await checkViolationBreaker(ctx as never, meta, config);

    expect(meta.flowState).toBe("blocked");
    expect(meta.blockedReason).toBe("violation_overflow");
    // The notify channel never fires when the freeze verdict wins.
    expect(breakerNotifyLines()).toHaveLength(0);
  });

  it("a child never freezes on a write-domain bucket even when the config says freeze", async () => {
    const config = configWith("freeze");
    const meta = makeTestMeta({ violations: fullBucket("read_only_path") });
    // `parentSession` in the session header is the primary child signal.
    const ctx = createMockCtx(meta, { sessionHeader: { parentSession: "ses-parent-235" } });

    await checkViolationBreaker(ctx as never, meta, config);

    expect(meta.flowState).not.toBe("blocked");
    expect(meta.blockedReason).not.toBe("violation_overflow");
    // Role is recorded in the audit so the short-circuit is observable.
    expect(breakerNotifyLines()).toHaveLength(1);
    expect(breakerNotifyLines()[0]).toContain("hostRole=child");
  });

  it("git_policy still freezes on the third rejection", async () => {
    // Both with the default and with the write-domain notify pin — the key
    // must NOT reach the git bucket (that brake is a hard boundary).
    for (const config of [configWith(), configWith("notify")]) {
      const meta = makeTestMeta({ violations: fullBucket("git_policy", DEFAULT_MAX_VIOLATIONS) });
      const ctx = ownerCtx(meta);

      await checkViolationBreaker(ctx as never, meta, config);

      expect(meta.flowState).toBe("blocked");
      expect(meta.blockedReason).toBe("violation_overflow");
    }
  });

  it("the bucket count keeps growing and the audit keeps bucketCount/bucketLimit", async () => {
    const config = configWith();
    const meta = makeTestMeta();
    const ctx = ownerCtx(meta);

    // Cross the limit, then keep going: counting is never truncated.
    for (let i = 1; i <= DEFAULT_MAX_VIOLATIONS + 2; i++) {
      await recordViolation(ctx as never, meta, violation("dynamic_write_scope"));
      await checkViolationBreaker(ctx as never, meta, config);
    }

    expect(meta.violations!.length).toBe(DEFAULT_MAX_VIOLATIONS + 2);
    expect(meta.flowState).not.toBe("blocked");

    const lines = auditLines();
    const lastViolation = [...lines].reverse().find((l) => l.includes("pipeline_violation"))!;
    expect(lastViolation).toContain(`bucketCount=${DEFAULT_MAX_VIOLATIONS + 2}`);
    expect(lastViolation).toContain(`bucketLimit=${DEFAULT_MAX_VIOLATIONS}`);

    // The notify audit is throttled: ONE line for the whole window, and it
    // carries the count reached at fire time (the third rejection).
    expect(breakerNotifyLines()).toHaveLength(1);
    expect(breakerNotifyLines()[0]).toContain(`bucketCount=${DEFAULT_MAX_VIOLATIONS}`);
    expect(breakerNotifyLines()[0]).toContain(`bucketLimit=${DEFAULT_MAX_VIOLATIONS}`);
  });

  it("every full bucket is reported in one pass (no early return)", async () => {
    const config = configWith();
    const meta = makeTestMeta({
      violations: [
        ...fullBucket("dynamic_write_scope"),
        ...fullBucket("read_only_path"),
      ],
    });
    const ctx = ownerCtx(meta);

    await checkViolationBreaker(ctx as never, meta, config);

    expect(meta.flowState).not.toBe("blocked");
    const sources = breakerNotifyLines().map((l) => /guardSource=(\S+)/.exec(l)?.[1]).sort();
    expect(sources).toEqual(["dynamic_write_scope", "read_only_path"]);
    expect(ctx.notifications).toHaveLength(2);
  });

  it("bash_destructive still never freezes, even above its own limit", async () => {
    const config = configWith("freeze"); // the strictest setting must not matter
    const meta = makeTestMeta({ violations: fullBucket("bash_destructive", DEFAULT_MAX_VIOLATIONS * 3) });
    const ctx = ownerCtx(meta);

    await checkViolationBreaker(ctx as never, meta, config);

    expect(meta.flowState).not.toBe("blocked");
    expect(meta.blockedReason).not.toBe("violation_overflow");
    expect(breakerNotifyLines()).toHaveLength(0);
  });
});

// ─── 3. the unattended overlay pin ──────────────────────────────────────────

describe("235 D6: the unattended overlay pin", () => {
  const TEMPLATE_JSON = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), "src", "template", "pipeline_loop.json"), "utf8"),
  ) as Record<string, unknown>;

  function parseJob(extra: readonly string[] = []) {
    const yaml = ["version: 1", "enabled: true", "docs:", "  list:", "    - doc: docs/design/200_Feat.md", ...extra]
      .join("\n");
    const parsed = parseAutoJob(yaml, "docs/jobs/p6.yaml");
    if (!parsed.ok) throw new Error(`fixture job invalid: ${parsed.errors.join("; ")}`);
    return parsed.job;
  }

  it("the unattended overlay pins notify", () => {
    // The template already ships "notify", so the pin only RECORDS an entry
    // when the project value differs — the `recordSet` no-op rule.
    const base = structuredClone(TEMPLATE_JSON) as { protect: Record<string, unknown> };
    base.protect = { ...base.protect, blockedWriteBreaker: "freeze" };

    const { json, entries } = overlayJobOnJson(base as never, parseJob());
    const all = entries.filter((e) => e.jobKey === "unattended");
    // The third `unattended` mapping is what this test pins.
    expect(all.map((e) => e.configPath).sort()).toEqual([
      "confirmOverflow",
      "protect.ask",
      "protect.blockedWriteBreaker",
    ]);
    const entry = entries.find((e) => e.configPath === "protect.blockedWriteBreaker");
    expect(entry).toMatchObject({ jobKey: "unattended", from: "freeze", to: "notify" });
    expect((json.protect as Record<string, unknown> | undefined)?.blockedWriteBreaker).toBe("notify");
    // The pin reaches the LIVE config through resolvePipelineConfig.
    expect(resolvePipelineConfig(json as never).protect?.blockedWriteBreaker).toBe("notify");
  });

  it("the template default is already notify, so the pin is a recorded no-op", () => {
    const base = structuredClone(TEMPLATE_JSON);
    expect((base.protect as Record<string, unknown>).blockedWriteBreaker).toBe("notify");
    const { entries } = overlayJobOnJson(base as never, parseJob());
    expect(entries.some((e) => e.configPath === "protect.blockedWriteBreaker")).toBe(false);
  });

  it("unattended: false keeps the project's own value (no pin)", () => {
    const base = structuredClone(TEMPLATE_JSON) as { protect: Record<string, unknown> };
    base.protect = { ...base.protect, blockedWriteBreaker: "freeze" };
    const { json, entries } = overlayJobOnJson(base as never, parseJob(["unattended: false"]));
    expect(entries.some((e) => e.configPath === "protect.blockedWriteBreaker")).toBe(false);
    expect((json.protect as Record<string, unknown> | undefined)?.blockedWriteBreaker).toBe("freeze");
  });
});

describe("235 D6: the config surface (parse + default)", () => {
  it("valid values survive load + resolve; absent/invalid values resolve to notify", () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "pi-235-p6-config-"));
    const stages = Object.fromEntries(
      ["clarify", "plan", "design-review", "develop", "review", "fix", "awaiting_human", "completed"].map((s) => [
        s,
        { agentPath: "./agents/test-agent.md", skillPath: "test-skill/SKILL.md", nextStage: "plan" },
      ]),
    );
    const write = (protect: Record<string, unknown>) => {
      const p = path.join(dir, `${Math.random().toString(36).slice(2)}.json`);
      fs.writeFileSync(p, JSON.stringify({ stages, protect }), "utf8");
      return p;
    };

    expect(resolvePipelineConfig(loadJsonConfig(write({ blockedWriteBreaker: "freeze" }))).protect?.blockedWriteBreaker)
      .toBe("freeze");
    expect(resolvePipelineConfig(loadJsonConfig(write({ blockedWriteBreaker: "notify" }))).protect?.blockedWriteBreaker)
      .toBe("notify");
    // Absent key ⇒ the shipped default.
    expect(resolvePipelineConfig(loadJsonConfig(write({ ask: false }))).protect?.blockedWriteBreaker).toBe("notify");

    // Invalid value ⇒ console.warn + fall back to "notify" (never back to freeze).
    const original = console.warn;
    const warns: string[] = [];
    console.warn = (msg: string) => { warns.push(msg); };
    try {
      const resolved = resolvePipelineConfig(loadJsonConfig(write({ blockedWriteBreaker: "pause" })));
      expect(resolved.protect?.blockedWriteBreaker).toBe("notify");
      expect(warns.some((w) => w.includes("protect.blockedWriteBreaker"))).toBe(true);
    } finally {
      console.warn = original;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ─── 4. DR-3-2: the configuration conflict copy ─────────────────────────────

describe("235 DR-3-2: the configuration conflict report no longer claims that a freeze follows", () => {
  it("the configuration conflict report no longer claims that a freeze follows", () => {
    const text = formatViolationConsequence();
    expect(text).toContain(`DEFAULT_MAX_VIOLATIONS (${DEFAULT_MAX_VIOLATIONS})`);
    // The pre-235 claim is gone…
    expect(text).not.toContain("violation_overflow freeze is triggered");
    // …replaced by: notify is the default, git still freezes, "freeze" restores it.
    expect(text).toContain("NOTIFY by default");
    expect(text).toContain("git_policy / legacy still trigger the violation_overflow freeze");
    expect(text).toContain('protect.blockedWriteBreaker: "freeze"');
  });

  it("the three describe* consumers all render the ONE shared sentence", () => {
    const shared = formatViolationConsequence();
    const readonly = describeReadOnlyWriteConflict("develop", ["src/**"], ["src/core.ts"]);
    const emptyScope = describeEmptyWriteScopeConflict("design-review", "nothing (blocked)");
    const frozen = describeFrozenBlocked({
      currentStage: "develop",
      stageStartTime: Date.now(),
      flowState: "blocked",
      blockedReason: "violation_overflow",
    } as SessionMeta);

    for (const report of [readonly, emptyScope, frozen]) {
      expect(report).toContain(shared);
      expect(report).not.toContain("violation_overflow freeze is triggered");
    }
  });

  it("the read-only/write suggested fix stops telling people to delete the code-deny list", () => {
    const report = describeReadOnlyWriteConflict("plan", ["src/**"], ["**"]);
    // The old advice (delete the conflicting write paths) is gone…
    expect(report).not.toContain("remove the conflicting paths from allowedWritePaths");
    // …and the intended read-only-stage shape is spelled out instead.
    expect(report).toContain('a full write list (["**"]) plus a non-empty allowedReadOnlyPaths is the INTENDED shape of the read-only stages');
    expect(report).toContain("do not delete the code-deny list");
    // The structural lines the existing report test pins are untouched.
    expect(report).toContain("read-only takes priority");
    expect(report).toContain("Next step");
  });
});