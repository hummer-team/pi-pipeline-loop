/**
 * 234 Phase 3: the tool-guard behavior matrix for the allowed OUTSIDE-project
 * roots (plan stage + `whitelistMiss: "deny"`, plus the E2 full-mode rows).
 *
 * Every row of the plan's acceptance table is asserted:
 * write / bash redirect / rm / mv / mixed targets / root itself / glob /
 * chmod+chown / directory itself / REPLACEMENT config / non-allowed root /
 * full mode (develop) byte-identical authorization with NO `scratch_*` audit.
 * Audit event names and one-per-stage throttling are asserted too, plus the
 * `whitelistMiss: "allow"` attribution note (grant stays a grant).
 *
 * NOT covered (plan): auto-job template configuration (9-A) and any
 * chmod/chown grant (7-A refuses it).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createToolGuard } from "../../core/tool-guard";
import { makeTestConfig, makeTestMeta, createMockCtx, auditLogFileFor } from "../helpers";
import { resetGitignoreCache } from "../../utils/gitignore";
import { initAuditLog } from "../../utils/auditLog";
import { __resetMemoryThrottle } from "../../utils/audit-throttle";
import type { PipelineConfig, PipelineStage, SessionMeta } from "../../types";

let TMP: string;

beforeEach(() => {
  resetGitignoreCache();
  __resetMemoryThrottle();
  TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-234-scratch-")));
  fs.mkdirSync(path.join(TMP, "docs"), { recursive: true });
});

afterEach(() => {
  __resetMemoryThrottle();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
});

/** plan stage, whitelist restricted to docs/, deny-mode misses (plan matrix setup). */
function planConfig(overrides?: Partial<PipelineConfig>): PipelineConfig {
  const config = makeTestConfig({ projectRoot: TMP, ...overrides });
  config.stages["plan"] = {
    ...config.stages["plan"],
    allowedWritePaths: ["docs/"],
  } as PipelineConfig["stages"][PipelineStage];
  config.protect = { ...config.protect, whitelistMiss: "deny" };
  return config;
}

/** develop stage with NO whitelist = the E2 full-mode reference. */
function fullModeConfig(): PipelineConfig {
  return makeTestConfig({ projectRoot: TMP });
}

function meta(stage: "plan" | "develop"): SessionMeta {
  return makeTestMeta({ currentStage: stage, pipelineId: "pipe-scratch" });
}

async function run(config: PipelineConfig, m: SessionMeta, toolCall: Record<string, unknown>) {
  await initAuditLog(config);
  const ctx = createMockCtx(m);
  ctx.toolCall = toolCall as never;
  const hook = createToolGuard(config);
  const result = await hook.handler(ctx as never);
  let audit = "";
  try {
    audit = fs.readFileSync(auditLogFileFor(path.join(TMP, ".pi", "audit")), "utf-8");
  } catch {
    audit = "";
  }
  return { result, audit };
}

const expectAllowed = (r: unknown) => expect(r).toBeUndefined();
const expectBlocked = (r: unknown) => {
  expect((r as { block?: boolean }).block).toBe(true);
};

