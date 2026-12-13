# pi-pipeline 使用指南

> **适用版本**：`@earendil-works/pi-pipeline@0.1.0`
> 本指南按「装起来 → 用起来 → 配明白 → 无人值守 → 出问题」的顺序组织：先跑通第一条流水线，再查每个配置键的取值与用法。

**怎么读这篇文档**

| 你想做的事 | 看哪里 |
| --- | --- |
| 装插件、初始化项目、跑通第一条流水线 | 1. 快速上手 |
| 搞清楚 8 个阶段怎么流转、冻结了怎么恢复、产物叫什么 | 2. 日常使用 |
| 改配置（`pipeline_loop.json` / `verify.md` / 提示词 yml / 协议锚点） | 3. 配置参考 |
| 无人值守跑任务（job YAML、预算、drain） | 4. 自动托管模式 |
| 卡住了、被拦了、要查审计事件 | 5. 排障 |
| 从旧版本升级 | 附录 A. 升级与迁移 |

> 一句话原则：**没有 `/pipeline-start`，插件等同不存在**——不注入提示词、不做写保护、不推进阶段。开始工作前先启动流水线。

---

## 1. 快速上手

### 1.1 安装插件

```bash
# npm
npm install @earendil-works/pi-pipeline

# 或 Bun
bun add @earendil-works/pi-pipeline
```

**运行环境要求**：Node.js >= 18 或 Bun >= 1.0，pi agent SDK `@earendil-works/pi-coding-agent` ^0.80.10。

在 pi agent 的扩展配置中注册插件：

```json
{
  "extensions": [
    {
      "name": "pi-pipeline",
      "module": "@earendil-works/pi-pipeline",
      "factory": "createPipelineFromJson",
      "args": [".pi/pipeline_loop.json"]
    }
  ]
}
```

`args` 里是配置锚点文件。锚点位置固定为 `.pi/pipeline_loop.json`，**不受** `piWorkDir` 改写影响。

### 1.2 初始化项目（`/pipeline-init`）

```text
/pipeline-init
```

该命令在项目根目录创建 `.pi/` 并部署插件资产：

| 子命令 | 作用 |
| --- | --- |
| `/pipeline-init 0` | 创建目录 + 复制模板 |
| `/pipeline-init 1` | 仅生成 `verify.md` 验证规则 |
| `/pipeline-init 2` | 模板预留项（`Template-TODO`）检查 + 模型冲突检测 |
| `/pipeline-init`（不传参） | 等价 0 + 1 |

**`0`（目录与模板）** 会创建：

- `.pi/agents/*.md`：各阶段 agent 定义（平铺，无子目录）
- `.pi/skills/{clarify,plan,develop,review,fix}/`：各阶段 skill 指令
- `.pi/references/`：SOP、`pipeline-stage-prompt.yml`、各阶段 `*_spec/verify.md`、`review-loop-contract.md` 等
- `.pi/domains/`：业务域定义模板
- 项目根 `pipeline_loop.json` + `.pi/guide.md`（本指南）

**重复执行**时弹出交互选项：强制覆盖 / 跳过已存在文件 / 跳过后再补生成 verify / 取消。无 UI 环境默认走跳过策略。`guide.md` 是例外——**始终覆盖**为最新版本，所以升级指南无需手工处理。

**`1`（生成 verify.md）** 按 `pipeline_loop.json` 各阶段的 `skillPath` 读取 `.pi/skills/` 下的 SKILL.md，提取 `**必须**` / `**Must**` 交付项，生成 `.pi/references/{stage}_spec/verify.md`。前置条件是先执行过 `/pipeline-init 0`。

**`2`（预留项与冲突检测）**：

- 扫描 `.pi/skills/*/SKILL.md` 与 `.pi/agents/*.md` 的 `Template-TODO` 标记，命中即列出 `file:line:marker`；全部清除则写状态文件 `{auditDir}/template-residue-check.json`，后续 `/pipeline-start` 通过指纹短路免检；仍有残留则 `/pipeline-start` 启动时阻塞并要求二选（重新检查 / 取消启动）。
- 同时做 SKILL 与插件注入段的冲突/重叠检测（`init.conflictCheck` 控制，见 3.1.1），三选一：auto-optimize / manual-optimize / skip；LLM 不可用时降级跳过。

### 1.3 编写需求文档

把需求写成一份 Markdown 文档，放在设计目录（默认 `docs/design/`），命名 `{序号}_{名称}.md`，例如 `docs/design/241_Feat.md`。

- **文件名就是后续所有产物的命名来源**：`{reqBase}` = 需求文档 basename 去掉 `.md`（`241_Feat`）。plan 文档、commit 文档、评审报告的命名都由它派生（见 2.5）。
- clarify 阶段会在这份文档里追加澄清轮次（`## 第 N 轮澄清` / `## Round N`）与你的答复 `答：…`，最终写入 `## 模型确认` 表示理解确认完成。分节与标记的写法由发布模板的 `verify.md` 规则约定，**不要手改这些格式**，改了就过不了 clarify 验证。
- 需求文档是澄清阶段的**唯一交付物**：verify 规则以它为路径主体，插件用它的路径派生 commit doc 名字。

准备好文档后，下一节启动流水线；启动时未指定文档会弹出候选菜单（候选来源见 3.4.1）。

### 1.4 启动第一条流水线（`/pipeline-start`）

```text
/pipeline-start docs/design/241_Feat.md
```

`doc_file` 是**必填参数**：

| 当前状态 | 行为 |
| --- | --- |
| 首次启动 | 必须给 `doc_file`；缺失则提示 `run /pipeline-start <doc_file> start pipeline loop`，不初始化状态机 |
| 中止后重启（`aborted`） | 已有 `requirementDoc` 则沿用原值正常重启；为空同样要求补 `doc_file`，不静默续跑 |
| 运行中 / 已冻结（`running` / `blocked`） | 拒绝启动，提示用决策菜单处理（见 2.2） |
| 交互会话未给 `doc_file` | 先弹候选文档单选菜单（见 3.4.1）；取消或无 UI 时回落到必填提示 |

启动成功后插件：读取文档 → 生成唯一 `pipelineId` → 置 `currentStage = "clarify"` 并把文档路径写入 `meta.requirementDoc` → 把文档路径注入 clarify 阶段上下文 → 自动派发 clarify 执行者。

**启动模式**由 `startStageMode` 控制（`auto` 默认零交互；`confirm` 中止恢复时弹一次确认；`ask` 弹四选菜单，支持从任意阶段跳级启动）。取值与用法见 3.1.1。

**最小可运行配置**（`pipeline_loop.json`，其余键全部有默认值）：

```json
{
  "llmExtract": true,
  "output": { "pipelineStage": true },
  "stages": {
    "clarify": {
      "agentPath": ".pi/agents/feat-design-plan-agent.md",
      "skillPath": "design/SKILL.md",
      "nextStage": "plan",
      "verify": { "require": true, "completionMarker": ["## 模型确认", "## Model Confirmation"] }
    },
    "plan": {
      "agentPath": ".pi/agents/feat-design-plan-agent.md",
      "skillPath": "plan/SKILL.md",
      "nextStage": "develop",
      "verify": { "require": true }
    },
    "design-review": {
      "agentPath": ".pi/agents/design-review-agent.md",
      "skillPath": "design-review/SKILL.md",
      "nextStage": "develop",
      "verify": { "require": true }
    },
    "develop": {
      "agentPath": ".pi/agents/develop-agent.md",
      "skillPath": "develop/SKILL.md",
      "nextStage": "review",
      "verify": { "require": true, "selfVerifySkip": true }
    },
    "review": {
      "agentPath": ".pi/agents/code-review-agent.md",
      "skillPath": "review/SKILL.md",
      "nextStage": "completed",
      "verify": { "require": true }
    },
    "fix": {
      "agentPath": ".pi/agents/code-review-withfix-agent.md",
      "skillPath": "fix/SKILL.md",
      "nextStage": "review",
      "verify": { "require": true, "selfVerifySkip": true }
    },
    "awaiting_human": { "nextStage": null },
    "completed": { "nextStage": null }
  }
}
```

四个必配/易错字段：

- `stages.{stage}.agentPath`：**必配**，缺任何一个 active stage 的 `agentPath`，`/pipeline-start` 会阻止启动。
- `stages.{stage}.skillPath`：相对 `.pi/skills/` 的 skill 路径，决定 verify 生成时读哪个 SKILL.md。
- `stages.{stage}.nextStage`：下一阶段名，`null` 为终态。**`develop` → `review`、`fix` → `review`、`review` → `completed`** 是质量环的正确拓扑（fix 必须回 review 复验，不允许直跳终态）。
- `stages.review` / `stages.fix` 的 `verify.selfVerifySkip: true`：模型自己跑过同一条验证命令时不重复执行。

完整键表见 3.1.2，全配置可复制示例见 3.1.3。

---

## 2. 日常使用

### 2.1 8 阶段流转与 confirm 确认门

流水线一共 8 个阶段：`clarify → plan → design-review → develop → review ⇄ fix → review(loop) → completed`。

```text
clarify → plan → design-review → develop → review ⇄ fix → review (loop) → completed
                    ↑ PASS/FAIL      ↑ selfVerifySkip      ↑ confirm 门（manual）
                    └ PASS → develop
                    └ FAIL → plan 修正
```

| 阶段 | 做什么 | 你能看到的产物 / 门 |
| --- | --- | --- |
| `clarify` | 读需求文档、识别歧义、逐轮提问，直到你确认理解 | 需求文档里的澄清轮次与 `## 模型确认`；标记落盘后自动验证推进 |
| `plan` | 把澄清结果拆成可执行的开发计划 | `{reqBase}_Plan.md`；plan 门默认人工确认（Approve & Advance / Reject & Rework / Cancel） |
| `design-review` | 审查计划质量，PASS 进 develop，FAIL 回 plan 修订 | `Design_Review_{round}_{reqBase}_Design.md`（+ 修订回执，见 2.5）；模板默认 `confirm.mode: auto` |
| `develop` | 按计划写代码、跑测试、产出交付记录 | 代码 + `{reqBase}_Develop_Commit.md` |
| `review` | 审查代码，写评审报告并声明结论 | `Code_Review_{reqBase}_Develop_Commit_{index}.md`；结论 `通过` → confirm 门 → `completed`，`不通过` → 自动进 fix |
| `fix` | 按评审反馈修复，再回 review 复验 | 代码 + `{reqBase}_Develop_Commit.md`（追加 dev commit id）；**fix 必须经 review 复验才能进终态**，直跳 `completed` / `awaiting_human` 会被硬拦 |
| `awaiting_human` | 冻结等你介入的兜底态 | 决策菜单（见 2.2） |
| `completed` | 终态，流水线结束 | 状态栏 `completed`；插件自动做一次资源清理 |

**阶段交接**：`verify.mode` 为 `hook`（默认）时，执行者干完活进入 idle，插件在 settle 时自动跑验证；通过则自动进入下一阶段。配了 confirm 门的阶段（模板里是 plan / review）验证通过后还要过确认门。

**质量环**（review ⇄ fix）：

- review 声明 `reviewConclusion: "fail"` → 直接转 fix（不经 confirm 门）；声明 pass 或未声明 → 过 verify + confirm 门。
- 评审报告有 Blocker/High/Medium → confirm 门拒绝 → fix → 修复后 **review 复验**（再次 confirm 门）。
- review confirm 门通过 → `completed`。
- 返工轮次按回环边累计，达到 `maxLoopCycles`（默认 5）终止并冻结。

**confirm 确认门**（`stages.{stage}.confirm`，键表见 3.1.2）：

| `mode` | 你会看到什么 |
| --- | --- |
| `auto` | 什么都不弹：插件自动写双语确认标记，verify 自然通过并推进 |
| `manual` | verify 通过后弹确认对话框。plan：Approve & Advance / Reject & Rework / Cancel；review：Approve & Complete / Reject & Send to Fix；Esc = 取消 |
| `smart` | 由模型自评复杂度：复杂时写智能确认标记并要求确认，非复杂时自动推进 |

拒绝去向：plan 拒绝 → 回 `clarify` 重新澄清；review 拒绝 → 进 `fix`，修复后回 `review` 复验；review 通过 → `completed`。

拒绝次数独立计数（不与 `maxLoops` / `maxVerifyAttempts` 混用）；超过 `maxConfirmRejections`（默认 5，可被阶段级 `confirm.maxRejections` 覆盖）后由 `confirmOverflow` 决定：`ask`（默认）弹 Continue/Terminate，`terminate` 直接中止流水线。计数在 start/restart/resume 时复位；plan→clarify→plan、review→fix→review 往返期间保留。

**design-review 的可观察行为**：计划被判定 FAIL 时，插件派发一次修订，把「改了什么」写进独立回执文档，而不是改写 plan 正文；修订完再评一次。轮次预算由 `designReview.maxRounds` 控制（人工轨道的默认值来自模板）。完整的评审回环判据（角色分权、阻断集定义、Issue 台账、收敛门、派发权）单一语义源是部署后的 `.pi/references/review-loop-contract.md`——遇到「谁该修、修到什么程度算过」的争议，以该文件为准，本指南不复述。

### 2.2 冻结与决策菜单

流水线遇到熔断、验证超限、预算耗尽或人工中止会进入 **frozen**（`blocked`）态：工具调用被拦、阶段不推进，改由决策菜单接管。

**四类熔断阈值**：

| 熔断 | 默认阈值 | 触发条件 |
| --- | --- | --- |
| `maxLoops` | 3 | 同一阶段连续测试失败次数 |
| `maxVerifyAttempts` | 3 | 同一阶段验证失败次数 |
| 写域违规桶 | 3 | 同一桶（写域/只读路径）被拒次数 |
| 弹窗快速 dismiss | 5 | 确认弹窗 1.5 秒内被连带取消的次数 |

**六项决策菜单**（冻结时弹出，只在 owner 会话弹，子会话不弹）：

1. **Resume** — 继续当前阶段
2. **Skip** — 跳到 `nextStage`
3. **Rollback** — 回退到 `previousStage`
4. **Restart & New** — 起新流水线（新 `pipelineId`，旧流存档）
5. **Abort & Exit** — 中止并退出
6. **Choose stage…** — 二级菜单选任意阶段断点续传

两个过滤规则：冻结在 `fix` 时，二级菜单不含 `completed`（fix 必须先过 review）；`awaiting_human` 从不进二级菜单。

**耗尽类冻结的附加项**：冻结原因是回环耗尽（`max_loop_cycles` / `no_progress_detected` / `design_review_budget_exhausted` / `review_loop_budget_exhausted`）时，菜单追加：

- **Degraded pass (advance)** — 降级放行到回环出口（完成闸仍必须通过）
- **Reset loop budget (raises the cap)** — 只抬高上限、不清零计数，并解除该回环的再入封禁

`max_loop_cycles` 的专用顺序是：`Set round budget` → `Degraded pass (advance)` → `Reset loop budget` →（有回边时）`Rewind last_round` → `Restart & New` → `Abort & Exit` → `Resume`。宿主没有数值输入能力时，两个「填数字」项隐藏，`advance` 仍可用。

**四个入口**都能把冻结的流水线交回给你：

| 入口 | 触发 |
| --- | --- |
| 自动弹出 | 熔断触发时直接弹 |
| 重放 | 冻结流在会话重启/加载时重放菜单 |
| `/pipeline-start` | 冻结态就地弹菜单 |
| `/pipeline-resume` | 弹一级决策菜单；`--force-resume` 跳过菜单直接解冻（逃生开关） |

`/pipeline-resume` 的边界：有 UI 才弹菜单；子会话或无 UI 时**保持冻结**，只提示冻结原因与命令（审计记录 `resume_skipped_no_menu`），绝不静默解冻。菜单被流式输出打断时 5 秒起指数退避重弹（封顶 60 秒）；你按 Esc 取消后停止主动重试，下一次 settle 仍会重弹。菜单里选 `Choose stage…` 会即时同步状态栏并自动派发目标阶段执行者。

**三种失败的用户可见区别**（决定「继续跑」还是「停下来问你」）：

| 失败类型 | 你会看到 | 升级路径 |
| --- | --- | --- |
| 交付物验证不达标（缺文件、内容不匹配、命令失败） | 模型被唤醒并收到具体失败明细，自动接着改 | 失败计数达 `maxVerifyAttempts` → 冻结 + 决策菜单 |
| 写域违规（写了只读代码目录或白名单外路径） | 本次写入被拒 + 一行可执行提示，流水线**继续运行** | 写域桶满 3 次默认只提示不冻结；`protect.blockedWriteBreaker: "freeze"` 可恢复冻结 |
| git 策略违规 / 破坏性命令 | 命令被拒并说明策略来源 | git 策略桶满 3 次仍会冻结；破坏性命令只提示、永不冻结 |

### 2.3 断点恢复

**`/pipeline-resume` 只做解冻**：解 `blocked` / `awaiting_human`。它**不**唤醒 dormant 流（`completed` / `aborted` / 无 meta），`completed` 要重开请用 `/pipeline-start`。

**`choose_stage` 的默认选中**（二级菜单推断链，逐级回退）：

1. 当前阶段（`awaiting_human` 时取 `previousStage`）
2. `stageVisitOrder` 末位阶段
3. 各阶段摘要里最后一个 `valid` 段的 `nextStage`
4. 全部失效 → 不预选，提示你手选

**跳段后的摘要处置**：向前跳段时，途经且有摘要的段标记 `skipped`；向后回退时，目标段标记 `invalid`；目标是 `completed` 时复用「skip→completed」的终态收尾通道。

**子代理会话持久化（三个开关，两真一假）**：

| 开关 | 位置 | 是否生效 | 出厂值 |
| --- | --- | --- | --- |
| `rememberAgents` | `.pi/subagents.json` | 生效（全局默认） | `true` |
| `persist_session` | agent frontmatter | 生效（覆盖全局） | 未声明 |
| `persistSession` | `.pi/subagents.json` | **无效键**（pi-subagents 静默忽略） | — |

`rememberAgents` 是**可选项，不是前置条件**：本插件不校验、不阻断、不改写它。三种情况下子代理会话只在内存里（不落盘）：嵌套派发（恒不落盘，与开关无关）、`rememberAgents: false`、agent frontmatter 写 `persist_session: false`。

**关闭持久化的能力损失**：不能用 `/resume` 恢复该子代理会话；审计里缺少会话文件链接；不记录执行器绑定。**阶段产出不受影响**——JOIN 成功后状态查询、阶段摘要生成、阶段推进、循环检查都照常可用。

（会话如何被认作父流水线的一部分、证据强弱如何区分，属于排障信息，见 5.2 的 `session_join_parent` 相关审计标记。）

### 2.4 辅助命令

| 命令 | 作用 |
| --- | --- |
| `/pipeline-status` | 查看当前阶段、循环次数、验证状态、保护路径与写域 |
| `/pipeline-init [0\|1\|2]` | 部署/刷新模板、生成 verify.md、预留项与冲突检测（见 1.2） |
| `/pipeline-quit` | 主动退出当前流水线（记 `aborted`），并释放会话级资源 |
| `/pipeline-resume [--force-resume]` | 冻结态弹决策菜单解冻；`--force-resume` 跳过菜单直接解冻 |
| `/pipeline-archive` | 归档旧文档并打 zip（见 3.4.3） |
| `/pipeline-start <doc>` | 启动（或中止后重启）流水线（见 1.4） |
| `/pipeline-auto [--job <id> \| --next]` | 无人值守托管（见 4.2） |

### 2.5 阶段产物与命名规范

| 产物 | 路径 | 谁产出 |
| --- | --- | --- |
| 需求文档 | `docs/design/{序号}_{名称}.md` | 你 |
| 计划文档 | `docs/design/{reqBase}_Plan.md` | plan |
| 设计评审报告 | `docs/design/Design_Review_{round}_{reqBase}_Design.md` | design-review |
| 设计修订回执 | `docs/design/Design_Review_Update_{round}_{operationId}_{reqBase}_Design.md` | design-review（修订时） |
| develop / fix 交付记录 | `docs/design/{reqBase}_Develop_Commit.md` | develop、fix |
| 代码评审报告 | `docs/review/Code_Review_{reqBase}_Develop_Commit_{index}.md` | review |
| 代码 | `src/**` 等业务目录 | develop、fix |
| 阶段摘要 | `{auditDir}/{pipelineId}/{stage}.md` | 插件（内部产物，不要当交付目录用） |
| 审计日志 | `{auditDir}/{pipelineId}/log/YYYYMMDD_audit.log` | 插件（无归属事件落 `{auditDir}/system/log/`） |

**命名规范 v2**：所有设计交付文档名由同一命名源派生——`{reqBase}` = 需求文档 basename 去掉扩展名（plan 文档名会先剥掉尾部 `_Plan` / `_plan` 得到 `{reqBase}`）。历史上写过旧名字的项目仍能被读取（`*_commit.md`、`code_review_*`、`review-design-{round}-{plan名}` 都属读取兼容），但新写入一律用上表命名。

**commit doc 命名规范**：develop / fix 的交付记录必须从**需求文档** basename 派生，即 `{reqBase}_Develop_Commit.md`，不得从计划文档名派生。例如需求文档是 `docs/design/182_Bug.md`，交付记录应为 `docs/design/182_Bug_Develop_Commit.md`。验证路径解析器会把交付记录 glob（新版 `*_Develop_Commit.md` / 旧版 `*_commit.md` 双模式）收窄到 `docs/design/{reqBase}_Develop_Commit.md`。

**设计修订回执命名**：`Design_Review_Update_{round}_{operationId}_{reqBase}_Design.md`。回执路径始终由插件派生，plan 正文不出现修订协议段。

**路径约定**：业务交付物一律写用户可见目录（`docs/design/`、`docs/review/`）；`{auditDir}/` 只放插件内部产物（摘要、审计、注册表），不要把它当交付目录。


---

## 3. 配置参考

> 本部分把五个配置面的键写全：`pipeline_loop.json`、auto job YAML（第 4 部分）、`verify.md` 规则、阶段提示词 yml、clarify 协议锚点。每个键给出取值域、默认值和「什么时候需要改它」。键表统一一行一键。

### 3.1 pipeline_loop.json 顶层与 stages

初始化后项目根目录会生成 `pipeline_loop.json` 模板。它描述阶段拓扑、写域、保护链与运行期行为；**改完不需要重启进程**，`/reload` 即可生效。

#### 3.1.1 顶层键表

