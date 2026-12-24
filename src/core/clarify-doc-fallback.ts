/**
 * @module clarify-doc-fallback
 * 264 Phase 1 (R1-Q1-A + R2-Q1-A + R2-Q2-A): state-driven fallback for the
 * human-track clarify settle stall.
 *
 * When the bound requirement document is already in the `confirmed` clarify
 * state, the owner's non-pipeline settle (wake notification or ordinary chat)
 * must not short-circuit as `non_pipeline_turn`: the document state, not the
 * last user message, is the truth source. A double-key one-shot guard
 * (`stage visit` + document content hash) keeps a failing verify from
 * re-running on every settle while re-arming on document edits or a new visit.
 *
 * Only the narrow gate lives here; the settle falls through to the EXISTING
 * verify → advance path (G5 liveness guard, confirm gate and completion gate
 * still apply). Non-confirmed states stay byte-identical.
 */

import fs from "node:fs/promises";
import path from "node:path";
import type { PipelineConfig, SessionMeta } from "../types";
import type { RuntimeCtx } from "./runtime-ctx";
import { detectSessionRole } from "./session-role";
import { computeStringHash } from "../utils/hash";
import { loadClarifyRuntimeAnchors } from "./auto-pipeline/clarify-runtime-anchors";
import { deriveClarifyForwardArgs } from "../utils/clarify-args";
import { safeWriteAuditLog } from "../utils/auditLog";

/** Machine-readable skip/trigger reasons (audit + tests). */
export type ClarifyDocFallbackReason =
  | "not_owner"
  | "not_clarify"
  | "auto_job"
  | "unbound"
  | "doc_unreadable"
  | "not_confirmed"
  | "guard_active"
  | "triggered";

export interface ClarifyDocFallbackResult {
  triggered: boolean;
  reason: ClarifyDocFallbackReason;
}

/**
 * Evaluates the clarify doc-state fallback gate and arms its one-shot stamp
 * when it triggers. Never throws; unreadable/unexpected states fail open as
 * "not triggered" and only triggered/error paths write audit rows.
 *
 * @param ctx - Runtime context (session meta + role detection)
 * @param config - Pipeline configuration (projectRoot + clarify anchors)
 * @param meta - Current session metadata
 * @returns Whether the settle should fall through to the ordinary verify path
 */
export async function maybeTriggerClarifyDocFallback(
  ctx: RuntimeCtx,
  config: PipelineConfig,
  meta: SessionMeta,
): Promise<ClarifyDocFallbackResult> {
  try {
    if (detectSessionRole(ctx).isChild) return { triggered: false, reason: "not_owner" };
    if (meta.currentStage !== "clarify") return { triggered: false, reason: "not_clarify" };
    if (meta.autoJob) return { triggered: false, reason: "auto_job" };
    const requirementDoc = meta.requirementDoc;
    if (!requirementDoc) return { triggered: false, reason: "unbound" };

    // Same resolution rule as precheckClarifyAwaitAnswer (auto-verifier).
    const docPath = path.isAbsolute(requirementDoc)
      ? requirementDoc
      : path.join(config.projectRoot, requirementDoc);
    let content: string;
    try {
      content = await fs.readFile(docPath, "utf-8");
    } catch (err) {
      await safeWriteAuditLog(
        "clarify_doc_fallback_error",
        {
          pipelineId: meta.pipelineId,
          stage: meta.currentStage,
          operation: "read_doc",
          doc: requirementDoc,
          error: err instanceof Error ? err.message : String(err),
        },
        "error",
      );
      return { triggered: false, reason: "doc_unreadable" };
    }

    // Single judgement source (INV-4): resolved runtime anchors → confirmed.
    const runtime = await loadClarifyRuntimeAnchors(config);
    const state = deriveClarifyForwardArgs(content, runtime.forward);
    if (state.kind !== "confirmed") return { triggered: false, reason: "not_confirmed" };

    // Double-key guard: same stage visit + same document hash ⇒ already fired.
    const docHash = computeStringHash(content);
    const fresh = ctx.session.getMeta() ?? meta;
    const stamp = fresh.clarifyDocFallback;
    if (stamp && stamp.stageStartTime === fresh.stageStartTime && stamp.docHash === docHash) {
      return { triggered: false, reason: "guard_active" };
    }

    ctx.session.updateMeta({
      clarifyDocFallback: {
        stageStartTime: fresh.stageStartTime,
        docHash,
        at: Date.now(),
      },
    });
    await safeWriteAuditLog("clarify_doc_fallback_triggered", {
      pipelineId: meta.pipelineId,
      stage: meta.currentStage,
      docHash,
    });
    return { triggered: true, reason: "triggered" };
  } catch (err) {
    // Closed reason set: an unexpected failure degrades to the unreadable-state
    // reason and stays fail-open (never blocks the settle).
    await safeWriteAuditLog(
      "clarify_doc_fallback_error",
      {
        pipelineId: meta.pipelineId,
        stage: meta.currentStage,
        operation: "fallback",
        error: err instanceof Error ? err.message : String(err),
      },
      "error",
    );
    return { triggered: false, reason: "doc_unreadable" };
  }
}
