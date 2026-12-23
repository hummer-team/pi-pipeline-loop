/**
 * @module owner-wake
 * Phase 1 / 200_Bug (G1-1, G1-2): Terminal event-driven owner wake.
 *
 * When a subagent reaches terminal state, check if the owner should be woken
 * via pi.sendUserMessage(followUp). Wake conditions (203_Bug Phase 0:
 * reason check is a blacklist — only `stopped`/empty/unknown are exempt):
 *
 * 1. Terminal reason exempt-set: `stopped` (and explicit empty/unknown) skip wake.
 * 2. Stage attribution (218 R11): ledger entry with this agentId FIRST, else
 *    the lifecycle entry's dispatch-time stage snapshot (`started` registration).
 *    Both absent → not a stage executor, skip.
 * 3. No in-flight executors: all other activeSpawns agentIds must be non-live
 *    (probe via probeAgentState).
 * 4. Unprocessed pipeline work: pendingSpawns non-empty OR current stage not closed.
 *
 * Dedup: terminalWake: { agentId, stage, visitOrder, at } in SessionMeta.
 *
 * @see docs/design/200_Bug_plan.md#Phase 1
 */

import type { SessionMeta, PipelineStage } from "../types";
import type { DeliveryOutcome } from "./owner-delivery";
import { registerTerminalObserver, type SubagentLifecycleEntry } from "../utils/subagent-lifecycle-registry";
import { probeAgentState } from "../utils/subagents-introspect";
import { shouldEmitWithinWindow } from "../utils/audit-throttle";
import { AUDIT_THROTTLE_WINDOW_MS } from "../constants";
// 238 (W13/B2-b): the forced escalation wake reuses the confirm-gate pending
// summary (the same copy the arm point shows).
import { buildConfirmGatePendingWakeSummary } from "./confirm-gate-escalation";

/**
 * 223 Phase 0: prefix prepended to the wake summary when the terminal event
 * belongs to an auto-pipeline job (`meta.autoJob` is set). The prefixed text
 * starts with a registered `PIPELINE_TURN_SIGNATURES` entry, so the wake turn
 * is recognized as a pipeline turn by the settle gate instead of being
 * classified as ordinary chat (`agent_settled_non_pipeline_turn`), which used
 * to make the clarify auto-round seam unreachable and stall the auto pipeline.
 *
 * MUST stay identical to the "[plugin auto-settle] " entry registered in
 * `PIPELINE_TURN_SIGNATURES` (src/constants.ts) — that registration is what
 * makes this prefix trusted. Modify both together (see the maintenance note
 * on the signature list).
 */
const AUTO_WAKE_PREFIX = "[plugin auto-settle] ";

/**
 * 203_Bug Phase 0: Terminal-reason normalization switched from whitelist to
 * blacklist. Only `stopped` (plus explicit empty/unknown) are exempt from
 * waking. Any other observed reason (including the previously unchecked
 * "terminal" caused by SDK `subagents:*` payload field mismatch) proceeds to
 * activeSpawns matching; the raw value is always audited.
 */
const WAKE_EXEMPT_REASONS = new Set(["stopped"]);

/**
 * Owner wake observer dependencies.
 */
export interface OwnerWakeDeps {
  /** Read current SessionMeta */
  getMeta: () => SessionMeta | undefined;
  /** Update SessionMeta (for dedup) */
  updateMeta: (patch: Partial<SessionMeta>) => void;
  /** LEGACY fallback channel (kept for tests/embedders that predate 217). */
  sendFollowUp: (summary: string) => void;
  /** 217 F2: target-resolving delivery; preferred when present. */
  deliver?: (summary: string, meta: SessionMeta) => DeliveryOutcome;
  /** 217 Q8-A: one visible hint when delivery failed (throttled by caller). */
  notifyHint?: (stage: PipelineStage) => void;
  /** Audit log writer */
  audit: (event: string, payload: Record<string, unknown>) => void;
  /** Phase 2 / 200_Bug: Fallback path - immediate status bar refresh at terminal event */
  syncStatusBar: () => void;
}

