# pi-pipeline 使用指南

> **适用版本**：`@earendil-works/pi-pipeline@0.1.0`
> 本指南帮助你从零开始完成 pi-pipeline 插件的项目初始化、配置、启动和日常使用。

---

## 1. 安装插件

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

---

## 2. 运行 pipeline-init 初始化

安装插件后，使用 `/pipeline-init` 命令自动创建项目所需的目录结构和模板文件。

### 2.1 创建目录并复制模板

```text
/pipeline-init 0
```

该命令执行以下操作：

1. 在项目根目录创建 `.pi/` 目录
2. 复制模板文件到 `.pi/` 下对应子目录：
   - `.pi/agents/*.md` — 各阶段 agent 定义文件（平铺，无子目录）
   - `.pi/skills/{clarify,plan,develop,review,fix}/` — 各阶段 skill 指令文件
   - `.pi/references/` — 模板引用文件（SOP、反模式、pipeline-stage-prompt.yml 提示词配置、verify 规则等）
   - `.pi/domains/` — 业务域定义模板
3. 复制 `pipeline_loop.json` 到项目根目录
4. 复制 `guide.md` 到 `.pi/` 目录

**多次执行提示**：如果 `.pi/` 目录已存在模板文件，命令会弹出交互选项：

1. **强制覆盖** — 覆盖所有已存在文件（含 guide.md）
2. **跳过已存在文件** — 不覆盖已有文件（guide.md 例外，始终覆盖）
3. **重新执行 verify 生成** — 按跳过策略复制后追加执行 verify 生成
4. **cancel** — 中止操作

无 UI 模式（如 CI/CD）下默认走 skip 策略。

### 2.2 生成 verify.md 文件

```text
/pipeline-init 1
```

该命令根据 `pipeline_loop.json` 中各阶段配置的 `skillPath` 字段，解析 `.pi/skills/` 下对应的 SKILL.md 文件，提取 `**必须**`/`**Must**` 交付项标记，自动生成 `.pi/references/{stage}_spec/verify.md` 验证规则文件。

**前置条件**：需先执行 `/pipeline-init 0` 创建目录结构。如果 `.pi/skills` 目录不存在，命令会跳过并提示先执行 dir 步骤。

### 2.3 检查模板预留项 + 冲突检测

```text
/pipeline-init 2
```

规则扫描 `.pi/skills/*/SKILL.md` 和 `.pi/agents/*.md` 中的 `Template-TODO` 预留标识。命中即视为模板未修改，逐文件列出 `file:line:marker` 清单。

- **全部清除**：写状态文件 `{auditDir}/template-residue-check.json`（`{passed, checkedAt, fingerprint}`），后续 `/pipeline-start` 通过指纹短路免检。
- **存在残留**：清除状态文件；`/pipeline-start` 将在启动时阻塞并要求二选（重新检查 / 取消启动）。

同时执行模型冲突/重叠检测（`init.conflictCheck` 配置控制）：检查 SKILL 内容与插件注入段是否冲突，三选一（auto-optimize / manual-optimize / skip）。LLM 不可用时降级跳过并提示。

### 2.4 不传参数（全部执行）

```text
/pipeline-init
```

先执行 dir 复制，再执行 verify 生成。

---

## 3. 配置 pipeline_loop.json

初始化后，项目根目录会生成 `pipeline_loop.json` 模板。根据项目需求调整配置：

```json
{
  "llmExtract": true,
  "output": { "pipelineStage": true },
  "stages": {
    "clarify":    { "agentPath": ".pi/agents/feat-design-plan-agent.md",
                    "skillPath": "design/SKILL.md", "nextStage": "plan",
                    "verify": { "require": true, "completionMarker": ["## 模型确认", "## Model Confirmation"] } },
    "plan":       { "agentPath": ".pi/agents/feat-design-plan-agent.md",
                    "skillPath": "plan/SKILL.md", "nextStage": "develop",
                    "verify": { "require": true } },
    "design-review": { "agentPath": ".pi/agents/design-review-agent.md",
                    "skillPath": "design-review/SKILL.md", "nextStage": "develop",
                    "verify": { "require": true },
                    "allowedWritePaths": ["docs/"] },
    "develop":    { "agentPath": ".pi/agents/develop-agent.md",
                    "skillPath": "develop/SKILL.md", "nextStage": "review",
                    "verify": { "require": true, "selfVerifySkip": true } },
    "review":     { "agentPath": ".pi/agents/code-review-agent.md",
                    "skillPath": "review/SKILL.md", "nextStage": "completed" },
    "fix":        { "agentPath": ".pi/agents/code-review-withfix-agent.md",
                    "skillPath": "fix/SKILL.md", "nextStage": "completed",
                    "verify": { "require": true, "selfVerifySkip": true } },
    "awaiting_human": { "nextStage": null },
    "completed":  { "nextStage": null }
  }
}
```

**关键字段说明**：

- `stages.{stage}.agentPath`：**必配**，agent 定义文件路径（相对于 projectRoot）。`/pipeline-start` 启动时校验所有 active stage 均已配置，缺失则阻止启动
- `stages.{stage}.require`：设为 `false` 则该阶段使用默认空配置（相当于从流水线中移除）
- `stages.{stage}.nextStage`：下一阶段名称，`null` 为终端
- `stages.{stage}.verify.require`：是否启用 hook 自动验证（agent_settled 后执行）
- `stages.{stage}.verify.completionMarker`：交互式阶段完成标记（**字符串或别名数组**）。配置后 agent_settled 在 hook 验证前预检其中一个标记是否已落盘到需求文档；未落盘则跳过验证、不推进、不计 verifyAttempts（防冻结）。数组首项是注入提示用的 **primary**；**空数组等价于未配置**（不预检），job 配置的 `modelConfirm` 别名只追加接受别名/primary，**不会**单独开启预检
- `stages.{stage}.verify.selfVerifySkip`：当模型已在本 stage 工具调用中成功执行过相同 requiredCommand 时跳过重执行（仅 audit），write/edit 文件变更后失效；默认 false（develop/fix 建议开启）
- `llmExtract`：是否启用 LLM 辅助提取交付项（推荐 true，结合技术栈检测生成项目相关命令）
- `maxLoops`：单阶段最大测试失败重试次数（默认 3）
- `maxLoopCycles`：返工轮次上限（默认 5）。计数按 `classifyVisitEdge` 判据：返工回退/回环入口边计数，前进边与首访不计数，review↔fix 一次往返恰耗 1。执行器连续失败预算另列（`DEFAULT_EXECUTOR_FAILURE_BUDGET`，与返工预算解耦，勿混淆）。区别于 `maxLoops`（单阶段测试失败重试）与 `maxVerifyAttempts`（verify 重试上限）
- `output.pipelineStage`：是否在 TUI 状态栏显示阶段转换（默认 true）。状态栏格式：`[ {pipelineId} • {stage} -> {nextStage} ]`（nextStage 置灰；completed 无箭头；无 meta 时回退 `Pipeline → {stage}`）
- `protect`：文件保护配置（详见 3.2 节）
  - `gitignore`：是否解析 `.gitignore` 动态保护（默认 true）
  - `gitignoreModify`：**235 新增** gitignore 是否参与**修改保护**（`"protect"`（默认）| `"allow"`）。`"allow"` 时 gitignored 路径对 `write`/`edit`/`bash` 三条链可写可删；**`git add`/`commit` 拦截不受影响**（该链永不读取此键）。与 `allow` 的区别：`allow` 是**按路径**豁免，`gitignoreModify` 是**整层**开关
  - `paths`：追加硬编码保护路径（与内置 `.pi/`、`AGENTS.md`、`.git/` 合并）
  - `allow`：仅放开 gitignore 动态保护的**编辑**权限（git add/commit 仍拦截）
  - `gitModify`：全局 git 写操作策略（`"allow"` | `"block"`）。控制 git 原生写子命令（add/commit/merge 等）在各阶段是否允许。三级解析链：`stages.{stage}.protect.gitModify > protect.gitModify > 内置矩阵默认`。内置矩阵：clarify/plan/review/completed/awaiting_human = `"block"`；develop/fix = `"allow"`。危险子命令（filter-branch、reset --hard、push --force 等）恒拒，不受此配置影响
  - `stages.{stage}.protect.gitModify`：阶段级覆盖（仅 `gitModify` 子字段生效，其他 ProtectConfig 子字段在阶段级无效）
  - `whitelistMiss`：**218 新增**越界写三态处置（`"ask"`（默认）| `"deny"` | `"allow"`；字符串简写或 `{ mode, stages }` 对象形式，四级解析链详见 3.3.1）
- `guard`：Stage 级策略工具拦截配置（Phase 2 / 170，默认关），配置在 `stages.{stage}.guard` 下（非顶层）
  - `blockedTools`：可选，字符串数组。当 `stages.{stage}.guard.blockedTools` 包含当前工具名时，直接 block（不计入 violations）。默认空数组 `[]`（不拦截任何工具）
  - 典型用法：`"blockedTools": ["ask_user_question"]` 在 clarify 阶段硬拦交互式工具，强制模型通过需求文档收集答复

### 3.1 全配置版示例

以下是包含所有可用字段的完整配置示例（含逐字段注释）：

```jsonc
{
  // ── 顶层字段 ──
  "maxLoops": 3,                    // 单阶段最大测试失败重试次数
  "maxLoopCycles": 5,               // 返工轮次上限（review↔fix 一次往返耗 1；classifyVisitEdge 判据：回退/回环边计数，前进/首访不计数）；执行器连续失败预算另列 DEFAULT_EXECUTOR_FAILURE_BUDGET，与返工预算解耦
  "llmExtract": true,               // 启用 LLM 辅助提取交付项（推荐开启，结合技术栈检测）
   "auditDir": ".pi/audit",          // 审计日志目录（子结构：{pipelineId}/log/ 存审计日志，system/log/ 存无归属事件，{pipelineId}/step-{n}/loop-{n}/ 存 diff 归档）
   "piWorkDir": ".pi",                // 插件资产目录（相对 projectRoot，默认 ".pi"）：所有 ".pi/" 前缀配置值在此解析期重写为该目录；例外：配置锚点 `.pi/pipeline_loop.json` 不受其影响。约束：非空字符串、相对路径、禁止 ".." 段；非法值告警并回落 ".pi"。修改后需重跑 /pipeline-init 并重启 pi 生效
   "domainDir": ".pi/domains",       // 业务域定义目录（三态查找链：项目级 domainDir → home ~/.pi/domains → 跳过）；支持 "~" 前缀（展开为 homedir）与绝对路径
  "output": {
    "pipelineStage": true            // 是否在 TUI 状态栏显示当前阶段（默认 true）
  },
  "protect": {
    "gitignore": true,               // 默认 true：解析 .gitignore 动态保护
    "paths": ["dist/"],              // 追加硬编码保护（与内置 .pi/、AGENTS.md、.git/ 合并）
    "allow": ["docs/design/", "src/template/"],  // 仅放开编辑；git add/commit 仍拦截
    "gitModify": "allow",            // 全局 git 写策略（三级链第 2 级；矩阵默认：develop/fix=allow, 其余=block）
    "whitelistMiss": {
      "mode": "ask",                 // 越界写统一三态（缺省即 ask；字符串简写 `"whitelistMiss": "deny"` 等价）
      "stages": { "review": "deny" } // 表项覆盖全局 mode
    },
  },
  "spawnWaitTimeoutMs": 120000,         // 子代理等待超时（默认 120000ms）：同名子未 settle 时新阶段 spawn 与确认弹窗后置的安全网；非法值告警并回落默认
  // ── 阶段配置 ──
  "stages": {
    "clarify": {
      "agentPath": ".pi/agents/feat-design-plan-agent.md",  // 必配：agent 定义文件路径
      "skillPath": "design/SKILL.md",  // skill 文件路径（相对于 .pi/skills/）
      "nextStage": "plan",
      "allowedWritePaths": ["**"],  // 235 D5 默认：全量写（项目内除代码目录外放行）
      "allowedReadOnlyPaths": ["src/", "scripts/"],  // 代码目录禁写默认
      "guard": {
        "blockedTools": []              // Stage 级策略工具拦截（可选，默认空数组）
      },
      "verify": {
        "require": true,               // 启用 hook 自动验证
        "verifyFile": "verify.md",     // 验证文件名（默认 verify.md）
        "completionMarker": ["## 模型确认", "## Model Confirmation"]  // 完成标记（字符串或别名数组；空数组=不预检）
        // mode 默认 "hook"（agent_settled 触发）
      }
    },
    "plan": {
      "agentPath": ".pi/agents/feat-design-plan-agent.md",
      "skillPath": "plan/SKILL.md",
      "nextStage": "develop",
      "allowedWritePaths": ["**"],  // 235 D5 默认
      "allowedReadOnlyPaths": ["src/", "scripts/"],
      "verify": { "require": true }
    },
    "design-review": {
      "agentPath": ".pi/agents/design-review-agent.md",
      "skillPath": "design-review/SKILL.md",
      "nextStage": "develop",
      "allowedWritePaths": ["**"],  // 235 D5 默认
      "allowedReadOnlyPaths": ["src/", "scripts/"],
      "verify": { "require": true }
    },
     "develop": {
       "agentPath": ".pi/agents/develop-agent.md",
       "skillPath": "develop/SKILL.md",
       "nextStage": "review",
       "allowedWritePaths": ["**"],     // 默认：全放开
       "verify": { "require": true, "selfVerifySkip": true }
     },
      "review": {
        "agentPath": ".pi/agents/code-review-agent.md",
        "skillPath": "review/SKILL.md",
        "nextStage": "completed",        // review 通过→completed（fail 由 reviewConclusion 声明自动路由至 fix）
        "allowedWritePaths": ["**"],     // 235 D5 默认
        "allowedReadOnlyPaths": ["src/", "scripts/"],
        // review 默认启用 verify：`结论：(通过|不通过)` 校验结论存在（review_spec/verify.md）
        "verify": { "require": true },
      },
      "fix": {
        "agentPath": ".pi/agents/code-review-withfix-agent.md",
        "skillPath": "fix/SKILL.md",
        "nextStage": "review",            // fix 复验后回 review 复验（由 review 确认门收敛到 completed）
        "allowedWritePaths": ["**"],
        "verify": { "require": true, "selfVerifySkip": true }
      },
    "awaiting_human": { "nextStage": null },
    "completed":  { "nextStage": null }
  }
}
```

> **注意**：`skillPath` 字段决定 verify 生成时扫描哪个 skill 文件。clarify 阶段使用 `design/SKILL.md`（需求澄清与理解确认）。

### 3.2 保护文件（protect）配置

插件提供三层文件保护机制，防止 Agent 在 develop/fix 阶段误修改关键文件：

**保护层级**（优先级从高到低）：

1. **硬编码保护**：`.pi/`、`AGENTS.md`、`.git/` — 始终受保护，无法通过 `allow` 放开
2. **动态保护**：解析项目 `.gitignore` 文件，匹配的路径受保护（支持嵌套 `.gitignore`、`**` 通配、`!` 取反）
3. **Allow 例外**：仅放开 gitignore 动态保护的**编辑**权限（如 `docs/design/`、`src/template/`）
   - ⚠️ `allow` **不放开** git add/commit 操作
   - ⚠️ `allow` **不影响**硬编码保护路径

**两个 235 新增开关**（细粒度键见 §3.2.2，机制见 §3.2.3）：

| 键 | 默认值 | 生效范围 | 子会话 |
| --- | --- | --- | --- |
| `protect.gitignoreModify` | `"protect"` | `write` / `edit` / `bash` 三条修改通道的 gitignore 层；`git add` / `git commit` **永不读取**该键（提交拦截与 `"allow"` 无关） | 无角色短路：对所有会话一致生效 |
| `protect.blockedWriteBreaker` | `"notify"` | 写域桶（`dynamic_write_scope` / `read_only_path`）满 `DEFAULT_MAX_VIOLATIONS`（3）之后的裁决；`git_policy` / `legacy` 两桶不受本键影响 | **恒 `notify`**：配置无法为 child 开启 `freeze`（见 §3.2.3、§16.2） |

**拦截反馈机制**：

- 拦截返回 `{ block: true, reason: "FORBIDDEN: ..." }`，reason 自动反馈给模型
- TUI 显示 `notify` 提示（门控 `output.pipelineStage`，默认开启）
- develop/fix 阶段的 Loop Status 动态展示 allow 列表与受保护路径（事前告知）

**Bash 命令特殊放行规则**：

- fd 重定向（`2>&1`、`1>&2`、`>&2` 等）不视为写目标，不会触发 FORBIDDEN
- `/dev/*` 设备路径（`> /dev/null`、`> /dev/stderr` 等）不视为写目标
- 重定向类目标（kind=redirect）位于项目外时放行（`/dev/*`、`/tmp/*`、绝对路径重定向均放行）
- 仍受 destructive-command 检查（`> /dev/sda` 等破坏性目标由 DESTRUCTIVE_COMMAND_PATTERNS 拦截）
- file-arg 类目标（rm/mv/cp/touch/tee）保护不变（项目外仍 block）

#### 3.2.1 protect.ask 三选一对话框

配置 `protect.ask: true` 时，Agent 尝试编辑受保护路径会弹出 3 选 1 对话框（而非直接拦截）：

1. **Follow plugin default rules (default)** → 按默认规则处理（block）
2. **Allow this edit only** → 仅允许本次编辑
3. **Allow edits for this session** → 本次 + 该路径在当前会话中免询问

**触发范围**：

- Agent 工具调用（write/edit/bash 修改）受保护路径时
- `/pipeline-init 1` 对**已存在** verify.md 的 merge 覆盖写入（详见 §9.4.2）
- **首次生成**的 verify.md 不弹窗（创建不弹窗、覆盖才确认）

**降级**：Esc / 无 UI → 按默认（block）处理。每次决策都审计为 `pipeline_protect_ask` 事件。

**拦截不中断流程**：

- 仅 block 当次工具调用并反馈 reason
- **不冻结 pipeline**、不计入 loop 失败计数
- 模型改道继续推进当前 stage

**运维指引**：

- 若 gitignore 中被保护的文件/目录需要模型编辑，将其加入 `allow`
- 例如：`"allow": ["docs/design/", "src/template/"]` 允许编辑设计文档和模板文件
- 但 git add/commit 仍会拦截这些路径（gitignore 中的路径本不应提交）

