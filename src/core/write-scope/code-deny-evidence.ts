/**
 * @module write-scope/code-deny-evidence
 * 235 D10: the three-evidence chain that makes `ready` mean
 * "deliverable changed ∧ code directories unchanged ∧ receipt binding holds".
 *
 * Two INDEPENDENT channels prove the code write-deny set was left alone:
 *
 * - (ii-a) GRANTED writes — `meta.designReviewScopedWrites`, recorded by the
 *   guard for every write it ALLOWED in the current operation. Catches the
 *   leak this requirement is about: a `src/**` write the guard granted because
 *   the stage's `allowedReadOnlyPaths` was misconfigured.
 * - (ii-b) git status DELTA — the dispatch-time baseline (see
 *   `code-deny-baseline.ts`) subtracted from the current status, both
 *   restricted to the deny set. Catches writes that never touched the guard
 *   (external tools, another agent, a shell the guard did not see).
 *
 * Availability, not just emptiness, is part of the verdict (DR-1-5):
 * `evidence === "none"` means NO channel could prove anything, and the caller
 * must refuse to certify. `source === "none"` (both channels available, no
 * violations) is the clean case — the difference is the whole reason both
 * fields exist.
 *
 * (ii-b) refuses to mix sets: when the CURRENT deny set differs from the set
 * the baseline was sampled over (the project edited `allowedReadOnlyPaths`
 * mid-operation, DR-2-5), the delta is meaningless — a difference would
 * misreport, a union would miss — so the crosscheck is skipped and audited.
 * (ii-a) is unaffected: it filters granted paths against the CURRENT set.
 */

import type { ExecFn } from "../../types";
import { matchCodeDeny } from "./code-deny";
import { parsePorcelainZ, type CodeDenyBaseline } from "./code-deny-baseline";
import type { ScopedWritesSnapshot } from "./scoped-writes";

/** Inputs for one evidence collection. */
export interface CodeDenyEvidenceInput {
  projectRoot: string;
  codeDeny: readonly string[];
  baseline?: CodeDenyBaseline;
  /** (ii-a) snapshot; `present=false` means the recorder never ran. */
  granted: ScopedWritesSnapshot;
  execFn?: ExecFn;
}

/** Collected evidence verdict. */
export interface CodeDenyEvidence {
  /** Union of (ii-a) hits and (ii-b) delta hits, project-relative, sorted. */
  violations: string[];
  /** Which channels contributed to `violations` (may be empty). */
  source: "granted" | "git_status" | "both" | "none";
  /** 235 DR-1-5: which channels were AVAILABLE at all. `"none"` ⇒ never `ready`. */
  evidence: "granted" | "git_status" | "both" | "none";
  /** Present when (ii-b) could not run — or was REFUSED to avoid mixing sets. */
  crosscheckSkipped?: "exec_fn_unavailable" | "git_failed" | "no_baseline" | "code_deny_changed";
}

/** Order-insensitive set equality over string arrays. */
function setEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const left = new Set(a);
  for (const value of b) {
    if (!left.has(value)) return false;
  }
  return true;
}

/** Which channel(s) are available / contributed — ONE shape, two call sites. */
function channelPair(granted: boolean, git: boolean): "both" | "granted" | "git_status" | "none" {
  if (granted && git) return "both";
  if (granted) return "granted";
  return git ? "git_status" : "none";
}

/**
 * Collect the (ii-a) + (ii-b) evidence for ONE update verification.
 *
 * Never throws: an unavailable channel is reported through `evidence` /
 * `crosscheckSkipped`, which the caller audits before refusing certification.
 */
