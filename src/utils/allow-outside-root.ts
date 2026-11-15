/**
 * @module utils/allow-outside-root
 * 234 Phase 2 (6-A/7-A): the SINGLE module owning the "allowed outside-project
 * root set" semantics.
 *
 * Configuration key `protect.allowOutsideRoot`:
 * - unset / empty array ⇒ the DEFAULT OS temp roots
 *   {os.tmpdir() realpath, /tmp, /private/tmp};
 * - non-empty ⇒ REPLACEMENT (the temp roots are no longer implied) — this
 *   replacement is OBSERVABLE (R1): one throttled startup audit
 *   `scratch_roots_replaced` + one notify, driven by `announceAllowOutsideRootReplacement`.
 *
 * Matching is STRICT-subpath only: the root itself, globs and `chmod`/`chown`
 * stay refused; `rm`/`mv` on strict subpaths are the ONLY relaxable
 * destructive class. Canonicalization is a matcher-internal first step
 * (DR-1-4 single-point contract): callers pass UN-normalized targets and must
 * NOT canonicalize again. Illegal config entries fail fast (non-absolute,
 * glob metacharacter, uncanonicalizable); the runtime-safe wrapper never
 * throws and carries the reason into the FORBIDDEN copy, plus one throttled
 * `scratch_root_config_invalid` audit (DR-2-2) so "why is /tmp still denied"
 * is machine-diagnosable.
 */

import os from "node:os";
import path from "node:path";
import type { PipelineConfig } from "../types";
import { AUDIT_THROTTLE_WINDOW_MS } from "../constants";
import { resolveSymlinkPathStrictSync } from "./protect";
import { safeWriteAuditLog } from "./auditLog";
import { shouldEmitWithinWindow } from "./audit-throttle";

/** Canonical roots the guard may grant; `source` drives the R1 startup notice. */
export interface ResolvedAllowRoots {
  /** canonical (realpath) absolute paths, deduped */
  roots: string[];
  source: "default" | "config";
}

/** Non-throwing wrapper: a bad LIVE config must never crash a tool call. */
export type SafeAllowRoots =
  | { ok: true; resolved: ResolvedAllowRoots }
  | { ok: false; reason: string };