#### 3.2.2 protect 细粒度策略键（219 新增：destructiveCommand / protectedPathPolicy / whitelistAllow；234 新增：allowOutsideRoot；235 新增：blockedWriteBreaker）

`protect.ask` 是**全局兜底**开关；`destructiveCommand` / `protectedPathPolicy` 是**细粒度覆盖**，两级继承优先级如下：

```
优先级 1：protect.destructiveCommand / protect.protectedPathPolicy 的显式值
优先级 2：protect.ask（兜底）— true → "ask"；false / 缺省 → "deny"
优先级 3：硬边界（永不参与上述解析）：系统路径安全网、PROTECTED_PATHS、git policy。系统路径安全网的唯一例外：允许外根严格子路径上的 `rm`/`mv`（由 `protect.allowOutsideRoot` 定义，见下方条目），且**不**经由上述 `destructiveCommand` 解析
```

真值表：

| 场景 | `ask` | 新键 | 解析结果 |
|---|---|---|---|
| 存量默认 | 缺省 / false | 未配置 | `deny`（硬拦，逐字同改动前） |
| 存量弹窗用户 | **true** | 未配置 | `ask`（弹窗，逐字同改动前） |
| 显式收紧 | true | `"deny"` | `deny`（不弹窗，直接拦） |
| 显式放宽 | false | `"ask"` | `ask`（弹窗，仍非放行） |

- **`protect.destructiveCommand`**：危险命令三选一对话框的开关（继承式）。**不变量**（234 改写）：除允许外根严格子路径的 `rm`/`mv` 外不放松系统路径安全网（`rm/mv/chmod/chown` + 系统路径；定义见 §3.2.2 `allowOutsideRoot`）；永不参与 `gitModify:"block"` 的 fallback gate —— 越界目标与 git fallback **只认 `protect.ask`**，新键不接入。
- **`protect.protectedPathPolicy`**：硬编码/gitignore 保护写对话框的开关（继承式）。**不变量**：只治理项目内受保护路径（`isPathProtectedForModify` 通道）；项目外目标（stage 白名单越界）与 gitModify fallback 不在其治理范围内。
- **`protect.whitelistAllow`**：项目相对 glob 列表（如 `["docs/**", "src/*.ts"]`），**只豁免 `whitelist_miss` 分类**且在 deny 分类**之前**判定（`whitelistMiss:"deny"` 时依然生效），豁免命中写节流审计 `whitelist_allow_exempt`。**与 `allow` 不同**：`allow` 只豁免 gitignore 动态保护的编辑权限；`whitelistAllow` 豁免的是"未命中 stage 写白名单"这一分类本身。**永不豁免**：受保护路径（硬编码/gitignore）、git policy、项目外目标。项目外目标由 `protect.allowOutsideRoot` 的严格子路径单独治理（是**另一条**早期放行通道，不是 `whitelistAllow` 的豁免）。
- **`protect.allowOutsideRoot`**（234 新增）：**项目外**允许根的绝对路径列表。未设置/空数组 ⇒ 默认根 `{os.tmpdir() realpath, /tmp, /private/tmp}`；非空 ⇒ **替换**默认根（临时根不再隐含——替换发生时会写一次启动审计 `scratch_roots_replaced` 并发一条一次性通知）。语义：**只有严格子路径**可写（目标 ≠ 根且位于 `根/` 之下）；`chmod`/`chown` 在本通道治理域内（允许根的子路径 / 根本身 / glob 目标（`/tmp/*`））**恒拒**，其余项目外路径维持 234 前行为（不合成 file-arg target，带引号操作数同样进入判定）；`rm`/`mv` 在严格子路径上放行（破坏性判定在 `destructiveCommand` 解析**之前**由本通道处理）。归一化是 symlink-aware 的：解析后落在根外的链接目标一律拒绝；`/tmp/x/../..` 归一为 `/` 后按根外拒绝。**fail fast 口径**：配置项仅在三种情况启动报错 —— 非绝对路径、含 glob 元字符（`*` `?` `[` `{` `}`）、无法 canonicalize（如 ELOOP/EACCES）；**不要求**目录已存在、**不要求**是目录（临时目录稍后创建属正常）。
- **`protect.blockedWriteBreaker`**（235 D6/D7 新增）：**写域桶**（`dynamic_write_scope` / `read_only_path`）满 `DEFAULT_MAX_VIOLATIONS`（3）之后的裁决。`"notify"`（默认）= 继续计数（计数事实保留：审计仍写 `bucketCount`/`bucketLimit`），写一条**节流**审计 `protect_breaker_notify` + 一行可执行提示，**不冻结**、pipeline 维持 `running`；`"freeze"` = 恢复 235 之前的 `violation_overflow` 冻结 + 决策菜单。**不变量**：① **child 会话恒 `notify`** —— 配置不可开启（`resolveBreakerAction` 先判角色再读配置）；② `git_policy` / `legacy` 两个桶**不受本键影响**，第三次拒绝仍冻结；③ `bash_destructive` 维持既有的"永不冻结"（advisory-only，桶上限是 `DEFAULT_BASH_DESTRUCTIVE_PROMPT_MAX`）。**与 `confirmOverflow` 的关系**：两者治理的对象完全不同 —— `confirmOverflow` 管的是**确认门**（Confirm 拒绝次数 `maxConfirmRejections` 溢出）的行为，**不是** violation 桶；`blockedWriteBreaker` 只管 violation 桶满额后的冻结/通知。`/pipeline-auto` 的 `unattended`（默认 true）会把本键钉在 `"notify"`（无人可裁决决策菜单）。
- `audit.autoDecisions`：**只控制** `pipeline_auto_decision` 一个事件（受控白名单）；生命周期/安全类审计事件恒写。缺省 `true`。

#### 3.2.3 保护反馈不中断（235）

本节是**配置视角**的摘要；机制细节（`resolveBreakerAction` 的单一判定点、逃逸与节流审计字段、`confirmOverflow` 的区分）以 §16.2 / §16.3 为准，此处不复述。

**写域桶 = `notify`**：`dynamic_write_scope`（design-review 写域拒绝）与 `read_only_path`（stage 只读 / 白名单拒绝）两个桶满 `DEFAULT_MAX_VIOLATIONS`（3）后**默认不冻结**——计数继续（审计仍写 `bucketCount`/`bucketLimit`），插件写一条节流审计 `protect_breaker_notify` + 一行可执行提示，pipeline 维持 `running`，模型改道即可纠偏。`protect.blockedWriteBreaker: "freeze"` 可显式恢复 235 之前的冻结。

**`violation_overflow` 仍保留给 `git_policy`**：`git_policy`（受保护阶段的 git 写命令）与 `legacy`（无 `guardSource` 的历史条目）两桶不受 `blockedWriteBreaker` 影响，第三次拒绝照旧冻结 + 决策菜单；`bash_destructive` 维持既有"永不冻结"（advisory-only，桶上限 `DEFAULT_BASH_DESTRUCTIVE_PROMPT_MAX`）。

**子会话恒 `notify`**：child 会话对这两个写域桶**永远** `notify`——`resolveBreakerAction` 先判角色再读配置，所以该键无法为 child 打开冻结（D7）。child 第三次命中后 `flowState` 仍为 `running`，每次调用照常拿到 `{block, reason}` 并可改道。

**拒绝文案的三段式**：写域拒绝的 `FORBIDDEN` 文案由同一渲染器（`formatWriteRefusal`）产出固定的三段结构，模型读到的就是 guard 实际执行的判据——

1. **首行 `summary`**：`FORBIDDEN: '<path>' ...` 说明拒绝事实与所在 stage / operation；
2. **`Allowed now:`**：当前**真实**可写域（`describeWriteScope`，与 guard 同源）。`scoped` 下它自身再分三段：① 写域「项目内除代码目录（`allowedReadOnlyPaths`）外放行」② 交付物身份（`deliverables (identity, not a whitelist)`）③ `paused(no-change)` 自愈窗口的下一步句（见 §3.4.2）；
3. **`Denied by <键名>: <命中项>` + 节流行 + `Next step:`**：命中来源（如 `allowedReadOnlyPaths`）、同桶重复次数提示（"change the target"——**不再**承诺熔断，因为写域桶已 `notify`）、以及一条可执行的下一步。

**`warnReadOnlyWriteIntersection` / 配置冲突的两条澄清（235 DR-3-2）**：

- 只读阶段的 `allowedWritePaths: ["**"]` + 非空 `allowedReadOnlyPaths: [...]` 是**设计内形态**（D5 的窄化由禁写集表达，不是冲突），**不再**产生 `readonly_write_intersection_warning`、也不写 `readOnlyIntersectionWarned`；只有"**窄**写白名单 ∧ 与读集重叠"才是真冲突（该分支的既有告警用例保持不变）。
- 配置冲突报告里的后果陈述已改为 **D6 事实**：写域桶 `notify`（pipeline 继续 `running`）、`git_policy` / `legacy` 仍触发 `violation_overflow` 冻结、显式 `protect.blockedWriteBreaker: "freeze"` 可恢复写域桶的冻结。报告**不会**再教人"删掉代码目录禁写集"来消警。

### 3.3 Stage 级写白名单（allowedWritePaths）

在 `protect` 全局保护之外，插件还支持 **per-stage 写白名单**，限定各阶段可写文件范围，形成"stage 白名单 + 全局黑名单"混合模型。

**配置位置**：`stages.{stage}.allowedWritePaths`

```jsonc
{
  "stages": {
    "plan": {
      // 235 D5 默认：全量写 + 代码目录禁写（不是 docs 白名单）
      "allowedWritePaths": ["**"],
      "allowedReadOnlyPaths": ["src/", "scripts/"]  // 默认代码目录，可整体替换
    },
    "develop": {
      "allowedWritePaths": ["**"]  // 默认值：全放开（项目外仍受 allowOutsideRoot 之外通道治理）
    }
  }
}
```

**默认值**（未显式配置时自动应用）：

- `clarify` / `plan` / `design-review` / `review`（235 D5）：`["**"]` 全量写 **减去** 代码目录禁写集 `allowedReadOnlyPaths: ["src/", "scripts/"]` — 项目内除代码目录外放行，项目外/临时目录按 `protect.allowOutsideRoot` 治理（DR-2-3）
- `develop` / `fix`：`["**"]` — 全放开，维持原有全局保护链

**语义规则**：

- `"**"`：全放开，本 stage 不做写限制（全局 protect 链照常生效）
- `[]`：完全禁写，本 stage 不允许任何写操作
- `["docs/", "src/"]`：目录前缀匹配，仅允许写这些目录下的文件
- 显式配置会**覆盖**默认值；未配置则落到 stage 类型默认值

**与全局 protect 的关系**：

- Stage 白名单命中 → **豁免**全局 gitignore 写保护（白名单即本 stage 授权）
- 硬编码保护路径（`.pi/`、`AGENTS.md`、`.git/`）**不可豁免**，即使白名单命中仍 block
- `git add` / `git commit` 仍走全局内容级保护，不受 stage 白名单影响
- 读通道（read 工具、只读 bash）不受白名单限制

#### 3.3.1 protect.whitelistMiss 越界写三态处置（218）

命中写白名单之外的路径时（如 clarify/plan/review 阶段写 `docs/` 以外、或只读交付阶段写源码），
由 `protect.whitelistMiss` 决定处置方式。

**三态表**：

| 模式 | 行为 | 审计 |
| --- | --- | --- |
| `"ask"`（默认） | 一次合并菜单询问（批量目标、`… +N` 折叠）；无 UI 时退化为 deny（fail-closed） | `pipeline_write_ask`、`pipeline_write_ask_denied`、`whitelist_miss_*` |
| `"deny"` | 立即拦截（与 218 之前 HEAD 行为逐字节一致，计入 `read_only_path` violation 桶） | `whitelist_miss_allowed` 不出现 |
| `"allow"` | 放行并留痕 | `whitelist_miss_allowed` |

**四级解析链**（优先级从高到低）：

1. `stages.{stage}.protect.whitelistMiss`（阶段块，单值）
2. `protect.whitelistMiss.stages.{stage}`（全局表中的阶段覆盖）
3. `protect.whitelistMiss.mode`（或字符串简写 `protect.whitelistMiss` 本身）
4. 缺省 `"ask"`（不可识别的形状也降级为 `"ask"`，绝不降级为 `"deny"`）

**no-UI 退化**：宿主无可用菜单（声明 `hasUI=false`，或声明与控件不一致、无可用 `ui.select`）时，凡需要人工决策的批次——`ask` 模式的越界写、以及 `allow` 模式含受保护路径的混合批次（受保护优先）——一律退化为**可见 `deny`**（fail-closed，计入 `read_only_path`，reason 携带出口提示），并记 `whitelist_miss_no_ui_fallback`（warn）。218 round-3 review #6：退化可见性与 `mode` 无关。

**安全边界**（白名单处置「只放松、不放行」）：

- 硬编码保护（`.pi/`、`AGENTS.md`、`.git/`）、gitignore 动态保护、git 策略、
  破坏性命令检查**均不受 `whitelistMiss` 影响**——这些层在自己的通道里先做决策；
- `allow` 仅放松「白名单未命中」这一层，**不放开**任何受保护路径；
- 连续 Deny 计数按阶段持久化（`meta.whitelistMissDenials`），超过阈值升级冻结并记
  `whitelist_miss_denial_overflow`；`rollback` / `restart` / `rewind_last_round` 清空计数，
  `resume` 不清空（同一决策周期内连续拒绝必须仍能升级）。

**旧行为迁移**：需要 218 之前「越界写=硬阻断」语义的项目，请显式配置
`"whitelistMiss": "deny"`（全局或按阶段）。

**clarify/plan/design-review/review 默认行为（235 D5）**：

- 写范围：项目内除代码目录（`allowedReadOnlyPaths`，默认 `["src/", "scripts/"]`，可整体替换）外的全部路径；项目外/临时目录按 `protect.allowOutsideRoot` 治理（允许根子路径放行并写 `scratch_*` 审计，其余按 `whitelistMiss` 三态）
- `docs/` 不再是默认白名单 — 它本来就是项目内非代码目录，天然可写
- Bash：仅允许只读 git 子命令（`git log`、`git status`、`git diff`、`git show`），`git add`/`git commit`/`git push` 因不匹配任何前缀天然被拒
- 可读取全项目（读不受限）
- review 启用 verify：`结论：(通过|不通过)` 由 verify.md 规则校验结论存在；结论由模型经 `stage_advance({ reviewConclusion: "fail" })` 声明后自动路由至 fix；未声明则退回 verify + confirm 门

**违规反馈**：

- 拦截返回 `{ block: true, reason: "FORBIDDEN: '<path>' not in allowed write paths for '<stage>' stage." }`
- Reason 自动包含目标路径与当前 stage，喂回模型可自解释
- 不冻结 pipeline、不计入 loop 失败计数（沿用全局保护语义）

---

### 3.4 Stage 级只读保护（allowedReadOnlyPaths）

`allowedReadOnlyPaths` 为 stage 配置**只读路径集**，确保关键文档在特定阶段不被修改。

**配置位置**：`stages.{stage}.allowedReadOnlyPaths`

```jsonc
{
  "stages": {
    "develop": {
      "allowedReadOnlyPaths": ["docs/design/*_Plan.md"]  // 默认值
    },
    "fix": {
      "allowedReadOnlyPaths": ["docs/design/*_Plan.md"]  // 默认值
    },
    "plan": {
      "allowedReadOnlyPaths": ["src/", "scripts/"]  // 235 D5 默认：代码目录禁写
    }
  }
}
```

#### 3.4.1 Read-only stages: configure your code directories（235 D5，DR-1-10）

只读四阶段（`clarify` / `plan` / `design-review` / `review`）的默认写域是
**"项目内除代码目录外放行"**，代码目录由 `allowedReadOnlyPaths` **唯一**表达。
以下片段可直接复制进工程 `pipeline_loop.json`（`scripts/` 之外还有其余代码目录的工程必须显式声明）：

```jsonc
// pipeline_loop.json — read-only stages deny CODE directories only.
"stages": {
  "plan":          { "allowedReadOnlyPaths": ["src/", "scripts/", "app/", "packages/"] },
  "design-review": { "allowedReadOnlyPaths": ["src/", "scripts/", "app/", "packages/"] },
  "review":        { "allowedReadOnlyPaths": ["src/", "scripts/", "app/", "packages/"] },
  "clarify":       { "allowedReadOnlyPaths": ["src/", "scripts/", "app/", "packages/"] }
}
```

**三条迁移说明**：

1. 默认集合是 `["src/", "scripts/"]`；其余代码目录（`app/`、`packages/`、`services/` 等）**默认仍可写**，必须由工程显式声明 — 漏配即该目录在只读阶段可写。
2. 显式配置**整体替换**默认（不是叠加）。
3. 迁移检查方法：在目标工程的只读阶段尝试 `write <code-dir>/__probe.ts`，应得到含 `allowedReadOnlyPaths` 的 `FORBIDDEN` 拒绝文案。

**项目外行为（DR-2-3）**：只读四阶段的项目外目标**仍由 `protect.allowOutsideRoot` 约束** — `allowedWritePaths: ["**"]` 只放开项目内，不放开项目外；`develop` / `fix` 保持既有"项目外不受该根限制"的行为不变。D5 不是全放开。

**设计意图**：

- **保护 plan 本体只读**：develop/fix 阶段可自由编写代码，但 plan 文档（`*_Plan.md`）在整个实现周期内不可修改，确保需求与设计的完整性
- **建议使用精确形态 `*_Plan.md`**：glob 中 `*` 匹配 `[^/]*`（不含路径分隔符），`*_Plan.md` 精确匹配 plan 文档本身，不会意外覆盖 commit 文档等衍生文件
- **`_Develop_Commit.md` 属框架契约交付物，已被判定层豁免**：develop/fix 阶段写入 `docs/design/{reqBase}_Develop_Commit.md`（201 命名 v2；历史 `*_plan_commit.md` 旧名同样豁免）时，判定层自动跳过只读拦截（审计事件 `readonly_exempt_applied`），无需手动配置白名单

**优先级**：只读优先于写白名单（F8 设计）——当路径同时命中 `allowedWritePaths` 和 `allowedReadOnlyPaths` 时，只读拦截生效（豁免路径除外）。

#### 3.4.2 design-review 写域（235）

