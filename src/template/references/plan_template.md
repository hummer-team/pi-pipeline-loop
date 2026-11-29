# plan 模板
> 引用 <对应的功能需求文档>

## Summary
简明扼要描述解决的问题

## Phase {x} — {xx}
**注意**：{x} 从0开始;{xx} 每个phase的标题，简明扼要

**标题**：xx

### 目标
xx

### 任务
1. xx
2. xx
3. 
### 交付标准
- 编译/类型检查零错误（每个 Phase 至多一次，命令取自本项目）
- `<本 Phase 改动文件对应的 scoped 测试命令>` 全部通过
- 全量（编译/类型检查 + 全量测试）在 develop 收尾执行一次，不列入 Phase 验收

> 契约级验收断言（契约 §9）：每个 Phase 至少一条**精确命令 + 预期结果**（命令取自本项目）；stage-scoped 命令即满足；不可执行、不可观测的验收视为无效。
> "目标代码片段"仅为示意，不构成逐字实现契约。

### 单元测试目标，边界
<描述单元测试目标、边界：新增或修改的测试文件、要覆盖的行为、明确不覆盖的边界>

### Commit 遵循规范
```
feat(domain): phase {x} add BLOCKED status and optional/blockedReason fields to Task
```
