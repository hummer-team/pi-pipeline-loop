/**
 * @module core/quality/scan-scope
 * 268: scan-scope resolution (explicit paths / project / incremental git diff)
 * and the pipeline-start git baseline sampling for the quality gate.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ExecFn, SessionMeta } from "../../types";
import { safeWriteAuditLog } from "../../utils/auditLog";
import { isValidGitRevSpec } from "../commit-proof";
import type { QualityConfig } from "./types";

/** Resolved scan scope for one quality gate run. */
export type ScanScopeResolution =
  | { kind: "project" }
  | { kind: "files"; files: string[] }
  | { kind: "skip"; reason: "empty_diff" };

/**
 * Explicit scan path that is absolute, escapes the project root, or does not
 * exist. Typed so the command layer can report the offending input without
 * string matching.
 */
export class InvalidScanPathError extends Error {
  readonly input: string;

  constructor(input: string, reason: string) {
    super(`Invalid scan path "${input}": ${reason}`);
    this.name = "InvalidScanPathError";
    this.input = input;
  }
}

/**
 * Sample the current HEAD commit as the incremental diff baseline.
 * Fail-open: absent execFn, non-zero exit, or malformed output yields
 * `undefined` plus a `quality_baseline_sample_skipped` audit event.
 */
export async function captureQualityBaselineCommit(
  execFn: ExecFn | undefined,
  projectRoot: string,
): Promise<string | undefined> {
  if (!execFn) {
    await safeWriteAuditLog(
      "quality_baseline_sample_skipped",
      { reason: "pi.exec unavailable (no execFn)", projectRoot },
      "warn",
    );
    return undefined;
  }
  try {
    const result = await execFn("git", ["rev-parse", "HEAD"], projectRoot, { timeoutMs: 5000 });
    const commit = result.stdout.trim();
    if (result.code !== 0 || !isValidGitRevSpec(commit)) {
      await safeWriteAuditLog(
        "quality_baseline_sample_skipped",
        {
          reason: result.code !== 0
            ? `git rev-parse HEAD exited with code ${result.code}`
            : "git rev-parse HEAD returned a malformed rev spec",
          projectRoot,
        },
        "warn",
      );
      return undefined;
    }
    return commit;
  } catch (err: unknown) {
    await safeWriteAuditLog(
      "quality_baseline_sample_skipped",
      {
        reason: `git rev-parse HEAD failed: ${err instanceof Error ? err.message : String(err)}`,
        projectRoot,
      },
      "warn",
    );
    return undefined;
  }
}

/**
 * Normalize and validate explicit scan paths against the project root.
 * Paths must be relative, free of `..` segments, and exist as a file or a
 * directory. Trailing slashes are stripped; duplicates are removed.
 * Invalid or missing paths throw {@link InvalidScanPathError} (fail-fast so a
 * typo can never silently resolve to an empty scope and false-pass).
 */
async function validateExplicitPaths(
  projectRoot: string,
  explicitPaths: string[],
): Promise<string[]> {
  const valid: string[] = [];
  const seen = new Set<string>();
  for (const raw of explicitPaths) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (path.isAbsolute(trimmed)) {
      throw new InvalidScanPathError(raw, "must be a project-relative path");
    }
    const segments = trimmed.split(/[\\/]+/);
    if (segments.includes("..")) {
      throw new InvalidScanPathError(raw, "must not contain '..' segments");
    }
    const normalized = trimmed.replace(/[\\/]+$/, "");
    if (!normalized) {
      throw new InvalidScanPathError(raw, "path is empty after normalization");
    }
    if (seen.has(normalized)) continue;
    const absPath = path.resolve(projectRoot, normalized);
    let stats: Awaited<ReturnType<typeof fs.stat>>;
    try {
      stats = await fs.stat(absPath);
    } catch {
      throw new InvalidScanPathError(raw, `path does not exist under ${projectRoot}`);
    }
    if (!stats.isFile() && !stats.isDirectory()) {
      throw new InvalidScanPathError(raw, "path is neither a file nor a directory");
    }
    seen.add(normalized);
    valid.push(normalized);
  }
  if (valid.length === 0) {
    throw new InvalidScanPathError(explicitPaths.join(","), "no valid paths provided");
  }
  return valid;
}

/**
 * Return the union of tracked changes since `baseline` and untracked files, or
 * `null` when git fails (caller falls back to a full project fetch).
 */
async function changedFilesSince(
  execFn: ExecFn,
  projectRoot: string,
  meta: SessionMeta,
  baseline: string,
): Promise<string[] | null> {
  try {
    const diff = await execFn("git", ["diff", "--name-only", baseline], projectRoot);
    if (diff.code !== 0) {
      await writeScopeFallback(meta, `git diff --name-only ${baseline} exited with code ${diff.code}`);
      return null;
    }
    const untracked = await execFn("git", ["ls-files", "--others", "--exclude-standard"], projectRoot);
    if (untracked.code !== 0) {
      await writeScopeFallback(meta, `git ls-files exited with code ${untracked.code}`);
      return null;
    }
    const files = new Set<string>();
    for (const line of `${diff.stdout}\n${untracked.stdout}`.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) files.add(trimmed);
    }
    return [...files];
  } catch (err: unknown) {
    await writeScopeFallback(
      meta,
      `git changed-file listing failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

async function writeScopeFallback(meta: SessionMeta, reason: string): Promise<void> {
  await safeWriteAuditLog(
    "quality_scope_fallback",
    {
      pipelineId: meta.pipelineId ?? "",
      stage: meta.currentStage,
      reason,
    },
    "warn",
    meta.pipelineId,
  );
}

/**
 * Resolve the scan scope for one gate run.
 * Priority: explicit paths > configured `scanScope` > full project.
 * Explicit paths are validated against `projectRoot` (DR-2-1).
 */
export async function resolveScanScope(
  config: QualityConfig,
  meta: SessionMeta,
  execFn: ExecFn | undefined,
  projectRoot: string,
  explicitPaths?: string[],
): Promise<ScanScopeResolution> {
  if (explicitPaths && explicitPaths.length > 0) {
    return { kind: "files", files: await validateExplicitPaths(projectRoot, explicitPaths) };
  }
  if (config.scanScope !== "incremental") {
    return { kind: "project" };
  }
  const baseline = meta.qualityBaselineCommit;
  if (!baseline || !execFn) {
    await writeScopeFallback(
      meta,
      !baseline ? "missing qualityBaselineCommit" : "pi.exec unavailable (no execFn)",
    );
    return { kind: "project" };
  }
  if (!isValidGitRevSpec(baseline)) {
    await writeScopeFallback(meta, "qualityBaselineCommit is not a valid git rev spec");
    return { kind: "project" };
  }
  const files = await changedFilesSince(execFn, projectRoot, meta, baseline);
  if (files === null) {
    return { kind: "project" };
  }
  return files.length === 0 ? { kind: "skip", reason: "empty_diff" } : { kind: "files", files };
}