| 键 | 取值域 | 默认值 | 说明 / 什么时候需要改它 |
| --- | --- | --- | --- |
| `stages` | 对象（阶段名 → 阶段配置） | 发货模板已含 8 个阶段 | 只有列出的阶段参与流水线；子键见 3.1.2 |
| `projectRoot` | 路径 | 进程 `cwd` | 插件解析所有相对路径的基准；一般不用改 |
| `auditDir` | 项目相对路径 | `".pi/audit"` | 审计日志与阶段摘要目录。子结构：`{pipelineId}/log/` 存审计日志、`system/log/` 存无归属事件、`{pipelineId}/step-{n}/loop-{n}/` 存 diff 归档。要接外部日志采集时改它 |
| `domainDir` | 路径（支持 `~` 与绝对路径） | `".pi/domains"` | 业务域定义目录。查找链：项目级 `domainDir` → `~/.pi/domains` → 跳过（无域上下文）。用域规则约束阶段行为时配置 |
| `piWorkDir` | 非空相对路径（禁 `..`） | `".pi"` | 插件资产目录。所有以 `.pi/` 开头的配置值在解析期重写到此目录；**例外**：配置锚点 `.pi/pipeline_loop.json` 永不受影响。非法值告警并回落 `".pi"`。**改后必须重跑 `/pipeline-init` 并重启 pi** |
| `maxLoops` | 正整数 | `3` | 单阶段「测试失败重试」上限。弱模型或大改造时适当放大 |
| `maxLoopCycles` | 正整数 | `5` | 返工轮次上限（review↔fix 一次往返耗 1）：只有返工回退与回环入口边计数，前进边与首访不计数。与 `maxLoops`（单阶段重试）、`maxVerifyAttempts`（验证重试）三者互不影响 |
| `maxVerifyAttempts` | 正整数 | `3` | 同一阶段验证失败次数上限，达到即冻结。auto job 的 `verify.maxAttempts` 可覆盖它（见 4.1） |
| `verify` | 对象 | 全键未设置 | **全局 verify 默认值**：目前只有 `requireCommitProof`（提交证据对账）、`requireCommitContract`（提交契约）、`requireGitInvariants`（分支/stash 不变量）在这一层被消费；阶段级 `stages.{stage}.verify` 优先。想全局收紧时用它，单阶段例外时用阶段级键 |
| `spawnWaitTimeoutMs` | 正整数（ms） | `120000` | 同名子代理仍存活时的等待上限：既管确认门在子代理 live 时的后置等待，也管 design-review 修订操作「执行者是否已退出」的判定界。**同一工程里修订实测常在 200 秒以上**，若你的修订很慢，把它调到实测时长的 1.5–2 倍（如 `300000`），并显式写进配置而不是依赖默认值；太小的代价是多一次「暂停等人工」 |
| `output.pipelineStage` | boolean | `true` | 是否在 TUI 状态栏显示阶段转换。状态栏形如 `[ {pipelineId} • {stage} -> {nextStage} ]`（下一阶段置灰；`completed` 无箭头；无流水线时显示 `Pipeline → {stage}`） |
| `llmExtract` | boolean | `false`（发货模板为 `true`） | 生成 `verify.md` 时是否用 LLM 提取交付项。开启后会结合技术栈检测生成贴合项目的命令，建议保持 `true` |
| `protect` | 对象 | 见 3.2 | 文件保护、git 写策略、危险命令与越界写策略。**详见 3.2** |
| `startStageMode` | `"auto"` \| `"confirm"` \| `"ask"` | `"auto"` | `/pipeline-start` 的启动交互，见下表 |
| `audit.promptSnapshot` | `"full"` \| `"plugin"` \| `"off"` | `"full"` | 提示词快照审计：`full` 记完整系统提示词、`plugin` 只记插件注入段、`off` 不记。排障或比对注入内容时用 |
| `audit.autoDecisions` | boolean | `true` | **只**控制 `pipeline_auto_decision` 一个事件（每个自动决策一条，量最大）；生命周期与安全类审计恒写 |
| `init.conflictCheck` | `"model"` \| `"off"` | `"model"` | `/pipeline-init 2` 是否做 SKILL 与插件注入段的模型冲突检测。CI 里想省一次模型调用时设 `off` |
| `maxConfirmRejections` | 正整数 | `5` | 每个阶段的确认门拒绝次数上限（阶段级 `confirm.maxRejections` 可覆盖） |
| `confirmOverflow` | `"ask"` \| `"terminate"` | `"ask"` | 拒绝次数超限后的行为：`ask` 弹 Continue/Terminate，`terminate` 直接中止 |
| `compact` | 对象 | `{ enabled: true, tokenThreshold: 100000 }` | **终态上下文压缩**：流水线到达 `completed` 后触发一次上下文压缩（把本轮上下文压成摘要，方便接着开下一轮）。它不是 pi 自身的自动压缩机制 |
| `compact.enabled` | boolean | `true` | 是否在终态做这次压缩；长任务连续跑很多轮时建议保持开启 |
| `compact.tokenThreshold` | 正整数（token） | `100000` | 上下文小于该值时跳过压缩（省一次开销） |
| `compact.customInstructions` | 字符串 | 内置压缩指令 | 覆盖压缩时给模型的指令（要保留哪些上下文指针）。团队有自己的交接约定时改它 |
| `docs` | 对象 | 见 3.4 | 文档目录布局，**详见 3.4.1 / 3.4.2** |
| `archive` | 对象 | 见 3.4 | 归档扫描范围与落点，**详见 3.4.3** |
| `decisionPolicy` | 对象 | 块缺省（不生效） | **210 决策 provider 链**：无人应答时按时间自动决策。与 auto job 的 `freezePolicy` **不是一回事**：`decisionPolicy` 是「规则对象」（含决策与目标阶段），`freezePolicy` 是「动作字符串」。两者可以共存，auto 任务的 `freezePolicy` 永不写入本块 |
| `decisionPolicy.enabled` | boolean | 块存在即 `true`（显式 `false` 关闭） | 关掉这条链就让菜单等人，不做自动决策 |
| `decisionPolicy.decisionWaitTimeoutMs` | 正整数（ms） | `600000` | 人工槽位的等待时长；超时后按规则自动决策 |
| `decisionPolicy.byReason` | 对象（冻结原因 → 规则） | 空 | 全局「原因 → 决策」表；规则形如 `{ decision, targetStage?, budgetValue? }`（`decision` 为 `resume` / `abort` / `choose_stage` / `set_budget` 等；`choose_stage` 必须给 `targetStage`，`set_budget` 必须给正整数 `budgetValue`）。想让某类冻结自动恢复时用它 |
| `decisionPolicy.stages` | 对象（阶段名 → `{ byReason }`） | 空 | 阶段级覆盖，优先于全局 `byReason` |
| `watchdog` | 对象 | 缺省（不启用） | 阶段看门狗：墙钟超时或长时间无进展时按看门狗规则处理。**必须显式写 `enabled: true` 才生效**（仅出现块不等于开启） |
| `watchdog.enabled` | boolean | `false` | 看门狗总开关；必须显式为 `true` |
| `watchdog.stageTimeoutMs` | 正整数（ms） | `5400000`（90 分钟） | 单阶段墙钟上限（从 `stageStartTime` 起算） |
| `watchdog.stageIdleTimeoutMs` | 正整数（ms） | `900000`（15 分钟） | 无进展上限：只有白名单内的进展事件才会续期空闲时钟 |
| `designReview.decisionAutoReprompt` | `"once"` \| `"off"` | `"once"` | design-review 等待人工决策时，owner 首轮 settle 是否自动重提示一次确认门。想完全靠人工点菜单时设 `off` |

**`startStageMode` 三模式**：

| 模式 | 行为 | 适用 |
| --- | --- | --- |
| `"auto"`（默认） | 零交互：全新 → clarify；中止后按「恢复 / 新建」矩阵自动选 | CI、自动化 |
| `"confirm"` | 中止且可恢复时弹一次「Resume at {stage}?」确认 | 防误操作 |
| `"ask"` | 弹四选菜单：Resume stage / New pipeline / Spec stage / Cancel | 想跳级启动 |

`ask` 的 **Spec stage** 可从任意可恢复阶段启动（`awaiting_human` / `completed` 除外），并自动重建前序阶段链；起步校验只覆盖起始阶段及其后续可达阶段，所以跳级启动不会被前面阶段的 `verify.md` 缺失拦住。全新启动或指定阶段启动成功后，插件自动 @ 该阶段执行者进入工作；无 pi SDK 或无 `agentPath` 时只提示，不阻断启动。

**`spawnWaitTimeoutMs` 再说明一点**：基于「活体探针」的那条等待通道上限是该值的 2 倍（探针每次重采新鲜证据，所以界更宽，但仍然有界）；抬高本键会同比抬高这条上限，不会取消它。

#### 3.1.2 stages.* 键表

| 键 | 取值域 | 默认值 | 说明 / 什么时候需要改它 |
| --- | --- | --- | --- |
| `stages.{stage}.require` | boolean | `true` | `false` = 该阶段使用默认空配置（等价于把阶段从流水线里拿掉） |
| `stages.{stage}.requireDomain` | boolean | `false` | 该阶段是否要求业务域上下文；`true` 时缺域会阻止推进 |
| `stages.{stage}.agentPath` | 项目相对路径 | 无（**必配**） | agent 定义文件。`/pipeline-start` 会校验所有启用阶段都配了它，缺一个就阻止启动 |
| `stages.{stage}.skillPath` | 相对 `.pi/skills/` 的路径 | `{stage}/SKILL.md` | 决定 `/pipeline-init 1` 读哪个 SKILL.md 提取交付项 |
| `stages.{stage}.nextStage` | 阶段名 \| `null` | 按阶段 | 下一阶段；`null` 为终态。质量环必须是 `develop → review`、`fix → review`、`review → completed` |
| `stages.{stage}.allowedWritePaths` | glob/前缀数组 | 按阶段类型（见 3.3.1） | 本阶段写白名单；显式值**整体替换**默认值 |
| `stages.{stage}.allowedReadOnlyPaths` | glob/前缀数组 | `["src/", "scripts/"]`（只读四阶段）、`["docs/design/*_Plan.md"]`（develop/fix） | 本阶段只读集，优先于写白名单，**详见 3.3.2** |
| `stages.{stage}.verify.require` | boolean | `true` | 是否做 hook 自动验证（settle 后执行） |
| `stages.{stage}.verify.verifyFile` | 文件名 | `verify.md` | 验证规则文件名（位于 `.pi/references/{stage}_spec/`） |
| `stages.{stage}.verify.mode` | `"hook"` \| `"tool"` | `"hook"` | 验证触发方式，见下表 |
| `stages.{stage}.verify.selfVerifySkip` | boolean | `false` | 模型自己跑过同一条命令就跳过重跑，见下 |
| `stages.{stage}.verify.completionMarker` | 字符串 \| 字符串数组 | 未设置（不预检） | 交互阶段的完成标记预检，见下 |
| `stages.{stage}.verify.requireCommitProof` | boolean | `false` | 要求交付记录里的提交 id 能被 git 对账（完成闸要用）。develop/fix 想更严时开 |
| `stages.{stage}.verify.requireCommitContract` | boolean | `true`（对「提交契约阶段」） | 提交契约开关：开着时插件保证该阶段的 git 提交能力并校验提交不变量；显式 `false` 会冻结流水线并提示原因（`commit_contract_capability_disabled`）。非 boolean 值告警并丢弃 |
| `stages.{stage}.verify.requireGitInvariants` | boolean | 契约阶段默认开 | 分支/stash 不变量断言：阶段中途切分支或 stash 会被判失败并给出纠偏命令。优先级：阶段级 > 全局级 > 契约默认 |
| `stages.{stage}.confirm.mode` | `"auto"` \| `"manual"` \| `"smart"` | `"auto"` | 确认门模式（行为见 2.1） |
| `stages.{stage}.confirm.maxRejections` | 正整数 | 继承 `maxConfirmRejections`（5） | 该阶段确认门拒绝上限 |
| `stages.{stage}.guard.blockedTools` | 字符串数组 | `[]` | 该阶段直接拦掉的工具名；拦截**不计**违规、不触发熔断。典型用法：clarify 阶段填 `["ask_user_question"]`，强制模型把问题写进需求文档而不是弹交互 |
| `stages.{stage}.guard.suppressDuplicateSpawn` | boolean | `true` | 同名执行者已在跑时抑制重复派发（clarify / plan 常用；其它阶段默认已开） |
| `stages.{stage}.protect.gitModify` | `"allow"` \| `"block"` \| `"ask"` | 继承全局 `protect.gitModify` | 该阶段的 git 写策略覆盖（只有这个子键在阶段级有效） |
| `stages.{stage}.protect.whitelistMiss` | `"ask"` \| `"deny"` \| `"allow"` | 继承全局 `protect.whitelistMiss` | 该阶段的越界写处置覆盖（四级解析的第一级，见 3.2） |

**`verify.mode` 两种触发方式**：

| 模式 | 触发时机 | 适用 |
| --- | --- | --- |
| `hook`（默认） | 执行者进入 idle，插件自动验证 | clarify / plan / design-review / develop / review / fix 全部推荐 |
| `tool` | 模型调用 `stage_advance` 时在工具内部验证 | 需要模型显式「交卷」的定制流程 |

review 的验证是把「结论：通过 / 不通过」当规则校验结论存在；模型声明 `reviewConclusion: "fail"` 会自动路由到 fix，声明 pass 或未声明则走 verify + confirm 门（避免 review↔fix 死循环）。

**`verify.selfVerifySkip` 的判定口径**：模型在本阶段成功执行过同一条 `requiredCommand`（命令 token 前缀匹配，`./mvnw` 与 `mvnw` 等价）且退出码为 0，就跳过重执行、只写一条审计；此后一旦有写文件成功记录，该结论失效、强制重验。子代理通过 `VERIFIED_COMMANDS: cmd1,cmd2` 返回的命令也算已验证。develop / fix 建议开启。

**`verify.completionMarker` 的预检流程**：

1. settle 时若配了标记，先检查需求文档里是否出现**任一**标记（字符串 = 单标记；数组 = 别名，首项是注入提示用的 primary）；
2. 标记已落盘 → 正常验证；
3. 标记未落盘 → 跳过验证、不推进、**不计** `maxVerifyAttempts`（避免空转冻结），并记 `verify_completion_marker_pending`；
4. **空数组等价于未配置**（不预检）。

`pipeline_loop_job.json` 里的 `modelConfirm.markers` 只在预检已启用时追加接受别名，**不会**单独开启预检。

#### 3.1.3 全配置可复制示例

以下示例包含本文件所有可用字段（含逐字段注释），可直接复制后改值：

```jsonc
{
  // ── 顶层字段 ──
  "maxLoops": 3,                    // 单阶段最大测试失败重试次数
  "maxLoopCycles": 5,               // 返工轮次上限（review↔fix 一次往返耗 1；只有回退/回环入口边计数）
  "maxVerifyAttempts": 3,           // 同一阶段验证失败次数上限
  "llmExtract": true,               // 启用 LLM 辅助提取交付项（推荐开启，结合技术栈检测）
  "auditDir": ".pi/audit",          // 审计日志目录
  "piWorkDir": ".pi",               // 插件资产目录（改后重跑 /pipeline-init 并重启）
  "domainDir": ".pi/domains",       // 业务域定义目录（项目级 → ~/.pi/domains → 跳过）
  "spawnWaitTimeoutMs": 120000,     // 同名子代理等待上限（慢修订建议 300000）
  "startStageMode": "auto",         // auto | confirm | ask
  "maxConfirmRejections": 5,        // 确认门拒绝次数上限
  "confirmOverflow": "ask",         // ask | terminate
  "output": {
    "pipelineStage": true           // TUI 状态栏显示当前阶段
  },
  "audit": {
    "promptSnapshot": "full",       // full | plugin | off
    "autoDecisions": true           // 只控制 pipeline_auto_decision 事件
  },
  "init": {
    "conflictCheck": "model"        // model | off
  },
  "compact": {
    "enabled": true,                // 终态压缩
    "tokenThreshold": 100000,       // 低于该 token 数跳过压缩
    "customInstructions": "Pipeline completed. Preserve the plan doc path, the commit ids and the open review ids."
  },
  "decisionPolicy": {
    "enabled": true,                // 块存在即 true；显式 false 关闭
    "decisionWaitTimeoutMs": 600000,
    "byReason": {
      "verify_budget": { "decision": "resume" }
    },
    "stages": {
      "review": { "byReason": { "no_progress_detected": { "decision": "abort" } } }
    }
  },
  "watchdog": {
    "enabled": false,               // 必须显式 true 才生效
    "stageTimeoutMs": 5400000,      // 单阶段墙钟上限
    "stageIdleTimeoutMs": 900000    // 无进展上限
  },
  "designReview": {
    "decisionAutoReprompt": "once"  // once | off
  },
  "protect": {
    "gitignore": true,              // 解析 .gitignore 动态保护
    "gitignoreModify": "protect",   // protect | allow（只影响 write/edit/bash，不影响 git add/commit）
    "paths": ["dist/"],             // 追加硬编码保护（与 .pi/、AGENTS.md、.git/ 合并）
    "allow": ["docs/design/", "src/template/"],  // 仅放开 gitignore 动态保护的编辑；git add/commit 仍拦截
    "ask": true,                    // 受保护写入/危险命令弹三选一对话框
    "gitModify": "allow",           // 全局 git 写策略（三级链第 2 级）
    "destructiveCommand": "ask",    // ask | deny（危险命令细粒度覆盖）
    "protectedPathPolicy": "ask",   // ask | deny（受保护路径写对话框覆盖）
    "blockedWriteBreaker": "notify",// notify | freeze（写域桶满额后的裁决）
    "whitelistAllow": [],           // 只豁免 whitelist_miss 的项目相对 glob
    "allowOutsideRoot": [],         // 项目外允许根（绝对路径；非空即替换 OS 临时根）
    "whitelistMiss": {
      "mode": "ask",                // ask | deny | allow（缺省即 ask；字符串简写亦等价）
      "stages": { "review": "deny" } // 表项覆盖全局 mode
    }
  },
  // ── 阶段配置 ──
  "stages": {
    "clarify": {
      "agentPath": ".pi/agents/feat-design-plan-agent.md",  // 必配
      "skillPath": "design/SKILL.md",
      "nextStage": "plan",
      "requireDomain": false,        // 是否要求业务域上下文
      "allowedWritePaths": ["**"],   // 项目内全量写（代码目录由 allowedReadOnlyPaths 表达）
      "allowedReadOnlyPaths": ["src/", "scripts/"],  // 代码目录禁写（整体替换）
      "guard": {
        "blockedTools": [],          // 阶段级工具拦截（不计违规）
        "suppressDuplicateSpawn": true
      },
      "verify": {
        "require": true,
        "verifyFile": "verify.md",
        "mode": "hook",
        "requireCommitProof": false, // 提交证据对账（完成闸）
        "completionMarker": ["## 模型确认", "## Model Confirmation"]  // 空数组 = 不预检
      }
    },
    "plan": {
      "agentPath": ".pi/agents/feat-design-plan-agent.md",
      "skillPath": "plan/SKILL.md",
      "nextStage": "develop",
      "allowedWritePaths": ["**"],
      "allowedReadOnlyPaths": ["src/", "scripts/"],
      "confirm": { "mode": "manual", "maxRejections": 5 },
      "verify": { "require": true }
    },
    "design-review": {
      "agentPath": ".pi/agents/design-review-agent.md",
      "skillPath": "design-review/SKILL.md",
      "nextStage": "develop",
      "allowedWritePaths": ["**"],
      "allowedReadOnlyPaths": ["src/", "scripts/"],
      "confirm": { "mode": "auto" },
      "verify": { "require": true }
    },
    "develop": {
      "agentPath": ".pi/agents/develop-agent.md",
      "skillPath": "develop/SKILL.md",
      "nextStage": "review",
      "allowedWritePaths": ["**"],
      "requireDomain": false,
      "verify": {
        "require": true,
        "selfVerifySkip": true,
        "requireCommitProof": true,          // 交付记录的提交 id 必须能对账
        "requireCommitContract": true,       // 提交契约阶段：保证 git 提交能力
        "requireGitInvariants": true         // 分支/stash 不变量
      }
    },
    "review": {
      "agentPath": ".pi/agents/code-review-agent.md",
      "skillPath": "review/SKILL.md",
      "nextStage": "completed",       // 通过 → completed；fail 由 reviewConclusion 声明自动路由至 fix
      "allowedWritePaths": ["**"],
      "allowedReadOnlyPaths": ["src/", "scripts/"],
      "confirm": { "mode": "manual" },
      "verify": { "require": true }
    },
    "fix": {
      "agentPath": ".pi/agents/code-review-withfix-agent.md",
      "skillPath": "fix/SKILL.md",
      "nextStage": "review",          // fix 复验后回 review 复验，由 review 确认门收敛到完成
      "allowedWritePaths": ["**"],
      "allowedReadOnlyPaths": ["docs/design/*_Plan.md"],
      "verify": { "require": true, "selfVerifySkip": true }
    },
    "awaiting_human": { "nextStage": null },
    "completed": { "nextStage": null }
  }
}
```

> 只读四阶段（clarify / plan / design-review / review）的写域是「项目内除代码目录外放行」：`allowedWritePaths: ["**"]` 只放开项目内，代码目录由 `allowedReadOnlyPaths` 表达（见 3.3.2）。阶段里**省略**这两个键就使用阶段类型默认值；显式写会**整体替换**默认值。

### 3.2 protect 家族（文件保护与命令策略）

`protect` 回答一个问题：**agent 想写/删/提交时，插件凭什么放行或拦截**。它由三层叠加：

1. **硬编码保护**：`.pi/`、`AGENTS.md`、`.git/`（外加 `protect.paths` 追加项）——始终受保护，`allow` 也放不开；
2. **动态保护**：解析项目 `.gitignore`（支持嵌套、`**` 通配、`!` 取反），命中的路径默认不能改；
3. **`allow` 例外**：只放开「gitignore 动态保护」的**编辑**权限（如 `docs/design/`、`src/template/`），**不放开** `git add` / `git commit`，也不影响硬编码保护。

**全键表**（`protect.*`）：

