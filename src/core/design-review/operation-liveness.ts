/**
 * @module design-review/operation-liveness
 * 235 D1: the ONE resolver for "is the bound design-review operation still
 * executing right now?" — the settle/advance/verify consumption points defer
 * while it is live instead of consuming `update_running` with a plan-byte
 * check (the false `no-change` deadlock root cause).
 *
 * ORDERING IS NOT OPTIONAL (DR-2-2): step A resolves the BASIS first
 * (executor_run → dispatch_state → probe), step B applies ONE bounded escape
 * to EVERY basis. A basis resolved "live" must never be returned before its
 * bound is checked, otherwise the unbounded branch (e.g. a stale
 * `run.status === "running"`) makes every later bounded branch unreachable —
 * exactly the round-2 review defect this module exists to kill.
 *
 * Bounds (all bases are bounded, none is unbounded — DR-3-6):
 * - `executor_run` / `dispatch_state` / `probe_unknown`: `spawnWaitTimeoutMs`
 *   (these are PERSISTED facts that go stale when a terminal writeback is
 *   lost; the same bound the confirm gates use).
 * - `probe_live`: `2 × spawnWaitTimeoutMs` — the probe re-samples FRESH
 *   evidence on every call, so it earns a wider bound, but it is still
 *   bounded (`probeAgentState` has no TTL and a stale registry record must
 *   not become a permanent defer reason).
 *
 * ANCHOR PRECONDITION (must be checked if the dispatch model ever changes):
 * `operation.updatedAt` is refreshed ONLY at dispatch / send_intent /
 * terminal writeback (dispatch.ts, state.ts, coordinator.ts
 * `recordOperationTerminal`); nothing periodically touches it while the
 * operation is in flight, so it equals "the dispatch moment" — the same
 * shape as `confirmGateDeferredAt` ("first deferred timestamp +
 * `spawnWaitTimeoutMs` to the degraded fallback"). If any future change
 * refreshes `updatedAt` periodically for in-flight operations, switch to a
 * dedicated anchor field (same shape as `confirmGateDeferredAt`) instead of
 * loosening any bound below.
 */

import type { DesignReviewOperation, PipelineConfig, SessionMeta } from "../../types";
import { DEFAULT_SPAWN_WAIT_TIMEOUT_MS } from "../../constants";
import { probeAgentState } from "../../utils/subagents-introspect";
import type { StageExecutorRun } from "../stage-executor/contracts";

/**
 * 235 D1 (plan A3): the DEFAULT probe — but only when a probe EXISTS. The
 * manager registry is the probe's runtime (same symbol `probeAgentState`
 * reads); when it is absent there IS no probe channel, so the caller must
 * treat the operation as having no liveness evidence at all (basis "none"),
 * NOT as "the probe could not tell" (that distinction is reserved for a
 * probe that ran and returned unknown).
 */
const MANAGER_SYMBOL = Symbol.for("pi-subagents:manager");

function probeWhenRegistryAvailable(agentId: string): "live" | "settled" | "unknown" | undefined {
  const manager = (globalThis as Record<symbol, unknown>)[MANAGER_SYMBOL] as
    | { getRecord?: unknown }
    | undefined;
  if (!manager || typeof manager.getRecord !== "function") return undefined;
  return probeAgentState(agentId);
}

/**
 * 235 D1 / DR-3-5: the RESOLVED basis of a verdict. It is the public enum, so
 * every basis the implementation can produce MUST be a member — an internal
 * variable that cannot be expressed here would make "basis is recorded
 * faithfully" (D1's success signal) unprovable in the type system.
 * `probe_live` and `probe_unknown` are distinct: only the former is fresh
 * evidence, only the latter is "the probe could not tell".
 */
export type OperationLivenessBasis =
  | "executor_run" | "dispatch_state" | "probe_live" | "probe_unknown" | "none";

export interface OperationLiveness {
  live: boolean;
  basis: OperationLivenessBasis;
  /** The bound run id/agentId when basis is "executor_run". */
  runId?: string;
  agentId?: string;
  /** True when a bounded timeout released the deferral (audited by the caller). */
  escapedByTimeout?: boolean;
  /** 235 DR-1-2: how long the deciding fact has been stale (for the escape audit). */
  elapsedMs?: number;
  /** The timeout that was applied (config.spawnWaitTimeoutMs ?? DEFAULT_SPAWN_WAIT_TIMEOUT_MS). */
  timeoutMs?: number;
  /**
   * Timestamp of the fact the verdict was measured against
   * (`operation.updatedAt ?? operation.createdAt`). Two verdicts share an
   * anchor iff they describe the SAME stale window, which is what lets the
   * escape audit suppress duplicates without hiding a genuinely new timeout.
   */
  anchorAt?: number;
}

