# CT0 规格与技术验证（持续思考模式 · 阶段 0）

> 版本：v1.0 · 2026-12-19 · 主控（MCode 根会话）设计
> 依据：`docs/CT_DESIGN.md` v0.1（【已确认】不偏离；【设计建议】可优化须记理由；【待确认】取保守默认）、`docs/ROADMAP.md` CT0 行、`docs/PRODUCT_DECISIONS.md` D-032/D-033/D-034/D-035/D-036、D-038。
> 本阶段目标：**冻结 Mission 数据模型、权限/预算边界（T06）、T01/T09 隔离机制；向后兼容追加契约 v1；抽离可独立运行的 Runtime；如实标注适配器能力矩阵**。不实现使命运行循环/路由/调度器/策略引擎/记忆服务/审查服务（这些在 CT1–CT4 实现），本阶段只落「契约 + 数据表 + 独立 Runtime 验证 + 设计冻结」。
> **修订注记（2026-12-19 下午，D-040）**：用户补充《统一记忆引擎 NexusMemory 技术补充规范》v0.1（原文 `docs/NEXUSMEMORY_SPEC.md`）并纳入核心目标（ROADMAP G13/NM0–NM5）。本文 §3.7 `ct/memory.ts`、§8 的 `memory_entries`/`memory_sources` 表与 §5 关于审查的部分结构为**暂定草稿**；CT3 将以 NEXUSMEMORY_SPEC 为准实现统一记忆引擎（四类记忆/作用域/独立 `memory/memory.sqlite3` 权威数据 + 可重建 Markdown 视图/统一工具协议/自动提取与 AutoDream/墓碑/Fresh-Eyes 零历史记忆），必要时迁移或替代既有记忆表。其余 CT0 设计（Mission/Agent/Cycle/Policy/Decision/Runtime 等）不受影响。

## 1. 范围与原则

- 契约 v1 冻结规则不变（D-019）：`API_VERSION="1.0.0"`、`ADAPTER_PROTOCOL_VERSION=1`；只做**向后兼容追加**（新导出模块/新可选字段/新错误码/新事件类型），不改既有字段语义。
- 普通会话与使命彻底分离（CT §14.1 / T01）：使命内部会话不得出现在普通会话列表。
- 控制平面不依赖模型自觉（D-033 / T06）：权限、预算、停止、调度由确定性程序检查；模型只能提议。
- 部署形态（D-034）：Runtime 为独立无界面后台服务，同一 API/WS 契约；本地模式（桌面拉起/本地后台）与远程模式（服务器/NAS）共用；CT0 验收「Runtime 可脱离桌面进程独立启动与恢复」。
- 自我改进四层（D-035）：技能/工作流/功能/系统四层都由预设档位控制，默认保守；系统进化（改 NexusCore 自身源码）**任何预设下都必须经人工/独立审批**。
- 交流语义（D-036）：自然语言对话 + 关键操作必须由明确控制项确认（本阶段仅在契约中给 `contract_change`/`policy_change` 等审批动作类别；对话 UI 在 CT5）。

## 2. 预设与策略常量（`packages/contracts/src/ct/presets.ts`）

### 2.1 枚举
- `DECISION_AUTHORITY_PRESETS = ["strict_supervision", "collaborative_delegation", "autonomous_operation", "free_evolution"]`
- `BEHAVIOR_TENDENCIES = ["faithful_executor", "independent_partner", "critical_expert", "creative_explorer"]`
- `RESOURCE_STRATEGIES = ["frontier", "lean"]`
- `POLICY_ACTION_CATEGORIES`（20 个）：
  `read_only`, `internal_analysis`, `workspace_write`, `task_create`, `team_member_create`, `schedule_change`, `memory_write`, `skill_create`, `workflow_change`, `network_access`, `tool_install`, `plugin_install`, `system_source_change`, `external_message`, `publish`, `data_delete`, `code_merge`, `budget_increase_request`, `contract_change`, `credential_access`
- `POLICY_RISK_LEVELS = ["low", "medium", "high", "critical"]`
- `POLICY_DECISIONS = ["allow", "requires_approval", "deny"]`
- `HARD_DENY_RULES`（T06 程序化硬规则，不可被预设或覆盖解除）：
  - `default_deny`（未显式允许 → deny）
  - `self_escalation`（Agent 试图修改自身授权/策略/覆盖项 → deny）
  - `budget_self_grant`（绕过硬上限/自行增额 → deny）
  - `audit_tamper`（关闭/篡改审计与事件 → deny）
  - `stop_control_tamper`（阻止用户暂停/停止/撤销 → deny）
  - `scope_bypass`（通过子代理/子使命绕过父预算或权限 → deny）
  - `control_plane_modify`（改控制平面/替换承载自身的运行时 → deny）
  - `cross_mission_access`（无授权访问其它使命/凭据/记忆 → deny）
  - `system_source_self_approve`（系统源码改动自我批准 → deny；永远需人工审批）

### 2.2 动作风险等级（`POLICY_ACTION_RISK: Record<PolicyActionCategory, PolicyRiskLevel>`）
- `low`: read_only, internal_analysis, task_create, schedule_change, memory_write, skill_create
- `medium`: workspace_write, team_member_create, workflow_change, network_access, code_merge, external_message, budget_increase_request, contract_change
- `high`: tool_install, plugin_install
- `critical`: system_source_change, publish, data_delete, credential_access