| 键 | 取值域 | 默认值 | 说明 / 什么时候需要改它 |
| --- | --- | --- | --- |
| `protect.gitignore` | boolean | `true` | 是否解析 `.gitignore` 做动态保护。关掉后 gitignore 层完全不参与判定 |
| `protect.gitignoreModify` | `"protect"` \| `"allow"` | `"protect"` | gitignore 是否参与**修改**保护。`protect` = 命中的路径不可写/不可删（历史行为）；`allow` = 可写可删，但 `git add` / `git commit` 的拦截**不变**（那条链从不读本键）。与 `allow` 的区别：`allow` 是**按路径**豁免，本键是**整层**开关。生成物目录（如被 gitignore 的 `dist/`）需要 agent 清理时用它 |
| `protect.paths` | 路径数组 | `[]` | 追加硬编码保护项（与内置三项合并）；这些路径不能通过 `allow` 豁免 |
| `protect.allow` | 路径/前缀数组 | `[]` | 从 gitignore 动态保护中豁免**编辑**。目录按尾 `/` 归一化做边界匹配。**典型场景**：业务 `.gitignore` 写了 `docs/**`，导致 agent 改不了设计文档 → 把 `docs/` 加进 `allow`；此时能编辑，但 `git add docs/**` 仍被拦（符合「gitignore 里的东西不该入库」的原意） |
| `protect.ask` | boolean | 模板发货 `true`（代码缺省 `false`） | 全局兜底开关：受保护路径写入与危险命令是否弹三选一对话框。`false` = 直接拦截 |
| `protect.gitModify` | `"allow"` \| `"block"` \| `"ask"` | 按阶段矩阵（见下） | git 原生写子命令（add/commit/merge…）的策略。三级解析：`stages.{stage}.protect.gitModify` > `protect.gitModify` > 内置矩阵。危险子命令（`filter-branch`、`reset --hard`、`push --force` 等）**恒拒**，不受本键影响 |
| `protect.whitelistMiss` | `"ask"` \| `"deny"` \| `"allow"`，或 `{ mode, stages }` 对象 | `"ask"` | 写域越界（写到本阶段写白名单之外）的处置。**模板故意不发货本键**（不写即 `ask`）。要回到 218 之前「越界写 = 硬阻断」请显式写 `"deny"` |
| `protect.destructiveCommand` | `"ask"` \| `"deny"` | 继承 `protect.ask` | 危险命令对话框的细粒度覆盖。**系统路径上的危险命令恒被拦截，任何配置都不能放宽**（`rm`/`mv`/`chmod`/`chown` + 系统路径）；唯一例外是项目外允许根的严格子路径上的 `rm`/`mv`，见 `allowOutsideRoot`。继承规则：未设置时 `protect.ask: true` → `ask`，否则 `deny` |
| `protect.protectedPathPolicy` | `"ask"` \| `"deny"` | 继承 `protect.ask` | 受保护路径写对话框的细粒度覆盖。只管**项目内**受保护路径；项目外目标与 git 兜底门仍看 `protect.ask`。想「受保护路径直接拦、危险命令仍弹窗」时用它 |
| `protect.whitelistAllow` | 项目相对 glob 数组 | `[]` | 只豁免「未命中 stage 写白名单」这一分类，且在 deny 之前判定（`whitelistMiss: "deny"` 时同样生效），命中写节流审计。**与 `allow` 不同**：`allow` 只管 gitignore 层。受保护路径、git 策略、项目外目标**永不**被它豁免 |
| `protect.allowOutsideRoot` | 绝对路径数组 | `[]`（= OS 临时根） | 项目外允许写的根集合。未设置/空 = `{os.tmpdir() realpath, /tmp, /private/tmp}`；非空 = **替换**（临时根不再隐含，替换时写一次启动审计 `scratch_roots_replaced` 并发一条一次性通知）。只有**严格子路径**可写（目标 ≠ 根且在根之下）；根本身、glob 目标（`/tmp/*`）恒拒；`chmod`/`chown` 在本通道治理域内恒拒。链接目标解析后落在根外一律拒绝。非法条目（相对路径、含 glob 元字符、无法规范化）启动即报错 |
| `protect.blockedWriteBreaker` | `"notify"` \| `"freeze"` | `"notify"` | 写域违规桶（`dynamic_write_scope` / `read_only_path`）满 3 次后的裁决。`notify` = 继续计数、写一条节流审计 + 一行可执行提示，流水线**继续跑**；`freeze` = 恢复 235 之前的冻结 + 决策菜单。两条硬规则：① **子会话恒 `notify`**，配置改不动它；② `git_policy` / `legacy` 两个桶不受本键影响，第三次拒绝照旧冻结；破坏性命令桶**永不冻结**（只提示）。**与 `confirmOverflow` 无关**：后者管确认门拒绝次数，前者管违规桶。auto 任务会把本键钉在 `notify`（无人可裁决菜单） |

**git 写策略矩阵**（`protect.gitModify` 的第三级默认）：`clarify` / `plan` / `review` / `completed` / `awaiting_human` = `block`；`develop` / `fix` = `allow`。

> **提交契约的例外**：被要求「必须提交」的阶段（其 `verify.md` 里有 `requiredGit` 规则，默认模板里是 develop / fix）**不受**全局 `block` 约束——插件在内存中为该阶段放开提交能力（每条一次审计 `git_policy_contract_elevated`），否则「必须提交」与「禁止提交」自相矛盾。非契约阶段（plan / review / clarify）完全不受影响。被 job 的 `writePolicy.gitModify` 拦住时会明确提示策略来源。

**`protect.ask`：三选一对话框**

`protect.ask: true` 时，agent 尝试编辑受保护路径会弹 3 选 1，而不是直接拦：

1. **Follow plugin default rules (default)** — 按默认规则处理（拦截）
2. **Allow this edit only** — 只允许本次
3. **Allow edits for this session** — 本会话内该路径免询问

触发范围：agent 的 write/edit/bash 修改；`/pipeline-init 1` 对**已存在** `verify.md` 的覆盖写入（首次生成不弹窗）。Esc 或无 UI → 按默认（拦截）处理，每次决策都记 `pipeline_protect_ask`。

**拦截不会中断流水线**：只 block 当次工具调用并把原因反馈给模型，不冻结、不计入失败计数，模型改道即可继续推进。

**bash 的特殊放行规则**（避免误伤常见写法）：

- fd 重定向（`2>&1`、`1>&2`、`>&2`）不算写目标；
- `/dev/*` 设备路径（`> /dev/null`、`> /dev/stderr`）不算写目标；
- 重定向类目标落在项目外时放行（`/tmp/*`、绝对路径重定向）；但 `> /dev/sda` 这类破坏性目标仍由危险命令检查拦截；
- file-arg 类目标（`rm`/`mv`/`cp`/`touch`/`tee`）保护不变——项目外仍按 `allowOutsideRoot` 与 `whitelistMiss` 治理。

**越界写三态：`protect.whitelistMiss`**

命中写白名单之外的路径时（例如只读阶段写源码、或写到项目外的非允许根），由它决定处置：

| 模式 | 行为 | 审计 |
| --- | --- | --- |
| `"ask"`（默认） | 一次合并菜单询问（批量目标折叠成 `… +N`）；无 UI 时退化为拒绝（fail-closed） | `pipeline_write_ask`、`pipeline_write_ask_denied`、`whitelist_miss_*` |
| `"deny"` | 立即拦截（与 218 之前逐字节一致，计入 `read_only_path` 桶） | 不写 `whitelist_miss_allowed` |
| `"allow"` | 放行并留痕（每阶段+类别 60 秒节流） | `whitelist_miss_allowed` |

**四级解析链**（高 → 低）：

1. `stages.{stage}.protect.whitelistMiss`（阶段块，单值）
2. `protect.whitelistMiss.stages.{stage}`（全局表里的阶段覆盖）
3. `protect.whitelistMiss.mode`（或字符串简写 `protect.whitelistMiss` 本身）
4. 缺省 `"ask"`（形状不可识别也降级为 `ask`，绝不降级为 `deny`）

**无 UI 退化**：宿主没有可用菜单时，凡需要人工决策的批次（`ask` 模式的越界写、`allow` 模式下含受保护路径的混合批次）一律退化为**可见的拒绝**（fail-closed，计入 `read_only_path`，原因里带出口提示），并记 `whitelist_miss_no_ui_fallback`。

**安全边界**：`whitelistMiss` 只放松「白名单未命中」这一层——硬编码保护、gitignore 动态保护、git 策略、破坏性命令检查都在自己的通道里先决策，不受它影响；`allow` 模式也不放开任何受保护路径。连续拒绝按阶段计数，超过阈值升级为冻结并记 `whitelist_miss_denial_overflow`；`rollback` / `restart` / `rewind_last_round` 清空计数，`resume` **不**清空（同一决策周期内的连续拒绝仍要能升级）。

**写域桶满额后你会看到什么**（`blockedWriteBreaker` 的用户可见面）：`dynamic_write_scope`（design-review 写域拒绝）与 `read_only_path`（只读/白名单拒绝）两个桶满 3 次后默认**不冻结**——计数继续、写一条节流审计 `protect_breaker_notify` + 一行可执行提示，pipeline 维持 `running`，模型改道即可纠偏；显式 `"freeze"` 才恢复冻结。child 会话在这两个桶上**永远**只提示、不冻结。`git_policy`（受保护阶段的 git 写命令）与 `legacy`（无来源标记的历史条目）两个桶第三次拒绝仍冻结 + 弹菜单。

**拒绝文案的三段式**（模型读到的就是判据）：首行说明拒绝事实与所在阶段；`Allowed now:` 列出当前**真实**可写域（含「项目内除代码目录外放行」「交付物身份不等于白名单」「暂停自愈窗口的下一步」）；最后 `Denied by <键名>: <命中项>` + 节流提示 + `Next step:` 一条可执行的改法。

**只读阶段「全量写 + 代码目录禁写」不是配置冲突**：只读阶段的 `allowedWritePaths: ["**"]` 与 `allowedReadOnlyPaths: [...]` 是设计内形态（窄化由禁写集表达），不会产生「读写交集」告警；只有「**窄**写白名单 ∧ 与只读集重叠」才是真冲突。

### 3.3 Stage 写域与只读保护

两层叠加：`allowedWritePaths` 说「本阶段允许写哪里」，`allowedReadOnlyPaths` 说「即使在写域内也禁止写哪里」，后者优先。

#### 3.3.1 allowedWritePaths 写白名单

配置位置：`stages.{stage}.allowedWritePaths`。

```jsonc
{
  "stages": {
    "plan": {
      "allowedWritePaths": ["**"],                    // 只读阶段默认：项目内全量写，代码目录由只读集表达
      "allowedReadOnlyPaths": ["src/", "scripts/"]     // 默认代码目录，整体替换
    },
    "develop": {
      "allowedWritePaths": ["**"]                      // develop/fix 默认：全放开（项目外仍由 allowOutsideRoot 治理）
    }
  }
}
```

| 写法 | 含义 |
| --- | --- |
| `["**"]` | 全放开，本阶段不做写限制（全局 protect 链照常生效） |
| `[]` | 完全禁写 |
| `["docs/", "src/"]` | 目录前缀匹配，只允许写这些目录下的文件 |

**默认值**（未显式配置时）：`clarify` / `plan` / `design-review` / `review` = `["**"]` 减去代码目录禁写集（见 3.3.2）；`develop` / `fix` = `["**"]`。显式配置**整体替换**默认值。

**与全局 protect 的关系**：写白名单命中会**豁免**gitignore 写保护（白名单即本阶段授权）；硬编码保护路径（`.pi/`、`AGENTS.md`、`.git/`）**不可豁免**；`git add` / `git commit` 仍走内容级保护；读通道（read、只读 bash）不受白名单限制。

越界写的处置（`ask` / `deny` / `allow` 与四级解析链）见 3.2。

**违规反馈**：拒绝时返回 `FORBIDDEN: '<path>' not in allowed write paths for '<stage>' stage.`，原因里带目标路径与阶段名，模型可据此改道；不冻结、不计入失败计数。

#### 3.3.2 allowedReadOnlyPaths 与代码目录

`allowedReadOnlyPaths` 是本阶段**只读集**，确保关键文档或代码目录在特定阶段不被改动。配置位置：`stages.{stage}.allowedReadOnlyPaths`。

| 阶段 | 默认值 | 目的 |
| --- | --- | --- |
| `clarify` / `plan` / `design-review` / `review` | `["src/", "scripts/"]` | 只读阶段禁止改代码 |
| `develop` / `fix` | `["docs/design/*_Plan.md"]` | 实现期间计划文档只读，保证需求与设计不被就地改掉 |

**只读四阶段：声明本工程的代码目录**

只读四阶段（`clarify` / `plan` / `design-review` / `review`）的默认写域是「项目内除代码目录外放行」，代码目录**只**由 `allowedReadOnlyPaths` 表达。以下片段可直接复制进你的 `pipeline_loop.json`（除 `scripts/` 之外还有别的代码目录时必须显式声明）：

```jsonc
// pipeline_loop.json — read-only stages deny CODE directories only.
"stages": {
  "plan":          { "allowedReadOnlyPaths": ["src/", "scripts/", "app/", "packages/"] },
  "design-review": { "allowedReadOnlyPaths": ["src/", "scripts/", "app/", "packages/"] },
  "review":        { "allowedReadOnlyPaths": ["src/", "scripts/", "app/", "packages/"] },
  "clarify":       { "allowedReadOnlyPaths": ["src/", "scripts/", "app/", "packages/"] }
}
```

三条迁移说明：

1. 默认集合是 `["src/", "scripts/"]`；其余代码目录（`app/`、`packages/`、`services/` 等）**默认仍可写**，必须由工程显式声明——漏配即该目录在只读阶段可写。
2. 显式配置**整体替换**默认（不是叠加）。
3. 自查方法：在目标工程的只读阶段尝试 `write <code-dir>/__probe.ts`，应得到含 `allowedReadOnlyPaths` 的 `FORBIDDEN` 拒绝文案。

**项目外行为（DR-2-3）**：只读四阶段的项目外目标仍由 `protect.allowOutsideRoot` 约束——`allowedWritePaths: ["**"]` 只放开**项目内**，不放开项目外；`develop` / `fix` 保持「项目外不受该根限制」的既有行为。这不是「全放开」。

**两条实践建议**：

- **保护 plan 本体只读**：develop/fix 可自由写代码，但 `*_Plan.md` 在整个实现周期内不可修改。glob 里 `*` 只匹配 `[^/]*`，所以用精确形态 `*_Plan.md`，不要用会顺手覆盖衍生文件的宽泛写法。
- **`_Develop_Commit.md` 已被判定层豁免**：develop/fix 写 `docs/design/{reqBase}_Develop_Commit.md`（历史旧名 `*_plan_commit.md` 同样豁免）时自动跳过只读拦截，审计记 `readonly_exempt_applied`，无需手工加白名单。

#### 3.3.3 交集优先级与 paused 自愈窗口

**优先级**：只读优先于写白名单——路径同时命中 `allowedWritePaths` 与 `allowedReadOnlyPaths` 时，**只读拦截生效**（上面说的 commit 文档豁免除外）。

**design-review 的写域由四个输入决定**：

| 输入 | 回答的问题 | 默认 |
| --- | --- | --- |
| 阶段生命周期状态 | 此刻有没有写权限（决策锚窗口没有，失败即拒） | 按生命周期判定，不可配置 |
| `allowedReadOnlyPaths` | 项目内哪些目录恒定禁写 | `["src/", "scripts/"]` |
| `protect.allowOutsideRoot` | 项目外的 scratch 文件写在哪 | OS 临时根 |
| `protect.gitignoreModify` | gitignored 路径能不能改 | `"protect"` |

**一条规则**：正常工作时**项目内非代码目录**任意路径可写；代码目录恒拒；项目外由 `allowOutsideRoot` 另行治理；gitignored 路径的修改权由 `gitignoreModify` 决定（`git add`/`commit` 不因此放开）。

**交付物是「身份」，不是白名单**：plan、评审报告、修订回执三个路径会被渲染成「本轮的交付物」，用来核对改动是否落在该轮范围内；但写域判定**不再**以「是否等于交付物」为依据——写到未列出的非代码目录路径不会因为「不是交付物」被拦。反过来，若交付物本身落在保护面内，派发前就会以「交付物身份冲突」拦下，而不是等写了一半才发现。

**paused 的两个豁口**（其余暂停一律只读）：

1. **评审报告豁口**：非决策锚的暂停（暂停原因不是「等待决策」）且当前操作是评审时，本轮报告文档保持可写——执行体要能把报告落盘。决策锚窗口**不**开（人要读的正是决策所依据的内容）。
2. **`no-change` 自愈豁口**：暂停原因为 `no-change` 的修订操作，写域与本轮正常修订完全相同，并额外提示「把修订落盘，下一次 settle 会重新验证同一操作」。`drift` / `update-invalid` / `executor-failed` 等**不**开豁口——那些原因意味着读到的内容不可信，放宽会让修订掩盖真实故障。

### 3.4 目录与归档

#### 3.4.1 候选文档目录（docs.stageDirs）

`/pipeline-start` 的候选菜单扫描哪些目录：阶段 → 项目相对目录。

```jsonc
{
  "docs": {
    "stageDirs": {
      "clarify": "docs/design",
      "plan": "docs/design",
      "design-review": "docs/design",
      "develop": "docs/design",
      "review": "docs/design",
      "fix": "docs/review"
    }
  }
}
```

**自动匹配**（未配置 `docs.stageDirs` 时内置生效，无需手写）：`clarify` / `plan` / `design-review` / `develop` / `review` → `docs/design`；`fix` → `docs/review`。

**候选菜单行为**：

- 候选按修改时间降序，**最多 5 个**单选；
- 未传 `doc_file` 且存在有效候选时弹菜单；显式传 `doc_file` 行为不变；
- 每阶段按角色过滤：`clarify` / `plan` → 需求文档（`^\d+_.+\.md$`，排除 `*_Plan.md` 与 `Code_Review_*`）；`design-review` / `develop` → `*_Plan.md`；`review` → `*_Develop_Commit.md`；`fix` → `Code_Review_*.md`；
- 无候选时跨 `archive.dirs` 各目录取最新文档并提示；仍无则允许手动输入或取消。

**边界**：目录不存在或无匹配文件 → 静默跳过（不报错）；`docs.stageDirs` **不参与** `protect` 保护链（既不豁免也不额外拦截）。

#### 3.4.2 交付物 / 评审 / 任务目录（docs.designDir / docs.reviewDir / docs.jobsDir）

三个**可选**键决定运行期使用的目录（项目相对路径）。不配置时与历史行为完全一致。

```jsonc
{
  "docs": {
    "designDir": "docs/design",   // 默认；需求 / 计划 / commit / 设计评审文档
    "reviewDir": "docs/review",   // 默认；code review 报告
    "jobsDir": "docs/jobs"        // 默认；/pipeline-auto 任务 YAML
  }
}
```

| 键 | 默认值 | 影响面 |
| --- | --- | --- |
| `docs.designDir` | `docs/design` | 需求文档、plan、commit doc、design-review 报告；develop/fix 的 `*_Plan.md` 只读保护 |
| `docs.reviewDir` | `docs/review` | code review 报告的匹配范围、`/pipeline-start` 的 `fix` 候选菜单 |
| `docs.jobsDir` | `docs/jobs` | `/pipeline-auto` 的扫描目录、`--job <id>` 校验与命令文案；**不建目录、不归档** |

**优先级**（单一解析器，高 → 低）：显式 `docs.designDir` / `docs.reviewDir` / `docs.jobsDir` → 由 `docs.stageDirs` 派生（`designDir` ← plan/develop；`reviewDir` ← review/fix；`jobsDir` **不**派生）→ 内置默认值。`stageDirs` 里等于默认值的条目不会「压住」显式键；显式键与派生值不一致时告警一次并说明以哪个为准。

**校验（fail-open）**：值必须是非空相对路径且不含 `..` 段；绝对路径、空串、越界路径 → 告警一次并回落到派生值/默认值，不阻塞初始化。

**联动影响**：

- **阶段写域**：只读四阶段不再使用 docs 白名单（默认「项目内除代码目录外放行」），**追加式目录对只读阶段失效**；`develop` / `fix` 的只读集仍按 `*_Plan.md` 规则派生。显式配置的 `allowedWritePaths` / `allowedReadOnlyPaths` 永远优先。
- **verify 识别层**：规则解析同时接受「配置目录」与「默认目录」两种形式，改目录后既有 `verify.md` 不会因不匹配而失效。
- **归档范围**：`archive.dirs` → `docs.stageDirs` 去重值 → `[designDir, reviewDir]` → `["docs"]`。`jobsDir` **永不**归档。
- **`/pipeline-init` 建目录**：创建 `designDir` + `reviewDir`（幂等去重），**不创建** `jobsDir`（任务文件由你维护）。

**⚠️ 修改目录后必须重跑 `/pipeline-init`**：已安装的 `.pi/references/*_spec/verify.md`、`.pi/skills/*/SKILL.md`（含托管段落）与 `.pi/auto_job_loop_template.yaml` 里的目录是**安装期**渲染的。改了配置却不重跑，已装 `verify.md` 里的旧目录字面量既不是「当前配置目录」也不是「默认目录」，判定层会保留原规则（不做收窄）——重跑 `/pipeline-init` 即可消除。

#### 3.4.3 归档配置（archive.*）与 /pipeline-archive

```jsonc
{
  "archive": {
    "namesuffix": "pi-pipeline-loop",          // 可选；多项目归档区分
    "dirs": ["docs/design", "docs/review"],    // 扫描范围（项目相对）
    "dest": "pi-pipeline-archive"              // 归档落点目录名
  }
}
```

**扫描范围**：

- `archive.dirs` 逐项**递归**扫描，收集**所有文件类型**；`history/` 子目录不排除；
- `{auditDir}` 审计目录**恒定**额外纳入（无需配置）；
- 未配置 `archive.dirs` 时回落到 `docs.stageDirs` 的目录值；仍未配置则 `["docs"]`；
- 时间过滤：`现在 − mtime > 阈值 × 86_400_000`（严格大于；恰好 N 天旧的文件**不**归档，多 1 毫秒即归档）。

**落点（`dest`）**：

- 相对值（默认）→ 解析到 `<HOME>/<dest>`，默认 `pi-pipeline-archive`；
- `~/foo` → 展开到 HOME；绝对路径 → 原样使用；
- 含 `..` 的非法值 → 告警并回落 `pi-pipeline-archive`；
- 执行前 `mkdir -p` 创建落点。

