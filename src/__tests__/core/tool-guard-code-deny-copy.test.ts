/**
 * 235 Phase 1 (D5 + D8 stage half + DR-3-2): the code-deny refusal copy and
 * the read-only write-intersection warning semantics.
 *
 * Named acceptance cases (plan §Phase 1 验收):
 * - `the readonly refusal names the actually-allowed domain, the deny source,
 *   the hit and the throttle line`
 * - `the default full-write-plus-code-deny combination raises NO configuration
 *   conflict` (DR-3-2)
 * - `an explicit narrow write list that overlaps a read-only path still warns`
 *   (DR-3-2)
 *
 * Unit targets (plan 单元测试目标): `formatWriteRefusal` render order / empty
 * omission / `priorRejections=0` / `allowed` missing; `formatStageWriteDomain`
 * full-mode (± outsideRootOpen) / whitelist / empty codeDeny.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { createToolGuard } from "../../core/tool-guard";
import { makeTestConfig, makeTestMeta, createMockCtx, auditLogFileFor } from "../helpers";
import { resetGitignoreCache } from "../../utils/gitignore";
import { initAuditLog } from "../../utils/auditLog";
import { __resetMemoryThrottle } from "../../utils/audit-throttle";
import { formatWriteRefusal, formatStageWriteDomain } from "../../core/write-scope/refusal-copy";
import { resolvePipelineConfig } from "../../core/json-config-loader";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { PipelineConfig, PipelineStage, SessionMeta } from "../../types";

let TMP: string;

beforeEach(() => {
  resetGitignoreCache();
  __resetMemoryThrottle();
  TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-235-copy-")));
  fs.mkdirSync(path.join(TMP, "src"), { recursive: true });
});

afterEach(() => {
  __resetMemoryThrottle();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
});

/** plan stage in the post-D5 shape (full write + default code-deny set). */
function planConfig(overrides?: Partial<PipelineConfig>): PipelineConfig {
  const resolved = resolvePipelineConfig({
    stages: {
      plan: {},
      develop: { allowedWritePaths: ["docs/"], allowedReadOnlyPaths: ["docs/"] },
    },
  });
  const config: PipelineConfig = {
    ...resolved,
    projectRoot: TMP,
    ...overrides,
  } as PipelineConfig;
  return config;
}

