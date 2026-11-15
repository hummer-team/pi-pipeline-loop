/**
 * 234 Phase 2 (6-A/7-A + DR-2-2): the allowed OUTSIDE-project root module.
 *
 * Boundaries covered (plan Phase 2 "单元测试目标，边界"):
 * - default roots contain `/tmp` (as its realpath) and the os.tmpdir() realpath;
 *   an UN-realpath'd `/tmp/x.ts` must hit the `/private/tmp` root (DR-1-4
 *   regression anchor — canonicalization lives INSIDE the matcher);
 * - `/tmp` itself and glob targets `/tmp/*`, `/tmp/**` are ALL refused;
 * - REPLACEMENT semantics: `allowOutsideRoot: [<dir>]` denies `/tmp/x.ts` and
 *   grants the configured dir's subpaths;
 * - `chmod`/`chown` are never relaxable; a symlink resolving OUTSIDE the roots
 *   is denied; `/tmp/x/../..` normalizes to `/` and is denied;
 * - `resolveAllowOutsideRootsSafe` never throws: `{ ok:false, reason }` and
 *   `describeAllowOutsideRoots` echoes that reason (plus one throttled
 *   `scratch_root_config_invalid` audit — DR-2-2);
 * - `canonicalizeOutsideTarget` resolves a missing path via its deepest
 *   EXISTING ancestor;
 * - fail-fast matrix on `resolveAllowOutsideRoots` (absolute / glob /
 *   uncanonicalizable; a missing absolute dir does NOT throw);
 * - `announceAllowOutsideRootReplacement` two states with throttling:
 *   config ⇒ exactly 1 audit + 1 notify; default ⇒ 0/0 (DR-1-1).
 *
 * NOT covered (plan): the auto job template (9-A) and job-level writePolicy
 * keys (YAGNI). `resolveSymlinkPathStrictSync` semantics are guarded by the
 * EXISTING `resolveSymlinkPathStrict` suites (both must pass UNCHANGED).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  announceAllowOutsideRootReplacement,
  canonicalizeOutsideTarget,
  classifyOutsideRootTarget,
  defaultAllowOutsideRoots,
  describeAllowOutsideRoots,
  isScratchRelaxableTarget,
  matchAllowedOutsideRoot,
  resolveAllowOutsideRoots,
  resolveAllowOutsideRootsSafe,
} from "../../utils/allow-outside-root";
import { __resetMemoryThrottle } from "../../utils/audit-throttle";
import { initAuditLog, setAuditPipelineContext } from "../../utils/auditLog";
import { auditLogFileFor, makeTestConfig } from "../helpers";
import type { PipelineConfig } from "../../types";

let TMP: string;

beforeEach(() => {
  TMP = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pi-234-allow-root-")),
  );
  setAuditPipelineContext(null);
  __resetMemoryThrottle();
});

afterEach(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
  __resetMemoryThrottle();
});

function cfg(allowOutsideRoot?: string[]): PipelineConfig {
  const base = makeTestConfig();
  return {
    ...base,
    protect: { ...(base.protect ?? {}), ...(allowOutsideRoot !== undefined ? { allowOutsideRoot } : {}) },
  } as PipelineConfig;
}

/** The default roots contain both the tmpdir realpath and the /tmp aliases. */
describe("234: defaultAllowOutsideRoots", () => {
  it("includes the os.tmpdir() realpath and the /tmp aliases", () => {
    const roots = defaultAllowOutsideRoots();
    expect(roots).toContain(fs.realpathSync("/tmp"));
    expect(roots).toContain(fs.realpathSync(os.tmpdir()));
    // Deduped: /tmp and /private/tmp collapse into one canonical entry.
    expect(roots.filter((r) => r === fs.realpathSync("/tmp"))).toHaveLength(1);
  });
});