export interface ResolveOperationLivenessInput {
  operation?: DesignReviewOperation;
  run?: StageExecutorRun;
  now?: number;
  timeoutMs?: number;
  probe?: (agentId: string) => "live" | "settled" | "unknown";
}

/**
 * Resolve the operation liveness verdict. Pure (the probe is injected; the
 * meta wrapper supplies the real one). Step A picks the basis, step B applies
 * the bound — see the module doc for why the order must not change.
 */
export function resolveOperationLiveness(input: ResolveOperationLivenessInput): OperationLiveness {
  const operation = input.operation;
  // A0: no operation → no liveness claim at all; step B does not apply.
  if (operation === undefined) {
    return { live: false, basis: "none" };
  }

  const timeoutMs = input.timeoutMs ?? DEFAULT_SPAWN_WAIT_TIMEOUT_MS;
  const probeCapMs = 2 * timeoutMs; // 235 DR-3-6: the probe channel is bounded too
  const now = input.now ?? Date.now();
  const elapsed = now - (operation.updatedAt ?? operation.createdAt);

  // ── Step A: basis resolution (never returns live by itself) ──
  let basis: OperationLivenessBasis;
  let runId: string | undefined;
  let agentId: string | undefined;
  let escapedByTimeout = false;
  let effectiveBound = timeoutMs;

  const run = input.run;
  if (run && run.binding.operationId === operation.operationId && run.status === "running") {
    basis = "executor_run";
    runId = run.binding.runId;
    agentId = run.binding.agentId;
  } else if (operation.dispatchState === "dispatched") {
    basis = "dispatch_state";
  } else if (typeof operation.agentId === "string" && operation.agentId.length > 0) {
    // Probe is the FALLBACK: only consulted when neither persisted fact speaks.
    // 235 D1 (plan A3): "无探针 ⇒ none" — when the manager registry is entirely
    // absent (a host with no subagent runtime, e.g. a bare unit-test process)
    // there IS no probe, so no liveness claim is possible. "探针不可用" (a
    // probe that RAN and could not tell) still defers as probe_unknown.
    const probeResult = input.probe
      ? input.probe(operation.agentId)
      : probeWhenRegistryAvailable(operation.agentId);
    if (probeResult === undefined) {
      // No probe at all: no liveness claim.
      return { live: false, basis: "none" };
    }
    if (probeResult === "live") {
      basis = "probe_live";
      agentId = operation.agentId;
      effectiveBound = probeCapMs;
    } else if (probeResult === "settled") {
      // Fresh probe evidence of a settled executor: release the deferral,
      // no escape needed.
      return { live: false, basis: "none", agentId: operation.agentId };
    } else {
      basis = "probe_unknown";
      agentId = operation.agentId;
    }
  } else {
    // Nothing to bind and nothing to probe: no liveness claim.
    return { live: false, basis: "none" };
  }

  // ── Step B: ONE bounded escape applied to the resolved basis ──
  if (elapsed < effectiveBound) {
    const liveness: OperationLiveness = { live: true, basis };
    if (runId !== undefined) liveness.runId = runId;
    if (agentId !== undefined) liveness.agentId = agentId;
    return liveness;
  }
  const escaped: OperationLiveness = {
    live: false,
    basis,
    escapedByTimeout: true,
    elapsedMs: elapsed,
    timeoutMs: effectiveBound,
    anchorAt: operation.updatedAt ?? operation.createdAt,
  };
  if (runId !== undefined) escaped.runId = runId;
  if (agentId !== undefined) escaped.agentId = agentId;
  return escaped;
}

/**
 * Meta wrapper: reads `meta.designReview.operation` / `meta.stageExecutorRun`
 * and probes with the real registry. Read-only — performs no meta writes.
 */
export function designReviewOperationIsLive(
  meta: SessionMeta,
  config?: Pick<PipelineConfig, "spawnWaitTimeoutMs">,
): OperationLiveness {
  return resolveOperationLiveness({
    operation: meta.designReview?.operation,
    run: meta.stageExecutorRun,
    timeoutMs: config?.spawnWaitTimeoutMs,
  });
}
