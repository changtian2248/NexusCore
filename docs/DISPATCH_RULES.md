# 模型 / Harness 分工规则引擎（工作包 9.2）

将“某类任务或路径该派给哪个执行器/模型/成员”从聊天指令提升为产品内可编辑、可追溯的数据（数据库迁移 v22：`dispatch_routing_rules`）。

## 规则结构（Schema）

每条规则包含：

- 选择条件（至少填一项）：`task_kind`（如 `ui`、`backend`、`docs` 或 `*`）、`path_globs`（复用 `isolation/scope.ts` 的 glob 语义，自动归一 Windows 反斜杠）。
- 路由目标（至少填一项）：`target_harness_id`、`target_model`、`target_member_name`。
- 控制字段：`enabled`、`priority`（降序，先命中者生效）、`reason`。

## 派单行为

- `DispatchService.recommend()` 收集 `body.paths`（未传则取任务 `writable_scope`）与 `task_kind`，按优先级选第一条命中的启用规则。
- 命中目标的可行候选获得明确加权（`+100`）并记录理由与 `decision.matched_rule`；未命中候选仍保留为备选，目标不可用或冷却时诚实降级回退。
- 规则新增、修改、停用、删除后无需重启，下一次派单立即生效。

## 接口与 CLI

- `GET /api/v1/dispatch/rules` ↔ `nexuscore dispatch rules`
- `POST /api/v1/dispatch/rules` ↔ `nexuscore dispatch rule-create`
- `GET /api/v1/dispatch/rules/:ruleId`
- `PATCH /api/v1/dispatch/rules/:ruleId` ↔ `nexuscore dispatch rule-update <rule-id>`
- `DELETE /api/v1/dispatch/rules/:ruleId` ↔ `nexuscore dispatch rule-delete <rule-id>`
- `POST /api/v1/dispatch/rules/match` ↔ `nexuscore dispatch rule-match`

## 视图层交接点（留给 Astra）

- 在团队设置或调度页提供分工规则表格（优先级、启停开关、任务类型、路径 glob、目标执行器/模型/成员、原因）及新增/编辑/删除/试匹配表单，直接调用上述 `/api/v1/dispatch/rules*` 接口；派单决策卡片展示 `decision.matched_rule`。