/**
 * Module-level owner wake deps accessor.
 * Updated on every hook invocation to ensure we always have the latest session context.
 * Works around SDK limitation: no session context in global events.
 */
let _ownerWakeDeps: OwnerWakeDeps | null = null;

/**
 * Sets the owner wake deps accessor.
 * Called on every hook invocation to keep deps fresh.
 *
 * @param deps - Owner wake dependencies (null clears the accessor)
 */
export function setOwnerWakeDeps(deps: OwnerWakeDeps | null): void {
  _ownerWakeDeps = deps;
}

/**
 * Creates the started observer that invalidates a stale `terminalWake` stamp
 * when the same agentId starts a NEW run (260 Phase 3 / S2).
 *
 * The wake dedup triple is (agentId, stage, visitOrder); a reused agentId in
 * the same stage visit otherwise matches its old stamp forever. A new started
 * event is new-run evidence, so the old stamp must be dropped.
 */
export function createOwnerWakeStartedObserver(): (entry: SubagentLifecycleEntry) => void {
  return (entry: SubagentLifecycleEntry) => {
    try {
      if (!_ownerWakeDeps) return;
      const meta = _ownerWakeDeps.getMeta();
      const stamp = meta?.terminalWake;
      if (!meta || !stamp || stamp.agentId !== entry.agentId) return;
      _ownerWakeDeps.updateMeta({ terminalWake: undefined });
      _ownerWakeDeps.audit("owner_wake_stamp_invalidated", {
        agentId: entry.agentId,
        stage: stamp.stage,
        reason: "new-run",
      });
    } catch {
      // Fail-safe: observer errors must not break lifecycle registration.
    }
  };
}

/**
 * Registers the owner wake observer.
 * Called once during plugin init (owner instance only).
 *
 * @returns Cleanup function that removes the observer
 */
export function registerOwnerWakeObserver(): () => void {
  return registerTerminalObserver((entry: SubagentLifecycleEntry) => {
    try {
      if (!_ownerWakeDeps) return;
      evaluateWake(entry, _ownerWakeDeps);
    } catch {
      // Fail-safe: observer errors must not crash the pipeline
    }
  });
}

/**
 * Evaluates whether owner wake is needed for a terminal event.
 */