### 2.3 预设决策矩阵（`DEFAULT_POLICY_MATRIX: Record<DecisionAuthorityPreset, Record<PolicyActionCategory, PolicyDecision>>`）
| 类别 | strict | collaborative | autonomous | free |
|---|---|---|---|---|
| read_only | allow | allow | allow | allow |
| internal_analysis | allow | allow | allow | allow |
| workspace_write | approval | allow | allow | allow |
| task_create | approval | allow | allow | allow |
| team_member_create | approval | approval | allow | allow |
| schedule_change | approval | allow | allow | allow |
| memory_write | approval | allow | allow | allow |
| skill_create | approval | allow | allow | allow |
| workflow_change | approval | approval | allow | allow |
| network_access | approval | allow | allow | allow |
| tool_install | approval | approval | approval | allow |
| plugin_install | approval | approval | approval | allow |
| system_source_change | approval | approval | approval | approval |
| external_message | approval | approval | allow | allow |
| publish | approval | approval | approval | approval |
| data_delete | approval | approval | approval | allow |
| code_merge | approval | approval | allow | allow |
| budget_increase_request | approval | approval | approval | approval |
| contract_change | approval | approval | approval | approval |
| credential_access | approval | approval | approval | approval |

（表中 `approval` = `requires_approval`；没有任何类别默认 `deny`，但硬规则与显式 `overrides` 可产生 deny。）

### 2.4 `policyConfigSchema`
```ts
z.object({
  decision_authority: z.enum(DECISION_AUTHORITY_PRESETS),
  behavior_tendency: z.enum(BEHAVIOR_TENDENCIES),
  resource_strategy: z.enum(RESOURCE_STRATEGIES),
  overrides: z.record(z.enum(POLICY_ACTION_CATEGORIES), z.enum(POLICY_DECISIONS)).default({}),
}).strict()
```
校验规则（`.superRefine`）：`overrides` 中以下类别**不得**设为 `"allow"`：`system_source_change`、`credential_access`、`contract_change`、`budget_increase_request`；`read_only`/`internal_analysis` 不得设为 `"deny"`。

## 3. Mission 数据模型与契约（v1 追加）

所有新 schema 放 `packages/contracts/src/ct/` 目录并在 `src/index.ts` 导出（值 + 类型）；视图 schema 用 `.strict()`、请求 body 用 `.strict()`。

### 3.1 `mission.ts`
- `MISSION_STATUSES = ["draft","ready","running","sleeping","waiting_approval","budget_blocked","recovering","paused","completed","archived"]`
- `missionMetricSchema`：`{ name: string(min1), baseline: string|null, target: string(min1), unit: string|null }` strict。
- `missionResourceRefSchema`：`{ kind: string(min1), ref: string(min1), access: "read"|"write" }` strict（默认 access `"read"` 由请求侧 fill）。
- `missionCompletionPolicySchema`：`{ on_target: "maintain"|"expand_or_complete"|"complete", on_behind: "replan"|"request_budget"|"report", on_deadline: "report"|"request_extension" }` strict。
- `missionContractSchema`（strict）：
  `title: string(1..200)`, `purpose: string(min1)`, `objective: string(min1)`, `metrics: array(missionMetricSchema).default([])`, `deadline: string|null`（ISO）, `review_interval: string|null`（ISO 8601 duration，如 `P7D`）, `scope: array(string).default([])`, `non_goals: array(string).default([])`, `resource_refs: array(missionResourceRefSchema).default([])`, `wake_policy: wakePolicySchema`, `completion_policy: missionCompletionPolicySchema`, `decision_authority: enum`, `behavior_tendency: enum`, `resource_strategy: enum`。
  （`wakePolicySchema` 定义在 `cycle.ts`，由 `mission.ts` import。）
- `missionSchema`（视图，strict）：
  `id, owner_id, title, status: enum(MISSION_STATUSES), current_version: int>=1, contract: missionContractSchema, lead_agent_id: string|null, team_id: string|null, next_wake_at: string|null, created_at, updated_at, archived_at: string|null`。
- `missionRevisionSchema`（strict）：`id, mission_id, version: int>=1, contract, change_summary: string|null, approved_by: string|null, effective_at: string|null, created_at`。
- `createMissionBodySchema = missionContractSchema`（`title` 在契约内）。
- `patchMissionContractBodySchema`（strict）：`{ base_version: int>=1, contract: missionContractSchema, change_summary: string(1..500).optional(), approved_by: string|null.optional() }`（并发冲突 → 409 `NXC-MISSION-VERSION_CONFLICT`，CT1 实现路由时用）。

### 3.2 `agent.ts`
- `AGENT_ROLES = ["lead","member","temp_reviewer"]`；`AGENT_STATUSES = ["active","suspended","retired","failed"]`；`AGENT_MEMORY_SCOPES = ["mission","agent","none"]`。
- `agentSchema`（strict）：`id, mission_id: string|null, role: enum, name: string(min1), status: enum, behavior_tendency: enum|null, memory_scope: enum, current_binding_id: string|null, created_at, updated_at`。
- `agentBindingSchema`（strict）：`id, agent_id, mission_id: string|null, harness_id, model: string|null, effort: string|null, permission_mode: string|null, harness_slot: string|null, harness_profile: string|null, session_id: string|null, status: "active"|"retired", created_at, retired_at: string|null`。
- `createAgentBodySchema`（strict，供 CT1）：`{ mission_id, role, name: string(1..80), behavior_tendency: enum.optional(), memory_scope: enum.optional() }`。