design-review 的 update / review 子代理工作时，写权限由**一套规则**决定，而不是"可写文件清单"。四个输入，缺一不可：

| 输入 | 回答的问题 | 默认 |
| --- | --- | --- |
| 阶段只读语义（`phase` + `mode`） | "此刻有没有写权限"——`scoped` 有、`paused` 的决策锚窗口与 `blocked` 无（fail-closed） | 按 lifecycle 判定，不可配置 |
| 代码目录 `allowedReadOnlyPaths` | "项目内哪些目录恒定禁写"——命中即 `code_deny` | `["src/", "scripts/"]`（D5） |
| `protect.allowOutsideRoot` | "项目外的 scratch 文件写在哪"——只有允许根的**严格子路径**可写 | `{os.tmpdir() realpath, /tmp, /private/tmp}` |
| `protect.gitignoreModify` | "gitignored 路径能不能改"——不影响提交拦截 | `"protect"` |

**一条规则**：`scoped` 模式下，**项目内非代码目录**的任意路径可写；代码目录（`allowedReadOnlyPaths`）恒拒（`code_deny`）；项目外目标由 `protect.allowOutsideRoot` 另行治理，**不在 scoped 内 fail-closed**；gitignored 路径的修改权由 `protect.gitignoreModify` 决定（`git add`/`commit` 拦截不因此放开）。

**交付物身份：只判定、不拦截**。plan / review 报告 / update 回执三个路径是**身份（identity）**，不是白名单：提示词会以 `deliverables (identity, not a whitelist)` 渲染它们，验证层用它核对"改动是否落在该轮的交付物上"；但**写域判定不再以"是否等于交付物"为依据**——写入未列出的非代码目录路径不会因为"不是交付物"而被拦。反过来，交付物本身若落在保护面内（`preflightUpdateScope` 按 `plan` 阶段的 protect 链与只读集预检），派发前就会以 `update_scope_conflict` 拦下并明确报**交付物身份冲突**，而不是等执行体写到一半才发现。

**paused 的两个豁口**（其余 paused 一律 `readonly`、可写域为 `nothing`）：

1. **review 报告豁口**：非决策锚的 paused（`pauseReason` 不是 `decision-pending` / `new-decision`）且当前 operation 是 `review` 时，该轮的 `reportDoc` 保持可写——执行体要能把报告落盘。决策锚窗口**不**开（人要读的正是决策所哈希的内容）。
2. **`no-change` 的 update 豁口**（235 D2 自愈）：`phase === "paused"` ∧ operation 为 `update` ∧ `pauseReason === "no-change"` 时，写域**与 update 运行时完全相同**（plan + 该轮回执），并额外渲染一句"把修订 persist 下来，下一次 settle 会重新验证同一 operation"。`drift` / `update-invalid` / `executor-failed` / `unknown-dispatch` 等**不**开豁口——那些原因意味着循环读到的内容不可信，放宽会让修订掩盖真实故障。

**判定与证据的分工**：写域判定（上式）只回答"能不能写"；"评审期是否夹带了业务代码"由机械证据兜住（D10 三证据链：放行记账 + dispatch 期 git-status 基线 + 交付物绑定），命中即 update `invalid`。`scope_violation` 仍是硬失败，不受本小节的放宽影响。

### 3.5 候选文档目录（docs.stageDirs）

配置 `/pipeline-start` 文档候选菜单扫描的目录：stage → 项目相对目录，菜单只列出该目录下的候选 `.md` 文档。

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

**自动匹配规则**（未配置 `docs` 块时内置生效，无需手写）：

- `clarify` / `plan` / `design-review` / `develop` / `review` → `docs/design`
- `fix` → `docs/review`

**候选菜单行为（Q3-A）**：

- 候选按 **mtime 降序**（最新优先），**最多 5 个**单选
- 未传 `doc_file` 且存在有效候选时弹出 TUI 菜单；显式传入 `doc_file` 的行为不变
- 每个阶段按角色过滤候选：`clarify`/`plan` → 需求文档（`^\d+_.+\.md$`，排除 `*_Plan.md` 与 `Code_Review_*`）；`design-review`/`develop` → `*_Plan.md`；`review` → `*_Develop_Commit.md`；`fix` → `Code_Review_*.md`
- 无候选时兜底：跨 `archive.dirs` 全部目录取**最新**文档并提示；全无 → 提供手动输入路径 / 取消（取消保持原 `doc_file` 必填错误提示）

**边界**：

- 目录不存在或无匹配文件 → 静默跳过该目录（不报错）
- `docs.stageDirs` **不参与** `protect` 保护链（不豁免也不额外拦截）

### 3.6 交付物 / 评审 / 任务目录（docs.designDir / docs.reviewDir / docs.jobsDir）

三个**可选**键决定插件运行期使用的目录（项目相对路径）。不配置时内置默认值与历史行为完全一致。

```jsonc
{
  "docs": {
    "designDir": "docs/design",   // 默认；需求 / 计划 / commit / 设计评审文档
    "reviewDir": "docs/review",   // 默认；code review 报告
    "jobsDir": "docs/jobs"        // 默认；/pipeline-auto 任务 YAML
  }
}
```

**默认布局**（未配置即内置生效）：

| 键 | 默认值 | 覆盖内容 |
| --- | --- | --- |
| `docs.designDir` | `docs/design` | 需求文档目录、plan doc、commit doc、design-review 报告；clarify/plan/design-review/review 阶段的写白名单；develop/fix 的 `*_Plan.md` 只读保护 |
| `docs.reviewDir` | `docs/review` | code review 报告 glob、`/pipeline-start` 的 `fix` 候选菜单 |
| `docs.jobsDir` | `docs/jobs` | `/pipeline-auto` 扫描目录、`--job <id>` 校验、命令文案；**不建目录、不归档** |

**优先级（单一解析器）**：

1. 显式 `docs.designDir` / `docs.reviewDir` / `docs.jobsDir`
2. 由 `docs.stageDirs` 派生（`designDir` ← `plan`、`develop`；`reviewDir` ← `review`、`fix`；`jobsDir` **不**派生）
3. 内置默认值

> `docs.stageDirs` 里**等于默认值**的条目不再“压住”显式目录键；只有**非默认**的 `stageDirs` 值才在文档候选菜单中优先。显式键与派生值不一致时会 warn 一次并说明以哪个为准。

**校验（fail-open）**：值必须是**非空相对路径**且不含 `..` 段。绝对路径（含 Windows 盘符）、空串、越界路径 → `console.warn` 一次并**回落**到派生值/默认值，不阻塞初始化。

**联动影响**：

- **阶段写白名单（235 D5 起只读阶段不再使用 docs 白名单）**：`clarify` / `plan` / `design-review` / `review` 的默认写域改为"项目内除代码目录外放行"（`allowedWritePaths:["**"]` + `allowedReadOnlyPaths:[...DEFAULT_CODE_WRITE_DENY]`），**追加式目录（designDir/reviewDir）对只读阶段失效**；`develop` / `fix` 的 `allowedReadOnlyPaths` 保留 planGlob 规则（`<designDir>/*_Plan.md`）。显式配置的 `allowedWritePaths` / `allowedReadOnlyPaths` 永远优先，不被覆盖。
- **verify 识别层**：verify 规则解析同时接受“配置目录”与“默认目录”两种 glob，改目录后既有 `verify.md` 不会因 glob 不匹配而失效。
- **归档范围**：优先级 `archive.dirs` → `docs.stageDirs` 去重值 → `[designDir, reviewDir]` → `["docs"]`。`jobsDir` **永不**归档。
- **`/pipeline-init` 建目录**：创建 `designDir` + `reviewDir`（幂等、去重），**不创建** `jobsDir`（任务文件由用户维护）。

**⚠️ 修改目录后必须重跑 `/pipeline-init`**：已安装的 `.pi/references/*_spec/verify.md`、`.pi/skills/*/SKILL.md`（含 managed block）与 `.pi/auto_job_loop_template.yaml` 里的目录是**安装期**渲染的。改配置但不重跑，已装 `verify.md` 里的旧目录字面量既不是“当前配置目录”也不是“默认目录”，判定层会保留原 glob（不做收窄）——这是**已知退化**，重跑 `/pipeline-init` 即可消除。

---

### 3.7 归档配置（archive.namesuffix / archive.dirs / archive.dest）与 /pipeline-archive 命令

```jsonc
{
  "archive": {
    "namesuffix": "pi-pipeline-loop",          // 可选；多项目归档区分
    "dirs": ["docs/design", "docs/review"],    // 扫描范围（项目相对）
    "dest": "pi-pipeline-archive"              // 归档落点目录名
  }
}
```

**scan 范围规则**：

- `archive.dirs` 逐项**递归**扫描，收集**所有文件类型**；`history/` 子目录**不排除**
- `.pi/audit` 审计目录**恒定**额外纳入扫描（无需配置）
- 未配置 `archive.dirs` 时 → 回落取 `docs.stageDirs` 的目录值；仍未配置 → `["docs"]`
- 时间过滤：`now − mtime > 阈值 × 86_400_000`（严格 `>`；恰好 N 天旧的文件**不**归档，多 1ms 即归档）

**落点解析规则（dest）**：

- 相对值（默认）→ 解析到 `<os.homedir()>/<dest>`；默认 `pi-pipeline-archive`
- `~/foo` → 展开到用户 HOME；绝对路径 → 原样使用
- 含 `..` 段的非法值 → 警告并回落 `pi-pipeline-archive`
- 执行前 `mkdir -p` 创建落点目录

**zip 命名规则**：`yyyy_MM_dd_HHmmssSSS_pipeline[_namesuffix].zip`（本地时区，末尾为 3 位毫秒 `SSS`；示例 `2026_10_19_142507420_pipeline_pi-pipeline-loop.zip`）。

- `namesuffix`（可选）：配置后追加 `_{清洗后的值}`；值中的空白与非法文件名字符（`/`、`\`、`:*?"<>|` 等）替换为单个 `-` 并合并连续 `-`、去除首尾 `.`/`-`、限长 64 个字符，清洗结果为空则忽略（不含 `.zip` 扩展名，命名层统一追加）。
- **fail-closed**：目标 zip 已存在时归档失败——不 zip、不删除源文件，写 `pipeline_archive_error` 审计。zip 内部路径为**项目相对**路径。

**活跃文档保护**：当前 pipeline 的 `requirementDoc` 及其同 base 衍生文档（`*_Plan.md`、`*_Develop_Commit.md`、`Design_Review_*_Design.md`、`Code_Review_*_Develop_Commit_*.md`、`Design_Review_Update_*` 回执）**永不**纳入扫描/删除。

**/pipeline-archive 命令**（TUI-only、无参数）：

| 步骤            | 说明                                                                                                                           |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 1. TUI 守卫     | 无交互会话（无 `ui.select`）→ 提示后中止，写 `pipeline_archive_no_ui` 审计，**不执行任何变更**                                 |
| 2. 阈值菜单     | 三选一：7 天 / 3 天 / 1 天（内置常量，不可配置）；Esc/取消即中止                                                               |
| 3. 扫描 + 审计  | 递归收集目标并写 `pipeline_archive_scan`（阈值、数量、字节数、缺失目录、跳过数）                                               |
| 4. dry-run 预览 | `ui.content` markdown 列出待归档文件（≤10 行 + 溢出提示）、总大小与落点                                                        |
| 5. 动作菜单     | **Move to zip**（打包后删源）/ **Delete permanently**（直接删除）/ Cancel                                                      |
| 6. 二次确认     | `ui.confirm` 或等价 Yes/No 弹窗；**默认取消**语义——只有显式确认才执行                                                          |
| 7. 执行         | zip 失败**永不**删除源文件；成功后删除源并清理空目录（扫描范围根目录本身保留）                                                 |
| 8. 结果反馈     | 完成消息 + `pipeline_archive_executed`（action=move/delete、zipPath、删除计数）；失败写 `pipeline_archive_error`（含错误详情） |

**取消/失败安全汇总**：任意取消路径零变更并存审计；zip 不可用或失败 → 源文件原样保留 + error 级审计；删除单个文件失败不影响其余删除，错误全量反馈。

---

## 4. 启动 pipeline-start

编写需求文档后，使用 `/pipeline-start` 命令启动流水线。**`doc_file` 为必填参数**：

```text
/pipeline-start REQUIREMENT.md
```

启动后插件执行：

1. 读取需求文档内容
2. 生成唯一 `pipelineId`
3. 设置 `currentStage = "clarify"`，并将需求文档路径写入 `meta.requirementDoc`
4. 进入 clarify 阶段，需求文档路径注入 context_reference（REQUIRED CONTEXT FILES），Agent 使用 read 工具读取需求文档内容

### 4.1 doc_file 必填语义

- **全新启动**：必须提供 `doc_file`。无文件 → 返回 `run /pipeline-start <doc_file> start pipeline loop`，**不初始化状态机**（不写 meta、不启动流水线）。
- **aborted 重启**：
  - 若已有 `meta.requirementDoc`（非空）→ 保留原值、正常 restart
  - 若 `meta.requirementDoc` 为空 → 同样返回必填提示，不静默续跑
- **running / blocked**：拒绝启动，提示使用 decision menu 处理
- **TUI 候选菜单（206 新增）**：交互式会话中未传 `doc_file` 时，先按 `docs.stageDirs`（§3.5）弹出候选文档单选菜单；选中候选则等价传入 `doc_file`。取消菜单或无 UI 会话 → 保持上述原必填错误提示，行为不变。

### 4.1b startStageMode 启动模式

`pipeline_loop.json` 顶层配置 `startStageMode` 控制 `/pipeline-start` 的启动行为：

| 模式             | 行为                                                            | 适用场景     |
| ---------------- | --------------------------------------------------------------- | ------------ |
| `"auto"`（默认） | 零交互。fresh→clarify；aborted→resume/new 矩阵（与 142 一致）   | CI/自动化    |
| `"confirm"`      | aborted+可 resume 时弹出一次确认「Resume at {stage}?」          | 轻量防误操作 |
| `"ask"`          | TUI 四选菜单：Resume stage / New pipeline / Spec stage / Cancel | 灵活跳级启动 |

```json
{
  "startStageMode": "auto",
  "stages": { ... }
}
```

- **Spec stage**（ask 模式）：支持从任意 active stage 启动（排除 awaiting_human/completed），自动重建 `previousStage` 和 `stageVisitOrder` 阶段链。
- **自动注入**：fresh/spec→clarify 成功后，通过 `pi.sendUserMessage("@<agent名> ${file} ${effectiveArgs}")` 自动进入澄清流程。降级路径：无 pi SDK / 无 agentPath 时 notify 提示，不阻断启动。
- **checkVerifyFiles 起始感知**：仅校验起始 stage 及后续可达 stage 的 verify.md，spec 跳级不会因前置 stage 的 verify.md 缺失而被拦截。

### 4.2 `{requirementDoc}` 占位符解析规则

verify.md 中可使用 `{requirementDoc}` 占位符引用需求文档路径：

```yaml
rules:
  requiredFiles:
    - "{requirementDoc}"
```

- **解析时机**：验证执行前，插件用 `meta.requirementDoc` 替换占位符
- **未设置 requirementDoc** → 显式 config error（冻结流水线，detail 含补救指引：`Run /pipeline-start <doc_file> to set requirementDoc`）
- **补救**：带文件参数执行 `/pipeline-start <doc_file>` 重启流水线
- **pipeline-init 提前告警**：`/pipeline-init 1` 检测到 verify.md 含 `{requirementDoc}` 占位符时，在报告中输出 warn 行，提示必须通过 `/pipeline-start <doc_file>` 启动才能解析

---

## 5. 8 阶段流转说明

流水线阶段序列（design-review 审查环 + 质量环：review ⇄ fix，review 确认通过→completed）：

```text
clarify → plan → design-review → develop → review ⇄ fix → review (loop) → completed
                         ↑ 可选 PASS/FAIL        ↑ selfVerifySkip   ↑ confirm 门（manual）
                         └── PASS→develop         └── 模型自验跳过或插件兜底 ──┘
                         └── FAIL→plan 修正
```

| 阶段               | 目标                                                                                                                                                    | 工具权限                                                                                    |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| **clarify**        | 分析需求文档，识别歧义，提出澄清问题；获得用户 full-und? 确认后完成。full-und? 确认标记（`## 模型确认`）落盘后由 agent_settled 自动验证推进             | read, bash, write, edit, stage_advance（写限 docs/；hook 验证 + completionMarker 预检）     |
| **plan**           | 将澄清后的需求拆解为可执行的开发规划文档                                                                                                                | read, bash, write, edit, stage_advance（写限 docs/；hook 验证 + confirm 门）                |
| **design-review**  | 审查规划文档质量，可选自动或人工审查；PASS→develop，FAIL→plan 修正                                                                                      | read, bash, write, edit, stage_advance（写限 docs/；hook 验证）                             |
| **develop**        | 按规划编写代码，运行测试，产出 _Develop_Commit.md                                                                                                       | read, bash, write, edit, stage_advance（hook 验证 + selfVerifySkip）                        |
| **review**         | 审查代码质量，产出 code review 报告；verify 校验 `结论：(通过                                                                                           | 不通过)`；结论由模型经 stage_advance 声明：fail→自动转 fix，pass→confirm 门通过后→completed |
| **fix**            | 根据审查反馈修复问题，产出 _Develop_Commit.md；修复后→review 复验。fix 阶段必须经 review 复验才能进入终态（completed / awaiting_human），不允许直接跳转 | read, bash, write, edit, stage_advance（hook 验证 + selfVerifySkip）                        |
| **awaiting_human** | 流水线冻结，等待人工介入（仅用于兜底）                                                                                                                  | read（受限）                                                                                |
| **completed**      | 终端状态，流水线结束                                                                                                                                    | 无                                                                                          |

**阶段交接流程**：验证模式为 `hook` 时，Agent 完成工作后进入 idle 状态，插件在 `agent_settled` hook 自动执行验证，通过则自动进入下一阶段。配置了 confirm 门的阶段（plan/review），verify 通过后还需通过 confirm 门（TUI 确认对话框）才能推进。

**selfVerifySkip 语义**：develop/fix 配置 `verify.selfVerifySkip: true` 时，插件根据工具调用记录判定模型是否已在本 stage 成功执行过相同 requiredCommand（命令 token 前缀匹配，`./mvnw`/`mvnw` 归一化）。命中且 exitCode=0 则跳过重执行、仅写 audit（`method:"self_verified"`）；此后若有 write/edit 成功记录则失效强制重验。新增 VERIFIED_COMMANDS 协议识别——子 agent 通过 task 返回的 `VERIFIED_COMMANDS: cmd1,cmd2` 行也计入已验证命令集合。

