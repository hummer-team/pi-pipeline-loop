/**
 * @module guard-conflict-report
 *
 * 195 Phase 2: Shared pure functions for describing configuration conflicts
 * with actionable "next step" guidance. These functions are used by both
 * blocking guards (dispatch fail-fast, tool rejection) and non-blocking
 * warnings (read-only ∩ write intersection) so that the same configuration
 * produces byte-identical descriptions regardless of entry point.
 *
 * Consequence text is co-sourced with the circuit-breaker fact through
 * `formatViolationConsequence()`: 235 D6 made the write-domain buckets NOTIFY
 * by default, so the pre-235 "3 rejections ⇒ violation_overflow freeze" claim
 * no longer holds for them (`git_policy` / `legacy` keep the brake).
 */

import * as path from "node:path";
import type { SessionMeta, PipelineStage } from "../types";
// 222 Phase 2: the design directory is an ARGUMENT (this module never reads the
// configuration object); callers pass `docsDirsOf(config).designDir`.
import { DEFAULT_DESIGN_DIR, DEFAULT_MAX_VIOLATIONS } from "../constants";
import { getFlowState, formatAbortedNotifyText, formatFrozenReason, formatDecisionMenuHint } from "../core/flow-state";
import { isPathReadOnly } from "./protect";
import { resolveCommitDocPath, getStageDeliverableExemptions } from "../core/verify-path-resolver";
import type { DesignReviewWritePolicy } from "../core/design-review/write-policy";

/**
 * 235 D9: the fields `checkDispatchConflicts` actually consumes.
 *
 * 235 CR-1-2: `writable` is OPTIONAL in the VIEW on purpose. It is a purely
 * descriptive field that never participates in enforcement
 * (`write-policy.ts:74-78`), while `DesignReviewWritePolicy.writable` is
 * required — a `Pick` that kept it required would force every caller fixture
 * to spell out `writable: []` and would break the byte-frozen read-only
 * regression suite `src/__tests__/utils/guard-conflict-report.test.ts`
 * (`TS2322` on 8 fixture literals). Keeping it optional changes no runtime
 * behaviour: the conflict report keys its verdict on
 * `scopeDesc.startsWith("nothing")`, never on this list.
 */
type WritePolicyView =
  Pick<DesignReviewWritePolicy, "mode" | "reason" | "codeDeny">
  & { writable?: readonly string[] };

/**
 * 235 DR-3-2: the ONE consequence sentence for a write-domain refusal.
 * Co-sourced with D6: the two write-domain buckets NOTIFY by default, so the
 * pre-235 "bucket reaches 3 ⇒ violation_overflow freeze" claim is no longer
 * true for them; `git_policy`/`legacy` keep the breaker and an explicit
 * `protect.blockedWriteBreaker: "freeze"` restores it for the write buckets.
 *
 * The `DEFAULT_MAX_VIOLATIONS (${...})` literal is deliberate: the configured
 * bucket limit is unchanged by 235 — only what happens once it is reached.
 */
export function formatViolationConsequence(): string {
  return [
    `Each blocked write counts as 1 violation; DEFAULT_MAX_VIOLATIONS (${DEFAULT_MAX_VIOLATIONS}) is the bucket limit.`,
    `Consequence at the limit: the write-domain buckets (dynamic_write_scope / read_only_path) NOTIFY by default and the pipeline keeps running (notify is the default of protect.blockedWriteBreaker); git_policy / legacy still trigger the violation_overflow freeze, and an explicit protect.blockedWriteBreaker: "freeze" restores it for the write-domain buckets.`,
  ].join("\n");
}

/** 235 DR-3-2: the ONE suggested-fix sentence — never advise deleting the code-deny list. */
const WRITE_DOMAIN_FIX_HINT =
  `Suggested fix: If this overlap is unintended, narrow allowedReadOnlyPaths (or remove the path from allowedWritePaths). NOTE: a full write list (["**"]) plus a non-empty allowedReadOnlyPaths is the INTENDED shape of the read-only stages — do not delete the code-deny list to silence this warning.`;

