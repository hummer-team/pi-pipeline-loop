/**
 * @module index
 * Main entry point for @earendil-works/pi-pipeline.
 * Exports the `createPipeline` factory function and all public types.
 */

import type { PipelineConfig, ExtensionAPI, ExtensionFactory, ExecFn, ExecOptions, AuditLogLevel } from "./types";
import type { ExtensionContext, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { CONFIG_DIR_NAME, TEMPLATE_DIR, AUDIT_THROTTLE_WINDOW_MS } from "./constants";
import { initAuditLog } from "./utils/auditLog";
import { buildRuntimeCtx } from "./core/runtime-ctx";

import { parseCommandArgs } from "./utils/command-args";
// Phase 2 / 177 (D4): event-driven subagent availability latch
import { wireSubagentsReadyListener } from "./utils/subagent-availability";
import { wireSubagentLifecycleListeners, setOwnerMetaAccessor, registerTerminalObserver, registerStartedObserver } from "./utils/subagent-lifecycle-registry";
// 271 Phase 1 (H2): pre-clear capture of the dispatch fact — the ledger clears
// `activeSpawns` before the seam judges, so the fact is taken while it exists.
import {
  createDispatchFactCaptureObserver,
  setDispatchFactCaptureMetaReader,
} from "./core/dispatch-fact-capture";
// 218 P0 (T0.3–T0.5): the spawn ledger — three-source `activeSpawns` writer,
// terminal observer (subscribed HERE, AFTER the wake observer — order is a
// contract; 218 round-3 review #7 converges the connection point to this sole
// assembly site) and the TTL/restart reconciliation sweep.
import {
  setSpawnLedgerConfig,
  setSpawnLedgerSession,
  createSpawnLedgerTerminalObserver,
  reconcileActiveSpawns,
  setExecutorVanishArmHook,
} from "./utils/spawn-ledger";
import { shouldEmitWithinWindow } from "./utils/audit-throttle";
import { registerOwnerWakeObserver, setOwnerWakeDeps, createOwnerWakeStartedObserver } from "./core/owner-wake";
import {
  createDeferredAdvanceTerminalObserver,
  setDeferredAdvanceDeps,
  retryDeferredAdvance,
  reportExecutorVanished,
} from "./core/deferred-advance";
import { createStageAdvancer, routeReviewFailAuto } from "./core/stage-advancer";
import { sendTrustedOwnerWake } from "./core/stage-executor/turn-source";
import { registerOwnerEscalationObserver, setOwnerEscalationDeps } from "./core/owner-escalation";
// 217 Phase 0 (T0.4): per-session delivery-handle registry + target-resolving
// delivery service (F1/F2 — wake the OWNER, not the last hook runner).
import { registerOwnerDelivery } from "./core/owner-delivery-registry";
import { deliverOwnerWake } from "./core/owner-delivery";
// 217 Phase 1 (T1.3): pending-spawn stall watchdog deps + enqueue-side hook.
import { setPendingSpawnStallDeps, armPendingSpawnStall } from "./core/pending-spawn-stall";
// 271 Phase 2 (H1): one-shot delayed watchdog for an executor that vanishes
// without a terminal lifecycle event; armed on dispatch, reports into the seam.
import {
  setExecutorVanishWatchdogDeps,
  armExecutorVanishWatchdog,
} from "./core/executor-vanish-watchdog";
import { deliverOwnerWakeOnce } from "./core/owner-wake-dedupe";
import { detectSessionRole } from "./core/session-role";
// 218 Phase 3 (T3.2): the owner per-hook self-heal reads the frozen flow state.
import { getFlowState } from "./core/flow-state";
import { createPipelineUI, syncStageStatusBar } from "./core/pipeline-ui";
import { validateSubagentCreated, setOwnerSessionAccessor } from "./utils/subagent-identity";
// Phase 0 (189): DI handler for fix-executor completion (breaks circular dependency)
import { setFixExecutorCompletedHandler, setDesignReviewTerminalHandler, setPendingSpawnStallHook, setOwnerWakeOnceHook } from "./utils/subagent-rpc";
// 218 Phase 3 (T3.5): the resume-dispatch seam installed by the composition root.
import { setResumeDispatchHandler } from "./core/resume-dispatch";
import { handleFixExecutorCompleted } from "./core/fix-executor-completion";
// 192 Phase 1: DI handler for design-review operation terminal evidence
import { handleDesignReviewOperationTerminal } from "./core/design-review/coordinator";


// Session lifecycle and prompt injection
import { createSessionStarter } from "./core/session-starter";
import { createPromptInjector } from "./core/prompt-injector";
// 210 Phase 7: message_end usage recorder.
import { createUsageRecorder } from "./core/usage-recorder";

// Tool safety and loop circuit breaker
import { createToolGuard } from "./core/tool-guard";
import { createLoopBreaker } from "./core/loop-breaker";

// Stage management tools
import { createLoopChecker } from "./core/loop-checker";
import { createPipelineState } from "./core/pipeline-state";

// Orchestration tools
import { createGenerateSummary } from "./tools/generate-summary";
import { createValidateSummary } from "./tools/validate-summary";
import { createPipelineHandoff } from "./tools/pipeline-handoff";
import { createPipelineVerify } from "./tools/pipeline-verify";

// Commands
import { createPipelineStatusCommand } from "./commands/pipeline-status";
import { createPipelineStartCommand, dispatchAfterResume } from "./commands/pipeline-start";
import { createPipelineInitCommand } from "./commands/pipeline-init";
import { createPipelineQuitCommand } from "./commands/pipeline-quit";
import { createPipelineResumeCommand } from "./commands/pipeline-resume";
import { createPipelineArchiveCommand } from "./commands/pipeline-archive";
// 219 Phase 4: /pipeline-auto (job menu + internal --next continuation).
import { createPipelineAutoCommand } from "./commands/pipeline-auto";
import { createPipelineCodeScanCommand } from "./commands/pipeline-code-scan";

// Agent settled and session shutdown lifecycle hooks
import { createAgentSettled } from "./core/agent-settled";
import { createSessionShutdown } from "./core/session-shutdown";
// 210 Phase 2: stage watchdog progress consumer wired into the leaf sink.
import { touchStageProgress } from "./core/stage-watchdog";
import { setStageProgressReporter } from "./utils/stage-progress-sink";

// JSON config loader
import { loadJsonConfig, resolvePipelineConfig } from "./core/json-config-loader";
import * as fsSync from "node:fs";
import * as pathMod from "node:path";

// ─── Factory Function ────────────────────────────────────────────────────────

/**
 * Creates a pipeline extension for the Pi agent.
 *
 * @deprecated Use {@link createPipelineFromJson} instead, which accepts a
 * pipeline_loop.json config file and provides sensible defaults for all stages.
 *
 * Accepts a project-specific `PipelineConfig` that maps each of the 7 pipeline
 * stages to its agent, skill, tool restrictions, and transition rules.
 * Returns an `ExtensionFactory` that registers all hooks, tools, and commands
 * directly with the Pi SDK via the ExtensionAPI.
 *
 * @param config - The pipeline configuration provided by the consuming project
 * @returns An `ExtensionFactory` to be invoked by the Pi SDK at extension load time
 *
 * @example
 * ```ts
 * import { createPipeline } from "@earendil-works/pi-pipeline";
 *
 * export default createPipeline({
 *   projectRoot: __dirname,
 *   stages: {
  *     clarify: { agentPath: ".pi/agents/clarify.md", skillPath: "design-und/SKILL.md", ... },
 *     // ... all 7 stages
 *   },
 * });
 * ```
 */
export function createPipeline(config: PipelineConfig): ExtensionFactory {
  return async (pi: ExtensionAPI): Promise<void> => {
    // Initialize audit log directory (resolves path + creates if needed)
    await initAuditLog(config);

    // 210 Phase 2: wire the stage-progress sink (requirement 5.4 whitelist).
    // `utils/` modules report `spawn` and child-terminal `settle` events through
    // that leaf module because a runtime `utils → core` import is forbidden by
    // the static guard in subagent-rpc.test.ts (Phase 0 / 189). Registering the
    // consumer here (composition root) keeps `stage-watchdog` side-effect free;
    // the call is idempotent (same function pointer) and never fails.
    setStageProgressReporter(touchStageProgress);

    // Wrap pi.exec() as ExecFn for DI into verifiers (avoids child_process.execSync)
    const execFn: ExecFn | undefined = pi.exec
      ? async (cmd: string, args: string[], cwd: string, opts?: ExecOptions) => {
          const result = await pi.exec!(cmd, args, {
            cwd,
            ...(opts?.timeoutMs !== undefined ? { timeout: opts.timeoutMs } : {}),
            ...(opts?.signal ? { signal: opts.signal } : {}),
          });
          return {
            stdout: result.stdout,
            stderr: result.stderr,
            code: result.code,
            killed: result.killed,
          };
        }
      : undefined;

    // Phase 2 / 177 (D4): subscribe to the `subagents:ready` availability
    // announcement. The latch replaces timeout-based ping probing; when false,
    // spawn paths fall back immediately (zero dead wait).
    wireSubagentsReadyListener(pi);

    // Phase 0 / 200_Bug (G2-1, G2-2): subscribe to subagent lifecycle events
    // and maintain the in-memory registry for wake-up diagnostics.
    wireSubagentLifecycleListeners(pi);

    // 218 P0 (T0.3): install the factory-scoped config so the ledger can
    // resolve agent name → stage without hardcoded stage lists.
    setSpawnLedgerConfig(config);

    // Phase 1 / 200_Bug (G1-1, G1-2): register owner wake observer
    // When a subagent reaches terminal state, check if owner should be woken
    registerOwnerWakeObserver();
    // 260 Phase 3 (S2): a new started run of the same agentId invalidates the
    // stale terminalWake dedup stamp (owner deps are refreshed per owner hook).
    registerStartedObserver(createOwnerWakeStartedObserver());

    // 271 Phase 1 (H2): the dispatch-fact capture observer runs FIRST of the
    // three — it reads `activeSpawns` for the agentId before the ledger observer
    // clears it; the seam then consumes the captured fact.
    registerTerminalObserver(createDispatchFactCaptureObserver());
    // 218 P0 (T0.5): terminal ledger clearing runs AFTER the wake decision.
    // Terminal observers fire synchronously in insertion order — registering
    // this first would empty `activeSpawns` before `evaluateWake` predicates
    // 2/3 read it, making wake behavior depend on registration order.
    // 218 round-3 review #7: the ledger only EXPORTS the callback; the
    // subscription belongs to this composition root, keeping the utils/
    // dependency one-way (registry → ledger, never the reverse).
    registerTerminalObserver(createSpawnLedgerTerminalObserver());
    // 260 Phase 2 (S1, R1): the deferred-advance seam runs AFTER the ledger
    // observer — the ledger must clear the liveness evidence before the seam
    // judges `checkExecutorExitLiveness().live === false`.
    registerTerminalObserver(createDeferredAdvanceTerminalObserver());

    // 203_Bug Phase 0 (RC1): the owner escalation observer is NOT registered
    // here. Owner and child sessions share this module in the same process, and
    // the role is only knowable from a runtime ctx — registering unconditionally
    // would subscribe the child too (duplicate wakes on a shared bus) and the
    // child's hook would overwrite the module-level deps. Registration is
    // deferred to the first OWNER hook invocation (see the hook bridge below).

    // Phase 0 (189): register fix-executor-completion handler via DI.
    // Breaks circular dependency: utils/subagent-rpc no longer imports core modules.
    setFixExecutorCompletedHandler(handleFixExecutorCompleted);

    // 218 Phase 3 (T3.5, Q13-A): wire the resume-dispatch seam. The flow-state
    // resume branch invokes this EXACTLY ONCE per resume decision (menu,
    // policy unfreeze or --force-resume) so the stage executor always starts
    // after unfreeze — core may not import commands/pipeline-start directly.
    setResumeDispatchHandler(async (rctx, cfg, freshMeta) => {
      await dispatchAfterResume(rctx, cfg, createPipelineUI(cfg), freshMeta, freshMeta.requirementDoc ?? "");
    });

    // 192 Phase 1 (task 8): register the design-review operation-terminal
    // handler via the same DI precedent. The RPC lifecycle watcher records
    // completion evidence for the CURRENT operation only; the child never
    // advances stages itself — the owner settle chain re-verifies.
    setDesignReviewTerminalHandler(handleDesignReviewOperationTerminal);

    // G4 (188): validate spawned subagent type against pipeline stage config.
    // subagents:created fires for Agent-tool spawns only (not RPC spawns from this plugin).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if ((pi as any).events?.on) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (pi as any).events.on("subagents:created", async (event: { id: string; type: string; description?: string; isBackground?: boolean }) => {
        await validateSubagentCreated(event, config, pi);
      });
    }

    // ── Hooks registration (bridge: SDK (event, ctx) → internal RuntimeCtx) ──
    // 203_Bug Phase 0 (RC1): lazy, owner-scoped observer registration flag.
    // The first owner hook attaches the escalation observer; child sessions
    // never register it (role gate below).
    let ownerEscalationObserverAttached = false;
    const hooks = [
      // 235 D10 (DR-1-1): execFn forwarded into session start so design-review
      // update dispatch can sample the code-deny git baseline.
      createSessionStarter(config, { execFn }),
      // 210 Phase 0: execFn injected here (consumed by Phase 6 review change
      // evidence) — same wrapped pi.exec() the verifiers use.
      createPromptInjector(config, { execFn }),
      createToolGuard(config, { execFn }),
      createLoopBreaker(config),
      createAgentSettled(config, { execFn }),
      createSessionShutdown(config),
      // 210 Phase 7: per-stage model/token/cost aggregation from message_end
      // (R2 record-only; always-on, no config switch, no meta writes per message).
      createUsageRecorder(),
    ];
    for (const h of hooks) {
      // TSDoc: event type cast — internal Hook uses string event names,
      // SDK uses overloaded typed events. Cast needed for generic registration.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (pi.on as any)(h.event, async (event: unknown, ctx: ExtensionContext) => {
        const rctx = buildRuntimeCtx(pi, ctx, event as Record<string, unknown>, config);

        // 203_Bug Phase 0 (RC1): owner/child role gate for escalation wiring.
        // Fail-open on detection errors (conservative: treat as owner).
        let isChildSession = false;
        try {
          isChildSession = detectSessionRole(rctx).isChild;
        } catch {
          isChildSession = false;
        }

        // G4 (188): update the module-level owner session accessor so that
        // validateSubagentCreated (triggered by the global subagents:created
        // event, which has no per-session ctx) can read the owner session's
        // currentStage through the real ExtensionContext.sessionManager path.
        // Updated on every hook invocation — always reflects latest state.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        setOwnerSessionAccessor(
          () => rctx.session.getMeta(),
          {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            events: (pi as any).events,
            ui: ctx.ui ? { notify: (msg: string) => ctx.ui.notify(msg) } : undefined,
          },
        );


        // Phase 0 / 200_Bug (G2-1): update the lifecycle registry meta accessor
        // so event handlers can read currentStage/pipelineId from the owner session.
        setOwnerMetaAccessor(() => rctx.session.getMeta());

        // Phase 1 / 200_Bug (G1-1, G1-2): update owner wake deps
        // so the observer can read session meta and send followUp messages.
        // 203_Bug Phase 0: the same wake/audit/status-bar channels are shared
        // with owner-escalation deps (same-source data, one set of callbacks).
        // 211 Phase 1: `wakeFollowUp` now REPORTS delivery (`true`/`false`) so
        // the escalation channel can fall back to a visible hint on failure;
        // OwnerWakeDeps keeps a `void` return type (still assignable).
        // 217 Phase 0 (T0.4): `rawFollowUp` is THIS session's raw send channel;
        // `wakeFollowUp` first tries the registry-resolved owner target and
        // falls back to this session's raw sender only when nothing resolves.
        const rawFollowUp = (summary: string): boolean => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const send = (pi as any).sendUserMessage as
            | ((msg: string, opts?: Record<string, unknown>) => unknown)
            | undefined;
          if (!send) {
            // 211 Phase 1: a missing delivery channel is also a FAILED wake —
            // observable, and callers learn they must fall back.
            const meta = rctx.session.getMeta();
            wakeAudit("owner_wake_escalation_failed", {
              pipelineId: meta?.pipelineId ?? "unknown",
              stage: meta?.currentStage ?? "unknown",
              error: "sendUserMessage unavailable",
            }, "warn");
            return false;
          }
          try {
            send(summary, { deliverAs: "followUp" });
            return true;
          } catch (err) {
            // Fail-safe: sendUserMessage errors must not crash the pipeline.
            // 208 (J5): wake failures stay observable via audit.
            const meta = rctx.session.getMeta();
            wakeAudit("owner_wake_escalation_failed", {
              pipelineId: meta?.pipelineId ?? "unknown",
              stage: meta?.currentStage ?? "unknown",
              error: err instanceof Error ? err.message : String(err),
            }, "warn");
            return false;
          }
        };
        // 217 Phase 0 (T0.4): registry-first routing — resolve the owner target
        // from run evidence (194 C3 binding → last non-child registration) and
        // only fall back to THIS session's raw sender when nothing resolves.
        const wakeFollowUp = (summary: string): boolean =>
          deliverOwnerWake(summary, rctx.session.getMeta(), () => rawFollowUp(summary)).delivered;
        // Review observation 1: optional audit level (default "info") keeps all
        // pre-211 event levels unchanged; `owner_wake_escalation_failed` is
        // written at "warn" so the guide event table stops drifting.
        const wakeAudit = (event: string, payload: Record<string, unknown>, level?: AuditLogLevel): void => {
          try {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const auditLog = require("./utils/auditLog");
            auditLog.safeWriteAuditLog(event, payload, level);
          } catch {
            // Fail-safe: audit errors must not crash the pipeline
          }
        };
        const wakeSyncStatusBar = () => {
          try {
            syncStageStatusBar(createPipelineUI(config), rctx);
          } catch {
            // Fail-safe: UI errors must not crash the pipeline
          }
        };

        // 217 Phase 0 (T0.4, F1): every session registers its OWN delivery
        // handle. Re-registration on each hook invocation refreshes recency;
        // child sessions register too (their handle participates in
        // `run_binding` hits) but NEVER become fallback targets (`isChild`).
        registerOwnerDelivery({
          sessionFile: rctx.selfSessionFile ?? "",
          isChild: isChildSession,
          getMeta: () => rctx.session.getMeta(),
          sendFollowUp: rawFollowUp,
          notify: (message) => { try { rctx.ui.notify(message); } catch { /* fail-open */ } },
          audit: (event, payload) => wakeAudit(event, payload),
        });

        // 218 Phase 3 (T3.2, Q11-B): self-heal. The PERSISTENT pending flag is
        // the retry token — a lost delivery / owner restart / unregistered
        // handle converges here. `agent_settled` is EXCLUDED: that hook
        // presents the menu itself (and clears the flag), so waking there
        // would produce a spurious followUp every settle. Delivery shares the
        // owner-turn dedup key, so one turn re-wakes at most once.
        if (!isChildSession && h.event !== "agent_settled") {
          const healMeta = rctx.session.getMeta();
          if (healMeta?.menuEscalationPending === true && getFlowState(healMeta) === "blocked") {
            const summary = `Pipeline is still blocked at stage "${healMeta.currentStage}". The decision menu will appear when this turn ends.`;
            const wake = deliverOwnerWakeOnce(
              rctx.session,
              healMeta,
              summary,
              "selfheal",
              // 218: this IS the owner session, so its own raw sender is a
              // valid last resort when the registry resolves nothing.
              () => rawFollowUp(summary),
            );
            if (!wake.deduped) {
              wakeAudit(
                wake.outcome.delivered ? "menu_escalation_selfheal" : "owner_wake_escalation_skipped",
                {
                  pipelineId: healMeta.pipelineId,
                  stage: healMeta.currentStage,
                  delivered: String(wake.outcome.delivered),
                  reason: wake.outcome.reason ?? "",
                },
              );
            }
          }
        }
        // 217 Phase 0 (F1): the wake WRITER side (module-level deps) is
        // owner-scoped now — same gate shape as the escalation deps below.
        // A child-bound deps snapshot would aim terminal delivery at the child
        // session and leave the owner unwoken (the 217 incident).
        if (!isChildSession) {
          // 218 P0 (T0.3/T0.5): owner-scoped ledger writer + throttled TTL/
          // restart reconciliation. Child hooks never install the writer (the
          // ledger belongs to the owner session); reconcile is a pure sweep
          // over `activeSpawns` (probe live/settled, TTL for unknown).
          setSpawnLedgerSession({
            getMeta: () => rctx.session.getMeta(),
            updateMeta: (patch) => rctx.session.updateMeta(patch),
          });
          // 271 Phase 1 (H2): owner-scoped meta reader for the pre-clear
          // dispatch-fact capture (child sessions never install it).
          setDispatchFactCaptureMetaReader(() => rctx.session.getMeta());
          const reconcileMeta = rctx.session.getMeta();
          if (
            reconcileMeta?.pipelineId &&
            shouldEmitWithinWindow(
              `spawn-ledger-reconcile:${reconcileMeta.pipelineId}`,
              AUDIT_THROTTLE_WINDOW_MS,
            )
          ) {
            try {
              reconcileActiveSpawns();
            } catch {
              // Fail-safe: reconciliation must never break the hook chain.
            }
          }
          setOwnerWakeDeps({
            getMeta: () => rctx.session.getMeta(),
            updateMeta: (patch) => rctx.session.updateMeta(patch),
            sendFollowUp: wakeFollowUp,
            // 217 F2: target-resolving delivery; preferred over raw sendFollowUp.
            deliver: (summary, meta) => deliverOwnerWake(summary, meta, () => rawFollowUp(summary)),
            // 217 Q8-A: one visible hint when delivery failed (throttled above).
            notifyHint: (stage) => { try { rctx.ui.notify(`${stage} confirmation is still pending. If no dialog appears, run /pipeline-resume.`); } catch { /* fail-open */ } },
            audit: wakeAudit,
            // Phase 2 / 200_Bug: fallback path - immediate status bar refresh at terminal event
            syncStatusBar: wakeSyncStatusBar,
          });
          // 260 Phase 2 (S1/S5b): deferred-advance seam deps (owner rctx closure).
          setDeferredAdvanceDeps({
            getMeta: () => rctx.session.getMeta(),
            updateMeta: (patch) => rctx.session.updateMeta(patch),
            getConfig: () => config,
            retryAdvance: (record) =>
              retryDeferredAdvance({
                config,
                ctx: rctx,
                record,
                ui: createPipelineUI(config),
                ...(execFn ? { verificationOptions: { execFn } } : {}),
              }),
            routeReviewFail: async (meta) => {
              await routeReviewFailAuto(config, rctx, meta, createPipelineUI(config), {
                reason: "review fail declared (deferred, routed at terminal)",
              });
            },
            notify: (message) => {
              try {
                rctx.ui.notify(message);
              } catch {
                // fail-open: UI errors must not break the seam
              }
            },
            sendFollowUp: (message) => {
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const send = (rctx.pi as any)?.sendUserMessage as
                | ((msg: string, opts?: Record<string, unknown>) => unknown)
                | undefined;
              if (typeof send !== "function") return false;
              try {
                send(message, { deliverAs: "followUp" });
                return true;
              } catch {
                return false;
              }
            },
            hasFollowUpChannel: () => {
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              return typeof (rctx.pi as any)?.sendUserMessage === "function";
            },
            sendTrustedWake: async (meta) => {
              const run = meta.stageExecutorRun;
              if (!run || run.terminalConsumed || run.pendingWakeId !== undefined) return false;
              const res = await sendTrustedOwnerWake({
                pi: rctx.pi,
                session: rctx.session,
                config,
                run,
                status: run.status,
              });
              return res.sent;
            },
            audit: wakeAudit,
          });
        }

        // 217 Phase 1 (T1.3, F3): pending-spawn stall watchdog assembly.
        // Deps are refreshed per hook invocation (`fire` re-reads them); the
        // enqueue-side hook is armed by BOTH roles because the child route
        // (`stage_spawn_routed_to_owner`) is where an unconsumed queue is born.
        // Delivery resolves through the registry (owner first, never the child).
        //
        // 240 Phase 2 (Goal 3): deps are OWNER-SCOPED. A child hook used to
        // overwrite them with its own (short-lived) session, so after the child
        // quit `deps.getMeta()` failed and the watchdog went silent. Installed
        // once by the owner; `fire` additionally resolves the live owner handle
        // from the registry, so a stale deps can no longer silence a stall.
        if (!isChildSession) {
          setPendingSpawnStallDeps({
            getMeta: () => rctx.session.getMeta(),
            getConfig: () => config,
            deliver: (summary, meta) => deliverOwnerWake(summary, meta, () => rawFollowUp(summary)),
            fallbackNotify: (_stage, message) => { try { rctx.ui.notify(message); } catch { /* fail-open */ } },
            audit: wakeAudit,
            // 218 Q23-A: the stall watchdog stamps the authorization fields onto
            // the queue entry (`fire` only runs against the fresh entry it just
            // re-read, and updateMeta replaces only the top-level key).
            updateMeta: (patch) => rctx.session.updateMeta(patch),
          });
          // 271 Phase 2 (H1): executor-vanish watchdog deps, OWNER-SCOPED for
          // the same reason as the stall watchdog above. No notify channel by
          // design — the watchdog stays silent; the seam's wake path speaks.
          setExecutorVanishWatchdogDeps({
            getMeta: () => rctx.session.getMeta(),
            getConfig: () => config,
            audit: wakeAudit,
            reportVanished: (fact) => {
              void reportExecutorVanished(fact);
            },
          });
        }
        setPendingSpawnStallHook(
          (stage, requestedAt) =>
            armPendingSpawnStall(rctx.session.getMeta()?.pipelineId ?? "", stage, requestedAt),
        );
        // 271 Phase 2 (H1): armed by the spawn ledger right after the dispatch
        // fact is persisted (same injection point/pattern as the stall hook).
        setExecutorVanishArmHook((pipelineId, fact) => armExecutorVanishWatchdog(pipelineId, fact));

        // 218 Phase 1 (T1.3): the enqueue-side owner wake delivered through the
        // deduped single entry (owner AND child sessions install it — the child
        // route is where the queue is born; delivery itself resolves the OWNER
        // handle via the 217 registry).
        setOwnerWakeOnceHook((stage, reason) => {
          const meta = rctx.session.getMeta();
          if (!meta) return { delivered: false, via: "no_meta", deduped: false };
          const wake = deliverOwnerWakeOnce(rctx.session, meta,
            `The ${stage} executor has been queued by the plugin; it will be dispatched automatically at the end of this turn. Do not spawn it manually.`,
            reason);
          return { delivered: wake.outcome.delivered, via: wake.outcome.via ?? "", deduped: wake.deduped };
        });

        // 203_Bug Phase 0 (RC1): owner escalation deps — refreshed per OWNER
        // hook invocation, same source data as owner-wake deps. Child hooks
        // must not install/overwrite them: the child shares this module, and a
        // child-bound deps snapshot would make its own broadcast self-wake
        // (writing owner_wake_escalation) while the owner stays unwoken.
        if (!isChildSession) {
          setOwnerEscalationDeps({
            getMeta: () => rctx.session.getMeta(),
            sendFollowUp: wakeFollowUp,
            syncStatusBar: wakeSyncStatusBar,
            audit: wakeAudit,
            // 218 T3.1: enables the deduped wake entry for the FROZEN channel
            // (owner-turn key, same stamp as the child's direct delivery).
            updateMeta: (patch) => rctx.session.updateMeta(patch),
            // 211 Phase 1: actionable hint when the wake could not be delivered.
            notifyHint: (stage) => {
              try {
                rctx.ui.notify(`${stage} confirmation is still pending. If no dialog appears, run /pipeline-resume.`);
              } catch {
                // fail-open: hint errors must not crash the pipeline
              }
            },
            isOwner: true,
          });

          // Register the observer once, from the first owner hook where the
          // role is knowable. Cleanup is intentionally not wired: the plugin
          // factory has no dispose hook (same lifetime as the owner-wake
          // observer precedent).
          if (!ownerEscalationObserverAttached) {
            ownerEscalationObserverAttached = true;
            registerOwnerEscalationObserver(pi);
          }
        }
        // 218 F.3-4: owner turn counter. The increment runs in the `finally`
        // of the handler call, so it advances even when the handler throws —
        // and every wake delivery INSIDE one owner turn (including the
        // settle-time auto-advance wakes, which run while the counter still
        // holds this turn's value) shares the same `ownerTurnSeq`. The next
        // turn gets a fresh wake-dedupe key. Owner only: child settles must
        // never advance the counter.
        try {
          return await h.handler(rctx);
        } finally {
          if (!isChildSession && h.event === "agent_settled") {
            try {
              const m = rctx.session.getMeta();
              if (m) rctx.session.updateMeta({ ownerTurnSeq: (m.ownerTurnSeq ?? 0) + 1 });
            } catch {
              // fail-open: a counter-write error must not mask the handler result
            }
          }
        }
      });
    }

    // ── Model selection recording (Q4-A: read-only observation) ──
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (pi.on as any)("model_select", async (event: any, ctx: ExtensionContext) => {
      const rctx = buildRuntimeCtx(pi, ctx, undefined, config);
      const meta = rctx.session.getMeta();
      if (meta && event?.model) {
        rctx.session.updateMeta({
          currentModel: {
            provider: event.model.provider ?? "unknown",
            modelId: event.model.modelId ?? event.model.id ?? "unknown",
          },
        });
      }
    });

    // ── Tools registration (bridge: SDK registerTool(object) → internal Tool) ──
    const tools = [
      createStageAdvancer(config, { execFn }),
      createLoopChecker(config),
      createPipelineState(config),
      createGenerateSummary(config),
      createValidateSummary(config),
      createPipelineHandoff(config, { execFn }),
    ];
    for (const t of tools) {
      // TSDoc: parameters cast — internal JSON Schema passed to TypeBox TSchema slot.
      // Runtime: pi-ai validation.js has non-TypeBox fallback path for plain JSON Schema.
      pi.registerTool({
        name: t.name,
        label: t.name,
        description: t.description,
        parameters: t.parameters as never,
        execute: async (_toolCallId: string, params: Record<string, unknown>, _signal: unknown, _onUpdate: unknown, ctx: ExtensionContext) => {
          const rctx = buildRuntimeCtx(pi, ctx, undefined, config);
          const result = await t.execute(params, rctx);
          return {
            content: [{ type: "text" as const, text: typeof result === "string" ? result : JSON.stringify(result) }],
            details: result,
          };
        },
      });
    }

    // ── Conditional tool: pipeline_verify (only if any stage uses mode: "tool") ──
    const hasToolModeStage = Object.values(config.stages).some(
      (sc) => sc.verify?.mode === "tool",
    );
    if (hasToolModeStage) {
      const verifyTool = createPipelineVerify(config, { execFn });
      pi.registerTool({
        name: verifyTool.name,
        label: verifyTool.name,
        description: verifyTool.description,
        parameters: verifyTool.parameters as never,
        execute: async (_toolCallId: string, params: Record<string, unknown>, _signal: unknown, _onUpdate: unknown, ctx: ExtensionContext) => {
          const rctx = buildRuntimeCtx(pi, ctx, undefined, config);
          const result = await verifyTool.execute(params, rctx);
          return {
            content: [{ type: "text" as const, text: typeof result === "string" ? result : JSON.stringify(result) }],
            details: result,
          };
        },
      });
    }

    // ── Commands registration (bridge: SDK registerCommand(name, { handler }) → internal Command) ──
    const commands = [
      createPipelineStatusCommand(config),
      createPipelineStartCommand(config, { execFn }),
      createPipelineInitCommand(config),
      createPipelineQuitCommand(config),
      createPipelineResumeCommand(config, { execFn }),
      // 206 Phase 4: archive command gets the wrapped execFn for system-zip DI
      createPipelineArchiveCommand(config, { execFn }),
      // 219 Phase 4: auto pipeline (job menu + internal --next continuation)
      createPipelineAutoCommand(config),
      // 268: manual quality scan command
      createPipelineCodeScanCommand(config, { execFn }),
    ];
    for (const cmd of commands) {
      pi.registerCommand(cmd.name, {
        description: cmd.description,
        handler: async (args: string, ctx: ExtensionContext) => {
          const rctx = buildRuntimeCtx(pi, ctx, undefined, config);
          const parsed = parseCommandArgs(cmd.name, args);
          // 219 Phase 4: the auto command additionally needs the session
          // replacement channel (`newSession`) for the Phase 5 chain. The
          // widening is scoped to this command only — `RuntimeCtx` and the
          // other six command signatures stay untouched.
          const autoCtx = cmd.name === "pipeline-auto"
            ? {
                ...rctx,
                ...(typeof (ctx as Partial<ExtensionCommandContext>).newSession === "function"
                  ? { newSession: (ctx as ExtensionCommandContext).newSession.bind(ctx) }
                  : {}),
              }
            : rctx;
          const result = await cmd.execute(parsed, autoCtx);
          if (result && typeof result === "object") {
            const r = result as Record<string, unknown>;
            if (r.error) ctx.ui.notify(String(r.error), "error");
            else if (r.message) ctx.ui.notify(String(r.message));
            else if (r.content) ctx.ui.notify(String(r.content));
          }
        },
      });
    }


  };
}

