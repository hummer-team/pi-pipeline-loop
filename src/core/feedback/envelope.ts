/**
 * @module feedback/envelope
 * 238 (W10/I1): the unified executable-feedback envelope.
 *
 * Every piece of corrective feedback the plugin emits into the review/fix loop
 * must carry SIX mandatory elements — what the contract expects, what was
 * actually observed, where it was observed, what to fix, and which stage owns
 * the fix — and render them as EXACTLY SIX lines (one per field; `code` and
 * `location` are never merged).
 *
 * Per-visit marker (I1): "this visit already emitted feedback" is a META FACT,
 * not in-process state. `emitFeedback` persists `meta.lastFeedback` (keyed by
 * `stageStartTime`, the visit identity) so the hard-stop invariant survives
 * resumes and process restarts. The pure predicate `hasFeedbackForVisit`
 * reads ONLY meta — never module state.
 *
 * Layering: this module owns the audit event names
 * (`feedback_emitted` / `feedback_marker_skipped` / `feedback_incomplete`);
 * business copy (which envelope for which defect) lives with the producers in
 * the later phases.
 */

import type { PipelineStage, SessionMeta } from "../../types";
import { safeWriteAuditLog } from "../../utils/auditLog";

/** Stage that owns the fix for a piece of feedback; `"any"` = cross-stage. */
export type FeedbackOwnerStage = PipelineStage | "any";

/**
 * The unified feedback envelope (W10). All six fields are REQUIRED and must
 * be executable: an `"<unspecified>"` placeholder or empty string makes the
 * envelope incomplete (`isCompleteFeedback` ⇒ false).
 */
export interface FeedbackEnvelope {
  /** Stable machine code of the defect (e.g. `no_progress_detected`). */
  code: string;
  /** What the contract / verifier expects. */
  expected: string;
  /** What was actually observed (audited truncated to 500 chars). */
  actual: string;
  /** Where the defect was observed (file path, ledger row, tool name…). */
  location: string;
  /** Concrete fix target (path + the columns/fields allowed to change). */
  fixTarget: string;
  /** Stage that owns the fix (`"any"` when the owner is not a single stage). */
  ownerStage: FeedbackOwnerStage;
}

/** The six mandatory envelope fields, in render order. */
export const FEEDBACK_REQUIRED_FIELDS = [
  "code",
  "expected",
  "actual",
  "location",
  "fixTarget",
  "ownerStage",
] as const;

/** Placeholder sentinel: a field left as this value counts as NOT specified. */
const UNSPECIFIED_PLACEHOLDER = "<unspecified>";

/**
 * True when every one of the six mandatory fields carries real content:
 * non-empty after `trim()` and not the `<unspecified>` placeholder.
 */
export function isCompleteFeedback(env: FeedbackEnvelope): boolean {
  const values: Record<string, string> = {
    code: env.code,
    expected: env.expected,
    actual: env.actual,
    location: env.location,
    fixTarget: env.fixTarget,
    ownerStage: env.ownerStage,
  };
  return FEEDBACK_REQUIRED_FIELDS.every((field) => {
    const value = values[field];
    return typeof value === "string" && value.trim() !== "" && value.trim() !== UNSPECIFIED_PLACEHOLDER;
  });
}

/**
 * Render the envelope as EXACTLY SIX lines — one line per mandatory field,
 * each prefixed by its field name. `code` and `location` are NEVER merged.
 */
export function renderFeedback(env: FeedbackEnvelope): string {
  return [
    `code:     ${env.code}`,
    `expected: ${env.expected}`,
    `actual:   ${env.actual}`,
    `location: ${env.location}`,
    `fix:      ${env.fixTarget}`,
    `owner:    ${env.ownerStage}`,
  ].join("\n");
}

/** Maximum `actual` length persisted into the audit line (plan W10). */
const ACTUAL_AUDIT_LIMIT = 500;

/** Input shape of {@link emitFeedback}. `meta` is REQUIRED — audit must be attributable. */
export interface EmitFeedbackInput {
  envelope: FeedbackEnvelope;
  /** Owning pipeline/stage/visit context (audit attribution + marker key). */
  meta: Pick<SessionMeta, "pipelineId" | "currentStage" | "stageStartTime">;
  /**
   * Session adapter that persists the per-visit marker. OMITTED ⇒ the marker
   * write is skipped and audited (`feedback_marker_skipped`, warn).
   */
  session?: {
    updateMeta: (patch: Partial<SessionMeta>) => SessionMeta | undefined;
  };
}

/**
 * Emit one executable feedback item: audit `feedback_emitted` (attributed to
 * pipeline/stage/visit) and persist the per-visit marker `meta.lastFeedback`.
 *
 * Order guarantees (W10):
 * 1. an incomplete envelope first audits `feedback_incomplete` (warn) and
 *    THEN still emits — feedback is never silently dropped;
 * 2. the audit line carries `pipelineId` / `stage` / `stageStartTime` /
 *    `code` / `ownerStage` / `location` / `actual` (truncated 500);
 * 3. with a `session`, `meta.lastFeedback = { code, stage, stageStartTime,
 *    at }` is written; without one, `feedback_marker_skipped` (warn) is
 *    audited instead.
 */
export async function emitFeedback(input: EmitFeedbackInput): Promise<void> {
  const { envelope, meta } = input;

  if (!isCompleteFeedback(envelope)) {
    await safeWriteAuditLog(
      "feedback_incomplete",
      {
        pipelineId: meta.pipelineId ?? "",
        stage: meta.currentStage,
        code: envelope.code ?? "",
        ownerStage: envelope.ownerStage ?? "",
      },
      "warn",
      meta.pipelineId,
    );
  }

  await safeWriteAuditLog(
    "feedback_emitted",
    {
      pipelineId: meta.pipelineId ?? "",
      stage: meta.currentStage,
      stageStartTime: String(meta.stageStartTime),
      code: envelope.code,
      ownerStage: envelope.ownerStage,
      location: envelope.location,
      actual: envelope.actual.slice(0, ACTUAL_AUDIT_LIMIT),
    },
    "info",
    meta.pipelineId,
  );

  if (input.session) {
    input.session.updateMeta({
      lastFeedback: {
        code: envelope.code,
        stage: meta.currentStage,
        stageStartTime: meta.stageStartTime,
        at: Date.now(),
      },
    });
  } else {
    await safeWriteAuditLog(
      "feedback_marker_skipped",
      {
        pipelineId: meta.pipelineId ?? "",
        stage: meta.currentStage,
        stageStartTime: String(meta.stageStartTime),
        code: envelope.code,
        reason: "no session adapter provided",
      },
      "warn",
      meta.pipelineId,
    );
  }
}

/**
 * Pure read (I1): did the CURRENT visit already emit feedback?
 * The marker is keyed by the visit identity (`stageStartTime`) and travels
 * with meta across resumes/restarts. No in-process state is consulted.
 */
export function hasFeedbackForVisit(meta: Pick<SessionMeta, "lastFeedback" | "stageStartTime">): boolean {
  return meta.lastFeedback?.stageStartTime === meta.stageStartTime;
}