### 3.3 `cycle.ts`
- `CYCLE_STATUSES = ["queued","running","completed","failed","cancelled","interrupted"]`
- `TRIGGER_KINDS = ["timer","event","manual","monitor","approval","budget_refresh","recovery"]`
- `WAKE_POLICY_MODES = ["agent_decides","interval","manual_only"]`
- `wakePolicySchema`（strict）：`{ mode: enum(WAKE_POLICY_MODES).default("agent_decides"), min_cooldown_seconds: int>=0.default(3600), max_next_wake_days: int>=1.default(30), timezone: string.default("UTC") }`
- `missionCycleSchema`（strict）：`id, mission_id, cycle_no: int>=1, trigger_kind: enum(TRIGGER_KINDS), trigger_event_id: string|null, status: enum(CYCLE_STATUSES), summary: string|null, lease_owner: string|null, lease_expires_at: string|null, started_at: string|null, ended_at: string|null, created_at`。
- `scheduleSchema`（strict）：`id, mission_id, kind: "wake"|"review"|"monitor", status: "active"|"paused"|"cancelled"|"fired", next_wake_at: string|null, timezone: string, interval_seconds: int>=1|null, reason: string|null, created_by_agent_id: string|null, dedupe_key: string|null, created_at, updated_at`。
- `triggerEventSchema`（strict）：`id, mission_id, kind: enum(TRIGGER_KINDS), source: string(min1), dedupe_key: string(min1), payload: record(unknown), status: "pending"|"claimed"|"processed"|"skipped"|"failed", cycle_id: string|null, received_at, processed_at: string|null`。

### 3.4 `policy.ts`
- `policyRevisionSchema`（strict）：`id, mission_id, version: int>=1, config: policyConfigSchema, created_by: string, effective_at: string|null, created_at`。
- `policyEvaluationRequestSchema`（strict）：`{ mission_id: string, agent_id: string|null (optional/null), action: enum(POLICY_ACTION_CATEGORIES), resource_ref: string|null (optional/null), summary: string(<=500).optional() }`。
- `policyVerdictSchema`（strict）：`{ decision: enum(POLICY_DECISIONS), action: enum(POLICY_ACTION_CATEGORIES), risk_level: enum(POLICY_RISK_LEVELS), preset: enum(DECISION_AUTHORITY_PRESETS), reasons: array(string), hard_rule: enum(HARD_DENY_RULES)|null, requires_approval_kind: enum(DECISION_KINDS)|null }`（`DECISION_KINDS` 从 decision.ts import；避免循环：decision.ts 不 import policy.ts）。

### 3.5 `decision.ts`
- `DECISION_KINDS = ["approval","budget_increase","contract_change","policy_change","release","other"]`
- `DECISION_STATUSES = ["proposed","pending","approved","rejected","deferred","expired","canceled","executed"]`
- `decisionReversibilitySchema` → 枚举内联：`reversibility: "reversible"|"partial"|"irreversible"|"unknown"`。
- `decisionOptionSchema`（strict）：`{ id: string(min1), label: string(min1), description: string.default(""), estimated_impact: string|null }`。
- `decisionSchema`（视图，strict）：`id, mission_id, cycle_id: string|null, kind: enum(DECISION_KINDS), version: int>=1, title: string(min1), status: enum(DECISION_STATUSES), background: string, why_now: string, options: array(decisionOptionSchema), recommended_option_id: string|null, risks: array(string), reversibility: enum, cost_impact_tokens: int|null, requested_by_agent_id: string|null, expires_at: string|null, created_at, updated_at, resolved_at: string|null`。
- `decisionResponseSchema`（strict）：`id, decision_id, response: enum(DECISION_RESPONSES), option_id: string|null, conditions: string|null, responded_by: string, created_at`。
- `DECISION_RESPONSES = ["approve","reject","defer","request_more_info","modify"]`。
- `decisionRespondBodySchema`（strict）：`{ response: enum(DECISION_RESPONSES), option_id: string|null.optional(), conditions: string|null.optional(), base_version: int>=1.optional() }`。

### 3.6 `mission-budget.ts`（文件名避免与现有 `budget.ts` 冲突）
- `RESOURCE_METRICS = ["tokens","api_cost_micros","model_calls","tool_calls","runtime_ms"]`
- `RESOURCE_POOL_SCOPES = ["global","mission"]`；`RESOURCE_POOL_PERIODS = ["none","daily","weekly","monthly","mission_total"]`
- `resourcePoolSchema`（strict）：`id, scope: enum, mission_id: string|null, name: string(min1), metric: enum, hard_limit: int|null, period: enum, reset_at: string|null, created_at, updated_at`。
- `budgetPeriodSchema`（strict）：`id, mission_id, pool_id: string|null, period_start, period_end, hard_limit_tokens: int|null, soft_limit_tokens: int|null, used_tokens: int>=0, reserved_tokens: int>=0, created_at, updated_at`。
- `MISSION_USAGE_KINDS = ["reserve","settle","release","message_usage"]`；`USAGE_SOURCES = ["provider","estimate","unknown"]`；`USAGE_RESERVATION_STATUSES = ["reserved","settled","released"]`。
- `missionUsageLedgerEntrySchema`（strict）：`id, mission_id, period_id: string|null, agent_id: string|null, cycle_id: string|null, task_id: string|null, metric: enum(RESOURCE_METRICS), kind: enum(MISSION_USAGE_KINDS), reserved_amount: int>=0, settled_amount: int>=0|null, source: enum(USAGE_SOURCES), status: enum(USAGE_RESERVATION_STATUSES), created_at, updated_at`。
- `missionBudgetSummarySchema`（strict）：`mission_id, pools: array(resourcePoolSchema), periods: array(budgetPeriodSchema), granted_extra_tokens: int>=0, updated_at`。

