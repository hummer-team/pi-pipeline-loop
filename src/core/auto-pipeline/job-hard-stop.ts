/**
 * @module auto-pipeline/job-hard-stop
 * 232 Phase 5 (P1-a / R4-Q1-A): the `hardStop` top-level job key — the
 * EXPLICIT, default-no-behavior-change entry for the four 227 hard-stop
 * reasons.
 *
 * Locked semantics:
 * - `hardStop` absent ⇒ `{ defaultAction: "stop", byReason: {} }` — exactly
 *   today's "always hard-stop" behaviour (zero drift).
 * - `defaultAction` accepts ONLY `"stop"` in v1 (retry exists per REASON only).
 * - `byReason` keys MUST be members of {@link HARD_STOP_REASON_KEYS}; a typo
 *   is a parse error that lists the legal values (never a silent no-op).
 * - A rule's unknown sub-keys are errors; `action` defaults `"stop"`;
 *   `budget` defaults `0` and MUST be an integer 0..HARD_STOP_RETRY_BUDGET_MAX
 *   (3) — a misconfigured job can never become an unbounded wake-up loop.
 * - `version` stays `1` (no schema bump — unknown keys in OLD plugins degrade
 *   to the hard-stop default, a fail-safe one-way door).
 *
 * Type-cycle safety: `AutoDocFailureStopReason` is imported TYPE-ONLY, so the
 * runtime import graph never forms job-schema → stop-policy → config-overlay
 * → job-schema.
 */

import type { AutoDocFailureStopReason } from "./stop-policy";
import { HARD_STOP_RETRY_BUDGET_MAX } from "../../constants";
import { asObject, applyEnumError, rejectUnknownKeys } from "./job-schema-primitives";

/** What the 227 hard-stop seam does for a reason. v1: `stop` | `retry`. */
export type HardStopAction = "retry" | "stop";

/** A per-reason override. `action:"stop"` + `budget:0` = today's behaviour. */
export interface HardStopRule {
  action: HardStopAction;
  budget: number;
}

/** Top-level `hardStop` block shape (v1). */
export interface HardStopConfig {
  defaultAction: "stop";
  byReason: Partial<Record<AutoDocFailureStopReason, HardStopRule>>;
}

/** The four 227 hard-stop reasons that MAY carry a retry override. */
export const HARD_STOP_REASON_KEYS = [
  "design_review_entry_failed",
  "design_review_manual_fail",
  "ask_reprompt_exhausted",
  "completion_gate_unsatisfied",
] as const satisfies readonly AutoDocFailureStopReason[];

const REASON_SET: ReadonlySet<string> = new Set(HARD_STOP_REASON_KEYS);

/**
 * Parse + validate the `hardStop` block.
 *
 * @returns the defaulted config, or `null` when a hard error was recorded in
 * `errors` (the caller counts `null` into its failure set — a typo must never
 * silently degrade to the default matrix).
 */
export function parseHardStop(raw: unknown, errors: string[]): HardStopConfig | null {
  // Absent ⇒ exactly today's behaviour (default = always hard-stop).
  if (raw === undefined) {
    return { defaultAction: "stop", byReason: {} };
  }
  const obj = asObject(raw);
  if (!obj) {
    errors.push('"hardStop" must be an object');
    return null;
  }
  rejectUnknownKeys(obj, ["defaultAction", "byReason"], "hardStop.", errors);

  let failed = false;
  // defaultAction — v1 accepts only "stop" (retry lives per REASON).
  if (obj.defaultAction !== undefined && obj.defaultAction !== "stop") {
    applyEnumError(errors, "hardStop.defaultAction", '"stop"', `— got ${JSON.stringify(obj.defaultAction)}`);
    failed = true;
  }

  const byReason: HardStopConfig["byReason"] = {};
  if (obj.byReason !== undefined) {
    const rules = asObject(obj.byReason);
    if (!rules) {
      errors.push('"hardStop.byReason" must be an object keyed by stop reason');
      return null;
    }
    for (const [reason, value] of Object.entries(rules)) {
      if (!REASON_SET.has(reason)) {
        errors.push(
          `"hardStop.byReason.${reason}" is not a supported stop reason (legal values: ${HARD_STOP_REASON_KEYS.join(", ")}) — not supported in this version`,
        );
        failed = true;
        continue;
      }
      const ruleObj = asObject(value);
      if (!ruleObj) {
        errors.push(`"hardStop.byReason.${reason}" must be an object ({ action, budget })`);
        failed = true;
        continue;
      }
      rejectUnknownKeys(ruleObj, ["action", "budget"], `hardStop.byReason.${reason}.`, errors);
      const rule: HardStopRule = {
        action: ruleObj.action === undefined ? "stop" : (ruleObj.action as HardStopAction),
        budget: ruleObj.budget === undefined ? 0 : (ruleObj.budget as number),
      };
      if (rule.action !== "retry" && rule.action !== "stop") {
        applyEnumError(
          errors,
          `hardStop.byReason.${reason}.action`,
          '"retry" | "stop"',
          `— got ${JSON.stringify(ruleObj.action)}`,
        );
        failed = true;
      }
      if (ruleObj.budget !== undefined
        && (typeof ruleObj.budget !== "number"
          || !Number.isInteger(ruleObj.budget)
          || ruleObj.budget < 0
          || ruleObj.budget > HARD_STOP_RETRY_BUDGET_MAX)) {
        errors.push(`"hardStop.byReason.${reason}.budget" must be an integer 0..${HARD_STOP_RETRY_BUDGET_MAX}: ${JSON.stringify(ruleObj.budget)}`);
        failed = true;
      }
      byReason[reason as AutoDocFailureStopReason] = rule;
    }
  }

  if (failed) return null;
  return { defaultAction: "stop", byReason };
}