**commit doc 命名规范**：develop/fix 阶段产出的 commit 文档必须从需求文档 basename 派生（`{reqBase}_Develop_Commit.md`），不得从规划文档名派生。例如需求文档为 `docs/design/182_Bug.md` 时，commit doc 应命名为 `docs/design/182_Bug_Develop_Commit.md`。验证路径解析器（verify-path-resolver）会自动将 commit doc glob（新版 `*_Develop_Commit.md` / 旧版 `*_commit.md` 双模式）收窄至 `docs/design/{reqBase}_Develop_Commit.md`。

**质量环**（review ⇄ fix → review，confirm 通过→completed）：

- review 声明 `reviewConclusion: "fail"` → 自动转 fix（不经 confirm 门）；声明 pass / 未声明 → verify + confirm 门
- review 报告有 Blocker/High/Medium → confirm 门拒绝→fix → 修复后→review 复验
- review confirm 门通过 → completed
- fix 复验通过 → review（再次 confirm 门）
- `loopCycleCount` 按 `classifyVisitEdge` 判据累加（返工回退/回环入口边 +1，前进边与首访不计数）→ 达到 `maxLoopCycles`（默认 5）→ 流水线终止

> **fix.nextStage 修正 (162)**：`fix.nextStage` 为 `"review"`，修复后回 review 复验，由 review confirm 门收敛至 completed。

### 5.1 confirm 确认门

verify 通过后，confirm 门提供第二道人工/智能确认。配置：

```json
"stages": {
  "plan": {
    "confirm": { "mode": "manual", "maxRejections": 5 }
  },
  "review": {
    "confirm": { "mode": "manual" }
  }
},
"maxConfirmRejections": 5,
"confirmOverflow": "ask"
```

**三模式行为**：

| mode     | 行为                                                                                                                                                                                                               |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `auto`   | 插件自动写双语标记（`## 用户确认：确认无误` + `## User Confirmation: Confirmed`），verify 自然通过，无 TUI 对话框                                                                                                  |
| `manual` | verify 通过后弹出 TUI 英文确认对话框。plan：3 选项（Approve & Advance / Reject & Rework / Cancel）；review：2 选项（Approve & Complete / Reject & Send to Fix），Esc=取消。拒绝=声明 fail 或人工拒绝（同计数语义） |
| `smart`  | Agent 自评复杂度：复杂→写 `## 智能确认：复杂` + `stage_advance({ needConfirm: true })` 触发确认门；非复杂→`stage_advance()` 自动推进（audit `confirm_smart_skip`）                                                 |

**拒绝去向矩阵**：

- plan 拒绝 → clarify（重新澄清）
- review 拒绝 → fix（修复后回 review 复验）
- review 确认通过 → completed

**循环上限**：`confirmRejections` 独立计数（不复用 maxLoops/maxVerifyAttempts）。超限行为由 `confirmOverflow` 控制：

- `"ask"`（默认）：弹出 Continue/Terminate 选择
- `"terminate"`：直接 `flowState: "aborted"`

**计数器生命周期**：start/restart/resume 复位；plan→clarify→plan 往返保留计数；review→fix→review 往返保留计数。

**与 verify 关系**：confirm 门在 verify 之后触发。plan manual/smart 模式下，verify 的标记规则（`^## (用户确认|User Confirmation)`）通过 `deferContentPatterns` 延后，不阻塞 verify（C2 顺序修复）。`pipeline_verify` 工具对 confirm 非 auto 阶段返回 `pending`，引导 agent 调用 `stage_advance`（防绕过，audit `confirm_defer_to_stage_advance`）。

---

## 6. 辅助命令

### pipeline_status

```text
/pipeline-status
```

查看当前流水线状态：当前阶段、循环次数、验证结果、保护路径等。

### pipeline-init

```text
/pipeline-init [0|1|2]
```

- `0`：创建目录并复制模板
- `1`：仅生成 verify.md 文件
- `2`：规则预留项检查（Template-TODO）+ 模型冲突/重叠检测
- 不传参数：全部执行（先 dir 后 verify，等价 0+1）

---

## 7. 自定义提示词（pipeline-stage-prompt.yml）

本插件在各阶段向 Agent systemPrompt 注入的提示词由 `.pi/references/pipeline-stage-prompt.yml` 控制。该文件在 `/pipeline-init 0` 初始化时从插件模板复制到项目中。如需自定义提示词，编辑项目内的 `.pi/references/pipeline-stage-prompt.yml` 即可（不要直接修改插件安装目录中的模板文件）。

插件提示词追加在 pi agent 基础 systemPrompt 之后，不污染 pi agent 提示词职责。

### 7.1 文件结构

yml 顶层包含 25 个 key，分为七组：

| Key                         | 说明                                                                                        |
| --------------------------- | ------------------------------------------------------------------------------------------- |
| `clarify`                   | clarify 阶段提示词模板                                                                      |
| `plan`                      | plan 阶段提示词模板                                                                         |
| `develop`                   | develop 阶段提示词模板                                                                      |
| `review`                    | review 阶段提示词模板                                                                       |
| `fix`                       | fix 阶段提示词模板                                                                          |
| `stage_executor_clarify`    | clarify 阶段执行者调度段                                                                    |
| `stage_executor_plan`       | plan 阶段执行者调度段                                                                       |
| `stage_executor_develop`    | develop 阶段执行者调度段                                                                    |
| `stage_executor_review`     | review 阶段执行者调度段                                                                     |
| `stage_executor_fix`        | fix 阶段执行者调度段                                                                        |
| `stage_deliverable_develop` | develop 阶段插件默认交付项（verify 规则层 + 注入层）                                        |
| `stage_deliverable_review`  | review 阶段插件默认交付项                                                                   |
| `stage_deliverable_fix`     | fix 阶段插件默认交付项                                                                      |
| `verify_clarify`            | clarify 阶段执行验证时的 modelPrompt                                                        |
| `verify_plan`               | plan 阶段执行验证时的 modelPrompt                                                           |
| `verify_develop`            | develop 阶段执行验证时的 modelPrompt                                                        |
| `verify_review`             | review 阶段执行验证时的 modelPrompt                                                         |
| `verify_fix`                | fix 阶段执行验证时的 modelPrompt                                                            |
| `verify_extract_clarify`    | clarify 阶段生成 verify.md 时 LLM 提取交付项提示词                                          |
| `verify_extract_plan`       | plan 阶段生成 verify.md 时 LLM 提取交付项提示词                                             |
| `verify_extract_develop`    | develop 阶段生成 verify.md 时 LLM 提取交付项提示词                                          |
| `verify_extract_review`     | review 阶段生成 verify.md 时 LLM 提取交付项提示词                                           |
| `verify_extract_fix`        | fix 阶段生成 verify.md 时 LLM 提取交付项提示词                                              |
| `verify_extract`            | 全局提取提示词回退默认（当 per-stage verify_extract_{stage} 为空时使用）                    |
| `conflict_check_prompt`     | SKILL vs Plugin 冲突检测的全局提示词（支持 per-stage 变体 `conflict_check_prompt_{stage}`） |

Stage key 的 value 为空或缺失时，插件自动使用内置默认提示词。verify_{stage} 为空时回退内置默认验证提示词。verify_extract_{stage} 为空时回退到全局 `verify_extract`，再空则回退内置默认。

### 7.2 占位符表

模板中支持 10 个动态占位符，运行时由流水线状态替换为实际值：

| 占位符                     | 注入内容                                                                      | 适用 stage                          |
| -------------------------- | ----------------------------------------------------------------------------- | ----------------------------------- |
| `{{context_reference}}`    | 前一阶段验证通过的 summary 路径 + 本阶段上下文文件 + clarify 阶段需求文档路径 | 所有 stage                          |
| `{{domain_skill}}`         | 业务域规则内容（启用 domain 时）                                              | 所有 stage                          |
| `{{stage_skill}}`          | 当前阶段 skill 文件内容（.pi/skills/{skillPath}）                             | 所有 stage                          |
| `{{loop_status}}`          | 循环工程状态（当前步骤/尝试次数/保护路径/写范围）                             | develop、fix                        |
| `{{pipeline_status}}`      | 流水线状态（pipelineId/当前阶段/域/验证状态）                                 | 所有 stage                          |
| `{{verify_failures}}`      | 上一阶段验证失败列表                                                          | 所有 stage                          |
| `{{verify_tool_guidance}}` | 验证模式工具指引（tool 模式时）                                               | 所有 stage                          |
| `{{stage_write_scope}}`    | 写范围说明（非循环阶段）                                                      | clarify、plan、review               |
| `{{stage_executor}}`       | 阶段执行者调度段（哪个子 agent 执行、如何返回）                               | clarify、plan、develop、review、fix |
| `{{stage_deliverables}}`   | Part 10：插件默认交付项（develop/review/fix 有值，其他 stage 为空）           | 所有 stage（空则不渲染）            |

**段落格式**：每个占位符独占一段，段间以 `---` 分隔。当占位符的动态值为空时，该段（两个 `---` 之间的内容）自动从渲染结果中移除。

### 7.3 修改方法

以 develop 阶段为例，以下是可复制的 yml 片段——保留既有占位符段落，追加自定义纯文本段落：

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

**两条规则**：

1. **不含占位符的自定义段落始终保留**——可在任意位置自由追加约束文本（如编码规范、测试要求），插件不会移除这些段落
2. **段落间以 `---` 分隔；勿删除关键占位符行**——每个 stage 必须保留以下关键占位符，否则该 stage 整体回退默认提示词：
   - 所有 stage：`{{pipeline_status}}`
   - develop / fix：另需 `{{loop_status}}`
   - clarify / plan / review：另需 `{{stage_write_scope}}`

### 7.4 回退行为

插件提供三档回退机制，确保编辑 yml 不影响流水线运行：

1. **stage value 为空/缺失** → 使用插件内置默认 8-part 提示词（与未配置一致）
2. **关键占位符缺失** → 该 stage 整体回退默认提示词（插件记录审计日志）
3. **yml 文件缺失/解析失败** → 全部 stage 走默认提示词，不影响流水线运行

此外，未知占位符（`{{xxx}}` 不在上述 8 个已知 key 中）保留原样不替换，可放心用于自定义标记。

**Prompt 快照审计**：当 yml 模板命中并成功渲染时，插件将渲染后的完整 systemPrompt 以多行快照格式写入审计日志（`source=yml`）；当关键占位符缺失触发回退时，同样写入回退后的 default prompt 快照（`source=fallback`）；yml 未命中走 default 路径时也会写快照（`source=default`）。快照写入受 `audit.promptSnapshot` 控制（`"full"`/`"plugin"`/`"off"`，默认 `"full"`）。快照格式如下：

```
YYYY-MM-DD HH:mm:ss - [INFO] prompt_snapshot | stage=clarify | pipelineId=xxx | source=yml
=== PROMPT START ===
（多行 prompt 内容，仅含插件段，不含 pi base）
=== PROMPT END ===
```

快照写入 `{auditDir}/{pipelineId}/log/YYYYMMDD_audit.log`，与常规审计事件共存。无归属 pipeline 的事件落入 `{auditDir}/system/log/YYYYMMDD_audit.log`。

### 7.5 verify_extract 系列

`verify_extract` 是 yml 中的全局 key（不属于某个 stage），用于 verify 阶段从 `.pi/skills/` 下对应 SKILL.md 提取 **必须** 交付项的提示词。

- value 为空 → 使用插件内置默认提取提示词
- 旧文件 `.pi/references/verify_prompt.md` 已废弃，插件不再读取

Per-stage 提取提示词（`verify_extract_{stage}`）支持按阶段定制提取逻辑：

- 回退链：`verify_extract_{stage}` → 全局 `verify_extract` → 内置默认
- 未配置 per-stage key 时自动回退到全局 `verify_extract`

### 7.6 覆盖语义

- 已初始化项目重跑 `/pipeline-init 0` 即可获得 `pipeline-stage-prompt.yml`（对不存在的文件始终复制）
- **guide.md 始终覆盖**：重跑 init 后使用指南刷新为最新版本
- **`.pi/references/` 下文件按 skip 策略保留用户修改**：重跑 init 后 yml 中已编辑的内容不会被覆盖
- yml 文件缺失或损坏时自动回退默认提示词，可放心编辑

### 7.7 验证提示词说明

**执行阶段验证提示词**（`verify_{stage}`）：

- 验证时作为 modelPrompt 注入模型，指导 LLM 判断阶段交付是否达标
- 为空/缺失 → 回退到 verify.md body → 再空则使用内置默认验证提示词
- rules 始终来自 verify.md frontmatter（与 verify_{stage} 无关）

**生成阶段提取提示词**（`verify_extract_{stage}`）：

- 生成 verify.md 时用于 LLM 提取交付项
- 回退链：`verify_extract_{stage}` → 全局 `verify_extract` → 内置默认

### 7.8 老项目迁移说明

已初始化项目升级到新版本后：

1. 重跑 `/pipeline-init 0` 复制新文件 `pipeline-stage-prompt.yml`
2. 旧文件 `prompt-injector.yml` 不再被读取，插件自动回退到内置默认提示词
3. 如用户自定义过旧 yml 内容，需手动将自定义内容迁移到新文件 `pipeline-stage-prompt.yml`
4. 新文件包含 25 个 key（5 stage + 5 stage_executor_{stage} + 3 stage_deliverable_{stage} + 5 verify_{stage} + 5 verify_extract_{stage} + 1 全局 verify_extract + 1 conflict_check_prompt）

---

## 7.5 审计事件表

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
| `confirm_gate_suppressed_child`         | child/subagent 会话触达真实确认门：抑制弹窗，仅写 defer 戳 + 一次性 arm 广播，不弹窗、不记账               | pipelineId, stage, source, sessionFile, deferredAt    |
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

### 7.9 clarify 双入口与 stage skill 注入

clarify 阶段支持两种启动方式，两者均创建 fork 子会话并触发插件的 `before_agent_start` 注入：

1. **用户手动启动**：`@feat-design-plan-agent <doc> <round>`
2. **自动启动**：`/pipeline-start <doc>` — 插件自动调用 `maybeAutoLaunchClarify`，经 `sendUserMessage` 唤起 clarify subagent

**注入行为**：两种方式均会在 fork 子会话中触发插件注入当前 stage 的 skill（`STAGE-SPECIFIC RULES`），这是插件的目标特性，自动注入是正确的。

**跨上下文重复**：`/pipeline-start` 自动启动场景下，主会话（orchestrator）在 `sendUserMessage` 触发的 turn 中也可能携带同一 stage skill，与 fork 子会话各一份。同一 LLM 上下文内不会重复注入；跨上下文重复属于编排语义，非缺陷。

**审计定位**：当 `config.audit.promptSnapshot` 为 `full`（默认）时，audit log 包含以下独立事件，可精确区分 base 与 plugin 内容：

| 事件                     | 内容                                            |
| ------------------------ | ----------------------------------------------- |
| `prompt_snapshot`        | 合并后的完整 system prompt（base + plugin）     |
| `prompt_snapshot_base`   | pi 基础 system prompt（无 base 时写入占位文本） |
| `prompt_snapshot_plugin` | 插件注入的 prompt（含 stage skill）             |

以上快照事件均携带 `prompt_hash` 字段，便于内容比对与去重分析。

此外，以下 skills 去重事件不受 `promptSnapshot` 开关控制，在拦截时刻按条件独立写入：

| 事件                          | 内容                                                                                                                  |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `prompt_skills_dedup`         | 检测到一致重复 `<available_skills>` 块并完成切除（info；含 removed_pairs / removed_bytes / hash_before / hash_after） |
| `prompt_skills_dedup_skipped` | 内容不一致或结构异常时的 fail-open 跳过记录（warn 含 reason；catch 异常时为 error 级并含 error 详情）                 |

去重事件使用 `hash_before` / `hash_after` 字段（非 `prompt_hash`）。

### 7.9.1 为何全文注入 stage SKILL（设计取舍）

插件在 `before_agent_start` hook 中将 stage SKILL 全文注入到 system prompt（`# STAGE-SPECIFIC RULES ({stage})`），而非依赖 pi 的 `<available_skills>` 渐进披露机制。设计取舍如下：

**确定性优先**：流水线每轮都需要完整的 stage 规则在场，不依赖模型"记得去 read"。渐进披露在长 context 中容易丢失或被跳过，而全文注入保证规则在每轮 system prompt 中必然存在。

**可审计优先**：audit log 的 `prompt_snapshot` 事件记录了每轮完整的 system prompt，可精确复现模型所见内容。如果依赖渐进披露，snapshot 无法记录模型通过 `read` 工具获取的 SKILL 内容，审计链不完整。

**双通道消除**：SKILL 模板 frontmatter 中设置了 `disable-model-invocation: true`，pi 不再将这 5 个 stage SKILL 放入 `<available_skills>` 元数据列表（消除了"诱导模型重复 read 已注入全文"的双通道问题）。注入通道成为模型唯一可见入口。配合 `# Preloaded Skill: {name}` 标记和指纹比对，插件的幂等去重机制确保即使 pi 侧已预加载同一 SKILL，也不会重复注入。

### 7.10 guard 可选键说明

各阶段配置支持以下 `guard` 可选键：

| 键                       | 类型       | 生效阶段        | 说明                                                                                                                                                      |
| ------------------------ | ---------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `blockedTools`           | `string[]` | 所有阶段        | 拦截指定工具调用（如 `["bash"]` 拦截 bash），用于答案收集阶段防止信息泄露                                                                                 |
| `suppressDuplicateSpawn` | `boolean`  | 仅 clarify/plan | 启用后，当同名 stage executor agent 已在运行时，拦截重复的 `Agent` 工具调用并提示等待结果。需要配合 pi-subagents manager 单例探测或 activeSpawns 记录使用 |

示例（plan 阶段启用防重复 spawn）：

```json
"plan": {
  "guard": { "suppressDuplicateSpawn": true }
}
```

### 7.11 @mention 改写边界说明（agentMentions 模式）