describe("234: matchAllowedOutsideRoot (strict subpath, matcher-internal canonicalization)", () => {
  const roots = defaultAllowOutsideRoots();
  const tmpReal = fs.realpathSync("/tmp");

  it("an UN-realpath'd /tmp/x.ts hits the /private/tmp root (DR-1-4 anchor)", () => {
    const m = matchAllowedOutsideRoot(roots, "/tmp/x.ts");
    expect(m).toEqual({ allowed: true, root: tmpReal });
  });

  it("the root itself is refused (root_itself)", () => {
    expect(matchAllowedOutsideRoot(roots, "/tmp")).toEqual({ allowed: false, reason: "root_itself" });
    expect(matchAllowedOutsideRoot(roots, tmpReal)).toEqual({ allowed: false, reason: "root_itself" });
  });

  it("glob targets are refused (glob)", () => {
    expect(matchAllowedOutsideRoot(roots, "/tmp/*")).toEqual({ allowed: false, reason: "glob" });
    expect(matchAllowedOutsideRoot(roots, "/tmp/**")).toEqual({ allowed: false, reason: "glob" });
  });

  it("a traversal outside the roots is refused after resolve (/tmp/x/../.. ⇒ /)", () => {
    expect(matchAllowedOutsideRoot(roots, "/tmp/x/../..").allowed).toBe(false);
  });

  it("a target outside every root misses", () => {
    expect(matchAllowedOutsideRoot(roots, "/etc/pi-outside.txt")).toEqual({ allowed: false, reason: "miss" });
  });

  it("a relative target is refused without touching the cwd", () => {
    expect(matchAllowedOutsideRoot(roots, "relative/file.txt")).toEqual({ allowed: false, reason: "relative" });
  });

  it("a symlink resolving outside the roots is denied (symlink-aware)", () => {
    // Point at a real directory OUTSIDE every default root (/etc is never
    // a scratch root; a dir under os.tmpdir() would still be granted).
    const link = path.join(tmpReal, `pi-234-link-${Date.now()}`);
    fs.symlinkSync("/etc", link);
    try {
      expect(matchAllowedOutsideRoot(roots, path.join(link, "file.txt")).allowed).toBe(false);
    } finally {
      fs.rmSync(link, { force: true });
    }
  });
});

describe("234: REPLACEMENT semantics (config overrides the temp roots)", () => {
  it("a configured root denies /tmp and grants its own subpaths", () => {
    const config = resolveAllowOutsideRoots(cfg([TMP]));
    expect(config.source).toBe("config");
    const roots = config.roots;
    expect(roots).toEqual([TMP]); // canonical (TMP is already realpath'd)
    expect(matchAllowedOutsideRoot(roots, "/tmp/x.ts").allowed).toBe(false);
    expect(matchAllowedOutsideRoot(roots, path.join(TMP, "x.ts")).allowed).toBe(true);
    expect(matchAllowedOutsideRoot(roots, TMP)).toEqual({ allowed: false, reason: "root_itself" });
  });
});

describe("234: relaxer / classification (7-A)", () => {
  const roots = defaultAllowOutsideRoots();

  it("rm/mv inside a strict subpath are relaxable; chmod/chown never are", () => {
    expect(isScratchRelaxableTarget("rm", "/tmp/x.ts", roots)).toBe(true);
    expect(isScratchRelaxableTarget("mv", "/tmp/x.ts", roots)).toBe(true);
    expect(isScratchRelaxableTarget("chmod", "/tmp/x.ts", roots)).toBe(false);
    expect(isScratchRelaxableTarget("chown", "/tmp/x.ts", roots)).toBe(false);
    expect(isScratchRelaxableTarget("rm", "/tmp", roots)).toBe(false);
    expect(isScratchRelaxableTarget("rm", "/tmp/*", roots)).toBe(false);
  });

  it("classification: rm/mv → allow-destructive, other commands → allow-write, else deny", () => {
    expect(classifyOutsideRootTarget(roots, "/tmp/x.ts", "rm")).toBe("allow-destructive");
    expect(classifyOutsideRootTarget(roots, "/tmp/x.ts", "mv")).toBe("allow-destructive");
    expect(classifyOutsideRootTarget(roots, "/tmp/x.ts", "tee")).toBe("allow-write");
    expect(classifyOutsideRootTarget(roots, "/tmp/x.ts", "chmod")).toBe("deny");
    expect(classifyOutsideRootTarget(roots, "/etc/x", "rm")).toBe("deny");
  });
});

describe("234: fail fast (frozen 234_Bug.md:264 matrix)", () => {
  it("relative entry throws /absolute/", () => {
    expect(() => resolveAllowOutsideRoots(cfg(["tmp"]))).toThrow(/absolute/i);
  });

  it("glob entry throws /glob/", () => {
    expect(() => resolveAllowOutsideRoots(cfg(["/tmp/**"]))).toThrow(/glob/i);
  });

  it("a NON-EXISTENT absolute entry does NOT throw and its subpath still matches (DR-1-5)", () => {
    const missing = path.join(TMP, "scratch-not-created");
    let resolved: ReturnType<typeof resolveAllowOutsideRoots> | undefined;
    expect(() => { resolved = resolveAllowOutsideRoots(cfg([missing])); }).not.toThrow();
    expect(matchAllowedOutsideRoot(resolved!.roots, path.join(missing, "out.txt")).allowed).toBe(true);
  });
});