**zip 命名**：`yyyy_MM_dd_HHmmssSSS_pipeline[_namesuffix].zip`（本地时区，末尾 3 位毫秒；例如 `2026_10_19_142507420_pipeline_pi-pipeline-loop.zip`）。

- `namesuffix`（可选）：追加 `_{清洗后的值}`；空白与非法文件名字符（`/`、`\`、`:*?"<>|` 等）替换为单个 `-`、合并连续 `-`、去首尾 `.`/`-`、限长 64 字符；清洗结果为空则忽略。
- **fail-closed**：目标 zip 已存在时归档失败——不 zip、不删除源文件，写 `pipeline_archive_error` 审计。zip 内部路径为项目相对路径。

**活跃文档保护**：当前流水线的需求文档及其同 base 衍生文档（`*_Plan.md`、`*_Develop_Commit.md`、`Design_Review_*_Design.md`、`Code_Review_*`、`Design_Review_Update_*` 回执）**永不**纳入扫描/删除。

**`/pipeline-archive` 命令**（仅交互会话、无参数）：

| 步骤 | 说明 |
| --- | --- |
| 1. 交互守卫 | 无交互会话 → 提示后中止并写审计，**不执行任何变更** |
| 2. 阈值菜单 | 三选一：7 天 / 3 天 / 1 天（内置常量）；取消即中止 |
| 3. 扫描 + 审计 | 递归收集目标，记阈值、数量、字节数、缺失目录与跳过数 |
| 4. 预览 | 列出待归档文件（最多 10 行 + 溢出提示）、总大小与落点 |
| 5. 动作菜单 | **Move to zip**（打包后删源）/ **Delete permanently**（直接删除）/ Cancel |
| 6. 二次确认 | 默认取消语义——只有显式确认才执行 |
| 7. 执行 | zip 失败**永不**删除源文件；成功后删除源并清理空目录（扫描根目录本身保留） |
| 8. 结果反馈 | 完成消息 + 执行审计（动作、zip 路径、删除计数）；失败写 error 级审计 |

**取消/失败安全汇总**：任意取消路径零变更并存审计；zip 不可用或失败 → 源文件原样保留；单个文件删除失败不影响其余删除，错误全量反馈。

### 3.5 verify.md 规则语法

每个阶段一份 `verify.md`（位于 `.pi/references/{stage}_spec/verify.md`，**一份只服务一个阶段**）。插件只读它的 **YAML frontmatter**（结构化规则）和其中的运行时锚点；Markdown 正文不会发给模型，正文是写给人看的契约说明。所以**校验意图一定要写进 frontmatter**。

#### 3.5.1 文件结构与 frontmatter 顶层键

```markdown
---
rules:
  path: "{requirementDoc}"
  groups:
    - name: full-und-confirmed
      rules:
        - type: fileContentPattern
          runtime: modelConfirm
          patterns: ["^##\\s*模型确认", "^##\\s*Model\\s+Confirmation"]
---
（正文：给人读的说明）
```

**格式硬规则**：闭合分隔符 `---` **必须独立成行**。写成 `mode: and---`（分隔符粘在值后面）会让 `mode: and` 静默降级为 `or`。

```markdown
# 错误格式（mode: and 会静默变成 or）
---
rules:
  requiredFiles:
    - "output.md"
  mode: and---
Verify the delivery items...
```

`/pipeline-init 1` 会自动修复已损坏的文件（只插入换行，不改规则文本），修复动作记 `verify_md_repair`。手工编辑时自己确保 `---` 独立成行。

**frontmatter 顶层 8 键**：

| 键 | 取值域 | 说明 |
| --- | --- | --- |
| `rules` | 对象 | **单根结构**：文件级 `path` + `groups` 列表（见 3.5.2）。推荐写法 |
| `keywords` | 字符串数组 | 旧扁平形态：要求文本关键字存在。保留解析与求值，但已标记 deprecated（见 3.5.5 的压缩风险） |
| `mode` | `"and"` \| `"or"` | 旧扁平形态的组合方式，同样 deprecated；新写法把组合交给 `ruleMode` / 节点 `mode` |
| `requiredFiles` | 字符串数组 | 旧扁平形态：文件存在性 |
| `requiredCommands` | 字符串数组 | 旧扁平形态：命令执行 |
| `requiredGit` | 对象 | 旧扁平形态：git 状态校验 |
| `fileContentPattern` | 字符串/对象 | 旧扁平形态：文件内容正则 |
| `example` | 字符串 | 给 `fileContentPattern` 节点配的期望输出示例；不匹配时失败明细会带上 `expected: <example>` |

旧扁平形态仍能工作（便于存量项目平滑过渡），新模板统一使用 `rules` + `groups`。

**`{requirementDoc}` 占位符**：规则里可写 `{requirementDoc}` 引用需求文档路径（如 `requiredFiles: ["{requirementDoc}"]`）。验证前插件用流水线记录的文档路径替换它。若还没设置文档路径 → 显式配置错误并冻结，提示 `Run /pipeline-start <doc_file> to set requirementDoc`；`/pipeline-init 1` 检测到该占位符时也会提前告警「必须通过 `/pipeline-start <doc_file>` 启动才能解析」。另支持 `{pipelineId}`。

#### 3.5.2 groups 声明体系

入口：编辑 `.pi/references/{stage}_spec/verify.md` 的 frontmatter。结构是 `rules:` 单根 + 文件级默认 `path` + `groups` 列表；**`groups` 之间恒为 AND**。

##### 1. 文件级 `path` 与两级继承

```yaml
rules:
  path: "docs/review/Code_Review_*.md"   # 文件级默认路径
  groups: ...
```

节点省略 `path` 时继承文件级 `path`；节点级 `path` 覆盖它（用于跨文件表达式，如「commit 文档必须引用 `*_Plan.md`」）。`path` 支持 glob（**glob 只查最新修改的那个文件**）与 `{requirementDoc}` / `{pipelineId}` 占位符。

##### 2. `groups` 组属性

| 字段 | 取值 | 说明 |
| --- | --- | --- |
| `name` | 字符串 | 组名；失败明细前缀 `[group:name]` |
| `when` | 正则字符串 | 门禁触发器：文档里没有命中 → 本组恒过（不检查） |
| `scope` | `section` / 缺省 | `section` = 按轮次标题逐节各自求值；缺省 = **整文档**求值 |
| `ruleMode` | `and`（缺省）/ `or` | 组内多个规则节点之间的组合方式 |
| `runtime` | `roundHeading` | 组级运行时锚点：标记本组 `when` 的 pattern 兼作轮次推导来源 |
| `rules` | 规则节点列表 | 见下 |

##### 3. 规则节点（`{ type, mode?, patterns[], path?, runtime?, ... }`）

| `type` | 必需字段 | 说明 |
| --- | --- | --- |
| `requiredFile` | `path`（可继承） | 文件/glob 存在性 |
| `fileContentPattern` | `path`（可继承）+ `patterns` | 文件内容正则（多行模式、存在匹配即通过） |
| `requiredCommand` | `cmd`（`expectExit` / `expectOutput` 可选） | 命令执行校验 |
| `requiredGit` | `lastCommitWithin` / `branch` / `cleanWorkingTree` 至少一个 | git 状态校验 |
| `modelRuntimeResult` | `patterns` | 对本阶段聚合后的 assistant 消息做正则匹配 |

节点可选字段：`mode`（节点内 `patterns` 的组合，缺省 `and`）、`patterns`（数组；单数写法 `pattern: x` 是 `patterns: [x]` 的糖，两种都兼容）、`path`、`cmd`、`expectExit`、`expectOutput`、`lastCommitWithin`、`branch`、`cleanWorkingTree`、`example`、`runtime`。

##### 4. 三层布尔求值序

```text
跨组 AND  →  组内 ruleMode（规则节点间 and/or）  →  节点 mode（patterns 间 and/or）
```

- `and`：全量求值、不短路，所有失败项一次性回流（模型一次唤醒就能看到全貌）。
- `or`：任一通过即过；全败时回流全部失败项。
- `scope: section`：命中 `when` 后按 h1/h2 轮次标题切节，**每一节都必须各自满足本组**（防止「第 1 轮漏答、靠第 2 轮蒙混」）。

##### 5. `when` / `scope` 语义

- `when` 不命中 → 本组恒过（没有轮次标题的需求文档不会被误杀）；
- `when` 命中 + `scope: section` → 逐节严格求值；
- 缺省 `scope` → **整文档**求值（更宽松，按需选择）。

##### 6. `runtime` 属性（组级与节点级共用）

`runtime:` 表示「这里的 pattern 同时是运行时锚点」：运行期代码从部署的 `verify.md` 读取它，而不是内置正则。

| 锚点 | 宿主 | 校验要求 | 谁在消费 |
| --- | --- | --- | --- |
| `roundHeading` | 组级（标记 `when`） | `when` 必须含命名组 `roundZh` / `roundEn` | clarify 轮次推导 |
| `answerField` | 节点级（标记 `patterns`） | — | clarify 等待答复的判定 |
| `modelConfirm` | 节点级 | — | clarify 是否已确认 |
| `verdict` | 节点级 | 每条 pattern 必须含捕获组 1 | review → completed / fix 的路由 |

⚠️ **警示**：带 `runtime` 属性的节点/组是运行时的**唯一声明源**。删掉该节点或它的 `runtime` 属性会导致运行时降级（fail-open）：轮次推导回退到「第 1 轮」、review 走「未声明结论」分支，并记 `contract_anchor_unavailable` 错误审计 + 一条英文提示。**不可随意删除。**

##### 7. 注释与格式

- frontmatter 注释**仅支持整行**（`#` 开头），不支持行尾内联注释；
- 引号内的 `#` 不受注释处理影响；
- 闭合 `---` 必须独立成行（同 3.5.1）。

##### 8. 失败回流

失败明细格式为 `[group:name][ruleType] detail`，走既有的验证失败唤醒闭环把模型叫回来修；`maxVerifyAttempts` 与违规熔断边界不变。

##### 9. 完整示例（clarify 的 `verify.md`）

```yaml
---
rules:
  path: "{requirementDoc}"
  groups:
    - name: round-well-formed
      when: "^#{1,2}\\s*(?:第\\s*(?<roundZh>\\d+)\\s*轮澄清|[Rr]ound\\s+(?<roundEn>\\d+))"
      runtime: roundHeading
      scope: section
      ruleMode: and
      rules:
        - type: fileContentPattern
          patterns: ["^[ \\t]*[-*][ \\t]*\\*{0,2}(?:方案|Option|Plan)[ \\t]*[A-Z]"]
          example: "- **方案 A：xxx**"
        - type: fileContentPattern
          mode: or
          runtime: answerField
          patterns:
            - "答\\s*[:：]|\\*{2}答\\*{2}"
            - "Answer\\s*:"
          example: "答：方案 A"
    - name: full-und-confirmed
      ruleMode: and
      rules:
        - type: fileContentPattern
          mode: or
          patterns:
            - "full-und\\? 理解确认：是"
            - "full-und\\? .*理解确认[:：]\\s*[*_]{0,2}(是|yes|Y)"
        - type: fileContentPattern
          mode: or
          runtime: modelConfirm
          patterns:
            - "^##\\s*模型确认"
            - "^##\\s*Model\\s+Confirmation"
---
（正文：人读说明，兼作模型语义验证的提示词）
```

##### 10. 兼容注记（相对更早的写法）

- `## 模型确认` 这一节是 clarify 的真实门禁（只看最终轮，不逐轮检查）；旧的行内写法 `full-und? 理解确认：是` 以 `or` 节点保留兼容。
- 顶层 `keywords` + `mode` 通道仍解析、仍求值，但已 deprecated；新模板改用 `modelRuntimeResult` 节点。
- 存量 `verify.md` 不需要手工迁移：重跑 `/pipeline-init` 取新模板。**含自定义 `groups` 或扁平 `fileContentPattern` 的文件受 `exists_custom` 保护**，init 合并不静默丢弃你的内容（见 3.5.3）。
- 运行时锚点改为从部署的 `verify.md` 读取（**声明即行为**）；插件内置的正则副本已退役。

##### 11. 诊断与错误码

| 错误码 | 触发条件 |
| --- | --- |
| `group_missing_name` | 组缺少 `name` |
| `group_runtime_invalid` | 组级 `runtime` 不是 `roundHeading`，或缺少 `when` |
| `node_runtime_invalid` | 节点级 `runtime` 非法 |
| `anchor_validation` | `roundHeading` 缺命名组 / `verdict` 缺捕获组 1 |
| `verify_config_skip` | 静态诊断失败 → 跳过验证（视为通过）+ 提示 + 该审计 |
| `verify_frontmatter_parse_error` | 规则无法解析（见下条坑点） |

静态诊断失败 = 跳过验证（视为通过）并提示；运行时配置错误（路径是目录、占位符未解析等）→ 冻结 + 决策菜单。

##### 12. 坑点

- glob `path` **只查最新修改的那个文件**；
- 正则是「存在匹配」语义，需要精确时自己用 `^` / `$` 锚定；
- `fileContentPattern` / `requiredFile` 若找不到任何 `path` 来源（节点与文件级都没有）会被丢弃并记 `verify_frontmatter_parse_error`；
- 带 `runtime` 属性的节点**不可删**（见本节第 6 项警示）。

#### 3.5.3 合并重建与保护语义

重跑 `/pipeline-init 1` 时对**已存在** `verify.md` 的处理：

| 情况 | 行为 |
| --- | --- |
| 旧文件缺少某些预期命令/文件规则 | 补入缺失规则，正文保留（`Merged (rules added to existing verify.md)`） |
| 旧文件含 `groups:` 声明（新模板或自定义） | 跳过并保护（`exists_custom`，`user-authored custom rules protected`） |
| 旧文件含自定义规则（如 `expectOutput`）或扁平 `fileContentPattern` | 跳过并保护人工内容（`exists_custom`） |
| 旧文件已覆盖全部预期规则 | 跳过（`exists`，`rules already present`） |
| 你在保护对话框中拒绝覆盖 | 该阶段跳过，其余继续（`user_declined`） |

**损坏 frontmatter 自动清洗**：在 `exists` 分支检测到损坏（如 `mode: and---` 分隔符未独立成行）时，插入换行让 `---` 独立成行后继续正常合并；**只加换行，不改规则文本**，审计记 `verify_md_repair`。

**`ask` 覆盖确认**：`protect.ask: true` 时，对**已存在** `verify.md` 的覆盖写入弹三选一（按默认规则拦截 / 仅本次 / 本会话内该路径免询问）；首次生成不弹窗。Esc 或无 UI → 按默认（拦截），该阶段跳过、其余继续。

#### 3.5.4 技术栈检测与 LLM 提取

`llmExtract: true` 时，插件在让 LLM 提取 `verify.md` 规则前先探测项目技术栈：

| 探测文件 | 技术栈 | 推荐命令 |
| --- | --- | --- |
| `pom.xml` / `mvnw` | Maven | `./mvnw clean compile` + `./mvnw clean test` |
| `build.gradle` / `gradlew` | Gradle | `./gradlew build` + `./gradlew test` |
| `package.json` + `bun.lockb` | bun | `bun run build` + `bun test` |
| `package.json` + `pnpm-lock.yaml` | pnpm | `pnpm run build` + `pnpm test` |
| `package.json` + `yarn.lock` | yarn | `yarn build` + `yarn test` |
| `package.json` | npm | `npm run build` + `npm test` |
| `Cargo.toml` | cargo | `cargo build` + `cargo test` |
| `pyproject.toml` | python | `python -m build` + `python -m pytest` |

探测结果注入提取提示词，LLM 就会生成贴合项目的命令而不是示例命令。切换技术栈或加入新的构建入口后，重跑 `/pipeline-init 1` 让规则跟上。

#### 3.5.5 上下文压缩对规则的影响

对话被压缩时早期文本会被摘要。因此 verify 规则应**以磁盘/工具类判据为主**（`requiredFile`、`requiredCommands`、`requiredGit`、`fileContentPattern`），**慎用**依赖 assistant 文本关键字的规则（`keywords` / `modelRuntimeResult` 里的宽泛词）——早期关键词可能已被摘要掉，导致误判。需要「模型确实说过某句话」这类判据时，把证据写成文件（让模型把结论落盘），再用 `fileContentPattern` 校验。

### 3.6 提示词 yml（pipeline-stage-prompt.yml）

各阶段注入给 agent 的提示词由 `.pi/references/pipeline-stage-prompt.yml` 控制，`/pipeline-init 0` 会从插件模板复制到项目里。要定制就改**项目内**这一份（不要改插件安装目录里的模板）。插件提示词追加在 pi 基础 system prompt 之后，不污染 pi 本身的职责。

#### 3.6.1 文件结构与键清单

yml 顶层共 **34 个 key**，按用途分六组：

| Key | 分组 | 说明 |
| --- | --- | --- |
| `clarify` | 阶段提示词 | clarify 阶段提示词模板 |
| `plan` | 阶段提示词 | plan 阶段提示词模板 |
| `design-review` | 阶段提示词 | design-review 阶段提示词模板（初评 / 复审共用骨架） |
| `develop` | 阶段提示词 | develop 阶段提示词模板 |
| `review` | 阶段提示词 | review 阶段提示词模板 |
| `fix` | 阶段提示词 | fix 阶段提示词模板 |
| `stage_executor_clarify` | 执行者调度 | clarify 执行者调度段（谁执行、怎么回） |
| `stage_executor_plan` | 执行者调度 | plan 执行者调度段 |
| `stage_executor_design-review` | 执行者调度 | design-review 执行者调度段 |
| `stage_executor_develop` | 执行者调度 | develop 执行者调度段 |
| `stage_executor_review` | 执行者调度 | review 执行者调度段 |
| `stage_executor_fix` | 执行者调度 | fix 执行者调度段 |
| `design_review_update_prompt` | design-review 专用 | 计划修订（update）派发提示词；**必须携带 `{updateReceiptDoc}` token**，缺了会阻断派发 |
| `design_review_smart_decision_prompt` | design-review 专用 | smart 模式下让模型自评是否需要人工确认的提示词 |
| `stage_deliverable_clarify` | 交付项 | clarify 阶段交付项说明（verify 规则层 + 注入层） |
| `stage_deliverable_plan` | 交付项 | plan 阶段交付项说明 |
| `stage_deliverable_design-review` | 交付项 | design-review 阶段交付项说明 |
| `stage_deliverable_develop` | 交付项 | develop 阶段交付项说明 |
| `stage_deliverable_review` | 交付项 | review 阶段交付项说明 |
| `stage_deliverable_fix` | 交付项 | fix 阶段交付项说明 |
| `verify_clarify` | 验证提示词 | clarify 执行验证时的 modelPrompt |
| `verify_plan` | 验证提示词 | plan 执行验证时的 modelPrompt |
| `verify_design-review` | 验证提示词 | design-review 执行验证时的 modelPrompt |
| `verify_develop` | 验证提示词 | develop 执行验证时的 modelPrompt |
| `verify_review` | 验证提示词 | review 执行验证时的 modelPrompt |
| `verify_fix` | 验证提示词 | fix 执行验证时的 modelPrompt |
| `verify_extract_clarify` | 提取提示词 | clarify 生成 `verify.md` 时提取交付项的提示词 |
| `verify_extract_plan` | 提取提示词 | plan 的同名提示词 |
| `verify_extract_design-review` | 提取提示词 | design-review 的同名提示词 |
| `verify_extract_develop` | 提取提示词 | develop 的同名提示词 |
| `verify_extract_review` | 提取提示词 | review 的同名提示词 |
| `verify_extract_fix` | 提取提示词 | fix 的同名提示词 |
| `verify_extract` | 提取提示词 | **全局回退**：某阶段 `verify_extract_{stage}` 为空时用它 |
| `conflict_check_prompt` | 冲突检测 | SKILL 与插件注入段的冲突检测提示词（支持 `conflict_check_prompt_{stage}` 变体） |

阶段 key 的 value 为空或缺失时自动用内置默认提示词；`verify_{stage}` 为空回退内置默认验证提示词；`verify_extract_{stage}` 为空回退全局 `verify_extract`，再空回退内置默认。

#### 3.6.2 占位符表

模板支持 10 个动态占位符，运行时按流水线状态替换：

| 占位符 | 注入内容 | 适用阶段 |
| --- | --- | --- |
| `{{context_reference}}` | 上一阶段验证通过的摘要路径 + 本阶段上下文文件 + clarify 的需求文档路径 | 所有 |
| `{{domain_skill}}` | 业务域规则内容（启用域时） | 所有 |
| `{{stage_skill}}` | 当前阶段 skill 文件内容 | 所有 |
| `{{loop_status}}` | 循环工程状态（当前步骤/尝试次数/保护路径/写范围） | develop、fix |
| `{{pipeline_status}}` | 流水线状态（pipelineId / 当前阶段 / 域 / 验证状态） | 所有 |
| `{{verify_failures}}` | 上一阶段验证失败列表 | 所有 |
| `{{verify_tool_guidance}}` | 验证模式工具指引（tool 模式时） | 所有 |
| `{{stage_write_scope}}` | 写范围说明（非循环阶段） | clarify、plan、review |
| `{{stage_executor}}` | 执行者调度段 | clarify、plan、design-review、develop、review、fix |
| `{{stage_deliverables}}` | 插件默认交付项（空则不渲染） | 所有 |

**段落格式**：每个占位符独占一段，段间以 `---` 分隔；动态值为空时该段自动从渲染结果里移除。

#### 3.6.3 修改方法与回退行为

以 develop 为例，可复制片段如下——保留既有占位符段落，追加自定义纯文本段落：

```yaml
develop: |
  {{context_reference}}
  ---
  {{domain_skill}}
  ---
  {{stage_skill}}
  ---
  {{loop_status}}
  ---
  {{pipeline_status}}
  ---
  {{verify_failures}}
  ---
  {{verify_tool_guidance}}
  ---
  必须遵循 TDD，先写测试再实现。
  所有公共函数必须添加 JSDoc 注释。
```

两条规则：

1. **不含占位符的自定义段落始终保留**——可在任意位置追加约束文本（编码规范、测试要求等），插件不会删。
2. **段落间用 `---` 分隔，别删关键占位符**——每个阶段必须保留以下占位符，否则该阶段整体回退默认提示词：
   - 所有阶段：`{{pipeline_status}}`
   - develop / fix：另需 `{{loop_status}}`
   - clarify / plan / review：另需 `{{stage_write_scope}}`

