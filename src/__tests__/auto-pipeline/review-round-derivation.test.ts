/**
 * 233 Phase 0: the SINGLE review-round derivation point (D12/D14).
 *
 * Covered: monotonic `max(sidecar, disk)`, unreadable scan fallback, and the
 * pure budget-exhaustion predicate shared with the runtime check.
 * NOT covered: real filesystem permission anomalies beyond a `readdirSync`
 * failure path (simulated via a nonexistent directory).
 */
import { describe, it, expect } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { makeTestConfig } from "../helpers";
import {
  collectDiskReviewRounds,
  deriveInheritedReviewRounds,
  isReviewBudgetExhausted,
} from "../../core/auto-pipeline/review-round-derivation";

describe("deriveInheritedReviewRounds", () => {
  it("sidecar=0 / disk=[] ⇒ 0", () => {
    expect(deriveInheritedReviewRounds({ sidecarCounter: 0, diskRounds: [] })).toBe(0);
  });

  it("sidecar=0 / disk=[1..5] ⇒ 5", () => {
    expect(deriveInheritedReviewRounds({ sidecarCounter: 0, diskRounds: [1, 2, 3, 4, 5] })).toBe(5);
  });

  it("sidecar=7 / disk=[1..5] ⇒ 7 (monotonic, never below either input)", () => {
    expect(deriveInheritedReviewRounds({ sidecarCounter: 7, diskRounds: [1, 2, 3, 4, 5] })).toBe(7);
  });

  it("missing sidecar counter behaves as 0", () => {
    expect(deriveInheritedReviewRounds({ diskRounds: [2, 9] })).toBe(9);
  });
});

describe("collectDiskReviewRounds", () => {
  let tempDir: string;
  let config: ReturnType<typeof makeTestConfig>;

  function setup(dir: string): void {
    tempDir = dir;
    fs.mkdirSync(tempDir, { recursive: true });
    config = makeTestConfig({ projectRoot: tempDir });
  }

  it("counts strictly-named reports in the plan directory", () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-233-derivation-"));
    config = makeTestConfig({ projectRoot: tempDir });
    fs.writeFileSync(path.join(tempDir, "233_Bug_Plan.md"), "# Plan", "utf-8");
    for (const round of [1, 2, 3, 4, 5]) {
      fs.writeFileSync(
        path.join(tempDir, `Design_Review_${round}_233_Bug_Design.md`),
        "# Report",
        "utf-8",
      );
    }
    const rounds = collectDiskReviewRounds(config, path.join(tempDir, "233_Bug_Plan.md"));
    expect(rounds.sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it("unreadable directory ⇒ [] (scan failure degrades, never throws)", () => {
    setup(fs.mkdtempSync(path.join(os.tmpdir(), "pi-233-derivation-missing-")));
    const planDoc = path.join(tempDir, "no_such_dir", "233_Bug_Plan.md");
    expect(collectDiskReviewRounds(config, planDoc)).toEqual([]);
  });

  it("relative plan paths resolve against projectRoot", () => {
    setup(fs.mkdtempSync(path.join(os.tmpdir(), "pi-233-derivation-rel-")));
    fs.writeFileSync(path.join(tempDir, "233_Bug_Plan.md"), "# Plan", "utf-8");
    fs.writeFileSync(
      path.join(tempDir, "Design_Review_3_233_Bug_Design.md"),
      "# Report",
      "utf-8",
    );
    const rounds = collectDiskReviewRounds(config, "233_Bug_Plan.md");
    expect(rounds).toEqual([3]);
  });
});

describe("isReviewBudgetExhausted", () => {
  it("(5, 3) ⇒ true", () => {
    expect(isReviewBudgetExhausted(5, 3)).toBe(true);
  });

  it("(0, undefined) ⇒ false (budget not configured)", () => {
    expect(isReviewBudgetExhausted(0, undefined)).toBe(false);
  });

  it("(3, 0) ⇒ false (non-positive max never exhausts)", () => {
    expect(isReviewBudgetExhausted(3, 0)).toBe(false);
  });
});