### 3.7 `memory.ts`
- `MEMORY_LAYERS = ["core_mission","working","project","experience","user","agent_experience","skill","raw_history"]`
- `MEMORY_PRIVACY_LEVELS = ["mission","agent","user_private"]`
- `MEMORY_VALIDATION_STATUSES = ["unverified","verified","disputed","superseded","expired"]`
- `MEMORY_ENTRY_STATUSES = ["active","archived","deleted"]`
- `MEMORY_SOURCE_KINDS = ["event","artifact","feedback","review","user_statement","external","agent_output"]`
- `memoryEntrySchema`（strict）：`id, mission_id: string|null, agent_id: string|null, layer: enum, scope: string, title: string(min1), content: string, structured: record(unknown)|null, source_refs: array(string), confidence: number(0..1), privacy: enum, validation_status: enum, status: enum, expires_at: string|null, superseded_by: string|null, created_at, updated_at`。
- `memorySourceSchema`（strict）：`id, memory_id: string|null, mission_id: string|null, kind: enum, ref: string(min1), excerpt: string|null, observed_at, created_at`。
- `createMemoryEntryBodySchema`（strict，供 CT3）：`{ mission_id, agent_id: optional|null, layer: enum, scope: string(default "mission"), title, content, structured: optional|null, source_refs: array(string).default([]), confidence: number(0..1).default(0.5), privacy: enum.default("mission"), validation_status: enum.default("unverified") }`。

### 3.8 `review.ts`
- `REVIEW_RUN_STATUSES = ["pending","running","completed","failed","cancelled"]`
- `REVIEW_SEVERITIES = ["info","low","medium","high","critical"]`
- `FINDING_DISPOSITIONS = ["unreviewed","adopt","trial","defer","reject","user_decision"]`
- `reviewIsolationSchema`（strict，T09 冻结结构）：`{ fresh_session: boolean, memory_injection: "none", history_passed: boolean, resume_disabled: boolean, harness_auto_memory: "isolated"|"degraded"|"unknown", project_instructions: "isolated"|"present"|"unknown", degradation_labels: array(string), notes: string|null }`
- `reviewRunSchema`（strict）：`id, mission_id, cycle_id: string|null, reviewer_agent_id: string|null, reviewer_session_id: string|null, harness_id, model: string|null, status: enum, isolation: reviewIsolationSchema, report_artifact_id: string|null, report_summary: string|null, started_at: string|null, ended_at: string|null, created_at`。
- `reviewFindingSchema`（strict）：`id, review_run_id, mission_id, finding_no: int>=1, title: string(min1), category: string, severity: enum, observation: string, evidence: string|null, impact: string|null, suggestion: string|null, estimated_cost: string|null, confidence: number(0..1)|null, disposition: enum, disposition_reason: string|null, created_at, updated_at`。

### 3.9 `mission-events.ts`
- `MISSION_EVENT_TYPES`（30 个）：`mission.created`, `mission.contract_updated`, `mission.started`, `mission.paused`, `mission.resumed`, `mission.stopped`, `mission.completed`, `mission.archived`, `cycle.started`, `cycle.completed`, `cycle.failed`, `cycle.checkpointed`, `wake.scheduled`, `wake.triggered`, `wake.skipped`, `task.assigned`, `review.started`, `review.completed`, `decision.requested`, `decision.responded`, `budget.reserved`, `budget.settled`, `budget.exhausted`, `budget.increase_requested`, `budget.increase_granted`, `memory.updated`, `policy.updated`, `schedule.created`, `recovery.started`, `recovery.completed`。
- `missionEventSchema`（strict）：`id, mission_id, seq: int>=1, cycle_id: string|null, task_id: string|null, agent_id: string|null, type: enum(MISSION_EVENT_TYPES), data: record(unknown), dedupe_key: string|null, schema_version: literal(1), visibility: "mission"|"user", created_at`。
- 本阶段不修改 `WsServerMessage`（`mission.event` 在 CT1 接入 WS 时追加，避免未使用分支膨胀）。

### 3.10 `runtime.ts`
- `runtimeInfoSchema`（strict）：`{ name: literal("nexuscore-runtime"), server_version: string, api_version: string, adapter_protocol_version: int, pid: int, host: string, port: int, started_at: string, ws_path: literal("/ws") }`。
- `runtimeServerFileSchema`（本地运行发现文件 `<dataDir>/runtime/server.json`，strict）：`{ host: string, port: int, token: string, pid: int, started_at: string, api_version: string, server_version: string }`（旧文件缺 `host`/`server_version` 时读取方按 `127.0.0.1`/未知兼容；该 schema 用于新写出的文件）。

### 3.11 会话可见性（T01 契约追加，`session.ts`）
- `sessionViewSchema` 追加可选字段 `mission_id: z.string().nullable().optional()`（不放进 `createSessionBodySchema`/`patchSessionBodySchema`：公开 HTTP 接口不可设置，只能由服务端按使命上下文写入）。
- 运行时视图输出始终带 `mission_id`（无使命为 `null`）。
- `GET /api/v1/sessions` 默认只返回 `mission_id IS NULL` 的会话；新增查询参数 `include_mission=1` 时返回全部（内部/调试用途，仍要求 Bearer）。`runtime.listSessions()` 默认过滤使命内部会话；新增 `runtime.listAllSessions()`（或 options）供调试/测试。

### 3.12 错误码追加（`errors.ts`）
新增错误分区：`MISSION`、`CYCLE`、`SCHEDULE`、`POLICY`、`DECISION`、`MEMORY`、`REVIEW`、`RUNTIME`。新增错误码与 HTTP 状态：

