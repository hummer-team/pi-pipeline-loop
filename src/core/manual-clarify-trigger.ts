/**
 * @module manual-clarify-trigger
 * 261 W3: plugin-owned manual-track clarify trigger at settle.
 *
 * A human clarify pipeline turn (`<doc> <n> 答` / `full-und?` / `<n>`, bare or
 * @mention form) is queued for dispatch by the plugin itself — no model spawn
 * action required. The dispatch rides the EXISTING queue channel
 * (`enqueuePendingSpawn` → settle-tail consume), so there is no second
 * dispatch path and every consume-side guard applies unchanged.
 *
 * Guard order (all must pass): owner → not frozen/dormant → doc bound →
 * human pipeline turn with a leading round token → no queued executor →
 * no live/reserved evidence → message-level dedupe (30s).
 */

import path from "node:path";
import type { PipelineConfig, SessionMeta } from "../types";
import type { RuntimeCtx } from "./runtime-ctx";
import { detectSessionRole } from "./session-role";
import { isFrozen } from "./flow-state";
import { isDormant } from "./dormancy";
import { extractLastUserMessageEntry } from "./session-state";
import { verifyOwnerWakeTurn } from "./stage-executor/turn-source";
import { resolveAgentMention, enqueuePendingSpawn } from "../utils/subagent-rpc";
import { parseClarifyTurnArgs, isBarePipelineTurn } from "../utils/clarify-args";
import { hasQueuedExecutor, scanActiveSpawnEvidence } from "../utils/spawn-evidence";
import { CLARIFY_DISPATCH_DEDUPE_MS } from "./auto-pipeline/clarify-dispatch";
import { computeStringHash } from "../utils/hash";
import { safeWriteAuditLog } from "../utils/auditLog";
import { shouldEmitWithinWindow } from "../utils/audit-throttle";
import { AUDIT_THROTTLE_WINDOW_MS } from "../constants";
import { escapeRegExp } from "../utils/regex-utils";

/** Machine-readable skip reasons (audit + tests). */
export type ManualClarifySkipReason =
  | "child"
  | "frozen"
  | "unbound"
  | "not_pipeline_turn"
  | "not_round_args"
  | "wake_turn"
  | "queued"
  | "live"
  | "dedupe";

export type ManualClarifyTriggerResult = "queued" | "skipped";

type Recognition =
  | { kind: "round"; shape: "bare" | "mention"; args: string }
  | { kind: "skip"; reason: ManualClarifySkipReason };

/**
 * Recognises a human clarify pipeline turn and extracts the LEADING round
 * token only (trailing prose is dropped — it would otherwise be concatenated
 * into the dispatched prompt by the extraArgs channel).
 */
function recognizeClarifyTurn(
  text: string,
  requirementDoc: string,
  clarifyAgent: string | null,
): Recognition {
  // Mention form: `@<agent> <doc> <args...>`.
  if (clarifyAgent) {
    const rawArgs = parseClarifyTurnArgs(text, clarifyAgent);
    if (rawArgs !== undefined) {
      const docMatch = new RegExp(`@${escapeRegExp(clarifyAgent)}\\s+(\\S+)`).exec(text);
      const docToken = docMatch?.[1];
      if (!docToken || path.normalize(docToken) !== path.normalize(requirementDoc)) {
        return { kind: "skip", reason: "not_pipeline_turn" };
      }
      const roundMatch = /^(\d+\s*答|full-und\?|\d+)/.exec(rawArgs.trim());
      if (!roundMatch) return { kind: "skip", reason: "not_round_args" };
      return { kind: "round", shape: "mention", args: roundMatch[1].trim() };
    }
  }

  // Bare form: strict regex (human track never relaxes the tail).
  if (isBarePipelineTurn(text, requirementDoc, false)) {
    // Same strict pattern as isBarePipelineTurn, now with the capture group.
    const re = new RegExp(`^${escapeRegExp(requirementDoc)}\\s*(\\d+\\s*答|full-und\\?|\\d+$)`);
    const match = re.exec(text);
    if (match) {
      return { kind: "round", shape: "bare", args: match[1].trim() };
    }
  }

  return { kind: "skip", reason: "not_pipeline_turn" };
}