**三档回退**（保证改了 yml 也不会把流水线弄坏）：

1. 阶段 value 为空/缺失 → 用内置默认提示词（与没配一样）；
2. 关键占位符缺失 → 该阶段整体回退默认提示词，并记审计；
3. 文件缺失或解析失败 → 全部阶段走默认提示词，不影响运行。

未知占位符（如 `{{my_marker}}`）原样保留不替换，可放心用作自己的标记。

**提示词快照审计**：渲染成功时把完整 systemPrompt 以多行快照写入审计（标记 `source=yml`）；因关键占位符缺失触发回退时同样写回退后的快照（`source=fallback`）；yml 未命中走默认路径也写（`source=default`）。快照受 `audit.promptSnapshot` 控制（`full` / `plugin` / `off`）。格式：

```text
YYYY-MM-DD HH:mm:ss - [INFO] prompt_snapshot | stage=clarify | pipelineId=xxx | source=yml
=== PROMPT START ===
（多行 prompt 内容，仅含插件段，不含 pi 基础提示词）
=== PROMPT END ===
```

快照写入 `{auditDir}/{pipelineId}/log/YYYYMMDD_audit.log`；无归属流水线的事件落 `{auditDir}/system/log/`。

#### 3.6.4 覆盖语义与 verify / verify_extract 提示词

**覆盖语义**：

- 已初始化项目重跑 `/pipeline-init 0` 即获得 `pipeline-stage-prompt.yml`（不存在的文件始终复制）；
- `guide.md` **始终覆盖**为最新版；
- `.pi/references/` 下的其他文件按「跳过」策略保留你的修改；
- yml 缺失或损坏时自动回退默认提示词，可放心编辑。

**`verify_extract` 系列**：用于从 `.pi/skills/` 下对应 `SKILL.md` 提取 `**必须**` 交付项。为空则用内置默认提取提示词（旧的 `verify_prompt.md` 已废弃、不再读取）。per-stage 回退链：`verify_extract_{stage}` → 全局 `verify_extract` → 内置默认。

**验证提示词**：

- `verify_{stage}` 作为 modelPrompt 注入，指导模型判断本阶段交付是否达标；
- 为空/缺失 → 回退 `verify.md` 正文 → 再空则内置默认；
- **规则始终来自 `verify.md` frontmatter**（与 `verify_{stage}` 无关）。

#### 3.6.5 clarify 双入口与 SKILL 可见性

clarify 支持两种启动方式，两者都会创建 fork 子会话并触发插件注入：

1. **手动**：`@feat-design-plan-agent <doc> <round>`；
2. **自动**：`/pipeline-start <doc>` 由插件经 `sendUserMessage` 唤起 clarify 子代理。

两种方式都会在 fork 子会话里注入当前阶段的 skill（`STAGE-SPECIFIC RULES`），这是插件的目标行为。`/pipeline-start` 自动启动时，主会话那一轮也可能带同一份 skill，与 fork 各一份——同一上下文内不会重复注入，跨上下文各一份属于编排语义。

**审计定位**（`audit.promptSnapshot: full` 时，可精确区分内容来源）：

| 事件 | 内容 |
| --- | --- |
| `prompt_snapshot` | 合并后的完整 system prompt |
| `prompt_snapshot_base` | pi 基础 system prompt（无 base 时写占位文本） |
| `prompt_snapshot_plugin` | 插件注入的 prompt（含 stage skill） |

三者都带 `prompt_hash` 便于比对与去重分析。另有两条 skills 去重事件不受该开关控制：`prompt_skills_dedup`（一致重复块被切除，含 `removed_pairs` / `removed_bytes` / `hash_before` / `hash_after`）与 `prompt_skills_dedup_skipped`（内容不一致或结构异常时 fail-open 跳过）。

**为什么全文注入 stage SKILL**：流水线每轮都需要完整阶段规则在场，不依赖模型「记得去读」；同时快照审计能完整复现模型所见内容。5 个 stage SKILL 的 frontmatter 都设置了 `disable-model-invocation: true`，pi 不再把它们放进 `<available_skills>` 元数据列表，注入通道因此成为模型唯一可见入口。

**SKILL 可见性控制**：插件本身不做运行时动态过滤，需要隐藏无关 SKILL 时用 pi 原生方式：

1. **frontmatter `disable-model-invocation: true`**（推荐，声明式）——不进 `<available_skills>`，但 `/skill:<name>` 显式调用仍可用；5 个 stage SKILL 模板默认已配；
2. **启动参数 `--no-skills`**——完全禁用 `<available_skills>` 注入，适合纯流水线场景；
3. **`settings.json` 的 `skills` 数组**——支持 glob 与 `!` / `+` / `-` 语义：

```jsonc
{
  "skills": [
    "!ui-ux-pro-max",
    "!context-mode",
    ".pi/skills/*"
  ]
}
```

4. **packages 白名单**——限制 SKILL 只从白名单 package 加载。

#### 3.6.6 @mention 改写边界（agentMentions）

当 `.pi/subagents.json` 的 `agentMentions` 为 `"model"`（pi-subagents 默认）时，你通过 `@agent <text>` 手动启动**没在跑的 agent**，pi-subagents 会把当前会话克隆到屏外会话，由 clone 的模型自己撰写 `Agent(...)` 调用——也就是 **mention prompt 会被模型改写**。

已知边界：

- `agentMentions: "model"` 只在「启动未在跑的 agent」时代笔；对运行中/已完成 agent 的 messaging/resume 两种模式都是原文直传。
- 需要原文保真（例如流水线里传 `full-und?` 这类精确参数）时：把 `agentMentions` 改为 `"direct"`（原文直传、无代笔），或走 `/pipeline-start <doc> <args>` 转发通道（插件保证参数原样透传）。
- 插件自己发起的派发（`stage_advance` → 派发阶段子代理）走 RPC 事件总线，不受该配置影响，参数始终保真。

**与 settle 判定的冗余关系**：会话启动与 `/pipeline-init` 会**只读探测** `.pi/subagents.json`；当 `agentMentions === "model"` 时提示你改成 `"direct"`（只提示、不改文件，文件缺失或 JSON 非法时静默跳过）。这条提示与「裸文本也算流水线回合」的放宽互为冗余：改配置消除诱因，放宽兜住你直接输裸文本的场景，任一层生效都不会吞掉 clarify 的下一步提示。

### 3.7 clarify 协议锚点（.pi/pipeline_loop_job.json）

可选文件，让英文或自定义格式的需求文档也能端到端推进。缺失时行为与旧版一致。解析顺序固定：**job JSON → 已部署的 `verify.md` 运行时锚点 → 内置中英默认值**；注入文案与解析器使用同一份结果。

```json
{
  "version": 1,
  "clarify": {
    "assessment": { "heading": ["## 需求评估", "## Requirement Assessment"] },
    "sections": {
      "goal": ["## 目标", "## Goal"],
      "scope": ["## 范围", "## Scope"],
      "acceptance": ["## 验收标准", "## Acceptance Criteria"]
    },
    "ledger": {
      "heading": ["## 组合决策台账", "## Decision Ledger"],
      "eliminationMarkers": ["淘汰理由", "elimination reason"],
      "conflictMarkers": ["冲突矩阵", "conflict matrix"]
    },
    "questions": { "patterns": ["^##\\s*问题\\s+(\\d+)", "^##\\s*Question\\s+(\\d+)"] },
    "verdicts": { "ready": ["ready", "已明确"], "needsClarify": ["needs-clarify", "需澄清"] }
  }
}
```

**键义**（上表是发货模板的键；`rounds` / `answers` / `modelConfirm` 是可选扩展，默认不发货）：

| 键 | 类型 | 说明 |
| --- | --- | --- |
| `version` | 数字 | 目前只接受 `1`；其他值只告警、不阻断 |
| `clarify.assessment.heading` | 字符串数组 | 需求评估小节的标题候选 |
| `clarify.sections.goal` / `scope` / `acceptance` | 字符串数组 | 目标 / 范围 / 验收标准三节标题候选 |
| `clarify.ledger.heading` | 字符串数组 | 决策台账小节标题候选 |
| `clarify.ledger.eliminationMarkers` | 字符串数组 | 淘汰理由的标记词 |
| `clarify.ledger.conflictMarkers` | 字符串数组 | 冲突矩阵的标记词 |
| `clarify.questions.patterns` | 正则数组 | 问题标题的匹配式（问题号在捕获组 1） |
| `clarify.verdicts.ready` / `needsClarify` | 字符串数组 | 结论词表 |
| `clarify.rounds.patterns`（可选） | 正则数组 | 轮次标题匹配式；插件会额外追加一条兼容式 `^#+\s+.*轮`（覆盖 h3、无「澄清」字样、中文数字的既有文档），只参与匹配、不做 primary |
| `clarify.answers.markers` / `answers.patterns`（可选） | 字符串/正则数组 | 答复标记与匹配式；只写 `markers` 时，解析集合 = 由 markers 生成的 pattern（在前）+ 已部署 `verify.md` 的答复字段，因此提示写 `Confirm:` 就一定接受 `Confirm:`，既有 `答：` 文档也不会失效 |
| `clarify.modelConfirm.markers`（可选） | 字符串数组 | 确认标记别名；**不会**单独开启完成标记预检（预检开关只看 `stages.clarify.verify.completionMarker`） |

**字面量键**（`heading` / `*Markers` / `verdicts` / `modelConfirm`）：按行/子串匹配，数组首项是注入提示使用的 **primary**。**pattern 键**（`questions.patterns` / `rounds.patterns` / `answers.patterns`）：正则源码（多行）；非法 pattern 整组丢弃并告警，回落到下一来源。

**人机链路同样读本文件**：settle 的等待答复预检与 `/pipeline-start` 的轮次/参数派生走同一套锚点解析，不只认 `verify.md`。

**只告警不阻断**：未知键、`version !== 1`、非法值都只 warn（fail-open）。

**既有安装升级（英文文档）**：`/pipeline-init` 选「跳过」不会改已存在的 `pipeline_loop.json`；要让英文确认标记通过预检，请把 `stages.clarify.verify.completionMarker` 改成数组：

```jsonc
"completionMarker": ["## 模型确认", "## Model Confirmation"]
```

不改时仍按原中文字符串运行（行为不变）。

**自定义 primary 后要同步的两份资产**：`pipeline-stage-prompt.yml` 每次注入都会实时渲染，改 marker 无需重新 init；但下面两份是 agent 直接 `read` 的，插件不会实时渲染：

- `.pi/skills/design/SKILL.md`
- `.pi/references/clarify_template.md`

`/pipeline-init` 首次部署时会把当时的 marker 写死进去。改过 `pipeline_loop_job.json` 的 marker 后，请重跑 `/pipeline-init 0`（选覆盖）或手工把这两份文件里的 `答：` / `## 模型确认` 改成你的 primary，否则 agent 仍按默认 marker 写，预检通不过。

**模板与命名**：`/pipeline-init` 安装 `.pi/pipeline_loop_job.json` 与 `.pi/auto_job_loop_template.yaml`（旧 `.pi/auto_job_example.yaml` 不会被删除）；任务文件必须命名为 `docs/jobs/<name>_loop.yaml` 或 `docs/jobs/<name>_loop.yml`。

---

## 4. 自动托管模式



自动托管让插件在**无人值守**下跑完 `clarify → plan → design-review → develop → review → fix`：用户只维护任务文件，插件按文档队列逐份执行、每份完成后清理会话级资源并按配置起新 session，全部结束后产出汇总。


### 4.1 job YAML 键参考



- 位置：只扫描 `docs/jobs/`（**不递归**），且只认 `*_loop.yaml` 与 `*_loop.yml`（两者等价）；按 mtime 取最新的 ≤5 份。其他 `*.yaml`/`*.yml` 不会被读取，菜单会给出忽略清单（改名提示）。该目录**不在** `archive.dirs` 的默认归档范围，任务文件不会随设计文档被归档移动。若同名 `.yaml` 与 `.yml` 并存，按 `.yaml` 启动并给出歧义告警（菜单行追加 `both .yaml and .yml present`），不阻断。
- 只读：插件**永不**回写 job 文件；进度状态写入 `.pi/auto_pipeline/{jobId}/state.json`（sidecar）。`.pi/auto_pipeline/` 与 `.pi/audit/` 同级，属于运行期产物，**不随任务归档**。
- `jobId` = 文件名去掉 `.yaml`/`.yml`（**含 `_loop` 后缀**，如 `demo_loop.yaml` → `demo_loop`），只允许 `[A-Za-z0-9._-]`；含路径分隔符/`..` 一律拒绝。`--job` 收 `<name>_loop`，并容忍尾部 `.yaml`/`.yml`（`--job demo_loop`、`--job demo_loop.yaml`、`--job demo_loop.yml` 等价）；`.YAML`/`.YML` 大写不支持。
- 缺省值在解析期填满（下游永远看不到 `undefined`）：`tier: assisted`、`confirm: { plan: auto, review: auto, design-review: smart }`、`clarify.maxRounds: 5`、`clarify.onExhausted: stop`、`verify.maxAttempts: 3`、`writePolicy.gitModify: block`、`defaults.startStage: clarify`、`finalLoopGrace: 1`（上限 3，`0` 关闭）、`maxTotalLoops: 20`、`designReview.maxRounds: 3`、`reviewFix.maxRounds: 6`、`reviewFix.maxLoopsPerStage: 6`、`maxAutoResumes: 2`、`wallClockMs: 0`、`maxTotalFreezes: 0`（不限制）。**唯一例外**：回环耗尽键 `onExhausted` / `onExhaustedTarget` 保留 `undefined`（见下条与 §19.4.1）。
- **`clarify.maxRounds` 口径（226）**：`maxRounds` 是**真实派发次数**预算 —— 每次成功的 clarify 执行者派发 +1（startup 轮与 settle 轮同租），派发失败**回滚**不计数（`clarify_round_refund`）。`deferred`（同 agent 孪生在飞）按「**同一轮已预留**」计费：defer 时刻即计入 `maxRounds`（`pendingSpawns` 会派发**同一轮**，dequeue 侧不再重复计费），不产生退款行；若该队列条目在真正派发前丢失，预留回滚并在下一次 settle 重派（与「一次成功派发 = 一次计数」等价）。消耗上限后按 `clarify.onExhausted` 分流。clarify 的失败重试会经 `freezePolicy`（默认 `resume`）**重复占用 `totalFreezes`**：若把 `maxTotalFreezes` 设得很小，clarify 重派可能先耗光冻结预算；建议 `maxTotalFreezes: 0`（不限）或 ≥ `clarifyStalls`（+1）；`maxAutoResumes` 对 clarify 重试偏紧（默认 2），建议 ≥ 3。
- fail-fast（**不接受**静默降级）：`tier` 只允许 `rule` / `assisted`；`confirm` 是**唯一决策源**，键集合固定为 `plan` / `review` / `design-review`（未知键**报错**），值只允许 `auto` / `smart` / `manual`（未知 mode 报错），且 `confirm.plan` / `confirm.review` **不接受 `manual`**（无人值守无法回答 TUI 门）；`designReview.mode` 是 **deprecated 别名**（等价于 `confirm.design-review`，两者都显式且不同 → 报错；只写别名 → 生效并给一条 deprecation 告警）；`designReview.enabled` 只接受 boolean；`designReview.onFail` 只允许 `auto-revise` / `stop`；`writePolicy.gitModify` 只允许 `allow` / `block`；`defaults.startStage` 只允许可恢复阶段或 `auto`；`freezePolicy.byReason` 的值只能是 `resume` / `abort` / `stop-and-report`；`onExhausted.{designReview,reviewFix}` 只允许 `advance` / `await-human` / `stop`；`onExhaustedTarget.{designReview,reviewFix}` 只允许 `nextStage` / `awaiting_human`。未知顶层键只告警。
- **回环耗尽键的缺省**：`onExhausted` / `onExhaustedTarget` 未配置时保留 `undefined`（不是填默认值），消费处按回环默认 `advance` / `nextStage` 解析；因此"未写"与"显式写 `advance`"在优先级上不同（见 §19.4.1）。`onExhaustedTarget.*: awaiting_human` 与显式 `onExhausted: advance` 同时出现时，解析期给一条 warning（`advance` 降级为 await-human）。
- **已移除的键（写入即报错，绝不静默降级）**：`clarify.mode`、`clarify.fallback`、`clarify.answerStrategy`、`designReview.failAction`（改名 `onFail`）、`decisionPolicy`（改名 `freezePolicy`）、`audit.recordAutoDecisions`（改名 `autoDecisions`）、`stopConditions.maxConsecutiveVerifyFailures`（改用 `verify.maxAttempts`）。
- 继承口径：`verify.maxAttempts` 与 `writePolicy.gitModify` 在 job **未配置**时不 overlay（沿用 `pipeline_loop.json`）；其余键均为 job 必填默认。
- `writePolicy.allowGlobs` 映射到 `protect.whitelistAllow`，与 `protect.allow` **不同**：前者只豁免 `whitelist_miss`，后者只豁免 gitignore 动态保护。
- `freezePolicy` 是 **job 私有**：只由冻结自动驾驶消费，**不会**写进 `pipeline_loop.json`（那里是 210 provider 链的 `decisionPolicy`，语义不同：`FreezeAction` 字符串 vs 规则对象）。
- `onFailure`：`stop`（默认，出错的文档记失败后终止 job）/ `continue`（跳过继续下一份）。**硬停无视该值**。
- 示例见模板 `auto_job_loop_template.yaml`（`/pipeline-init` 安装到 `.pi/auto_job_loop_template.yaml`；复制到 `docs/jobs/` 并改名为 `<name>_loop.yaml` 或 `<name>_loop.yml` 即可被扫描到）。

### 4.2 /pipeline-auto 用法与任务连续性



| 用法 | 面向 | 说明 |
|---|---|---|
| `/pipeline-auto` | 用户 | 打开 job 菜单（≤5 行，`{文件名}（{已完成}/{总数} 已完成）`；running 追加 `续跑 {i}/{N}`；hash 漂移追加 `（job 已变更）`；存在非 `*_loop.yaml`/`*_loop.yml` 时标题追加忽略数量） |
| `/pipeline-auto --job <jobId>` | 用户/内部 | 直接启动（或续跑）指定 job；jobId 即 `<name>_loop.yaml` / `<name>_loop.yml` 的完整 stem（`--job` 亦容忍尾部 `.yaml`/`.yml`），**不需要 token**；job 文件必须存在（首次启动无需先跑过一次，sidecar 会自动创建） |
| `/pipeline-auto --next` | 内部（链式续跑） | 一条极简命令：jobId 与锁 token 只在 `.pi/auto_pipeline/lock.json` 内流转，新 session 由 `session_start` 自动启动下一份文档 |

- 菜单拒绝的情形：无 `docs/jobs/*_loop.yaml` 或 `*_loop.yml`（提示创建 + 模板位置 + 被忽略的 `*.yaml`/`*.yml` 清单）、宿主无 `ui.select`、sidecar 损坏/`schemaVersion` 不识别（要求人工清理）、另一个 job 正持有进程级锁。
- `jobHash` 漂移三选一：`按新 job 续跑`（按 doc 路径重新对齐进度）/ `重新开始`（进度重置）/ `取消`。
- 已完成（`status=completed`）的 job 选中后二次确认 `重新开始 / 取消`。
- **起点派发（224）**：非 `clarify` 起点（plan/design-review/develop/review/fix）在起跑的同一命令回合内由插件把该阶段的执行者派发出去；派发结果写入启动消息后缀（含 agent 名），auto 轨不再提示"手动 `@agent`"。两种不可执行形态的处置**不同**：
  - **起跑前预检失败**（agent 映射缺失 `no_agent` / 派发通道不可用 `no_channel`）：**文档失败** `start_stage_unexecutable`，绝不半启动；
  - **起跑后会话 meta 不可读**（`no_meta`）：**fail-open，不失败文档**——文档保持 `running`，只写 1 条审计 `start_stage_unexecutable` 并在启动消息后缀说明；用 `/pipeline-resume` 继续（此时再次 `/pipeline-auto` 只会命中 running 守卫）。
- **running 守卫（224）**：sidecar 已有 `running` 文档时再次运行 `/pipeline-auto` 是 no-op——既不把它收尾成假 `job_completed`，也不在同一 session 里启动第二份文档；写 `pipeline_auto_already_running` 并提示等待或 `/pipeline-resume`。
- `docIndex` 语义 = **正在执行的文档**序号；它只在「启动下一份文档」时推进，收尾（`finalizeCurrentDoc`）**不**推进。

**任务连续性**

`session_start` 用纯函数 `decideContinuity` 硬判定「继续 / 重跑 / 无中断」，结论写入 `meta.continuity` 并审计 `pipeline_auto_continuity`；提示词新增「任务连续性」section（`{{task_continuity}}`）只陈述结论：

1. `flowState=blocked` → `resume`（`stage` 取 `meta.currentStage`，缺失时回落 sidecar `lastStage`）
2. sidecar running 且本 session 未 settle → `resume`（新 session 先由 §19.11 末段的「身份认领」播种 meta，`stage` 同样回落 `lastStage`）
3. meta 无 `currentStage` → `none`
4. sidecar completed 且已存在 commit 文档 → `none`（供 runner 跳过）
5. 其余 → `none`

无判定（`none`）时不注入该 section，人机模式提示词与改动前逐字一致。

**崩溃后重开（身份认领）**：提示词注入受 dormant 零注入守卫约束（无 `meta` / 无 `pipelineId` 时插件完全不注入），因此 `session_start` 在「本 session 无 `pipelineId` 与 `currentStage`，且 sidecar 恰好一个 `running` job」时，用该 job **当前文档**的 `pipelineId` / `doc` / `lastStage` 认领身份：写入 `meta`（`lastStage → currentStage`，`completed` 不认领）并置 `continuity: "resume"`，审计 `pipeline_auto_meta_seeded`（`reason=crash_adoption`）。这是认领而非新建——不生成新 `pipelineId`、不写 `stageStartTime`、不注册 session；本进程正在跑该 job（`/pipeline-auto` runner）或锁被存活的他进程持有时不认领。


### 4.3 三套预算与耗尽出口

**三套独立预算**