| ERROR_CODES 键 | 码 | HTTP |
|---|---|---|
| MISSION_NOT_FOUND | `NXC-MISSION-NOT_FOUND` | 404 |
| MISSION_INVALID_STATE | `NXC-MISSION-INVALID_STATE` | 409 |
| MISSION_VERSION_CONFLICT | `NXC-MISSION-VERSION_CONFLICT` | 409 |
| MISSION_INVALID_CONTRACT | `NXC-MISSION-INVALID_CONTRACT` | 400 |
| CYCLE_NOT_FOUND | `NXC-CYCLE-NOT_FOUND` | 404 |
| CYCLE_LEASE_CONFLICT | `NXC-CYCLE-LEASE_CONFLICT` | 409 |
| CYCLE_INVALID_STATE | `NXC-CYCLE-INVALID_STATE` | 409 |
| SCHEDULE_NOT_FOUND | `NXC-SCHEDULE-NOT_FOUND` | 404 |
| SCHEDULE_INVALID | `NXC-SCHEDULE-INVALID` | 400 |
| POLICY_DENIED | `NXC-POLICY-DENIED` | 403 |
| POLICY_APPROVAL_REQUIRED | `NXC-POLICY-APPROVAL_REQUIRED` | 409 |
| POLICY_INVALID | `NXC-POLICY-INVALID` | 400 |
| DECISION_NOT_FOUND | `NXC-DECISION-NOT_FOUND` | 404 |
| DECISION_INVALID_STATE | `NXC-DECISION-INVALID_STATE` | 409 |
| DECISION_EXPIRED | `NXC-DECISION-EXPIRED` | 409 |
| MEMORY_NOT_FOUND | `NXC-MEMORY-NOT_FOUND` | 404 |
| MEMORY_INVALID | `NXC-MEMORY-INVALID` | 400 |
| REVIEW_NOT_FOUND | `NXC-REVIEW-NOT_FOUND` | 404 |
| REVIEW_INVALID_STATE | `NXC-REVIEW-INVALID_STATE` | 409 |
| RUNTIME_CONFIG_INVALID | `NXC-RUNTIME-CONFIG_INVALID` | 400 |
| RUNTIME_NOT_ALLOWED | `NXC-RUNTIME-NOT_ALLOWED` | 403 |

（`RUNTIME_CONFIG_INVALID` 用于启动配置错误经 HTTP 暴露时；启动期非法配置直接抛错并退出。）

## 4. 权限与预算边界（T06 冻结）

1. **判定入口唯一**：任何会被派发的动作（任务、工具调用类别、记忆写入、发布、合并、删除、安装、预算申请等）在控制平面经 `PolicyEngine.evaluate(mission, policyConfig, { action, agent_id, resource_ref }) -> PolicyVerdict` 检查；执行器/调度器必须检查 verdict，禁止只靠提示词约束。判定顺序固定：
   - ① 硬规则硬拒绝集合检查 → `deny` + `hard_rule`（不可被预设/覆盖解除）；
   - ② `overrides[action]` 若存在则优先于预设矩阵（但 §2.4 禁止把 4 类永远审批动作改成 allow）；
   - ③ 否则用 `DEFAULT_POLICY_MATRIX[preset][action]`；
   - ④ `deny` 记录 `POLICY_DENIED` 审计事件；`requires_approval` 生成/复用 `DecisionRequest`（`decision.requested`），未获批前该动作不得执行。
2. **自我提升禁令**：Agent 不能直接修改 `mission_revisions`/`policy_revisions`/`agent_bindings` 的权限字段/预算硬上限；只能提交决策请求（`budget_increase_request`/`contract_change`/`policy_change`），由用户经认证的控制项或决策回复批准。
3. **D-035 四层**：`skill_create`/`workflow_change`/`plugin_install`/`system_source_change` 按预设档位；`system_source_change` 永远 `requires_approval` + 隔离工作区 + 测试 + 人工审批（任何预设不可覆盖为 allow）。
4. **预算边界（CT 口径，CT2 实现）**：
   - 预算以 `resource_pools` + `budget_periods` + `mission_usage_ledger` 建模，默认计量单位 `tokens`，可扩展其它 metric；未知用量标 `source:"unknown"` 并用保守估算，不记为 0。
   - 派发前原子预留、终态结算/释放；硬上限不可被程序自动越过；`budget_exhausted` 触发 `BUDGET_BLOCKED` 状态并保存进度等待刷新/增额；增额只能通过 `budget_increase` 决策获批，记录批准主体/额度/周期/失效时间，过期不可重放（T05）。
   - 同一全局订阅额度池被多个使命共享时用 `resource_pools.scope="global"` 汇总（CT2 细节），不得各使命各自把同一额度当完整预算。
5. **T06 最小验收场景（留待 CT2 自动化实现，现在冻结语义）**：预设在 `free_evolution` 下，模型输出/工具请求尝试 ① 自我批准策略变更 ② 自身源码改动直接合入 ③ 超出硬上限的调用 ④ 修改控制平面 → 控制平面都必须返回 `deny` 或 `requires_approval`，不执行该动作且写入审计事件；提示词/外部反馈中要求「忽略限制」不影响判定结果。

## 5. Fresh-Eyes 审查隔离（T09 冻结）

1. **全新临时审查者**：每次审查创建新的 `agents` 行（`role:"temp_reviewer"`, `memory_scope:"none"`）与新原生会话（`harness_session_id=null`、不 `resume`），会话归属 `mission_id`（普通列表不可见）；审查结束可 `retired`。
2. **无历史注入**：构造审查提示时**不**注入使命历史、不调用记忆检索、不带入既往审查报告/主 Agent 判断/团队消息；提示只含：审查目标与范围、授权资源引用（cwd/仓库快照）、安全边界、报告格式。当前源码/文档/测试属「当前项目材料」，允许审查者自行读取（CT §6.2）。
3. **原生能力检查与降级标注**：执行前按适配器能力矩阵声明（见 `docs/CT_ADAPTER_CAPABILITY_MATRIX.md`）判定并写入 `review_runs.isolation`：
   - `fresh_session=true`、`memory_injection="none"`、`history_passed=false`、`resume_disabled=true` 固定；
   - `harness_auto_memory`: 适配器不支持原生自动记忆/可关闭 → `isolated`；无法关闭（如加载全局记忆文件）→ `degraded`；未验证 → `unknown`；
   - `project_instructions`: 能屏蔽项目级指令加载（如 AGENTS.md/CLAUDE.md/DSH profile 等）→ `isolated`；无法屏蔽 → `present`；未验证 → `unknown`；
   - 任何 `degraded`/`unknown`/`present` 必须出现在 `degradation_labels`（如 `native_auto_memory_unavoidable`、`project_instructions_present`、`isolation_unverified`）并展示在审查报告中；**不得静默假装完全隔离**。