当 pi-subagents 扩展配置为 `"agentMentions": "model"`（默认值）时，用户通过 `@agent <text>` 手动启动**未在跑的 agent**，pi-subagents 会将当前会话克隆到 off-screen 会话，由 clone 的模型自行撰写 `Agent(subagent_type, prompt)` 调用——即 **mention prompt 会被模型改写**（参见 pi-subagents README §Starting a new agent）。

**已知边界**：

- `agentMentions: "model"` 仅在"启动未在跑的 agent"时代笔；对运行中/已完成 agent 的 messaging/resume 两模式均为原文直传。
- 若需要原文保真（如流水线场景传递 `full-und?` 等精确参数），建议：
  - 将 `.pi/subagents.json` 的 `agentMentions` 改为 `"direct"`（原文直传，无代笔）
  - 或走 `/pipeline-start <doc> <args>` 转发通道（插件保证参数原样透传）

**插件行为保证**：插件自身发起的 spawn（`stage_advance` → `spawnStageSubagent`）走 RPC 事件总线通道，不受 `agentMentions` 配置影响，参数始终保真。

**与 settle gate 放宽互为冗余（Phase 1 / 179，G2 第 4 层）**：会话启动与 `/pipeline-init` 会**只读探测** `.pi/subagents.json`；当 `agentMentions === "model"` 时提示改为 `"direct"`（只提示、不代改文件，文件缺失/非法 JSON 静默跳过）。该提示与 `agent_settled` 的「裸文本 pipeline turn」放宽互为冗余：改配置消除诱因，gate 放宽兜住用户直接输入裸文本的场景——任一层生效都不会再吞掉 clarify 的下一步命令行提示。

### 7.12 SKILL 可见性控制（pi 原生机制）

pi 提供多种机制控制 SKILL 在 `<available_skills>` 中的可见性，插件本身不做动态过滤（本期决策，Q2-R1）。如需隐藏无关 SKILL，可使用以下 pi 原生方式：

**① frontmatter `disable-model-invocation: true`**（推荐，声明式）

在 SKILL.md 的 YAML frontmatter 中添加此键，pi 将不将其列入 `<available_skills>`，但 `/skill:<name>` 显式调用仍可用。插件的 5 个 stage SKILL 模板默认已配置此项。

**② 启动参数 `--no-skills`**

启动 pi 时传入 `--no-skills`，完全禁用 `<available_skills>` 注入。适用于纯流水线场景（所有规则由插件注入）。

**③ `settings.json` 的 `skills` 数组（glob 过滤）**

在 pi 的 `settings.json` 中配置 `skills` 数组，支持 glob 匹配和 `!`/`+`/`-` 语义。示例（排除无关 SKILL，仅保留流水线 stage SKILL）：

```jsonc
{
  "skills": [
    // 排除特定 SKILL
    "!ui-ux-pro-max",
    "!context-mode",
    // 或仅包含特定目录下的 SKILL
    ".pi/skills/*"
  ]
}
```

**④ packages 白名单**

通过 pi packages 配置限制 SKILL 加载来源，仅从白名单 package 加载 SKILL。

> 插件不做运行时动态过滤 `<available_skills>`。如需更精细控制，请组合使用上述 pi 原生机制。

---

## 8. 常见问题与恢复

### 8.1 流水线卡在 awaiting_human

**现象**：所有工具调用被阻止，Agent 无法执行操作。

**解决**：

- 查看审计日志（`.pi/audit/{pipelineId}/log/`）了解冻结原因
- 重新开始流水线（运行 /pipeline-start REQUIREMENT.md 开启新流水线），或手动修改会话元数据恢复

### 8.2 loop-breaker 导致 terminated

**现象**：流水线在 develop → review → fix 之间循环达到上限后终止。

**解决**：

- 检查测试失败原因，修复根本问题
- 调高 `maxLoops`（单阶段测试重试上限）或 `maxLoopCycles`（返工轮次上限，默认 5）配置
- 使用 /pipeline-start REQUIREMENT.md 重新开始流水线

### 8.3 受保护路径写入被拒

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

### 8.4 破坏性命令被拦截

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

### 8.5 git add / git commit 被拦截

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

### 8.6 clarify 已确认后重启会直接推进（223）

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

### 8.7 clarify 卡死的脱困命令与 auto 唤醒标记（223）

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

---

## 9. 验证机制（verify）完整说明

### 9.1 验证模式（verify.mode）

插件支持两种验证触发模式：

| 模式           | 触发时机                                                  | 适用阶段                    |
| -------------- | --------------------------------------------------------- | --------------------------- |
| `hook`（默认） | Agent 进入 idle 状态时，`agent_settled` hook 自动执行验证 | clarify, plan, develop, fix |
| `tool`         | Agent 调用 `stage_advance` 工具时，工具内部执行验证门     | 任意（需配置）              |

**推荐实践**：clarify/plan/develop/review/fix 均使用 hook 模式（agent_settled 自动触发）。review 启用 verify 将「结论：(通过|不通过)」作为规则校验结论存在（review_spec/verify.md 含 `结论：(通过|不通过)` pattern）；结论由模型调用 `stage_advance({ reviewConclusion: "fail" })` 声明后自动路由至 fix；声明 pass 或未声明则走 verify + confirm 门（避免 review↔fix 死循环）。

### 9.2 selfVerifySkip 机制

develop/fix 阶段配置 `verify.selfVerifySkip: true` 时：

- 插件根据**工具调用记录**（非文本声明）判定模型是否已在本 stage 成功执行过相同 requiredCommand
- 匹配规则：命令 token 前缀匹配（归一化后 `./mvnw`/`mvnw` 等价）
- **文件变更失效**：matching 之后若有 write/edit 成功记录，该命令不跳过
- 命中且 exitCode=0 → 跳过重执行，仅写 audit（`method:"self_verified"`）
- 模型遗漏 → 插件兜底执行，保证验证闭环

```jsonc
"develop": {
  "verify": { "require": true, "selfVerifySkip": true }
}
```

### 9.3 技术栈检测（LLM 提取增强）

当 `llmExtract: true` 时，插件在 LLM 提取 verify.md 规则前自动探测项目技术栈：

| 探测文件                          | 技术栈 | 推荐命令                                     |
| --------------------------------- | ------ | -------------------------------------------- |
| `pom.xml` / `mvnw`                | Maven  | `./mvnw clean compile` + `./mvnw clean test` |
| `build.gradle` / `gradlew`        | Gradle | `./gradlew build` + `./gradlew test`         |
| `package.json` + `bun.lockb`      | bun    | `bun run build` + `bun test`                 |
| `package.json` + `pnpm-lock.yaml` | pnpm   | `pnpm run build` + `pnpm test`               |
| `package.json` + `yarn.lock`      | yarn   | `yarn build` + `yarn test`                   |
| `package.json`                    | npm    | `npm run build` + `npm test`                 |
| `Cargo.toml`                      | cargo  | `cargo build` + `cargo test`                 |
| `pyproject.toml`                  | python | `python -m build` + `python -m pytest`       |

探测到的技术栈上下文会注入到 LLM 提取提示词，确保 LLM 生成项目相关命令而非默认示例。

### 9.4 verify.md 规则级合并重建与保护语义

重跑 `/pipeline-init 1` 时，verify.md 已存在的处理逻辑：

| 情况                                                                    | 行为                                                             | status                              | 显示文案                                      |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------- | ----------------------------------- | --------------------------------------------- |
| 旧 verify.md 规则缺失某些 expected 命令/文件                            | 补入缺失规则，body 保留                                          | `merged`                            | `Merged (rules added to existing verify.md):` |
| 旧 verify.md 含 `groups:` 声明（v6 模板或用户自定义）                   | 跳过，保护声明（避免新模板重跑 init 被覆盖）                     | `skipped` (reason: `exists_custom`) | `user-authored custom rules protected`        |
| 旧 verify.md 含自定义规则（expectOutput 等）或扁平 `fileContentPattern` | 跳过，保护人工规则或存量扁平内容模式（避免 init merge 静默丢弃） | `skipped` (reason: `exists_custom`) | `user-authored custom rules protected`        |
| 旧 verify.md 已覆盖所有 expected 规则                                   | 跳过，无变化                                                     | `skipped` (reason: `exists`)        | `rules already present`                       |
| 用户通过 protect.ask 拒绝覆盖（见 §9.4.1）                              | 该 stage 跳过，其余继续                                          | `skipped` (reason: `user_declined`) | `user declined overwrite`                     |

#### 9.4.1 损坏 frontmatter 自动清洗（Bug 3-C 修复）

`/pipeline-init 1` 在 exists 分支检测到损坏的 verify.md（如 `mode: and---` 闭合分隔符不独立成行）时，自动插入换行使 `---` 独立成行，然后继续正常 merge 流程。**仅插入换行符，不改动任何规则文本**。修复动作审计为 `verify_md_repair` 事件。

#### 9.4.2 ask 覆盖确认（protect.ask=true 时）

当 `protect.ask: true` 时，pipeline-init 对**已存在** verify.md 的 merge 覆盖写入会弹出 3 选 1 对话框：

1. **Follow plugin default rules (default)** → 跳过（block）
2. **Allow this edit only** → 允许本次覆盖
3. **Allow edits for this session** → 允许本次 + 该路径在当前会话中免询问

**首次生成**（文件不存在）不弹窗，直接生成。Esc / 无 UI → 按默认处理（block），该 stage 跳过、其余 stage 继续。

### 9.4.A verify.md 格式规范

verify.md 使用 YAML frontmatter 格式。**闭合分隔符 `---` 必须独立成行**：

```markdown
---
rules:
  requiredFiles:
    - "output.md"
  mode: and
---
Verify the delivery items...
```

**错误格式**（会导致 `mode: and` 静默降级为 `mode: or`）：

```markdown
---
rules:
  requiredFiles:
    - "output.md"
  mode: and---
Verify the delivery items...
```

`/pipeline-init 1` 会自动清洗已损坏的文件（见 §9.4.1）。新文件生成天然正确。手工编辑 verify.md 时，请确保 `---` 独立成行。

> **插件读取范围（G6 / D8）**：pi-pipeline 只读取 verify.md 的 YAML frontmatter（结构化规则）与其中的 `runtime:` 锚点；Markdown 正文**不会**发送给模型，正文是给人阅读的契约说明。因此请把校验意图写进 frontmatter 规则，正文仅作注释用途。

#### 9.4.B verify 规则完整参考（groups 声明体系）

入口：编辑 `.pi/references/{stage}_spec/verify.md` 的 YAML frontmatter。**一个 verify.md 只服务一个 stage**。frontmatter 采用 `rules:` 单根结构：文件级默认 `path` + `groups` 列表；`groups` 之间恒为 AND。

##### 1. 文件级 `path` 与两级继承

```yaml
rules:
  path: "docs/review/Code_Review_*.md"   # 文件级默认路径
  groups: ...
```

规则节点省略 `path` 时继承文件级 `path`；节点级 `path` 覆写它（承载跨文件表达式，如"commit.md 引用 *_Plan.md"）。path 支持 glob（glob 只查最新 mtime 文件）与 `{requirementDoc}`/`{pipelineId}` 占位符。

##### 2. `groups` 组属性

| 字段       | 取值                | 说明                                                      |
| ---------- | ------------------- | --------------------------------------------------------- |
| `name`     | 字符串              | 组名；失败回流前缀 `[group:name]`                         |
| `when`     | regex 字符串        | 门禁触发器：文档中无命中 → 本组恒过（不查）               |
| `scope`    | `section` / 缺省    | `section`=按轮次标题逐节各自求值；缺省=整文档求值         |
| `ruleMode` | `and`（缺省）/ `or` | 组内多个规则节点之间的组合                                |
| `runtime`  | `roundHeading`      | 组级运行时锚点：标记本组 `when` 的 pattern 兼作轮次推导源 |
| `rules`    | 规则节点列表        | 见下                                                      |

##### 3. 规则节点（三合一 `{ type, mode?, patterns[], path?, runtime?, ... }`）

| `type`               | 必需字段                                                | 说明                                     |
| -------------------- | ------------------------------------------------------- | ---------------------------------------- |
| `requiredFile`       | `path`（可继承）                                        | 文件/glob 存在性                         |
| `fileContentPattern` | `path`（可继承）+ `patterns`                            | 文件内容正则（`m` 标志、存在匹配）       |
| `requiredCommand`    | `cmd`（`expectExit`/`expectOutput` 可选）               | 命令执行校验                             |
| `requiredGit`        | `lastCommitWithin`/`branch`/`cleanWorkingTree` 至少一个 | Git 状态校验                             |
| `modelRuntimeResult` | `patterns`                                              | 对本 stage 聚合 assistant 消息做正则匹配 |

`mode`（节点级，缺省 `and`）控制该节点 `patterns` 列表内的组合。单条 `pattern: x` 是 `patterns: [x]` 的糖，parser 双兼容。

##### 4. 三层布尔求值序

```
跨组 AND  →  组内 ruleMode（规则节点间 and/or）  →  节点 mode（patterns 间 and/or）
```

- `and`：全量求值、不短路，全部失败项回流（一次唤醒看到全貌）。
- `or`：任一通过即过；全败时回流全部失败项。
- `scope: section`：命中 `when` 后按 h1/h2 轮次标题切节，**每一节都必须各自满足组**（防止"第 1 轮漏答、靠第 2 轮蒙混"）。

##### 5. `when` / `scope` 语义

- `when` 不命中 → 组恒过（无轮次标题的需求文档不会被误杀）。
- `when` 命中 + `scope: section` → 逐节严格求值。
- 缺省 `scope` → 整文档求值（较宽松，按需选择）。

##### 6. `runtime` 属性（两级共用）

`runtime:` 标记"该处 pattern 兼职为运行时锚点"，运行时代码从部署 verify.md 读取，不再内置正则。

| 锚点           | 宿主                      | 校验                                  | 消费方                    |
| -------------- | ------------------------- | ------------------------------------- | ------------------------- |
| `roundHeading` | 组级（标记 `when`）       | `when` 须含命名组 `roundZh`/`roundEn` | clarify 轮次推导          |
| `answerField`  | 节点级（标记 `patterns`） | —                                     | clarify await-answer 判定 |
| `modelConfirm` | 节点级                    | —                                     | clarify confirmed 判定    |
| `verdict`      | 节点级                    | 每条 pattern 须含捕获组 1             | review→completed/fix 路由 |

⚠️ **警示**：带 `runtime` 属性的节点/组是运行时的唯一声明源。删除该节点或其 `runtime` 属性会导致运行时降级（fail-open）：轮次推导回退 `fresh(1)`、review 走"未声明"分支，并记 `contract_anchor_unavailable` 错误审计 + 英文 notify。**不可随意删除。**

##### 7. 注释与格式

- frontmatter 注释**仅支持整行**（`#` 开头）；不支持行尾内联注释。
- 引号内的 `#` 不受注释处理影响。
- 闭合 `---` 必须独立成行（§9.4.A）。

##### 8. 失败回流

失败明细格式 `[group:name][ruleType] detail`，走既有 `verify_fail_wake` 闭环唤醒模型修复；`verifyAttempts`/`violations` 熔断边界不变。

##### 9. 完整示例（clarify_spec/verify.md v6 形态）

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
（正文 = 人读说明，兼作 LLM 语义验证 prompt，机制不变）
```

##### 10. 行为变更清单（相对旧版）

- `## 模型确认` 节升格为 clarify verify 真实门禁（最终轮确认结果，只挂 `full-und-confirmed` 组，不逐轮检查）。
- `full-und? 理解确认：是` 旧行内形态以 or 节点保留兼容。
- 顶层 `keywords` + `mode` 通道保留解析与求值，但标记 deprecated；新模板改用 `modelRuntimeResult` 节点。
- 存量 verify.md 不迁移：重跑 `/pipeline-init` 获取新模板；含自定义 `groups` 或扁平 `fileContentPattern` 的文件受 `exists_custom` 保护（避免 init merge 静默丢弃用户内容）。
- 运行时锚点改为从部署 verify.md 读取（声明即行为）；代码侧 `CONTRACT_TOKENS` 与内置默认正则已退役。

##### 11. 诊断与错误码

| 错误码                  | 触发条件                                        |
| ----------------------- | ----------------------------------------------- |
| `group_missing_name`    | 组缺少 `name`                                   |
| `group_runtime_invalid` | 组级 `runtime` 非 `roundHeading`，或缺少 `when` |
| `node_runtime_invalid`  | 节点级 `runtime` 非法值                         |
| `anchor_validation`     | `roundHeading` 缺命名组 / `verdict` 缺捕获组 1  |

静态诊断失败 → 跳过验证（视为通过）+ TUI 提示 + audit `verify_config_skip`。运行时配置错误（EISDIR/目录/未解析占位符）→ freeze + 决策菜单。

##### 12. 坑点

- glob path 只查最新 mtime 文件。
- regex 为存在匹配语义；需 `^`/`$` 锚定。
- 规则节点若 `fileContentPattern`/`requiredFile` 无任何 path 来源（节点与文件级皆无）会被丢弃并记 `verify_frontmatter_parse_error`。
- 带 `runtime` 属性的节点不可删（见 §6 警示）。

### 9.5 破坏性命令拦截

插件维护破坏性命令黑名单，自动拦截危险操作（如 `sudo`、`rm -rf /`、`mkfs`、`dd of=/dev/` 等）。

**检测机制**：

- **模式匹配**：检查命令是否匹配预定义的破坏性模式
- **路径启发式**：检查 `rm`/`mv`/`chmod`/`chown` 是否 targeting 系统路径（如 `/etc`、`/usr`、`.git`）

**用户确认**：当 `protect.ask: true` 时，破坏性命令触发三选一对话框：

1. 按默认规则拦截（block）
2. 本次放行（allow once）
3. 本次会话放行（allow for session）

### 9.6 质量环与 8→7 阶段迁移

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

### 9.7 completionMarker 交互预检机制

对于交互式阶段（如 clarify 需要用户 full-und? 确认），配置 `verify.completionMarker` 可避免 hook 验证时序误报：

```jsonc
"clarify": {
  "verify": {
    "require": true,
    "completionMarker": ["## 模型确认", "## Model Confirmation"]
  }
}
```

**工作机制**：

1. Agent settled 触发时，若配置了 `completionMarker`，先预检需求文档（`meta.requirementDoc`）是否包含**任一**标记（字符串=单标记；数组=别名，首项为注入用的 primary）
2. **标记已落盘** → 正常执行验证流程
3. **标记未落盘** → 跳过验证、不推进阶段、**不计 verifyAttempts**（防止冻结循环）
4. 审计记录 `verify_completion_marker_pending` 事件