function evaluateWake(
  entry: SubagentLifecycleEntry,
  deps: OwnerWakeDeps,
): void {
  const meta = deps.getMeta();
  if (!meta) return;

  const { agentId, agentType, reason, stage: entryStage } = entry;
  const pipelineId = meta.pipelineId;

  // Predicate 1: 203_Bug Phase 0 — normalized blacklist. Only `stopped`
  // (and explicit empty/unknown) are exempt; every other reason proceeds to
  // activeSpawns matching. Raw value kept in the audit for observability.
  const normalizedReason = (reason ?? "").trim().toLowerCase();
  if (
    normalizedReason === ""
    || normalizedReason === "unknown"
    || WAKE_EXEMPT_REASONS.has(normalizedReason)
  ) {
    deps.audit("owner_wake_skipped", {
      agentId,
      reason: "status_exempt",
      status: reason ?? "",
      rawStatus: reason ?? "",
      pipelineId: pipelineId ?? "",
    });
    return;
  }

  // Predicate 2: stage attribution for the terminal agent.
  // 218 R11: prefer the ledger (dispatch-time evidence), then fall back to the
  // lifecycle entry's stage SNAPSHOT — written at `subagents:started`
  // registration (T0.4), i.e. at DISPATCH time. The old ledger-only lookup
  // lost the agent the moment the executor advanced its own stage (incident
  // 19:15:49: owner_wake_skipped reason=not_stage_executor ×5), and a ledger
  // cleared by the T0.5 terminal sweep would strand the wake even later.
  // The snapshot fallback is restricted to `stageAt === "dispatch"`: an
  // orphan-terminal entry's stage is the OWNER's currentStage stamped at
  // terminal time — trusting it would re-create the misattribution incident
  // (and defeat the (agentId, stage, visitOrder) dedup triple).
  // Both missing → keep skipping (fail-safe: never guess a stage).
  const activeSpawns = meta.activeSpawns ?? {};
  const ledgerStage = Object.entries(activeSpawns).find(
    ([, spawn]) => spawn.agentId === agentId,
  )?.[0] as PipelineStage | undefined;
  const dispatchStage =
    entry.stageAt === "dispatch" ? (entryStage as PipelineStage | undefined) : undefined;
  const matchingStage = ledgerStage ?? dispatchStage;

  if (!matchingStage) {
    deps.audit("owner_wake_skipped", {
      agentId,
      reason: "not_stage_executor",
      pipelineId: pipelineId ?? "",
    });
    return;
  }

  // Predicate 3: No in-flight executors (all other activeSpawns agentIds must be non-live)
  const otherAgentIds = Object.entries(activeSpawns)
    .filter(([s]) => s !== matchingStage)
    .map(([, spawn]) => spawn.agentId)
    .filter((id): id is string => !!id);

  const hasLivePeer = otherAgentIds.some((peerId) => {
    const state = probeAgentState(peerId);
    return state === "live";
  });

  if (hasLivePeer) {
    deps.audit("owner_wake_skipped", {
      agentId,
      reason: "has_live_peer",
      pipelineId: pipelineId ?? "",
    });
    return;
  }

  // Phase 2 / 200_Bug: Fallback path - immediate status bar refresh at terminal event
  // This ensures status bar updates even if main path (child context) cannot reach owner TUI
  try {
    deps.syncStatusBar();
  } catch {
    // fail-open: UI errors must not block owner wake logic
  }

  // Predicate 4: Unprocessed pipeline work
  const pendingSpawns = meta.pendingSpawns ?? {};
  const hasPendingSpawns = Object.keys(pendingSpawns).length > 0;
  const currentStageClosed = meta.summaries?.[matchingStage]?.status === "valid";

  if (!hasPendingSpawns && currentStageClosed) {
    // 238 (W13/B2-b): an UNCONSUMED confirm-gate escalation IS pending work —
    // the incident dropped the armed escalation exactly here
    // (`owner_wake_skipped reason=no_pending_work` ×3 → the session died
    // silently with a FAIL verdict undelivered). Force the escalation
    // delivery instead of skipping: notify + audit
    // `owner_wake_escalation_forced`, and on a delivered wake CONSUME the
    // credential (converted to `delivered`).
    const escalation = meta.confirmGateEscalation;
    if (escalation !== undefined) {
      deps.audit("owner_wake_escalation_forced", {
        agentId,
        stage: matchingStage,
        pipelineId: pipelineId ?? "",
        escalationStage: escalation.stage,
      });
      const summary = buildConfirmGatePendingWakeSummary(escalation.stage);
      const outcome: DeliveryOutcome = deps.deliver
        ? deps.deliver(summary, meta)
        : (() => { deps.sendFollowUp(summary); return { delivered: true, via: "deps_fallback" as const }; })();
      if (outcome.delivered) {
        const visitOrder = meta.stageVisitOrder?.length ?? 0;
        deps.updateMeta({
          terminalWake: { agentId, stage: matchingStage, visitOrder, at: Date.now() },
          confirmGateEscalation: undefined,
        });
        deps.audit("owner_wake_on_terminal", {
          agentId, stage: matchingStage, pipelineId: pipelineId ?? "", forcedBy: "confirm_gate_escalation",
        });
      } else {
        deps.audit("owner_wake_undeliverable", {
          agentId, stage: matchingStage, pipelineId: pipelineId ?? "", reason: outcome.reason ?? "escalation_delivery_failed", via: outcome.via,
        });
      }
      return;
    }
    deps.audit("owner_wake_skipped", {
      agentId,
      reason: "no_pending_work",
      pipelineId: pipelineId ?? "",
    });
    return;
  }

  // Dedup: check if we've already fired for this (agentId + stage + visitOrder)
  const visitOrder = meta.stageVisitOrder?.length ?? 0;
  const existingWake = meta.terminalWake;
  if (
    existingWake &&
    existingWake.agentId === agentId &&
    existingWake.stage === matchingStage &&
    existingWake.visitOrder === visitOrder
  ) {
    deps.audit("owner_wake_skipped", {
      agentId,
      reason: "dedup",
      pipelineId: pipelineId ?? "",
    });
    return;
  }

  // 217 F2: delivery FIRST, stamp AFTER success. The incident
  // (`pipe-1792915432897-hxekq4`) stamped `terminalWake` before delivering to
  // the wrong session, so every later terminal event hit the dedup guard
  // (`owner_wake_skipped reason=dedup` × 10) and the owner was never woken.
  const summary = buildWakeSummary(
    agentId, matchingStage, pipelineId, hasPendingSpawns,
    // 223 Phase 0: auto-pipeline jobs mark their wake turn with the trusted
    // prefix; human-track sessions keep the legacy wording byte-for-byte.
    meta.autoJob !== undefined,
  );
  const outcome: DeliveryOutcome = deps.deliver
    ? deps.deliver(summary, meta)
    : (() => { deps.sendFollowUp(summary); return { delivered: true, via: "deps_fallback" as const }; })();

  // 217 F2: a FAILED delivery must not consume the dedup stamp — a later terminal
  // event (or the stall watchdog) may still reach a live owner.
  if (!outcome.delivered) {
    const throttleKey = `owner_wake_undeliverable:${pipelineId ?? ""}:${matchingStage}`;
    if (shouldEmitWithinWindow(throttleKey, AUDIT_THROTTLE_WINDOW_MS)) {
      deps.audit("owner_wake_undeliverable", {
        agentId, stage: matchingStage, pipelineId: pipelineId ?? "",
        targetSessionFile: outcome.targetSessionFile ?? "",
        reason: outcome.reason ?? "delivery_failed",
        via: outcome.via,
      });
      try { deps.notifyHint?.(matchingStage); } catch { /* fail-open: hint must not break wake */ }
    }
    return;
  }

  deps.updateMeta({ terminalWake: { agentId, stage: matchingStage, visitOrder, at: Date.now() } });
  deps.audit("owner_wake_on_terminal", {
    agentId, agentType: agentType ?? "", stage: matchingStage, status: reason ?? "",
    pipelineId: pipelineId ?? "", visitOrder, stageName: entryStage ?? "",
    delivered: "true", via: outcome.via,
    targetSessionFile: outcome.targetSessionFile ?? "",
    actualSessionFile: outcome.actualSessionFile ?? "",
  });
}

