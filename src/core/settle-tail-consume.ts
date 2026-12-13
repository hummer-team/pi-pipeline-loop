/**
 * @module settle-tail-consume
 * 240 Phase 1 (Goal 1/2/5, R2-Q3=B + R3-Q1=A): the settle-tail consumption of
 * the owner `pendingSpawns` queue.
 *
 * Why the tail: the pre-240 consume ran BEFORE the liveness/verify judgements,
 * so the same settle dispatched an executor and then judged the stage without
 * seeing it (`meta` was captured at handler entry). Moving the consume into the
 * settle's existing `try/finally` makes `consume → judge` true for EVERY exit
 * path (early returns included), with the judgement points doing their own
 * hygiene re-read.
 *
 * Gate (deliberately conservative — the incident's D-B defect was "consumed
 * while frozen"):
 * - child sessions never consume (the OWNER dispatches the queue);
 * - dormant / aborted pipelines never consume;
 * - frozen pipelines never consume (drain ⊂ frozen, so a draining pipeline is
 *   covered by the same predicate).
 *
 * Fallback source (DR-1-4): the `finally` reads `ctx.session.getMeta()` ONLY.
 * An unreadable meta is a normal terminal condition → skip silently (no `rawMeta`
 * parameter, no error audit).
 */

import type { PipelineConfig, SessionMeta } from "../types";
import type { RuntimeCtx } from "./runtime-ctx";
import { detectSessionRole } from "./session-role";
import { isDormant } from "./dormancy";
import { resolveDispatchSuppression } from "./spawn-dispatch-gate";
import { createPipelineUI } from "./pipeline-ui";
import { consumePendingSpawns } from "../utils/subagent-rpc";
import { safeWriteAuditLog, writeAuditLog } from "../utils/auditLog";

/**
 * Consumes the owner pending-spawn queue at the END of a settle.
 *
 * Fail-open: a consumption error is audited (`pending_spawn_consume_error`,
 * `warn`) and never unwinds the settle — the queue is retried on the next
 * settle by design.
 *
 * @param ctx - The settle runtime context (owner session expected)
 * @param config - The pipeline configuration
 */
export async function consumePendingSpawnsAtSettleEnd(
  ctx: RuntimeCtx,
  config: PipelineConfig,
): Promise<void> {
  // Fresh read: the settle may have advanced/trimmed meta since entry.
  const meta: SessionMeta | undefined = ctx.session.getMeta();
  if (!meta) return;
  if (detectSessionRole(ctx).isChild) return;
  if (isDormant(meta) || resolveDispatchSuppression(meta).suppressed) return;
  if (!meta.pendingSpawns || Object.keys(meta.pendingSpawns).length === 0) return;

  // Notification parity (CR-1-2): the pre-240 consume notified through the
  // `output.pipelineStage`-gated `PipelineUI` instance, so a project with the
  // stage output DISABLED never saw dispatch chatter. Route it through the same
  // gate instead of calling `ctx.ui.notify` directly.
  const pipelineUi = createPipelineUI(config);

  try {
    await consumePendingSpawns(ctx.pi, config, meta, {
      ui: {
        notify: (msg: string) => {
          try {
            pipelineUi.notify(ctx, msg);
          } catch (err) {
            // Fail-open: a UI error must never block the queue drain — but it
            // must leave an error-level trace (code_spec §3/§4).
            void safeWriteAuditLog("pending_spawn_consume_notify_error", {
              pipelineId: meta.pipelineId,
              stage: meta.currentStage,
              error: err instanceof Error ? err.message : String(err),
            }, "error");
          }
        },
      },
      session: ctx.session,
      runtimeCtx: ctx,
    });
  } catch (err) {
    await writeAuditLog("pending_spawn_consume_error", {
      pipelineId: meta.pipelineId,
      stage: meta.currentStage,
      error: err instanceof Error ? err.message : String(err),
    }, "warn");
  }
}