/**
 * Describes a read-only ∩ writable path conflict.
 * Used by both warnReadOnlyWriteIntersection (non-blocking) and
 * checkDispatchConflicts (blocking) — same inputs produce identical text.
 */
export function describeReadOnlyWriteConflict(
  stageName: string,
  readOnlyPaths: string[],
  allowedWritePaths: string[],
): string {
  return [
    `Configuration conflict: allowedReadOnlyPaths ∩ allowedWritePaths overlap for stage '${stageName}'.`,
    `Conflict paths: [${readOnlyPaths.join(", ")}] overlap with write paths [${allowedWritePaths.join(", ")}].`,
    `Consequence: read-only takes priority; any write to these paths will be blocked.`,
    formatViolationConsequence(),
    WRITE_DOMAIN_FIX_HINT,
    `Next step: adjust stage '${stageName}' config so allowedReadOnlyPaths and allowedWritePaths do not overlap.`,
  ].join("\n");
}

/**
 * Describes an empty write-scope conflict during design-review.
 * Stage contract requires deliverables but the write scope resolves to nothing.
 */
export function describeEmptyWriteScopeConflict(
  stageName: string,
  writeScopeDesc: string,
): string {
  return [
    `Configuration conflict: stage '${stageName}' contract requires deliverable output but the design-review write scope is empty.`,
    `Write scope: ${writeScopeDesc}.`,
    `Consequence: the sub-agent will be spawned but unable to write any deliverable file.`,
    formatViolationConsequence(),
    `Suggested fix: adjust the design-review operation's writable file list, or exit design-review mode.`,
    `Next step: ensure the design-review write scope includes at least one path the stage contract expects.`,
  ].join("\n");
}

/**
 * Describes a frozen/blocked pipeline state for rejection messages.
 * Co-sourced with dispatch-conflict text so that the same state produces
 * byte-identical consequence wording.
 */
export function describeFrozenBlocked(meta: SessionMeta): string {
  const fs = getFlowState(meta);
  if (fs === "aborted") {
    return formatAbortedNotifyText(
      meta.currentStage,
      meta.terminateReason ?? "session_quit",
      meta.requirementDoc,
    );
  }
  // blocked or awaiting_human
  return [
    `Pipeline frozen: ${formatFrozenReason(meta)}.`,
    `Consequence: all write tools are rejected.`,
    formatViolationConsequence(),
    `Next step: ${formatDecisionMenuHint()}`,
  ].join("\n");
}

/**
 * Describes an invalid next-stage transition, echoing the legal chain.
 */
export function describeInvalidNextStage(legalChain: string[]): string {
  return [
    `Invalid nextStage: the requested target is not a legal successor of the current stage.`,
    `Legal chain: ${legalChain.join(" → ")}.`,
    `Next step: call stage_advance with a nextStage that appears in the legal chain above.`,
  ].join("\n");
}

/**
 * Describes an empty or parse-failed rule set during verification.
 * When verify.md is missing, empty, or has invalid frontmatter, the owner
 * needs actionable guidance on the only legal next step.
 */
export function describeEmptyOrInvalidRuleSet(
  stageName: string,
  rulesSource: string | undefined,
  parseError: string | undefined,
): string {
  const sourceInfo = rulesSource ? ` (source: ${rulesSource})` : '';
  
  if (parseError) {
    return [
      `Verification configuration error for stage '${stageName}'${sourceInfo}.`,
      `Issue: verify.md frontmatter parse failed — ${parseError}.`,
      `Consequence: no verification rules can be evaluated; verification cannot proceed.`,
      `Next step: fix the frontmatter syntax in verify.md. Ensure the file starts with "---" and contains valid YAML between the delimiters.`,
    ].join("\n");
  }
  
  return [
    `Verification configuration error for stage '${stageName}'${sourceInfo}.`,
    `Issue: verify.md is empty or contains no verification rules.`,
    `Consequence: no verification rules can be evaluated; verification cannot proceed.`,
    `Next step: add verification rules to verify.md (e.g., requiredFiles, requiredCommands, keywords).`,
  ].join("\n");
}

/** Result of checkDispatchConflicts when a conflict is found. */
export interface DispatchConflictResult {
  blocked: true;
  conflictType: "readonly_write" | "empty_write_scope";
  report: string;
}

