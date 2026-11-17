/**
 * @module auto-pipeline/overlay-unattended
 * 232 Phase 4 (R2-Q3-A / R3-Q4-B): the `unattended` job key's overlay
 * mappings, extracted from `config-overlay.ts` (already >1000 lines — the
 * "extract above 1000" rule). 235 D6 added the THIRD entry.
 *
 * Locked semantics:
 * - `unattended` defaults to `true` in the schema ⇒ EVERY job (including one
 *   that never mentions the key) gets ALL THREE entries written while the job
 *   is live: `protect.ask=false` (the whitelist-miss popup),
 *   `confirmOverflow="terminate"` (the violation-overflow dialog) and
 *   `protect.blockedWriteBreaker="notify"` (235 D6: no human is present to
 *   adjudicate a frozen write-domain bucket, so the unattended run pins the
 *   notify side).
 * - `unattended: false` is the ONLY opt-out: an explicit `false` writes
 *   NOTHING (no entry for any path — the JSON keeps its original values).
 * - Entries are recorded through the caller's `recordSet` like every other
 *   mapping, so they appear in the sidecar snapshot and roll back via
 *   `restoreOverlay` (`snapshot.before` per-path back-fill needs no changes).
 */

import type { AutoJobConfig } from "./job-schema";

/** The same entry-recorder shape `overlayJobOnJson` uses internally. */
export type OverlayRecordSet = (
  jobKey: string,
  configPath: string,
  target: Record<string, unknown>,
  leaf: string,
  to: unknown,
) => void;

/**
 * Write the three unattended-suppression entries (or nothing on opt-out).
 *
 * @param job         parsed job config (`unattended` is always boolean after parse)
 * @param jsonView    top-level view of the cloned pipeline JSON
 * @param jsonProtect lazily-created `protect` block accessor (field-level merge,
 *                    never a whole-block replacement — must not wipe
 *                    `allow` / `gitModify` / other undeclared fields)
 * @param recordSet   entry recorder shared with the mapping table
 */
export function applyUnattendedOverlay(
  job: AutoJobConfig,
  jsonView: Record<string, unknown>,
  jsonProtect: () => Record<string, unknown>,
  recordSet: OverlayRecordSet,
): void {
  if (job.unattended === false) return; // explicit opt-out writes NOTHING
  recordSet("unattended", "protect.ask", jsonProtect(), "ask", false);
  recordSet("unattended", "confirmOverflow", jsonView, "confirmOverflow", "terminate");
  // 235 D6: an unattended run has nobody to adjudicate the decision menu, so
  // the write-domain buckets are pinned to the notify side.
  recordSet("unattended", "protect.blockedWriteBreaker", jsonProtect(), "blockedWriteBreaker", "notify");
}
