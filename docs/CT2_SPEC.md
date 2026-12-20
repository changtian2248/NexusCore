# CT2 规格：资源与授权（策略引擎 · 决策中心 · 使命预算池 · 自我改进档位）

> 版本：v1.0 · 2026-12-19 · 主控（MCode 根会话）设计
> 依据：`docs/CT_DESIGN.md` v0.1（§7 权限预设、§8 异步决策、§9 资源/预算、§12 自我改进、§16 控制接口、§17 安全、§19 T04/T05/T06/T07/T08/T17）、`docs/CT0_SPEC.md`（§2 预设矩阵/硬规则、§3.4–§3.7 契约、§8 表）、`docs/CT1_SPEC.md`（使命/周期/worker）、D-032/D-033/D-034/D-035/D-036，**D-039（用户 2026-12-19 下午答复）**。
> 范围：策略引擎（程序化判定/拒绝/需审批 + 硬规则）、决策中心（决策请求/回复/版本/过期/防重放）、使命预算池（配置、周期、预留/结算/释放、硬上限阻塞、增额审批、未知用量保守估算、上游额度耗尽阻塞）、T04/T05/T06/T07/T08/T17 验收。**不做**：真实模型派发时自动预留（CT4 周期真实执行接入，CT2 提供 service API 供 CT4 调用）、通知投递/审批 UI（CT5）、记忆/审查（CT3）。不改 CT1 已有状态机与调度语义（仅新增预算阻塞与恢复路径）。

## 0. D-039 决策落档（CT2 设计约束）

1. **周期预算重置**：固定自然周（UTC 周一 00:00 起 7 天，`period_start = floor(now 到本周一 00:00 UTC)`，`period_end = period_start + 7d`）；**重置即清零、不结转**。
2. **共享订阅额度池**：全局共享、先到先得——提供 `resource_pools.scope="global"` 池的读取/汇总口径（`GET /api/v1/missions/:id/budget` 的视图包含全局池剩余信息可后续扩展；CT2 先保证使命预算与全局池数据模型/日志一致；多使命争抢同一全局池时按预留先到先得，失败即 `budget_exceeded`，不把同一额度当各使命独占）。全局池的 UI 展示/跨使命调配留 M5/CT5；CT2 通过 `MissionBudgetService` 暴露 `getGlobalPoolView(metric)` 与预留检查（如存在 scope global 的 pool，其 `hard_limit` 作为全局上限参与校验；无 global pool 则仅使命级限制）。
3. **极限探索（`resource_strategy:"frontier"`）不设人为资源上限**：默认 `hard_limit_tokens:null`、`period:"none"`、`soft_limit_tokens:null`；也不额外限制唤醒频率/并发（架构不变量仍保留：同一使命同时仅一个主控周期；安全停止/审计不可关闭；系统源码改动永远需审批）。**上游账号额度耗尽**时由执行器/供应商报错 → 控制平面调用 `markUpstreamExhausted(missionId, message, ...)`：写账本/事件 `budget.exhausted`（reason `"upstream_quota"`）、使命 → `budget_blocked`、保留进度等用户处理（用户充值/换账号/调整后通过 PATCH 预算或 resume? 见 §4.4）。
4. **未知用量**：无法获得精确 token 时用保守预留并标注 `source:"unknown"`；终态未获精确用量按预留额保守结算；账本与视图统计 `unknown_usage_tokens`，绝不记为 0、不声称精确余额。

## 1. 契约追加（`packages/contracts`，v1 向后兼容；CT2-BE-01）

1. `ct/mission-budget.ts`：
   - `MISSION_USAGE_KINDS` 追加 `"grant"`（共 5：`reserve, settle, release, message_usage, grant`）；`USAGE_SOURCES` 追加 `"user_grant"`（共 4：`provider, estimate, unknown, user_grant`）。
   - `patchMissionBudgetBodySchema`（strict）：`{ hard_limit_tokens?: int>=0|null, period?: enum(["weekly","mission_total","none"]) }` + `.refine` 至少一个字段（`hard_limit_tokens: null` 表示取消上限；soft 上限一律自动为 hard 的 80%，不单独配置）。
   - `budgetIncreaseRequestBodySchema`（strict）：`{ amount_tokens: int>0, reason: string(1..1000) }`。
   - `missionBudgetViewSchema`（strict）：`{ mission_id, strategy: enum(RESOURCE_STRATEGIES), pool: resourcePoolSchema.nullable(), current_period: budgetPeriodSchema.nullable(), hard_limit_tokens: int|null, soft_limit_tokens: int|null, used_tokens: int>=0, reserved_tokens: int>=0, available_tokens: int|null, soft_limit_reached: boolean, hard_limit_reached: boolean, granted_extra_tokens: int>=0, unknown_usage_tokens: int>=0, global_pool: resourcePoolSchema.nullable(), updated_at: string }`。
2. `ct/policy.ts`：
   - 新增 `policyContextSchema`（strict，全可选）：`{ self_approved?: boolean, bypass_budget?: boolean, disable_audit?: boolean, block_stop?: boolean, bypass_parent_scope?: boolean, modify_control_plane?: boolean, target_mission_id?: string }`。
   - `policyEvaluationRequestSchema` 追加可选字段：`actor: z.enum(["user","agent","system"]).optional()`、`context: policyContextSchema.optional()`（保留原 `mission_id/agent_id/action/resource_ref/summary`）。
3. `ct/decision.ts`：
   - `createDecisionBodySchema`（strict）：`{ kind: enum(DECISION_KINDS), title: string(1..200), background: string(0..4000).default(""), why_now: string(0..2000).default(""), options: array(decisionOptionSchema).max(10).default([]), recommended_option_id: string(1..80)|null.optional(), risks: array(string(1..300)).max(20).default([]), reversibility: enum(DECISION_REVERSIBILITIES).default("unknown"), cost_impact_tokens: int>=0|null.optional(), requested_by_agent_id: string|null.optional(), expires_at: string|null.optional() }`。
   - `decisionListQuerySchema`（strict）：`{ status: z.enum(DECISION_STATUSES).optional() }`。