**设计原则**：

- 纯配置驱动，不依赖 verify.md 规则（verify.md 的 `runtime: modelConfirm` 仍用于规则求值；`completionMarker` 是 precheck 的权威来源）
- `requirementDoc` 未设置或文件读取失败 → 视为未落盘（返回 false）
- 未配置 `completionMarker`（或配置为空数组）的 stage 行为完全不变（向后兼容）
- 可选 `.pi/pipeline_loop_job.json` 可声明中英双语协议锚点；其 `modelConfirm.markers` 只在 precheck 已启用时追加接受别名，**不会**开启 precheck

---

## 10. 已初始化项目迁移指引

### 10.1 agents 目录平铺迁移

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

### 10.2 agentPath 配置迁移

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

### 10.3 stage SKILL 模板 frontmatter 同步（disable-model-invocation）

新版本为 5 个 stage SKILL 模板（`design`/`plan`/`develop`/`review`/`fix`）的 frontmatter 新增 `disable-model-invocation: true`，使 pi 不再将这些 SKILL 列入 `<available_skills>` 元数据列表（详见 §7.9.1 设计取舍）。

**影响**：已初始化项目重跑 `/pipeline-init 0` 时，默认 skip 策略不覆盖 `.pi/skills/` 已有文件，因此不会自动同步此变更。

**迁移方式**（二选一）：

1. **强制覆盖**：运行 `/pipeline-init 0` 时选择 "Force overwrite"，全部模板（含 SKILL.md）将被覆盖为最新版本。
2. **手动补键**：为 `.pi/skills/{design,plan,develop,review,fix}/SKILL.md` 的 frontmatter 各补一行 `disable-model-invocation: true`（放在 `userInvocable: false` 之后、`---` 闭合行之前）。

---

## 11. 插件架构总览

### 11.1 模块矩阵（index.ts 注册面）

| 类别     | 数量 | 模块                                                                                                                             |
| -------- | ---- | -------------------------------------------------------------------------------------------------------------------------------- |
| Hooks    | 6    | session-starter, prompt-injector, tool-guard, loop-breaker, agent-settled, session-shutdown                                      |
| Tools    | 6+1  | pipeline-state, loop-checker, stage-advancer, generate-summary, validate-summary, pipeline-handoff + pipeline-verify（条件注册） |
| Commands | 5    | pipeline-start, pipeline-quit, pipeline-resume, pipeline-status, pipeline-init                                                   |
| 事件监听 | 1    | model_select（只读记录）                                                                                                         |

### 11.2 数据流

```
RuntimeCtx ←→ SessionState (meta.json 共享)
                  ↓
            Registry (session-registry.json)
                  ↓
            Audit Log (YYYYMMDD_audit.log)
```

- **RuntimeCtx**: 每次 hook/tool/command 调用时由 buildRuntimeCtx 构造
- **SessionState**: 基于 meta.json 的共享状态源，所有 hook 通过 ctx.session.getMeta/updateMeta 访问
- **Registry**: session 到 pipelineId 的映射，子会话 JOIN 时查找父流
- **Audit Log**: JSONL 格式，按日轮转

---

## 12. Stage 流转与状态机

### 12.1 七阶段 × flowState 二维矩阵

| flowState \ stage | clarify | plan | develop | review | fix | awaiting_human | completed |
| ----------------- | ------- | ---- | ------- | ------ | --- | -------------- | --------- |
| running           | ✓       | ✓    | ✓       | ✓      | ✓   | —              | —         |
| blocked           | ✓       | ✓    | ✓       | ✓      | ✓   | ✓              | —         |
| aborted           | ✓       | ✓    | ✓       | ✓      | ✓   | ✓              | ✓         |

### 12.2 流转语义

- **正常流转**: clarify → plan → develop → review → completed（fix→review 回环）
- **Skip**: 跳过当前阶段到 nextStage，当前阶段 summary 标 skipped
- **Rollback**: 回退到 previousStage，目标阶段 summary 标 invalid
- **choose_stage**: 跳到任意阶段（二级菜单），推断链默认选中
- **override**: 通过 stage_advance 强制推进

### 12.3 产物路径矩阵

| 产物类型 | 路径                                             | 说明                                                  |
| -------- | ------------------------------------------------ | ----------------------------------------------------- |
| 需求文档 | `docs/design/*.md`                               | 用户可见交付物                                        |
| 设计简报 | `docs/design/*.md`                               | clarify 阶段产出                                      |
| 计划文档 | `docs/design/*.md`                               | plan 阶段产出                                         |
| 代码实现 | `src/**`                                         | develop 阶段产出                                      |
| 审查报告 | `docs/review/*.md`                               | review 阶段产出                                       |
| 修复代码 | `src/**`                                         | fix 阶段产出                                          |
| 阶段摘要 | `{auditDir}/{pipelineId}/{stage}.md`             | 插件内部产物                                          |
| 审计日志 | `{auditDir}/{pipelineId}/log/YYYYMMDD_audit.log` | 插件内部产物；无归属事件落入 `{auditDir}/system/log/` |

**路径约定（C17）**：业务交付物一律写入 `docs/design/` 等用户可见路径。`{auditDir}/` 仅存放插件内部产物（summary/audit/registry），不应作为业务交付目录。

### 设计交付文档命名规范（v2，201）

所有设计交付文档名由命名单一事实源 `src/core/naming/doc-naming.ts` 派生：`{reqBase}` = 需求文档 basename 去扩展名（plan 文档名将剥离尾部 `_Plan`/`_plan` 标记得到 `{reqBase}`）。

| 交付物                    | 新命名（v2）                                                     | 切换策略 / 读取兼容                                                                |
| ------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| 需求/base 文档            | `docs/design/{index}_{xxx}.md`                                   | 不变                                                                               |
| plan 文档                 | `{reqBase}_Plan.md`                                              | 硬切换（不再生成旧名）                                                             |
| develop/fix commit 文档   | `{reqBase}_Develop_Commit.md`                                    | 生成新名；读取双模式（旧 `*_commit.md` 兼容）                                      |
| design review 报告        | `Design_Review_{round}_{reqBase}_Design.md`                      | 生成新名；读取双模式（旧 `review-design-{round}-{plan名}` 兼容，含旧两种基名形态） |
| code review 报告          | `docs/review/Code_Review_{reqBase}_Develop_Commit_{index}.md`    | 生成新名；读取双模式（旧 `code_review_*` 兼容）                                    |
| design review update 回执 | `Design_Review_Update_{round}_{operationId}_{reqBase}_Design.md` | 硬切换；回执路径始终由插件派生（token `{updateReceiptDoc}`）                       |

**兼容矩阵**：凡是「读取双模式」分类，历史会话中的旧命名文件仍被扫描/引用；软件层新写入一律使用 v2 命名。verify-path-resolver 与 lifecycle-access 的保护正则同时覆盖新旧两族文件名。

---

## 13. 冻结与决策模型

### 13.1 四熔断阈值

| 熔断器                 | 阈值   | 触发条件                              |
| ---------------------- | ------ | ------------------------------------- |
| maxLoops               | 默认 3 | 连续测试失败次数                      |
| maxVerifyAttempts      | 默认 3 | 验证失败次数                          |
| DEFAULT_MAX_VIOLATIONS | 3      | 违规拦截次数                          |
| dismissCount           | 5      | ask 弹窗快速 dismiss 次数（< 1500ms） |

### 13.2 六项决策菜单

冻结时弹出（owner-only，子会话不弹）：

1. **Resume** — 继续当前阶段
2. **Skip** — 跳到 nextStage
3. **Rollback** — 回退到 previousStage
4. **Restart & New** — 重启新流（新 pipelineId，旧流存档）
5. **Abort & Exit** — 中止并退出
6. **Choose stage…**  — 二级菜单选任意阶段断点续传

**frozen-at-fix 特殊过滤**：当 pipeline 冻结在 fix 阶段时，二级菜单（Choose stage…）不含 `completed` 终态项。fix 必须先经过 review 才能进入终态（Phase 6 / 182 G5 强约束：进入 fix 必经 review）。`awaiting_human` 原本就不在二级菜单列表中。

**耗尽类冻结的附加项**：冻结原因为回环耗尽（`max_loop_cycles` / `no_progress_detected` / `design_review_budget_exhausted` / `review_loop_budget_exhausted`）时，菜单额外提供两项（详见 §19.4.1）：

- `Degraded pass (advance)` — 降级放行到回环出口（完成闸仍必须通过）
- `Reset loop budget (raises the cap)` — 只抬高上限、不清零计数，并解除该回环的再入封禁

`max_loop_cycles` 的专用菜单顺序为：`Set round budget` → `Degraded pass (advance)` → `Reset loop budget` →（有回边时）`Rewind last_round` → `Restart & New` → `Abort & Exit` → `Resume`。其余耗尽原因在原六项之后追加这两项。宿主没有 `ui.input` 时两个「填数字」项（`Set round budget` / `Reset loop budget`）一并隐藏，`advance` 保留。

### 13.3 四入口

| 入口             | 触发方式      | 说明                                                                       |
| ---------------- | ------------- | -------------------------------------------------------------------------- |
| 自动弹出         | 熔断触发      | freezeAndPrompt 直接弹                                                     |
| 重放             | session_start | frozen 流 reload/startup 时重放                                            |
| /pipeline-start  | 命令          | blocked 态就地弹菜单                                                       |
| /pipeline-resume | 命令          | frozen 态弹六项一级决策菜单；`--force-resume` 保留旧直解冻语义（逃生开关） |

#### 13.3.1 /pipeline-resume 菜单化契约（Phase 1 / 182）

- frozen 态 + 有 UI → 弹出决策菜单（owner-only，子会话不弹）
- frozen 态 + 无 UI（child 会话 / TUI 不可用）→ **保持冻结**：notify 冻结原因 + `/pipeline-resume` 提示，
  写 `resume_skipped_no_menu`（reason = `no_ui` / `child_session` / `select_error`），不静默解冻
- 菜单被流式输出打断（<1500ms 的 `undefined`）或决策未生效 → 5s 起指数退避自动重弹（封顶 60s）；
  用户 Esc（>=1500ms）后停止主动重试，下一次 agent settle 仍会重弹
- `--force-resume` flag → 跳过菜单直走旧 resume 路径（逃生开关）
- 菜单能力降级：宿主无 `ui.input` 时 `max_loop_cycles` 菜单不提供「Set round budget」与「Reset loop budget (raises the cap)」，请用 Resume（重置轮次计数）或 Restart & New；降级放行 `Degraded pass (advance)` 仍可用
- 菜单 decided 且 choose_stage → 状态栏即时同步 + 自动派发 stage executor
- awaiting_human 的 "Resume" 特例行为不变（回跳 previousStage，173-C9 语义）

---

## 14. 会话生命周期与静默模型

### 14.1 静默矩阵（Phase 2b/173 🔴-1）

**核心语义**：未 `/pipeline-start` = 插件等同不存在。

| 暴露面             | dormant 行为                  |
| ------------------ | ----------------------------- |
| session_start      | 静默（drift/预热保留）        |
| before_agent_start | 零注入零 snapshot             |
| tool_call          | 全放行（保护链一并失效 🔴-1） |
| tool_result        | 零计数                        |
| agent_settled      | 短路（compact 豁免先行）      |
| session_shutdown   | 身份审计 + 清 timer           |
| 7 tools            | 引导语                        |
| commands           | status 输出"无活跃管道"       |

### 14.2 事件表

| 事件    | 行为                                  |
| ------- | ------------------------------------- |
| startup | 仅 running 僵尸 → stale_startup abort |
| reload  | frozen → 重放菜单                     |
| quit    | aborted + user_quit → dormant         |
| fork    | 新流（不继承父流）                    |
| resume  | 恢复模型 + frozen notify              |
| new     | dormant（不建流）                     |

### 14.3 子会话 JOIN + spawnTrigger

- JOIN 成功 → 继承父流 meta（shared-source wins）
- JOIN 失败 → dormant（不代建流）
- spawnTrigger 审计字段（C15）：`pipeline_auto`（插件自动 spawn）或 `manual_or_external`（用户 @mention / 外部工具）

### 14.4 stale 新语义（Phase 3/173 🔴-2）

- **仅 running 僵尸** → stale_startup abort
- blocked/awaiting_human → 菜单重放（不再 abort）

### 14.5 迁移说明

**"未 start = 不工作"**：Phase 2b 删除了自动建流（V1 废除）。新开会话不再有 clarify 状态，需显式 `/pipeline-start <doc>` 唤醒。

**🔴-1 残余风险**：dormant 下危险命令仅靠 pi SDK 权限层兜底。用户知情选择。回退单点：`DORMANT_KEEP_PROTECTION = true`（仅恢复保护链，静默面不回退）。

### 14.6 C12 生效方式

配置修改后 `/reload` 即可生效（reload 重建扩展即重读配置，无需重启进程）。

### 14.7 子代理会话持久化与 JOIN 证据级联（204 / 决策 11）

**三个开关的真实语义**

| 开关              | 位置              | 是否生效                                                  | 出厂值 |
| ----------------- | ----------------- | --------------------------------------------------------- | ------ |
| `rememberAgents`  | `subagents.json`  | ✅ 生效（全局默认）                                        | `true` |
| `persist_session` | agent frontmatter | ✅ 生效（覆盖全局）                                        | 未声明 |
| `persistSession`  | `subagents.json`  | ❌ **无效键**（`@tintinweb/pi-subagents@0.22.0` 静默忽略） | —      |

三种会导致子代理会话 in-memory（不落盘）的情形：

1. **嵌套 spawn**——恒不落盘，与上述任何开关无关；
2. `rememberAgents: false`；
3. agent frontmatter 声明 `persist_session: false`。

`rememberAgents` 是**可选项，不是前置条件**：本插件不校验、不阻断、不改写该配置。

**in-memory 会话的事实**

- `sessionFile=""`，且 header 中无 `parentSession`；
- `registerSession()` 对空串 early-return——不写空键、不留审计；
- 因此旧的「`parentSession` 存在才算子会话」判定会把这类会话判成 dormant。

**JOIN 证据级联**

| 层  | 证据                            | 说明                                                |
| --- | ------------------------------- | --------------------------------------------------- |
| L1  | `parentSession` → registry      | 运行时父子关系，不可伪造，**优先命中即停**          |
| L2  | 首条用户消息的 `Pipeline:` 标记 | 需目标 `meta.json` 可读；审计记 `via=first_message` |
| L3  | 无证据                          | 审计 `reason=no_evidence` + 保持 dormant            |

- `session_join_parent` 审计新增 `via`（`parent_session` / `first_message`）与 `persisted`（`sessionFile !== ""`）。
- L2 只信任**格式合法（`^pipe-\d+-[a-z0-9]{6}$`）且目标 `meta.json` 可读**的标记：插件发起的 spawn（clarify / 阶段执行器）会自动携带该标记，但实现**不校验标记来源**——手写标记（例如人工 `@agent docs/design/x.md 1 Pipeline: pipe-xxx`）同样会被信任，并 JOIN 到 `pipe-xxx`。因此 L2 属**弱证据**：它能挡住「无标记的误触发嵌套 spawn」（这类仍落 L3 dormant），但不能识别伪造/手写标记；跨 pipeline 隔离的强度以 L1（`parentSession` → registry，运行时关系不可伪造）为界。审计侧对策：`session_join_parent` 的 `via` 字段可区分两种证据等级（`first_message` = 弱证据）。
- L1 命中时不读消息，旧标记不会覆盖运行时父子关系。

**关闭持久化的能力损失**

- 无法用 `/resume` 恢复该子代理会话；
- 审计缺少 `sessionFile` 链接；
- 不记录 executor binding（L2 命中的 executor overlay 保持 inert）。

**阶段产出不受影响**——JOIN 成功后 `pipeline_state` / `generate_stage_summary` / `stage_advance` / `loop_check` 均可用。

---

## 15. 断点恢复路径汇总

### 15.1 五入口统一图

```
                    ┌─ 自动弹出（熔断触发）
                    │
frozen pipeline ────┼─ 重放（session_start reload/startup）
                    │
                    ├─ /pipeline-start（blocked 态就地弹）
                    │
                    └─ /pipeline-resume（确定性解冻）
```

### 15.2 推断链（choose_stage 默认选中）

1. currentStage（awaiting_human → previousStage）
2. stageVisitOrder 末位
3. summaries 中最高 valid 段的 nextStage
4. 全失败 → 不预置默认，提示手动选

### 15.3 summaries 处置规则

- **前进跳段**（如 develop 冻结选 review）：途经段有 summary 者标 skipped
- **回退跳段**：目标段标 invalid
- **target=completed**：复用 skip→completed 的 terminal-compact 通道

### 15.4 /pipeline-resume 使用边界

- 仅解冻 blocked/awaiting_human
- 不唤醒 dormant（completed/aborted/无 meta）
- completed 唤醒需 `/pipeline-start`（D2）

---

## 16. Verify Failure Feedback Channel vs Violations Breaker

The pipeline distinguishes two categories of failures, each with its own escalation path:

### 16.1 Format Verification Failures (verify_fail_wake)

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

### 16.2 Behavioral Violations (violation_overflow, 235 D6/D7 rewritten)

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

### 16.3 Summary

| Category | Counter | Cap | At the cap | Recovery |
| --- | --- | --- | --- | --- |
| Format failures | `verifyAttempts` | `maxVerifyAttempts` (default 3) | `verify_attempt_overflow` freeze | Decision menu |
| Write-domain violations (`dynamic_write_scope` / `read_only_path`) | per-bucket `meta.violations` | `DEFAULT_MAX_VIOLATIONS` (3) | `protect_breaker_notify` audit + hint (**no freeze** by default) | Change the target; `blockedWriteBreaker: "freeze"` opts back in |
| Git/legacy violations (`git_policy` / `legacy`) | per-bucket `meta.violations` | `DEFAULT_MAX_VIOLATIONS` (3) | `violation_overflow` freeze | Decision menu |
| Bash destructive | `bash_destructive` bucket | `DEFAULT_BASH_DESTRUCTIVE_PROMPT_MAX` | nothing (advisory-only, never freezes) | — |

The counters are independent — format failures do not increment violations, and behavioral violations do not increment verifyAttempts.