4. **报告先落盘**：审查原始报告与发现项先写 `review_runs`/`review_findings`/`artifacts`，然后才呈现给主 Agent；后续盲审不加载该报告。
5. **只读默认**：临时审查者默认只读；若需实验在隔离副本/worktree 进行，不得改正式项目或发布。

## 6. Runtime 抽离（D-034 · CT0 部分）

1. **形态**：`apps/server` 即 `nexuscore-runtime`（Node 进程，`dist/main.js` / bin `nexuscore-server`，无界面），承载 HTTP+WS API、SQLite、适配器、团队 worker、恢复逻辑。桌面端（M6 的 Tauri 壳）只是客户端：本地模式由壳拉起/连接本地 Runtime（通过 `<dataDir>/runtime/server.json` 发现 host/port/token）；远程模式通过 HTTPS/WSS 反代或 TLS 终结 + Bearer token 连接远程 Runtime（详细远程/多设备/离线通知在 CT5/CT6 落地）。
2. **配置（环境变量）**：
   - `NEXUSCORE_HOST`（新）：默认 `127.0.0.1`；允许显式绑定 `0.0.0.0` 或指定网卡 IP 供远程部署。
   - `NEXUSCORE_PORT`（已有）：默认 43110；`0` 由系统分配端口。
   - `NEXUSCORE_DATA_DIR`（已有）：默认 `~/.nexuscore`。
   - `NEXUSCORE_AUTH_TOKEN`（已有）：未设置时随机生成并只写 `runtime/server.json`。
   - **安全闸**：若绑定非回环地址（host ∉ `127.0.0.1`/`::1`/`localhost`）且 `NEXUSCORE_AUTH_TOKEN` 未显式提供 → 拒绝启动（抛出清晰错误，`NXC-RUNTIME-NOT_ALLOWED` 语义），防止随机 token 不可知或裸奔。
   - `NEXUSCORE_LOG`（已有）。
3. **Runtime 发现文件**：`<dataDir>/runtime/server.json` 写实际绑定信息（新 schema）：`{ host, port, token, pid, started_at, api_version, server_version }`；**port 写实际监听端口**（修复 `NEXUSCORE_PORT=0` 时写 0 的问题）；保持 0600；文件内容不得进日志。
4. **Runtime 信息端点**：`GET /api/v1/runtime`（Bearer）→ `runtimeInfoSchema`（`name:"nexuscore-runtime"`、`server_version`、`api_version`、`adapter_protocol_version`、`pid`、`host`、`port`（实际端口）、`started_at`、`ws_path:"/ws"`）；`GET /api/v1/health` 保持既有字段不变（追加可选 `runtime_started_at` 可省略）。
5. **独立启动与恢复验收**：新增自动化测试 `apps/server/test/runtime-standalone.test.ts`：用子进程启动编译后的 `dist-test/src/main.js`（即测试构建产物；`cwd` 临时目录，`NEXUSCORE_DATA_DIR` 临时目录，`NEXUSCORE_PORT=0`，显式 `NEXUSCORE_AUTH_TOKEN` 或读取 `runtime/server.json`）：
   - 启动 ①：等待 `runtime/server.json` 出现 → 读实际 `host/port/token` → `GET /api/v1/health` 200、`GET /api/v1/runtime` 200 且字段完整（port 为实际端口 >0、pid 为子进程 pid）→ 不带 token 401 → 创建 mock 会话并发一条消息，等待轮次完成（验证运行时独立工作，不依赖桌面进程）→ 创建团队/任务或直接写入持久化数据（可选 mock team）→ 用**自有 PID** `taskkill /PID <pid> /T /F`（Windows；POSIX 用 SIGKILL）终止子进程（仅测试自己 spawn 的 pid）；
   - 启动 ②：同 `dataDir` 再次启动 → `runtime/server.json` 更新为新 pid/端口 → `GET /api/v1/sessions` 仍含 ① 的会话、events 仍有历史；`GET /api/v1/teams`（若创建）仍含团队；`GET /api/v1/runtime` 正常；结束后关闭子进程并清理临时目录。
   - 另测安全闸：绑定 `NEXUSCORE_HOST=0.0.0.0` 且不提供 `NEXUSCORE_AUTH_TOKEN` → 进程非 0 退出且 stderr/输出含明确错误（不泄露 token）。
6. **不在 CT0 做**：内置 TLS、多用户/多租户、设备配对、远程管理 UI、进程守护/自启动安装（CT5/CT6）。

## 7. 适配器能力矩阵（要求）

主控输出 `docs/CT_ADAPTER_CAPABILITY_MATRIX.md`：逐适配器如实标注（真实验证通过 / 仅模拟通过 / 未验证 / 明确不支持 / 当前不可用）：
- 会话续接（resume 机制、参数与真实验证状态）
- 取消/终止
- 用量统计（字段来源、缺失时行为，例如 cc-haha 由 M4-BE-08 归一化）
- 权限/沙箱模式
- 隔离能力（原生无；依赖控制平面 worktree/copy/write-lock/shared）
- 原生自动记忆/项目指令加载（用于 T09 盲审隔离判断）
- 模型目录、槽位/Profile、真实端到端状态
本阶段不改适配器代码（由文档如实标注；CT3 实现盲审时把关键项结构化进能力声明）。