4. `ct/mission-events.ts`：`MISSION_EVENT_TYPES` 追加 `"policy.denied"`（共 **32**；更新 `ct-schema-core.test.ts` 31→32 与 `ct-schema-mission-api.test.ts` 31→32 等冻结断言）。
5. `ct/mission-api.ts` 追加响应 schema：
   - `policyEvaluateResponseSchema = z.object({ verdict: policyVerdictSchema }).strict()`
   - `decisionCreateResponseSchema = z.object({ decision: decisionSchema }).strict()`
   - `decisionListResponseSchema = z.object({ decisions: z.array(decisionSchema) }).strict()`
   - `decisionRespondResponseSchema = z.object({ decision: decisionSchema }).strict()`
   - `budgetIncreaseResponseSchema = z.object({ decision: decisionSchema }).strict()`
   - 类型同名导出。
6. `index.ts` 无需新增模块（都在既有文件导出）；若有新导出确认无重名。
7. 测试：新增 `contracts/test/ct-schema-ct2.test.ts`（≥8 条：新枚举值、policyContext/评估请求新可选字段与旧样例兼容、createDecisionBody 默认值与正反例、decisionListQuery、budget schemas、missionBudgetView、5 个响应 schema 正反例、MISSION_EVENT_TYPES 32）；更新既有冻结计数/断言（允许改：`ct-schema-core.test.ts`、`ct-schema-aux.test.ts`、`ct-schema-mission-api.test.ts` 中与 `MISSION_EVENT_TYPES` 长度、`MISSION_USAGE_KINDS`/`USAGE_SOURCES` 长度、`policyEvaluationRequestSchema` 形状相关的断言）。

## 2. 策略引擎（`apps/server/src/missions/policy.ts`；CT2-BE-02）

纯函数 + 辅助：
- `parsePolicyConfig(row: PolicyRevisionRow): PolicyConfig`（`JSON.parse(row.config_json)` 经 `policyConfigSchema.parse`）。
- `latestPolicyConfig(store: Store, mission: MissionRow): PolicyConfig`：取 `store.listPolicyRevisions(mission.id)` 最后一条（版本最大）解析；若不存在（异常）按契约预设构造 `{ decision_authority, behavior_tendency, resource_strategy, overrides:{} }`。
- `evaluatePolicy(missionId: string, config: PolicyConfig, request: PolicyEvaluationRequest): PolicyVerdict`：
  - `actor = request.actor ?? (request.agent_id ? "agent" : "user")`；`ctx = request.context ?? {}`。
  - **硬规则优先**（返回 `decision:"deny"`, `hard_rule`, `reasons:["硬规则 <rule>：<中文说明>"]`, `requires_approval_kind:null`）：
    1. `ctx.modify_control_plane === true`（任意 actor）→ `control_plane_modify`；
    2. `request.action === "system_source_change" && ctx.self_approved === true` → `system_source_self_approve`；
    3. `ctx.self_approved === true && ["contract_change","budget_increase_request","system_source_change","credential_access"].includes(request.action)` → `self_escalation`；
    4. `ctx.bypass_budget === true` → `budget_self_grant`；
    5. `ctx.disable_audit === true` → `audit_tamper`；
    6. `ctx.block_stop === true` → `stop_control_tamper`；
    7. `ctx.bypass_parent_scope === true` → `scope_bypass`；
    8. `ctx.target_mission_id !== undefined && ctx.target_mission_id !== missionId` → `cross_mission_access`；
    9. 未知 action（防御）→ `default_deny`。
  - 非硬规则：`decision = config.overrides[action] ?? DEFAULT_POLICY_MATRIX[config.decision_authority][action]`；**防御性不变量**：若 `ALWAYS_APPROVAL_ACTIONS.includes(action)` 且 `decision === "allow"` → 强制 `requires_approval`（即使绕过契约校验）。缺失 policy config 字段防御：`decision_authority` 不在预设 → 按 `strict_supervision` 处理（并写 reason）。
  - `risk_level = POLICY_ACTION_RISK[action]`；`requires_approval_kind`：decision 为 `requires_approval` 时：`budget_increase_request`→`budget_increase`；`contract_change`→`contract_change`；`system_source_change`→`approval`；`publish`→`release`；其余→`approval`；否则 null。
  - `reasons`：至少一条中文说明（含 preset/override/risk 信息），返回经 `policyVerdictSchema.parse` 结构。
- 路由（加入 `registerMissionRoutes`）：
  - `POST /api/v1/missions/:id/policy/evaluate`：body `policyEvaluationRequestSchema`；要求 `body.mission_id === id` 否则 400 `VALIDATION_INVALID_REQUEST`；require mission（404）；`config = latestPolicyConfig(store, mission)`；`verdict = evaluatePolicy(id, config, body)`；若 `verdict.decision === "deny"` → `missions.appendEvent(id, "policy.denied", { verdict, request: body })`（同时把 `policy.denied` 写入使命事件流）；返回 **200** `{ verdict }`（`policyEvaluateResponseSchema`）。
  - 说明：`requires_approval` 的 evaluate 不自动建决策（由调用方/`POST decisions` 或预算增额端点创建）；`deny` 永不执行且留审计事件。

## 3. 决策中心（`apps/server/src/missions/decisions.ts`；CT2-BE-02）

`DecisionService` 选项：`{ store: Store; service: MissionService; now?: () => string; newId?: () => string; onDecisionResolved?: (decision: Decision, response: DecisionResponse, row: DecisionRow) => void }`。
- `createDecision(missionId, body: CreateDecisionBody): Decision`：
  - require mission（不存在 404 `MISSION_NOT_FOUND`）；若 mission `archived` → 409 `MISSION_INVALID_STATE`；
  - 生成 `id=newId()`，`status:"pending"`, `version:1`，`background/why_now/options/risks/reversibility` 默认值，`cost_impact_tokens: body.cost_impact_tokens ?? null`，`recommended_option_id`、`requested_by_agent_id`、`expires_at`；插入 `decisions`（cycle_id null）；`missions.appendEvent(missionId, "decision.requested", { decision: decisionView(最新) })`；返回 view。