/**
 * Builds the wake summary message for the owner.
 *
 * 223 Phase 0: `autoWake` is true only for auto-pipeline jobs. When true, the
 * FIRST part gets the `AUTO_WAKE_PREFIX` marker (making the turn a pipeline
 * turn for the settle gate); when false the wording is unchanged byte-for-byte
 * so the human track behaves exactly as before.
 */
function buildWakeSummary(
  agentId: string,
  stage: PipelineStage,
  pipelineId: string | undefined,
  hasPendingSpawns: boolean,
  autoWake: boolean,
): string {
  const parts = [
    `${autoWake ? AUTO_WAKE_PREFIX : ""}Subagent "${agentId}" (stage: ${stage}) has reached terminal state.`,
  ];

  if (hasPendingSpawns) {
    // 218 T1.4 (R4): never phrase a queued spawn as main-thread work — the
    // plugin dispatches it at the end of the turn (this wording fed the
    // incident's manual-twin spawns).
    parts.push("The plugin has queued the next stage executor and will dispatch it automatically at the end of this turn. Do not spawn it manually.");
  } else {
    parts.push("The current stage has not been closed yet.");
  }

  if (pipelineId) {
    parts.push(`Pipeline: ${pipelineId}`);
  }

  parts.push("Please review and take appropriate action.");

  return parts.join(" ");
}
