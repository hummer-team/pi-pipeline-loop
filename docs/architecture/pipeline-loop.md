# pi-pipeline-loop 系统架构

> 事实基准：本文以当前 `src/` 源码为唯一事实来源；`AGENTS.md` 中的模块计数概述已过时，仅作背景参考。文案为中文，图中标识符保留英文原名。

## 目录

1. [概述与运行语境](#1-概述与运行语境)
2. [系统上下文图](#2-系统上下文图)
3. [核心模块域](#3-核心模块域)
4. [stage 时序](#4-stage-时序)
5. [状态机](#5-状态机)
6. [stage 验证差异表](#6-stage-验证差异表)
7. [事实来源与交叉引用](#7-事实来源与交叉引用)

## 1. 概述与运行语境

`@earendil-works/pi-pipeline` 是 pi agent SDK 的扩展插件。`src/index.ts` 是唯一装配根：`createPipeline`（已标 `@deprecated`）与 `createPipelineFromJson` 工厂通过 `ExtensionAPI` 注册 hooks、tools、commands，并以依赖注入方式接线各子系统。

系统存在两套运行语境：

- **pi SDK 宿主内插件形态**（本文档主体）：插件随 pi 会话加载，通过 `pi.on` 订阅事件、通过 `pi.registerTool` / `pi.registerCommand` 暴露能力，通过 `pi.exec`（包装为 `ExecFn`）执行校验命令，通过 `pi.sendUserMessage(msg, { deliverAs: "followUp" })` 唤醒 owner 会话。
- **OpenCode 主 agent 编排形态**（`.opencode/references/sop.md`）：宿主侧流程规范，描述 stage 派发与评审回环约定；它不是 `src/` 的实现，本文不展开其内部机制。

peer 依赖 `@earendil-works/pi-coding-agent` 与 `@earendil-works/pi-ai` 声明在 `package.json` 的 `peerDependencies`（`>=1.4.0`）；本仓库 `devDependencies` 另声明 `@earendil-works/pi-coding-agent`，当前 `node_modules` 中两包均已安装（版本 1.4.0，含 `dist` 类型）。代码直接导入 `@earendil-works/pi-coding-agent` 的事件/上下文类型（`src/index.ts`、`src/core/tool-guard.ts`）；插件内部以 `Hook` / `Tool` / `Command` 接口（`src/types.ts`）配合 `src/index.ts` 的 cast 桥接完成编译与注册。

## 2. 系统上下文图

图 1 描述插件与外部边界（SDK、owner/child 会话、文件系统产物、审计日志）的交互边。

```mermaid
flowchart LR
  subgraph HOST["pi SDK 宿主进程"]
    SDK["ExtensionAPI（pi）"]
    OWNER["owner session"]
    CHILD["child session（stage subagent）"]
  end

  PLUGIN["pi-pipeline 插件<br/>createPipeline / createPipelineFromJson"]

  subgraph FS["文件系统产物边界"]
    CONFIG[".pi/pipeline_loop.json 与 .pi/references/{stage}_spec/verify.md"]
    META[".pi/audit/{pipelineId}/meta.json"]
    AUDIT[".pi/audit/{pipelineId}/log/YYYYMMDD_audit.log"]
    JOBS[".pi/auto_pipeline/{jobId}/state.json（job 侧车）与 .pi/auto_pipeline/lock.json（进程级锁）"]
    DESIGN["docs/design 产物"]
    REVIEW["docs/review 报告"]
  end

  SDK -->|"pi.on × 8：7 个工厂 hook 事件（session_start / before_agent_start / tool_call / tool_result / agent_settled / session_shutdown / message_end）+ model_select 观察者"| PLUGIN
  SDK -->|"pi.events.on：subagents:created / subagents:ready"| PLUGIN
  PLUGIN -->|"pi.registerTool：6 常设 + 条件 pipeline_verify"| SDK
  PLUGIN -->|"pi.registerCommand：7 个用户命令"| SDK
  PLUGIN -->|"pi.exec 包装为 ExecFn（DI 注入 verifiers）"| SDK
  PLUGIN -->|"pi.sendUserMessage(msg, { deliverAs: followUp }) 唤醒 owner"| OWNER
  SDK -->|"spawnStageSubagent RPC 派发"| CHILD
  OWNER -->|"owner 会话触发 hooks 与命令"| SDK
  CHILD -->|"child 会话触发 hooks（不得推进阶段）"| SDK
  PLUGIN -->|"读取配置与 verify.md"| CONFIG
  PLUGIN -->|"读写会话元数据（owner/child 共写 meta）"| META
  PLUGIN -->|"追加 JSON Lines 审计（按日滚动）"| AUDIT
  PLUGIN -->|"无人值守 job 状态侧车"| JOBS
  PLUGIN -->|"需求 / Plan / Develop_Commit / Design_Review 产物"| DESIGN
  PLUGIN -->|"Code_Review 报告"| REVIEW
```

边界要点：

- 会话角色由 `src/core/session-role.ts#detectSessionRole` 区分；child 会话不得推进阶段或注册 escalation observer（`src/index.ts` 的 owner 角色门）。
- `model_select` 观察者仅记录 `meta.currentModel`，不干预流程。
- 文件系统产物目录约定来自 `src/constants.ts`（`DEFAULT_VERIFY_FILE`、`DEFAULT_DESIGN_DIR`、`DEFAULT_REVIEW_DIR`、`AUTO_PIPELINE_DIR`）与 `src/utils/auditLog.ts`。

## 3. 核心模块域

图 2 按功能域给出域级接线依赖（不画文件级全量依赖）；域职责与关键文件见表 1。

```mermaid
flowchart TB
  D1["D1 装配根/配置"]
  D2["D2 会话生命周期 hooks"]
  D3["D3 提示注入与边界"]
  D4["D4 阶段推进与状态机"]
  D5["D5 评审循环"]
  D6["D6 执行器派发与 subagent"]
  D7["D7 owner 唤醒与投递"]
  D8["D8 守卫与写保护"]
  D9["D9 验证与证据"]
  D10["D10 恢复与看门狗"]
  D11["D11 auto-pipeline"]
  D12["D12 命令/UI/审计"]

  D1 -->|"工厂装配与 DI seams"| D2
  D1 -->|"工厂装配"| D3
  D1 -->|"工厂装配"| D4
  D1 -->|"工厂装配"| D5
  D1 -->|"工厂装配"| D6
  D1 -->|"工厂装配"| D7
  D1 -->|"工厂装配"| D8
  D1 -->|"工厂装配"| D9
  D1 -->|"工厂装配"| D10
  D1 -->|"工厂装配"| D11
  D1 -->|"工厂装配"| D12
  D2 -->|"agent_settled 触发 settle 验证"| D9
  D9 -->|"PASS/FAIL 驱动推进"| D4
  D4 -->|"advance 后唤醒"| D7
  D4 -->|"派发下一阶段（含 review FAIL → fix）"| D6
  D4 -->|"review FAIL 路由"| D5
  D5 -->|"设计评审 / 计划修订派发"| D6
  D6 -->|"terminal 证据与台账"| D7
  D8 -->|"写域策略 write-policy"| D5
  D8 -->|"lifecycle-access 写权限判定"| D6
  D8 -->|"冻结态与流形态查询"| D4
  D8 -->|"交付物豁免查询"| D9
  D8 -->|"pipeline-ui 与审计日志"| D12
  D10 -->|"resume 单次派发"| D6
  D11 -->|"overlay 覆写 nextStage"| D4
  D11 -->|"预算/收敛门判定"| D5
  D12 -->|"命令触发与状态栏同步"| D4
```

> 图 2 说明：`tool_call` hook 由 D8 自身工厂 `src/core/tool-guard.ts` 定义（`event: "tool_call"`），再由 D1 装配根 `src/index.ts` 注册到 `pi.on`；D2 生命周期文件不处理 `tool_call` 事件，故不画 D8→D2 边。

表 1 核心模块域职责表：

| 域                       | 关键文件                                                                                                                                                                                                                                                                                                                                                                | 职责要点                                                                                                                                                                                                                                                                                         |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D1 装配根/配置           | `src/index.ts`、`src/core/json-config-loader.ts`、`src/core/runtime-ctx.ts`、`src/constants.ts`、`src/docs-paths.ts`                                                                                                                                                                                                                                                    | 工厂与注册桥接；DI seams（fix-executor、design-review terminal、resume、stage-progress）；配置解析仅留档 `drOriginalTargets`、对被禁用阶段做 nextStage 前向重接与环检测告警，不做 design-review 插入（该边由 `stages.plan.nextStage` 或 auto-pipeline overlay `designReview.enabled` 建立/移除） |
| D2 会话生命周期 hooks    | `src/core/session-starter.ts`、`src/core/agent-settled.ts`、`src/core/session-shutdown.ts`、`src/core/usage-recorder.ts`、`src/core/session-role.ts`、`src/core/session-state.ts`                                                                                                                                                                                       | session_start / agent_settled / session_shutdown / message_end 生命周期 hook；owner `ownerTurnSeq` 自增；另有装配根直接注册的 `model_select` 记录型观察者                                                                                                                                        |
| D3 提示注入与边界        | `src/core/prompt-injector.ts`、`src/core/pipeline-prompt-boundary.ts`、`src/core/prompt-config.ts`、`src/core/sop-core-rules.ts`、`src/core/misrouted-turn-warning.ts`                                                                                                                                                                                                  | before_agent_start 阶段提示与交付物约束注入（含 plan/commit 命名约束）                                                                                                                                                                                                                           |
| D4 阶段推进与状态机      | `src/types.ts`、`src/core/stage-advancer.ts`、`src/core/verify-advance.ts`、`src/core/flow-state.ts`、`src/core/pipeline-meta-transaction.ts`、`src/core/stage-migration.ts`、`src/utils/stage-sequence.ts`                                                                                                                                                             | 8 态定义；唯一合法前向目标为配置的 nextStage；confirm gate；FAIL 自动路由；meta 严格事务提交                                                                                                                                                                                                     |
| D5 评审循环              | `src/core/design-review/`（coordinator、entry、issue-ledger、authorization、update-preparation、update-receipt、report-contract、state）、`src/core/code-review/report-contract.ts`、`src/core/feedback/envelope.ts`、`src/utils/review-conclusion.ts`、`src/utils/review-round.ts`、`src/core/loop-breaker.ts`、`src/core/loop-checker.ts`                             | design-review FAIL→AUTHORIZED UPDATE 计划修订与独立回执；review FAIL→fix 回环；DR-n / CR-n 问题账本；循环熔断与检查                                                                                                                                                                              |
| D6 执行器派发与 subagent | `src/core/stage-executor/`（runtime-binding、run-state、terminal、transition-commit、commit-guard、turn-source、recovery）、`src/utils/subagent-rpc.ts`、`src/core/spawn-dispatch-gate.ts`、`src/core/spawn-queue-gate.ts`、`src/utils/spawn-ledger.ts`、`src/utils/subagent-lifecycle-registry.ts`、`src/utils/subagent-identity.ts`                                   | spawn 门控→RPC 派发→terminal observer→spawn 台账三源对账；child 终态只记证据不推进                                                                                                                                                                                                               |
| D7 owner 唤醒与投递      | `src/core/owner-wake.ts`、`src/core/owner-delivery-registry.ts`、`src/core/owner-delivery.ts`、`src/core/owner-escalation.ts`、`src/core/owner-wake-dedupe.ts`、`src/core/owner-approval.ts`、`src/core/deferred-advance.ts`、`src/core/confirm-gate-owner-reprompt.ts`、`src/core/confirm-gate-escalation.ts`、`src/core/settle-tail-consume.ts`                       | 唤醒 owner 而非最后 hook 运行者；按 `ownerTurnSeq` 去重；失败升级为可见提示；延迟推进重试                                                                                                                                                                                                        |
| D8 守卫与写保护          | `src/core/tool-guard.ts`、`src/core/write-scope/`（decision、code-deny、scoped-writes）、`src/utils/protect.ts`、`src/utils/git-protect.ts`、`src/utils/protect-ask.ts`、`src/utils/bash-parse.ts`、`src/utils/destructive-command.ts`                                                                                                                                  | tool_call 写域拦截；clarify/plan/design-review/review 为全项目减代码写禁列表；develop/fix 对 `docs/design/*_Plan.md` 只读                                                                                                                                                                        |
| D9 验证与证据            | `src/core/auto-verifier.ts`、`src/core/verify-file-parser.ts`、`src/core/verify-frontmatter.ts`、`src/core/verify-path-resolver.ts`、`src/core/verifiers/`（file/command/git/keyword/group/design-review/design-review-update/fix-report-edit）、`src/core/commit-proof.ts`、`src/core/stage-evidence.ts`、`src/core/git-invariants.ts`、`src/tools/pipeline-verify.ts` | verify.md = YAML frontmatter 规则 + Markdown 提示；`mode: "hook"`（settle 自动）或 `"tool"`（条件注册 `pipeline_verify`）                                                                                                                                                                        |
| D10 恢复与看门狗         | `src/core/resume/`（resumability、resume-continuity、run-lookup）、`src/core/resume-dispatch.ts`、`src/core/stage-watchdog.ts`、`src/core/pending-spawn-stall.ts`、`src/core/dormancy.ts`、`src/core/executor-exit-guard.ts`、`src/core/meta-reset.ts`                                                                                                                  | frozen 决策菜单→resume 单次派发；进度看门狗经 stage-progress 叶子模块上报                                                                                                                                                                                                                        |
| D11 auto-pipeline        | `src/core/auto-pipeline/`（job-schema、job-state、config-overlay、completion-gate、finalize、clarify-autopilot、settle-seam、stop-policy、round-budget、loop-exhaustion、review-no-progress）、`src/commands/pipeline-auto.ts`                                                                                                                                          | 无人值守 job；状态侧车 `.pi/auto_pipeline/`；完成门、硬停与预算收敛                                                                                                                                                                                                                              |
| D12 命令/UI/审计         | `src/commands/`（status/start/init/quit/resume/archive/auto）、`src/core/pipeline-ui.ts`、`src/utils/auditLog.ts`、`src/core/archive/`（scanner、runner）、`src/core/naming/doc-naming.ts`、`src/tools/`（generate-summary、validate-summary、pipeline-handoff）                                                                                                        | 用户命令与状态栏同步；日滚 JSON Lines 审计；按命名约定归档；辅助工具                                                                                                                                                                                                                             |

工具与订阅清单（与图 1/图 2 一致）：常设工具 6 个 = `stage_advance`、`loop_check`、`pipeline_state`、`generate_stage_summary`、`validate_summary`、`pipeline_handoff`；条件工具 1 个 = `pipeline_verify`（任一 stage `verify.mode === "tool"` 时注册）。`pi.on` 订阅共 8 个 = 7 个工厂 hook 事件（session_start / before_agent_start / tool_call / tool_result / agent_settled / session_shutdown / message_end）+ 直接注册的 `model_select` 观察者 1 个。

## 4. stage 时序

各 stage 共用同构的阶段生命周期（图 3），差异只在 verify 规则与 confirm 策略（见第 6 章表 2）。评审回环单独成图（图 4）。

### 4.1 通用阶段生命周期（图 3）

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户命令或上一阶段 advance
  participant OH as Owner hooks
  participant G as Spawn gates
  participant C as Child stage subagent
  participant V as Verifier auto-verifier
  participant CG as Confirm gate
  participant M as Meta 事务
  participant W as Owner wake 投递

  U->>OH: /pipeline-start 或 advance 触发 dispatchAfterResume / stage executor
  OH->>G: 请求派发阶段（spawn-dispatch-gate / spawn-queue-gate）
  G->>C: spawnStageSubagent RPC，写入 spawn 台账与 terminal observer
  C->>C: 执行 stage skill 并产出交付物
  C-->>OH: child agent_settled（child 不推进阶段）
  OH->>OH: boundActiveRun 延迟（executor 存活时走 deferred-advance）
  OH->>V: runVerification 读取 verify.md 规则
  alt 验证 PASS
    V-->>OH: PASS
    OH->>CG: maybeHandleConfirmGate（plan 需 ## 用户确认 标记）
    alt confirm 通过或无需 confirm
      CG-->>OH: 放行
      OH->>V: autoAdvanceAfterVerify
      V->>M: strictCommitMeta 推进 currentStage
      M->>W: 触发 owner 唤醒（ownerTurnSeq 去重）
      W-->>OH: deliverOwnerWake followUp
      OH->>G: 派发下一阶段（executor 存活时延迟推进）
    else confirm 未满足
      CG-->>OH: defer 挂起并重新提示 owner
    end
  else 验证 FAIL
    V-->>OH: FAIL
    OH->>M: applyVerifyFail 写入 verifyFailures
    Note over M: 不推进阶段
  end
```

链路要点：

1. 触发入口：用户命令（`src/commands/pipeline-start.ts`）或上一阶段 advance；恢复场景由 `dispatchAfterResume` 与 stage executor（`src/core/stage-executor/runtime-binding.ts`）进入。
2. spawn 门控：`src/core/spawn-dispatch-gate.ts` / `src/core/spawn-queue-gate.ts`；排队项在 settle 尾部消费（`src/core/settle-tail-consume.ts`）。
3. 派发：`spawnStageSubagent`（`src/utils/subagent-rpc.ts`）创建 child 会话执行 stage skill；spawn 台账三源写入 + terminal observer（`src/utils/spawn-ledger.ts`，注册顺序为契约：wake observer 先于 ledger terminal observer）。
4. owner `agent_settled`（`src/core/agent-settled.ts`）：child settle 不直接推进，由 `boundActiveRun` 延迟并走 `src/core/stage-executor/transition-commit.ts`。
5. 验证：`runVerification`（`src/core/auto-verifier.ts`）解析 verify.md 规则；PASS 经 confirm gate（`maybeHandleConfirmGate`，plan 阶段需 `^## (用户确认|User Confirmation)` 标记，`src/core/stage-advancer.ts`）后由 `autoAdvanceAfterVerify`（`src/core/verify-advance.ts`）推进；FAIL 由 `applyVerifyFail` 写 `verifyFailures`，不推进。
6. 推进落盘：meta 事务（`src/core/pipeline-meta-transaction.ts`）→ owner 唤醒（`src/core/owner-wake-dedupe.ts` 按 `ownerTurnSeq` 去重）→ 下一阶段派发；executor 存活时使用 `src/core/deferred-advance.ts` 与 `src/core/executor-exit-guard.ts` 延迟推进。

### 4.2 评审回环（图 4）

```mermaid
sequenceDiagram
  autonumber
  participant RV as Review 阶段
  participant V as Verifier
  participant ADV as stage-advancer
  participant FX as Fix 阶段
  participant DR as design-review coordinator
  participant PU as Plan update
  participant M as Meta 严格事务
  participant GATE as 预算与收敛门
  participant CG as Confirm / 完成门
  participant H as 人工决策

  RV->>V: review settle 后验证
  V-->>ADV: verdict 解析（review-conclusion.ts）
  alt review PASS
    ADV->>CG: maybeHandleConfirmGate（review 模板 confirm.mode=manual）
    CG-->>ADV: 放行（确认后）
    ADV->>CG: enforceCompletionGate（完成门）
    CG-->>ADV: 放行
    ADV->>M: strictCommitMeta 推进至 completed
  else review FAIL
    ADV->>FX: routeReviewFailAuto 派发 fix
    FX->>FX: 修复并提交 fix commit
    FX-->>RV: fix-executor-completion 触发复审
  end
  opt design-review 启用（配置 stages.plan.nextStage 或 overlay designReview.enabled）
    DR->>V: design-review 报告验证（身份绑定 + 问题账本）
    alt FAIL 且 action 为 revise-plan
      DR->>M: strictCommitMeta design-review→plan（phase=update_running，创建 UPDATE op）
      DR->>PU: 恰一次派发计划修订
      PU->>PU: 修订 plan 并写独立回执 Design_Review_Update_{index}_{operationId}_{reqBase}_Design.md
      PU->>DR: UPDATE 完成
      DR->>M: strictCommitMeta plan→design-review（round+1，phase=review_running）
      DR-->>RV: 派发复审（ctx.ui.transition 仅为 UI 显示投影）
    else FAIL 且 action 为 request-human
      DR->>H: 人工决策菜单（不自动修订）
    end
  end
  GATE-->>ADV: 预算耗尽 / 无进展 / 收敛门命中
  ADV->>H: 硬停或升级人工（loop-breaker 熔断）
```

回环要点：

- review FAIL → `routeReviewFailAuto`（`src/core/stage-advancer.ts`）→ fix 派发 → fix 完成（`src/core/fix-executor-completion.ts`）→ 回 review 复审；结论解析在 `src/utils/review-conclusion.ts`（verify 规则 `runtime: verdict` 锚点）。
- review PASS 不直接落盘：先经 review 阶段 confirm gate（模板 `review.confirm.mode="manual"`，confirm gate 仅对 plan/review 生效，`src/core/stage-advancer.ts#maybeHandleConfirmGate`），再经完成门 `enforceCompletionGate`（`src/core/auto-pipeline/completion-gate.ts`，`verify-advance.ts` / `stage-advancer.ts` 在 `toStage === "completed"` 时调用）放行后才严格提交 `completed`。
- design-review FAIL + `action: revise-plan` → AUTHORIZED UPDATE：`src/core/design-review/authorization.ts`、`src/core/design-review/update-preparation.ts` → meta 阶段切换 design-review→plan（`src/core/design-review/coordinator.ts`）→ 计划修订 + 独立回执（`src/core/design-review/update-receipt.ts`，命名契约 `src/core/naming/doc-naming.ts`）→ update 完成 meta 切换 plan→design-review 复审；`request-human` 进入人工决策。
- 预算/收敛门：`src/core/auto-pipeline/round-budget.ts`、`src/core/auto-pipeline/loop-exhaustion.ts`、`src/core/auto-pipeline/review-no-progress.ts`；`src/core/loop-breaker.ts` 对 tool_result 熔断；超限触发硬停或人工升级（`src/core/feedback/hard-stop-audit.ts`、`src/core/owner-escalation.ts`）。
- 报告身份绑定：design-review 报告须含 pipeline/plan/round/operationId/baselinePlanHash（`src/template/references/design-review_spec/verify.md` groups 规则与 `src/core/verifiers/design-review-verifier.ts` 同一快照判定）。

## 5. 状态机

图 5 覆盖全部 8 态；`design-review` 默认不在链上，由配置或 overlay 建立 plan→design-review 边；`awaiting_human` 仅兜底/人工轨。

```mermaid
stateDiagram-v2
  state "design-review" as design_review

  [*] --> clarify
  clarify --> plan
  plan --> develop: 默认 plan.nextStage
  plan --> design_review: 配置启用或 UPDATE 完成复审（meta 严格提交，round+1）
  design_review --> develop: PASS / UPDATE 完成 / 耗尽 degraded release
  design_review --> plan: FAIL 且 action 为 revise-plan（meta 严格提交回退，phase=update_running）
  develop --> review
  review --> fix: FAIL
  fix --> review: fix 完成
  fix --> completed: loop-exhaustion advance（降级通过，零 Blocker/High）
  fix --> awaiting_human: loop-exhaustion advance（仍有 Blocker/High）
  review --> completed: PASS（confirm gate 放行 + 完成门通过后严格提交）
  review --> awaiting_human: 兜底（carried 阻塞债务降级）
  completed --> [*]

  note right of awaiting_human
    仅兜底/人工轨：不在正常 nextStage 链上
    auto job 被 resolveLegalNextStage 拒绝进入
  end note

  note right of clarify
    resume 恢复入口：frozen 决策菜单（flow-state.ts）
    经 resume-dispatch.ts 每决策恰一次派发
  end note

  note right of design_review
    状态机权威是 meta 严格提交
    ctx.ui.transition 仅为 UI 显示投影
  end note
```

状态机要点：

- 8 态定义：`src/types.ts#PipelineStage`（clarify / plan / design-review / develop / review / fix / awaiting_human / completed）。
- 默认前向链（`src/template/pipeline_loop.json`）：clarify→plan→develop→review→completed；fix→review；completed / awaiting_human 的 nextStage 为 null。模板内置 design-review 阶段块（nextStage=`develop`），但 plan.nextStage=`develop`，故 design-review 默认不在链上。启用机制：① 配置设 `stages.plan.nextStage = "design-review"`；② auto-pipeline overlay `designReview.enabled`（`src/core/auto-pipeline/config-overlay.ts`）为 true 时指向 design-review，为 false 时指向 `design-review.nextStage ?? "develop"` 移除该边，未设置则不动拓扑。`src/core/json-config-loader.ts` 不含插入逻辑，仅留档 `drOriginalTargets` 并对被禁用阶段做 nextStage 前向重接与环检测告警。
- 回环边：review FAIL→fix（图 4）；design-review FAIL + `action: revise-plan` 为真实 meta 阶段回退 design-review→plan（`src/core/design-review/coordinator.ts` 严格提交 `previousStage: "design-review"`、`currentStage: "plan"`，phase 置 `update_running` 并创建 UPDATE operation，恰一次派发计划修订，返回 `toStage: "plan"`）；UPDATE 完成 → 真实 meta 前向边 plan→design-review（严格提交 `previousStage: "plan"`、`currentStage: "design-review"`，round+1、phase=`review_running` 并派发复审）。`ctx.ui.transition` 仅为 UI 显示同步，状态机权威是 meta 提交。
- 循环耗尽出口（`src/core/flow-state.ts` 的 `advance` 决策以 `fromStage = meta.currentStage` 运行，`src/core/auto-pipeline/loop-exhaustion.ts#isReviewFixStage` 含 `review` 与 `fix`）：review/fix 侧仅能退出到 `completed`（degraded pass，零 Blocker/High）或 `awaiting_human`（仍有 Blocker/High）；design-review 侧经 degraded release（`src/core/design-review/degraded-release.ts`）释放并派发到 `design-review.nextStage`（`develop`）。
- `awaiting_human` 仅兜底/人工轨（`resolveLegalNextStage` 拒绝 auto job 进入）；`completed` 为插件专属写入（完成门后由 `src/core/auto-pipeline/completion-gate.ts` 与 `src/utils/stage-sequence.ts` 判定）；人工完成释放由 `src/core/human-completion.ts#finalizeHumanPipelineCompletion` 处理。
- resume 恢复入口：frozen 冻结/决策菜单（`src/core/flow-state.ts`）→ `src/core/resume-dispatch.ts` DI seam 每 resume 决策恰一次派发；可恢复性判定在 `src/core/resume/resumability.ts`。

## 6. stage 验证差异表

表 2 事实基准为 `src/template/references/{stage}_spec/verify.md`；develop 与 fix 使用同一套 commit-ready 规则。

| stage         | 验证对象                           | 关键规则                                                                                                      |
| ------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| clarify       | `{requirementDoc}`                 | 轮标题 h1/h2 + 方案条目 + 答复结构（roundHeading section 规则）                                               |
| plan          | `{designDir}/*_Plan.md`            | requiredFile + `^## (用户确认\|User Confirmation)`；confirm gate 按需 defer                                   |
| design-review | `{designDir}/Design_Review_*_*.md` | verdict 锚点 + pipeline/plan/round/operationId/baselinePlanHash 全量身份绑定 + issueHeading 锚点 + 四节完整性 |
| develop       | `{designDir}/*_Develop_Commit.md`  | `**plan doc**:` 行 + `**pipeline**: {pipelineId}` 行 + requiredGit cleanWorkingTree                           |
| fix           | `{designDir}/*_Develop_Commit.md`  | 与 develop 完全相同（同一 commit-ready 规则组）                                                               |
| review        | `{reviewDir}/Code_Review_*.md`     | verdict 锚点（双语多形态）+ pipelineId 行                                                                     |

## 7. 事实来源与交叉引用

本文以当前 `src/` 为唯一事实来源；`AGENTS.md` 中的模块计数概述已过时。表 3 将图 1–5 中的标识符、节点与边映射到具体源码或模板文件。

表 3 标识符与源码交叉引用表：

| 图/章节       | 标识符或边                                                       | 事实来源                                                                                                                                                                                                                                                               |
| ------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 图 1          | `pi.on` 7 工厂 hook 注册 + `model_select` 观察者                 | `src/index.ts`（hooks 数组与注册循环、`model_select` 回调）、`src/core/usage-recorder.ts`                                                                                                                                                                              |
| 图 1          | `pi.registerTool`（6 常设 + 条件 `pipeline_verify`）             | `src/index.ts`、`src/core/stage-advancer.ts`、`src/core/loop-checker.ts`、`src/core/pipeline-state.ts`、`src/tools/generate-summary.ts`、`src/tools/validate-summary.ts`、`src/tools/pipeline-handoff.ts`、`src/tools/pipeline-verify.ts`                              |
| 图 1          | `pi.registerCommand`（7 个用户命令）                             | `src/index.ts`、`src/commands/`（status/start/init/quit/resume/archive/auto）                                                                                                                                                                                          |
| 图 1          | `pi.exec` 包装为 `ExecFn`                                        | `src/index.ts`、`src/types.ts`、`src/core/auto-verifier.ts`                                                                                                                                                                                                            |
| 图 1          | `pi.sendUserMessage` followUp 唤醒 owner                         | `src/index.ts`、`src/core/owner-delivery.ts`、`src/core/owner-wake.ts`                                                                                                                                                                                                 |
| 图 1          | `spawnStageSubagent` RPC 派发 child                              | `src/utils/subagent-rpc.ts`、`src/core/stage-executor/runtime-binding.ts`                                                                                                                                                                                              |
| 图 1          | `subagents:created` / `subagents:ready`                          | `src/index.ts`、`src/utils/subagent-availability.ts`、`src/utils/subagent-identity.ts`                                                                                                                                                                                 |
| 图 1          | owner / child 会话角色                                           | `src/core/session-role.ts`、`src/index.ts`                                                                                                                                                                                                                             |
| 图 1          | `.pi/pipeline_loop.json` 与 `verify.md`                          | `src/core/json-config-loader.ts`、`src/constants.ts`、`src/core/verify-path-resolver.ts`                                                                                                                                                                               |
| 图 1          | `.pi/audit/{pipelineId}/meta.json`                               | `src/core/agent-settled.ts`、`src/core/pipeline-meta-transaction.ts`、`src/core/session-state.ts`                                                                                                                                                                      |
| 图 1          | `.pi/audit/{pipelineId}/log/YYYYMMDD_audit.log`                  | `src/utils/auditLog.ts`                                                                                                                                                                                                                                                |
| 图 1          | `.pi/auto_pipeline/{jobId}/state.json`（job 状态侧车）           | `src/constants.ts`、`src/core/auto-pipeline/job-state.ts`                                                                                                                                                                                                              |
| 图 1          | `.pi/auto_pipeline/lock.json`（进程级单实例锁）                  | `src/constants.ts`（`AUTO_PIPELINE_LOCK_FILE`）、`src/core/auto-pipeline/config-overlay.ts`                                                                                                                                                                            |
| 图 1          | `docs/design` / `docs/review` 产物                               | `src/constants.ts`、`src/docs-paths.ts`                                                                                                                                                                                                                                |
| 图 2          | D1 装配与 DI seams                                               | `src/index.ts`、`src/core/resume-dispatch.ts`、`src/utils/subagent-rpc.ts`、`src/utils/stage-progress-sink.ts`                                                                                                                                                         |
| 图 2          | D1 配置留档、禁用阶段重接与环检测                                | `src/core/json-config-loader.ts`、`src/core/auto-pipeline/config-overlay.ts`                                                                                                                                                                                           |
| 图 2          | D2 生命周期 hooks 与 `ownerTurnSeq`                              | `src/core/session-starter.ts`、`src/core/agent-settled.ts`、`src/core/session-shutdown.ts`、`src/core/usage-recorder.ts`、`src/index.ts`                                                                                                                               |
| 图 2          | D3 提示注入与命名约束                                            | `src/core/prompt-injector.ts`、`src/core/pipeline-prompt-boundary.ts`、`src/core/prompt-config.ts`、`src/core/sop-core-rules.ts`、`src/core/misrouted-turn-warning.ts`                                                                                                 |
| 图 2          | D4 阶段推进、状态机与 meta 事务                                  | `src/types.ts`、`src/core/stage-advancer.ts`、`src/core/verify-advance.ts`、`src/core/flow-state.ts`、`src/core/pipeline-meta-transaction.ts`、`src/utils/stage-sequence.ts`                                                                                           |
| 图 2          | D5 评审循环、账本与熔断                                          | `src/core/design-review/`、`src/core/code-review/report-contract.ts`、`src/core/feedback/envelope.ts`、`src/utils/review-conclusion.ts`、`src/utils/review-round.ts`、`src/core/loop-breaker.ts`、`src/core/loop-checker.ts`                                           |
| 图 2          | D6 执行器、subagent 与台账                                       | `src/core/stage-executor/`、`src/utils/subagent-rpc.ts`、`src/core/spawn-dispatch-gate.ts`、`src/core/spawn-queue-gate.ts`、`src/utils/spawn-ledger.ts`、`src/utils/subagent-lifecycle-registry.ts`                                                                    |
| 图 2          | D7 owner 唤醒、去重、投递与升级                                  | `src/core/owner-wake.ts`、`src/core/owner-delivery-registry.ts`、`src/core/owner-delivery.ts`、`src/core/owner-escalation.ts`、`src/core/owner-wake-dedupe.ts`、`src/core/deferred-advance.ts`                                                                         |
| 图 2          | D8 tool_call 拦截与写保护                                        | `src/core/tool-guard.ts`、`src/core/write-scope/`、`src/utils/protect.ts`、`src/utils/git-protect.ts`、`src/utils/bash-parse.ts`、`src/utils/destructive-command.ts`                                                                                                   |
| 图 2          | D9 verify.md 解析与证据校验                                      | `src/core/auto-verifier.ts`、`src/core/verify-file-parser.ts`、`src/core/verify-frontmatter.ts`、`src/core/verify-path-resolver.ts`、`src/core/verifiers/`、`src/core/commit-proof.ts`、`src/tools/pipeline-verify.ts`                                                 |
| 图 2          | D10 恢复、看门狗与停滞                                           | `src/core/resume/`、`src/core/resume-dispatch.ts`、`src/core/stage-watchdog.ts`、`src/core/pending-spawn-stall.ts`、`src/core/dormancy.ts`、`src/core/executor-exit-guard.ts`                                                                                          |
| 图 2          | D11 auto-pipeline 覆写 nextStage 与预算门                        | `src/core/auto-pipeline/config-overlay.ts`、`src/core/auto-pipeline/round-budget.ts`、`src/core/auto-pipeline/loop-exhaustion.ts`、`src/core/auto-pipeline/review-no-progress.ts`、`src/core/auto-pipeline/completion-gate.ts`                                         |
| 图 2          | D12 命令、UI、审计与归档                                         | `src/commands/`、`src/core/pipeline-ui.ts`、`src/utils/auditLog.ts`、`src/core/archive/`、`src/core/naming/doc-naming.ts`                                                                                                                                              |
| 图 2 边       | D2 经 `agent_settled` 触发 D9 验证                               | `src/core/agent-settled.ts`、`src/core/auto-verifier.ts`                                                                                                                                                                                                               |
| 图 2 边       | D9 驱动 D4 推进 / FAIL 路由                                      | `src/core/verify-advance.ts`、`src/core/stage-advancer.ts`                                                                                                                                                                                                             |
| 图 2 边       | D4 推进后触发 D7 唤醒                                            | `src/core/stage-advancer.ts`、`src/core/owner-wake.ts`、`src/core/owner-wake-dedupe.ts`                                                                                                                                                                                |
| 图 2 边       | D4 派发 D6（含 review FAIL → fix）                               | `src/core/stage-advancer.ts`（`routeReviewFailAuto` → `routeConfirmReject` → `spawnStageSubagent`）、`src/core/verify-advance.ts`（`autoAdvanceAfterVerify` → `spawnStageSubagent`）、`src/core/stage-executor/runtime-binding.ts`                                     |
| 图 2 边       | D5 派发 D6（设计评审 / 计划修订）                                | `src/core/design-review/coordinator.ts`（`spawnStageSubagent`）、`src/core/design-review/dispatch.ts`                                                                                                                                                                  |
| 图 2 边       | D6 terminal 证据供 D7 研判                                       | `src/utils/spawn-ledger.ts`、`src/index.ts`、`src/core/owner-wake.ts`                                                                                                                                                                                                  |
| 图 2 边       | D8 写域依赖（D8→D5/D6/D4/D9/D12）与 `tool_call` hook 归属        | `src/core/tool-guard.ts`（imports 与 `event: "tool_call"` 工厂）、`src/index.ts`                                                                                                                                                                                       |
| 图 2 边       | D10 resume 单次派发                                              | `src/core/resume-dispatch.ts`、`src/core/resume/resumability.ts`、`src/commands/pipeline-start.ts`                                                                                                                                                                     |
| 图 2 边       | D12 命令触发与状态栏同步                                         | `src/commands/pipeline-start.ts`、`src/core/pipeline-ui.ts`                                                                                                                                                                                                            |
| 图 3          | 命令触发 `dispatchAfterResume`                                   | `src/commands/pipeline-start.ts`、`src/core/resume-dispatch.ts`                                                                                                                                                                                                        |
| 图 3          | spawn 门控与排队消费                                             | `src/core/spawn-dispatch-gate.ts`、`src/core/spawn-queue-gate.ts`、`src/core/settle-tail-consume.ts`                                                                                                                                                                   |
| 图 3          | child settle 不推进与延迟推进                                    | `src/core/agent-settled.ts`、`src/core/stage-executor/transition-commit.ts`、`src/core/deferred-advance.ts`、`src/core/executor-exit-guard.ts`                                                                                                                         |
| 图 3          | `runVerification` / `autoAdvanceAfterVerify` / `applyVerifyFail` | `src/core/auto-verifier.ts`、`src/core/verify-advance.ts`、`src/core/verify-path-resolver.ts`                                                                                                                                                                          |
| 图 3          | confirm gate 与 plan 用户确认标记                                | `src/core/stage-advancer.ts`、`src/core/confirm-gate-owner-reprompt.ts`、`src/core/confirm-gate-escalation.ts`、`src/template/references/plan_spec/verify.md`                                                                                                          |
| 图 3          | meta 严格提交与 owner wake 去重                                  | `src/core/pipeline-meta-transaction.ts`、`src/core/owner-wake-dedupe.ts`、`src/core/owner-delivery.ts`                                                                                                                                                                 |
| 图 4          | review verdict 解析与 FAIL 自动路由                              | `src/utils/review-conclusion.ts`、`src/core/code-review/report-contract.ts`、`src/core/stage-advancer.ts`                                                                                                                                                              |
| 图 4          | review PASS 的 confirm gate 与完成门                             | `src/template/pipeline_loop.json`（`review.confirm.mode="manual"`）、`src/core/stage-advancer.ts`（`maybeHandleConfirmGate`）、`src/core/auto-pipeline/completion-gate.ts`                                                                                             |
| 图 4          | fix 完成回 review                                                | `src/core/fix-executor-completion.ts`、`src/utils/subagent-rpc.ts`                                                                                                                                                                                                     |
| 图 4          | design-review FAIL 与 AUTHORIZED UPDATE                          | `src/core/design-review/coordinator.ts`、`src/core/design-review/authorization.ts`、`src/core/design-review/update-preparation.ts`                                                                                                                                     |
| 图 4          | UPDATE 独立回执命名与验证                                        | `src/core/design-review/update-receipt.ts`、`src/core/naming/doc-naming.ts`、`src/core/verifiers/design-review-update-verifier.ts`                                                                                                                                     |
| 图 4          | `request-human` 人工决策                                         | `src/core/design-review/coordinator.ts`、`src/core/design-review/human-decision.ts`                                                                                                                                                                                    |
| 图 4          | 预算、收敛门、熔断与硬停                                         | `src/core/auto-pipeline/round-budget.ts`、`src/core/auto-pipeline/loop-exhaustion.ts`、`src/core/auto-pipeline/review-no-progress.ts`、`src/core/loop-breaker.ts`、`src/core/feedback/hard-stop-audit.ts`、`src/core/owner-escalation.ts`                              |
| 图 4          | design-review 报告身份绑定                                       | `src/template/references/design-review_spec/verify.md`、`src/core/design-review/report-contract.ts`、`src/core/verifiers/design-review-verifier.ts`                                                                                                                    |
| 图 5          | 8 态 `PipelineStage` 定义                                        | `src/types.ts#PipelineStage`                                                                                                                                                                                                                                           |
| 图 5          | 默认前向链与阶段块                                               | `src/template/pipeline_loop.json`、`src/core/json-config-loader.ts`                                                                                                                                                                                                    |
| 图 5          | design-review 启用/移除边                                        | `src/core/auto-pipeline/config-overlay.ts`、`src/core/json-config-loader.ts`                                                                                                                                                                                           |
| 图 5          | design-review↔plan 真实 meta 回环                                | `src/core/design-review/coordinator.ts`、`src/core/pipeline-meta-transaction.ts`                                                                                                                                                                                       |
| 图 5          | 合法前向目标与终态                                               | `src/utils/stage-sequence.ts`、`src/core/stage-advancer.ts`、`src/core/auto-pipeline/completion-gate.ts`                                                                                                                                                               |
| 图 5          | `awaiting_human` 兜底与人工完成释放                              | `src/types.ts`、`src/core/flow-state.ts`、`src/core/human-completion.ts`、`src/core/auto-pipeline/degraded-pass.ts`                                                                                                                                                    |
| 图 5          | review/fix/design-review 循环耗尽退出（`advance` 降级释放）      | `src/core/flow-state.ts`、`src/core/auto-pipeline/loop-exhaustion.ts`、`src/core/design-review/degraded-release.ts`                                                                                                                                                    |
| 图 5          | resume 入口与可恢复性判定                                        | `src/core/flow-state.ts`、`src/core/resume-dispatch.ts`、`src/core/resume/resumability.ts`                                                                                                                                                                             |
| 表 2          | 六类 stage verify 规则                                           | `src/template/references/clarify_spec/verify.md`、`plan_spec/verify.md`、`design-review_spec/verify.md`、`develop_spec/verify.md`、`fix_spec/verify.md`、`review_spec/verify.md`                                                                                       |
| 表 2          | verify 规则执行器与组校验                                        | `src/core/auto-verifier.ts`、`src/core/verify-file-parser.ts`、`src/core/verifiers/file-verifier.ts`、`src/core/verifiers/command-verifier.ts`、`src/core/verifiers/git-verifier.ts`、`src/core/verifiers/keyword-verifier.ts`、`src/core/verifiers/group-verifier.ts` |
| 表 1 / 图 1–2 | 工具注册清单与订阅数                                             | `src/index.ts`、`src/core/stage-advancer.ts`、`src/core/loop-checker.ts`、`src/core/pipeline-state.ts`、`src/tools/`                                                                                                                                                   |
