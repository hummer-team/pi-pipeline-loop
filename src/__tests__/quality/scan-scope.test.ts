import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  captureQualityBaselineCommit,
  InvalidScanPathError,
  resolveScanScope,
} from "../../core/quality/scan-scope";
import { parseQualityConfig } from "../../core/quality/config";
import { makeTestMeta } from "../helpers";
import { __setSafeWriteAuditLogOverride } from "../../utils/auditLog";
import type { AuditLogLevel, ExecFn } from "../../types";

type AuditEvent = { stage: string; message?: Record<string, string | boolean>; level?: AuditLogLevel };
let auditEvents: AuditEvent[] = [];
let root = "";

beforeEach(async () => {
  auditEvents = [];
  __setSafeWriteAuditLogOverride(async (stage, message, level) => {
    auditEvents.push({ stage, message, level });
  });
  root = await mkdtemp(path.join(tmpdir(), "pi-268-scan-scope-"));
});

afterEach(async () => {
  __setSafeWriteAuditLogOverride(null);
  await rm(root, { recursive: true, force: true });
});

function makeConfig(overrides: Record<string, unknown> = {}) {
  return parseQualityConfig({
    enabled: true,
    command: "scan-cmd",
    probe: "probe-cmd",
    reportPath: ".pi/quality-report.json",
    ...overrides,
  }).config!;
}

function makeGitExec(handlers: {
  diff?: { stdout: string; code?: number };
  lsFiles?: { stdout: string; code?: number };
  revParse?: { stdout: string; code?: number };
}): { execFn: ExecFn; calls: string[][] } {
  const calls: string[][] = [];
  const execFn: ExecFn = async (_cmd, args) => {
    calls.push(args);
    if (args[0] === "rev-parse") {
      const r = handlers.revParse ?? { stdout: "abc123\n", code: 0 };
      return { stdout: r.stdout, stderr: "", code: r.code ?? 0 };
    }
    if (args[0] === "diff") {
      const r = handlers.diff ?? { stdout: "", code: 0 };
      return { stdout: r.stdout, stderr: "", code: r.code ?? 0 };
    }
    if (args[0] === "ls-files") {
      const r = handlers.lsFiles ?? { stdout: "", code: 0 };
      return { stdout: r.stdout, stderr: "", code: r.code ?? 0 };
    }
    return { stdout: "", stderr: "unexpected", code: 1 };
  };
  return { execFn, calls };
}

function metaWith(overrides: Record<string, unknown> = {}) {
  return makeTestMeta({ pipelineId: "pipe-268-scope", currentStage: "develop", ...overrides });
}

describe("resolveScanScope — priority and explicit paths", () => {
  it("prefers explicit paths over scanScope=project and normalizes duplicates/trailing slash", async () => {
    await mkdir(path.join(root, "src/core"), { recursive: true });
    await writeFile(path.join(root, "src/a.ts"), "x", "utf-8");
    const { execFn, calls } = makeGitExec({});
    const result = await resolveScanScope(
      makeConfig({ scanScope: "project" }),
      metaWith(),
      execFn,
      root,
      [" src/a.ts ", "src/a.ts/", "src/core/"],
    );
    expect(result).toEqual({ kind: "files", files: ["src/a.ts", "src/core"] });
    expect(calls).toEqual([]);
  });

  it("resolves explicit relative paths against projectRoot, not process.cwd()", async () => {
    await mkdir(path.join(root, "only-here"), { recursive: true });
    const result = await resolveScanScope(makeConfig(), metaWith(), undefined, root, ["only-here"]);
    expect(result).toEqual({ kind: "files", files: ["only-here"] });
  });

  it("rejects absolute paths and '..' segments", async () => {
    await expect(
      resolveScanScope(makeConfig(), metaWith(), undefined, root, ["/etc/passwd"]),
    ).rejects.toThrow(InvalidScanPathError);
    await expect(
      resolveScanScope(makeConfig(), metaWith(), undefined, root, ["src/../secret"]),
    ).rejects.toThrow(InvalidScanPathError);
  });

  it("throws for a non-existent path instead of returning an empty scope", async () => {
    await expect(
      resolveScanScope(makeConfig(), metaWith(), undefined, root, ["src/missing.ts"]),
    ).rejects.toThrow(/does not exist/);
  });

  it("returns project scope by default when scanScope is project", async () => {
    const { execFn, calls } = makeGitExec({});
    const result = await resolveScanScope(makeConfig(), metaWith(), execFn, root);
    expect(result).toEqual({ kind: "project" });
    expect(calls).toEqual([]);
  });
});