## 17. 上下文压缩（pi 原生机制）

pi-pipeline **不实现**压缩；压缩完全由 pi 原生负责。本节以原生实现为准（`file:line` 零臆断），避免把「85% 触发压缩」当成固定规则。

### 17.1 权威数值与触发条件

- 默认设置：`DEFAULT_COMPACTION_SETTINGS = { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 }`
  - pi 0.84.x `dist/core/compaction/compaction.js` L74-78（源码 `core/compaction/compaction.ts`）
- 触发条件：`shouldCompact(contextTokens, contextWindow, settings) = settings.enabled && contextTokens > contextWindow - settings.reserveTokens`
  - 同文件 `shouldCompact`（dist L160-164）
- 配置键：`compaction.{enabled, reserveTokens, keepRecentTokens}`（`core/settings-manager`）
- 命令：`/compact`（手动压缩）、`/autocompact`（切换自动压缩）
- 压缩粒度：轮内（in-turn）压缩；子会话同样受该设置约束
- TUI 读数：`⇊N` 表示已压缩摘要占用的 token 数

### 17.2 纠正「85% 触发压缩」误读

触发占比由 `reserveTokens` 与模型 `contextWindow` 共同决定：

```
触发占比 = (contextWindow − reserveTokens) / contextWindow
reserveTokens = contextWindow × (1 − 触发占比)
```

`reserveTokens` 是**绝对 token 预留量**，不是百分比。用默认值 `reserveTokens=16384` 反推：

| contextWindow | 实际触发占比 |
| ------------- | ------------ |
| 128k          | ≈ 87.2%      |
| 200k          | ≈ 91.8%      |
| 256k          | ≈ 93.6%      |

因此「85% 触发」并非默认行为；要达到某个触发占比，请按公式设置 `reserveTokens`。

### 17.3 触发占比 → reserveTokens 换算表

由公式机械展开（数值由公式生成；缺省参考 16384）：

| contextWindow | 80%    | 85%    | 90%    |
| ------------- | ------ | ------ | ------ |
| 128k          | 25,600 | 19,200 | 12,800 |
| 200k          | 40,000 | 30,000 | 20,000 |
| 256k          | 51,200 | 38,400 | 25,600 |

### 17.4 最佳实践（对 verify 规则的影响）

轮内压缩会摘要早期对话文本。因此 verify 规则应**以磁盘/工具类为主**（`requiredFiles`、`requiredCommands`、`requiredGit`、`fileContentPattern` 等），**慎用**依赖 assistant 文本关键词（`keywords`）的规则——早期关键词可能已被压缩摘要，导致误判。

## 18. design-review 闭环协议（192–194）

### 18.1 闭环所有权：声明 ≠ 消费

design-review 派发的子代理（plan-review / update / develop-executor）对流水线状态**只有声明权，没有消费权**：

- 子会话内调用 `pipeline_verify` / `stage_advance` 仅登记 declaration（`declared-for-owner`，revision 递增；字节相同的重复请求走 echo 零写分支，不重复计数）；越权参数（`verifyFile` 覆盖、`skipVerify`）一律 `declaration_rejected` 且零写入。`pipeline_handoff` 为插件独占，子代理调用直接 `caller_refused`。
- 只有**受信 terminal**（生命周期事件 + 可信 agentId 与 dispatch 回执对齐）才会把 run 推进到 `awaiting-owner-tool`，并通过 `sendTrustedOwnerWake` 唤醒 owner 会话一次。
- owner 侧 `pipeline_verify` 消费 declaration：一次原子 bound exit 同时完成 `currentStage` 推进（develop 走**真实配置的 nextStage**，如 `review`）、`terminalConsumed` 标记、wake 清理与失败预算重置。

### 18.2 独立 update receipt（194 C1）

FAIL → plan 修正的回执**不再内嵌 plan 正文**：插件派生独立回执文档（`{updateReceiptDoc}`，形如 `<plan 目录>/Design_Review_Update_<round>_<operationId>_<reqBase>_Design.md`，201 Phase 4 统一命名），update prompt 的两个来源（内置默认与 YAML 自定义）均强制携带该 token。自定义 YAML 模板缺少 `{updateReceiptDoc}` 时 dispatch 以 `missing-token` **阻断**（不回退默认模板）。plan 正文出现 `## Design Review Update` 协议段将被验证拒绝；`completionMarker` 预检机制仅属于 clarify 交互阶段，**不能**用于 update 的代理验证。

**234 登记 R3（standalone receipt 的 `section:` 声明语法收紧）**：`### Changes Made` 的 `section:` 声明支持引号形式 `section:"<标题原文>"`（半角 `"` 或全角 `“”`，同对开闭；一行可含多个声明）。**含 `section:` 但引号未闭合的历史 standalone receipt 由「静默忽略」改为显式失败**（失败码 `section_quote_unclosed`，失败文案自带可照抄的合法语法样例）。未加引号的兼容层保留既有行为且标题纳入中文标点 `，。`；该兼容层的吞并噪声由 `declared_but_unchanged` 暴露（R2，见 §19）。引号内的 ASCII `, ; | — –` 全量保留；引号语法**不提供转义**（含 `"` 的标题须改用全角 `“…”`）。

### 18.3 部署预检与资源阻断

`/pipeline-init` 必须部署 design-review agent/skill 资产与 `references/design-review_spec/verify.md` 契约。资产缺失时 preflight 阻断派发：阶段停留在 `review_ready`，**零 RPC、零 operation、零 run**，重复 settle 幂等（无重试风暴）。补齐资产并重启会话后即可正常派发。

### 18.4 恢复与 terminal 身份规则

| 场景                   | 行为                                                                                                                                                                                                                                         | 审计 action                      |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| terminal 前 owner 查询 | `awaiting-terminal`，pending 提示，零副作用                                                                                                                                                                                                  | —                                |
| failed terminal        | run 停泊 `awaiting-owner`，恢复是 owner 显式决策，工具调用本身零变更                                                                                                                                                                         | `awaiting-owner-recovery`        |
| 重复 terminal          | 不重计数、不重写、不二次唤醒                                                                                                                                                                                                                 | `duplicate_ignored`              |
| 旧 run 的迟到 terminal | 与当前 identity 不匹配 → 当前记录零触碰                                                                                                                                                                                                      | `late_event_ignored`             |
| 子会话绑定旧 run       | `child-stale` 拒绝，零写入（身份一经更早 run 冻结）                                                                                                                                                                                          | `identity_frozen_by_earlier_run` |
| 同 visit 失败预算      | 执行器连续失败预算由 `DEFAULT_EXECUTOR_FAILURE_BUDGET`（默认 3）管控，与返工预算 `maxLoopCycles`（默认 5）解耦；继承 `consecutiveFailures`，达到执行器预算上限后新 run 拒绝 `budget_exhausted_same_visit`；completed terminal **不**重置预算 | —                                |

#### 18.4.1 Tuning `spawnWaitTimeoutMs` for design-review updates

`spawnWaitTimeoutMs` 现在**同时**是两个界（同一个键，两个消费者）：

- **G5/G7 的确认门等待界**：确认弹窗在子代理仍 live 时的后置等待上限；
- **235 的操作终态闸门界**：`resolveOperationLiveness` 对 `executor_run` / `dispatch_state` / `probe_unknown` 三种依据统一施加的逃逸界。

**默认值与现场事实**：默认 `120000`（`src/constants.ts:125` 的 `DEFAULT_SPAWN_WAIT_TIMEOUT_MS`）。但现场同型 update 实测约 **239s**（需求 `docs/design/235_Bug.md:248` 的时间线：15:19:24 派发 → 15:23:23 子代理完成）。因此一个"慢但合法"的 update 会先越过 120s 界：

1. 触发**一次** `design_review_operation_liveness_escape`（含 `basis` / `elapsedMs` / `timeoutMs`，按 `operationId + basis + anchor` 节流，同一 operation 只逃逸一次）；
2. 闸门降级后照常消费 → 仍读不到 plan 字节 → `paused(no-change)`；
3. **自愈口**（§3.4.2 第二个豁口）随即打开写域，下一次 settle 重新验证同一 operation 并正常收敛。

结论：**不会死锁**，代价是多一次暂停。要消掉这次多余暂停，就得把界抬到现场时长之上。

**建议**：把 `spawnWaitTimeoutMs` 设为该工程 update **观察时长的 1.5–2 倍**，并在 `pipeline_loop.json` 里**显式写明**（不要依赖默认值）。以 239s 为例 ⇒ `300000`–`500000`：

```jsonc
{
  "spawnWaitTimeoutMs": 300000   // 120s 默认 < 现场 239s 的 update；取 1.25–2× 观察值
}
```

**注意 `probe_live` 通道的上限是该值的 2 倍**（`2 × spawnWaitTimeoutMs`）：`probe_live` 每次都重采**新鲜**证据，因此拿到更宽的界，但**仍然有界**——`probeAgentState` 没有 TTL，陈旧的注册记录不得成为永久 defer 理由。抬高本键会同比抬高这条通道的上限，但不会取消它。

---

## 19. 自动托管模式（Auto Pipeline，219）

自动托管让插件在**无人值守**下跑完 `clarify → plan → design-review → develop → review → fix`：用户只维护任务文件，插件按文档队列逐份执行、每份完成后清理会话级资源并按配置起新 session，全部结束后产出汇总。

### 19.1 任务文件 `docs/jobs/*_loop.yaml` / `docs/jobs/*_loop.yml`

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

### 19.2 `/pipeline-auto` 用法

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

### 19.3 配置 overlay 与单实例锁

- overlay 在 **JSON 层**计算 → 重新 `resolvePipelineConfig` → **原地写回**共享 config（7 个 hook 在加载期捕获同一对象引用，因此零改造即生效）。磁盘上的 `pipeline_loop.json` **从不被写**。
- 映射键只有：`confirm.<stage>`（遍历映射，含 `design-review`）→ `stages.<stage>.confirm.mode`；`designReview.enabled` → `stages.plan.nextStage`（`true` 加 `plan → design-review` 支线；`false` 指向 design-review 的**后继**；缺省不改写拓扑）；`reviewFix.maxLoopsPerStage` → `maxLoops`；`reviewFix.maxRounds` → `maxLoopCycles`；`writePolicy.*` → `protect.*`（含 `writePolicy.gitModify` → `protect.gitModify`）；`verify.maxAttempts` → `maxVerifyAttempts`；`audit.autoDecisions` → `audit.autoDecisions`。`tier` / `clarify.*` / `docs.*` / `chain.*` / `stopConditions.*` / `designReview.maxRounds|onFail` / `defaults.*` / `freezePolicy` **永不**进入 config（`designReview.enabled` 的拓扑改写是唯一例外）。
- 子会话只读采纳：JOIN 成功、继承 `meta.autoJob.jobId` 之后，子会话按身份**只读**采纳同一份 `overlaySnapshot`（写入 resolve 后的值），不抢锁、不写 sidecar；job 文件 hash 漂移 → 不采纳并告警。
- `writePolicy.whitelistMiss` 是「本任务的最终口径」：阶段级 `stages.<stage>.protect.whitelistMiss` 会被**移除**，否则 Tier 1 会静默压过 job 值；回滚时按键还原。
- `applyOverlay` 按 `jobHash` **幂等**：同 hash 的重复应用只重放已记录的 `to` 值，不重算 `before`，「session_start 重放 + `--next`」不会把 auto 值烤进回滚快照。
- 锁是**进程级**（`.pi/auto_pipeline/lock.json`）：`jobA` / `jobB` 不能同时 active。僵尸锁（pid 已死）会被自动接管并审计 `pipeline_auto_lock`（`stale_reclaimed`）；存活但 token 不符 → `stale_token`，绝不抢占。
- 回滚只发生在两处且互斥：`finalizeJob`（job 结束）与 `session_shutdown` 的 `shouldRestoreOnShutdown` 门控（sidecar 非 running 且存在快照）。

### 19.4 三套独立预算

| 预算 | 来源 | 落点 | 触发时的行为 |
|---|---|---|---|
| `reviewFix.maxRounds` | job | `maxLoopCycles`（overlay） | 既有 `recordStageVisit` 冻结语义（`max_loop_cycles`） |
| `designReview.maxRounds` | job | `meta.autoJob.designReviewRounds` | 只在**派发前**（`review_ready` / FAIL 后重派）冻结；第 N 轮 PASS 照常推进到 develop，第 N+1 次派发才冻结（`design_review_budget_exhausted`） |
| `stopConditions.maxTotalLoops` | job | sidecar `counters.totalLoops`（settle 时按 `loopCycleCount` 增量派生） | 只在「发起新 develop/fix 循环」处软停（`budget_exhausted`），当前文档仍可拿到 `finalLoopGrace` 次完成机会 |
| `clarify.maxRounds` | job | sidecar 每文档 `clarifyRounds`（每次**成功派发** +1，失败回滚并审计 `clarify_round_refund`） | 达限按 `clarify.onExhausted` 分流：`stop` → 冻结（`clarify_budget_exhausted`），`self-confirm` → 强制一次 `full-und?` 收尾轮 |

> 预算互不影响：`designReviewRounds` 达限不会冻结循环预算，`totalLoops` 达限也不会冻结 design-review 轮次。结果消费路径（`review_running` / `update_ready` / `update_running`）**永不**因轮次预算冻结。

### 19.4.1 耗尽出口：`onExhausted` / `advance` / `reset_loop_budget`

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

### 19.5 软停 / 硬停：两个函数、两个 seam

| 函数 | 调用位置 | 判定 |
|---|---|---|
| `evaluateHardStop` | settle seam（`handleAutoSettle`）与冻结裁决 | 墙钟 `wallClockMs` / `stopOnBlockedReasons` / 连续验证失败（`meta.verifyAttempts >= resolveVerifyMaxAttempts(config, job)`，job 未配置 `verify.maxAttempts` 时沿用 json 的 `maxVerifyAttempts`，与验证链同源） / 冻结不可解 / 历史冻结预算；命中即**文档失败**并走收尾 |
| `evaluateLoopBrake` | 5 个「发起新 develop/fix 循环」位（`verify-advance`、`develop-transition`、`stage-advancer`×2、`pipeline-handoff`） | `totalLoops` 达限且当前文档未完成 → 先给 `finalLoopGrace`（默认 1，逐文档独立），再软停 |

- **完成态优先**：已 `completed` 的文档永不会被硬停改判为失败。
- 硬停无视 `onFailure`；软失败由 `onFailure` 决定停或继续。
- `recordStageVisit` 保持纯工具语义：所有 sidecar 写点都在 `stop-policy` / `settle-seam`，软停**不**伪装成 `visit.ok=false`。

### 19.6 收尾、失败降级与链式续跑

- `releaseSessionResources`（`/pipeline-quit` 与自动任务共用）：使 design-review 授权与执行器绑定失效、清 `sessionAllowed*`/`verify*`/`stageExitRefusal`/`pendingOwnerApprovals`/`blockedReason`、清状态栏；不写 `flowState` / `terminateReason`。
- 文档收尾 `finalizeCurrentDoc`：sidecar（含幂等凭据 `finalizeKey`）→ release → 审计 `pipeline_auto_cleanup` → notify。**不**回滚 overlay、**不**释放锁。
- job 收尾 `finalizeJob`：sidecar 终态 → release → `pipeline_auto_cleanup` + `pipeline_auto_stop` → **回滚 overlay** → **释放锁** → 汇总。
- 成功链：完成一份后仍有待跑文档 → `chain.newSession` 为真则起新 session（只派发一条 `/pipeline-auto --next`，**无 job/token 参数**；新 session 的 `session_start` 通过 sidecar 的 pending 记录自动启动下一份），被取消/抛错则**同 session 串行**，再失败才 `session_fail`；无待跑文档 → `job_completed`。串行不变量（一份文档 `running` 时绝不并发启动第二份，且不会被误判为「没活干」）由 §19.2 的 running 守卫统一保证。
- 冷启动（锁 pid 已死且残留 pending）**不会**被 `session_start` 自动回收：只提示人工执行 `/pipeline-auto --next`；`session_start` 只认「锁属于本进程」的 pending。`lock.json` 被删除或损坏（解析失败按「无锁」处理）且 sidecar 仍 `running` + pending 时同样**只提示、不动作**（`pending_lock_foreign`，`holder=none`，每个 job 只提示一次）。
- 失败链（三段降级）：① 文档收尾 → ② 硬停直接 `finalizeJob` → ③ `onFailure:stop` 终止 → ④ `onFailure:continue` 起下一份（新 session → 同 session → `session_fail`）。
- 幂等：进程内键集 + sidecar `finalizeKey` 两层，连续多次 settle 只收尾一次，且与 `docIndex` 无关。

### 19.7 人类闸门的自动应答

| 闸门 | 自动应答 |
|---|---|
| clarify 完成标记 | job 指令只要求自答并写 `答：`（不写 marker）；完成标记只由派发 `full-und?` 的那一轮写入。收尾事实（226）：`full-und?` **成功派发后**落盘 `clarifyFinalisationRound` —— 下一次 settle 走 `await-finalisation`，**不再派发**，把 settle 交还给 marker 门禁。同 agent 孪生在飞时该轮被 `pendingSpawns` **排队**：defer 时刻只记 `clarifyFinalisationQueuedRound`（同样触发 `await-finalisation`），队列真正派发成功后才提升为 `clarifyFinalisationRound`；若队列条目丢失，marker 门禁回滚预留并重派，绝不以 `clarify_marker_missing` 结案。未产出按 `clarify.onExhausted` 分流：`stop`（默认）→ 文档失败 `clarify_marker_missing`，`self-confirm` → 记 `clarifyFallbackUsed` 并经统一派发通道（`dispatchClarifyRound`）强制再派一次 `full-und?`（派发失败先复位该标记再走 `clarify_dispatch_failed` 失败路由），再次未产出 → `clarify_marker_missing` |
| plan/review confirm | 由 overlay 写 `confirm.mode: auto`，既有 confirm 守卫（先读 config 再决定是否弹窗）因此不再弹窗 |
| design-review 入口授权 | 第 4 参 `{ autoPipeline: { jobId } }`：保留 child 拒绝与前置校验，跳过 TUI 检测与确认，审计 `authorised_auto` |
| manual FAIL | auto job 下 `manual` FAIL **无菜单**：`revise-plan` 声明按 `onFail`（`auto-revise` 修订 / `stop` 硬停），`request-human` 声明一律 **stop-and-report**（`design_review_manual_fail`）；绝不伪造人工裁决（见 §19.10） |
| 写/命令对话框 | auto 活跃时：受保护路径、危险命令一律 `block`（`ask` 也**不放行**）；`whitelist_miss` 按解析后的模式：`allow` 放行，`deny`/`ask` 拦截 |
| 冻结决策 | `byReason[reason]` → 显式 `onExhausted[loop]` → `onFreeze` → 回环默认 `advance` → `stop-and-report`（§19.4.1）；`stop-and-report` **永不**回落 210 provider 链；`maxAutoResumes` 用尽即停；`set_budget` 直接按取消处理（不追加预算）；auto 活跃但 job 文件/锁记录不可读（`readActiveJobContext` 为空）时按 `stopReason: job_drift` 收尾，同样不回落 provider |