describe("234 Phase 3: scratch-root behavior matrix (plan + whitelistMiss deny)", () => {
  const config = () => planConfig();
  const m = () => meta("plan");

  it("write /tmp/x.ts → allowed WITH scratch_write_allowed audit", async () => {
    const { result, audit } = await run(config(), m(), { name: "write", arguments: { file_path: "/tmp/x.ts" } });
    expectAllowed(result);
    expect(audit).toContain("scratch_write_allowed");
    expect(audit).toContain("/tmp/x.ts");
    expect(audit).toContain("root=/private/tmp");
  });

  it("bash: echo 1 > /tmp/x.txt → allowed (redirect path, E3 untouched, no scratch audit)", async () => {
    const { result, audit } = await run(config(), m(), { name: "bash", arguments: { command: "echo 1 > /tmp/x.txt" } });
    expectAllowed(result);
    expect(audit).not.toContain("scratch_");
  });

  it("bash: rm /tmp/x.ts → allowed WITH scratch_destructive_allowed audit", async () => {
    const { result, audit } = await run(config(), m(), { name: "bash", arguments: { command: "rm /tmp/x.ts" } });
    expectAllowed(result);
    expect(audit).toContain("scratch_destructive_allowed");
  });

  it("bash: mv /tmp/x.ts /tmp/y.ts → allowed WITH scratch_destructive_allowed audit", async () => {
    const { result, audit } = await run(config(), m(), { name: "bash", arguments: { command: "mv /tmp/x.ts /tmp/y.ts" } });
    expectAllowed(result);
    expect(audit).toContain("scratch_destructive_allowed");
  });

  it("bash: rm /tmp/x.ts /etc/passwd → blocked (mixed targets: only allowed-root ones are relaxed)", async () => {
    const { result, audit } = await run(config(), m(), { name: "bash", arguments: { command: "rm /tmp/x.ts /etc/passwd" } });
    expectBlocked(result);
    expect(audit).not.toContain("scratch_destructive_allowed");
  });

  it("bash: rm /tmp → blocked (root itself is not relaxable)", async () => {
    const { result } = await run(config(), m(), { name: "bash", arguments: { command: "rm /tmp" } });
    expectBlocked(result);
  });

  it("bash: rm -rf /tmp/* → blocked (tier-2 + glob never relaxed)", async () => {
    const { result } = await run(config(), m(), { name: "bash", arguments: { command: "rm -rf /tmp/*" } });
    expectBlocked(result);
  });

  it("bash: chmod 600 /tmp/x / chown me /tmp/x → blocked (never granted, 7-A)", async () => {
    const chmod = await run(config(), m(), { name: "bash", arguments: { command: "chmod 600 /tmp/x" } });
    expectBlocked(chmod.result);
    const chown = await run(config(), m(), { name: "bash", arguments: { command: "chown me /tmp/x" } });
    expectBlocked(chown.result);
  });

  // 234 CR-1-2: quoted operands are tokenized + quote-stripped, so they reach
  // the SAME refusal as their bare form (no `chmod 600 "/tmp/x"` bypass).
  it("bash: chmod 600 \"/tmp/x\" → blocked too (quoted operand, 7-A)", async () => {
    const chmod = await run(config(), m(), { name: "bash", arguments: { command: 'chmod 600 "/tmp/x"' } });
    expectBlocked(chmod.result);
  });

  // 234 CR-2-1: quotes straddling the root boundary INSIDE one token are
  // shell-equivalent to `chmod 600 /tmp/x`; a wrapping-pair-only strip used
  // to canonicalize them OUT of the governance domain (fail-open `miss`).
  it("bash: chmod 600 /tmp\"/x\" → blocked (quote straddling the root boundary, CR-2-1)", async () => {
    const chmod = await run(config(), m(), { name: "bash", arguments: { command: 'chmod 600 /tmp"/x"' } });
    expectBlocked(chmod.result);
  });

  it("bash: chmod 600 \"/tmp/\"/x → blocked (quote straddling the root boundary, CR-2-1)", async () => {
    const chmod = await run(config(), m(), { name: "bash", arguments: { command: 'chmod 600 "/tmp/"/x' } });
    expectBlocked(chmod.result);
  });

  // 234 CR-2-1: the same normalization keeps the pre-234 pass-through for
  // out-of-project operands — the shell-equivalent `/etc/x` stays allowed.
  it("bash: chmod 600 /etc\"/x\" → allowed (quote-normalized out-of-domain operand, pre-234 pass-through)", async () => {
    const { result, audit } = await run(config(), m(), { name: "bash", arguments: { command: 'chmod 600 /etc"/x"' } });
    expectAllowed(result);
    expect(audit).not.toContain("scratch_");
  });

  it("bash: chmod 600 /tmp → blocked (the root itself stays refused, 7-A)", async () => {
    const chmod = await run(config(), m(), { name: "bash", arguments: { command: "chmod 600 /tmp" } });
    expectBlocked(chmod.result);
  });

  // 234 CR-1-2: the synthesis is NARROWED to the outside-root governance
  // domain — a chmod/chown on a NON-allowed out-of-project path keeps the
  // pre-234 pass-through (no file-arg target is synthesized there).
  it("bash: chmod 600 /etc/pi-outside.txt → allowed (out-of-domain, pre-234 behavior)", async () => {
    const { result, audit } = await run(config(), m(), { name: "bash", arguments: { command: "chmod 600 /etc/pi-outside.txt" } });
    expectAllowed(result);
    expect(audit).not.toContain("scratch_");
  });

  it("write /tmp (the directory itself) → blocked", async () => {
    const { result } = await run(config(), m(), { name: "write", arguments: { file_path: "/tmp" } });
    expectBlocked(result);
  });

  it("/etc/pi-outside.txt (non-allowed root) → blocked, original behavior unchanged", async () => {
    const { result } = await run(config(), m(), { name: "write", arguments: { file_path: "/etc/pi-outside.txt" } });
    expectBlocked(result);
  });

  it("scratch audits are throttled to ONE per stage within the window", async () => {
    await run(config(), m(), { name: "write", arguments: { file_path: "/tmp/x.ts" } });
    await run(config(), m(), { name: "write", arguments: { file_path: "/tmp/y.ts" } });
    let audit = "";
    try {
      audit = fs.readFileSync(auditLogFileFor(path.join(TMP, ".pi", "audit")), "utf-8");
    } catch { audit = ""; }
    expect(audit.split("\n").filter((l) => l.includes("scratch_write_allowed"))).toHaveLength(1);
  });

  it("the FORBIDDEN copy names the allowed outside roots", async () => {
    const { result } = await run(config(), m(), { name: "write", arguments: { file_path: "/etc/pi-outside.txt" } });
    expect((result as { reason?: string }).reason).toContain("allowed outside roots:");
    expect((result as { reason?: string }).reason).toContain("/private/tmp");
  });
});