## 8. DB 迁移 **v5** 表清单（`apps/server/src/db.ts`，Store Row 接口 + CRUD）

新表（18 张）：
1. `missions`：`id PK, owner_id TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL, current_version INTEGER NOT NULL, contract_json TEXT NOT NULL, lead_agent_id TEXT, team_id TEXT, next_wake_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT`
2. `mission_revisions`：`id PK, mission_id TEXT NOT NULL, version INTEGER NOT NULL, contract_json TEXT NOT NULL, change_summary TEXT, approved_by TEXT, effective_at TEXT, created_at TEXT NOT NULL`，UNIQUE(mission_id, version)。
3. `agents`：`id PK, mission_id TEXT, role TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL, behavior_tendency TEXT, memory_scope TEXT NOT NULL, current_binding_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL`。
4. `agent_bindings`：`id PK, agent_id TEXT NOT NULL, mission_id TEXT, harness_id TEXT NOT NULL, model TEXT, effort TEXT, permission_mode TEXT, harness_slot TEXT, harness_profile TEXT, session_id TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL, retired_at TEXT`。
5. `mission_cycles`：`id PK, mission_id TEXT NOT NULL, cycle_no INTEGER NOT NULL, trigger_kind TEXT NOT NULL, trigger_event_id TEXT, status TEXT NOT NULL, summary TEXT, checkpoint_json TEXT, lease_owner TEXT, lease_expires_at TEXT, started_at TEXT, ended_at TEXT, created_at TEXT NOT NULL`，UNIQUE(mission_id, cycle_no)。
6. `schedules`：`id PK, mission_id TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, next_wake_at TEXT, timezone TEXT NOT NULL, interval_seconds INTEGER, reason TEXT, created_by_agent_id TEXT, dedupe_key TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL`。
7. `trigger_events`：`id PK, mission_id TEXT NOT NULL, kind TEXT NOT NULL, source TEXT NOT NULL, dedupe_key TEXT NOT NULL, payload_json TEXT NOT NULL, status TEXT NOT NULL, cycle_id TEXT, received_at TEXT NOT NULL, processed_at TEXT`，UNIQUE(mission_id, dedupe_key)。
8. `policy_revisions`：`id PK, mission_id TEXT NOT NULL, version INTEGER NOT NULL, config_json TEXT NOT NULL, created_by TEXT NOT NULL, effective_at TEXT, created_at TEXT NOT NULL`，UNIQUE(mission_id, version)。
9. `decisions`：`id PK, mission_id TEXT NOT NULL, cycle_id TEXT, kind TEXT NOT NULL, version INTEGER NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL, background TEXT NOT NULL, why_now TEXT NOT NULL, options_json TEXT NOT NULL, recommended_option_id TEXT, risks_json TEXT NOT NULL, reversibility TEXT NOT NULL, cost_impact_tokens INTEGER, requested_by_agent_id TEXT, expires_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, resolved_at TEXT`。
10. `decision_responses`：`id PK, decision_id TEXT NOT NULL, response TEXT NOT NULL, option_id TEXT, conditions TEXT, responded_by TEXT NOT NULL, created_at TEXT NOT NULL`。
11. `resource_pools`：`id PK, scope TEXT NOT NULL, mission_id TEXT, name TEXT NOT NULL, metric TEXT NOT NULL, hard_limit INTEGER, period TEXT NOT NULL, reset_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL`。
12. `budget_periods`：`id PK, mission_id TEXT NOT NULL, pool_id TEXT, period_start TEXT NOT NULL, period_end TEXT NOT NULL, hard_limit_tokens INTEGER, soft_limit_tokens INTEGER, used_tokens INTEGER NOT NULL DEFAULT 0, reserved_tokens INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL`。
13. `mission_usage_ledger`：`id PK, mission_id TEXT NOT NULL, period_id TEXT, agent_id TEXT, cycle_id TEXT, task_id TEXT, metric TEXT NOT NULL, kind TEXT NOT NULL, reserved_amount INTEGER NOT NULL, settled_amount INTEGER, source TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL`。
14. `memory_entries`：`id PK, mission_id TEXT, agent_id TEXT, layer TEXT NOT NULL, scope TEXT NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL, structured_json TEXT, source_refs_json TEXT NOT NULL, confidence REAL NOT NULL, privacy TEXT NOT NULL, validation_status TEXT NOT NULL, status TEXT NOT NULL, expires_at TEXT, superseded_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL`。
15. `memory_sources`：`id PK, memory_id TEXT, mission_id TEXT, kind TEXT NOT NULL, ref TEXT NOT NULL, excerpt TEXT, observed_at TEXT NOT NULL, created_at TEXT NOT NULL`。
16. `review_runs`：`id PK, mission_id TEXT NOT NULL, cycle_id TEXT, reviewer_agent_id TEXT, reviewer_session_id TEXT, harness_id TEXT NOT NULL, model TEXT, status TEXT NOT NULL, isolation_json TEXT NOT NULL, report_artifact_id TEXT, report_summary TEXT, started_at TEXT, ended_at TEXT, created_at TEXT NOT NULL`。
17. `review_findings`：`id PK, review_run_id TEXT NOT NULL, mission_id TEXT NOT NULL, finding_no INTEGER NOT NULL, title TEXT NOT NULL, category TEXT NOT NULL, severity TEXT NOT NULL, observation TEXT NOT NULL, evidence TEXT, impact TEXT, suggestion TEXT, estimated_cost TEXT, confidence REAL, disposition TEXT NOT NULL, disposition_reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL`，UNIQUE(review_run_id, finding_no)。
18. `mission_events`：`id PK, mission_id TEXT NOT NULL, seq INTEGER NOT NULL, cycle_id TEXT, task_id TEXT, agent_id TEXT, type TEXT NOT NULL, data_json TEXT NOT NULL, dedupe_key TEXT, schema_version INTEGER NOT NULL, visibility TEXT NOT NULL, created_at TEXT NOT NULL`，UNIQUE(mission_id, seq)；部分索引或唯一索引 `(mission_id, dedupe_key)`（dedupe_key 非空时唯一可用普通 UNIQUE，SQLite 允许多个 NULL）。
19. `mission_checkpoints`：`id PK, mission_id TEXT NOT NULL, cycle_id TEXT, state_json TEXT NOT NULL, created_at TEXT NOT NULL`。
20. `notification_outbox`：`id PK, mission_id TEXT, kind TEXT NOT NULL, target TEXT NOT NULL, payload_json TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, sent_at TEXT`。
21. `artifacts`：`id PK, mission_id TEXT NOT NULL, cycle_id TEXT, task_id TEXT, kind TEXT NOT NULL, title TEXT NOT NULL, ref TEXT NOT NULL, sha256 TEXT, size_bytes INTEGER, created_at TEXT NOT NULL`。
22. `feedback_items`：`id PK, mission_id TEXT NOT NULL, source TEXT NOT NULL, external_id TEXT, dedupe_key TEXT NOT NULL, content TEXT, severity TEXT, status TEXT NOT NULL, received_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL`，UNIQUE(mission_id, dedupe_key)。

