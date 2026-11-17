/**
 * @module protect-audit
 * 235 Phase 0 (D4): throttled audit helpers for protection-policy relaxations.
 *
 * `auditGitignoreModifyAllowed` records every write that was GRANTED only
 * because `protect.gitignoreModify === "allow"` took the gitignore layer out
 * of MODIFY protection. The relaxation must leave a trace (D4 observability)
 * without flooding the audit log, so the emission is throttled per stage
 * (same shape as tool-guard's `auditScratch*` helpers: in-memory window
 * throttle → `safeWriteAuditLog`).
 *
 * NEVER call this on the `getProtectStateForGit` path — `git add`/`commit`
 * interception is unchanged by `gitignoreModify`, so there is nothing to log.
 */

import { safeWriteAuditLog } from "./auditLog";
import { shouldEmitWithinWindow } from "./audit-throttle";
import { AUDIT_THROTTLE_WINDOW_MS } from "../constants";
import type { PipelineStage } from "../types";
import { type GitignoreInfo, isGitignored } from "./gitignore";

/**
 * 235 D4: throttled audit for a write GRANTED by the `gitignoreModify: "allow"`
 * relaxation (key = `gitignore_modify_allowed:${stage}` — one record per stage
 * per window). Callers gate on the real trigger condition
 * (`state.gitignoreModify === "allow"` ∧ the path is gitignored); the helper
 * re-checks nothing so it stays a pure side-effect.
 */
export async function auditGitignoreModifyAllowed(
  relPath: string,
  stage: PipelineStage,
  pipelineId: string,
): Promise<void> {
  if (!shouldEmitWithinWindow(`gitignore_modify_allowed:${stage}`, AUDIT_THROTTLE_WINDOW_MS)) return;
  try {
    await safeWriteAuditLog("gitignore_modify_allowed", {
      pipelineId,
      stage,
      path: relPath,
      configKey: "protect.gitignoreModify",
    });
  } catch (err) {
    await safeWriteAuditLog(
      "tool_guard_diagnostic",
      { action: "gitignore_modify_allowed_audit_failed", stage, path: relPath, error: String(err) },
      "warn",
    );
  }
}

/**
 * 235 D4: the REAL trigger condition for the audit above, evaluated against
 * the LIVE protect state. True only when the gitignore layer WOULD have
 * refused this path and the `allow` mode let it through. The gitignore info
 * argument order follows `isGitignored(info, relPath)` (src/utils/gitignore.ts).
 */
export function isGitignoreModifyAllowedGrant(
  state: { gitignore?: GitignoreInfo | null; gitignoreModify?: "protect" | "allow" },
  relPath: string,
): boolean {
  return state.gitignoreModify === "allow" && Boolean(state.gitignore) && isGitignored(state.gitignore!, relPath);
}