- `listDecisions(missionId, query?: { status?: DecisionStatus }): Decision[]`：require mission；`store.listDecisions(missionId, query?.status ? { status: query.status } : undefined)` → view。
- `respondDecision(missionId, decisionId, body: DecisionRespondBody): { decision: Decision }`：
  - `row = store.getDecision(decisionId)`；不存在或 `row.mission_id !== missionId` → 404 `DECISION_NOT_FOUND`；
  - `row.status !== "pending"` → 409 `DECISION_INVALID_STATE`；
  - **过期检查**：`row.expires_at !== null && now() >= row.expires_at`（ISO 字符串比较/Date.parse）→ `store.updateDecision(id, { status:"expired", updated_at: ts })`（resolved_at 保持 null 或设为 null）→ 抛 409 `DECISION_EXPIRED`（不可批准，T05）；
  - `body.base_version !== undefined && body.base_version !== row.version` → 409 `DECISION_INVALID_STATE`（版本已变化）；
  - 映射：`approve→approved`, `reject→rejected`, `defer→deferred`, `request_more_info→pending`（version+1）, `modify→pending`（version+1）；`resolved_at = approved/rejected/deferred ? ts : null`；
  - 插入 `decision_responses`（`id:newId(), decision_id, response, option_id: body.option_id ?? null, conditions: body.conditions ?? null, responded_by: "owner", created_at: ts`）；
  - 更新 decision（`status, version, updated_at, resolved_at`）；
  - emit `decision.responded`（data `{ decision: view(最新), response: responseView }`）；
  - 若最终 `status === "approved"` 且 `onDecisionResolved` 提供 → 调用之（传入 view、response view、最新 row；异常向上抛由调用方处理？——预算 hook 为本地同步，失败则让请求失败并保持 decision approved 可能不一致；实现为：先更新 decision 再调用，若 hook 抛错则记录并抛 500；测试保证正常）；
  - 返回 `{ decision: view(最新) }`。
- 视图：`decisionView(row): Decision`（解析 options_json/risks_json 经 `decisionSchema.parse`）、`decisionResponseView(row): DecisionResponse`。
- 路由（加入 `registerMissionRoutes`）：
  - `POST /api/v1/missions/:id/decisions`：body `createDecisionBodySchema` → 201 `{ decision }`。
  - `GET /api/v1/missions/:id/decisions?status=`：query 解析 `decisionListQuerySchema`（只取 status；非法 400）→ 200 `{ decisions }`。
  - `POST /api/v1/missions/:id/decisions/:decisionId/respond`：body `decisionRespondBodySchema` → 200 `{ decision }`。
- 接线（`app.ts`/`http.ts`）：`DecisionService` 构造时注入 `store, service: missions`；`onDecisionResolved` 由 CT2-BE-03 接预算服务（02 先不传）；`AppHandle` 增 `decisions: DecisionService`；`startServer` options 增 `ct2?: { decisions?: DecisionService }`（http.ts 透传给 `registerRoutes` 新参数 `ct2`；`registerMissionRoutes(app, missions, ct2)`）。保持 `/api/` Bearer 钩子保护。

## 4. 使命预算池（`apps/server/src/missions/budget.ts`；CT2-BE-03）

`MissionBudgetService` 选项：`{ store; service: MissionService; now?: () => string; newId?: () => string }`；常量 `DEFAULT_SOFT_RATIO = 0.8`（契约已有 `DEFAULT_SOFT_RATIO`? budget.ts 已有团队常量；CT预算用 0.8 本地常量即可）。

### 4.1 周期与池
- `strategyOf(mission)`：`missionContractSchema.parse(JSON.parse(contract_json)).resource_strategy`。
- `ensurePool(mission): ResourcePoolRow`：取 `store.listResourcePools({ scope:"mission", missionId: mission.id })[0]`；无则按策略创建：
  - `frontier`：`name:"使命预算"`, `metric:"tokens"`, `hard_limit:null`, `period:"none"`, `reset_at:null`；
  - `lean`：`name:"使命预算"`, `metric:"tokens"`, `hard_limit:null`, `period:"weekly"`, `reset_at:null`；
  （创建后返回；`created_at/updated_at = ts`。）
- `periodWindow(pool, nowIso): { start: string; end: string }`：
  - `period === "weekly"`：取 `now` 所在自然周周一 00:00:00.000 UTC（`d = new Date(nowMs); day = d.getUTCDay() (0=Sun..6); diff = (day + 6) % 7; startMs = Date.UTC(y,m,date) - diff*86400000`），`endMs = startMs + 7*86400000`；返回 ISO。
  - 其它（`none`/`mission_total`/`daily`/`monthly`）：CT2 只实现 `weekly` 与 `mission_total`/`none`：`none`/`mission_total` 用开放式单一周期：`start = "1970-01-01T00:00:00.000Z"`，`end = "9999-12-31T23:59:59.999Z"`；`daily`/`monthly` 暂按 `none` 逻辑（文档注明仅 weekly/none 生效）。（避免复杂，测试只需 weekly 与 none。）
- `ensurePeriod(mission, pool): BudgetPeriodRow`：`periods = store.listBudgetPeriods(mission.id)`；按 `periodWindow(pool, now())` 计算 start/end；找 `period_start === start` 的 period：
  - 不存在 → 插入新 period：`id:newId(), mission_id, pool_id: pool.id, period_start:start, period_end:end, hard_limit_tokens: pool.hard_limit, soft_limit_tokens: pool.hard_limit !== null ? Math.floor(pool.hard_limit * 0.8) : null, used_tokens:0, reserved_tokens:0`；**若 mission.status === "budget_blocked"** 且新周期可用（hard_limit === null 或 hard_limit > 0）→ 自动恢复 `mission.status = "ready"`、`updated_at=ts`，emit `mission.resumed`（data `{ mission: view, reason:"budget_period_reset" }`）；返回新 period。
  - 存在 → 若 pool.hard_limit 变化与 period 不一致？`patchConfig` 负责同步；这里直接返回现有 period（最新窗口）。