describe("234: resolveAllowOutsideRootsSafe (never throws) + describe (DR-2-2)", () => {
  /** Reads the audit trail, tolerating "nothing written yet". */
  function readAudit(): string {
    try {
      return fs.readFileSync(auditLogFileFor(path.join(TMP, ".pi", "audit")), "utf-8");
    } catch {
      return "";
    }
  }

  beforeEach(async () => {
    await initAuditLog({ ...cfg(), projectRoot: TMP } as PipelineConfig);
  });

  it("a bad config returns { ok:false, reason } and describe echoes the reason", async () => {
    const safe = resolveAllowOutsideRootsSafe(cfg(["relative-root"]));
    expect(safe.ok).toBe(false);
    if (!safe.ok) {
      expect(safe.reason).toMatch(/absolute/i);
      expect(describeAllowOutsideRoots(safe)).toContain(safe.reason);
    }

    // DR-2-2: the reason is machine-diagnosable — exactly 1 throttled audit
    // (fire-and-forget write: give the async append a tick to land).
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(readAudit().split("\n").filter((l) => l.includes("scratch_root_config_invalid"))).toHaveLength(1);
  });

  it("memoizes per config object (no repeated audits)", async () => {
    const bad = cfg(["relative-root"]);
    resolveAllowOutsideRootsSafe(bad);
    resolveAllowOutsideRootsSafe(bad);
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(readAudit().split("\n").filter((l) => l.includes("scratch_root_config_invalid"))).toHaveLength(1);
  });

  it("a good config resolves without audits", async () => {
    const safe = resolveAllowOutsideRootsSafe(cfg());
    expect(safe.ok).toBe(true);
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(readAudit()).not.toContain("scratch_root_config_invalid");
  });
});

describe("234: canonicalizeOutsideTarget (deepest EXISTING ancestor)", () => {
  it("resolves a missing leaf through its existing parent", () => {
    expect(canonicalizeOutsideTarget(path.join(TMP, "missing-dir", "file.txt"))).toBe(
      path.join(TMP, "missing-dir", "file.txt"),
    );
  });

  it("eliminates .. before canonicalizing (/tmp/x/../.. ⇒ /)", () => {
    expect(canonicalizeOutsideTarget("/tmp/x/../..")).toBe("/");
  });

  it("returns null for an unresolvable target", () => {
    // A broken symlink chain is fail-closed, never lexical.
    const broken = path.join(TMP, "broken-link");
    fs.symlinkSync(path.join(TMP, "does-not-exist-at-all"), broken);
    expect(canonicalizeOutsideTarget(broken)).toBeNull();
  });
});

describe("234: announceAllowOutsideRootReplacement — config/default two states (DR-1-1)", () => {
  let notes: string[];

  /** Reads the audit trail, tolerating "nothing written yet". */
  function readAudit(): string {
    try {
      return fs.readFileSync(auditLogFileFor(path.join(TMP, ".pi", "audit")), "utf-8");
    } catch {
      return "";
    }
  }

  beforeEach(async () => {
    await initAuditLog({ ...cfg(), projectRoot: TMP } as PipelineConfig);
    notes = [];
  });

  it("source === config ⇒ exactly 1 audit + 1 notify (even when called twice)", async () => {
    const config = cfg([TMP]);
    await announceAllowOutsideRootReplacement(config, (m) => notes.push(m));
    await announceAllowOutsideRootReplacement(config, (m) => notes.push(m));
    const lines = readAudit().split("\n").filter((l) => l.includes("scratch_roots_replaced"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("droppedDefaults=os.tmpdir,/tmp,/private/tmp");
    expect(lines[0]).toContain("source=config");
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("allowed outside roots:");
  });

  it("source === default ⇒ 0 audits, 0 notifies", async () => {
    await announceAllowOutsideRootReplacement(cfg(), (m) => notes.push(m));
    await announceAllowOutsideRootReplacement(cfg(), (m) => notes.push(m));
    expect(readAudit()).not.toContain("scratch_roots_replaced");
    expect(notes).toHaveLength(0);
  });

  it("an invalid config ⇒ no replacement audit (the scratch_root_config_invalid channel owns it)", async () => {
    await announceAllowOutsideRootReplacement(cfg(["relative-root"]), (m) => notes.push(m));
    expect(readAudit()).not.toContain("scratch_roots_replaced");
    expect(notes).toHaveLength(0);
  });
});

describe("234: describeAllowOutsideRoots — resolved shapes", () => {
  it("renders the canonical root list", () => {
    expect(describeAllowOutsideRoots(resolveAllowOutsideRoots(cfg([TMP])))).toBe(
      `allowed outside roots: ${TMP}`,
    );
  });

  it("renders none for an empty root list", () => {
    expect(describeAllowOutsideRoots({ roots: [], source: "config" })).toBe("allowed outside roots: none");
  });
});