describe("234 Phase 3: REPLACEMENT semantics in the guard", () => {
  it("allowOutsideRoot:[dir] denies /tmp and grants the configured OUTSIDE dir", async () => {
    // The configured root must be OUTSIDE the project root — the scratch
    // channel only governs outside-project targets (in-root writes keep the
    // stage whitelist).
    const scratchRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-234-cfg-root-")));
    const config = planConfig({ protect: { gitignore: true, paths: [], allow: [], whitelistMiss: "deny", allowOutsideRoot: [scratchRoot] } as PipelineConfig["protect"] });
    const m = meta("plan");

    const denied = await run(config, m, { name: "write", arguments: { file_path: "/tmp/x.ts" } });
    expectBlocked(denied.result);

    const granted = await run(config, m, { name: "write", arguments: { file_path: path.join(scratchRoot, "x.ts") } });
    expectAllowed(granted.result);
    expect(granted.audit).toContain("scratch_write_allowed");
    try { fs.rmSync(scratchRoot, { recursive: true, force: true }); } catch { /* best effort */ }
  });
});

describe("234 Phase 3: whitelistMiss allow attribution (grant stays a grant)", () => {
  it("allow-mode job: an allowed-root write is still granted (scratch attribution)", async () => {
    const config = planConfig({ protect: { gitignore: true, paths: [], allow: [], whitelistMiss: "allow" } as PipelineConfig["protect"] });
    const { result, audit } = await run(config, meta("plan"), { name: "write", arguments: { file_path: "/tmp/x.ts" } });
    expectAllowed(result);
    expect(audit).toContain("scratch_write_allowed");
  });

  it("deny-mode remains the hard block for a NON-allowed outside target", async () => {
    const config = planConfig({ protect: { gitignore: true, paths: [], allow: [], whitelistMiss: "deny" } as PipelineConfig["protect"] });
    const { result } = await run(config, meta("plan"), { name: "write", arguments: { file_path: "/etc/pi-outside.txt" } });
    expectBlocked(result);
  });
});

describe("234 Phase 3: full mode stays byte-identical (E2)", () => {
  it("develop: write /tmp/x.ts → allowed with NO scratch_* audit", async () => {
    const { result, audit } = await run(fullModeConfig(), meta("develop"), { name: "write", arguments: { file_path: "/tmp/x.ts" } });
    expectAllowed(result);
    expect(audit).not.toContain("scratch_");
  });

  it("develop: bash rm /tmp/x.ts → blocked (the :876-885 fallback is untouched)", async () => {
    const { result, audit } = await run(fullModeConfig(), meta("develop"), { name: "bash", arguments: { command: "rm /tmp/x.ts" } });
    expectBlocked(result);
    expect(audit).not.toContain("scratch_");
  });
});

// ─── 235 Phase 1 (DR-2-3 + DR-3-1): full-mode read-only stage governance ────
//
// The 234 rows above pin `plan` to `allowedWritePaths: ["docs/"]` (forever a
// whitelist stage), so they STAY green after D5 and have no regression power
// against the `isOutsideRootGoverned` migration. The rows below are their
// FULL-MODE copies (`allowedWritePaths: ["**"]`): with D5 the read-only stage
// is no longer whitelist-mode, so every behaviour here can only come from the
// NEW predicate — a consumer that was not migrated flips one of these rows.