async function run(
  config: PipelineConfig,
  m: SessionMeta,
  toolCall: Record<string, unknown>,
) {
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

const meta = (stage: PipelineStage) =>
  makeTestMeta({ currentStage: stage, pipelineId: "pipe-235-copy" });

// ─── Guard-level: the D8 refusal copy ────────────────────────────────────────

describe("tool-guard code-deny refusal copy (235 D8 stage half)", () => {
  it("the readonly refusal names the actually-allowed domain, the deny source, the hit and the throttle line", async () => {
    const config = planConfig();
    const m = meta("plan");
    // First refusal: no throttle line (priorRejections = 0)
    const first = await run(config, m, { name: "write", arguments: { file_path: path.join(TMP, "src", "x.ts") } });
    const firstReason = (first.result as { reason: string }).reason;
    expect(first.result).toEqual(expect.objectContaining({ block: true }));
    // (a) the actually-allowed domain
    expect(firstReason).toContain("Allowed now: the project EXCEPT the code write-deny paths (src/, scripts/)");
    // (b) the configured deny source and the hit entry
    expect(firstReason).toContain("Denied by allowedReadOnlyPaths: src/");
    // (c) the throttle line appears from the SECOND refusal of the same bucket
    expect(firstReason).not.toContain("Same target already refused");
    const second = await run(config, m, { name: "write", arguments: { file_path: path.join(TMP, "src", "y.ts") } });
    expect((second.result as { reason: string }).reason).toContain("Same target already refused");
    // a concrete next step is always present
    expect(firstReason).toContain("Next step:");
  });
});

// ─── Guard-level: DR-3-2 warning semantics ──────────────────────────────────

describe("warnReadOnlyWriteIntersection DR-3-2 semantics", () => {
  it("the default full-write-plus-code-deny combination raises NO configuration conflict", async () => {
    const config = planConfig();
    const m = meta("plan");
    const { audit } = await run(config, m, { name: "bash", arguments: { command: "echo hi" } });
    expect(audit).not.toContain("readonly_write_intersection_warning");
    expect(m.readOnlyIntersectionWarned).toBeUndefined();
    // the write path must also stay silent
    await run(config, m, { name: "write", arguments: { file_path: path.join(TMP, "docs", "note.md") } });
    expect(m.readOnlyIntersectionWarned).toBeUndefined();
  });

  it("an explicit narrow write list that overlaps a read-only path still warns", async () => {
    const config = planConfig();
    const m = meta("develop");
    const { audit } = await run(config, m, { name: "bash", arguments: { command: "echo hi" } });
    // The warning audit is fire-and-forget — give the promise a tick.
    await new Promise((r) => setTimeout(r, 20));
    const flushed = await run(config, m, { name: "bash", arguments: { command: "echo hi again" } });
    expect(audit + flushed.audit).toContain("readonly_write_intersection_warning");
    expect(m.readOnlyIntersectionWarned?.["develop"]).toBe(true);
  });
});

// ─── Pure: formatWriteRefusal / formatStageWriteDomain ──────────────────────

describe("formatWriteRefusal render rules", () => {
  it("renders the fixed order and omits empty optional lines", () => {
    const out = formatWriteRefusal({
      summary: "FORBIDDEN: 'src/x.ts' is in read-only paths for 'plan' stage.",
      allowed: "the project EXCEPT the code write-deny paths (src/, scripts/)",
      deniedSource: "allowedReadOnlyPaths",
      denied: ["src/"],
      priorRejections: 2,
      nextStep: "write elsewhere",
    });
    const lines = out.split("\n");
    expect(lines[0]).toBe("FORBIDDEN: 'src/x.ts' is in read-only paths for 'plan' stage.");
    expect(lines[1]).toBe("Allowed now: the project EXCEPT the code write-deny paths (src/, scripts/)");
    expect(lines[2]).toBe("Denied by allowedReadOnlyPaths: src/");
    expect(lines[3]).toBe("Same target already refused 2 time(s) in this bucket — change the target; repeating it will NOT unblock the pipeline.");
    expect(lines[4]).toBe("Next step: write elsewhere");
  });

  it("priorRejections=0 emits no throttle line; missing allowed emits no Allowed now:", () => {
    const out = formatWriteRefusal({
      summary: "S",
      deniedSource: "allowedReadOnlyPaths",
      denied: ["src/"],
      priorRejections: 0,
      nextStep: "N",
    });
    expect(out).not.toContain("Allowed now:");
    expect(out).not.toContain("Same target already refused");
    expect(out).toBe("S\nDenied by allowedReadOnlyPaths: src/\nNext step: N");
  });
});

describe("formatStageWriteDomain (I1: rendered from the SAME inputs the guard enforces)", () => {
  it("full write mode names the project minus the code-deny set", () => {
    expect(
      formatStageWriteDomain({ allowedWritePaths: ["**"], codeDeny: ["src/", "scripts/"], outsideRootOpen: true }),
    ).toBe("the project EXCEPT the code write-deny paths (src/, scripts/); scratch files under the allowed outside roots (protect.allowOutsideRoot)");
  });

  it("full write mode without the outside-root channel omits the scratch note", () => {
    expect(
      formatStageWriteDomain({ allowedWritePaths: ["**"], codeDeny: ["src/"] }),
    ).toBe("the project EXCEPT the code write-deny paths (src/)");
  });

  it("whitelist mode renders the list and no code-deny tail", () => {
    expect(
      formatStageWriteDomain({ allowedWritePaths: ["docs/"], codeDeny: ["src/"] }),
    ).toBe("only docs/");
  });

  it("an empty codeDeny omits the code-deny clause entirely", () => {
    expect(formatStageWriteDomain({ allowedWritePaths: ["**"], codeDeny: [] })).toBe("the project");
  });
});