/** Glob metacharacters that can never appear in a literal root/target. */
const GLOB_META_RE = /[*?[{]/;

/** Result of matching one target against the allowed root set. */
export type OutsideRootMatch =
  | { allowed: true; root: string }
  | { allowed: false; reason: "relative" | "glob" | "root_itself" | "unresolvable" | "miss" };

/** Per-config memoization: the guard calls the resolver on EVERY tool call. */
const rootsMemo = new WeakMap<PipelineConfig, SafeAllowRoots>();

/** Memoized default roots (canonicalized once per process). */
let defaultRootsCache: string[] | null = null;

/**
 * Default roots: os.tmpdir() realpath + /tmp + /private/tmp (macOS aliases),
 * canonicalized once and deduped.
 */
export function defaultAllowOutsideRoots(): string[] {
  if (defaultRootsCache === null) {
    const candidates = [os.tmpdir(), "/tmp", "/private/tmp"];
    const seen = new Set<string>();
    const roots: string[] = [];
    for (const candidate of candidates) {
      const res = resolveSymlinkPathStrictSync(candidate);
      const canonical = res.ok ? res.resolved : path.resolve(candidate);
      if (!seen.has(canonical)) {
        seen.add(canonical);
        roots.push(canonical);
      }
    }
    defaultRootsCache = roots;
  }
  return defaultRootsCache;
}

/** Validate ONE configured root entry (fail fast on illegal values). */
function canonicalizeConfiguredRoot(entry: string): string {
  if (!path.isAbsolute(entry)) {
    throw new Error(`allowOutsideRoot entry must be an ABSOLUTE path: "${entry}"`);
  }
  if (GLOB_META_RE.test(entry)) {
    throw new Error(`allowOutsideRoot entry must not contain glob metacharacters: "${entry}"`);
  }
  const res = resolveSymlinkPathStrictSync(entry);
  if (!res.ok) {
    throw new Error(`allowOutsideRoot entry cannot be canonicalized (${res.reason}): "${entry}"`);
  }
  return res.resolved;
}

/**
 * Resolve the LIVE config: empty/absent → defaults; non-empty → REPLACEMENT
 * (throws on illegal entries — the fail-fast channel for startup validation).
 */
export function resolveAllowOutsideRoots(config: PipelineConfig): ResolvedAllowRoots {
  const configured = config.protect?.allowOutsideRoot ?? [];
  if (configured.length === 0) {
    return { roots: defaultAllowOutsideRoots(), source: "default" };
  }
  const seen = new Set<string>();
  const roots: string[] = [];
  for (const entry of configured) {
    const canonical = canonicalizeConfiguredRoot(entry);
    if (!seen.has(canonical)) {
      seen.add(canonical);
      roots.push(canonical);
    }
  }
  return { roots, source: "config" };
}

/**
 * Runtime-safe variant used by the guard: never throws. A bad LIVE config
 * returns `{ ok: false, reason }` (surfaced verbatim in the FORBIDDEN copy
 * and in the throttled `scratch_root_config_invalid` audit — DR-2-2) instead
 * of silently degrading to an empty root set.
 */
export function resolveAllowOutsideRootsSafe(config: PipelineConfig): SafeAllowRoots {
  const memo = rootsMemo.get(config);
  if (memo !== undefined) return memo;
  let resolved: SafeAllowRoots;
  try {
    resolved = { ok: true, resolved: resolveAllowOutsideRoots(config) };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    resolved = { ok: false, reason };
    // DR-2-2: the reason must also be machine-diagnosable from the audit.
    // safeWriteAuditLog never throws; fire-and-forget keeps this API sync.
    void safeWriteAuditLog(
      "scratch_root_config_invalid",
      { reason, source: "config" },
      "warn",
    );
  }
  rootsMemo.set(config, resolved);
  return resolved;
}

/**
 * Canonicalize a possibly non-existent target via its deepest EXISTING
 * ancestor (sync). `..` is eliminated first (`/tmp/x/../..` ⇒ `/`); a
 * resolution error is `null` — the caller must fail closed.
 */
export function canonicalizeOutsideTarget(target: string): string | null {
  const res = resolveSymlinkPathStrictSync(path.resolve(target));
  return res.ok ? res.resolved : null;
}

/**
 * STRICT subpath only: target !== root && target.startsWith(root + sep).
 * Canonicalizes internally; callers pass the raw target and never re-normalize.
 */
export function matchAllowedOutsideRoot(roots: readonly string[], target: string): OutsideRootMatch {
  if (!path.isAbsolute(target)) {
    return { allowed: false, reason: "relative" };
  }
  if (GLOB_META_RE.test(target)) {
    return { allowed: false, reason: "glob" };
  }
  const canonical = canonicalizeOutsideTarget(target);
  if (canonical === null) {
    return { allowed: false, reason: "unresolvable" };
  }
  for (const root of roots) {
    if (canonical === root) {
      return { allowed: false, reason: "root_itself" };
    }
  }
  for (const root of roots) {
    if (canonical.startsWith(root + path.sep)) {
      return { allowed: true, root };
    }
  }
  return { allowed: false, reason: "miss" };
}

/** Destructive commands relaxable inside an allowed root subpath (7-A). */
const SCRATCH_RELAXABLE_COMMANDS = new Set(["rm", "mv"]);

/**
 * File-arg commands that must NEVER be granted by the scratch channel (7-A):
 * even on an allowed-root subpath they fall through to the ordinary
 * whitelist-miss interception.
 */
const NEVER_SCRATCH_GRANTED_COMMANDS = new Set(["chmod", "chown"]);

/**
 * rm/mv inside an allowed root subpath are relaxable; chmod/chown/root/glob
 * never are.
 */
export function isScratchRelaxableTarget(
  baseCommand: string,
  target: string,
  roots: readonly string[],
): boolean {
  if (!SCRATCH_RELAXABLE_COMMANDS.has(baseCommand)) return false;
  return matchAllowedOutsideRoot(roots, target).allowed;
}

/**
 * One decision for a bash segment target: rm/mv → "allow-destructive",
 * other file-args → "allow-write", anything else → "deny".
 */
export function classifyOutsideRootTarget(
  roots: readonly string[],
  target: string,
  baseCommand: string,
): "allow-write" | "allow-destructive" | "deny" {
  // 7-A: chmod/chown stay refused even inside an allowed root subpath.
  if (NEVER_SCRATCH_GRANTED_COMMANDS.has(baseCommand)) return "deny";
  const match = matchAllowedOutsideRoot(roots, target);
  if (!match.allowed) return "deny";
  return SCRATCH_RELAXABLE_COMMANDS.has(baseCommand) ? "allow-destructive" : "allow-write";
}

/**
 * Human-readable root list (or the config error) for the FORBIDDEN copy and
 * the startup notice.
 */
export function describeAllowOutsideRoots(input: ResolvedAllowRoots | SafeAllowRoots): string {
  if ("ok" in input && !input.ok) {
    return `allowed outside roots: unavailable (invalid protect.allowOutsideRoot — ${input.reason})`;
  }
  const resolved = "ok" in input ? input.resolved : input;
  if (resolved.roots.length === 0) return "allowed outside roots: none";
  return `allowed outside roots: ${resolved.roots.join(", ")}`;
}

/**
 * R1: ONE startup warn + audit when the config REPLACED the defaults
 * (no-op for "default"). Throttled in-process so repeated session starts do
 * not flood the audit log.
 */
export async function announceAllowOutsideRootReplacement(
  config: PipelineConfig,
  notify: (message: string) => void,
): Promise<void> {
  const safe = resolveAllowOutsideRootsSafe(config);
  if (!safe.ok) return; // the FORBIDDEN copy + scratch_root_config_invalid audit carry the reason
  if (safe.resolved.source !== "config") return;
  if (!shouldEmitWithinWindow("scratch_roots_replaced", AUDIT_THROTTLE_WINDOW_MS)) return;
  await safeWriteAuditLog("scratch_roots_replaced", {
    roots: safe.resolved.roots.join(","),
    droppedDefaults: "os.tmpdir,/tmp,/private/tmp",
    source: "config",
  });
  notify(describeAllowOutsideRoots(safe));
}
