/**
 * @module write-scope/code-deny-baseline
 * 235 D10 (ii-b): the git-status baseline sampled at update DISPATCH time.
 *
 * Why a baseline at all: the update's write domain is the project minus the
 * code write-deny set, so "the code directories are unchanged" can only be
 * proven against the state the update STARTED from. The verifier compares the
 * current `git status` restricted to the deny set against this baseline and
 * treats only the DELTA as the update's own writes — pre-existing dirt (a
 * user's unrelated edit, a build artifact) is never blamed on the update.
 *
 * Discipline: this module never shells out on its own. Without an injected
 * `execFn` the sample is `skipped: "exec_fn_unavailable"` exactly like
 * `verifiers/git-verifier.ts` (the repo NEVER falls back to `child_process`,
 * which would bypass the host sandbox). A skipped sample is a DEGRADATION the
 * caller audits; it is never silently reported as a clean baseline.
 */

import type { ExecFn } from "../../types";

/** One successful git-status sample over the code write-deny set. */
export interface CodeDenyBaseline {
  capturedAt: number;
  /** Repo-relative paths reported dirty inside the deny set at sample time. */
  paths: string[];
  /** The deny set this sample was taken over (compared verbatim later). */
  codeDeny: string[];
}

/** Result of one sample attempt. */
export interface CodeDenyBaselineCapture {
  /** Present when the sample succeeded. */
  baseline?: CodeDenyBaseline;
  /** Present when it could not be sampled (audited by the caller). */
  skipped?: "exec_fn_unavailable" | "git_failed";
}

/**
 * Parse `git status --porcelain -z` output into repo-relative paths.
 *
 * NUL-separated: each entry is `XY<space>PATH`; a rename/copy entry (`R`/`C`
 * in either status column) is followed by a SECOND NUL-separated field holding
 * the ORIGINAL path. The NEW name is kept (the destination is what the working
 * tree now holds), and the extra field must be consumed so it is never
 * mistaken for an entry of its own.
 *
 * @param stdout - Raw `-z` output (may contain a trailing NUL).
 * @returns Repo-relative paths, in output order, de-duplicated.
 */
export function parsePorcelainZ(stdout: string): string[] {
  if (!stdout) return [];
  const fields = stdout.split("\0");
  const paths: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < fields.length; i += 1) {
    const entry = fields[i];
    // A trailing NUL yields a final empty field; skip empties defensively.
    if (!entry) continue;
    // Minimum shape: "XY<space>" + at least one path character.
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const path = entry.slice(3);
    if (!path) continue;
    if (!seen.has(path)) {
      seen.add(path);
      paths.push(path);
    }
    // Rename / copy: the ORIGINAL path occupies the next NUL-separated field.
    if (status.includes("R") || status.includes("C")) i += 1;
  }
  return paths;
}

/**
 * Sample `git status --porcelain -z -uall -- <codeDeny...>` at dispatch time.
 *
 * 235 CR-1-3: `-uall` is REQUIRED, never optional. Git's default
 * `status.showUntrackedFiles=normal` collapses a wholly-untracked directory
 * into ONE `?? src/generated/` entry. When dispatch sampling happens while that
 * directory is ALREADY untracked (a leftover build artifact, a previous
 * update), a code file created inside it later produces the SAME collapsed
 * entry ⇒ an empty delta ⇒ the fail-open this channel exists to prevent. With
 * `-uall` both samples list the individual files, so the delta is real.
 *
 * @param input.execFn - Injected shell execution (absent ⇒ honest skip).
 * @param input.projectRoot - Working directory of the repository.
 * @param input.codeDeny - The code write-deny set to restrict the sample to.
 * @returns `{ baseline }` on success, `{ skipped }` when it could not sample.
 */
export async function captureCodeDenyBaseline(input: {
  execFn?: ExecFn;
  projectRoot: string;
  codeDeny: readonly string[];
}): Promise<CodeDenyBaselineCapture> {
  // Repository discipline (mirrors git-verifier): no injected exec ⇒ no
  // sample. Never a `child_process` fallback.
  if (!input.execFn) return { skipped: "exec_fn_unavailable" };

  const codeDeny = [...input.codeDeny];
  // An EMPTY deny set has no directories to prove: the answer is a trivially
  // empty baseline. Running `git status` here would sample the whole tree,
  // which is NOT what this baseline describes (and would blame unrelated dirt).
  if (codeDeny.length === 0) {
    return { baseline: { capturedAt: Date.now(), paths: [], codeDeny } };
  }
  try {
    const res = await input.execFn(
      "git",
      ["status", "--porcelain", "-z", "-uall", "--", ...codeDeny],
      input.projectRoot,
    );
    if (res.code !== 0) return { skipped: "git_failed" };
    return {
      baseline: {
        capturedAt: Date.now(),
        paths: parsePorcelainZ(res.stdout),
        codeDeny,
      },
    };
  } catch {
    // A throwing exec (sandbox refusal, spawn failure) is a failed sample.
    return { skipped: "git_failed" };
  }
}