describe("resolveScanScope — incremental mode", () => {
  it("unions git diff and untracked files and dedupes", async () => {
    const { execFn } = makeGitExec({
      diff: { stdout: "src/a.ts\n\nsrc/b.ts\n" },
      lsFiles: { stdout: "src/b.ts\nsrc/new.ts\n" },
    });
    const result = await resolveScanScope(
      makeConfig({ scanScope: "incremental" }),
      metaWith({ qualityBaselineCommit: "abc123" }),
      execFn,
      root,
    );
    expect(result.kind).toBe("files");
    if (result.kind === "files") {
      expect(new Set(result.files)).toEqual(new Set(["src/a.ts", "src/b.ts", "src/new.ts"]));
      expect(result.files.length).toBe(3);
    }
  });

  it("skips the scan when the changed-file union is empty", async () => {
    const { execFn } = makeGitExec({});
    const result = await resolveScanScope(
      makeConfig({ scanScope: "incremental" }),
      metaWith({ qualityBaselineCommit: "abc123" }),
      execFn,
      root,
    );
    expect(result).toEqual({ kind: "skip", reason: "empty_diff" });
  });

  it("falls back to project scope with an audit when the baseline is missing", async () => {
    const { execFn, calls } = makeGitExec({});
    const result = await resolveScanScope(
      makeConfig({ scanScope: "incremental" }),
      metaWith(),
      execFn,
      root,
    );
    expect(result).toEqual({ kind: "project" });
    expect(calls).toEqual([]);
    expect(auditEvents.some((e) => e.stage === "quality_scope_fallback" && e.level === "warn")).toBe(true);
  });

  it("falls back to project scope when git fails", async () => {
    const { execFn } = makeGitExec({ diff: { stdout: "", code: 128 } });
    const result = await resolveScanScope(
      makeConfig({ scanScope: "incremental" }),
      metaWith({ qualityBaselineCommit: "abc123" }),
      execFn,
      root,
    );
    expect(result).toEqual({ kind: "project" });
    expect(auditEvents.some((e) => e.stage === "quality_scope_fallback")).toBe(true);
  });

  it("rejects an option-looking baseline before passing it to git argv", async () => {
    const { execFn, calls } = makeGitExec({});
    const result = await resolveScanScope(
      makeConfig({ scanScope: "incremental" }),
      metaWith({ qualityBaselineCommit: "--output=/tmp/pwn" }),
      execFn,
      root,
    );
    expect(result).toEqual({ kind: "project" });
    expect(calls).toEqual([]);
    expect(auditEvents.some((e) => e.stage === "quality_scope_fallback")).toBe(true);
  });
});

describe("captureQualityBaselineCommit", () => {
  it("returns the trimmed HEAD commit on success", async () => {
    const { execFn, calls } = makeGitExec({ revParse: { stdout: "  deadbeef  \n" } });
    const commit = await captureQualityBaselineCommit(execFn, root);
    expect(commit).toBe("deadbeef");
    expect(calls).toEqual([["rev-parse", "HEAD"]]);
  });

  it("returns undefined and audits when execFn is missing or git fails", async () => {
    expect(await captureQualityBaselineCommit(undefined, root)).toBeUndefined();
    const { execFn } = makeGitExec({ revParse: { stdout: "", code: 128 } });
    expect(await captureQualityBaselineCommit(execFn, root)).toBeUndefined();
    expect(
      auditEvents.filter((e) => e.stage === "quality_baseline_sample_skipped").length,
    ).toBe(2);
  });
});