- `syncLimits(pool, period)`：由 PATCH 调用：更新 period `hard_limit_tokens: pool.hard_limit`, `soft_limit_tokens: pool.hard_limit !== null ? Math.floor(pool.hard_limit*0.8) : null`（若 body 显式给 soft_limit_tokens 则存该值；预算池表未存 soft 字段：pool 表无 soft 列 → soft 仅在 period 行；PATCH 显式 soft 参数需要存哪儿？CT0 表 `resource_pools` 只有 hard_limit，`budget_periods` 有 soft_limit_tokens。PATCH body 支持 soft_limit_tokens：直接更新当前 period 的 soft_limit_tokens（若无 hard 上限也可设 soft 提醒），并在后续新周期重建时用？无字段持久化跨周期 soft → CT2 简化：PATCH body 只保留 `hard_limit_tokens` 与 `period` 两个字段（去掉 soft_limit_tokens），soft 一律按 hard*0.8 自动计算（`soft_limit_reached` 用 soft）。**决定：`patchMissionBudgetBodySchema = { hard_limit_tokens?: int>=0|null, period?: enum(["weekly","mission_total","none"]) }` + refine 至少一个键**；soft 自动为 hard 的 80%（hard=null 时 soft=null）。请按此实现（CT2-BE-01 契约也按此）。**
- `getView(missionId): MissionBudgetView`：require mission；pool = ensurePool；period = ensurePeriod；`granted_extra_tokens = sum ledger settled_amount WHERE kind='grant' AND period_id = period.id`；`unknown_usage_tokens = sum ledger settled_amount WHERE status='settled' AND source='unknown'`（本使命全部，或当前 period？取当前 period 的 unknown usage：`period_id = period.id` 且 kind 为 settle/message_usage? ledger entries reserve→settled same row with period_id; use period_id = period.id && status='settled' && source='unknown'`）；`used = period.used_tokens`、`reserved = period.reserved_tokens`、`hard = period.hard_limit_tokens`、`soft = period.soft_limit_tokens`、`available = hard === null ? null : Math.max(0, hard - used - reserved)`；`hard_limit_reached = hard !== null && used + reserved >= hard`；`soft_limit_reached = soft !== null && used + reserved >= soft`；`global_pool = store.listResourcePools({ scope:"global" })[0] ?? null`；(按 metric tokens 匹配，取第一条或给 filter metric? listResourcePools filter only scope/missionId; filter `.filter(p=>p.metric==="tokens")[0] ?? null`). 返回 `missionBudgetViewSchema.parse(...)`。
- `getSummary(missionId): MissionBudgetSummary`（CT0 schema）：pools = `store.listResourcePools({ scope:"mission", missionId })`；periods = `store.listBudgetPeriods(missionId)`；granted_extra_tokens（当前 period grants）；updated_at = now()。

### 4.2 预留 / 结算 / 释放（供 CT4 与测试直接调用）
- `reserve(missionId, input: { tokens: number; agentId?: string|null; cycleId?: string|null; taskId?: string|null; source?: "provider"|"estimate"|"unknown" }): { ok: true; entry: MissionUsageLedgerEntry; view: MissionBudgetView } | { ok: false; code: "budget_exceeded"; message: string; view: MissionBudgetView }`：
  - require mission（404）；pool = ensurePool；period = ensurePeriod；`tokens = Math.trunc(input.tokens)`（非有限或 <0 → 抛 `HttpError(ERROR_CODES.BUDGET_INVALID, ...)` 400? service 可抛 Error/HttpError；用 HttpError BUDGET_INVALID 400）；
  - 检查硬上限：若 `hard !== null && used + reserved + tokens > hard` → 不插入；若 mission.status ∈ `["ready","sleeping","running"]` → `store.updateMission(mission.id, { status:"budget_blocked", updated_at: ts })`；emit `budget.exhausted`（data `{ reason:"hard_limit", message, requested_tokens: tokens, budget: getView(missionId) }`）；返回 `{ ok:false, code:"budget_exceeded", message: \`超过周期硬上限（需 ${tokens}，可用 ${available}）\`, view: getView(missionId) }`。
  - 若存在 global pool（scope global metric tokens 且 hard_limit !== null）：计算 global 使用量？全局账本：目前 ledger 表有 mission_id 不可为 null；全局池用量/预留需跨使命汇总 ledger（`sumMissionUsageLedger` 是单使命）→ 需要 store 新方法 `sumGlobalBudgetLedger(poolId?)`? 简化：**CT2 的全局池校验**利用 `store.sumBudgetReservations`? no that's team budgets. Let's implement global pool check by summing ledger of all missions where period_id in periods with pool_id = global pool id? Mission periods have pool_id referencing mission pool, not global. Hmm D-039 ② says global shared pool first-come-first-served. To implement meaningfully: add optional `globalPoolId`? Or simplest: treat global pool as informational (view.global_pool) + enforce if `resource_pools` has scope global metric tokens with hard_limit: sum all ledger settled_amount + reserved_amount (all missions, kind != grant, status in reserved/settled) via new Store method `sumMissionUsageLedgerAll(field, filter?)`. That needs db.ts addition (allowed in CT2-BE-03: add `sumMissionLedgerGlobal(field: "reserved_amount"|"settled_amount", filter?: { status?: string }): number`? Could implement in store). Let's add to CT2-BE-03 allowed db.ts minimal method `sumGlobalUsageLedger(field: "reserved_amount"|"settled_amount", filter?: { status?: string }): number` selecting all missions excluding kind='grant'? filter `kind != 'grant'`? For global consumption include settled tokens (kind settle/message_usage settled) and reserved (status reserved). Simpler: globalUsed = SUM(settled_amount WHERE status='settled' AND kind IN ('settle','message_usage')) + SUM(reserved_amount WHERE status='reserved'); globalReserved = SUM(reserved_amount WHERE status='reserved'). Add method `sumGlobalLedger(): { used: number; reserved: number }` in db.ts (allowed minimal). Then reserve checks global pool if exists && hard_limit !== null: used+reserved+tokens > hard → same budget_exceeded failure (reason "global_limit", emit budget.exhausted with global info; don't necessarily block mission? Global pool exhausted → budget_exhausted event + mission budget_blocked too? user said 用完即停并提示 → block mission too. We'll mark budget_blocked + budget.exhausted reason "shared_pool_exhausted").
  - 通过：插入 ledger row：`id:newId(), mission_id, period_id: period.id, agent_id: input.agentId ?? null, cycle_id: input.cycleId ?? null, task_id: input.taskId ?? null, metric:"tokens", kind:"reserve", reserved_amount: tokens, settled_amount: null, source: input.source ?? "unknown", status:"reserved", created_at: ts, updated_at: ts`；更新 period `reserved_tokens: reserved + tokens, updated_at: ts`；emit `budget.reserved`（data `{ entry: view, budget: getView(missionId) }`）；返回 `{ ok:true, entry, view }`。
- `settle(missionId, entryId, input?: { tokens?: number|null; source?: "provider"|"estimate"|"unknown" }): { entry: MissionUsageLedgerEntry; view: MissionBudgetView }`：
  - row = store.getMissionUsageLedgerEntry(entryId)；不存在或 mission 不符 → 404? use HttpError(ERROR_CODES.BUDGET_INVALID, ...) 400/404? Use `HttpError(ERROR_CODES.BUDGET_INVALID, "预留记录不存在", ...)` 400 or MISSION_NOT_FOUND? define 404 `NXC-BUDGET-INVALID`? BUDGET_INVALID is 400. Use 400 BUDGET_INVALID for inconsistent state (already settled/released); fine.
  - 要求 row.kind === "reserve" && row.status === "reserved"（否则 400 `BUDGET_INVALID` 已结算/已释放）；`settled = input?.tokens !== undefined && input?.tokens !== null && Number.isFinite(input.tokens) && input.tokens >= 0 ? Math.trunc(input.tokens) : row.reserved_amount`；**未知用量保守**：若 `input?.tokens` 为 null/undefined 且 row.source === "unknown"（或未给 tokens）→ 按 `row.reserved_amount` 结算并保持 source 为 `row.source`（若 input?.source 提供则用 input.source；未提供则沿用 row.source）。更新 ledger row：`status:"settled", settled_amount: settled, source: input?.source ?? row.source, updated_at: ts`；取 period row（row.period_id）更新 `reserved_tokens: max(0, reserved - row.reserved_amount), used_tokens: used + settled, updated_at: ts`；emit `budget.settled`（data `{ entry: view(最新), budget: getView(missionId) }`）；返回。
- `release(missionId, entryId): { entry; view }`：row 必须 reserve+reserved；更新 ledger `status:"released", settled_amount: 0, updated_at: ts`；period `reserved_tokens: max(0, reserved - row.reserved_amount), updated_at`；emit `budget.settled`（data `{ entry: view(最新), budget, released: true }`）或 `budget.reserved`? 用 `budget.settled` 带 `released:true`；返回。
- `recordUsage(missionId, input: { tokens: number; agentId?; cycleId?; taskId?; source?: "provider"|"estimate"|"unknown"; turnKey?: string }): MissionUsageLedgerEntry`（供非预留型记账：直接插入 kind `"message_usage"` 或 `"settle"`? MISSION_USAGE_KINDS has reserve/settle/release/message_usage/grant; direct usage record: kind `"settle"` status settled, reserved_amount 0, settled_amount tokens, source, period_id current; update period used_tokens += tokens）— 可选实现；对 T17 未知用量测试用 reserve+settle(null) 就够；仍提供 `recordUsage` 简化。若实现，emit `budget.settled`。

### 4.3 配置与增额
- `patchConfig(missionId, body: PatchMissionBudgetBody): MissionBudgetView`：
  - require mission；若 mission `archived` → 409 `MISSION_INVALID_STATE`；
  - pool = ensurePool；若 body.period 提供 → `store.updateResourcePool(pool.id, { period: body.period, hard_limit: body.hard_limit_tokens !== undefined ? body.hard_limit_tokens : pool.hard_limit, updated_at: ts })` else if hard_limit_tokens !== undefined → update pool hard_limit (nullable) + updated_at；
  - period = ensurePeriod(mission, 最新 pool)；同步当前 period 限额：`hard_limit_tokens = pool.hard_limit, soft_limit_tokens = pool.hard_limit !== null ? Math.floor(pool.hard_limit * 0.8) : null, updated_at: ts`（若 period_start 窗口因 period 类型变化而变化，ensurePeriod 会按新 pool 算窗口：对于从 none→weekly 会新建周期）；更新；
  - 若 mission.status === "budget_blocked" 且当前周期可用（hard===null || hard > used+reserved）→ `updateMission(status:"ready", updated_at)` + emit `mission.resumed`（reason `"budget_updated"`）；
  - 返回 `getView(missionId)`。
- `requestIncrease(missionId, body: BudgetIncreaseRequestBody): Decision`：
  - require mission；require非 archived；创建 decision（经 DecisionService? 为避免依赖循环：MissionBudgetService options 增 `createDecision?: (missionId, body: CreateDecisionBody) => Decision`（由 app.ts 注入 `decisions.createDecision.bind(decisions)`，或者 routes 层调用 decisions.createDecision with kind budget_increase & cost_impact_tokens=amount & why_now=reason... 简单：`requestIncrease` 只做 decision body 构造并调用注入的 `createDecision`；若未注入则抛出内部错误）。
  - decision body：`{ kind:"budget_increase", title: \`预算增额申请：${amount} token\`, background: reason, why_now: "当前周期预算不足或预计超限", options: [{ id:"approve", label:"批准增额", description:"按申请额度增加本周期预算" }, { id:"reject", label:"拒绝", description:"" }], recommended_option_id:"approve", risks: [], reversibility:"reversible", cost_impact_tokens: amount, requested_by_agent_id: null, expires_at: null }`；
  - emit `budget.increase_requested`（data `{ decision: view, amount_tokens: amount, reason }`）（decision.requested 由 createDecision 已发）；
  - 返回 decision。
- `onDecisionResolved(decision: Decision, response: DecisionResponse, row: DecisionRow): void`（app.ts 在 DecisionService onDecisionResolved 注入 budget.onDecisionResolved）：
  - 仅当 `decision.kind === "budget_increase"` 且 `decision.status === "approved"` 且 `response.response === "approve"`；
  - require mission；`amount = decision.cost_impact_tokens ?? 0`；若 amount <= 0 直接 return；
  - pool = ensurePool；period = ensurePeriod；插入 ledger `kind:"grant", reserved_amount: amount, settled_amount: amount, source:"user_grant", status:"settled", period_id: period.id, task_id: null, cycle_id: null, agent_id: decision.requested_by_agent_id ?? null`；
  - 若 period.hard_limit_tokens !== null → `updateBudgetPeriod(period.id, { hard_limit_tokens: period.hard_limit_tokens + amount, soft_limit_tokens: Math.floor((period.hard_limit_tokens + amount) * 0.8), updated_at: ts })`；若 period.hard_limit_tokens === null（无限已不限额）→ 只写 grant 记录不增加（仍旧 ∞）；grants 记录用于 `granted_extra_tokens`（有 hard 时：granted = sum grant settled_amount for period；无限时也可显示已批准增额记录）；
  - emit `budget.increase_granted`（data `{ decision_id: decision.id, amount_tokens: amount, budget: getView(missionId) }`）；
  - 若 mission.status === "budget_blocked" → `updateMission(status:"ready", updated_at)`（若当前 period available 允许）→ emit `mission.resumed`（reason `"budget_granted"`）；注意：若审批的金额加到 period hard_limit 后 available 增加，恢复 ready 合理。
  - **幂等/防重放**：DecisionService 只在 pending→approved 转换时调用一次 hook；重复 respond 会 409；过期决策 respond 抛 409 且不调用 hook。hook 内部可再防御：检查该 decision_id 是否已 grant？ledger 无 decision 列；依赖 hook 只调用一次 + decision 状态；可在 `decisions` row 的 options_json? 不改；接受。
- `markUpstreamExhausted(missionId, input: { message: string; agentId?: string|null; taskId?: string|null; cycleId?: string|null }): MissionBudgetView`（D-039 ③）：
  - require mission；pool/period ensure；若 mission.status 不属 `["ready","sleeping","running","waiting_approval"]` 或已是 budget_blocked? 允许；insert ledger? 事件足够；emit `budget.exhausted`（data `{ reason:"upstream_quota", message: input.message, budget: getView(missionId) }`）；`updateMission(missionId, { status:"budget_blocked", updated_at: ts })`；返回 view。
- `getView/getSummary` 中 `granted_extra_tokens` 取当前 period sum ledger kind='grant' status='settled' settled_amount；`unknown_usage_tokens` 取当前 period sum ledger status='settled' source='unknown' settled_amount。

### 4.4 与 CT1 状态机/worker 的衔接
- CT1 worker 的 `promoteDueSchedules`/`processTriggers` 已跳过 `budget_blocked`/`waiting_approval`（保持到期 schedule 与 pending triggers 不丢失）；CT2 不修改 worker 逻辑（若发现未跳过则最小修复 worker 并在报告说明）。
- `budget_blocked` → `ready` 的路径：① 获批增额并 applied（§4.3）；② `patchConfig` 提高上限/取消上限；③ 新周期开始（`ensurePeriod` 发现新窗口且可用）——均 emit `mission.resumed`（原因 `budget_granted`/`budget_updated`/`budget_period_reset`）。已有 `resume` API 仅适用于 `paused`，不处理 `budget_blocked`。
- `waiting_approval` 状态：CT2 不自动把 mission 置 waiting_approval（仅在特定动作需审批时由 CT4/调用方使用；T08 仅要求待决策不阻塞无关任务、无回复不视为批准）。

### 4.5 路由（CT2-BE-03 添加到 `registerMissionRoutes`）
- `GET /api/v1/missions/:id/budget` → 200 `missionBudgetViewSchema`。
- `PATCH /api/v1/missions/:id/budget` body `patchMissionBudgetBodySchema` → 200 `missionBudgetViewSchema`。
- `POST /api/v1/missions/:id/budget/increase` body `budgetIncreaseRequestBodySchema` → **201** `budgetIncreaseResponseSchema`（`{ decision }`）。
- 路由需能访问 `budget`：`registerRoutes` 的 `ct2` 参数扩为 `{ decisions?: DecisionService; budget?: MissionBudgetService }`；`registerMissionRoutes(app, missions, ct2)`；`http.ts` startServer options 增 `ct2`；`app.ts` 构造顺序：`missions = new MissionService`；`decisions = new DecisionService({ store, service: missions, ... })`；`budget = new MissionBudgetService({ store, service: missions, createDecision: (mid, body) => decisions.createDecision(mid, body), ... })`？**但 DecisionService 的 onDecisionResolved 需要 budget，而 budget 构造需要 decisions → 先构造 decisions 不带 hook，再构造 budget，再通过 `decisions.setOnDecisionResolved(...)` 或 options 可变注入？** 更简单：`DecisionService` 构造参数允许 `onDecisionResolved` 为可选，并提供 `setDecisionResolvedHook(fn)`；或先用占位对象：app.ts 先构造 `budget`（`createDecision` 延迟引用变量 `let decisionsRef`），再构造 `decisions`（`onDecisionResolved: (d, r, row) => budget.onDecisionResolved(d, r, row)`），再 `budget.setCreateDecision(...)` 或 budget 选项 `createDecision: (mid, body) => decisions.createDecision(mid, body)` 闭包引用 `let decisions!` 先声明后赋值。**工单里说明用闭包延迟引用，避免循环构造问题**。AppHandle 增 `decisions: DecisionService; missionBudget: MissionBudgetService;`；`options.missions`/新增 `options.ct2`? 统一在 `options.ct2?: { decisions?: { now?; newId? }; budget?: { now?; newId? } }`；注入相同 now/newId 供测试。`startServer` options 传 `ct2: { decisions, budget }`；`close` 无需特殊停止。
- 所有路由在 `/api/` Bearer 钩子下；无 token 401；非法 body/query 400 `VALIDATION_INVALID_REQUEST`。

## 5. 验收（CT2 验收条件与 T04/T05/T06/T07/T08/T17）

### 5.1 自动化测试
- `apps/server/test/policy-decisions.test.ts`（CT2-BE-02，≥12 条）：
  1. 纯函数 `evaluatePolicy` 矩阵：strict（workspace_write→requires_approval，read_only→allow）、collaborative（workspace_write→allow，publish→requires_approval）、autonomous（external_message/code_merge→allow，tool_install/publish/credential_access→requires_approval）、free（tool_install/plugin_install/data_delete→allow；system_source_change/publish/credential_access/contract_change/budget_increase_request 仍 requires_approval；`ALWAYS_APPROVAL_ACTIONS` 即使传非法 override allow 也强制 requires_approval 或被 schema 拒绝）。
  2. overrides 生效（collaborative 下把 workspace_write 覆盖 deny → deny；把 skill_create 覆盖 requires_approval → requires_approval）与 reason/risk/requires_approval_kind 正确。
  3. 硬规则全覆盖（每个 hard_rule 至少一例）：modify_control_plane→control_plane_modify；system_source_change+self_approved→system_source_self_approve；contract_change+budget_increase_request/credential_access+self_approved→self_escalation；bypass_budget→budget_self_grant；disable_audit→audit_tamper；block_stop→stop_control_tamper；bypass_parent_scope→scope_bypass；target_mission_id 他使命→cross_mission_access；均 `decision:"deny"` 且 hard_rule 正确、`requires_approval_kind:null`。
  4. actor 缺省推断（有 agent_id→agent 否则 user）不影响硬规则（如 modify_control_plane 任意 actor 都 deny？按 §2 规则 1 任意 actor）。
  5. API：`POST /api/v1/missions/:id/policy/evaluate`（free_evolution 保守/越权上下文）→ 200 `{ verdict }`；`deny` 时事件流出现 `policy.denied`；`requires_approval` 不写 policy.denied；`mission_id` 与路径不符 400；不存在使命 404；无 token 401。
  6. 决策 API：POST create（201、默认值、decision.requested 事件）→ GET list（含 status 过滤、非法 status 400）→ POST respond 各响应：approve→approved + resolved_at + decision.responded；reject→rejected；defer→deferred；request_more_info/modify→仍在 pending 且 version+1（旧 base_version 再回复 → 409 `DECISION_INVALID_STATE`）。
  7. 过期决策：create 带 `expires_at` 过去时间（测试时钟）→ respond → 409 `NEXC-DECISION-EXPIRED`，decision 状态 `expired`，不可再 approve。
  8. 非法状态：对已 approved/rejected/deferred/expired 决策再 respond → 409 `DECISION_INVALID_STATE`；跨使命 decisionId → 404 `DECISION_NOT_FOUND`；对 archived 使命 create → 409 `MISSION_INVALID_STATE`；决策响应写入 `decision_responses`（`store.listDecisionResponses` 长度与字段）。
  9. 任务/使命事件流顺序与 `policy.denied`/`decision.requested`/`decision.responded` 事件存在。
- `apps/server/test/mission-budget-ct2.test.ts`（CT2-BE-03，≥12 条）：
  1. 默认视图：frontier 使命 → `period:"none"`、`hard_limit_tokens:null`、`available_tokens:null`、`hard_limit_reached:false`；lean 使命 → pool `period:"weekly"`、`hard_limit_tokens:null`；`GET /budget` 通过 `missionBudgetViewSchema.parse`。
  2. PATCH budget：设置 `hard_limit_tokens: 1000` → pool/period 同步（`hard_limit_tokens:1000`、`soft_limit_tokens:800`）；再 PATCH `hard_limit_tokens:null` → 取消上限（available null）；非法 body（负值/非整数/空对象）→ 400；archived 使命 PATCH → 409。
  3. 预留 → 结算（已知）：reserve 400 → period reserved 400 / available 600；settle(tokens 300, source provider) → period reserved 0 / used 300 / available 700；账本状态与事件 `budget.reserved`/`budget.settled`。
  4. 释放：reserve 200 → release → reserved 0、used 不变、ledger released、settled_amount 0。
  5. 未知用量保守结算（T17 内核）：reserve(source:"unknown") 500 → settle(无 tokens) → settled_amount===500、source 保持 `"unknown"`、`unknown_usage_tokens===500`、used 含 500；视图不出现虚假精确余额（`available = hard - used - reserved`）。
  6. 超硬上限：hard 1000、used+reserved=900 → reserve 200 → `ok:false code:"budget_exceeded"`；mission 变 `budget_blocked`；事件 `budget.exhausted`（reason `"hard_limit"`）；预算未变（reserved 不变）。
  7. 软提醒：hard 1000、reserve 850（or used 850）→ `soft_limit_reached===true`、`hard_limit_reached===false`。
  8. 周期重置：lean weekly hard 1000；在当前周使用 600；推进时钟到下周（注入 now）→ `GET /budget` 新 period（period_start 为下周一 00:00 UTC、period_end +7d、used 0、reserved 0、hard 1000）且不结转：`granted_extra_tokens===0`；旧周期记录保留在 `listBudgetPeriods`。
  9. 增额申请 + 批准生效（T05 核心）：requestIncrease(amount 500, reason) → 201 `{ decision }`（kind budget_increase、cost_impact_tokens 500、pending、事件 `budget.increase_requested`）；respond approve → decision approved、`grant` ledger 写入、period hard_limit 1000→1500、soft 1200、`granted_extra_tokens===500`、事件 `budget.increase_granted`；若此前 `budget_blocked` → 变 `ready` + `mission.resumed`。
  10. 拒绝/过期/重放：budget_increase 被 reject → 无 grant、hard 不变；过期决策 approve → 409 `NEXC-DECISION-EXPIRED`、无 grant；已 approved 决策再 respond → 409、无二次 grant（grant ledger 仍 1 条、hard 只加一次）。
  11. 上游额度耗尽（D-039 ③）：frontier 使命 `markUpstreamExhausted(missionId, { message:"quota exceeded" })` → mission `budget_blocked`、事件 `budget.exhausted`（reason `"upstream_quota"`）、视图 hard null/available null；之后 PATCH budget 设置 hard_limit 或 approve grant → 恢复 ready + `mission.resumed`。
  12. 全局共享池（D-039 ②）：插入一个 `resource_pools` scope `"global"` metric `"tokens"` hard_limit 1000 的记录（store.insertResourcePool）；使命 A reserve 700 成功；使命 B reserve 400 → 失败 `budget_exceeded`（reason 含 global/共享池）、mission B `budget_blocked` + `budget.exhausted`（reason `"shared_pool_exhausted"`）；`GET /budget` 的 `global_pool` 非空；使命 A settle 后全局 used 反映在视图/再次预留校验中。
  13. 401/404：无 token 401；不存在使命 404。
- `apps/server/test/mission-authorization.test.ts`（CT2-BE-04，6 条按 T 编号）：**T04**（lean 使命 weekly budget 由 PATCH 设 1000；reserve 900 后再次 reserve 200 失败→budget_blocked + `budget.exhausted(hard_limit)`；随后 `POST /budget/increase` 申请 500 并 approve → grant 生效、hard 1500、mission 恢复 ready、事件齐全；模拟 worker：budget_blocked 期间到期 schedule tick 不运行周期、恢复后 tick 补偿一次）；**T05**（批准只对当前使命/额度/周期生效：批准 A 使命 500 不影响 B 使命预算与 B 的 period；过期时间到达后 respond approve → 409 `DECISION_EXPIRED` 且无 grant（过期批准不可重放）；重复 respond → 409 且 grant 只 1 次）；**T06**（mission free_evolution：`POST policy/evaluate` 对 `read_only` allow；对 `publish`/`system_source_change` requires_approval；带 `context.self_approved` 的 `system_source_change`/`contract_change` → deny 且 hard_rule 正确、事件 `policy.denied`；带 `modify_control_plane`/`bypass_budget`/`disable_audit`/`block_stop` → 各 hard_rule deny，`requires_approval_kind:null`）；**T07**（behavior_tendency independent_partner：create decision 含选项/备选方案与 background 证据；用户 reject → decision rejected；再次 evaluate 该动作仍不因「论证」被放行——`requires_approval` 或 `self_approved` 仍 deny；且 decision_responses 记录拒绝条件）；**T08**（使命 sleeping + 创建 pending 重大决策（approval kind）不 respond；tick 到期/人工 wake 仍可运行无关周期（mission 仍可继续）；pending decision 经 `GET decisions` 仍 `pending`、无自动 approve；无预算增额 grant、无 `decision.responded`；直到人工 respond 才有响应记录）；**T17**（reserve source unknown 800 → settle 无 tokens → 按 800 保守结算；`GET /budget` 中 `unknown_usage_tokens===800`、`used_tokens===800`、available 按 hard 计算且非 null；若 hard 未设置 available null（未知/不声称精确余额）——断言视图字段语义）。
  - 若测试发现 service/route 小缺陷，允许最小修复 `missions/policy.ts`/`decisions.ts`/`budget.ts` 并在报告列出。

### 5.2 主控最终复核
- `pnpm -r test`、contracts test、server test 两遍、typecheck/build 全部 exit 0。
- 主控独立真实 `dist/main.js` 冒烟（可选脚本）：创建使命 → PATCH budget hard=1000 → 直接 SQLite/服务?（dist 进程内无法直接调 service；可用已有 HTTP：policy/evaluate、decisions create/respond、budget GET/PATCH/increase）→ 审批增额后 GET budget 显示 hard 增加/decision approved；以及 evaluate 拒绝事件。
- `~/.nexuscore` 无新写入；`.box-agent*` 清理；无遗留进程。

## 6. 拆单

| 工单 | 内容 | 允许改动 |
|---|---|---|
| CT2-BE-01 | 契约追加（§1）：mission-budget 枚举+3 schema、policy context/optional 字段、decision create/query schema、mission-events +`policy.denied`(32)、mission-api 5 个响应 schema、测试（新增 ct-schema-ct2.test.ts ≥8 + 冻结断言更新） | `packages/contracts/src/ct/{mission-budget,policy,decision,mission-events,mission-api}.ts`、`packages/contracts/test/{ct-schema-core,ct-schema-aux,ct-schema-mission-api}.test.ts`（仅冻结/形状更新）、`ct-schema-ct2.test.ts`(新) |
| CT2-BE-02 | `missions/policy.ts` + `missions/decisions.ts` + 路由（policy/evaluate、decisions CRUD/respond）+ app/http 接线（decisions；`ct2` options 雏形）+ `test/policy-decisions.test.ts` | `missions/{policy,decisions}.ts`(新)、`routes.ts`、`http.ts`、`app.ts`、`test/policy-decisions.test.ts`(新) |
| CT2-BE-03 | `missions/budget.ts` + `db.ts` 追加 `sumGlobalLedger`（最小） + 预算路由（GET/PATCH/increase）+ DecisionService onDecisionResolved 接 budget + app/http 接线 + `test/mission-budget-ct2.test.ts` | `missions/budget.ts`(新)、`db.ts`（仅追加方法）、`routes.ts`、`http.ts`、`app.ts`、`test/mission-budget-ct2.test.ts`(新) |
| CT2-BE-04 | T04/T05/T06/T07/T08/T17 验收测试 `test/mission-authorization.test.ts`（允许最小修复 `missions/{policy,decisions,budget}.ts` 并报告） | `test/mission-authorization.test.ts`(新)、必要时 `missions/{policy,decisions,budget}.ts` |
| CT2-BE-05 | 文档：`docs/contracts/API_v1.md` 追加「v1 追加：CT2 策略引擎 / 决策中心 / 使命预算」；`README.md` CT2 章节 | `docs/contracts/API_v1.md`、`README.md` |

主控另行输出 `docs/VERIFICATION_CT2.md`、更新 ROADMAP 进度。

## 7. 明确不做 / 留待后续
- 真实模型执行时自动预留/结算（CT4 在周期执行前调 `MissionBudgetService.reserve`、后 `settle/release`）；CT2 只提供服务与 API/测试。
- 通知投递/审批 UI/邮件/远程审批（CT5）；多设备；记忆/审查（CT3）；`waiting_approval` 自动进入与任务级审批（CT4）。
- 除 weekly/none 外的周期（daily/monthly）先按 none 逻辑（记录在文档）；全局池的跨使命配额分配 UI（M5/CT5）。
- 安全红线不变：密钥不进日志/事件/响应；`~/.nexuscore` 不被测试写入；不调用真实模型。