### 19.8 `pipeline_loop.json` 新增键（219 Phase 0）

| 键 | 取值 | 语义 |
|---|---|---|
| `protect.destructiveCommand` | `deny` / `ask` | 危险命令对话框的细粒度覆盖；未设置时继承 `protect.ask`（`true`→`ask`，否则 `deny`） |
| `protect.protectedPathPolicy` | `deny` / `ask` | 受保护路径写对话框的细粒度覆盖；同一继承规则 |
| `protect.whitelistAllow` | glob 列表 | 仅豁免 `whitelist_miss`（在 `deny` 分支之前生效）；受保护路径 / git policy / 越界目标**永不**豁免 |
| `protect.allowOutsideRoot`（234） | 绝对路径列表 | 允许外根集合：未设置/空 = OS 临时根（`os.tmpdir()` realpath、`/tmp`、`/private/tmp`）；非空 = **替换**（临时根不再隐含，启动写一次 `scratch_roots_replaced` 审计 + 一次性通知）。仅严格子路径可写；根本身 / glob 恒拒；`chmod`/`chown` 在治理域内（允许根子路径 / 根本身 / glob）恒拒，其余项目外路径维持 234 前行为；非法条目（相对路径 / glob 元字符 / 无法 canonicalize）启动即报错 |
| `audit.autoDecisions` | boolean（默认 `true`） | **只控制** `pipeline_auto_decision` 事件 |

继承真值表：

| 场景 | `protect.ask` | 新键 | 结果 |
|---|---|---|---|
| 存量默认 | 缺省/false | 未配置 | `deny`（与改动前逐字一致） |
| 存量弹窗用户 | true | 未配置 | `ask`（逐字一致） |
| 显式收紧 | true | `deny` | `deny`（不弹窗） |
| 显式放宽 | false | `ask` | `ask`（弹窗，仍非放行） |

**故意不读新键**的三处：越界目标（`OUTSIDE_PATH_CLASS`）、edit/write 的越界 `absPath`、`gitModify:"block"` 的 fallback gate —— 策略键（`ask`/`destructiveCommand`/`protectedPathPolicy`）依旧不治理越界目标，但越界目标现在**另有**一条 `protect.allowOutsideRoot` 早期放行通道（在对话框策略之前判定；未设置/空 = OS 临时根）。系统路径安全网（`rm/mv/chmod/chown` + 系统路径判定）与任何 `protect` **策略键**（`ask`/`destructiveCommand`/`protectedPathPolicy`）无关；唯一例外是 `protect.allowOutsideRoot` 的严格子路径 `rm`/`mv`（同 §3.2.2）。

**234 风险登记（R1/R2/R4）**：

- **R1 —— `allowOutsideRoot` 非空后 `/tmp` 静默失效**：处置为三件套 —— ① 启动期审计 `scratch_roots_replaced`（配置替换默认根时写一次，60s 进程内节流）+ 同时发一条一次性通知；② 三条 whitelist-miss FORBIDDEN 文案统一携带 `allowed outside roots: <roots>` 摘要（配置非法时回显错误原因而非空列表）。**排障口径**：`/tmp` 写被拒时**先看 `scratch_roots_replaced`**（确认配置已替换默认根）**再看 `scratch_root_config_invalid`**（确认配置值本身是否非法）。
- **R2 —— 非引号兼容层吞并**：`section:A，B，说明` 整段进标题，**不静默通过** —— 多出的 key 必然触发 `declared_but_unchanged` 噪声；提示词以引号形式为主推（§18.2 R3）。
- **R4 —— `deferred_to_owner` 期间闸门不落审计**：已由 `completion_gate_deferred`（234 新增事件，见 §7.5）补齐；**排障口径** = `completion_gate_deferred`（child 已转交）+ 4 个既有 `evaluateCompletionGate` 调用点（stage-advancer / flow-state / verify-advance / pipeline-handoff）；owner 侧过期 marker 的丢弃证据为 `auto_stop_pending_obsolete`。

### 19.9 审计事件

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

### 19.10 `confirm` 决策矩阵（auto / smart / manual × PASS / FAIL）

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

### 19.11 任务连续性（`/pipeline-auto` 之外同样生效）

`session_start` 用纯函数 `decideContinuity` 硬判定「继续 / 重跑 / 无中断」，结论写入 `meta.continuity` 并审计 `pipeline_auto_continuity`；提示词新增「任务连续性」section（`{{task_continuity}}`）只陈述结论：

1. `flowState=blocked` → `resume`（`stage` 取 `meta.currentStage`，缺失时回落 sidecar `lastStage`）
2. sidecar running 且本 session 未 settle → `resume`（新 session 先由 §19.11 末段的「身份认领」播种 meta，`stage` 同样回落 `lastStage`）
3. meta 无 `currentStage` → `none`
4. sidecar completed 且已存在 commit 文档 → `none`（供 runner 跳过）
5. 其余 → `none`

无判定（`none`）时不注入该 section，人机模式提示词与改动前逐字一致。

**崩溃后重开（身份认领）**：提示词注入受 dormant 零注入守卫约束（无 `meta` / 无 `pipelineId` 时插件完全不注入），因此 `session_start` 在「本 session 无 `pipelineId` 与 `currentStage`，且 sidecar 恰好一个 `running` job」时，用该 job **当前文档**的 `pipelineId` / `doc` / `lastStage` 认领身份：写入 `meta`（`lastStage → currentStage`，`completed` 不认领）并置 `continuity: "resume"`，审计 `pipeline_auto_meta_seeded`（`reason=crash_adoption`）。这是认领而非新建——不生成新 `pipelineId`、不写 `stageStartTime`、不注册 session；本进程正在跑该 job（`/pipeline-auto` runner）或锁被存活的他进程持有时不认领。

### 19.12 完成闸与 ASK 承接（227）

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

### 19.13 人机完成退出（221）

- 人机流水线进入 `completed` 时，插件**自动执行一次**共享 `releaseSessionResources`（与 `/pipeline-quit`、自动任务收尾同一实现）：失效 design-review 授权与执行器绑定、清 `sessionAllowed*` / `verify*` / `stageExitRefusal` / `pendingOwnerApprovals` / `blockedReason`、清状态栏，并写入一次性标记 `meta.terminalCleanupAt`。
- TUI 提示：`Pipeline completed. Run /pipeline-start <doc> to start a new round.`；审计 `pipeline_human_cleanup`。
- `completed` 仍是终态（`/pipeline-status` 显示 `completed`），不写 `aborted` / `terminateReason`；重复 settle / tool advance 不会重复清理。
- 自动任务的文档完成**不走**该路径（`finalizeCurrentDoc` 拥有它的收尾）。

### 19.14 clarify 协议锚点配置（`.pi/pipeline_loop_job.json`，221）

可选文件，用于让英文/自定义格式的需求文档端到端推进。缺失时行为与旧版逐字一致。解析顺序固定为：**job JSON → 已部署的 `verify.md` 运行时锚点 → 内置中英默认值**；解析器与注入文案使用同一份结果。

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
    "rounds": { "patterns": ["^#{1,2}\\s*第\\s*(\\d+)\\s*轮", "^#{1,2}\\s*Round\\s+(\\d+)"] },
    "answers": {
      "markers": ["答：", "Answer:"],
      "patterns": ["^\\s*答\\s*[:：]", "^\\s*Answer\\s*:"]
    },
    "verdicts": { "ready": ["ready", "已明确"], "needsClarify": ["needs-clarify", "需澄清"] },
    "modelConfirm": { "markers": ["## 模型确认", "## Model Confirmation"] }
  }
}
```

语义：

- **字面量键**（`heading` / `*Markers` / `verdicts` / `modelConfirm`）：按行/子串匹配；数组首项是注入提示使用的 **primary**。
- **pattern 键**（`questions.patterns` / `rounds.patterns` / `answers.patterns`）：正则源码（`gm` 编译）；非法 pattern 整组丢弃并 warn，回落到下一来源。
- **`answers.markers` 单独声明时同源生效**：只写 `answers.markers`（不写 `answers.patterns`）时，解析集合 = 由 markers 生成的 pattern（**在前**）+ 已部署 `verify.md` 的 `answerField`；因此提示要求写 `Confirm:` 时解析器一定接受 `Confirm:`，既有 `答：` 文档也不会失效。
- **人机链路同样读取本文件**：`agent_settled` 的 await-answer 预检与 `/pipeline-start` 的轮次/参数派生都走与 auto 链路相同的锚点解析（`resolveClarifyAnchors`），不只认 `verify.md`。
- `rounds.patterns` 会追加一条兼容 pattern `^#+\s+.*轮`（覆盖 h3 / 无“澄清” / 中文数字的既有文档），只参与匹配、不做 primary。
- 未知键、`version !== 1`、非法值只 warn，不阻断（fail-open）。
- `modelConfirm.markers` **不会**单独开启 completionMarker 预检；预检开关只看 `stages.clarify.verify.completionMarker`（缺省/空数组 = 不预检）。
- `verify.md` 的 `runtime: modelConfirm` 仍用于**规则求值**；`completionMarker` 是 precheck 的权威来源（两者不要互相合并正则）。
- design-review 报告锚点（`## Issues` / `## 问题`）本期**不在**配置范围（第 4 轮已降级为非目标）。

**既有安装升级（英文文档）**：`/pipeline-init` 选择 skip 不会改已存在的 `pipeline_loop.json`；如需英文 marker 通过 precheck，请手工把 `.pi/pipeline_loop.json` 的 `stages.clarify.verify.completionMarker` 改为数组，例如：

```jsonc
"completionMarker": ["## 模型确认", "## Model Confirmation"]
```

未修改时仍按原中文字符串运行（行为不变）。

**自定义 primary 与直接读取的模板（review 221-1）**：`.pi/references/pipeline-stage-prompt.yml` 由插件在每次注入时渲染，`{completionMarker}` / `{answerMarker}` / `{completionAliases}` / `{answerAliases}` 会按当前配置解析，**无需重新 init**。但以下两份资产是 agent 直接 `read` 的，插件不会实时渲染：

- `.pi/skills/design/SKILL.md`
- `.pi/references/clarify_template.md`

`/pipeline-init` 首次部署时会用当时的配置把占位符写成实际 marker；若之后修改了 `.pi/pipeline_loop_job.json` 的 marker，请重新执行 `/pipeline-init` 0（overwrite）或手工把这两份文件里的 `答：` / `## 模型确认` 改成你的 primary，否则 agent 可能仍按默认 marker 书写，导致 precheck 无法通过。已存在且未被覆盖的 SKILL.md（merge-only）与 skip 策略跳过的文件都适用此提醒。

**模板与命名**：`/pipeline-init` 安装 `.pi/pipeline_loop_job.json` 与 `.pi/auto_job_loop_template.yaml`（旧 `.pi/auto_job_example.yaml` 不会被删除）；任务文件必须命名为 `docs/jobs/<name>_loop.yaml` 或 `docs/jobs/<name>_loop.yml`。

## 20. 提交契约与 git 策略（225）

**提交契约判定**：部署的 `{stage}_spec/verify.md`（`.pi/references/…`）里存在 `requiredGit` 规则的阶段即"提交契约阶段"（develop / fix 默认模板已内置，Q8-A：不限于 `cleanWorkingTree`，只有 `branch` 也算）。插件为此在**内存中**为该阶段写入 `stages[stage].protect.gitModify: "allow"`（加载期注入，不改项目文件），每次提升写一条 `git_policy_contract_elevated` 审计（stage / verifySpec / from / to / globalValue / matrixDefault，同 config 同 stage 只写一次）。

**语义变化（发布说明）**：全局 `protect.gitModify: block`（或 auto job 的 `writePolicy.gitModify`）**不再约束提交契约阶段**——被要求"必须提交"的阶段必须真正具备提交能力；plan / review / clarify 等非契约阶段完全不受影响（仍为 block）。job 覆盖生效时被拦截的 git 写命令会明确提示 "Policy comes from the active auto job (writePolicy.gitModify)"。

**显式关闭**：`verify.requireCommitContract: false`（顶层全局或 `stages.<stage>.verify` 级，阶段级优先；非 boolean 会 warn 并丢弃）。契约阶段被显式关闭后，插件在下一次 prompt 注入时冻结流水线（blockedReason 精确 token `commit_contract_capability_disabled`、`pipeline_blocked` 审计、决策菜单弹出），提示解除方式：移除该开关，或从 verify 规格中删掉 `requiredGit`。

**审计事件**：`git_policy_contract_elevated` / `commit_contract_capability_disabled` / `git_write_allowed`（放行的 git 写命令）/ `git_remote_write`（放行的 push/fetch/pull，R3 处置 = 接受 + 可审计）/ `git_write_unobserved`（HEAD 变化但无放行记录，仅告警）。

**R1/R2 提交不变量（Q9-A）**：提交契约阶段的**每次 visit 首次 git 写**时采样基线（branch / HEAD / stash 数量），verify 时断言：
- `branch_drift`：阶段中途切分支 ⇒ verify 失败，纠偏文案"切回 `<branch>` 并重新提交"；
- `stash_hidden`：阶段中途 stash 导致树被"藏干净" ⇒ verify 失败，纠偏文案"`git stash pop` 后提交恢复"。
开关 `verify.requireGitInvariants`（阶段级 > 全局级 > 契约默认开）。采样 fail-open：命令失败/无 exec 不产生基线也不误判。manual 模式与 auto 同一契约判定，R1/R2 同样生效。

---

## 21. 评审回环契约与迁移（230）

### 21.1 单一语义源

"发现问题 → 修改问题 → 再次检查"的判据只写一次，落在 `references/review-loop-contract.md`（九节）：

| 小节 | 内容 |
|------|------|
| §1 | 角色分权（Finder / Fixer / Orchestrator），禁止自评自修 |
| §2 | Issue Schema（id / severity / evidence / status / summary） |
| §3 | Verdict Gate（阻断集：Blocker/High 且带 Evidence） |
| §4 | Issue Ledger（跨轮重述、id 稳定不重编号） |
| §5 | 处置词表（§5.1 代码三值；§5.2 计划五值，互斥） |
| §6 | 三道收敛门（无进展 / 同证据复现 / 轮次预算）+ `openBlocking` 口径 |
| §7 | 派发权（只有编排者派发；skill 只回 `verdict + nextStage`） |
| §8 | 产物命名（`Design_Review_{index}_{reqBase}_Design.md` / `Design_Review_Update_{index}_{operationId}_{reqBase}_Design.md` / `Code_Review_{reqBase}_Develop_Commit_{index}.md`） |
| §9 | 计划契约（每 Phase 必须给出精确命令 + 预期结果） |

三线资产（`.opencode`、`.pi`、`src/template`）的 skill / agent / report template / stage prompt 只保留"契约引用 + 宿主差异"，不再各自复述判据。运行时 verifier（`design-review-verifier` 的 `severityGate`、`fix-report-edit-verifier` 的白名单）是契约的参考实现：资产与 verifier 冲突时以 verifier 为准。

### 21.2 编排契约与失败矩阵

三份 SOP 新增 `## Review Loop Contract` 与 `## Master Agent Orchestration Contract`：

- **派发前门禁**：上一步产物存在 → 报告可解析（id / severity / evidence / ledger 齐全）→ `openBlocking` 已按本轮 `## Issue Ledger` 计算 → 三道门未命中 → 预算未耗尽；
- **载荷字段**：`stage`、`round`、期望产物路径、注入的上一轮 open id 列表、本轮范围、验收断言命令；
- **派发后验收**：路径存在 → 契约可解析 → verdict 解析 → `openBlocking` 复算 → 门状态更新；"子 agent 声称完成但产物未变"按失败处理；
- **失败矩阵**：产物缺失/路径不符 → 重派 1 次；契约非法 → 带反馈退回 1 次；同因失败 2 次 → 升级人工；连续 3 次 → 硬停；`pending_spawn_stalled` → 仅允许 1 次手动派发；回环耗尽 → 按 `onExhausted`/人工决策。

修复侧与评审侧在报告末尾输出固定两行，供编排者计算门 1/门 2：评审侧 `Open blocking: <n>` / `Open ids: <id,...|None>`，修复侧对应 `Remaining open blocking: <n>` / `Remaining ids: <id,...|None>`。

### 21.3 迁移说明（已初始化项目）

1. **旧 `sop_CN.md` 需手动删除**：`/pipeline-init` 只 copy 不 delete，升级不会自动清理 `references/sop_CN.md`（该文件已从模板移除，不再维护）。建议直接 `rm .pi/references/sop_CN.md`，或重跑 `/pipeline-init 0` 后手动删除残留。
2. **新增契约文件**：`/pipeline-init 0` 会把 `references/review-loop-contract.md` 复制到 `.pi/references/`；跳过已存在文件的策略下需手动复制或强制覆盖。
3. **旧评审报告视为 legacy**：无 id / ledger 的历史报告不迁移，也不参与新的门计算；新一轮评审从 `DR-<new round>-1` / `CR-<new round>-1` 重新建账。门读取失败时按"契约非法"退回 1 次，第二次升级人工，不会静默放行。
4. **开发仓库的漂移提示属预期**：在插件自身的开发仓库中，`references/pipeline-stage-prompt.yml`、`references/clarify_template.md`、`guide.md` 由人工维护（`.pi` 是开发资产而非部署副本），`checkTemplateDrift` 报出这些文件的漂移是预期行为，不要据此重跑 `/pipeline-init`。`references/review-loop-contract.md` 未纳入漂移检查清单（三线同源身份由 parity 测试保证）。