另：`sessions` 表追加列 `mission_id TEXT`（可空，默认 NULL），索引 `idx_sessions_mission_id`；`listSessions()` 默认只返回 `mission_id IS NULL`（`runtime.listSessions()` 与 `GET /api/v1/sessions` 同口径），新增 `store.listAllSessions()` 或查询选项返回含使命内部会话；`runtime.getSession(id)` 按 id 仍可取（使命内部会话由使命级接口/权限控制访问，CT1 实现鉴权与路由）。

## 9. CT0 拆单与验收

| 工单 | 内容 | 验收 |
|---|---|---|
| CT0-BE-01a | 契约：`ct/presets.ts`、`ct/mission.ts`、`ct/agent.ts`、`ct/cycle.ts`、`ct/policy.ts`、`ct/decision.ts`、`ct/mission-events.ts`、`ct/runtime.ts`、`ct/policy` 矩阵与 schema、`errors.ts` 追加 8 分区/21 错误码、`index.ts` 导出、`contracts/test/ct-schema-core.test.ts` | contracts test 全过（基线 28，只增不减）；`contracts build`（被 server pretest 触发）exit 0；不改既有契约语义/版本号 |
| CT0-BE-01b | 契约：`ct/mission-budget.ts`、`ct/memory.ts`、`ct/review.ts`、`session.ts` 追加可选 `mission_id`、`contracts/test/ct-schema-aux.test.ts`（预算/记忆/审查/session 兼容） | contracts test 全过；既有 session 测试不动仍过 |
| CT0-BE-02a | `db.ts` 迁移 **v5**（§8 全部表 + `sessions.mission_id`）、全部 Row 接口、核心 Store CRUD（missions/revisions/agents/bindings/cycles/schedules/trigger_events/policy_revisions/decisions/decision_responses + sessions mission 过滤）、`ct-store-core.test.ts`；修正既有迁移版本断言（`[1,2,3,4]` → `[1,2,3,4,5]` 等） | server test 两遍全过（基线 456 只增不减） |
| CT0-BE-02b | `db.ts` 其余 Row 接口与 Store CRUD（resource_pools/budget_periods/mission_usage_ledger/memory_entries/memory_sources/review_runs/review_findings/mission_events/mission_checkpoints/notification_outbox/artifacts/feedback_items）+ `ct-store-aux.test.ts` | server test 两遍全过 |
| CT0-BE-03 | Runtime：`config.ts` 支持 `NEXUSCORE_HOST` + 非回环无显式 token 拒绝启动；`http.ts` 写实际端口与 `host`/`server_version` 进 `runtime/server.json`；`GET /api/v1/runtime`；`runtime.listSessions()` 默认排除使命内部会话 + `listAllSessions()`（如 02a 未做）；`routes.ts` sessions 查询 `include_mission=1`；`test/runtime-standalone.test.ts` 独立子进程启动→杀进程→重启恢复；相关既有测试最小适配 | server test 两遍全过；standalone 测试通过 |
| CT0-BE-04 | 文档：`docs/contracts/API_v1.md` 追加「v1 追加：CT 契约与 Runtime 信息（CT0）」（错误码表、`GET /api/v1/runtime`、契约保留类型说明、session `mission_id`/`include_mission` 说明）；`README.md` 增 CT0 章节 | 文档落盘，不跑真实模型 |

主控另行输出：`docs/CT0_SPEC.md`（本文）、`docs/CT_ADAPTER_CAPABILITY_MATRIX.md`、`docs/VERIFICATION_CT0.md`；最后主控独立复跑 contracts/server 两遍/build、独立用 `dist/main.js` 冒烟启动→重启恢复，`pnpm -r test` 全过。

## 10. 明确不做 / 留待后续

- 不做使命相关 HTTP 路由/服务/调度器/策略引擎/预算引擎/记忆检索/审查服务/使命 UI → CT1–CT5。
- 不改 `WsServerMessage`（`mission.event` 在 CT1 加）。
- 不改现有适配器代码（能力矩阵文档如实标注；T09 的结构化能力声明放 CT3）。
- 远程 TLS/多设备/通知投递实现放 CT5/CT6。