| 预算 | 来源 | 落点 | 触发时的行为 |
|---|---|---|---|
| `reviewFix.maxRounds` | job | `maxLoopCycles`（overlay） | 既有 `recordStageVisit` 冻结语义（`max_loop_cycles`） |
| `designReview.maxRounds` | job | `meta.autoJob.designReviewRounds` | 只在**派发前**（`review_ready` / FAIL 后重派）冻结；第 N 轮 PASS 照常推进到 develop，第 N+1 次派发才冻结（`design_review_budget_exhausted`） |
| `stopConditions.maxTotalLoops` | job | sidecar `counters.totalLoops`（settle 时按 `loopCycleCount` 增量派生） | 只在「发起新 develop/fix 循环」处软停（`budget_exhausted`），当前文档仍可拿到 `finalLoopGrace` 次完成机会 |
| `clarify.maxRounds` | job | sidecar 每文档 `clarifyRounds`（每次**成功派发** +1，失败回滚并审计 `clarify_round_refund`） | 达限按 `clarify.onExhausted` 分流：`stop` → 冻结（`clarify_budget_exhausted`），`self-confirm` → 强制一次 `full-und?` 收尾轮 |

> 预算互不影响：`designReviewRounds` 达限不会冻结循环预算，`totalLoops` 达限也不会冻结 design-review 轮次。结果消费路径（`review_running` / `update_ready` / `update_running`）**永不**因轮次预算冻结。

**耗尽出口：`onExhausted` / `advance` / `reset_loop_budget`**

两个回环的预算耗尽与「无进展」判定都以冻结告终，并可选择走**降级放行**出口。回环身份优先：同一份 job 里 design-review 与 review/fix 的策略互不串用。

| 回环 | 预算 / 判据 | 冻结原因 |
|---|---|---|
| design-review | `designReview.maxRounds` | `design_review_budget_exhausted` |
| review/fix | `reviewFix.maxRounds`（overlay → `maxLoopCycles`） | `max_loop_cycles` / `review_loop_budget_exhausted` |
| review/fix 无进展 | 连续 2 轮阻断数未下降且 `openIds` 未收缩 | `no_progress_detected` |

**job 键**（顶层，v1 只有这两个回环键；解析期保留 `undefined`，取值走枚举白名单）：

```yaml
onExhausted:            # advance | await-human | stop
  designReview: advance # 缺省（不写）= 回环默认 advance
  reviewFix: advance
onExhaustedTarget:      # nextStage | awaiting_human；缺省 nextStage
  designReview: nextStage
  reviewFix: nextStage
```

- `advance`：design-review → 其配置的 `nextStage`（默认 `develop`），并写 `degradedPass`（`scope: "loop-exit"`，条目 `status: "carry-over"`）供下游 develop-handoff 提示；review/fix → `fix` 的 `nextStage`（默认 `completed`），仅当阻断数（Blocker+High）为 0 时保留 `completed`，否则降级为 `awaiting_human`。目标不得回指本回环入口（`fix → review` 被运行期拓扑校验拒绝，冻结保持 + 审计 `exhaustion_target_loops_back`）。
- `await-human`：保持冻结，只写审计 `loop_exhausted_await_human`；`onExhaustedTarget: awaiting_human` 与之等价，且会把 `advance` 降级为它。
- `stop`：既有 stop-and-report；`freeze_unresolvable(<reason>)` **只**由该出口与真实不可解冻结产生，`advance`/`await-human` 走 `exhausted(<reason>)`。
- 显式 `onExhausted` 覆盖 `onFreeze`；**回环默认 `advance` 只在没有显式 `onFreeze` 时生效**——旧 job 写了 `freezePolicy.onFreeze: stop-and-report`（或 `resume`）时行为逐字不变。

**优先级**（`freeze-autopilot` 对每个冻结原因逐次求值）：

```
byReason[reason] → 显式 onExhausted[loop] → onFreeze → 回环默认 advance → stop-and-report
```

`maxAutoResumes` 只约束 `resume`：`byReason` / `onFreeze` 解析为 `resume` 且跨文档自动解冻次数用尽时降级为 `stop-and-report`。

**决策菜单**（owner-only；宿主无 `ui.input` 时隐藏数值输入项）：

| 菜单项 | 决策 | 语义 |
|---|---|---|
| `Degraded pass (advance)` | `advance` | 人类轨道的降级放行；目标同样由 `loop-exhaustion` 解析，完成闸（§19.12）仍必须通过 |
| `Reset loop budget (raises the cap)` | `reset_loop_budget` | 只抬高上限、不清零计数（design-review 基线 = `designReviewRounds`，review/fix 基线 = `loopCycleCount`），并清除该回环的 `exhaustedLoops` 条目以解除再入封禁 |

耗尽类冻结（`max_loop_cycles`）走专用菜单：`Set round budget` → `Degraded pass (advance)` → `Reset loop budget` →（可选）`Rewind last_round` → `Restart & New` → `Abort & Exit` → `Resume`；其余耗尽原因在原 6 项菜单末尾追加 `advance` 与 `reset_loop_budget`。`exhaustedLoops` 命中时进入该回环的新一轮派发会被拒绝（冻结 + 审计 `loop_reentry_blocked`），必须先 `reset_loop_budget`。


### 4.4 drain：让在制阶段收尾后停等人工

（Phase 2 填充）

### 4.5 配置 overlay 与单实例锁



- overlay 在 **JSON 层**计算 → 重新 `resolvePipelineConfig` → **原地写回**共享 config（7 个 hook 在加载期捕获同一对象引用，因此零改造即生效）。磁盘上的 `pipeline_loop.json` **从不被写**。
- 映射键只有：`confirm.<stage>`（遍历映射，含 `design-review`）→ `stages.<stage>.confirm.mode`；`designReview.enabled` → `stages.plan.nextStage`（`true` 加 `plan → design-review` 支线；`false` 指向 design-review 的**后继**；缺省不改写拓扑）；`reviewFix.maxLoopsPerStage` → `maxLoops`；`reviewFix.maxRounds` → `maxLoopCycles`；`writePolicy.*` → `protect.*`（含 `writePolicy.gitModify` → `protect.gitModify`）；`verify.maxAttempts` → `maxVerifyAttempts`；`audit.autoDecisions` → `audit.autoDecisions`。`tier` / `clarify.*` / `docs.*` / `chain.*` / `stopConditions.*` / `designReview.maxRounds|onFail` / `defaults.*` / `freezePolicy` **永不**进入 config（`designReview.enabled` 的拓扑改写是唯一例外）。
- 子会话只读采纳：JOIN 成功、继承 `meta.autoJob.jobId` 之后，子会话按身份**只读**采纳同一份 `overlaySnapshot`（写入 resolve 后的值），不抢锁、不写 sidecar；job 文件 hash 漂移 → 不采纳并告警。
- `writePolicy.whitelistMiss` 是「本任务的最终口径」：阶段级 `stages.<stage>.protect.whitelistMiss` 会被**移除**，否则 Tier 1 会静默压过 job 值；回滚时按键还原。
- `applyOverlay` 按 `jobHash` **幂等**：同 hash 的重复应用只重放已记录的 `to` 值，不重算 `before`，「session_start 重放 + `--next`」不会把 auto 值烤进回滚快照。
- 锁是**进程级**（`.pi/auto_pipeline/lock.json`）：`jobA` / `jobB` 不能同时 active。僵尸锁（pid 已死）会被自动接管并审计 `pipeline_auto_lock`（`stale_reclaimed`）；存活但 token 不符 → `stale_token`，绝不抢占。
- 回滚只发生在两处且互斥：`finalizeJob`（job 结束）与 `session_shutdown` 的 `shouldRestoreOnShutdown` 门控（sidecar 非 running 且存在快照）。

### 4.6 完成闸、人类闸门与失败处理

**软停与硬停**

| 函数 | 调用位置 | 判定 |
|---|---|---|
| `evaluateHardStop` | settle seam（`handleAutoSettle`）与冻结裁决 | 墙钟 `wallClockMs` / `stopOnBlockedReasons` / 连续验证失败（`meta.verifyAttempts >= resolveVerifyMaxAttempts(config, job)`，job 未配置 `verify.maxAttempts` 时沿用 json 的 `maxVerifyAttempts`，与验证链同源） / 冻结不可解 / 历史冻结预算；命中即**文档失败**并走收尾 |
| `evaluateLoopBrake` | 5 个「发起新 develop/fix 循环」位（`verify-advance`、`develop-transition`、`stage-advancer`×2、`pipeline-handoff`） | `totalLoops` 达限且当前文档未完成 → 先给 `finalLoopGrace`（默认 1，逐文档独立），再软停 |

- **完成态优先**：已 `completed` 的文档永不会被硬停改判为失败。
- 硬停无视 `onFailure`；软失败由 `onFailure` 决定停或继续。
- `recordStageVisit` 保持纯工具语义：所有 sidecar 写点都在 `stop-policy` / `settle-seam`，软停**不**伪装成 `visit.ok=false`。

**收尾、失败降级与链式续跑**

- `releaseSessionResources`（`/pipeline-quit` 与自动任务共用）：使 design-review 授权与执行器绑定失效、清 `sessionAllowed*`/`verify*`/`stageExitRefusal`/`pendingOwnerApprovals`/`blockedReason`、清状态栏；不写 `flowState` / `terminateReason`。
- 文档收尾 `finalizeCurrentDoc`：sidecar（含幂等凭据 `finalizeKey`）→ release → 审计 `pipeline_auto_cleanup` → notify。**不**回滚 overlay、**不**释放锁。
- job 收尾 `finalizeJob`：sidecar 终态 → release → `pipeline_auto_cleanup` + `pipeline_auto_stop` → **回滚 overlay** → **释放锁** → 汇总。
- 成功链：完成一份后仍有待跑文档 → `chain.newSession` 为真则起新 session（只派发一条 `/pipeline-auto --next`，**无 job/token 参数**；新 session 的 `session_start` 通过 sidecar 的 pending 记录自动启动下一份），被取消/抛错则**同 session 串行**，再失败才 `session_fail`；无待跑文档 → `job_completed`。串行不变量（一份文档 `running` 时绝不并发启动第二份，且不会被误判为「没活干」）由 §19.2 的 running 守卫统一保证。
- 冷启动（锁 pid 已死且残留 pending）**不会**被 `session_start` 自动回收：只提示人工执行 `/pipeline-auto --next`；`session_start` 只认「锁属于本进程」的 pending。`lock.json` 被删除或损坏（解析失败按「无锁」处理）且 sidecar 仍 `running` + pending 时同样**只提示、不动作**（`pending_lock_foreign`，`holder=none`，每个 job 只提示一次）。
- 失败链（三段降级）：① 文档收尾 → ② 硬停直接 `finalizeJob` → ③ `onFailure:stop` 终止 → ④ `onFailure:continue` 起下一份（新 session → 同 session → `session_fail`）。
- 幂等：进程内键集 + sidecar `finalizeKey` 两层，连续多次 settle 只收尾一次，且与 `docIndex` 无关。

**人类闸门的自动应答**

| 闸门 | 自动应答 |
|---|---|
| clarify 完成标记 | job 指令只要求自答并写 `答：`（不写 marker）；完成标记只由派发 `full-und?` 的那一轮写入。收尾事实（226）：`full-und?` **成功派发后**落盘 `clarifyFinalisationRound` —— 下一次 settle 走 `await-finalisation`，**不再派发**，把 settle 交还给 marker 门禁。同 agent 孪生在飞时该轮被 `pendingSpawns` **排队**：defer 时刻只记 `clarifyFinalisationQueuedRound`（同样触发 `await-finalisation`），队列真正派发成功后才提升为 `clarifyFinalisationRound`；若队列条目丢失，marker 门禁回滚预留并重派，绝不以 `clarify_marker_missing` 结案。未产出按 `clarify.onExhausted` 分流：`stop`（默认）→ 文档失败 `clarify_marker_missing`，`self-confirm` → 记 `clarifyFallbackUsed` 并经统一派发通道（`dispatchClarifyRound`）强制再派一次 `full-und?`（派发失败先复位该标记再走 `clarify_dispatch_failed` 失败路由），再次未产出 → `clarify_marker_missing` |
| plan/review confirm | 由 overlay 写 `confirm.mode: auto`，既有 confirm 守卫（先读 config 再决定是否弹窗）因此不再弹窗 |
| design-review 入口授权 | 第 4 参 `{ autoPipeline: { jobId } }`：保留 child 拒绝与前置校验，跳过 TUI 检测与确认，审计 `authorised_auto` |
| manual FAIL | auto job 下 `manual` FAIL **无菜单**：`revise-plan` 声明按 `onFail`（`auto-revise` 修订 / `stop` 硬停），`request-human` 声明一律 **stop-and-report**（`design_review_manual_fail`）；绝不伪造人工裁决（见 §19.10） |
| 写/命令对话框 | auto 活跃时：受保护路径、危险命令一律 `block`（`ask` 也**不放行**）；`whitelist_miss` 按解析后的模式：`allow` 放行，`deny`/`ask` 拦截 |
| 冻结决策 | `byReason[reason]` → 显式 `onExhausted[loop]` → `onFreeze` → 回环默认 `advance` → `stop-and-report`（§19.4.1）；`stop-and-report` **永不**回落 210 provider 链；`maxAutoResumes` 用尽即停；`set_budget` 直接按取消处理（不追加预算）；auto 活跃但 job 文件/锁记录不可读（`readActiveJobContext` 为空）时按 `stopReason: job_drift` 收尾，同样不回落 provider |

**confirm 决策矩阵（auto / smart / manual）**

`confirm` 是**唯一决策源**：`confirm.plan` / `confirm.review` / `confirm["design-review"]`。
缺省 `{ plan: auto, review: auto, design-review: smart }`；`designReview.mode` 仅为 deprecated 别名。

| 阶段 / FAIL 归属 | `auto` | `smart` | `manual` |
|---|---|---|---|
| `plan` / `review` PASS | 自动推进 | 自动推进（复杂时可要求确认） | **解析期拒绝**（无人值守无法回答） |
| `design-review` PASS | 直接进入 develop | 直接进入 develop | 直接进入 develop |
| design-review FAIL（reviewer 声明 `revise-plan`） | 授权自动修订 plan 后重评 | 授权自动修订 plan 后重评 | 按 `onFail`：`auto-revise` 修订 / `stop` 硬停 |
| design-review FAIL（`request-human`） | —（auto 不产生该声明） | 按 `onFail`：`auto-revise` 回 plan 修订；`stop` 硬停 | **stop-and-report**（无菜单，`design_review_manual_fail`） |

> 219 的键名 `failAction` 已改名 `onFail`；旧键写入即解析报错。
> `enabled: true` 却拿不到可用的 `stages["design-review"]`（disabled / `verify.require:false` / 无 `agentPath`）→ 启动前拒绝（配置冲突，绝不静默跳过）；`tier: assisted` 不能 `enabled: false`。

> **226 终态标签口径**：`onFailure: stop` 的文档失败终止 job 时 `stopReason=doc_failed`（不再误用 `budget_exhausted`；loop brake 的软停仍是 `budget_exhausted`）；冻结终态的 job 级 `stopReason` 保持 `freeze_unresolvable`，**文档级** `failReason` 携带来源（两个硬停入口一致）：settle seam `freeze_unresolvable(<blockedReason>)`，freeze autopilot `freeze_unresolvable(<reason>)`。
>
> **归因细分**：只有 `stop-and-report` 产生 `freeze_unresolvable(<reason>)`（真实不可解）；走耗尽出口的冻结改记 `exhausted(<reason>)`（`advance` / `await-human` 共用），回环预算耗尽另写审计 `loop_budget_exhausted`（`loop` / `round` / `maxRounds` / `reason`）。`no_progress_detected` 不是预算原因，保留自己的审计。

**完成闸与 ASK 承接**

**完成闸（五项链路）**：`completed` 只由插件在**五项硬证据**齐备时写入（三个写入点 `stage_advance` / verify 前向 / `pipeline_handoff` 同闸）：

1. **本轮 review PASS**：`evaluateReviewExitGate` 判定 `conclusion` 且 `pass`；缺失 `reviewRound` 时不接受"历史最新报告"；
2. **design-review 已闭环**：已访问时要求 `designReview.phase === "finished"` 且存在 `approval`；
3. **无 To-Fix 债**：`reviewPendingFail` 为空且 `flowState !== "blocked"`；
4. **fix 提交 git 对账**：已访问 fix 时，summary 的 `commit_ids` 逐一对账（`checkCommitProof`），基线为 `stageStats.fix.startedAt ?? pipelineStartedAt`；无 execFn / 非 git 仓库 / 基线为 0 → **拒绝**（此处不放行）；
5. **交付摘要 valid**：已访问的 develop/review/fix 摘要 hash 必须匹配（review 额外绑定当前 `reviewRound`）；`pending` 在 auto 轨道由插件代 validate（审计 `summary_auto_validated`），人类轨道必须自行 `validate_summary`。

闸失败：auto 轨道 **hard stop** `completion_gate_unsatisfied`（无视 `onFailure`）；人类轨道返回可执行修复提示，绝不写 `completed`。

**ASK 承接（D-3）**：auto job 的提示词固定注入 `# UNATTENDED AUTO JOB` 段（合法下一跳 + 完整 seq + 自决 + stop-and-report）。若模型"说完就停"（同一次 stage 访问内未推进、无 gate / 无 pending 派发 / 无 live executor），owner 侧最多重提示 `CONFIRM_GATE_REASK_MAX`（3）次，第 4 次 **hard stop** `ask_reprompt_exhausted`；阶段推进后预算重置。

| 审计事件 | 含义 |
|---|---|
| `completion_gate_blocked` | 完成闸拒绝（`code` = `review_not_passed` / `design_review_not_closed` / `pending_debt` / `fix_commit_unproven` / `summary_not_valid`） |
| `summary_auto_validated` | auto 轨道由插件代 validate 的交付摘要 |
| `auto_ask_reprompt` | owner 侧第 N 次有界重提示（`stage` / `count`） |
| `auto_ask_reprompt_exhausted` | 重提示预算耗尽 → hard stop |
| `design_review_entry_pending_stale` | 子会话延迟建域标记失效被清理（stage 已变 / 域已建 / sidecar 非 running / pipelineId 不符） |
| `auto_stop_pending_consumed` | owner 消费了子会话转交的 hard stop |
| `design_review_disabled_by_job` | `designReview.enabled: false` 的支线移除（`from` / `to`） |

**人机完成退出**

- 人机流水线进入 `completed` 时，插件**自动执行一次**共享 `releaseSessionResources`（与 `/pipeline-quit`、自动任务收尾同一实现）：失效 design-review 授权与执行器绑定、清 `sessionAllowed*` / `verify*` / `stageExitRefusal` / `pendingOwnerApprovals` / `blockedReason`、清状态栏，并写入一次性标记 `meta.terminalCleanupAt`。
- TUI 提示：`Pipeline completed. Run /pipeline-start <doc> to start a new round.`；审计 `pipeline_human_cleanup`。
- `completed` 仍是终态（`/pipeline-status` 显示 `completed`），不写 `aborted` / `terminateReason`；重复 settle / tool advance 不会重复清理。
- 自动任务的文档完成**不走**该路径（`finalizeCurrentDoc` 拥有它的收尾）。

---

## 5. 排障

### 5.1 常见问题 FAQ



#### 流水线卡在 awaiting_human

**现象**：所有工具调用被阻止，Agent 无法执行操作。

**解决**：

- 查看审计日志（`.pi/audit/{pipelineId}/log/`）了解冻结原因
- 重新开始流水线（运行 /pipeline-start REQUIREMENT.md 开启新流水线），或手动修改会话元数据恢复

#### loop-breaker 导致终止

**现象**：流水线在 develop → review → fix 之间循环达到上限后终止。

**解决**：

- 检查测试失败原因，修复根本问题
- 调高 `maxLoops`（单阶段测试重试上限）或 `maxLoopCycles`（返工轮次上限，默认 5）配置
- 使用 /pipeline-start REQUIREMENT.md 重新开始流水线

#### 受保护路径写入被拒

**现象**：Agent 在 develop/fix 阶段尝试修改受保护路径时报错 `FORBIDDEN`。受保护路径包括：

- 内置硬编码路径：`.pi/`、`.git/`、`AGENTS.md`
- `.gitignore` 中匹配的动态路径

**解决**：

- 内置硬编码路径无法放开，请在非循环阶段（clarify/plan/review）修改
- 动态保护路径如需编辑，将其加入 `protect.allow` 配置：

  ```jsonc
  "protect": {
    "allow": ["docs/design/", "src/template/"]
  }
  ```
- 注意：`allow` 仅放开编辑权限，git add/commit 仍会拦截

**典型案例：docs 被业务 .gitignore 覆盖**

当业务 `.gitignore` 包含 `docs/**` 时，`docs/` 下的文件会被 gitignore 保护机制拦截。
正确做法是将 `docs/` 加入 `protect.allow`（前缀匹配豁免 gitignore）：

```jsonc
"protect": {
  "allow": ["docs/"]
}
```

此时 Agent 可以编辑 `docs/` 下的文件，但 `git add docs/**` 仍被 git 保护拦截（符合 `.gitignore` 不入库的原意）。

**⚠️ 反例警示：不要用 allowedWritePaths 作为豁免通道**

`stages.*.allowedWritePaths` 是 stage 写入白名单，不是保护豁免通道。
给 develop 配置 `allowedWritePaths: ["docs/"]` 会导致 develop 阶段只能写 `docs/`，无法写 `src/` 等业务代码。
正确做法：`allowedWritePaths` 控制"该阶段允许写什么路径"，`protect.allow` 控制"哪些路径从 gitignore 保护中豁免"。

#### 破坏性命令被拦截

**现象**：Agent 尝试执行危险命令（如 `sudo`、`rm -rf /`、`mkfs` 等）时被拦截。

**拦截机制**：

- 插件维护破坏性命令黑名单，匹配的命令会触发用户确认对话框
- 对话框提供三个选项：
  1. **Follow default rules (block, default)** — 按默认规则拦截
  2. **Allow this command once** — 仅本次放行
  3. **Allow this command for session** — 本次会话放行该命令
- 若 `protect.ask: false`（默认），破坏性命令直接拦截，需修改命令或启用 `protect.ask: true`

**解决**：

- 启用 `protect.ask: true` 以允许用户确认对话框
- 避免使用危险命令，改用安全的替代方案
- 对于项目内文件操作，确保路径在 `allowedWritePaths` 范围内

#### git add / git commit 被拦截

**现象**：Agent 执行 `git add` 或 `git commit` 时报错 `FORBIDDEN`。

**拦截机制**：