export async function collectCodeDenyEvidence(
  input: CodeDenyEvidenceInput,
): Promise<CodeDenyEvidence> {
  // ── (ii-a) granted writes, filtered against the CURRENT deny set ──────────
  const grantedHits: string[] = [];
  if (input.granted.present) {
    for (const relPath of input.granted.paths) {
      if (matchCodeDeny(relPath, input.codeDeny) !== null) grantedHits.push(relPath);
    }
  }

  // ── (ii-b) git-status delta against the DISPATCH baseline ────────────────
  const deltaHits: string[] = [];
  let crosscheckSkipped: CodeDenyEvidence["crosscheckSkipped"];
  if (input.baseline === undefined) {
    crosscheckSkipped = "no_baseline";
  } else if (!setEqual(input.baseline.codeDeny, input.codeDeny)) {
    // DR-2-5: the project changed the deny set while this operation was in
    // flight. A delta across two different sets is either a false positive
    // (the narrowed set looks newly dirty) or a false negative (the widened
    // set has no baseline entry) — refuse instead of guessing.
    crosscheckSkipped = "code_deny_changed";
  } else if (!input.execFn) {
    crosscheckSkipped = "exec_fn_unavailable";
  } else {
    const codeDeny = [...input.baseline.codeDeny];
    if (codeDeny.length === 0) {
      // Nothing to prove: the deny set is empty, so no path is a violation.
      crosscheckSkipped = undefined;
    } else {
      try {
        const res = await input.execFn(
          "git",
          // 235 CR-1-3: `-uall` MUST match the dispatch-side sample verbatim —
          // without it a wholly-untracked deny directory is collapsed into one
          // entry and a file created inside it produces no delta (fail-open).
          ["status", "--porcelain", "-z", "-uall", "--", ...codeDeny],
          input.projectRoot,
        );
        if (res.code !== 0) {
          crosscheckSkipped = "git_failed";
        } else {
          const baselinePaths = new Set(input.baseline.paths);
          for (const relPath of parsePorcelainZ(res.stdout)) {
            if (baselinePaths.has(relPath)) continue; // pre-existing dirt, not ours
            if (matchCodeDeny(relPath, codeDeny) !== null) deltaHits.push(relPath);
          }
        }
      } catch {
        crosscheckSkipped = "git_failed";
      }
    }
  }

  // A skipped crosscheck never contributes hits; the availability bookkeeping
  // below decides whether the remaining channel is enough to certify.
  const violations = [...new Set([...grantedHits, ...deltaHits])].sort();

  const grantedAvailable = input.granted.present;
  const gitAvailable = crosscheckSkipped === undefined && input.baseline !== undefined;

  const evidence: CodeDenyEvidence["evidence"] = channelPair(grantedAvailable, gitAvailable);

  const contributedGranted = grantedHits.length > 0;
  const contributedGit = deltaHits.length > 0;
  const source: CodeDenyEvidence["source"] = channelPair(contributedGranted, contributedGit);

  return {
    violations,
    source,
    evidence,
    ...(crosscheckSkipped !== undefined ? { crosscheckSkipped } : {}),
  };
}

/**
 * 235 D10-(iii): granted writes that are NEITHER a deliverable of the current
 * operation NOR inside the code write-deny set.
 *
 * These are not violations — the update's write domain is the project minus
 * the deny set, so such writes are authorized. They are nevertheless the
 * interesting ones ("what else did the executor touch?"), so the caller records
 * them (throttled) as input for the next review round instead of failing.
 *
 * @param input.granted - The (ii-a) snapshot.
 * @param input.codeDeny - The CURRENT deny set.
 * @param input.deliverables - Project-relative deliverable paths (plan, report,
 *   receipt). Anything here is expected and never drift.
 * @returns Sorted, de-duplicated drift paths (empty when nothing drifted).
 */
export function selectWriteDrift(input: {
  granted: ScopedWritesSnapshot;
  codeDeny: readonly string[];
  deliverables: readonly string[];
}): string[] {
  if (!input.granted.present) return [];
  const deliverables = new Set(input.deliverables);
  const drift = new Set<string>();
  for (const relPath of input.granted.paths) {
    if (deliverables.has(relPath)) continue;
    if (matchCodeDeny(relPath, input.codeDeny) !== null) continue;
    drift.add(relPath);
  }
  return [...drift].sort();
}