/**
 * Loads a pipeline_loop.json file and returns a fully-resolved PipelineConfig
 * with staleness-tracking fields (configSourcePath / configLoadedMtimeMs)
 * injected. Exported for testability — createPipelineFromJson delegates here.
 *
 * Fail-open on IO errors: if stat fails, the config is returned without the
 * staleness fields (isConfigStale will then return false).
 *
 * @param jsonPath - Path to the pipeline_loop.json file
 * @returns PipelineConfig with injected staleness fields
 */
export function loadPipelineConfigFromJson(jsonPath: string): PipelineConfig {
  const json = loadJsonConfig(jsonPath);
  const config = resolvePipelineConfig(json);

  // Phase 3 / 175: inject config-source tracking fields so that isConfigStale()
  // can detect mtime changes after load. Fail-open on IO errors (no injection).
  try {
    const absPath = pathMod.isAbsolute(jsonPath)
      ? jsonPath
      : pathMod.resolve(process.cwd(), jsonPath);
    const stat = fsSync.statSync(absPath);
    config.configSourcePath = absPath;
    config.configLoadedMtimeMs = stat.mtimeMs;
  } catch {
    // IO failure (file missing, permissions) → fail-open: staleness detection disabled
  }

  return config;
}

/**
 * Creates a pipeline extension from a pipeline_loop.json configuration file.
 * This is the simplified entry point — the JSON file only needs stage
 * orchestration data; all other fields receive sensible defaults.
 *
 * @param jsonPath - Path to the pipeline_loop.json file (default: ".pi/pipeline_loop.json")
 * @returns An ExtensionFactory to be invoked by the Pi SDK at extension load time
 */