/**
 * Attempts the plugin-owned manual clarify dispatch for the settling turn.
 *
 * @returns "queued" when the executor was enqueued (caller returns early so
 *   the settle-tail consume dispatches it); "skipped" otherwise.
 */
export async function maybeTriggerManualClarify(
  ctx: RuntimeCtx,
  config: PipelineConfig,
  meta: SessionMeta,
): Promise<ManualClarifyTriggerResult> {
  const skip = async (reason: ManualClarifySkipReason): Promise<ManualClarifyTriggerResult> => {
    if (
      shouldEmitWithinWindow(
        `manual_clarify_trigger_skipped:${meta.currentStage}:${reason}`,
        AUDIT_THROTTLE_WINDOW_MS,
      )
    ) {
      await safeWriteAuditLog(
        "manual_clarify_trigger_skipped",
        {
          pipelineId: meta.pipelineId,
          stage: meta.currentStage,
          reason,
        },
        "info",
      );
    }
    return "skipped";
  };

  // ① owner only (child sessions never trigger).
  if (detectSessionRole(ctx).isChild) return skip("child");
  // ② never while frozen/dormant (defensive re-check; upstream short-circuits).
  if (isFrozen(meta) || isDormant(meta)) return skip("frozen");
  // ③ requirement document must be bound.
  if (!meta.requirementDoc) return skip("unbound");

  // ④ user pipeline-turn recognition (wake turns excluded).
  const entry = extractLastUserMessageEntry(
    ctx._ctx as Parameters<typeof extractLastUserMessageEntry>[0],
  );
  if (!entry || entry.text.length === 0) return skip("not_pipeline_turn");
  if (verifyOwnerWakeTurn(entry.text, meta).matched) return skip("wake_turn");

  const clarifyAgent = resolveAgentMention(config, "clarify");
  if (!clarifyAgent) return skip("not_pipeline_turn");
  const recognition = recognizeClarifyTurn(entry.text, meta.requirementDoc, clarifyAgent);
  if (recognition.kind === "skip") return skip(recognition.reason);

  // Fresh meta read: earlier settle work may have changed queue/live state.
  const fresh = ctx.session.getMeta() ?? meta;

  // ⑤ no queued executor for clarify.
  if (hasQueuedExecutor(fresh, "clarify")) return skip("queued");
  // ⑥ no live/reserved spawn evidence (takeover reserved entries included).
  if (scanActiveSpawnEvidence(fresh.activeSpawns, clarifyAgent)) return skip("live");

  // ⑦ message-level dedupe backing store (30s window).
  const messageKey = entry.messageId ?? `hash:${computeStringHash(entry.text)}`;
  const now = Date.now();
  const last = fresh.lastManualClarifyTrigger;
  if (last && last.messageKey === messageKey && now - last.at < CLARIFY_DISPATCH_DEDUPE_MS) {
    return skip("dedupe");
  }

  // Trigger actions: clear the visit guards, reserve in-flight evidence, then
  // enqueue on the existing pending-spawn channel (no second dispatch path).
  ctx.session.updateMeta({
    spawnedStages: { ...(fresh.spawnedStages ?? {}), clarify: undefined },
    activeSpawns: { ...(fresh.activeSpawns ?? {}), clarify: undefined },
  });
  const latest = ctx.session.getMeta() ?? fresh;
  const reservedId = `manual-clarify-${now}`;
  ctx.session.updateMeta({
    activeSpawns: {
      ...(latest.activeSpawns ?? {}),
      clarify: {
        agentName: clarifyAgent,
        agentId: reservedId,
        startedAt: now,
        reserved: true,
      },
    },
  });
  // Leading space is the extraArgs concatenation contract (subagent-rpc).
  enqueuePendingSpawn(ctx.session, "clarify", clarifyAgent, ` ${recognition.args}`);
  ctx.session.updateMeta({ lastManualClarifyTrigger: { messageKey, at: now } });

  await safeWriteAuditLog(
    "manual_clarify_trigger_queued",
    {
      pipelineId: meta.pipelineId,
      stage: meta.currentStage,
      messageKey,
      argsPreview: recognition.args.slice(0, 100),
      reason: recognition.shape,
    },
    "info",
  );
  return "queued";
}
