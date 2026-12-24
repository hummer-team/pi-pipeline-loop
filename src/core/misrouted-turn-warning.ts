/**
 * @module misrouted-turn-warning
 * 264 Phase 2 (R1-Q2-A): visible warning when a pipeline-shaped user reply
 * lands in a CHILD session (including an already-dormant old child session)
 * instead of the owner session.
 *
 * The detection point sits BEFORE the settle dormant short-circuit: old child
 * sessions are dormant, so a check near G2 would never be reached. The helper
 * only notifies + audits — it never writes meta and never moves the message
 * across sessions (no cross-session forwarding in this scope).
 */

import path from "node:path";
import type { PipelineConfig, SessionMeta } from "../types";
import type { RuntimeCtx } from "./runtime-ctx";
import type { PipelineUI } from "./pipeline-ui";
import { detectSessionRole } from "./session-role";
import { isDormant } from "./dormancy";
import { extractLastUserMessageEntry } from "./session-state";
import { resolveAgentMention } from "../utils/subagent-rpc";
import { parseBarePipelineTurn, parseClarifyMention, parseClarifyRoundArgs } from "../utils/clarify-args";
import { parsePipelineIdMarker } from "../utils/pipeline-id-marker";
import { computeStringHash } from "../utils/hash";
import { shouldEmitWithinWindow } from "../utils/audit-throttle";
import { AUDIT_THROTTLE_WINDOW_MS } from "../constants";
import { safeWriteAuditLog } from "../utils/auditLog";

/**
 * Identifies a pipeline-shaped turn and returns the document token it
 * references, or null when the text is not a pipeline turn.
 * Reuses the single-source parsers from clarify-args (no second regex).
 */
function identifyReferencedDoc(text: string, clarifyAgent: string | null): string | null {
  if (clarifyAgent) {
    const mention = parseClarifyMention(text, clarifyAgent);
    if (mention) {
      return parseClarifyRoundArgs(mention.args) !== undefined ? mention.doc : null;
    }
  }
  // Bare form: the leading token must be the referenced `.md` document, and
  // the shared strict parser must accept the whole message as a turn.
  const firstToken = text.trimStart().split(/\s+/)[0] ?? "";
  if (!firstToken.endsWith(".md")) return null;
  return parseBarePipelineTurn(text, firstToken, false) !== null ? firstToken : null;
}

/**
 * Warns (TUI notify + audit) when a child session receives a pipeline-shaped
 * reply that belongs to another document or to an already-dormant session.
 * Never throws (fail-open: error audit only, no meta write, no forwarding).
 *
 * @param ctx - Runtime context (role detection + session branch access)
 * @param config - Pipeline configuration (clarify agent mention resolution)
 * @param meta - Current session metadata (bound document + dormant state)
 * @param ui - Pipeline UI used for the user-visible warning
 */
export async function maybeWarnMisroutedPipelineTurn(
  ctx: RuntimeCtx,
  config: PipelineConfig,
  meta: SessionMeta,
  ui: PipelineUI,
): Promise<void> {
  try {
    if (!detectSessionRole(ctx).isChild) return;
    const entry = extractLastUserMessageEntry(
      ctx._ctx as Parameters<typeof extractLastUserMessageEntry>[0],
    );
    if (!entry || entry.text.length === 0) return;
    const text = entry.text;

    // Own dispatch prompt for THIS pipeline is not a user reply.
    if (parsePipelineIdMarker(text) === meta.pipelineId) return;

    const clarifyAgent = resolveAgentMention(config, "clarify");
    const referencedDoc = identifyReferencedDoc(text, clarifyAgent);
    if (!referencedDoc) return;

    const dormant = isDormant(meta);
    const boundDoc = meta.requirementDoc ?? "";
    const docMismatch = path.normalize(referencedDoc) !== path.normalize(boundDoc);
    if (!docMismatch && !dormant) return;

    if (
      !shouldEmitWithinWindow(
        `misrouted_pipeline_turn:${meta.pipelineId}:${computeStringHash(text)}`,
        AUDIT_THROTTLE_WINDOW_MS,
      )
    ) {
      return;
    }

    ui.notify(
      ctx,
      `This reply belongs to the pipeline of ${referencedDoc}. Please enter it in the main (owner) session.`,
    );
    await safeWriteAuditLog("misrouted_pipeline_turn_warned", {
      pipelineId: meta.pipelineId,
      referencedDoc,
      boundDoc,
      dormant,
      messagePreview: text.substring(0, 100),
    });
  } catch (err) {
    await safeWriteAuditLog(
      "misrouted_turn_warning_error",
      {
        pipelineId: meta.pipelineId,
        stage: meta.currentStage,
        error: err instanceof Error ? err.message : String(err),
      },
      "error",
    );
  }
}