export function createPipelineFromJson(jsonPath?: string): ExtensionFactory {
  const resolvedPath = jsonPath ?? ".pi/pipeline_loop.json";
  const config = loadPipelineConfigFromJson(resolvedPath);
  return createPipeline(config);
}

// ─── Default Export (pi agent plugin entry point) ────────────────────────────

/**
 * Default export — pi agent plugin entry point.
 *
 * Called by the pi agent when it discovers this package via
 * `package.json` → `"pi.extensions": ["./index.ts"]`.
 *
 * Auto-loads `.pi/pipeline_loop.json` and registers all hooks, tools,
 * and commands with the pi ExtensionAPI. If the config file is missing,
 * falls back to the bundled template in memory (zero disk writes) and
 * registers the full plugin — so that `/pipeline-init` remains usable
 * to materialise the configuration.
 *
 * Design invariants (184_Bug):
 * - The load path NEVER throws — all errors degrade to "Pipeline disabled"
 *   with an error-level log.
 * - Fallback registration sets `config.isFallbackTemplate = true` so
 *   audit-log init is skipped (zero disk writes) and restart hints fire.
 *
 * @param pi - The pi SDK ExtensionAPI instance
 */
export default async function initPipeline(pi: ExtensionAPI): Promise<void> {
  const defaultPath = `${CONFIG_DIR_NAME}/pipeline_loop.json`;

  try {
    // Fast path: config file exists on disk → standard registration
    if (fsSync.existsSync(defaultPath)) {
      const factory = createPipelineFromJson(defaultPath);
      await factory(pi);
      return;
    }

    // Fallback path: config file absent → resolve bundled template in memory.
    // Zero disk writes — no directory creation, no audit log init.
    const templateJsonPath = pathMod.join(TEMPLATE_DIR, "pipeline_loop.json");
    if (!fsSync.existsSync(templateJsonPath)) {
      // Template itself is missing — log error and disable (no throw).
      console.error(
        `[pi-pipeline] Bundled template not found at ${templateJsonPath}. Pipeline disabled.`,
      );
      console.warn(`[pi-pipeline] ${defaultPath} not found. Pipeline disabled.`);
      return;
    }

    const templateJson = loadJsonConfig(templateJsonPath);
    const config = resolvePipelineConfig(templateJson);
    config.isFallbackTemplate = true;
    // resolvePipelineConfig guarantees projectRoot (defaults to process.cwd())

    console.warn(
      `[pi-pipeline] ${defaultPath} not found — running on built-in template defaults. ` +
      `No configuration has been written to disk. ` +
      `Run /pipeline-init to materialise the config, then restart pi for file-based config to take effect.`,
    );

    const factory = createPipeline(config);
    await factory(pi);
  } catch (err) {
    // Catch-all: any unexpected error during bootstrap must NOT propagate.
    // Log at error level with context and degrade to disabled.
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error(
      `[pi-pipeline] Fatal error during pipeline bootstrap: ${errMsg}. Pipeline disabled.`,
    );
    console.warn(`[pi-pipeline] ${defaultPath} not found. Pipeline disabled.`);
  }
}

// ─── Type Re-exports ─────────────────────────────────────────────────────────

export type {
  PipelineStage,
  StageConfig,
  PipelineConfig,
  SessionMeta,
  SummaryMeta,
  DomainConfig,
  Hook,
  Tool,
  Command,
  PipelinePlugin,
  ExtensionAPI,
  ExtensionFactory,
  VerifyConfig,
  VerifyJsonConfig,
  ConfirmMode,
  ConfirmConfig,
  ConfirmJsonConfig,
  StageJsonConfig,
  PipelineJsonConfig,
  VerifyFailureItem,
  VerifyResultSnapshot,
  ExecFn,
  ExecOptions,
  FlowState,
  StartStageMode,
} from "./types";
