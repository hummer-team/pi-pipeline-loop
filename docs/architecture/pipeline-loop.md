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

peer 依赖 `@earendil-works/pi-coding-agent` 与 `pi-ai` 不安装在本仓库 `node_modules`；插件以内部 `Hook` / `Tool` / `Command` 接口加注册桥接编译（`src/index.ts` 中 `pi.on`、`pi.registerTool`、`pi.registerCommand` 的 cast 桥接）。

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
    JOBS[".pi/auto_pipeline/{jobId}/state.json 与 lock.json"]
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
  D4 -->|"派发下一阶段"| D6
  D4 -->|"review FAIL 路由"| D5
  D5 -->|"fix / 计划修订派发"| D6
  D6 -->|"terminal 证据与台账"| D7
  D8 -->|"tool_call 写域拦截"| D2
  D10 -->|"resume 单次派发"| D6
  D11 -->|"overlay 覆写 nextStage"| D4
  D11 -->|"预算/收敛门判定"| D5
  D12 -->|"命令触发与状态栏同步"| D4
```

表 1 核心模块域职责表：

| 域 | 关键文件 | 职责要点 |
|---|---|---|
| D1 装配根/配置 | `src/index.ts`、`src/core/json-config-loader.ts`、`src/core/runtime-ctx.ts`、`src/constants.ts`、`src/docs-paths.ts` | 工厂与注册桥接；DI seams（fix-executor、design-review terminal、resume、stage-progress）；配置解析仅留档 `drOriginalTargets`、对被禁用阶段做 nextStage 前向重接与环检测告警，不做 design-review 插入（该边由 `stages.plan.nextStage` 或 auto-pipeline overlay `designReview.enabled` 建立/移除） |
| D2 会话生命周期 hooks | `src/core/session-starter.ts`、`src/core/agent-settled.ts`、`src/core/session-shutdown.ts`、`src/core/usage-recorder.ts`、`src/core/session-role.ts`、`src/core/session-state.ts` | session_start / agent_settled / session_shutdown / message_end 生命周期 hook；owner `ownerTurnSeq` 自增；另有装配根直接注册的 `model_select` 记录型观察者 |
| D3 提示注入与边界 | `src/core/prompt-injector.ts`、`src/core/pipeline-prompt-boundary.ts`、`src/core/prompt-config.ts`、`src/core/sop-core-rules.ts`、`src/core/misrouted-turn-warning.ts` | before_agent_start 阶段提示与交付物约束注入（含 plan/commit 命名约束） |
| D4 阶段推进与状态机 | `src/types.ts`、`src/core/stage-advancer.ts`、`src/core/verify-advance.ts`、`src/core/flow-state.ts`、`src/core/pipeline-meta-transaction.ts`、`src/core/stage-migration.ts`、`src/utils/stage-sequence.ts` | 8 态定义；唯一合法前向目标为配置的 nextStage；confirm gate；FAIL 自动路由；meta 严格事务提交 |
| D5 评审循环 | `src/core/design-review/`（coordinator、entry、issue-ledger、authorization、update-preparation、update-receipt、report-contract、state）、`src/core/code-review/report-contract.ts`、`src/core/feedback/envelope.ts`、`src/utils/review-conclusion.ts`、`src/utils/review-round.ts`、`src/core/loop-breaker.ts`、`src/core/loop-checker.ts` | design-review FAIL→AUTHORIZED UPDATE 计划修订与独立回执；review FAIL→fix 回环；DR-n / CR-n 问题账本；循环熔断与检查 |
| D6 执行器派发与 subagent | `src/core/stage-executor/`（runtime-binding、run-state、terminal、transition-commit、commit-guard、turn-source、recovery）、`src/utils/subagent-rpc.ts`、`src/core/spawn-dispatch-gate.ts`、`src/core/spawn-queue-gate.ts`、`src/utils/spawn-ledger.ts`、`src/utils/subagent-lifecycle-registry.ts`、`src/utils/subagent-identity.ts` | spawn 门控→RPC 派发→terminal observer→spawn 台账三源对账；child 终态只记证据不推进 |
| D7 owner 唤醒与投递 | `src/core/owner-wake.ts`、`src/core/owner-delivery-registry.ts`、`src/core/owner-delivery.ts`、`src/core/owner-escalation.ts`、`src/core/owner-wake-dedupe.ts`、`src/core/owner-approval.ts`、`src/core/deferred-advance.ts`、`src/core/confirm-gate-owner-reprompt.ts`、`src/core/confirm-gate-escalation.ts`、`src/core/settle-tail-consume.ts` | 唤醒 owner 而非最后 hook 运行者；按 `ownerTurnSeq` 去重；失败升级为可见提示；延迟推进重试 |
| D8 守卫与写保护 | `src/core/tool-guard.ts`、`src/core/write-scope/`（decision、code-deny、scoped-writes）、`src/utils/protect.ts`、`src/utils/git-protect.ts`、`src/utils/protect-ask.ts`、`src/utils/bash-parse.ts`、`src/utils/destructive-command.ts` | tool_call 写域拦截；clarify/plan/design-review/review 为全项目减代码写禁列表；develop/fix 对 `docs/design/*_Plan.md` 只读 |
| D9 验证与证据 | `src/core/auto-verifier.ts`、`src/core/verify-file-parser.ts`、`src/core/verify-frontmatter.ts`、`src/core/verify-path-resolver.ts`、`src/core/verifiers/`（file/command/git/keyword/group/design-review/design-review-update/fix-report-edit）、`src/core/commit-proof.ts`、`src/core/stage-evidence.ts`、`src/core/git-invariants.ts`、`src/tools/pipeline-verify.ts` | verify.md = YAML frontmatter 规则 + Markdown 提示；`mode: "hook"`（settle 自动）或 `"tool"`（条件注册 `pipeline_verify`） |
| D10 恢复与看门狗 | `src/core/resume/`（resumability、resume-continuity、run-lookup）、`src/core/resume-dispatch.ts`、`src/core/stage-watchdog.ts`、`src/core/pending-spawn-stall.ts`、`src/core/dormancy.ts`、`src/core/executor-exit-guard.ts`、`src/core/meta-reset.ts` | frozen 决策菜单→resume 单次派发；进度看门狗经 stage-progress 叶子模块上报 |
| D11 auto-pipeline | `src/core/auto-pipeline/`（job-schema、job-state、config-overlay、completion-gate、finalize、clarify-autopilot、settle-seam、stop-policy、round-budget、loop-exhaustion、review-no-progress）、`src/commands/pipeline-auto.ts` | 无人值守 job；状态侧车 `.pi/auto_pipeline/`；完成门、硬停与预算收敛 |
| D12 命令/UI/审计 | `src/commands/`（status/start/init/quit/resume/archive/auto）、`src/core/pipeline-ui.ts`、`src/utils/auditLog.ts`、`src/core/archive/`（scanner、runner）、`src/core/naming/doc-naming.ts`、`src/tools/`（generate-summary、validate-summary、pipeline-handoff） | 用户命令与状态栏同步；日滚 JSON Lines 审计；按命名约定归档；辅助工具 |

工具与订阅清单（与图 1/图 2 一致）：常设工具 6 个 = `stage_advance`、`loop_check`、`pipeline_state`、`generate_stage_summary`、`validate_summary`、`pipeline_handoff`；条件工具 1 个 = `pipeline_verify`（任一 stage `verify.mode === "tool"` 时注册）。`pi.on` 订阅共 8 个 = 7 个工厂 hook 事件（session_start / before_agent_start / tool_call / tool_result / agent_settled / session_shutdown / message_end）+ 直接注册的 `model_select` 观察者 1 个。

## 4. stage 时序

（Phase 1 补全）

## 5. 状态机

（Phase 1 补全）

## 6. stage 验证差异表

（Phase 1 补全）

## 7. 事实来源与交叉引用

（Phase 2 补全）