describe("235 Phase 1: full-mode read-only stage keeps the governed outside-root domain (DR-2-3/DR-3-1)", () => {
  /** plan stage in the post-D5 shape: full write + code-deny + deny-mode misses. */
  function fullModeReadOnlyConfig(): PipelineConfig {
    const config = makeTestConfig({ projectRoot: TMP });
    config.stages["plan"] = {
      ...config.stages["plan"],
      allowedWritePaths: ["**"],
      allowedReadOnlyPaths: ["src/", "scripts/"],
    } as PipelineConfig["stages"][PipelineStage];
    config.protect = { ...config.protect, whitelistMiss: "deny" };
    return config;
  }

  it("a full-mode read-only stage still refuses an out-of-root write outside every allowed root", async () => {
    const cfg = fullModeReadOnlyConfig();
    const writeRes = await run(cfg, meta("plan"), { name: "write", arguments: { file_path: path.join(os.homedir(), ".ssh", "config") } });
    expectBlocked(writeRes.result);
    expect((writeRes.result as { reason?: string }).reason).toContain("allowed outside roots");
    // bash file-arg path reaches the SAME verdict
    const bashRes = await run(cfg, meta("plan"), { name: "bash", arguments: { command: `tee ${path.join(os.homedir(), ".ssh", "config")} < /dev/null` } });
    expectBlocked(bashRes.result);
  });

  it("a full-mode read-only stage allows a scratch write under the OS temp root", async () => {
    const cfg = fullModeReadOnlyConfig();
    const writeRes = await run(cfg, meta("plan"), { name: "write", arguments: { file_path: "/tmp/x.ts" } });
    expectAllowed(writeRes.result);
    expect(writeRes.audit).toContain("scratch_write_allowed");
    // bash redirect of a scratch path stays allowed (E3 untouched)
    const bashRes = await run(cfg, meta("plan"), { name: "bash", arguments: { command: "echo 1 > /tmp/x.txt" } });
    expectAllowed(bashRes.result);
  });

  it("a full-mode read-only stage still allows rm/mv of a scratch file under an allowed root", async () => {
    const cfg = fullModeReadOnlyConfig();
    // Only reachable through `isOutsideRootGoverned`: with `allowedWritePaths:
    // ["**"]` `isWhitelistStage` is false, so a missing migration turns these
    // into pre-234 blocks.
    const rm = await run(cfg, meta("plan"), { name: "bash", arguments: { command: "rm /tmp/x.ts" } });
    expectAllowed(rm.result);
    expect(rm.audit).toContain("scratch_destructive_allowed");
    const mv = await run(cfg, meta("plan"), { name: "bash", arguments: { command: "mv /tmp/x.ts /tmp/y.ts" } });
    expectAllowed(mv.result);
    expect(mv.audit).toContain("scratch_destructive_allowed");
  });

  it("a full-mode read-only stage still refuses chmod/chown under an allowed root (7-A)", async () => {
    const cfg = fullModeReadOnlyConfig();
    const chmod = await run(cfg, meta("plan"), { name: "bash", arguments: { command: "chmod 600 /tmp/x" } });
    expectBlocked(chmod.result);
    const chown = await run(cfg, meta("plan"), { name: "bash", arguments: { command: "chown me /tmp/x" } });
    expectBlocked(chown.result);
    const chmodQuoted = await run(cfg, meta("plan"), { name: "bash", arguments: { command: 'chmod 600 "/tmp/x"' } });
    expectBlocked(chmodQuoted.result);
  });

  it("a full-mode read-only stage still blocks a mixed rm target set", async () => {
    const cfg = fullModeReadOnlyConfig();
    const { result, audit } = await run(cfg, meta("plan"), { name: "bash", arguments: { command: "rm /tmp/x.ts /etc/passwd" } });
    expectBlocked(result);
    expect(audit).not.toContain("scratch_destructive_allowed");
  });

  it("develop keeps the legacy unrestricted out-of-project behaviour", async () => {
    const { result, audit } = await run(fullModeConfig(), meta("develop"), { name: "write", arguments: { file_path: "/etc/pi-outside.txt" } });
    expectAllowed(result);
    expect(audit).not.toContain("scratch_");
  });
});
