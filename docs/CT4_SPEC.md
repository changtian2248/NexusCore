# CT4 规格：使命循环与跨 Harness 团队 + NexusMemory NM3（自动提取/AutoDream/预算）+ NM4（团队/使命/身份整合）

> 依据：`docs/CT_DESIGN.md` v0.1（§3/§5/§6/§9/§10/§11/§13/§15/§16/§17/§19）、`docs/NEXUSMEMORY_SPEC.md` v0.1（§5/§6/§12/§14/§15）、`docs/ROADMAP.md`（CT4 行 / NM3 / NM4）、D-032/D-033/D-035/D-036/D-039/D-040/D-041/D-042/**D-044**、`docs/CT0_SPEC.md`、`docs/CT1_SPEC.md`、`docs/CT2_SPEC.md`、`docs/CT3_SPEC.md`。
> 范围：CT4 = ① **Lead 动态规划 + 真实周期执行**（替换 CT1 占位周期；任务落团队任务板由 M3/M4 TeamWorker 真实执行；目标评估与完成策略；预算预留/结算/上游耗尽；恢复幂等）；② **Agent 身份与绑定**（`agent_id` 与 harness/model 解耦、换绑保留身份与授权记忆）；③ **NM3**（回合后按价值自动提取 + AutoDream 周期整理 + 记忆模型调用计预算 + 可取消/手跑/报告/回滚）；④ **NM4**（mission/agent/team 作用域自动供给与授权、结构化 `experience` 字段、审查发现处置与经主 Agent 审核沉淀、使命暂停禁止后台记忆模型调用）；⑤ 验收 T11/T12/T13/T16/T17/T18 与内存 T05/T06/T13/T17 相关项。**不做**：MCP/CLI 进程桥、记忆管理 UI/设置页（CT5）、通知/邮件审批、向量检索、跨机器同步、antigravity 隔离。
> 实现通道（D-043）：全部实现子代理由主控在 **MiniMax Code 内用 `task` 子代理**启动；主控写工单、审阅、独立复跑验收。禁止子代理运行真实 harness/模型/联网（真实 canary 由主控单独执行并须用户在场）。

## 1. 用户决策与硬约束

- **D-044**：AutoDream **默认开启且不设额外单次/每日限额**（模型调用计入使命/团队预算，受预算硬上限、暂停/停止与设置开关约束；`reserve` 只是估算预留不是限额）；回合后自动提取**默认开启、按价值触发、计入预算**（使命/团队会话计入所属使命预算；普通会话记录用量但无使命预算可扣）。
- D-039：lean 周周期 UTC 周一 00:00 不结转；全局共享池先到先得；frontier 不设人为上限；未知用量按预留额保守结算并保持 `source:"unknown"`，不得记 0。
- D-041/D-042：审查员零记忆、不作为自动提取来源；harness 走受管隔离目录，不复制凭据；不写用户默认 harness 目录。
- 既有不变量：同一使命同时仅 1 个主控周期（CT1 租约/去重）；停止/归档/暂停不可被模型绕过；未知用量保守；敏感内容不落库；不自动执行审批被拒动作。
- 既有 CT1 占位周期保留为**兼容回退**（`ct4.cycleExecutor === "stub"` 或 `MissionWorker` 未注入 executor 时）；`createApp` 默认装配真实执行器（lead 默认 harness 规则见 §4.1，测试/默认 `"mock"`，不会误调真实 harness）。

## 2. 契约追加（`packages/contracts`）

> 新文件由 `index.ts` 导出；不改 `API_VERSION` 与 `ADAPTER_PROTOCOL_VERSION`；不改既有枚举顺序；对冻结字段/键集合测试的更新需在本单说明。

### 2.1 `ct/lead-plan.ts`（新）

- `LEAD_ASSESSMENT_STATUSES = ["on_track","at_risk","achieved","blocked"]`；`LEAD_TASK_PRIORITIES = ["low","medium","high","critical"]`。
- `leadAssessmentSchema`（strict）：`{ status: enum, progress_note: string(max 2000).default(""), metric_updates: [{ name: string(1..120), current: string(max 300) }].default([]) }`。
- `leadTaskPlanSchema`（strict）：`{ key: string(1..40), title: string(1..200), description: string(1..20000), acceptance: string(max 20000).nullable().optional(), priority: enum.default("medium"), depends_on: string[].default([])（最多 64）, assignee_member_id: string(1..120).nullable().optional(), writable_scope: string[].nullable().optional(), max_attempts: int 1..10 optional }`。
- `leadMemoryUpdateSchema`（strict）：`{ type: enum(MEMORY_ENTRY_TYPES), title: string(1..200), summary: string(1..500), body_md: string(1..20000), tags: string[].default([]), experience: nxmExperienceSchema.nullable().optional() }`。
- `leadBudgetRequestSchema`（strict）：`{ amount_tokens: int positive, reason: string(1..1000) }`。
- `leadCyclePlanSchema`（strict）：`{ schema_version: literal(1), summary: string(1..2000), assessment: leadAssessmentSchema, tasks: leadTaskPlanSchema[].max(20).default([]), decisions: createDecisionBodySchema[].max(10).default([]), budget_increase_request: leadBudgetRequestSchema.nullable().default(null), memory_updates: leadMemoryUpdateSchema[].max(10).default([]), next_wake_seconds: int positive nullable.default(null), complete: boolean.default(false) }`。
- 导出类型 `LeadCyclePlan` 等。

### 2.2 `ct/agent.ts` 追加

- `changeAgentBindingBodySchema`（strict）：`{ harness_id: string(1..80), model: string().nullable().optional(), effort: string().nullable().optional(), permission_mode: string().nullable().optional(), harness_slot: string().nullable().optional(), harness_profile: string().nullable().optional(), workspace_path: string().nullable().optional(), reason: string(1..500).optional() }`。
- 类型 `ChangeAgentBindingBody`。

### 2.3 `ct/mission-api.ts` 追加

- `agentDetailResponseSchema`（strict）：`{ agent: agentSchema, binding: agentBindingSchema.nullable() }`。
- `agentBindingChangeResponseSchema`（strict）：`{ agent: agentSchema, binding: agentBindingSchema, session: sessionViewSchema }`（`sessionViewSchema` 来自 `session.js`）。
- 导出类型。

### 2.4 `ct/review.ts` 追加

- `disposeReviewFindingBodySchema`（strict）：`{ disposition: enum(FINDING_DISPOSITIONS), disposition_reason: string(max 1000).nullable().optional(), sediment_to_memory: boolean.default(false) }`。
- `disposeReviewFindingResponseSchema`（strict）：`{ finding: reviewFindingSchema, memory_entry: nxmEntrySchema.nullable() }`（从 `../nxm/entries.js` 导入，无循环）。
- 类型导出。

### 2.5 `nxm/entries.ts` 追加结构化经验

- `NXM_VALIDATION_STATUSES = ["unverified","observed","verified","disputed"]`。
- `nxmExperienceSchema`（strict）：`{ event?: string(max 1000)|null, reason?: string(max 1000)|null, outcome?: string(max 1000)|null, rule?: string(max 2000)|null, conditions?: string(max 1000)|null, counterexample?: string(max 1000)|null, validation_status?: enum, confidence?: number(0..1)|null, expires_at?: string|null, superseded_by?: string|null }`（全部 optional，取 null/缺省均可）。
- `nxmCreateMemoryEntryBodySchema` 与 `updateMemoryEntryBodySchema` 追加可选 `experience: nxmExperienceSchema.nullable().optional()`；`nxmEntrySchema`（视图）追加 `experience: nxmExperienceSchema.nullable()`（缺失时输出 `null`，严格对象新增字段）。
- `nxm-schema.test.ts` 追加 experience 校验用例；若既有键集合冻结断言受影响，更新之并在报告说明。

### 2.6 `nxm/automation.ts`（新）

- 常量：`MEMORY_JOB_KINDS=["extract","dream"]`；`MEMORY_JOB_STATUSES=["pending","running","completed","failed","cancelled","skipped"]`；`MEMORY_DREAM_RUN_STATUSES=["pending","running","completed","failed","cancelled"]`。
- `MEMORY_AUTOMATION_DEFAULTS = { extract_enabled: true, dream_enabled: true, dream_min_interval_hours: 24, dream_min_sessions: 5, dream_paused_scopes: [], extract_harness: null, extract_model: null, dream_harness: null, dream_model: null, extract_reserve_tokens: 50000, dream_reserve_tokens: 200000 }`。
- `memoryAutomationSettingsSchema`（strict）：上述字段类型 `{ extract_enabled: boolean, dream_enabled: boolean, dream_min_interval_hours: number>=0, dream_min_sessions: int>=1, dream_paused_scopes: string[], extract_harness: string|null, extract_model: string|null, dream_harness: string|null, dream_model: string|null, extract_reserve_tokens: int>=0, dream_reserve_tokens: int>=0 }`。
- `memoryAutomationSettingsPatchSchema`：上述全部字段 optional 的 strict 对象（至少一个字段）。
- `memorySettingsResponseSchema`（strict）：`{ settings: memoryAutomationSettingsSchema }`。
- `memoryExtractResultSchema`（strict）：`{ candidates: array(nullable 元素对象 `{ type: enum(MEMORY_ENTRY_TYPES), title(1..200), summary(1..500), body_md(1..20000), tags: string[].default([]), experience: nxmExperienceSchema.nullable().optional() }`).max(20).default([]) }`。
- `memoryDreamPlanSchema`（strict）：`{ summary: string(1..2000), merged: array({ source_entry_ids: string[].min(1), type: enum, title(1..200), summary(1..500), body_md(1..20000), tags: string[].default([]) }).max(10).default([]), archived: array({ entry_id: string, reason: string(1..500) }).max(20).default([]), conflicts: array({ entry_ids: string[].min(1), note: string(1..1000) }).max(20).default([]) }`。
- `memoryJobSchema`（视图 strict）：`{ id, kind: enum(MEMORY_JOB_KINDS), scope_id: string|null, mission_id: string|null, agent_id: string|null, cycle_id: string|null, status: enum, idempotency_key: string, attempts: int, max_attempts: int, budget_entry_id: string|null, result: record|null, error: string|null, created_at, updated_at, started_at: string|null, ended_at: string|null }`。
- `memoryDreamReportSchema`（视图 strict）：`{ summary: string, created_entry_ids: string[], archived_entry_ids: string[], conflicts: array({ entry_ids: string[], note: string }), skipped: array(string), tokens: int|null, usage_source: enum(USAGE_SOURCES)|null, rollback: { at: string, restored: string[], archived: string[], skipped: string[] }|null }`。
- `memoryDreamRunSchema`（视图 strict）：`{ id, scope_id, job_id: string, status: enum(MEMORY_DREAM_RUN_STATUSES), report: memoryDreamReportSchema.nullable(), created_at, started_at: string|null, ended_at: string|null, rolled_back_at: string|null }`。
- 请求/响应：`createDreamBodySchema { reason?: string(1..500) }`；`memoryDreamRunResponseSchema { dream_run }`；`memoryDreamRunListResponseSchema { dream_runs: array }`；`memoryJobsListResponseSchema { jobs: array }`；`memoryJobsQuerySchema { kind?, status?, scope_id?, limit: 1..200 default 50 }`。

## 3. 存储迁移（`apps/server/src/memory/store.ts` 迁移 **v2**）

- `memory_migrations` 版本 2（现有 v1 不变，幂等重开）：
  - `ALTER TABLE memory_entries ADD COLUMN experience_json TEXT;`
  - `CREATE TABLE memory_jobs (id TEXT PRIMARY KEY, kind TEXT NOT NULL, scope_id TEXT, mission_id TEXT, agent_id TEXT, cycle_id TEXT, status TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, payload_json TEXT NOT NULL, result_json TEXT, error_json TEXT, attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 2, lease_owner TEXT, lease_expires_at TEXT, budget_entry_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, started_at TEXT, ended_at TEXT);` + 索引 `(status, created_at)`、`(scope_id, kind, created_at)`。
  - `CREATE TABLE memory_dream_runs (id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, job_id TEXT NOT NULL, status TEXT NOT NULL, report_json TEXT, snapshot_json TEXT, created_at TEXT NOT NULL, started_at TEXT, ended_at TEXT, rolled_back_at TEXT);` + 索引 `(scope_id, created_at)`、`(job_id)`。
  - `CREATE TABLE memory_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);`（单个 key `automation` 存 JSON）。
- `MemoryStore` 追加 Row 接口与 CRUD：
  - `MemoryEntryRow` 增加 `experience_json: string|null`；`insertMemoryEntry`/`updateMemoryEntry` 列白名单加入 `experience_json`；`nxmEntrySchema` 视图映射（service 层）读写 `experience`。
  - `memory_jobs`：`insertMemoryJob/getMemoryJob/updateMemoryJob/listMemoryJobs(filter {status?, kind?, scopeId?, limit?})/findMemoryJobByIdempotencyKey/findActiveDreamJob(scopeId)`；`claimNextMemoryJob(leaseOwner, leaseMs, nowIso)`（原子取最旧 pending 或租约过期 running 任务：UPDATE 返回行；SQLite 同步事务即可）；`recoverStaleMemoryJobs(nowIso, leaseOwner, leaseMs)`（租约过期 running → 清租约回 pending 或标记 failed 由 worker 决定，提供更新方法即可）。
  - `memory_dream_runs`：`insertMemoryDreamRun/getMemoryDreamRun/updateMemoryDreamRun/listMemoryDreamRuns(scopeId, limit?)/findDreamRunByJobId`。
  - `memory_settings`：`getMemorySetting(key)/setMemorySetting(key, valueJson, updatedAt)`。
- `MemoryService` 扩展（保持既有 API 兼容）：
  - `upsertEntry`/`updateEntry` 处理 `experience`（写 `experience_json`；敏感筛查对 `JSON.stringify(experience)` 文本同样扫描）；`readEntry`/`search` 结果含 `experience`（缺失 null）。
  - `ensureScopeById(id, input { kind, owner, name, access_policy? })`：存在则返回现有（不覆盖名称/策略），不存在则按给定 id 插入（`id` 仅允许 `[a-z0-9_:-]` 且长度 ≤120），返回 `MemoryScope`。用于确定性 `scope_mission_<id>` / `scope_agent_<id>` / `scope_team_<id>`。
  - `grantScope` 复用（幂等 upsert），供 provisioning 使用。
  - `archiveEntry` 等无需新增；回滚由新模块直接调用 store + `rebuildViews` + 记录 revision/access event（见 §6.3）。
  - `MemoryService` 暴露只读 `store`（已 public）与 `now?` 已有；`rebuildViews(scopeId)` 已存在可复用。

## 4. CT4 主体：身份绑定 + 作用域供给 + 周期执行器

### 4.1 `missions/agents.ts` — `AgentService`

- 构造 `{ store, runtime, memory: MemoryService, now?, newId?, defaultLead?: { harness: string; model?: string|null; effort?: string|null; permission_mode?: string|null } }`；`defaultLead` 默认 `{ harness: "mock", model: null, effort: null, permission_mode: null }`（`createApp` 传入 `options.ct4?.lead` 或 env `NEXUSCORE_CT_LEAD_HARNESS`，默认 `"mock"`；**不会自动选真实 harness**，避免测试/默认误调真实模型）。
- `getAgent(agentId)`（不存在或非使命 agents 表行 → 404 `NXC-AGENT-NOT-FOUND`? 错误码：复用 `MISSION_NOT_FOUND`? 新增 `AGENT_NOT_FOUND` 更清晰 → `errors.ts` 新增 `AGENT_NOT_FOUND: "NXC-AGENT-NOT_FOUND"`（404）；`AGENT_BINDING_INVALID`? 复用 `VALIDATION_INVALID_REQUEST`/`MISSION_INVALID_STATE`，仅加 1 码）。
- `getActiveBinding(agentId): AgentBinding|null`（`current_binding_id` 指向且 status active；null 安全）。
- `ensureLeadBinding(mission: MissionRow): Promise<{ agent: AgentRow; binding: AgentBindingRow; session: SessionView }>`：
  - lead agent = `mission.lead_agent_id`；若已有 active binding 且其 `session_id` 对应 session 存在（`store.getSession` 且 `mission_id === mission.id`）→ 直接复用（不新建会话/新 binding）。
  - 否则取 `leadConfig = options.defaultLead`（或 `leadConfigResolver?.(mission)`），`runtime.createSession({ harness, title: \`使命主控 · ${mission.title}\`, model, effort, permission_mode }, { missionId: mission.id })`；把该 agent 现有 active bindings 置 retired（`retired_at=ts`）；插入 `agent_bindings`（`status:"active"`、`session_id`、harness/model/effort/permission_mode/harness_slot/harness_profile）；`store.updateAgent(agentId, { current_binding_id: binding.id, updated_at: ts })`。
  - 若 binding 会话失败（harness 不可用/not_ready）→ 抛 `NxcError`/`HttpError` 向上传递（executor 捕获后 failCycle）。
- `changeBinding(agentId, body: ChangeAgentBindingBody): Promise<{ agent: AgentView; binding: AgentBindingView; session: SessionView }>`：
  - agent 必须存在且 `mission_id` 非空且 status active（否则 404/409 `NXC-MISSION-INVALID_STATE`）；`mission = store.getMission(agent.mission_id)`（archived/completed → 409 `NXC-MISSION-INVALID-STATE`）。
  - 新建 session（harness `body.harness_id`，title 与 role 对应：lead `使命主控 · <title>`，member `使命成员 · <name>`；model/effort/permission_mode/workspace_path 取 body；`{ missionId }`）；把旧 active bindings 置 retired；插入新 binding active；更新 `agent.current_binding_id`、`agent.updated_at`；旧 session **保留不 resume**（不删除）。
  - 若 agent 关联 mission 作用域：调用 provisioning 给新 session 授予 mission scope（及 agent scope）读/写授权（经 `memory`），确保注入可用；旧 session 不删授权（保留审计；如需可 revoke? 不提供 revoke）。
  - 返回视图（`agentView`/`agentBindingView` 与 `sessionView` 复用已有映射函数或本模块实现）。
- `ensureMissionTeam(mission, lead: { agent, binding, session }): Promise<{ team: Team; leadMemberId: string }>`（放 `missions/agents.ts` 或 executor 内）：
  - 若 `mission.team_id` 存在且 `store.getTeam(teamId)` 存在 → 读取团队成员找到 lead member（`role==="lead"`）返回；否则 `TeamService.createTeam({ name: \`使命团队 · ${mission.title}\`, parent_session_id: binding.session_id, lead: { name: "主 Agent", harness_id: binding.harness_id, model: binding.model, effort: binding.effort, permission_mode: binding.permission_mode, harness_slot: binding.harness_slot, harness_profile: binding.harness_profile } })`；`store.updateMission(mission.id, { team_id: team.id, updated_at })`；返回 lead member id。
  - 若创建失败（已有同 parent 活动团队）→ 尽量按 `activeTeamsForParent(parent)` 采用并更新 mission.team_id；无法恢复则抛出。

### 4.2 `memory/provisioning.ts` — `MemoryProvisioner`

- 构造 `{ memory: MemoryService, now? }`（或纯函数 `ensureMissionScopes(memory, mission, { leadAgentId, leadSessionId? , teamId?, teamMemberSessionIds? })`）。
- `ensureMissionScopes(mission, opts)`：
  - `scopeId = \`scope_mission_${mission.id}\``：`memory.ensureScopeById(scopeId, { kind:"mission", owner:"owner", name:\`使命：${mission.title}\`, access_policy:"granted" })`；grant lead agent `{principal_kind:"agent", principal_id: leadAgentId, can_read:true, can_write:true, can_forget:true}`；若 leadSessionId 给出 → grant `{principal_kind:"session", principal_id: leadSessionId, can_read:true, can_write:true, can_forget:false}`。
  - lead agent scope `scope_agent_${leadAgentId}`（kind agent, name `成员：${agent.name}`）grant agent read/write/forget；若 session 给出也 grant session read/write。
  - `ensureTeamScope(teamId, { name?, memberSessions? })`：`scope_team_${teamId}` kind team owner owner name `团队：${name}`；grant given member sessions read/write（供注入/写入）；缺省无 grant。
  - 全幂等（重复调用不报错、grant upsert、不重复事件）。
- `resolveScopeForSession(session)`：`session.mission_id` → `scope_mission_<missionId>`；否则 `scope_user_default`。

### 4.3 审查发现处置与沉淀（`missions/fresh-eyes.ts` 追加方法 / 路由）

- `FreshEyesService.disposeFinding(missionId, reviewRunId, findingId, body: DisposeReviewFindingBody)`：
  - 校验 review_run 存在且 `mission_id===missionId`（404 `REVIEW_NOT_FOUND`）；finding 存在且 `review_run_id===reviewRunId && mission_id===missionId`（不存在 404 `REVIEW_NOT_FOUND`）。
  - `store.updateReviewFinding(findingId, { disposition, disposition_reason: body.disposition_reason ?? null, updated_at: ts })`（store 若缺该方法则追加）。
  - 若 `sediment_to_memory===true`：确保 mission scope（`memory.ensureScopeById(\`scope_mission_${missionId}\`, { kind:"mission", owner:"owner", name:\`使命：<title>\` })`，若已存在不覆盖）并 `memory.upsertEntry({ kind:"owner" }, { scope_id, type:"feedback", title: finding.title, summary: finding.observation.slice(0,200) 或 title, body_md: [observation, evidence, impact, suggestion].filter(Boolean).join("\n\n"), tags:["fresh-eyes","review"], source_refs:[reviewRunId, findingId], idempotency_key: \`review:${reviewRunId}:${findingNo}\`, change_reason: "review finding adopted" })`；敏感/冲突导致失败 → 仍返回 finding，不创建 memory（`memory_entry:null`）？更安全：敏感内容由 upsert 拒 400 应显式报错（`MEMORY_SENSITIVE_CONTENT`）；其他正常返回。写入成功 append mission event `memory.updated` `{ entry, source:"review_finding", review_run_id, finding_id }`。
  - 返回 `disposeReviewFindingResponseSchema.parse({ finding: reviewFindingView(latest), memory_entry: entry ?? null })`。
- 路由 `POST /api/v1/missions/:id/fresh-eyes/:reviewRunId/findings/:findingId/disposition` → 200；需 `freshEyes` 与 `memory` 已接线（`FreshEyesService` 构造已含 memory）。

### 4.4 `missions/executor.ts` — `MissionCycleExecutor`（真实周期执行）

构造依赖：`{ store, runtime, service: MissionService, budget: MissionBudgetService, decisions: DecisionService, memory: MemoryService, provisioner: MemoryProvisioner, agents: AgentService, teams: TeamService, freshEyes?: FreshEyesService, now?, newId?, leadConfig?: {harness,model,effort,permission_mode}, leadPlanReserveTokens?: number (默认 200000), turnTimeoutMs?: number (默认 600000), pollIntervalMs?: number (默认 20) }`。实现 `run(mission: MissionRow, cycle: MissionCycleRow, trigger: TriggerEventRow): Promise<void>`。

流程（硬性语义）：
1. 重新读 mission；若 mission.status 为 paused/archived/completed 或 cycle.status !== "running" → 直接返回（不写事件）。
2. `lead = await agents.ensureLeadBinding(mission)`（失败 → `failCycle`）；`team = await agents.ensureMissionTeam`；`provisioner.ensureMissionScopes(mission, { leadAgentId: lead.agent.id, leadSessionId: lead.binding.session_id, teamId: team.team.id, teamMemberSessions: team lead member session id })`。
3. 构建 Lead 提示词（`meetings` 见下）：
   - 必须包含固定标记 `NEXUSCORE_LEAD_PLAN_V1` 与 `leadCyclePlanSchema` 的 JSON 说明；包含：使命契约 JSON（title/purpose/objective/metrics/deadline/scope/non_goals/completion_policy/presets/wake_policy）、cycle_no、trigger kind/source、预算摘要（resource_strategy、available tokens/null、period）、上一已完成周期 summary（如有）、pending decisions 数量与标题（如有）、团队成员列表 `[{member_id,name,role,harness_id,model}]`、使命记忆索引（`memory.index({ kind:"agent", id: leadAgentId }, missionScopeId, { maxTokens: 800 })` 的 content，失败可空）、以及"只输出一个 ```json 代码块，不要输出其它内容"的输出约束；**不注入任何密钥**。
   - 输出解析：取最后一个 ```json ... ``` 代码块；无代码块则尝试整段 trim 后 JSON.parse；之后 `leadCyclePlanSchema.strict().parse`（未知字段报错）。解析/校验失败 → 失败路径（reason `lead_plan_invalid`）。
4. 预算（Lead 规划回合）：`reserve = budget.reserve(mission.id, { tokens: leadPlanReserveTokens, agentId: lead.agent.id, cycleId: cycle.id, source: "unknown" })`；`!reserve.ok` → `failCycle(cycle.id, { reason: "budget_exceeded", summary: "预算不足，未执行规划", missionStatus: "budget_blocked", nextWakeAt: null })`（reserve 已把 mission 置 budget_blocked 并发 `budget.exhausted`；failCycle 不改状态为 sleeping）→ 返回。
5. 发送轮次：`const posted = await runtime.postMessage(lead.binding.session_id, prompt)`；等待轮次终态（轮询 `store.getTurn(posted.turn_id)` 直到非 running，或超时用 `runtime.cancel(sessionId)` 后按失败处理；等待期间每 `pollIntervalMs`）。收集该轮 assistant 文本（`runtime.eventsPage` 分页取 `item.text.delta` 拼 `data.delta`，按 `turn_id` 过滤）与 turn 行 `usage_json`。
   - 若 `postMessage` 抛错（轮次未创建）：`budget.release(mission.id, reserve.entry.id)`；错误若为配额/封禁类（`NxcError.code === ERROR_CODES.HARNESS_BLOCKED` 或 `HARNESS_EXEC_FAILED` 且消息含 quota/额度/limit）→ `budget.markUpstreamExhausted` + `failCycle({reason:"upstream_quota", missionStatus:"budget_blocked", nextWakeAt:null})`；否则 `failCycle({reason:"lead_turn_error", missionStatus:"sleeping", nextWakeAt: computeNextWake(...)})`；返回。
   - 轮次终态：
     - `failed`/`interrupted`/`cancelled`：轮次已启动可能消耗 → 未知/已知用量保守结算：`usageTokens = usageTotal(usage_json)`；`budget.settle(mission.id, reserve.entry.id, usageTokens !== null ? { tokens: usageTokens, source: "provider" } : { source: "unknown" })`（无 tokens → 按预留额结算，source 保持 unknown）；若错误为配额/封禁类 → `markUpstreamExhausted` + `missionStatus:"budget_blocked"`，否则 `missionStatus:"sleeping"` + next wake；failCycle(reason `lead_turn_failed` 或 `upstream_quota`)；返回。
     - `succeeded`：`budget.settle(mission.id, reserve.entry.id, usageTokens !== null ? { tokens: usageTokens, source: "provider" } : { source: "unknown" })`。
6. 复查状态：重新读 mission/cycle；若 `cycle.status !== "running"` 或 mission 为 paused/archived/completed → 不再应用计划（直接返回；暂停/停止已取消周期并记事件）。
7. 解析 + 结构校验计划：
   - `task.keys` 唯一；`depends_on` 中每个 key 存在于 tasks；检测环（简单拓扑/DFS）；`assignee_member_id` 若给出必须是当前团队 member；`decisions` 用 `createDecisionBodySchema.parse`；`memory_updates` 用 `leadMemoryUpdateSchema.parse`。校验失败 → 按 `lead_plan_invalid` 失败路径（`missionStatus:"sleeping"` + next wake）。
   - `checkpointCycle(cycle.id, { phase:"planned", cycle_id, cycle_no, trigger_kind, contract_version, plan_summary: plan.summary, assessment: plan.assessment, task_keys: plan.tasks.map(t=>t.key), decisions_count: plan.decisions.length, memory_updates_count: plan.memory_updates.length, complete: plan.complete })`。
   - 幂等：若 `cycle.checkpoint_json` 先前已含 `phase:"applied"` → 跳过下面实体创建（仅完成周期收尾）。
8. 应用计划（按序；每步后若 mission 被暂停/归档/cycle 非 running → 停止后续实体创建并返回，不覆盖状态）：
   a. **memory_updates**：逐条 `memory.upsertEntry({ kind:"agent", id: leadAgentId }, { scope_id: missionScopeId, type, title, summary, body_md, tags, ...(experience 非 undefined ? { experience } : {}), idempotency_key: \`cycle:${cycle.id}:m${i}\`, change_reason: "lead cycle plan" })`；成功 → append mission event `memory.updated` `{ entry, created, scope_id: missionScopeId, source:"cycle_plan" }`（带 cycleId/agentId 归属）；捕获 `MEMORY_SENSITIVE_CONTENT`/`MEMORY_CONFLICT` → 记入 `skipped_memory` 继续（不失败整周期）；其它异常向上 → 失败路径（已写入的幂等键防重复）。
   b. **budget_increase_request**（若非 null）：`budget.requestIncrease(missionId, { amount_tokens, reason })`（内部发 `budget.increase_requested` 与 `decision.requested`；记录 decision id）。
   c. **decisions**：逐条 `decisions.createDecision(missionId, { ...d, requested_by_agent_id: leadAgentId })`（`d.kind==="budget_increase"` 时用 `budget.requestIncrease` 并传 `amount_tokens = d.cost_impact_tokens ?? 1`、`reason = d.background`；禁止来源字段覆盖）；收集 decision ids。
   d. **tasks**（若有）：`teams.createTask(team.id, { title, description, acceptance, priority: map(low=10,medium=50,high=80,critical=100), assignee_member_id: t.assignee_member_id ?? teamLeadMemberId, depends_on: resolvedIds, writable_scope, max_attempts })`；逐条按计划顺序建；收集 key→taskId；append mission event `task.assigned` `{ task_id, title, assignee_member_id, cycle_id: cycle.id, key }`。
   e. **checkpointCycle(applied)**：`{ phase:"applied", applied_at, memory_entry_ids, skipped_memory, decision_ids, budget_decision_id, task_ids, task_keys }`。
9. **目标评估与完成策略**（确定性，T13）：
   - `achieved = plan.complete === true || plan.assessment.status === "achieved"`；`deadlineReached = contract.deadline !== null && Date.parse(contract.deadline) <= Date.parse(now())`；`behind = !achieved && (plan.assessment.status === "at_risk" || plan.assessment.status === "blocked")`。
   - 分支优先级：
     1. `achieved`：
        - `completion_policy.on_target === "complete"` → **完成使命**：先 `service.completeCycle(cycle.id, { summary: plan.summary, nextWakeAt: null })`，再 `service.completeMission(missionId, { reason: "target_achieved" })`（取消 wake schedules、mission → completed、发 `mission.completed`）；`outcome = "mission_completed"`。
        - `"maintain"` → sleeping，`nextWakeAt = computeNextWake(...)`；`outcome = "maintain"`。
        - `"expand_or_complete"` → 创建决策 `{ kind:"approval", title:"目标已达成：是否扩展目标或结束使命", background: plan.summary, why_now:"周期评估显示目标已达成", options:[{id:"complete",label:"结束使命",description:"归档/完成当前目标",estimated_impact:null},{id:"expand",label:"扩展目标",description:"在授权内提出新目标",estimated_impact:null}], recommended_option_id:"complete", risks:[], reversibility:"reversible", cost_impact_tokens:null, requested_by_agent_id: leadAgentId }`；sleeping + nextWake；`outcome = "expand_decision"`。
     2. `!achieved && deadlineReached && completion_policy.on_deadline === "request_extension"` → 创建决策 `{ kind:"contract_change", title:"申请延长使命截止时间", background: plan.summary, why_now:"到达截止时间且目标未达成", options:[{id:"extend",label:"延长截止时间",description:"由用户设定新截止时间",estimated_impact:null},{id:"terminate",label:"结束使命",description:"按现状结束并归档",estimated_impact:null}], recommended_option_id:"extend", risks:[], reversibility:"reversible", cost_impact_tokens:null, requested_by_agent_id: leadAgentId }`；sleeping + nextWake；`outcome = "extension_decision"`。
     3. `behind`：`on_behind === "replan"` → `outcome = "replan"`；`"report"` → `outcome = "report"`；`"request_budget"` → 若计划含 budget_increase_request（已创建）则 `outcome="budget_request"`，否则 `outcome="report"`；均 sleeping + nextWake（除非预算 reserve 失败路径）。
     4. 其它 → `outcome = "normal"`；sleeping + nextWake。
   - 最终 checkpoint：`checkpointCycle(cycle.id, { phase:"assessed", outcome, achieved, behind, deadline_reached, assessment: plan.assessment, summary: plan.summary })`；`completeCycle(cycle.id, { summary: \`[${outcome}] ${plan.summary}\`.slice(0,500), nextWakeAt })`（除已完成使命分支已调用）；完成分支 summary 同。
10. 下次唤醒计算 `computeNextWake(contract, nowMs, plan.next_wake_seconds, defaultAgentDecidesIntervalSeconds=3600)`：
   - `manual_only` → `{ next: null, intervalSeconds: null }`；
   - `interval` → seconds = max(policy.interval_seconds ?? policy.min_cooldown_seconds, policy.min_cooldown_seconds, 1)；next = clamp(now + seconds, now + max_next_wake_days)；
   - `agent_decides` → seconds = clamp(plan.next_wake_seconds ?? max(policy.min_cooldown_seconds, 3600), policy.min_cooldown_seconds, max_next_wake_days*86400)；next = now + seconds；intervalSeconds = policy.min_cooldown_seconds（与 CT1 stub 一致）。
   - 睡眠路径：调用 `service.syncWakeSchedule(mission, false, next, intervalSeconds, policy.timezone)` 再 `completeCycle(..., nextWakeAt: next)`；`manual_only` 时 `syncWakeSchedule(mission, true, null, null, policy.timezone)`。
   - 失败/完成分支同理：`failCycle` 带 `nextWakeAt`（若非 null，先 `syncWakeSchedule`）。
- 失败路径 helper：`failCycle(cycleId, input)`（见 §4.5）——优先用 `MissionService.failCycle`。

### 4.5 `missions/service.ts` 追加 / 公开（供 worker 与 executor 共用）

- `syncWakeSchedule(mission: MissionRow, manualOnly: boolean, next: string|null, intervalSeconds: number|null, timezone: string): void`：把 CT1 worker 的 `syncWakeSchedules` 逻辑移入 service（语义逐字节保持：每使命最多一条 active wake schedule；manual_only 取消所有 active/paused wake schedule；否则保留一条 active 并更新 next/interval，没有则插入 reason `"cycle_completed"`）。
- `failCycle(cycleId, input: { reason: string; summary?: string; missionStatus?: MissionStatus; nextWakeAt?: string|null }): { cycle: MissionCycleRow; mission: MissionRow }`：cycle → failed（summary = input.summary ?? input.reason，清 lease，ended_at=ts）；若 `missionStatus` 给出且使命当前非 archived/completed → 更新 mission.status 与 `next_wake_at`（input.nextWakeAt 若 undefined 则不改 next_wake_at？定义：`nextWakeAt !== undefined ? nextWakeAt : 当前 next_wake_at`）；发 `cycle.failed` `{ cycle, reason }`；若 `input.nextWakeAt !== undefined && input.nextWakeAt !== null` 发 `wake.scheduled` `{ mission_id, next_wake_at, reason: "cycle_failed" }`。
- `completeMission(missionId, input?: { reason?: string }): MissionRow`：使命非 archived → 更新 `status:"completed"`、`next_wake_at:null`、`updated_at`；取消所有 active/paused 的 wake schedule；发 `mission.completed` `{ mission, reason }`。
- `completeCycle` 保持既有签名/语义不变；`interruptCycle` 不变。

### 4.6 `missions/worker.ts` 接入真实执行器

- `MissionWorkerOptions` 追加 `cycleExecutor?: { run(mission: MissionRow, cycle: MissionCycleRow, trigger: TriggerEventRow): Promise<void> }`。
- `processMissionTriggers` 改为 `async`（`tick()` await 它）：`beginCycle` 后若注入 `cycleExecutor` → 先合并其余 pending triggers（与 CT1 相同：`wake.skipped reason coalesced`），然后 `await cycleExecutor.run(begun.mission, cycle, first)`；否则走既有 `runStubCycle`。异常处理保持 CT1 语义（cycle failed + mission ready 等）；`run()` 内部已处理失败时不应再抛异常（除非未预期错误，worker 兜底）。
- `runStubCycle` 改为调用 `service.syncWakeSchedule`（行为与 CT1 完全一致，CT1 测试必须原样通过）。
- 注意 `ticking` 互斥保证同一时刻一个 tick；`tick()` 期间若 `stop()` 调用，行为既有；executor 等待模型轮次时不阻塞恢复（recover 仅在启动时）。

### 4.7 `Test/Mock` 适配器标记（不改变既有 mock 行为）

- `apps/server/src/adapters/mock.ts`：当 `input.text` 包含以下标记时返回对应最小合法 JSON 文本（仍在正常 `item.text.delta` 流中，usage 行为不变）：
  - `NEXUSCORE_LEAD_PLAN_V1` → 输出 `{"schema_version":1,"summary":"模拟规划完成","assessment":{"status":"on_track","progress_note":"mock","metric_updates":[]},"tasks":[],"decisions":[],"budget_increase_request":null,"memory_updates":[],"next_wake_seconds":null,"complete":false}`；
  - `NEXUSCORE_MEMORY_EXTRACT_V1` → `{"candidates":[]}`；
  - `NEXUSCORE_MEMORY_DREAM_V1` → `{"summary":"模拟整理完成","merged":[],"archived":[],"conflicts":[]}`。
- 既有 mock 测试（无标记）输出必须不变。

## 5. NM3：自动提取与 AutoDream（`apps/server/src/memory/automation.ts` + `automation-worker.ts` + `model-runner.ts`）

### 5.1 模型运行端口

- `export interface MemoryModelRequest { kind: "extract"|"dream"; systemPrompt: string; userPrompt: string; missionId: string | null; agentId: string | null; cycleId: string | null; harnessId: string | null; model: string | null; jobId: string; scopeId: string; }`
- `export interface MemoryModelResult { text: string; usageTokens: number | null; usageSource: "provider"|"estimate"|"unknown"; harnessSessionId: string | null; }`
- `export interface MemoryModelRunner { run(req: MemoryModelRequest): Promise<MemoryModelResult> }`（可抛 `NxcError`）。
- 默认实现 `RuntimeMemoryModelRunner`（构造 `{ runtime, store, now?, turnTimeoutMs?, pollIntervalMs? }`）：
  - 解析 harness：`req.harnessId ?? extract/dream 设置 harness ?? "mock"`；model 取 `req.model ?? settings.*_model ?? null`；`runtime.createSession({ harness, title: \`NexusMemory ${kind === "extract" ? "自动提取" : "AutoDream 整理"} ${req.jobId}\`, model }, req.missionId ? { missionId: req.missionId } : undefined)`；`postMessage(sessionId, systemPrompt + "\n\n" + userPrompt)`；等待轮次终态；从事件收集 assistant 文本；usage 从 turn.usage_json（total_tokens 或各分量求和；未知 → `usageTokens:null, usageSource:"unknown"`）。
  - 会话标题前缀 `NexusMemory ` 用于：app.ts runtime 注入 provider 识别为自动化内部会话 → `memory_enabled:false`、`instruction_template:""`、`index_text:""`、`degradation_labels:["automation_internal"]`（不注入记忆模板，避免递归）；`maybeEnqueueExtractForTurn` 跳过此类会话。
  - 失败（harness 不可用/轮次失败/超时）→ 抛出；worker 负责计数与预算保守结算。
  - 测试可注入自定义 `MemoryModelRunner`（`options.nxmAutomation.runner`），不调用真实 harness。

### 5.2 `MemoryAutomationService`（构造 `{ store, memory, budget?: MissionBudgetService, runner: MemoryModelRunner, settings?: Partial, now?, newId?, leaseOwner?, leaseMs? (30000), extractReserveTokens?, dreamReserveTokens?, ... }`，内部持有 MemoryStore 经 `memory.store`）

- 设置：`getSettings()` 读 `memory_settings` key `"automation"` 与 `MEMORY_AUTOMATION_DEFAULTS` 合并并 `memoryAutomationSettingsSchema.parse`；`patchSettings(patch)`（owner API 调用）合并保存并返回；未存储的字段用默认值（D-044 默认开）。
- 自动提取判定 `shouldExtract(userText, assistantText): boolean`（确定性）：
  - `extract_enabled === false` → false；`text = userText + "\n" + assistantText`；`text.trim().length < 80` → false；
  - 用户文本含 `[noextract]` 或 `本次不提取` 或 `不要记` → false；
  - 命中价值关键词正则 `/记住|记一下|偏好|喜欢|习惯|决策|约定|规则|教训|经验|反馈|以后都|不要再|务必|必须|remember|prefer|decision|convention|lesson|never again|always/i` → true；或 `text.length >= 800` → true；否则 false。
- `enqueueExtractForTurn(input: { sessionId, turnId, userText, assistantText, turnStatus }): MemoryJob | null`：
  - 跳过：`turnStatus !== "succeeded"` / assistant 空 / `shouldExtract` false / 会话是审查员会话（`store.findReviewRunByReviewerSession(sessionId)` 命中）/ 会话标题以 `"NexusMemory "` 开头 / 会话不存在；
  - 目标 scope：`session.mission_id` → `scope_mission_<missionId>`（若 scope 尚不存在则用 `memory.ensureScopeById` 创建 mission scope）；否则 `scope_user_default`；
  - mission_id = session.mission_id；agent_id：若 session 绑定到某 agent_binding（store 查 `session_id` active binding → agent_id）则记录；cycle_id null；
  - 幂等键 `extract:turn:<turnId>`；`findMemoryJobByIdempotencyKey` 命中直接返回既有；payload_json 存 `{ session_id, turn_id, mission_id, agent_id, scope_id, user_text: userText.slice(0, 8000), assistant_text: assistantText.slice(0, 8000) }`；`max_attempts` 默认 2；插入 status `pending`；返回 job 视图（不立即调模型）。
- 调度 `maybeScheduleDreams()`（每次 `tick` 开始调用）：
  - 遍历 `memory.listScopes({kind:"owner"})`；跳过 `dream_enabled === false` 或 scope.id 在 `dream_paused_scopes`；跳过已有 pending/running 的 dream job（`findActiveDreamJob(scopeId)`）；
  - 对 scope 找最近 completed dream run（`listMemoryDreamRuns(scopeId)` 中 status completed 最近 ended_at/created_at）；`since = lastDream?.ended_at ?? scope.created_at`；
  - 会话数 = `memory.store.listMemoryAccessEvents({ scopeId, limit: 500 })` 中 `actor_kind === "session"` 且 `created_at > since` 的去重 `actor_id` 数；间隔小时 = `(now - since)/3_600_000`；
  - 满足 `sessions >= dream_min_sessions && hours >= dream_min_interval_hours` → 入队 dream job（idempotency_key `dream:<scopeId>:<since>`；同时创建 `memory_dream_runs` row status pending，job.status pending，payload `{ scope_id, trigger: "threshold" }`；`mission_id` = scope_id 以 `scope_mission_` 开头时取后缀，否则 null）。
- `requestDream(scopeId, input?: { reason?: string })`（owner 手动；路由调用）：scope 必须存在（否则 404 `MEMORY_SCOPE_NOT_FOUND`）；即使 `dream_enabled=false` 或暂停阈值不满足也允许（用户显式手跑）；若已有 active dream job → 返回既有 run；否则入队（幂等键 `dream:manual:<newId>`，payload `{ scope_id, trigger:"manual", reason }`，创建 dream run pending）→ 返回 `{ dream_run }`。
- `tick(): Promise<void>`（worker 定时或测试手动）：先 `maybeScheduleDreams()`；循环（上限 8 个/次防饿死）取可执行 job：
  - `claimNextMemoryJob(leaseOwner, leaseMs, now)`（pending 或 running 且 lease 过期；无则结束）；
  - 若 job.kind === "extract" 或 "dream"：检查 mission 暂停规则：`missionId = job.mission_id`；若 mission 存在且 status ∈ `["paused","archived"]` → 若非 manual（extract 或 dream.trigger!=="manual"）：job → skipped（error `mission_paused`/`mission_archived`，不调模型、不扣预算、归还没发生的 dream run 置 cancelled? 对 dream run 置 skipped? run status enum 无 skipped → 置 failed? 用 `cancelled` 并 report null）；若是 manual：暂停/归档使命下也拒绝后台模型调用？规则：paused/archived 使命的所有记忆模型调用都跳过（用户手动 dream 也等恢复后）；简单统一跳过（skipped）。→ 更新 job 并继续下一个。
  - 取消检查：job.status 若已被取消（cancel API 直接把 pending/running job 置 cancelled，并设置 dream run cancelled）→ skip。
  - 预算（仅 mission_id 非 null）：`reserveTokens = kind==="extract" ? settings.extract_reserve_tokens : settings.dream_reserve_tokens`；若 >0 且 budget 存在：`res = budget.reserve(missionId, { tokens: reserveTokens, agentId: job.agent_id, cycleId: job.cycle_id, source: "unknown" })`；`!res.ok` → job → status `skipped`/`failed`? 用 `failed`（error `budget_exceeded`，不再重试），dream run → failed（report null）；不调模型（T13）；记录 budget_entry_id null；继续。成功记 `budget_entry_id = res.entry.id`；更新 job。
  - 执行：`attempts+1`；更新 job status running/started_at（保留 lease）；若 dream 则 dream run → running/started_at；
    - **extract**：构造 prompt：system: `你负责从对话中提取值得长期保存的记忆候选。只输出一个 JSON：{"candidates":[...]}；不要输出密钥/令牌/密码；不确定就不提取。` + 目标 scope 与类型说明；user: `目标 scope: <scopeId>\n对话（用户/助手）：\n<user_text>\n---\n<assistant_text>`，并包含标记 `NEXUSCORE_MEMORY_EXTRACT_V1`（供 mock runner 识别）；`req.harnessId = settings.extract_harness ?? sourceSession?.harness ?? null`，`req.model = settings.extract_model ?? null`；调用 runner → 解析 `memoryExtractResultSchema`（提取 JSON：去 ```json 围栏或整段）→ 逐候选 `memory.upsertEntry({kind:"owner"}, { scope_id, type,title,summary,body_md,tags, ...(experience?{experience}:{}) , idempotency_key: \`extract:${job.id}:${i}\`, change_reason: "auto extract", source_refs: [\`session:${session_id}\`, \`turn:${turn_id}\`] })`；`MEMORY_SENSITIVE_CONTENT`/`MEMORY_CONFLICT` 捕获 → 记 skipped 继续；成功 count created/updated；结果 `{ created, updated, skipped, entry_ids }`；若有 mission → append mission event `memory.updated` `{ source:"auto_extract", job_id, entry_ids }`；job → completed/ended_at/result_json；settle 预算（`usageTokens !== null ? { tokens: usageTokens, source: usageSource } : { source:"unknown" }`）。
    - **dream**：读取 active entries `memory.store.listMemoryEntries(scopeId, { status:"active" })`（上限 100 条，每条 body 截 2000 字）；构造 prompt（含标记 `NEXUSCORE_MEMORY_DREAM_V1`：任务为合并重复/标记冲突/压缩；输出 `memoryDreamPlanSchema` JSON）；harness/model 取 settings.dream_harness/dream_model，否则 mission lead binding harness（若 mission scope）否则 `"mock"`；runner → 解析 dream plan；应用前对快照涉及的条目做 revision 校验（见 §5.3）；结果 report；dream run → completed/report_json/ended_at；job → completed/result_json；settle 预算。
  - 失败（runner 抛错/JSON 解析失败）：若模型可能已调用（runner 已进入执行）→ 预算按预留保守结算（`budget.settle(missionId, budget_entry_id, { source:"unknown" })`，即 tokens 省略按预留额）；若尚未调用（构造阶段失败/解析前无 runner）→ release；`attempts < max_attempts` → job 回 pending（清 lease、error_json 最新错误、保留 attempts）否则 status failed/ended_at；dream run 失败时置 `failed`；不抛出（继续下一个 job）。
  - 取消：`cancelDream(dreamId)`：run 存在（否则 404 `MEMORY_NOT_FOUND`? 用 404 `MEMORY_NOT_FOUND` 或新增 `MEMORY_DREAM_NOT_FOUND`? 复用 `MEMORY_NOT_FOUND` 与消息即可；文档明确）；status pending/running：run → cancelled、ended_at；对应 job → cancelled、ended_at（若 running 由 worker 在应用前检查 job/run 状态取消则中止且不应用）；已终态 → 409 `MEMORY_CONFLICT`。返回 run。
  - 回滚：`rollbackDream(dreamId)`：run 必须 completed 且 `rolled_back_at === null`（否则 409 `MEMORY_CONFLICT`）；读取 `snapshot_json` `{ changes: [{ entry_id, action: "created"|"updated"|"archived", before: {type,title,summary,body_md,tags,source_refs,idempotency_key,change_reason,experience_json}|null, after_revision: number|null }] }`；逐个：
    - `created`：entry 当前存在且 revision === after_revision → 调 `memory.forget({kind:"owner"}, scopeId, entryId, { reason: "AutoDream rollback", mode: "archive" })`；否则 skipped。
    - `updated`/`archived`：entry 当前存在且 revision === after_revision 且 before 非 null → 直接更新 store `updateMemoryEntry(entryId, { type, title, summary, body_md, tags_json, source_refs_json, idempotency_key, change_reason, experience_json, status:"active", revision: revision+1 })` + 插入 `memory_revisions`（revision+1, change_reason "dream rollback", content_hash sha256(body_md)）+ `rebuildViews` + access event；否则（当前 revision 已被更新，不覆盖新版本）→ skipped。
  - 回滚后 `updateMemoryDreamRun(dreamId, { rolled_back_at: ts, report_json: reportWithRollback })`；report.rollback = `{ at, restored, archived, skipped }`；若有 mission scope append `memory.updated`? 不强制。
- `recover()`：启动时把租约过期的 running jobs 回 pending（attempts 已达上限则 failed），未完成 dream run 置 failed/cancelled？实现：对 running dream run 且 job 租约过期 → run 回 pending? 简单：`recoverStale`：running job lease 过期 → status pending、lease null；对应 dream run → pending。测试覆盖。
- `listJobs(filter)`、`listDreams(scopeId)`、`getDream(dreamId)`。
- 后台 worker：`MemoryAutomationWorker`（`start()` 定时 `intervalMs` 调 `service.tick()` 并发保护；`stop()`；`unref` 定时器）或在 `automation.ts` 内提供；`app.ts` 默认启动（`options.nxmAutomation?.startWorker === false` 可关），close 时停止。

### 5.3 Dream 应用与快照（CAS 不覆盖新事实）

- 执行 dream 时先对 scope 全部 active entries 做快照 `snapshotBefore: Map<entryId, {row, revision}>`；runner 返回 plan 后，**每个操作前重新读取当前 row**：
  - `merged[i]`：要求 `source_entry_ids` 全部存在、status active、当前 revision === 快照 revision；否则跳过该合并并记录 `conflicts.push({ entry_ids, note: "revision_changed_or_missing" })`（不部分合并）。通过则 `memory.upsertEntry({kind:"owner" }, { scope_id, type, title, summary, body_md, tags, idempotency_key: \`dream:${run.id}:merge:${i}\`, change_reason: "autodream merge", source_refs: [`dream:${run.id}`, ...source ids] })` → created entry id；随后对每个 source 调 `memory.forget({kind:"owner"}, scopeId, sourceId, { reason: "AutoDream merge", mode: "archive" })`；快照 changes 记录 created（after_revision = entry.revision）与每个 source archived（before=完整字段, after_revision = forget 后 revision）。
  - `archived[i]`：entry 存在、active、当前 revision === 快照 revision；否则 conflicts 跳过；通过则 `memory.forget(... mode:"archive", reason)`，记录 change archived。
  - `plan.conflicts` 原样并入 report.conflicts。
  - report：`{ summary, created_entry_ids, archived_entry_ids, conflicts, skipped, tokens: usageTokens, usage_source, rollback: null }`；dream run report_json 存 report + snapshot_json 存 `{ changes }`（`report_json` 给视图只取 report 字段）。
- 若回滚后再次 dream 无影响；`archived`/`merged` 源条目已被 archive 的不重复处理。

### 5.4 路由与接线（`routes.ts` / `app.ts`）

- `registerMemoryRoutes`（或新增 `registerMemoryAutomationRoutes`）增加（均 Bearer 保护）：
  - `GET /api/v1/memory/automation/settings` → `{ settings }`；`PATCH /api/v1/memory/automation/settings`（body `memoryAutomationSettingsPatchSchema`）→ `{ settings }`；
  - `GET /api/v1/memory/automation/jobs`（query `memoryJobsQuerySchema`）→ `{ jobs }`；
  - `POST /api/v1/memory/scopes/:scopeId/dreams`（body `createDreamBodySchema`，缺省 `{}`）→ 202 `{ dream_run }`；
  - `GET /api/v1/memory/scopes/:scopeId/dreams`（query limit? 默认 20，1..100）→ `{ dream_runs }`；
  - `GET /api/v1/memory/dreams/:dreamId` → `{ dream_run }`；
  - `POST /api/v1/memory/dreams/:dreamId/cancel` → `{ dream_run }`；
  - `POST /api/v1/memory/dreams/:dreamId/rollback` → `{ dream_run }`。
- `app.ts`：构造 `MemoryProvisioner`、`AgentService`、`MemoryModelRunner`（默认 RuntimeMemoryModelRunner）、`MemoryAutomationService` + worker、`MissionCycleExecutor`；`MissionWorker` 传 `cycleExecutor`（`options.ct4?.cycleExecutor === "stub"` 时不传）；`SessionRuntime` provider 增加「NexusMemory 自动化会话 → disabled injection」；AppHandle 增 `agents`、`memoryAutomation`、`memoryAutomationWorker?`、`missionExecutor`；`runtime.subscribe` 在 `turn.completed` succeeded 时调用 `memoryAutomation.enqueueExtractForTurn(...)`（从 store 读 turn/session/事件文本；异常吞掉不影响主流程）；`close()` 停 automation worker、关 store/memory。
- 路由追加：`GET /api/v1/agents/:agentId`、`PATCH /api/v1/agents/:agentId/binding`、review finding disposition（§4.3）。
- options 扩展：`ct4?: { lead?: {...}; leadPlanReserveTokens?: number; cycleExecutor?: "real"|"stub"; turnTimeoutMs?: number; pollIntervalMs?: number }`；`nxmAutomation?: { startWorker?: boolean; intervalMs?: number; runner?: MemoryModelRunner; settings?: Partial<MemoryAutomationSettings>; now?: () => string; leaseMs?: number; extractReserveTokens?: number; dreamReserveTokens?: number; defaultHarness?: string }`。

## 6. 事件

- 不新增 `MISSION_EVENT_TYPES`（保持 32 个冻结值）。新增写入复用既有类型：
  - `task.assigned`（计划任务创建，data `{ task_id, title, assignee_member_id, cycle_id, key }`）；
  - `memory.updated`（计划记忆写入 / 自动提取写入 / 审查沉淀，data `{ entry?, entry_ids?, source, scope_id? }`）；
  - `decision.requested` / `budget.increase_requested`（计划决策/增额）；
  - `cycle.checkpointed` 各阶段（phase: planned/applied/assessed）；
  - `cycle.completed` / `cycle.failed` / `mission.completed` / `wake.scheduled`。
- 团队任务与消息事件仍走 `team.event` WS；`mission.event` 广播既有实现不变。

## 7. 验收映射（主控最终复核）

- 自动化测试（CT4-BE-01..07）：
  - `ct4-schema.test.ts`（契约新 schema ≥12）；
  - `memory-migration-v2.test.ts`（store v2 幂等、jobs/dreams/settings CRUD、experience 字段读写/视图、敏感扫描 experience、ensureScopeById ≥8）；
  - `agent-binding-scopes.test.ts`（ensureLeadBinding 建内部会话+binding、复用、换绑保留 agent id/旧 binding retired/新会话 harness_session_id null、mission/agent/team scope 自动供给与 grant、路由 GET/PATCH、T12 语义 ≥8）；
  - `memory-automation.test.ts`（extract 判定/入队/幂等/审查员跳过/敏感跳过/暂停使命跳过/预算预留-结算-未知保守结算/取消/失败重试/runner 注入/事件 ≥10）；
  - `memory-dream.test.ts`（阈值调度/手跑/报告/CAS 冲突不覆盖/合并与归档/回滚成功与跳过新版本/取消/预算/T13 预算不足不调用 ≥8）；
  - `review-finding-disposition.test.ts`（disposition 更新、sediment 到 mission scope、幂等、敏感拒绝、404 ≥4）；
  - `mission-executor.test.ts`（scripted adapter：规划提示词含标记/契约/记忆索引、任务建到团队任务板并派发、事件、预算 reserve/settle、失败路径 invalid JSON/upstream quota、完整策略表 ≥8）；
  - `mission-ct4-acceptance.test.ts`（T11/T12/T13/T16/T17/T18 场景 ≥6）。
- 主控终验：`pnpm -r test`、contracts/server 两遍、typecheck/build、真实 `dist/main.js` CT4 冒烟（用临时数据目录 + 默认 mock 标记：创建使命 → start → worker tick 真实 executor → 规划完成/事件/预算台账/lead 内部会话/团队创建 → 重启保留；记忆自动提取/手跑 dream 走 mock runner 解析空结果成功；全部使用临时目录，不写 `~/.nexuscore`）；`VERIFICATION_CT4.md`。
- 真实验证（可选/后置）：如需真实模型 CT4 周期 E2E，须用户在场并另行授权（codex + cc-haha 小额度）；默认与自动化验收不使用真实 harness。

## 8. 拆单（全部由主控写工单 + MiniMax Code `task` 子代理实现 + 主控独立复跑验收）

| 工单 | 内容 | 允许改动 |
|---|---|---|
| CT4-BE-01 | 契约：`ct/lead-plan.ts`、`ct/agent.ts` 追加、`ct/mission-api.ts` 追加、`ct/review.ts` 追加、`nxm/entries.ts` experience、`nxm/automation.ts`、`errors.ts` 新增 `AGENT_NOT_FOUND`、`index.ts` 导出；`packages/contracts/test/ct4-schema.test.ts`（≥12）+ 更新受影响 nxm/冻结断言 | `packages/contracts/src/ct/*`、`nxm/*`、`errors.ts`、`index.ts`、`test/*` |
| CT4-BE-02 | MemoryStore 迁移 v2 + jobs/dreams/settings CRUD + `experience` 读写；MemoryService `ensureScopeById` + experience 传递/敏感扫描 + 视图；`memory-migration-v2.test.ts`(≥8) | `memory/store.ts`、`memory/service.ts`、`test/memory-migration-v2.test.ts`（不改 CT3 既有断言除非加字段） |
| CT4-BE-03 | `memory/provisioning.ts`、`missions/agents.ts`、`db.ts` 追加 agent/reviewFinding 小方法（如需）、路由 `GET /api/v1/agents/:id` + `PATCH /api/v1/agents/:id/binding`、app 接线 `agents`；`agent-binding-scopes.test.ts`(≥8) | `memory/provisioning.ts`(新)、`missions/agents.ts`(新)、`db.ts`、`routes.ts`、`http.ts`、`app.ts`、测试(新) |
| CT4-BE-04 | NM3：`memory/automation.ts`、`memory/automation-worker.ts`（或合并）、`memory/model-runner.ts`、Mock 标记（lead/extract/dream）、automation 路由、app 接线（含 runtime provider `NexusMemory ` 判断、turn.completed 入队、start/stop worker、close）、`memory-automation.test.ts`(≥10)、`memory-dream.test.ts`(≥8) | `memory/automation*.ts`(新)、`memory/model-runner.ts`(新)、`adapters/mock.ts`(仅加标记分支)、`routes.ts`、`http.ts`、`app.ts`、两个新测试 |
| CT4-BE-05 | 审查发现处置：`missions/fresh-eyes.ts` `disposeFinding` + 路由 + `review-finding-disposition.test.ts`(≥4) | `missions/fresh-eyes.ts`、`routes.ts`、`http.ts`、新测试 |
| CT4-BE-06 | 真实周期执行器：`missions/executor.ts` + `missions/service.ts`（`syncWakeSchedule`/`failCycle`/`completeMission`）+ `missions/worker.ts` 注入 executor + `adapters/mock.ts` lead 标记（若 BE-04 未含）+ `app.ts` 构造 executor/wiring + `mission-executor.test.ts`(≥8) + 必要时更新 CT1 冻结断言（须说明） | `missions/executor.ts`(新)、`missions/service.ts`、`missions/worker.ts`、`adapters/mock.ts`、`app.ts`、`test/mission-executor.test.ts`(新) |
| CT4-BE-07 | CT4 验收集成测试：`mission-ct4-acceptance.test.ts`（T11/T12/T13/T16/T17/T18，scripted adapters 跨 harness、持久成员任务链），不改实现代码（发现缺陷另开 `-R`） | `test/mission-ct4-acceptance.test.ts`(新) |
| CT4-BE-08 | 文档：`docs/contracts/API_v1.md` CT4 节 + `README.md` CT4 章节 + `docs/VERIFICATION_CT4.md` 由主控写 | 文档 |

> 依赖顺序：01 → 02 → 03 → 04 → 05 → 06 → 07 → 08；每单主控复跑 contracts/server（连跑两遍）/typecheck/build，清理残留子代理临时文件。