- `git add`：使用 `git add --dry-run` 预览将被暂存的文件，命中保护路径则拦截
- `git add -f`（force）：绕过 gitignore 的强制暂存也会被检测——插件剔除 `-f` 标志后复跑 dry-run，若 git 因 gitignore 拒绝该路径且路径受保护，则同样拦截并提示 `protect.allow` 豁免方式
- `git commit`：检查 `git diff --cached`（staged 文件）；若带 `-a`/`--all` 还检查 unstaged 文件

**解决**：

- ⚠️ `allow` **不放开** git 通道 — gitignore 中的路径本不应提交
- 若确需将 gitignore 中的文件纳入版本管理，先在 `.gitignore` 中移除对应条目
- `git add -f` 不能绕过保护——force 暂存 gitignore-protected 路径会被拦截
- 内置硬编码路径（`.pi/`、`AGENTS.md`、`.git/`）始终不可提交

#### clarify 已确认后重启仍停在 clarify

**现象**：需求文档末尾已写入 `## 模型确认`（full-und? 已确认），但 `/pipeline-start` / `/pipeline-auto` 重启后仍停在 clarify。

**机制**：clarify 的「已确认」是一个**文档态**判定，不是一次性事件。启动回合按宿主分流：

- `/pipeline-auto`（自动任务）：启动先把 `meta.autoJob` 契约落盘，随后在**同一个命令回合内**调用推进，不再等待一次多余的 settle。审计记录 `clarify_startup_advanced`（含 `toStage`）；推迟期间会先留一条 `clarify_startup_advance_pending`。
- `/pipeline-resume`（自动任务续跑）：恢复期不携带 `meta.autoJob`，续跑分支自己在 clarify 停靠点完成同一次推进。
- 人机协同的 `/pipeline-start`：**不推进**。它只是不派发 clarify 执行器并提示「已确认」，何时推进由人决定（与人机协同模式既有的冻结/决策语义一致）。

**边界**：自动推进仅发生在存在活跃 auto 任务锁时；人机协同模式行为逐字节不变。若推进未发生，先确认文档中 `## 模型确认` 是独立一节的原始文本（不是引用块/代码块内），且未被裁掉。

**解决**：

- 自动任务：保持文档中的 `## 模型确认` 节存在，重新执行 `/pipeline-auto --job <jobId>` 或 `/pipeline-auto --next`
- 人机协同：用 `stage_advance` 工具推进（与其它阶段一致），不要指望重跑 `/pipeline-start`
- 查审计 `.pi/audit/{pipelineId}/log/`：出现 `clarify_startup_advanced` 说明推进已生效；出现 `clarify_startup_advance_blocked` 则按记录中的 reason 处理（`marker_missing` / `no_next_stage` / bound-exit 拒绝）

#### clarify 卡死的脱困命令与唤醒标记

**现象**：自动任务在 clarify 反复停顿、把澄清轮次耗光（`clarify-stalled` / `clarify_budget_exhausted`），或 settle 后流水线不动。

**脱困命令**：直接对 clarify 执行者补一次「完全理解确认」派发，让模型把最终确认写入文档：

```
@<clarify agent> <doc_path> full-und?
```

该命令等价于流水线内部派发最后一轮 `full-und?`：模型会在文档末尾写入 `## 模型确认`，随后由 `agent_settled` 的 clarify 验证推进；自动任务里同一条通道由插件自行派发，无需人工输入。

**唤醒标记**：自动任务结束时插件发给主会话的唤醒文案带固定前缀 `[plugin auto-settle] `，该前缀是「这一轮属于流水线回合」的可信标记。缺少前缀的唤醒文案会被当作普通聊天（不验证、不推进），这是 clarify 曾被误判为纯聊天并卡死的根因，已在 223 修复：前缀只在 `meta.autoJob` 存在时添加，人机协同模式的唤醒文案逐字节保持不变。

**解决**：

- 手工脱困用上面的 `full-und?` 命令；若模型仍不写确认标记，检查 `.pi/skills/design/SKILL.md` 与 `.pi/references/clarify_template.md` 的确认标记是否被改过（见 §19.7）
- 自动任务中若审计出现 `agent_settled_non_pipeline_turn` 而 stage 未动，说明唤醒文案没带前缀：确认 `meta.autoJob` 存在且 job 锁属于本进程
- **失败审计配对口径（226）**：**settle 通道**的派发失败成对出现 `clarify_round_refund`（预留回滚）+ `clarify_dispatch_failed`（带 `channel: settle`）；**startup / resume 通道**只有 `clarify_dispatch_failed`（带 `channel: startup|resume`）——这两个通道从未预留轮次，没有回滚行可写。`deferred`（同 agent 孪生在飞）只产出 `clarify_dispatch_deferred`，不计 stall、不冻结；该轮**预留已保留**（`pendingSpawns` 稍后派发的是**同一轮**，不再重复计费）。`spawn-full-und` 的**收尾事实**分两步落盘：defer 时刻只记「已入队」（`clarifyFinalisationQueuedRound`，下一次 settle 仍走 `await-finalisation`、不再派发），队列**真正派发成功**后才提升为 `clarifyFinalisationRound`（去队列入参 `extraArgs` 携带 `full-und?` 与收尾指令，故收尾问题一定送达）；若队列条目在真正派发前丢失（`stale_stage_mismatch` / 重投上限 / `conflict_blocked`），预留回滚（`clarify_round_refund` 口径）并由 marker 门禁**重派**，绝不直接把文档判 `clarify_marker_missing`。




The pipeline distinguishes two categories of failures, each with its own escalation path:

#### 格式验证失败（交付物不达标）

Format failures occur when the stage deliverable doesn't meet structural requirements:

- `requiredFiles`: expected files not found
- `fileContentPattern`: file content doesn't match expected patterns
- `requiredCommands`: build/test commands fail
- `keywords`: expected keywords not found in output

**Escalation path:**

1. First failure → `verify_fail_wake` — model is woken via `sendUserMessage` with failure details
2. Repeated failures → `verifyAttempts` counter increments
3. Cap reached (`maxVerifyAttempts`, default 3) → `verify_attempt_overflow` freeze + decision menu

**Key behavior:** Format failures do NOT count as violations. They are handled through the verify feedback loop, allowing the model to self-correct without triggering the behavioral violation breaker.

#### 行为违规（写域 / git 策略 / 破坏性命令）

Behavioral violations are bucketed by `guardSource` — each bucket counts independently:

| Bucket (`guardSource`) | Source of the rejection | At `DEFAULT_MAX_VIOLATIONS` (3) |
| --- | --- | --- |
| `dynamic_write_scope` | design-review write-domain rejection | **`notify` by default** (235 D6) — counts keep growing, one throttled `protect_breaker_notify` audit + one actionable hint, pipeline stays `running` |
| `read_only_path` | stage read-only / whitelist rejection | same as above |
| `git_policy` | git write commands in protected stages | `violation_overflow` freeze + decision menu (**unaffected** by the new key) |
| `legacy` | items without a `guardSource` (pre-195 history) | `violation_overflow` freeze + decision menu |
| `bash_destructive` | destructive shell commands | **never freezes** (advisory-only; bucket limit is `DEFAULT_BASH_DESTRUCTIVE_PROMPT_MAX`) |

**Escalation path (write-domain buckets):**

1. Each violation → `recordViolation` appends to `meta.violations` and audits `pipeline_violation` with `guardSource` / `bucketCount` / `bucketLimit`
2. Reaching the limit → `resolveBreakerAction` decides freeze-vs-notify (the ONE decision point)
3. `notify` → one throttled `protect_breaker_notify` audit (`{ stage, guardSource, bucketCount, bucketLimit, hostRole, pipelineId }`) + one hint reusing the same `formatWriteRefusal` structure the guard emits. **All** full buckets are reported in one pass (no early return)

**`protect.blockedWriteBreaker`** (the switch):

- `"notify"` (default) — see above; the pipeline never freezes on a write-domain bucket
- `"freeze"` — restores the pre-235 `violation_overflow` freeze for those two buckets only
- **Child sessions are ALWAYS `notify`** — the role check runs BEFORE the config read, so the key cannot open a child freeze (D7). A child that hits the bucket 3 times keeps `flowState: "running"`, gets `{block, reason}` per call and can change route
- **Not the same thing as `confirmOverflow`**: `confirmOverflow` governs the **confirmation gate** overflow (`maxConfirmRejections` → ask/terminate), it never reads violation buckets; `blockedWriteBreaker` governs violation buckets only

**Key behavior:** Behavioral violations are counted separately from format failures. The write-domain buckets stay observable (counting + audit) but are no longer terminal — the model can always self-correct by changing the target. `git_policy` and `legacy` remain the hard stop that a model cannot self-correct from. `/pipeline-auto`'s `unattended` (default true) pins `blockedWriteBreaker: "notify"` because nobody is present to adjudicate the menu.

#### 两类失败的对照

| Category | Counter | Cap | At the cap | Recovery |
| --- | --- | --- | --- | --- |
| Format failures | `verifyAttempts` | `maxVerifyAttempts` (default 3) | `verify_attempt_overflow` freeze | Decision menu |
| Write-domain violations (`dynamic_write_scope` / `read_only_path`) | per-bucket `meta.violations` | `DEFAULT_MAX_VIOLATIONS` (3) | `protect_breaker_notify` audit + hint (**no freeze** by default) | Change the target; `blockedWriteBreaker: "freeze"` opts back in |
| Git/legacy violations (`git_policy` / `legacy`) | per-bucket `meta.violations` | `DEFAULT_MAX_VIOLATIONS` (3) | `violation_overflow` freeze | Decision menu |
| Bash destructive | `bash_destructive` bucket | `DEFAULT_BASH_DESTRUCTIVE_PROMPT_MAX` | nothing (advisory-only, never freezes) | — |

The counters are independent — format failures do not increment violations, and behavioral violations do not increment verifyAttempts.

**234 风险登记（R1/R2/R4）**：

- **R1 —— `allowOutsideRoot` 非空后 `/tmp` 静默失效**：处置为三件套 —— ① 启动期审计 `scratch_roots_replaced`（配置替换默认根时写一次，60s 进程内节流）+ 同时发一条一次性通知；② 三条 whitelist-miss FORBIDDEN 文案统一携带 `allowed outside roots: <roots>` 摘要（配置非法时回显错误原因而非空列表）。**排障口径**：`/tmp` 写被拒时**先看 `scratch_roots_replaced`**（确认配置已替换默认根）**再看 `scratch_root_config_invalid`**（确认配置值本身是否非法）。
- **R2 —— 非引号兼容层吞并**：`section:A，B，说明` 整段进标题，**不静默通过** —— 多出的 key 必然触发 `declared_but_unchanged` 噪声；提示词以引号形式为主推（§18.2 R3）。
- **R4 —— `deferred_to_owner` 期间闸门不落审计**：已由 `completion_gate_deferred`（234 新增事件，见 §7.5）补齐；**排障口径** = `completion_gate_deferred`（child 已转交）+ 4 个既有 `evaluateCompletionGate` 调用点（stage-advancer / flow-state / verify-advance / pipeline-handoff）；owner 侧过期 marker 的丢弃证据为 `auto_stop_pending_obsolete`。

**提交契约与 git 策略**

**提交契约判定**：部署的 `{stage}_spec/verify.md`（`.pi/references/…`）里存在 `requiredGit` 规则的阶段即"提交契约阶段"（develop / fix 默认模板已内置，Q8-A：不限于 `cleanWorkingTree`，只有 `branch` 也算）。插件为此在**内存中**为该阶段写入 `stages[stage].protect.gitModify: "allow"`（加载期注入，不改项目文件），每次提升写一条 `git_policy_contract_elevated` 审计（stage / verifySpec / from / to / globalValue / matrixDefault，同 config 同 stage 只写一次）。

**语义变化（发布说明）**：全局 `protect.gitModify: block`（或 auto job 的 `writePolicy.gitModify`）**不再约束提交契约阶段**——被要求"必须提交"的阶段必须真正具备提交能力；plan / review / clarify 等非契约阶段完全不受影响（仍为 block）。job 覆盖生效时被拦截的 git 写命令会明确提示 "Policy comes from the active auto job (writePolicy.gitModify)"。

**显式关闭**：`verify.requireCommitContract: false`（顶层全局或 `stages.<stage>.verify` 级，阶段级优先；非 boolean 会 warn 并丢弃）。契约阶段被显式关闭后，插件在下一次 prompt 注入时冻结流水线（blockedReason 精确 token `commit_contract_capability_disabled`、`pipeline_blocked` 审计、决策菜单弹出），提示解除方式：移除该开关，或从 verify 规格中删掉 `requiredGit`。

**审计事件**：`git_policy_contract_elevated` / `commit_contract_capability_disabled` / `git_write_allowed`（放行的 git 写命令）/ `git_remote_write`（放行的 push/fetch/pull，R3 处置 = 接受 + 可审计）/ `git_write_unobserved`（HEAD 变化但无放行记录，仅告警）。

**R1/R2 提交不变量（Q9-A）**：提交契约阶段的**每次 visit 首次 git 写**时采样基线（branch / HEAD / stash 数量），verify 时断言：
- `branch_drift`：阶段中途切分支 ⇒ verify 失败，纠偏文案"切回 `<branch>` 并重新提交"；
- `stash_hidden`：阶段中途 stash 导致树被"藏干净" ⇒ verify 失败，纠偏文案"`git stash pop` 后提交恢复"。
开关 `verify.requireGitInvariants`（阶段级 > 全局级 > 契约默认开）。采样 fail-open：命令失败/无 exec 不产生基线也不误判。manual 模式与 auto 同一契约判定，R1/R2 同样生效。

### 5.2 审计事件速查



所有管线推进/查询事件通过 `writeStageAudit` 统一写入审计日志（`.pi/audit/{pipelineId}/log/YYYYMMDD_audit.log`）。

| 事件                                   | 触发时机                                                        | 关键字段                                                           |
| -------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------ |
| `stage_advance`                        | 成功推进到下一阶段                                              | pipelineId, stage, sequence, fromStage, toStage, override          |
| `stage_advance_failed`                 | 推进失败（非法 nextStage/同 stage/verify 失败）                 | fromStage, reason                                                  |
| `pipeline_completed`                   | 进入 completed 终态                                             | finalStage, loopCycleCount, stageVisitOrder                        |
| `pipeline_start`                       | /pipeline-start 成功                                            | file, previousStage, command, mode (fresh/resume/spec), startStage |
| `pipeline_start_launch`                | clarify 子 agent 自动注入成功                                   | agentName, requirementDoc, pipelineId                              |
| `pipeline_start_launch_skipped`        | 无 pi SDK，降级 notify 提示                                     | agentName, reason                                                  |
| `pipeline_state`                       | 每次 pipeline_state 查询                                        | snapshot (完整状态 JSON；其中 `spawnQueue` 视图：`stage`、`agentName`、`attempts`、`requestedAt` 与 `stalledAt`/`dispatchAuthorizedAt`/`dispatchConsumedAt` 生命周期时刻，ISO 字符串、未发生为 `null`；`dispatchAuthorizedAt` 与 `stalledAt` **同刻**落盘，仅为 Q23-A「授权时刻」的语义命名，非独立测量值) |
| `loop_check`                           | 每次 loop_check 调用                                            | action (advance/retry/halt), loopCount, summary                    |
| `review_auto_route_fix`                | review 声明 `reviewConclusion: "fail"` 自动路由至 fix           | stage, toStage, confirmRejections, reason                          |
| `review_declaration_missing`           | review settle 未声明 reviewConclusion，退回 verify + confirm 门 | stage, reason                                                      |
| `review_conclusion_ignored`            | 非 review 阶段传入 reviewConclusion 参数，被忽略                | stage, reviewConclusion                                            |
| `review_auto_route_overflow_terminate` | review fail 声明连续超限触发终止                                | stage, confirmRejections                                           |
| `confirm_rejected`                     | confirm 门人工拒绝（plan/review）                               | stage, toStage, confirmRejections                                  |
| `confirm_approved`                     | confirm 门人工批准                                              | stage, toStage                                                     |
| `confirm_pending`                      | confirm 门无 UI 可用（无 `ui.select`）而等待交互                | stage, reason                                                      |
| `confirm_gate_dismissed`               | confirm 门被真实用户 Esc 取消（elapsedMs ≥ 1500）               | stage, mode, action, elapsedMs, reaskCount, source                 |
| `confirm_gate_dismiss_interrupted`     | confirm 门 <1500ms 被连带取消（collateral suspect）             | stage, mode, action, elapsedMs, reaskCount, source                 |
| `confirm_defer_to_stage_advance`       | pipeline_verify 对 confirm 非 auto 阶段返回 pending             | stage, confirmMode                                                 |

**通用字段**：所有 `writeStageAudit` 事件自动携带 `pipelineId`、`stage`、`sequence`（沿 nextStage 链到 completed）、`loopCount`、`maxLoops`。

**Phase 0-4 / 179 新增审计事件**（G2~G9 修复引入）：

| 事件                                    | 触发时机                                                                                                  | 关键字段                                              |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `agent_settled_bare_turn_matched`       | settle gate 以「裸文本（无 @ 前缀）+ 绑定需求文档路径」判定为 pipeline turn                               | stage, messagePreview                                 |
| `subagents_mention_model_detected`      | session_start / pipeline-init 只读探测到 `.pi/subagents.json` `agentMentions:"model"`                     | projectRoot                                           |
| `stage_spawn_deferred`                  | 同名 agent 在另一 stage 仍 live，新 spawn 挂起等待其 settle                                               | stage, agentName, oldChildId, evidenceStage           |
| `pending_spawn_wait_timeout`            | 挂起等待超过 `spawnWaitTimeoutMs`，转人工（不消耗重试次数）                                               | stage, agentName, waitedMs, oldChildId, evidenceStage |
| `chain_terminal_wake`                   | 自动推进链到达终态（completed / 无下一 stage），向 owner 注入链摘要                                       | fromStage, terminalStage, stageVisitOrder             |
| `chain_terminal_wake_skipped`           | 链未真正终止（有未消费 pendingSpawns / pi 不可用）而跳过唤醒                                              | fromStage, reason                                     |
| `chain_terminal_wake_failed`            | 链尾唤醒 `sendUserMessage` 抛错（warn 级别）                                                              | fromStage, error                                      |
| `confirm_gate_deferred`                 | 确认弹窗因存在顶层子代理 live 而后置                                                                      | stage, reason                                         |
| `confirm_gate_defer_timeout`            | 后置等待超过 `spawnWaitTimeoutMs`，照常弹窗 + hint                                                        | stage, waitedMs                                       |
| `confirm_gate_defer_repeat`             | 同一后置窗口内再次 defer（节流审计，不 notify）                                                           | stage, waitedMs, source                               |
| `confirm_gate_suppressed_child` | child/subagent 会话触达真实确认门：抑制 child 弹窗，记为待处理并由 owner 代表确认门（`owner 承接`）；child 自身不弹窗、不记账 | pipelineId, stage, source, sessionFile, deferredAt |
| `confirm_gate_owner_reprompt`           | owner 非 pipeline 轮重呈现 child 抑制的确认门（177/180 账务）                                              | pipelineId, stage, action, toStage, reask, deferred, source |
| `confirm_gate_owner_reprompt_skipped`   | 重呈现被拒：`child` / `not_bound` / `predicate_mismatch` / `reask_exhausted`                               | pipelineId, stage, reason                             |
| `confirm_gate_owner_reprompt_error`     | 重呈现抛错（fail-open，warn）                                                                             | pipelineId, stage, error                              |
| `confirm_gate_escalation_armed`         | child 抑制后一次性 arm 唤醒凭证并广播 `confirm_gate_pending`                                               | pipelineId, stage, visitOrder                         |
| `owner_wake_escalation`                 | **218 语义变更**：升级唤醒**直投成功**（owner-delivery 注册表解析 owner 句柄，`deliverOwnerWakeOnce` 去重后投递；不再是「广播被收到」）。去重粒度 = owner turn（`pipelineId:stage:ownerTurnSeq`），同 turn 重复唤醒记 `owner_wake_deduped`。确认门 211 通道保持 `sendFollowUp` 不变 | pipelineId, stage, reason, at                         |
| `owner_wake_escalation_skipped`         | 升级事件被拒（`child_session`/`no_meta`/`predicate_mismatch`/`delivery_failed`）                           | reason, pipelineId, stage                             |
| `owner_wake_escalation_failed`          | 唤醒 `sendUserMessage` 投递失败（warn，伴随一次 `ui.notify` 指引 `/pipeline-resume`）                       | pipelineId, stage, error                              |
| `out_of_stage_spawn_allowed_review_fix` | review→fix 合法人工推进放行（3e 唯一例外路径）                                                            | stage, tool, subagentType, targetStage                |
| `out_of_stage_spawn_blocked`            | 当前 stage 直接 spawn 其他 stage 执行体，被拦截并给路由提示                                               | stage, tool, subagentType, targetStage                |
| `pipeline_resume_deferred`              | `/pipeline-resume` 因同名 agent 在另一 stage 仍 live 而挂起（等待旧子 settle 后自动出队）                 | stage, requirementDoc, reason                         |
| `pipeline_handoff_deferred`             | handoff 工具因同名 agent 在另一 stage 仍 live 而挂起（等待旧子 settle 后自动出队）                        | stage, reason                                         |
| `duplicate_spawn_suspect`               | 带外 spawn（`spawnTrigger=manual_or_external`）且当前 stage 已有 probe-live 的 spawn 记录（仅提示不阻断） | stage, existingAgentId, joiningSessionFile            |

**Phase 0-6 / 182 新增审计事件**（5 项缺陷修复引入）：

| 事件                                               | 触发时机                                                                                 | 关键字段                             |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------ |
| `advance_deferred_stage_agent_live`                | owner settle 触发 auto-advance 前检测到 stage executor 仍 live（事件台账证据，218 起 basis 仅 probe_live/reserved） | stage, expectedAgent, basis, agentId |
| `stage_advance_failed.reason=fix_terminal_blocked` | fix 阶段尝试直接推进至 completed/awaiting_human，被硬守卫拦截                            | fromStage, target                    |
| `spawn_suppressed.basis=probe_live`                 | 模型 spawn 调用被抑制，因事件台账中同名 agent 探活为 live（218：name-probe 已下线，同 stage 证据只来自台账）  | stage, agentId, evidenceStage        |
| `on_stage_changed_error`                           | choose_stage 善后回调（dispatch 执行体）抛错（fail-open，不影响 choose_stage 结果）      | stage, error                         |
| `pipeline_resume_dispatch_skipped`                 | dispatchAfterResume 因台账探活命中而跳过 spawn（避免同名双开；218 reason=ledger_live）    | stage, agentId, reason               |

