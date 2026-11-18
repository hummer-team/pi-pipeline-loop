/**
 * 236 Phase 1 (CR-1-9 / CR-2-2): the granted-write LEDGER theme of the former
 * single 1182-line code-deny suite — the (ii-a) recorder semantics
 * (`readScopedWrites` / `recordScopedWrites` / `resetScopedWrites`): presence
 * vs emptiness, operation/pipeline scoping, the cap + truncation audit,
 * idempotence, lock retry and cross-operation replacement. Fixtures are shared
 * via `code-deny-test-harness.ts`; the verdict chain stays in
 * `design-review-code-deny-evidence.test.ts`.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import type { SessionMeta } from "../../types";
import {
  SCOPED_WRITE_CAP,
  SCOPED_WRITE_RECORD_ATTEMPTS,
  readScopedWrites,
  recordScopedWrites,
  resetScopedWrites,
} from "../../core/write-scope/scoped-writes";
import { __resetMemoryThrottle } from "../../utils/audit-throttle";
import { makeStrictSession, makeTestMeta } from "../helpers";
import {
  PIPELINE_ID,
  auditLines,
  makeHarness,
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

// ─── 4. the granted-write ledger ─────────────────────────────────────────────

describe("235 Phase 7: the granted-write ledger", () => {
  it("separates 'no recorder' from 'zero writes'", () => {
    const meta = makeTestMeta({ pipelineId: PIPELINE_ID });
    // Absent record ⇒ no evidence.
    expect(readScopedWrites(meta, "op-1", PIPELINE_ID)).toEqual({
      present: false,
      paths: [],
      truncated: false,
    });

    const recorded = makeTestMeta({
      pipelineId: PIPELINE_ID,
      designReviewScopedWrites: {
        operationId: "op-1",
        pipelineId: PIPELINE_ID,
        paths: [],
        recordedAt: 1,
        updatedAt: 1,
      },
    });
    // Present with an EMPTY list ⇒ "the recorder ran and granted zero writes".
    expect(readScopedWrites(recorded, "op-1", PIPELINE_ID)).toEqual({
      present: true,
      paths: [],
      truncated: false,
    });
  });

  it("self-invalidates on a foreign operation or pipeline period", () => {
    const meta = makeTestMeta({
      pipelineId: PIPELINE_ID,
      designReviewScopedWrites: {
        operationId: "op-1",
        pipelineId: PIPELINE_ID,
        paths: ["docs/a.md"],
        recordedAt: 1,
        updatedAt: 1,
      },
    });
    expect(readScopedWrites(meta, "op-2", PIPELINE_ID).present).toBe(false);
    expect(readScopedWrites(meta, "op-1", "pipe-other").present).toBe(false);
    expect(readScopedWrites(meta, "op-1", PIPELINE_ID).paths).toEqual(["docs/a.md"]);

    // A LEGACY record without a period stamp stays usable for its operation.
    const legacy = makeTestMeta({
      pipelineId: PIPELINE_ID,
      designReviewScopedWrites: {
        operationId: "op-1",
        paths: ["docs/a.md"],
        recordedAt: 1,
        updatedAt: 1,
      },
    });
    expect(readScopedWrites(legacy, "op-1", PIPELINE_ID).present).toBe(true);
  });

  it("the reset stamps an EMPTY record so the next operation starts provably clean", () => {
    const patch = resetScopedWrites("op-new", PIPELINE_ID);
    expect(patch.designReviewScopedWrites?.operationId).toBe("op-new");
    expect(patch.designReviewScopedWrites?.pipelineId).toBe(PIPELINE_ID);
    expect(patch.designReviewScopedWrites?.paths).toEqual([]);
    expect(patch.designReviewScopedWrites?.recordedAt).toBeGreaterThan(0);
  });

  it("de-duplicates and preserves the dispatch-time recordedAt", async () => {
    harness = makeHarness();
    const h = harness;
    const session = makeStrictSession(
      makeTestMeta({
        pipelineId: PIPELINE_ID,
        designReviewScopedWrites: {
          operationId: "op-1",
          pipelineId: PIPELINE_ID,
          paths: ["docs/a.md"],
          recordedAt: 111,
          updatedAt: 111,
        },
      }),
    );

    const result = await recordScopedWrites(session, "op-1", ["docs/a.md", "docs/b.md", "docs/b.md"]);
    expect(result).toBe("recorded");
    const stored = session.getMeta()!.designReviewScopedWrites!;
    expect(stored.paths).toEqual(["docs/a.md", "docs/b.md"]);
    // `recordedAt` proves WHEN the recorder first ran — never re-stamped.
    expect(stored.recordedAt).toBe(111);
    expect(stored.updatedAt).toBeGreaterThan(0);
    expect(stored.pipelineId).toBe(PIPELINE_ID);
  });

  it("caps the ledger and audits the truncation", async () => {
    harness = makeHarness();
    const h = harness;
    const session = makeStrictSession(makeTestMeta({ pipelineId: PIPELINE_ID }));
    const paths = Array.from({ length: SCOPED_WRITE_CAP + 25 }, (_v, i) => `docs/f${String(i)}.md`);

    const result = await recordScopedWrites(session, "op-cap", paths);
    expect(result).toBe("recorded");
    const stored = session.getMeta()!.designReviewScopedWrites!;
    expect(stored.paths).toHaveLength(SCOPED_WRITE_CAP);
    expect(stored.truncated).toBe(true);
    // Truncation weakens (ii-a) — it must never be silent.
    expect(auditLines(h.projectRoot, "scoped_writes_truncated")).toHaveLength(1);

    // A later call cannot re-open the cap and never re-audits the same event.
    const again = await recordScopedWrites(session, "op-cap", ["docs/late.md"]);
    expect(again).toBe("recorded");
    expect(session.getMeta()!.designReviewScopedWrites!.paths).toHaveLength(SCOPED_WRITE_CAP);
    expect(auditLines(h.projectRoot, "scoped_writes_truncated")).toHaveLength(1);
  });

  it("an idempotent re-record writes nothing and burns no attempt", async () => {
    const writes: Array<Partial<SessionMeta>> = [];
    let current = makeTestMeta({
      pipelineId: PIPELINE_ID,
      designReviewScopedWrites: {
        operationId: "op-1",
        pipelineId: PIPELINE_ID,
        paths: ["docs/a.md"],
        recordedAt: 111,
        updatedAt: 111,
      },
    });
    const session = {
      getMeta: () => current,
      updateMeta: (patch: Partial<SessionMeta>) => {
        writes.push(patch);
        current = { ...current, ...patch };
        return current;
      },
    };

    const result = await recordScopedWrites(session, "op-1", ["docs/a.md"]);
    expect(result).toBe("recorded");
    expect(writes).toHaveLength(0);
  });

  it("a busy meta lock is retried, and a final failure is audited as dropped", async () => {
    harness = makeHarness();
    const h = harness;
    // Production semantics: `updateMeta` returns undefined on a busy lock and
    // writes NOTHING.
    let attempts = 0;
    const meta = makeTestMeta({ pipelineId: PIPELINE_ID });
    const session = {
      getMeta: () => meta,
      updateMeta: (_patch: Partial<SessionMeta>) => {
        attempts += 1;
        return undefined;
      },
    };

    const result = await recordScopedWrites(session, "op-busy", ["docs/a.md"]);
    expect(result).toBe("dropped");
    expect(attempts).toBe(SCOPED_WRITE_RECORD_ATTEMPTS);
    const audits = auditLines(h.projectRoot, "scoped_write_record_dropped");
    expect(audits).toHaveLength(1);
    expect(audits[0]).toContain(`attempts=${String(SCOPED_WRITE_RECORD_ATTEMPTS)}`);
    expect(audits[0]).toContain("attemptedPaths=docs/a.md");
  });

  it("a retry re-reads the latest meta instead of overwriting a concurrent writer", async () => {
    let attempt = 0;
    let current = makeTestMeta({
      pipelineId: PIPELINE_ID,
      designReviewScopedWrites: {
        operationId: "op-1",
        pipelineId: PIPELINE_ID,
        paths: ["docs/a.md"],
        recordedAt: 111,
        updatedAt: 111,
      },
    });
    const session = {
      getMeta: () => current,
      updateMeta: (patch: Partial<SessionMeta>) => {
        attempt += 1;
        if (attempt === 1) {
          // Another writer claimed the store between read and write: the lock
          // is busy, so nothing lands and this caller must re-read.
          current = {
            ...current,
            designReviewScopedWrites: {
              ...current.designReviewScopedWrites!,
              paths: ["docs/a.md", "docs/concurrent.md"],
            },
          };
          return undefined;
        }
        current = { ...current, ...patch };
        return current;
      },
    };

    const result = await recordScopedWrites(session, "op-1", ["docs/b.md"]);
    expect(result).toBe("recorded");
    expect(attempt).toBe(2);
    // The concurrent entry survives: the merge base is the FRESH read.
    expect(current.designReviewScopedWrites!.paths).toEqual([
      "docs/a.md",
      "docs/concurrent.md",
      "docs/b.md",
    ]);
    expect(current.designReviewScopedWrites!.recordedAt).toBe(111);
  });

  it("a record from ANOTHER operation is replaced, not merged", async () => {
    let current = makeTestMeta({
      pipelineId: PIPELINE_ID,
      designReviewScopedWrites: {
        operationId: "op-old",
        pipelineId: PIPELINE_ID,
        paths: ["docs/stale.md"],
        recordedAt: 1,
        updatedAt: 1,
      },
    });
    const session = {
      getMeta: () => current,
      updateMeta: (patch: Partial<SessionMeta>) => {
        current = { ...current, ...patch };
        return current;
      },
    };

    const result = await recordScopedWrites(session, "op-new", ["docs/a.md"]);
    expect(result).toBe("recorded");
    expect(current.designReviewScopedWrites!.operationId).toBe("op-new");
    expect(current.designReviewScopedWrites!.paths).toEqual(["docs/a.md"]);
    expect(current.designReviewScopedWrites!.recordedAt).not.toBe(1);
  });
});
