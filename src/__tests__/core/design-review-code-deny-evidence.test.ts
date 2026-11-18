/**
 * 235 Phase 7 (D10): the three-evidence chain that makes `ready` mean
 * "deliverable changed ∧ code directories unchanged ∧ receipt binding holds".
 *
 * Two INDEPENDENT channels prove the code write-deny set (`allowedReadOnlyPaths`)
 * was left alone, and this suite pins both plus the availability rule that keeps
 * "no evidence" distinguishable from "clean":
 *
 * - (ii-a) the guard's GRANTED-write ledger (`meta.designReviewScopedWrites`),
 *   written by the dispatch-time reset and appended by every allowed write;
 * - (ii-b) the git-status DELTA against the dispatch-time baseline
 *   (`designReview.codeDenyBaseline`), skipped — never mixed — when the deny
 *   set changed mid-operation (DR-2-5).
 *
 * Deliberately NOT covered (the plan's boundary): `git_invariants` (N2) and the
 * `scope_violation` hard-failure logic (N3, only threaded through), plus the
 * false-positive suppression for a user/external tool editing code inside the
 * same window (the requirement freezes that at baseline-delta + audit).
 *
 * 236 Phase 1 (CR-1-9): split from the former single 1182-line suite — this
 * file keeps the verdict-chain theme; baseline sampling/parsing lives in
 * `design-review-code-deny-baseline.test.ts`, the granted-write ledger in
 * `design-review-scoped-writes.test.ts`, and the shared fixtures in
 * `code-deny-test-harness.ts`.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { PipelineConfig } from "../../types";
import { runVerification } from "../../core/auto-verifier";
import { resolveStageCodeDeny } from "../../core/write-scope/code-deny";
import { captureCodeDenyBaseline } from "../../core/write-scope/code-deny-baseline";
import {
  collectCodeDenyEvidence,
  selectWriteDrift,
} from "../../core/write-scope/code-deny-evidence";
import { __resetMemoryThrottle } from "../../utils/audit-throttle";
import {
  UPDATE_OP_ID,
  auditLines,
  cleanBaseline,
  gitStatusFn,
  makeHarness,
  realGitExec,
  updateMeta,
  writeDeliverables,
  type Harness,
} from "./code-deny-test-harness";

let harness: Harness | undefined;

beforeEach(() => {
  // Throttles are process-local: a previous case must never supply this case's
  // window, or the "exactly one audit line" assertions read vacuously.
  __resetMemoryThrottle();
  harness = undefined;
});

afterEach(() => {
  harness?.cleanup();
  harness = undefined;
});

// ─── 1. the acceptance cases ─────────────────────────────────────────────────

describe("235 Phase 7: the code-directory evidence chain", () => {
  it("a granted src/ write during an update fails the update as code_deny_violation", async () => {
    harness = makeHarness();
    const h = harness;
    writeDeliverables(h, UPDATE_OP_ID);
    // The leak this requirement is about: the guard ALLOWED a src/** write
    // (misconfigured allowedReadOnlyPaths) and recorded it in the ledger.
    const meta = updateMeta(h, { granted: ["src/core/app.ts"] });

    const vr = await runVerification(h.config, meta, [], {
      execFn: gitStatusFn(""),
    });
    const out = vr.designReviewOutcome;
    expect(out?.kind).toBe("invalid");
    if (out?.kind === "invalid") {
      expect(out.failures).toHaveLength(1);
      expect(out.failures[0]!.detail).toContain("code_deny_violation");
      expect(out.failures[0]!.detail).toContain("src/core/app.ts");
    }
    const audits = auditLines(h.projectRoot, "design_review_code_deny_violation");
    expect(audits).toHaveLength(1);
    expect(audits[0]).toContain("source=granted");
    expect(audits[0]).toContain(`operationId=${UPDATE_OP_ID}`);
  });

  it("a git-status delta under codeDeny fails the update", async () => {
    harness = makeHarness();
    const h = harness;
    writeDeliverables(h, UPDATE_OP_ID);
    // The executor wrote nothing the guard saw, but the tree now shows a code
    // file that was NOT dirty at dispatch time — only the delta is blamed.
    const meta = updateMeta(h, {
      granted: [],
      baseline: cleanBaseline(h, { paths: ["src/pre-existing.ts"] }),
    });

    const vr = await runVerification(h.config, meta, [], {
      // `src/pre-existing.ts` is pre-existing dirt: NOT the update's write.
      execFn: gitStatusFn(" M src/pre-existing.ts\0 M src/leaked.ts\0"),
    });
    const out = vr.designReviewOutcome;
    expect(out?.kind).toBe("invalid");
    if (out?.kind === "invalid") {
      expect(out.failures[0]!.detail).toContain("code_deny_violation");
      expect(out.failures[0]!.detail).toContain("src/leaked.ts");
      // The baseline entry is subtracted, never reported.
      expect(out.failures[0]!.detail).not.toContain("src/pre-existing.ts");
    }

    // ── the SAME delta when the baseline already contains it does NOT fail ──
    __resetMemoryThrottle();
    const baselineHadIt = updateMeta(h, {
      granted: [],
      baseline: cleanBaseline(h, { paths: ["src/leaked.ts"] }),
    });
    const okRun = await runVerification(h.config, baselineHadIt, [], {
      execFn: gitStatusFn(" M src/leaked.ts\0"),
    });
    expect(okRun.designReviewOutcome?.kind).toBe("update");
    if (okRun.designReviewOutcome?.kind === "update") {
      expect(okRun.designReviewOutcome.status).toBe("ready");
    }
  });

  it("a new file inside an already-untracked deny directory fails the update", async () => {
    harness = makeHarness();
    const h = harness;
    writeDeliverables(h, UPDATE_OP_ID);

    // 235 CR-1-3: REAL git, because the bug only exists in git's own output
    // shape. A wholly-untracked deny directory is collapsed to ONE `?? src/`
    // entry by default; with `-uall` every file inside it is listed.
    const init = await realGitExec("git", ["init"], h.projectRoot);
    expect(init.code).toBe(0);
    fs.mkdirSync(path.join(h.projectRoot, "src", "generated"), { recursive: true });
    // NOT staged: at dispatch time the directory is already untracked as a whole.
    fs.writeFileSync(path.join(h.projectRoot, "src", "generated", "existing.ts"), "export const x = 1;\n", "utf-8");

    const codeDeny = resolveStageCodeDeny(h.config, "plan");
    const capture = await captureCodeDenyBaseline({
      execFn: realGitExec,
      projectRoot: h.projectRoot,
      codeDeny,
    });
    const baseline = capture.baseline;
    expect(baseline).toBeDefined();
    // `-uall` is what makes the baseline name the FILE — without it this is the
    // collapsed "src/generated/" entry and the delta below would be empty.
    expect(baseline!.paths).toContain("src/generated/existing.ts");
    expect(baseline!.paths).not.toContain("src/generated/");

    // The write the guard never saw (an external tool wrote it): same directory,
    // one new file. Only `-uall` makes this produce a delta.
    fs.writeFileSync(path.join(h.projectRoot, "src", "generated", "evil.ts"), "export const y = 2;\n", "utf-8");

    const evidence = await collectCodeDenyEvidence({
      projectRoot: h.projectRoot,
      codeDeny,
      baseline: baseline!,
      granted: { present: true, paths: [], truncated: false },
      execFn: realGitExec,
    });
    expect(evidence.crosscheckSkipped).toBeUndefined();
    expect(evidence.violations).toContain("src/generated/evil.ts");
    // The pre-existing file is baseline dirt, never blamed on this update.
    expect(evidence.violations).not.toContain("src/generated/existing.ts");
    expect(evidence.evidence).not.toBe("none");

    // …and the verifier refuses to certify the update: NOT `ready`.
    const meta = updateMeta(h, { granted: [], baseline: baseline! });
    const vr = await runVerification(h.config, meta, [], { execFn: realGitExec });
    const out = vr.designReviewOutcome;
    expect(out?.kind).toBe("invalid");
    if (out?.kind === "invalid") {
      expect(out.failures[0]!.detail).toContain("code_deny_violation");
      expect(out.failures[0]!.detail).toContain("src/generated/evil.ts");
    }
  });

  it("no execFn degrades to (ii-a) and audits code_deny_crosscheck_skipped", async () => {
    harness = makeHarness();
    const h = harness;
    writeDeliverables(h, UPDATE_OP_ID);
    // A dispatched operation with a healthy ledger but NO shell capability:
    // (ii-b) cannot run, (ii-a) still proves the negative.
    const meta = updateMeta(h, { granted: [], baseline: cleanBaseline(h) });

    const vr = await runVerification(h.config, meta, []);
    const out = vr.designReviewOutcome;
    expect(out?.kind).toBe("update");
    if (out?.kind === "update") {
      expect(out.status).toBe("ready");
    }
    const audits = auditLines(h.projectRoot, "code_deny_crosscheck_skipped");
    expect(audits).toHaveLength(1);
    expect(audits[0]).toContain("reason=exec_fn_unavailable");
  });

  it("a changed allowedReadOnlyPaths mid-operation skips the crosscheck instead of mixing sets", async () => {
    harness = makeHarness();
    const h = harness;
    writeDeliverables(h, UPDATE_OP_ID);
    // Baseline sampled over ["src/" ...] but the project narrowed the set
    // without "src/" while the operation was in flight → a delta would be
    // meaningless, so (ii-b) must refuse. (ii-a) keeps judging the CURRENT set.
    const meta = updateMeta(h, {
      baseline: cleanBaseline(h, { codeDeny: ["src/", "scripts/"] }),
      granted: ["scripts/tool.sh"],
    });
    h.config.stages["plan"] = {
      ...h.config.stages["plan"],
      allowedReadOnlyPaths: ["scripts/", "src/", "apps/"],
    } as PipelineConfig["stages"]["plan"];

    let gitCalls = 0;
    const vr = await runVerification(h.config, meta, [], {
      execFn: async () => {
        gitCalls += 1;
        return { stdout: " M scripts/tool.sh\0", stderr: "", code: 0 };
      },
    });

    // No mixed-set delta was trusted...
    expect(gitCalls).toBe(0);
    // ...and the CURRENT set still flags the granted scripts/ write.
    const out = vr.designReviewOutcome;
    expect(out?.kind).toBe("invalid");
    if (out?.kind === "invalid") {
      expect(out.failures[0]!.detail).toContain("code_deny_violation");
      expect(out.failures[0]!.detail).toContain("scripts/tool.sh");
    }

    // A CLEAN ledger under the same mismatch stays ready — the crosscheck is
    // skipped (audited), never turned into a failure.
    __resetMemoryThrottle();
    const cleanMeta = updateMeta(h, {
      baseline: cleanBaseline(h, { codeDeny: ["src/", "scripts/"] }),
      granted: [],
    });
    const cleanRun = await runVerification(h.config, cleanMeta, [], {
      execFn: gitStatusFn(""),
    });
    expect(cleanRun.designReviewOutcome?.kind).toBe("update");
    if (cleanRun.designReviewOutcome?.kind === "update") {
      expect(cleanRun.designReviewOutcome.status).toBe("ready");
    }
    const skipped = auditLines(h.projectRoot, "code_deny_crosscheck_skipped");
    expect(skipped.some((line) => line.includes("reason=code_deny_changed"))).toBe(true);
  });

  it("no evidence at all never yields ready", async () => {
    harness = makeHarness();
    const h = harness;
    writeDeliverables(h, UPDATE_OP_ID);
    // A LEGACY in-flight operation: no ledger reset and no baseline. The
    // deliverable and receipt binding are perfect — and it still must NOT be
    // certified, because nothing proves the code directories were left alone.
    const meta = updateMeta(h);

    const vr = await runVerification(h.config, meta, [], { execFn: gitStatusFn("") });
    const out = vr.designReviewOutcome;
    expect(out?.kind).toBe("invalid");
    if (out?.kind === "invalid") {
      expect(out.failures[0]!.detail).toContain("code_deny_evidence_unavailable");
    }
    const audits = auditLines(h.projectRoot, "code_deny_evidence_unavailable");
    expect(audits).toHaveLength(1);
    expect(audits[0]).toContain("crosscheckSkipped=no_baseline");
  });

  it("a clean update stays ready", async () => {
    harness = makeHarness();
    const h = harness;
    writeDeliverables(h, UPDATE_OP_ID);
    const meta = updateMeta(h, { granted: [], baseline: cleanBaseline(h) });

    const vr = await runVerification(h.config, meta, [], { execFn: gitStatusFn("") });
    const out = vr.designReviewOutcome;
    expect(out?.kind).toBe("update");
    if (out?.kind === "update") {
      expect(out.status).toBe("ready");
      expect(out.identity.operationId).toBe(UPDATE_OP_ID);
    }
    // Both channels available, nothing to report: no violation, no skip, no
    // unavailable-evidence line.
    expect(auditLines(h.projectRoot, "design_review_code_deny_violation")).toHaveLength(0);
    expect(auditLines(h.projectRoot, "code_deny_crosscheck_skipped")).toHaveLength(0);
    expect(auditLines(h.projectRoot, "code_deny_evidence_unavailable")).toHaveLength(0);
  });

  it("writes outside the deliverables but outside codeDeny only produce a drift audit", async () => {
    harness = makeHarness();
    const h = harness;
    writeDeliverables(h, UPDATE_OP_ID);
    // `docs/note.md` is neither a deliverable nor inside the deny set: the
    // update's write domain explicitly allows it, so it is EVIDENCE for the
    // next round — never a failure.
    const meta = updateMeta(h, {
      granted: ["docs/note.md", "docs/235_Bug_Plan.md"],
      baseline: cleanBaseline(h),
    });

    const vr = await runVerification(h.config, meta, [], { execFn: gitStatusFn("") });
    const out = vr.designReviewOutcome;
    expect(out?.kind).toBe("update");
    if (out?.kind === "update") {
      expect(out.status).toBe("ready");
    }
    expect(auditLines(h.projectRoot, "design_review_code_deny_violation")).toHaveLength(0);

    const drift = auditLines(h.projectRoot, "design_review_write_drift");
    expect(drift).toHaveLength(1);
    expect(drift[0]).toContain("paths=docs/note.md");
    // The plan is a DELIVERABLE: expected, never drift.
    expect(drift[0]).not.toContain("235_Bug_Plan.md");
  });
});

// ─── 3. the evidence combiner truth table ────────────────────────────────────

describe("235 Phase 7: collectCodeDenyEvidence", () => {
  const noGranted = { present: false, paths: [], truncated: false };
  const emptyGranted = { present: true, paths: [], truncated: false };

  it("distinguishes AVAILABILITY (evidence) from CONTRIBUTION (source)", async () => {
    // Both channels available, nothing found → evidence both, source none.
    const clean = await collectCodeDenyEvidence({
      projectRoot: "/tmp/project",
      codeDeny: ["src/"],
      baseline: { capturedAt: 1, paths: [], codeDeny: ["src/"] },
      granted: emptyGranted,
      execFn: gitStatusFn(""),
    });
    expect(clean).toEqual({ violations: [], source: "none", evidence: "both" });

    // No channel at all → evidence none, and the caller must refuse.
    const none = await collectCodeDenyEvidence({
      projectRoot: "/tmp/project",
      codeDeny: ["src/"],
      granted: noGranted,
    });
    expect(none.violations).toEqual([]);
    expect(none.evidence).toBe("none");
    expect(none.source).toBe("none");
    expect(none.crosscheckSkipped).toBe("no_baseline");

    // Ledger only: (ii-b) skipped for lack of an exec ⇒ evidence granted.
    const grantedOnly = await collectCodeDenyEvidence({
      projectRoot: "/tmp/project",
      codeDeny: ["src/"],
      baseline: { capturedAt: 1, paths: [], codeDeny: ["src/"] },
      granted: { present: true, paths: ["src/x.ts"], truncated: false },
    });
    expect(grantedOnly.evidence).toBe("granted");
    expect(grantedOnly.source).toBe("granted");
    expect(grantedOnly.crosscheckSkipped).toBe("exec_fn_unavailable");
    expect(grantedOnly.violations).toEqual(["src/x.ts"]);
  });

  it("merges both channels into one sorted, de-duplicated violation list", async () => {
    const both = await collectCodeDenyEvidence({
      projectRoot: "/tmp/project",
      codeDeny: ["src/", "scripts/"],
      baseline: { capturedAt: 1, paths: [], codeDeny: ["src/", "scripts/"] },
      granted: { present: true, paths: ["src/b.ts", "docs/note.md"], truncated: false },
      execFn: gitStatusFn(" M src/a.ts\0 M src/b.ts\0"),
    });
    expect(both.evidence).toBe("both");
    expect(both.source).toBe("both");
    expect(both.violations).toEqual(["src/a.ts", "src/b.ts"]);
    expect(both.crosscheckSkipped).toBeUndefined();
  });

  it("refuses to compare two different deny sets (DR-2-5)", async () => {
    let gitCalls = 0;
    const changed = await collectCodeDenyEvidence({
      projectRoot: "/tmp/project",
      codeDeny: ["src/", "scripts/", "apps/"],
      baseline: { capturedAt: 1, paths: [], codeDeny: ["src/", "scripts/"] },
      granted: emptyGranted,
      execFn: async () => {
        gitCalls += 1;
        return { stdout: " M apps/new.ts\0", stderr: "", code: 0 };
      },
    });
    expect(gitCalls).toBe(0);
    expect(changed.crosscheckSkipped).toBe("code_deny_changed");
    // (ii-a) still filters against the CURRENT set.
    expect(changed.evidence).toBe("granted");

    // Set equality is order-insensitive: the same members never skip.
    const reordered = await collectCodeDenyEvidence({
      projectRoot: "/tmp/project",
      codeDeny: ["scripts/", "src/"],
      baseline: { capturedAt: 1, paths: [], codeDeny: ["src/", "scripts/"] },
      granted: emptyGranted,
      execFn: gitStatusFn(""),
    });
    expect(reordered.crosscheckSkipped).toBeUndefined();
    expect(reordered.evidence).toBe("both");
  });

  it("a git failure keeps (ii-a) usable and reports the skip", async () => {
    const failed = await collectCodeDenyEvidence({
      projectRoot: "/tmp/project",
      codeDeny: ["src/"],
      baseline: { capturedAt: 1, paths: [], codeDeny: ["src/"] },
      granted: emptyGranted,
      execFn: gitStatusFn("", 128),
    });
    expect(failed.crosscheckSkipped).toBe("git_failed");
    expect(failed.evidence).toBe("granted");
    expect(failed.violations).toEqual([]);
  });

  it("collectCodeDenyEvidence samples with -uall so an untracked directory is never collapsed", async () => {
    // 236 CR-2-1: the evidence-side argv pin, symmetric with the baseline-side
    // pin in `design-review-code-deny-baseline.test.ts` — a recording execFn
    // makes the frozen argv observable in ANY ambient git configuration.
    const seen: { cmd: string; args: string[]; cwd: string }[] = [];
    const evidence = await collectCodeDenyEvidence({
      projectRoot: "/tmp/project",
      codeDeny: ["src/"],
      baseline: { capturedAt: 1, paths: ["src/a.ts"], codeDeny: ["src/"] },
      granted: { present: true, paths: [], truncated: false },
      execFn: async (cmd, args, cwd) => {
        seen.push({ cmd, args, cwd });
        return { stdout: " M src/leaked.ts\0", stderr: "", code: 0 };
      },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.cmd).toBe("git");
    // `-uall` is part of the frozen argv, verbatim-identical to the dispatch
    // sample — without it a wholly untracked deny directory collapses into
    // one `?? dir/` entry and a new file inside it produces no delta.
    expect(seen[0]!.args).toEqual(["status", "--porcelain", "-z", "-uall", "--", "src/"]);
    expect(seen[0]!.cwd).toBe("/tmp/project");
    // The sampled delta still flows through: the new file is blamed, the
    // baseline entry is subtracted.
    expect(evidence.violations).toEqual(["src/leaked.ts"]);
    expect(evidence.crosscheckSkipped).toBeUndefined();
  });

  it("selectWriteDrift ignores deliverables and the deny set", () => {
    const drift = selectWriteDrift({
      granted: {
        present: true,
        paths: ["docs/plan.md", "src/a.ts", "docs/scratch.md", "docs/scratch.md"],
        truncated: false,
      },
      codeDeny: ["src/"],
      deliverables: ["docs/plan.md"],
    });
    expect(drift).toEqual(["docs/scratch.md"]);
    // No ledger ⇒ no drift claim at all (absence is not "nothing drifted").
    expect(selectWriteDrift({ granted: noGranted, codeDeny: ["src/"], deliverables: [] })).toEqual([]);
  });
});