**Phase 0-2 / 183 新增审计事件**（`<available_skills>` 重复块去重引入）：

| 事件                          | 触发时机                                                         | 关键字段                                                                 |
| ----------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `prompt_skills_dedup`         | 拦截时刻检测到一致重复 `<available_skills>` 块并完成切除（info） | stage, pipelineId, removed_pairs, removed_bytes, hash_before, hash_after |
| `prompt_skills_dedup_skipped` | 内容不一致或结构异常时的 fail-open 跳过记录（warn）              | stage, pipelineId, reason (mismatch/malformed)                           |

**218 新增审计事件**（事故 20261028 修复；spawn 台账 / 写审批 / 升级投递 / 解冻派发）：

*台账三源（Phase 0）*：

| 事件                                 | 触发时机                                                                                       | 关键字段                                           |
| ------------------------------------ | ---------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `spawn_ledger_event_written`         | `subagents:started` 事件为台账补写/刷新同 stage 条目（`source="event"` 为唯一 live 证据源）     | stage, agentId, agentName, source, kind, refreshed |
| `spawn_ledger_cleared`               | 终端生命周期事件清账（settle/error/aborted/stopped），live 证据不越过执行器存活期                | stage, agentId                                     |
| `spawn_ledger_reconciled`            | owner hook 桥的 TTL/重启对账扫描（probe live→keep，settled→clear，unknown→TTL）                 | kept, cleared, total                               |
| `spawn_type_fallback_detected`       | started 事件的 agentName 与台账记录不一致（仅观察，不迁移条目）                                  | stage, agentId, agentName, ledgerAgentName, kind   |
| `spawn_queued_blocked`               | 模型 spawn 被 3f 接管门禁挂起（同名执行器仍 live，入队 `pendingSpawns`）                         | stage, tool, subagentType, requestedAt             |
| `spawn_queue_authorization_consumed` | 解冻/出队获得单次派发授权后消费队列条目（授权位一次性，消费即清）                                | stage, subagentType, stalledAt                     |
| `pending_spawn_authorized_consumed`  | 插件消费路径发现该条目已被授权手动派发（Q23-A 防双开）：清账且不重复派发孪生 executor             | stage, agentName, stalledAt, consumedAt            |
| `pending_spawn_wake_delivered`       | 入队即唤醒 owner（owner-turn 去重后的直投成功）                                                  | stage, delivered, via, deduped                     |
| `pending_spawn_wake_unavailable`     | 入队唤醒不可用（hook 未注册/owner 不可解析）——fail-open 不阻断入队                               | stage, delivered, via, deduped                     |
| `owner_wake_deduped`                 | 同一 owner turn（`pipelineId:stage:ownerTurnSeq`）内重复唤醒被去重，零二次投递                    | stage, reason                                      |

*越界写三态与写审批（Phase 2）*：

| 事件                             | 触发时机                                                                          | 关键字段                           |
| -------------------------------- | --------------------------------------------------------------------------------- | ---------------------------------- |
| `whitelist_miss_allowed`         | `whitelistMiss="allow"` 或菜单 Allow 放行的越界写（每 stage+类别 60s 节流）              | stage, pathClass, targets          |
| `whitelist_miss_no_ui_fallback`  | 无可用菜单时，需人工决策的批次（`ask` 越界写 / `allow` 含 protected 混合）退化为可见 deny（warn） | stage, targets, classes            |
| `whitelist_miss_denial_overflow` | 同阶段连续 Deny 达上限 → 升级冻结（`violation_overflow` 菜单）                     | stage, classes                     |
| `write_approval_queued`          | 越界写进入 owner 审批队列（child 会话或 settle 前排队；批量目标 `… +N` 折叠）        | stage, fingerprint, count, targets |
| `write_approval_approved`        | owner 菜单批准（会话级授权写入 `sessionAllowedWritePaths`）                             | stage, count, targets              |
| `write_approval_denied`          | owner 菜单**明确 Deny**（仅 `"Deny (block)"`；计入连续 Deny 熔断）                | stage, count, targets, fingerprints, classes |
| `write_approval_dismissed`       | 审批菜单被取消（Esc / 流式自动 dismiss / select 抛错 / 未知选项）：条目**保留队列**、不计数、不冻结（warn；select 抛错为 error） | stage, count, targets, fingerprints, reason, error? |
| `pipeline_write_ask`             | 越界写一次性合并菜单（出根 file-arg 的审计由 `pipeline_command_ask` 改记本事件）     | stage, action, count, categories, paths |
| `pipeline_write_ask_denied`      | 菜单选择 Deny（含默认项）                                                           | stage, count, paths                |
| `pipeline_write_ask_select_error` | owner 直弹合并菜单的 `ui.select` 抛错（error 级；按 noUi→dismissed 处理：block、不计数、不冻结） | stage, count, error               |
| `owner_approval_consume_error`   | settle 消费审批抛错（warn，fail-open 不吞冻结菜单）                                 | stage, error                       |

*冻结升级与解冻派发（Phase 3）*：

| 事件                                    | 触发时机                                                                                     | 关键字段              |
| --------------------------------------- | -------------------------------------------------------------------------------------------- | --------------------- |
| `menu_escalation_selfheal`              | owner hook 桥自愈：`menuEscalationPending` 持续为真 + blocked → 每个 owner turn 重投一次（`agent_settled` 除外） | stage, delivered, reason |
| `decision_menu_deferred_for_approval`   | 冻结 settle 中 pending 审批优先占用交互槽（approved/denied 才消费；no_ui/dismissed/none 落回决策菜单）    | stage, kind, outcome  |
| `frozen_read_allowed`                   | `blocked`（未 aborted）期间 read/grep/glob/list 只读探针放行（每 pipeline+工具 60s 节流）       | stage, tool, flowState |
| `resume_dispatch_invoked`               | flow-state resume 分支派发 stage executor（三入口唯一派发点；owner 角色）                       | stage, source         |
| `resume_dispatch_skipped_live`          | 派发被同 stage live 证据抑制（菜单 resume 探活 / 命令层 skip-rollback-restart 兜底）             | stage, basis?         |
| `resume_dispatch_unavailable`           | 组合根未接线时 resume 成功但无派发通道（warn + 一次可见提示）                                    | stage, source, error? |

**pendingSpawns 条目新增字段**（⑥）：`stalledAt`（3f 挂起时刻）、`dispatchAuthorizedAt`（解冻授权时刻，与 `stalledAt` **同刻**写入——仅为 Q23-A「持久化授权时刻」的语义命名，非独立测量值）、`dispatchConsumedAt`（授权派发消费时刻）；旧条目缺省即「未 stall / 未授权 / 未消费」，行为不变。

**218 行为变更说明**（供复盘对照）：

1. `protect.whitelistMiss` 默认 `ask`：「只读阶段越界写」从硬阻断变为人工决策；需要旧行为请配置 `"deny"`（`deny` 模式的 violation 桶归属与 218 之前完全一致，均为 `read_only_path`）。
2. 出根 `file-arg`（bash rm/mv/cp 等目标在项目根外）的审计由 `pipeline_command_ask` 改为 `pipeline_write_ask` / `whitelist_miss_*` 家族。
3. 写审批菜单 Allow 后**不会**自动恢复执行器：需要再跑 `/pipeline-resume`（解冻派发已统一至 flow-state 单一入口）。
4. `owner_wake_escalation` 语义由「广播被收到」变为「**直投成功**」；去重粒度 = owner turn（`ownerTurnSeq`），同 turn 重复唤醒记 `owner_wake_deduped`。
5. `pendingSpawns` 条目新增 `stalledAt` / `dispatchAuthorizedAt` / `dispatchConsumedAt` 三个生命周期字段（见上）。
6. `pipeline-resume` 三处命令级派发（策略解冻 / 菜单 decided-resume / `--force-resume`）已全部移除，派发收敛到 `executeDecision("resume")` 的 flow-state 分支（见 `resume_dispatch_*`）。

**存量项目迁移提示**：`/pipeline-init` 不覆盖已有 `stage_executor_*` Scheduling 段。存量 `.pi/prompts/` 中的阶段提示词需**手动**把「## Stage Executor Scheduling」段落替换为「插件拥有派发」措辞（参考模板 `src/template/references/pipeline-stage-prompt.yml`），否则模型仍会尝试自行 @mention 派发。

**234 新增审计事件**（项目外临时目录 / 章节声明语法 / 完成闸假阴性引入）：

| 事件                            | 触发时机                                                                                                                                                    | 关键字段                                        |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------- |
| `scratch_write_allowed`         | 白名单模式阶段（只读阶段 + auto 作业）的 write/edit 命中允许外根**严格子路径**并被放行（每 stage 60s 节流）                                                    | pipelineId, stage, path, root                     |
| `scratch_destructive_allowed`   | 白名单模式阶段 bash `rm`/`mv` 的目标命中允许外根严格子路径并被放行（每 stage 60s 节流；`chmod`/`chown`/根本身/glob 恒不写此事件）                              | pipelineId, stage, path, root                     |
| `scratch_roots_replaced`        | `protect.allowOutsideRoot` 非空（**替换**了 OS 临时默认根）时的**启动期一次性**审计 + 同时发一条一次性通知（60s 进程内节流）；`source:"default"` 时**不写不提示** | roots, droppedDefaults (os.tmpdir,/tmp,/private/tmp), source=config |
| `scratch_root_config_invalid`   | LIVE 配置解析出的允许根非法（非绝对 / 含 glob 元字符 / 无法 canonicalize），运行期安全解析失败（warn；节流一次性，不 crash 工具调用）                          | reason, source=config                             |
| `design_review_update_feedback` | UPDATE 收据格式缺陷触发域纠正反馈渲染（verify-advance 注入；与 `report/plan_doc/git_delivery_feedback` 同族）                                                  | pipelineId, stage, method, receiptDoc, defectCount, defects(截断 500) |
| `completion_gate_deferred`      | child 子会话判 `completion_gate_unsatisfied` 时不写 hard-stop marker，只转交评估权（8b-B；owner 在其 settle 重跑闸门）                                        | pipelineId, stage, reason, result=deferred_to_owner |
| `auto_stop_pending_obsolete`    | owner 消费过期 marker：管线已 `completed`（result=completed）或同 reason 闸门复评通过（result=gate_satisfied）——否定结论被证据落地追认过期的显式丢弃（8a-A） | pipelineId, reason, result                        |


**Agent 速查表**：

| Agent                       | 阶段         | 文件名                                    | 职责                     |
| --------------------------- | ------------ | ----------------------------------------- | ------------------------ |
| `feat-design-plan-agent`    | clarify/plan | `.pi/agents/feat-design-plan-agent.md`    | 方案设计与规划           |
| `develop-agent`             | develop      | `.pi/agents/develop-agent.md`             | 功能开发                 |
| `code-review-agent`         | review       | `.pi/agents/code-review-agent.md`         | 代码审查                 |
| `code-review-withfix-agent` | fix          | `.pi/agents/code-review-withfix-agent.md` | 修复 Blocker/High/Medium |

**会话生命周期事件**

| 事件    | 行为                                  |
| ------- | ------------------------------------- |
| startup | 仅 running 僵尸 → stale_startup abort |
| reload  | frozen → 重放菜单                     |
| quit    | aborted + user_quit → dormant         |
| fork    | 新流（不继承父流）                    |
| resume  | 恢复模型 + frozen notify              |
| new     | dormant（不建流）                     |

**子会话 JOIN 的证据标记**（`session_join_parent` 审计）：

| 证据 | 审计取值 | 含义 |
| --- | --- | --- |
| 运行时父子关系 | `via=parent_session` | 强证据：由会话注册表给出，手写消息无法伪造；命中即停 |
| 首条消息的流水线标记 | `via=first_message` | 弱证据：格式合法且父流水线元数据可读才采纳；能挡住无标记的误触发，但不能识别手写标记 |
| 无任何证据 | `reason=no_evidence` | 保持 dormant（不代建流水线） |


**自动任务事件**

| 事件 | 是否受 `audit.autoDecisions` 控制 |
|---|---|
| `pipeline_auto_decision` | **是**（`false` → 不写） |
| `pipeline_auto_start` / `pipeline_auto_job_overlay` / `pipeline_auto_overlay_replay` / `pipeline_auto_overlay_restore` / `pipeline_auto_overlay_kept` / `pipeline_auto_cleanup` / `pipeline_auto_stop` / `pipeline_auto_chain` / `pipeline_auto_continuity` / `pipeline_auto_meta_seeded` / `pipeline_auto_meta_seed_rejected` / `pipeline_auto_lock` / `whitelist_allow_exempt` | 否（**恒写**，生命周期与安全相关） |
| `pipeline_auto_start_stage_rejected`（`missing` 取值：`requirement` / `clarify-confirmation` / `plan` / `plan-confirmed` / `commit` / `review-verdict`） | 否 |
| `pipeline_auto_already_running`（224：running 守卫拒绝启动；固定含 `jobId`/`doc`/`stage`/`mode`，`mode` 为证据分类 `running`/`stalled`） | 否 |
| `pipeline_auto_start_stage_unexecutable`（224：agent 映射/派发通道缺失、会话 meta 不可读或最终派发结果证实无人执行。`reason` 取 `no_agent`/`no_channel`/`no_meta`：前两者为起跑前失败，**文档失败**；`no_meta` 为 fail-open，文档保持 `running`、仅写 1 条审计，靠 `/pipeline-resume` 恢复。后置失败另附 `outcome`） | 否 |

回环耗尽相关事件（不受 `audit.autoDecisions` 控制，安全/终态语义）：

| 事件 | 含义 |
|---|---|
| `loop_budget_exhausted` | 回环轮次/循环预算耗尽（`loop` / `round` / `maxRounds` / `reason`） |
| `no_progress_detected` | review/fix 连续 2 轮阻断数未下降且 `openIds` 未收缩 |
| `no_progress_loop_mismatch` | 台账的 loop 身份与当前阶段不一致（身份优先，不串用计数） |
| `degraded_pass_written` / `degraded_pass_duplicate` | 降级放行记录写入 / 幂等命中复用既有记录 |
| `degraded_pass_blocked_by_severity` | 目标 `completed` 但阻断数（Blocker+High）> 0 → 目标降级为 `awaiting_human` |
| `degraded_release_unbound` | 放行所需的 open 集/身份不可得 → fail-closed 拒绝放行 |
| `loop_exhausted_await_human` | `advance` 被解析为 await-human，冻结保持 |
| `loop_budget_reset` | `reset_loop_budget` 抬高上限并解除再入封禁 |
| `loop_reentry_blocked` | 已耗尽回环被再次派发 → 拒绝并冻结 |
| `exhaustion_target_loops_back` | 出口目标回指本回环入口 → 拒绝，冻结保持 |
| `review_pending_fail_released_by_advance` | `advance` 到终态时释放 `reviewPendingFail` |
| `fix_report_edit_violation` | fix 阶段越界改动 review 报告的受保护内容 |

### 5.3 恢复命令速查

**`/pipeline-resume` 使用边界**

- 仅解冻 blocked/awaiting_human
- 不唤醒 dormant（completed/aborted/无 meta）
- completed 唤醒需 `/pipeline-start`（D2）


| 你的处境 | 该做什么 |
| --- | --- |
| 冻结在某个阶段，想继续 | `/pipeline-resume` 选 Resume |
| 想换阶段继续 | `/pipeline-resume` → Choose stage… |
| 冻结在 fix，想进终态 | 先过 review（fix 不允许直跳终态） |
| 流水线已 completed，想再跑一轮 | `/pipeline-start <doc>` |
| 会话被杀掉后重开 | 直接 `/pipeline-resume`（或 auto 任务 `/pipeline-auto --next`） |
| clarify 卡住，需要补一次确认 | `@<clarify agent> <doc_path> full-und?` |

---

## 附录 A. 升级与迁移

升级到本版本时，按下面顺序处理；每一步都只涉及已初始化项目里的资产。

**提示词 yml 迁移**

已初始化项目升级到新版本后：

1. 重跑 `/pipeline-init 0` 复制新文件 `pipeline-stage-prompt.yml`
2. 旧文件 `prompt-injector.yml` 不再被读取，插件自动回退到内置默认提示词
3. 如用户自定义过旧 yml 内容，需手动将自定义内容迁移到新文件 `pipeline-stage-prompt.yml`
4. 新文件包含 25 个 key（5 stage + 5 stage_executor_{stage} + 3 stage_deliverable_{stage} + 5 verify_{stage} + 5 verify_extract_{stage} + 1 全局 verify_extract + 1 conflict_check_prompt）

**质量环拓扑迁移（review ⇄ fix）**

新版模板使用 7 阶段形态，质量环路径为 **review ⇄ fix**（review 拒绝→fix，fix 复验后回 review），由 review 确认门收敛到 completed：

```text
clarify → plan → develop → review ⇄ fix → review (loop) → completed (confirm approved)
```

老项目迁移步骤：

1. 确认 `pipeline_loop.json` 的 `review.nextStage` 为 `"completed"`（163 收敛：通过→completed；fail 由 `reviewConclusion` 声明自动路由至 fix）
2. 更新 `fix.nextStage` 从 `"completed"` 改为 `"review"`（修复后回 review 复验，完成由 review 确认门收敛）
3. （可选）更新 review `verify.md` 规则：`结论：通过` → `结论：(通过|不通过)`（163 规则放宽，verify 仅校验结论存在）
4. 重跑 `/pipeline-init 0` 刷新模板文件
5. 重跑 `/pipeline-init 1` 合并重建 verify.md（旧 bun 命令将被补入正确的项目命令）
6. （可选）启用 `llmExtract: true` 让 LLM 提取更贴合项目技术栈的 verify 规则
7. review 模型需按 SKILL 声明协议调用 `stage_advance({ reviewConclusion: "pass" | "fail" })` 声明结论


**agents / agentPath / SKILL frontmatter 迁移**

**agents 目录平铺迁移**

新版本将 agents 从子目录平铺到 `.pi/agents/*.md`（pi agent 可正确识别 subagent）。

**迁移步骤**（已初始化项目手动执行）：

```bash
# 移动 agent 文件到平铺目录
mv .pi/agents/clarify/feat-design-plan-agent.md .pi/agents/
mv .pi/agents/develop/develop-agent.md .pi/agents/
mv .pi/agents/review/code-review-agent.md .pi/agents/
mv .pi/agents/fix/code-review-withfix-agent.md .pi/agents/

# 删除空子目录
rmdir .pi/agents/clarify .pi/agents/develop .pi/agents/review .pi/agents/fix
```

**注意**：`/pipeline-init` 不会自动迁移已有的 agents 目录结构（避免覆盖用户自定义 agent）。新项目初始化天然使用平铺结构。

**agentPath 配置迁移**

`agentFile` 字段已重命名为 `agentPath`（可选字段，无默认回退）。`/pipeline-start` 启动时校验所有 5 个 active stage 均配置了 `agentPath`，缺失则阻止启动。

**迁移步骤**：在 `pipeline_loop.json` 中为每个 active stage 添加 `agentPath`：

```jsonc
{
  "stages": {
    "clarify": { "agentPath": ".pi/agents/feat-design-plan-agent.md", ... },
    "plan":    { "agentPath": ".pi/agents/feat-design-plan-agent.md", ... },
    "develop": { "agentPath": ".pi/agents/develop-agent.md", ... },
    "review":  { "agentPath": ".pi/agents/code-review-agent.md", ... },
    "fix":     { "agentPath": ".pi/agents/code-review-withfix-agent.md", ... }
  }
}
```

**stage SKILL frontmatter 同步**

新版本为 5 个 stage SKILL 模板（`design`/`plan`/`develop`/`review`/`fix`）的 frontmatter 新增 `disable-model-invocation: true`，使 pi 不再将这些 SKILL 列入 `<available_skills>` 元数据列表（详见 §7.9.1 设计取舍）。

**影响**：已初始化项目重跑 `/pipeline-init 0` 时，默认 skip 策略不覆盖 `.pi/skills/` 已有文件，因此不会自动同步此变更。

**迁移方式**（二选一）：

1. **强制覆盖**：运行 `/pipeline-init 0` 时选择 "Force overwrite"，全部模板（含 SKILL.md）将被覆盖为最新版本。
2. **手动补键**：为 `.pi/skills/{design,plan,develop,review,fix}/SKILL.md` 的 frontmatter 各补一行 `disable-model-invocation: true`（放在 `userInvocable: false` 之后、`---` 闭合行之前）。


**会话模型迁移：未 start = 不工作**

**"未 start = 不工作"**：Phase 2b 删除了自动建流（V1 废除）。新开会话不再有 clarify 状态，需显式 `/pipeline-start <doc>` 唤醒。

**🔴-1 残余风险**：dormant 下危险命令仅靠 pi SDK 权限层兜底。用户知情选择。回退单点：`DORMANT_KEEP_PROTECTION = true`（仅恢复保护链，静默面不回退）。

**配置生效方式**

配置修改后 `/reload` 即可生效（reload 重建扩展即重读配置，无需重启进程）。

**评审回环契约迁移**

1. **旧 `sop_CN.md` 需手动删除**：`/pipeline-init` 只 copy 不 delete，升级不会自动清理 `references/sop_CN.md`（该文件已从模板移除，不再维护）。建议直接 `rm .pi/references/sop_CN.md`，或重跑 `/pipeline-init 0` 后手动删除残留。
2. **新增契约文件**：`/pipeline-init 0` 会把 `references/review-loop-contract.md` 复制到 `.pi/references/`；跳过已存在文件的策略下需手动复制或强制覆盖。
3. **旧评审报告视为 legacy**：无 id / ledger 的历史报告不迁移，也不参与新的门计算；新一轮评审从 `DR-<new round>-1` / `CR-<new round>-1` 重新建账。门读取失败时按"契约非法"退回 1 次，第二次升级人工，不会静默放行。
4. **开发仓库的漂移提示属预期**：在插件自身的开发仓库中，`references/pipeline-stage-prompt.yml`、`references/clarify_template.md`、`guide.md` 由人工维护（`.pi` 是开发资产而非部署副本），`checkTemplateDrift` 报出这些文件的漂移是预期行为，不要据此重跑 `/pipeline-init`。`references/review-loop-contract.md` 未纳入漂移检查清单（三线同源身份由 parity 测试保证）。