/**
 * Checks for dispatch-blocking configuration conflicts before sub-agent spawn.
 * Returns null when no conflict is detected (spawn may proceed).
 *
 * Conflict i: For develop/fix stages, check if the required deliverable path
 *   (commit doc) hits read-only paths AND the Phase 1 exemption does NOT apply
 *   (i.e., requirementDoc is missing or stage is not develop/fix).
 *
 * Conflict ii: For design-review stage, check if the dynamic write scope is
 *   empty but the stage contract requires output (allowedWritePaths is configured).
 *
 * 222 Phase 2: `designDir` (default `docs/design`) determines the deliverable
 * path probed here; callers pass the resolved `docsDirsOf(config).designDir`.
 */
export async function checkDispatchConflicts(
  stage: PipelineStage,
  meta: SessionMeta,
  allowedReadOnlyPaths: string[] | undefined,
  allowedWritePaths: string[] | undefined,
  // 235 D9: the write-policy shape relaxed to the consumed fields — the
  // full policy (deliverable identity, codeDeny) satisfies it structurally.
  resolveWritePolicy: () => Promise<WritePolicyView> | WritePolicyView,
  describeScope: (policy: WritePolicyView) => Promise<string> | string,
  designDir: string = DEFAULT_DESIGN_DIR,
): Promise<DispatchConflictResult | null> {
  // Conflict i: Check if contract-required write target hits read-only AND exemption does NOT apply.
  // When requirementDoc exists: check exact deliverable path against read-only + exemption.
  // When requirementDoc is MISSING: exemption does not apply (getStageDeliverableExemptions returns []),
  // and the contract-required write target pattern is `{designDir}/*_Develop_Commit.md` (201 Phase 2, narrowed by resolveCommitDocPath).
  // Use a representative instance of that pattern to probe for pattern-level intersection.
  if (stage === "develop" || stage === "fix") {
    if (meta.requirementDoc) {
      // Exact path: resolveCommitDocPath(requirementDoc base).
      // 222 Phase 2: the base is derived with the production helper so an
      // absolute requirement path never leaks a directory into the file name.
      const reqBase = path.basename(meta.requirementDoc, ".md");
      if (reqBase) {
        const deliverablePath = resolveCommitDocPath(reqBase, designDir);
        if (allowedReadOnlyPaths?.length) {
          const exemptions = getStageDeliverableExemptions(meta, stage, designDir);
          const isExempted = exemptions.includes(deliverablePath);
          if (!isExempted && isPathReadOnly(deliverablePath, allowedReadOnlyPaths)) {
            const report = describeReadOnlyWriteConflict(
              stage,
              allowedReadOnlyPaths,
              allowedWritePaths ?? [],
            );
            return { blocked: true, conflictType: "readonly_write", report };
          }
        }
      }
    } else if (allowedReadOnlyPaths?.length) {
      // requirementDoc missing: exemption does NOT apply.
      // Contract-required write target pattern: {designDir}/*_Develop_Commit.md.
      // Probe with a representative instance — if it hits read-only, the pattern is blocked.
      const contractPatternProbe = resolveCommitDocPath("plan", designDir);
      if (isPathReadOnly(contractPatternProbe, allowedReadOnlyPaths)) {
        const report = describeReadOnlyWriteConflict(
          stage,
          allowedReadOnlyPaths,
          allowedWritePaths ?? [],
        );
        return { blocked: true, conflictType: "readonly_write", report };
      }
    }
  }


  // Conflict ii: For design-review stage, check if write scope is empty
  // BUT only if stage contract requires output (allowedWritePaths is configured)
  if (stage === "design-review" && allowedWritePaths && allowedWritePaths.length > 0) {
    const policy = await resolveWritePolicy();
    if (policy.mode !== "ordinary") {
      const scopeDesc = await describeScope(policy);
      if (scopeDesc.startsWith("nothing")) {
        const report = describeEmptyWriteScopeConflict(stage, scopeDesc);
        return { blocked: true, conflictType: "empty_write_scope", report };
      }
    }
  }

  return null;
}
