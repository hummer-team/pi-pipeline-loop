/**
 * @module auto-pipeline/overlay-unattended
 * 232 Phase 4 (R2-Q3-A / R3-Q4-B): the `unattended` job key's TWO overlay
 * mappings, extracted from `config-overlay.ts` (already >1000 lines — the
 * "extract above 1000" rule).
 *
 * Locked semantics:
 * - `unattended` defaults to `true` in the schema ⇒ EVERY job (including one
 *   that never mentions the key) gets BOTH entries written while the job is
 *   live: `protect.ask=false` (the whitelist-miss popup) and
 *   `confirmOverflow="terminate"` (the violation-overflow dialog).
 * - `unattended: false` is the ONLY opt-out: an explicit `false` writes
 *   NOTHING (no entry for either path — the JSON keeps its original values).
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
 * Write the two unattended-suppression entries (or nothing on opt-out).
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
}
