# CT1 规格：使命生命周期（Mission Lifecycle · 契约 + 服务 + 持久调度 + 恢复）

> 版本：v1.0 · 2026-12-19 · 主控（MCode 根会话）设计
> 依据：`docs/CT_DESIGN.md` v0.1（§3.3 Mission/Cycle/Task、§4 生命周期与自主唤醒、§8 决策、§16 控制接口、§17 可靠性、§19 T01/T02/T03/T15）、`docs/CT0_SPEC.md` v1.0（契约/表已就绪）、`docs/ROADMAP.md` CT1 行、D-032/D-033/D-034。
> 范围：实现使命 HTTP 路由与独立使命列表（T01）、版本化契约、Mission 生命周期状态机、持久调度（定时/人工/事件 + 租约 + 去重 + 冷却/错过补偿）、暂停/恢复/停止、重启恢复、`mission.event` WS 与事件分页。**不做**：策略引擎拒绝/审批（CT2）、预算池引擎（CT2）、记忆/审查（CT3）、Lead 动态规划与真实模型执行（CT4）、使命 UI（CT5）。CT1 的「周期执行」是**确定性占位执行器**（写检查点、完成周期、计算下次唤醒、不调用任何模型、不创建任务）。
> 数据基础：CT0 迁移 v5 的 22 张表（`missions`、`mission_revisions`、`agents`、`mission_cycles`、`schedules`、`trigger_events`、`policy_revisions`、`mission_events`、`mission_checkpoints` 等）与 Store CRUD 已验收；**CT1 不新增迁移**，仅追加契约与业务代码。

## 1. 状态机（程序强制，MissionService 唯一入口）

`MISSION_STATUSES`（CT0 已定义）：`draft, ready, running, sleeping, waiting_approval, budget_blocked, recovering, paused, completed, archived`。

| 当前状态 | 动作 | 允许？ | 目标状态 / 说明 |
|---|---|---|---|
| `draft` | `PATCH /contract` | ✅ | 保持 `draft`，`current_version+1`，新增 `mission_revisions`（及按需 `policy_revisions`） |
| `draft` | `start` | ✅ | → `ready`；创建第一条触发事件（kind `manual`、source `mission.start`、dedupe `start:<missionId>:v<version>`，pending）；按需创建初始唤醒 schedule；emit `mission.started` |
| `draft` | `wake` / `pause` / `resume` | ❌ | 409 `NXC-MISSION-INVALID_STATE` |
| `ready` | `PATCH /contract` | ✅ | 同 draft |
| `ready` | `start` | ❌ | 409（已启动；重复 start 幂等返回 409） |
| `ready` | `wake` | ✅ | 创建/去重 manual trigger（见 §4.3），状态不变，202 |
| `ready` | `pause` | ✅ | → `paused`，emit `mission.paused` |
| `ready` | worker 运行周期 | ✅ | → `running`（§3） |
| `sleeping` | `PATCH /contract` | ✅ | 同 draft（下一次周期按新契约计算） |
| `sleeping` | `wake` | ✅ | 创建/去重 manual trigger，状态不变，202 |
| `sleeping` | `pause` | ✅ | → `paused` |
| `sleeping` | worker 运行周期 | ✅ | → `running` |
| `running` | `pause` | ✅ | → `paused`；活动周期置 `cancelled`、`ended_at`、清租约、emit `cycle.cancelled` + `mission.paused` |
| `running` | `wake` / `pause` 以外变更（PATCH contract / start / resume） | ❌ | 409 `NXC-MISSION-INVALID-STATE`（contract 变更需等周期结束或暂停后） |
| `running` | `stop` | ✅ | 活动周期 `cancelled` + emit `cycle.cancelled`，→ `archived`（§5） |
| `paused` | `resume` | ✅ | → `ready`，emit `mission.resumed`（不自动立即运行；下一次 worker tick 按 §4 规则补偿） |
| `paused` | `PATCH /contract` | ✅ | 同 draft |
| `paused` | `wake` / `start` / `pause` | ❌ | 409 |
| `waiting_approval` / `budget_blocked` | `pause` / `stop` | ✅ | pause → `paused`；stop → `archived`（这两个状态由 CT2 进入，CT1 仅支持退出到 paused/archived） |
| `recovering` | （内部过渡态） | — | `recover()` 期间进入并很快离开（→ `ready` 或 `paused`/`archived`），不长时间停留 |
| `completed` | `stop` | ✅ | → `archived`（归档保留记录） |
| `archived` | 任何动作 | ❌ | 409 `NXC-MISSION-INVALID-STATE`（只读；事件仍可查询） |
| 任意非 `archived` | `stop` | ✅ | → `archived`：取消活动周期、取消全部 active/paused schedule、pending trigger 置 `skipped` + emit `wake.skipped(reason:"mission_stopped")`、`archived_at=now`、emit `mission.stopped` + `mission.archived` |

- 非法状态/不存在：`MISSION_NOT_FOUND` 404、`MISSION_INVALID_STATE` 409；契约版本冲突：`MISSION_VERSION_CONFLICT` 409；非法契约：`MISSION_INVALID_CONTRACT` 400。
- `PATCH /contract`：`base_version` 必须等于当前 `current_version`（否则 409 版本冲突）；更新 mission `contract_json`/`current_version+1`/`title`/`updated_at`；插入 `mission_revisions(version=新版本, contract_json, change_summary, approved_by)`；若 `decision_authority/behavior_tendency/resource_strategy` 任一变化，插入新的 `policy_revisions`（`config_json` = `{decision_authority, behavior_tendency, resource_strategy, overrides:{}}`，`version = 当前最大版本+1`，`created_by = approved_by ?? "user"`）并 emit `policy.updated`；最后 emit `mission.contract_updated`（data `{ mission, revision }`）。
- 契约中的 `wake_policy` 变更后：运行时（下一次周期完成或收到 PATCH 后立即）按 §4.4 同步 wake schedule（mode 从 interval/agent_decides→manual_only 时取消 active wake schedules；manual_only→interval/agent_decides 时创建/激活 wake schedule）。

## 2. 契约追加（`packages/contracts`，v1 向后兼容）

1. `ct/cycle.ts` 的 `wakePolicySchema` 追加可选字段 `interval_seconds: z.number().int().positive().nullable().default(null)`（输出总含该字段；省略 → `null`；非法 0/负数拒绝）。
2. `ct/mission-events.ts`：`MISSION_EVENT_TYPES` 追加 `"cycle.cancelled"`（共 **31** 个；更新既有冻结计数测试 30→31）。
3. 新模块 `ct/mission-api.ts`（strict；并导出同名类型）：
   - `missionActionBodySchema = z.object({ reason: z.string().min(1).max(500).optional() }).strict()`
   - `wakeMissionBodySchema = z.object({ reason: z.string().min(1).max(500).optional(), client_request_id: z.string().min(1).max(120).optional() }).strict()`
   - `missionDetailSchema = z.object({ mission: missionSchema, agents: z.array(agentSchema), schedules: z.array(scheduleSchema), active_cycle: missionCycleSchema.nullable(), latest_cycle: missionCycleSchema.nullable() }).strict()`
   - `missionListQuerySchema = z.object({ status: z.enum(MISSION_STATUSES).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }).strict()`（注：路由用 query 解析；`limit` 默认 50；不传 status = 全部状态）
   - `missionEventsQuerySchema = z.object({ after_seq: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(500).default(100) }).strict()`（注：query 中未声明的额外键不报错——路由只取已知字段；schema 本身 strict 用 `safeParse` 前先过滤或改用非 strict；实现时允许 extra query 参数被忽略）
   - `missionEventsPageSchema = z.object({ events: z.array(missionEventSchema), last_seq: z.number().int(), head_seq: z.number().int(), has_more: z.boolean() }).strict()`
   - `wakeMissionResponseSchema = z.object({ mission: missionSchema, trigger: triggerEventSchema }).strict()`
   - 类型：`MissionActionBody / WakeMissionBody / MissionDetail / MissionListQuery / MissionEventsQuery / MissionEventsPage / WakeMissionResponse`。
4. `events.ts`：`WsServerMessage` 追加 `| { type: "mission.event"; event: MissionEvent }`（`import type { MissionEvent } from "./ct/mission-events.js"`；不改其它成员）。
5. `index.ts` 导出 `./ct/mission-api.js`。
6. 测试：新增 `contracts/test/ct-schema-mission-api.test.ts`（≥8 条：interval_seconds 默认/正反例；`cycle.cancelled` 存在且 31 个；各新 schema 正反例、unknown key 拒绝；query 默认值与边界；`missionDetailSchema` 嵌套样例；`wakeMissionResponseSchema`）。更新 `ct-schema-core.test.ts` 冻结计数 30→31 与 wakePolicy 默认对象期望（若受影响）。

## 3. 服务 `apps/server/src/missions/service.ts`（`MissionService`）

依赖注入：`{ store: Store; dataDir: string; now?: () => string; newId?: () => string }`；选项 `now/newId` 供测试注入可控时钟。

### 3.1 视图与事件
- `missionView(row): Mission`（解析 `contract_json`；`contract` 输出经 `missionContractSchema.parse` 安全解析——解析失败时抛内部错或回退默认？直接 parse，DB 由本服务写入保证合法）。
- `revisionView(row): MissionRevision`、`cycleView(row): MissionCycle`、`scheduleView(row): Schedule`、`triggerView(row): TriggerEvent`、`policyView(row): PolicyRevision`（一律经契约 schema.parse 保证输出合法）。
- `appendEvent(missionId, type, data, opts?: { cycleId?, taskId?, agentId?, dedupeKey?, visibility? }): MissionEvent`：`seq = headMissionEventSeq(missionId) + 1`；写 `mission_events`（`schema_version: 1`，`visibility: "mission"`）；同步通知订阅者；返回 view。若 `dedupeKey` 已存在（`findMissionEventByDedupe`）→ 返回既有事件（不重复写/不重复广播）。
- `subscribe(listener: (event: MissionEvent) => void): () => void`（http.ts 用它广播 `mission.event`）。
- `listEvents(missionId, afterSeq, limit): MissionEventsPage`：先 `requireMission`；取 `after = max(0, after_seq)`；`store.listMissionEvents(missionId, after, limit + 1)` 取限内与 `has_more`；`head_seq = headMissionEventSeq`；`last_seq = events.length ? events[last].seq : after`；返回 `missionEventsPageSchema` 结构（`events` 用 view）。
- `appendAgent`：创建使命时落一条 lead agent：`role:"lead", name:"主 Agent", status:"active", behavior_tendency: contract.behavior_tendency, memory_scope:"mission"`，mission.lead_agent_id 指向它。`getDetail` 返回该 mission 的 agents（`store.listAgents(missionId)`）、schedules（`store.listSchedules(missionId)`）、`active_cycle` = 最近一个 `status === "running"` 的周期（`listMissionCycles` 逆序找）或 null、`latest_cycle` = 最近创建的周期（`cycle_no` 最大）或 null。

### 3.2 生命周期方法（全部同步；非法状态抛 `HttpError`，码见 §1）
- `createMission(body: CreateMissionBody): MissionDetail`（或返回 `{ mission, revision, policy }`；统一 `MissionDetail` 便于路由响应）：
  - 校验 `missionContractSchema.parse(body)`；生成 id/now；插入 `missions`（`status:"draft"`, `current_version:1`）；插入 `mission_revisions(version:1, change_summary:"初始契约", approved_by:null, effective_at:now)`；插入 `policy_revisions(version:1, config = {decision_authority, behavior_tendency, resource_strategy, overrides:{}}, created_by:"user")`；插入 lead agent 并回填 `lead_agent_id`；emit `mission.created`（data `{ mission }`）；返回 detail。
- `listMissions(query?: { status?: MissionStatus; limit?: number }): Mission[]`：按 `updated_at DESC, id DESC`；`limit` 默认 50；`store.listMissions({status})` 后截断。
- `getDetail(id): MissionDetail`。
- `patchContract(id, body: PatchMissionContractBody): MissionDetail`：见 §1；`approved_by` 存 `body.approved_by ?? null`；`change_summary` 缺省 `"契约更新"`。
- `start(id, body?: MissionActionBody): MissionDetail`：仅 `draft`（或 `ready`? 见 §1：ready 再次 start 409）；置 `status:"ready"`；写初始 trigger（dedupe `start:<id>:v<current_version>`，kind `manual`，source `mission.start`，payload `{ reason }`，pending）；emit `mission.started`；若 wake_policy.mode 非 manual_only 且无 active wake schedule，创建 wake schedule（见 §4.4，`next_wake_at = null`，由首个周期完成时计算/回填；允许 next_wake_at 为 null 表示尚未排定）并回填 mission.next_wake_at = null。返回 detail。**注意**：不直接跑周期（由 worker tick 处理 pending trigger）。
- `wake(id, body?: WakeMissionBody): WakeMissionResponse`：仅 `ready`/`sleeping`（否则 409）；dedupeKey = `body.client_request_id ? \`api:${body.client_request_id}\` : \`api:${newId()}\``；若已存在同 dedupe 的 trigger → 直接返回 `{ mission, trigger: 既有 }`（幂等，不再发事件）；否则插入 trigger（kind `manual`, source `api.wake`, payload `{ reason }`, status `pending`），emit `wake.triggered`（data `{ trigger, source:"api.wake" }`）；返回 `{ mission, trigger }`。
- `pause(id, body?: MissionActionBody): MissionDetail`：按 §1；把该 mission 所有 `status==="running"` 的 cycle 置 `cancelled`（`ended_at=now`，清 lease_owner/lease_expires_at，summary 写入 reason ?? "paused"）并逐个 emit `cycle.cancelled`（data `{ cycle, reason }`）；回滚 pending? 保留 pending triggers（恢复后处理）；emit `mission.paused`（data `{ mission, reason }`）。
- `resume(id, body?: MissionActionBody): MissionDetail`：仅 `paused`；→ `ready`；emit `mission.resumed`。
- `stop(id, body?: MissionActionBody): MissionDetail`：按 §1：取消 running cycles（同 pause 逻辑，emit `cycle.cancelled`）；把该 mission 所有 `active`/`paused` schedules 置 `cancelled`（`updated_at=now`）；所有 `pending` trigger 置 `skipped`（`processed_at=now`）并 emit `wake.skipped`（data `{ trigger_id, reason:"mission_stopped" }`，dedupeKey 可空）；mission `status:"archived"`, `next_wake_at:null`, `archived_at:now`；emit `mission.stopped` + `mission.archived`。
- `recordContractChange` 内部错误码映射：`HttpError(ERROR_CODES.MISSION_NOT_FOUND, ...)` 404；`MISSION_INVALID_STATE` 409；`MISSION_VERSION_CONFLICT` 409；校验失败抛 `MISSION_INVALID_CONTRACT` 400（路由层 parseBody 已 400 亦可）。

### 3.3 供 worker 使用的辅助方法（导出或类方法）
- `beginCycle(missionId, trigger: TriggerEventRow, leaseOwner: string, leaseMs: number): { cycle: MissionCycleRow; mission: MissionRow }`（在调用方完成状态校验后；计算 `cycle_no = max(cycle_no)+1`；插入 cycle `status:"running"`, `trigger_kind: trigger.kind`, `trigger_event_id: trigger.id`, `lease_owner`, `lease_expires_at = now + leaseMs`, `started_at: now`；清 mission.next_wake_at? 保留；更新 mission `status:"running"`；emit `cycle.started` data `{ cycle }`）。
- `checkpointCycle(cycleId, state: Record<string, unknown>): void`：取 cycle；`mission_checkpoints` insert（`state_json: JSON.stringify(state)`）；更新 cycle `checkpoint_json`（含 `{ ...state, saved_at: now }`）；emit `cycle.checkpointed` data `{ cycle, checkpoint: state }`。
- `completeCycle(cycleId, input: { summary: string; missionStatus: "sleeping"; nextWakeAt: string | null; schedulePlan?: ... }): { cycle; mission }`：更新 cycle `status:"completed"`, `summary`, `ended_at`, 清 lease；更新 mission `status:"sleeping"`, `next_wake_at`, `updated_at`；emit `cycle.completed` data `{ cycle, summary }`；若 `nextWakeAt` 非空 emit `wake.scheduled` data `{ mission_id, next_wake_at, reason:"cycle_completed" }`。
- `cancelCycle(...)`/`interruptCycle(...)` 供 worker recover 用（内部可自行实现）。
- `requireMissionRow(id)` / `view` / `appendEvent` 公开给 worker。

## 4. Worker / 调度器 `apps/server/src/missions/worker.ts`（`MissionWorker`）

选项：`{ store; service: MissionService; now?: () => string; newId?: () => string; intervalMs?: number (默认 250); leaseMs?: number (默认 300000); leaseOwner?: string (默认 `pid:${process.pid}:${randomUUID()}`); defaultAgentDecidesIntervalSeconds?: number (默认 3600) }`。方法：`tick(): Promise<void>`（串行防重入，`ticking` 标志同 TeamWorker）、`recover(): void`（同步，启动时调用）、`start(): () => void`、`stop(): void`（`start` 返回 stop 函数，timer `unref()`，同 TeamWorker 风格）。

### 4.1 到期调度 → 触发事件（`promoteDueSchedules`）
- 取所有 `status === "active"` 且 `next_wake_at !== null && next_wake_at <= nowIso` 的 schedules（可经 store 新方法 `listDueSchedules(nowIso): ScheduleRow[]`——若 Store 无此方法，可在 service/worker 通过 `listSchedules` 需要 missionId 不可行 → **新增 Store 方法 `listDueSchedules(nowIso: string): ScheduleRow[]`**（`WHERE status='active' AND next_wake_at IS NOT NULL AND next_wake_at <= ? ORDER BY next_wake_at ASC, id ASC`）；本单允许改 `db.ts` 仅追加该方法）。
- 对每个到期 schedule：
  1. 取 mission；不存在或状态 `archived`/`completed` → schedule 置 `cancelled`，continue。
  2. mission 状态 `paused`（或 `waiting_approval`/`budget_blocked`/`recovering`/`draft`）→ **不创建 trigger、不推进 next_wake_at**（保持到期，等恢复后补偿），continue。
  3. 其他可唤醒状态（`ready`/`sleeping`/`running`）：计算 `scheduledFor = schedule.next_wake_at`；`dedupeKey = \`schedule:${schedule.id}:${scheduledFor}\``；若 `findTriggerEventByDedupe(missionId, dedupeKey)` 不存在 → 插入 trigger（`kind:"timer"`, `source:"schedule"`, `payload_json: JSON.stringify({ schedule_id, scheduled_for: scheduledFor, interval_seconds })`, `status:"pending"`）并 emit `wake.triggered`（data `{ trigger, source:"schedule" }`）；已存在则跳过（幂等，不重复触发）。
  4. 推进 schedule：
     - `interval_seconds !== null`：从 `scheduledFor` 起按 `interval_seconds` 步进，直到 `> now`；`skipped = 步进次数 - 1`；若 `skipped > 0` → emit `wake.skipped`（data `{ schedule_id, reason:"missed_while_paused_or_offline", skipped_count: skipped, next_wake_at: 新值 }`）；更新 schedule `next_wake_at = 新值, updated_at = now`。
     - `interval_seconds === null`：一枪触发；置 schedule `status:"fired"`, `next_wake_at = null`, `updated_at = now`。
  5. 刷新 mission.next_wake_at = 该 mission 最早 active schedule 的 next_wake_at（无则 null），更新（不改 updated_at? 可改）。
- 同一 tick 中同一 mission 多条到期 schedule 都各自产生 trigger（dedupe 各自独立）；随后 `processTriggers` 只跑一个周期、其余 coalesced（§4.2）。

### 4.2 处理待处理触发（`processTriggers`）
- 逐 mission 取 `pending` triggers（按接收顺序 `received_at ASC, rowid ASC`，Store 可新增 `listPendingTriggers(missionId?)` 或复用 listTriggerEvents(missionId,{status:"pending"})；可逐 mission 遍历 `listMissions({})`）。
- 对每个 mission：
  - 取 pending triggers；无则跳过。
  - 若 mission 状态 `paused`/`draft`/`waiting_approval`/`budget_blocked`/`recovering` → 保持 pending，跳过。
  - 若 mission 状态 `archived`/`completed` → 全部标记 `skipped` + emit `wake.skipped(reason:"mission_terminal")`，continue。
  - 若 mission 状态 `running`（有活动周期）→ 检查其 running cycle：若存在且 `lease_expires_at <= now`（租约过期，视为崩溃残留）→ 先按 recover 逻辑中断该 cycle（`status:"interrupted"`, `ended_at`, 清租约, emit `cycle.failed` data `{cycle, reason:"lease_expired"}`；mission → `ready`），然后继续；若租约有效 → 把全部 pending triggers 标记 `skipped` + emit `wake.skipped(reason:"cycle_in_progress")`，continue（T02 单主控周期）。
  - 此时 mission 为 `ready`/`sleeping`：取最早的 pending trigger `first`；在一个事务/按序操作中：
    - `beginCycle(mission.id, first, leaseOwner, leaseMs)`（带 `trigger_event_id`）；标记 `first` `status:"processed"`, `cycle_id`, `processed_at`；
    - 运行 **占位周期执行**（§4.3）；
    - 周期完成后，把该 mission 剩余 pending triggers 全部标记 `skipped` + emit `wake.skipped(reason:"coalesced")`（T02）。
  - 错误处理：`beginCycle`/占位执行抛错时（理论上仅 DB 错）：把 cycle 置 `failed`（若已建）、mission 置 `ready`（或 `recovering`），emit `cycle.failed`；该 trigger 置 `skipped`（或 failed）；不抛出 tick 循环（继续其它 mission）。

### 4.3 占位周期执行（`runStubCycle`，CT1 不调用任何模型/不创建任务）
1. 计算占位「下一步」：写检查点 `state_json = { phase:"planned", cycle_id, cycle_no, trigger_kind: first.kind, contract_version, planned_tasks: [], note:"CT1 生命周期占位执行器；策略/规划/执行将在 CT2/CT4 接入" }`（`checkpointCycle`）。
2. 计算下次唤醒 `nextWakeAt`（基于当前契约 `wake_policy`；`now` 为注入时钟）：
   - `mode === "interval"`：`interval = max(wake_policy.interval_seconds ?? wake_policy.min_cooldown_seconds ?? 1, wake_policy.min_cooldown_seconds, 1)`（单位秒）；`next = now + interval*1000`；clamp 到 `now + max_next_wake_days*86400000`。
   - `mode === "agent_decides"`：CT1 占位默认 `interval = max(min_cooldown_seconds, defaultAgentDecidesIntervalSeconds)`（默认 3600s）；`next = now + interval*1000`，clamp；注：CT4 将由 Lead 提议替代该默认。
   - `mode === "manual_only"`：`next = null`。
3. 同步 wake schedule（§4.4）：若 `mode === "manual_only"` → 取消该 mission 所有 active/paused wake schedules；否则确保存在一条 status `active` 的 wake schedule（kind `wake`，`interval_seconds = interval`，`next_wake_at = next`，`reason = "cycle_completed"`，`created_by_agent_id = mission.lead_agent_id`），存在则更新之（多条 active 则各取消仅留一条）。
4. `completeCycle(cycleId, { summary: "CT1 占位周期完成（未调用模型）", missionStatus: "sleeping", nextWakeAt: next })`。

### 4.4 唤醒 schedule 规则
- 每个使命最多一条 `active` 的 `kind:"wake"` schedule（多则保留最近更新的、其余取消）。
- `start` 时：若 `mode !== "manual_only"` 且无 active wake schedule → 插入一条（`interval_seconds` 先填合理值或 null，`next_wake_at: null`, `timezone: wake_policy.timezone`），等首个周期完成由 §4.3 回填。
- `PATCH /contract` 时若 `mode` 切到 `manual_only` → 立即取消该 mission 所有 active/paused wake schedules，`mission.next_wake_at = null`；若从 `manual_only` 切出且无 active wake schedule → 插入 active wake schedule（`next_wake_at: null`，下次周期完成回填）。
- `native timezone` 字段仅存储，不参与计算（时间为 ISO UTC 字符串）。

### 4.5 启动恢复 `recover()`（在 app.ts `createApp` 中调用，位于 runtime/team/isolation/budget 恢复之后、`missionWorker.start()` 之前；服务重启时同步执行）
- 遍历所有 mission：
  - 若状态 `archived`/`completed`：把其任何 `running` cycle 置 `interrupted`（`ended_at=now`，清租约，emit `cycle.failed(reason:"stopped")`），不动 mission。
  - 若存在 `running` cycle（说明上次进程中断）：
    - cycle → `status:"interrupted"`, `ended_at: now`, `summary:"进程重启中断"`, 清 lease；emit `cycle.failed`（data `{ cycle, reason:"process_restart" }`）；
    - mission 若为 `paused` → 保持 `paused`（仅清 cycle）；若为 `running` 或其它可恢复状态（`ready`/`sleeping`）→ 进入 `recovering`：emit `recovery.started`（data `{ mission_id, from_cycle_id }`）；更新 mission `status:"ready"`, `next_wake_at` 保持/清空（后续 tick 计算）, `updated_at=now`；emit `recovery.completed`（data `{ mission_id, interrupted_cycle_id }`）。
  - 若 mission 状态为 `recovering`（异常残留、无 running cycle）：emit `recovery.started/completed` 并置 `ready`（若此前是 paused 无从得知 → 保守 `ready`）。
  - 其它状态不变（`paused` 保持暂停；`draft` 保持；`waiting_approval`/`budget_blocked` 保持）。
- 不自动在 `recover()` 中跑周期；恢复后首次 `tick()` 会处理 pending triggers / 到期 schedule（T03）。
- `recover()` 幂等：连续调用两次第二次无变更、不再发事件。

## 5. 路由与接线

### 5.1 `apps/server/src/routes.ts`（`registerMissionRoutes(app, missions)`，当 `m4` 之外新增 `options.missions`）
全部走现有 `/api/` Bearer `onRequest` 钩子（无 token 401）：
- `POST /api/v1/missions` body `createMissionBodySchema` → 201 `{ mission: detail }`（返回 `missionDetailSchema` 结构，直接 `return detail`）。
- `GET /api/v1/missions` query 解析 `missionListQuerySchema`（status/limit；非法 query → 400 VALIDATION）→ 200 `{ missions: Mission[] }`（按 updated_at DESC）。
- `GET /api/v1/missions/:id` → 200 `missionDetailSchema`。
- `PATCH /api/v1/missions/:id/contract` body `patchMissionContractBodySchema` → 200 `missionDetailSchema`。
- `POST /api/v1/missions/:id/start` body 可选 `missionActionBodySchema`（无 body 视为 `{}`）→ 200 `missionDetailSchema`。
- `POST /api/v1/missions/:id/wake` body 可选 `wakeMissionBodySchema` → **202** `wakeMissionResponseSchema`（`{ mission, trigger }`）。
- `POST /api/v1/missions/:id/pause` / `resume` / `stop` body 可选 `missionActionBodySchema` → 200 `missionDetailSchema`。
- `GET /api/v1/missions/:id/events` query `missionEventsQuerySchema`（只取已知字段）→ 200 `missionEventsPageSchema`。
- `GET /api/v1/missions/:id/events` 之外不新增其它路由；`/api/v1/sessions` 等既有路由不动。
- 注意：路由顺序 `GET /api/v1/missions/:id` 与 `/events` 不冲突（Fastify 静态段优先）；`POST` 动作路径各自独立。

### 5.2 `apps/server/src/http.ts`
- `startServer` options 增 `missions?: MissionService`；`registerRoutes(..., m4, missions)`；`missions.subscribe((event) => 广播 { type:"mission.event", event } 给所有 OPEN socket，不进 events 表、不动 seq/ready)`（与 `team.event` 相同模式，记得关闭时 unsubscribe）。

### 5.3 `apps/server/src/app.ts`
- 构造顺序：`missions = new MissionService({ store, dataDir, ...(options?.missions?.service ?? {}) })`；`missionWorker = new MissionWorker({ store, service: missions, ...(options?.missions?.worker ?? {}) })`；
- 恢复顺序：`runtime.recover(); install.recover(); worker.recover(); await isolation.recoverAll(); budget.recoverAll(); missionsRecover=missionWorker.recover();` 然后 `stopMissionWorker = options?.missions?.startWorker === false ? undefined : missionWorker.start();`（默认 true，intervalMs 250）。
- `AppHandle` 增 `missions: MissionService; missionWorker: MissionWorker;`；`startServer(..., { ..., missions })`；`close()` 先停 missionWorker（`stopMissionWorker?.()`）再停 team worker/server/store。
- `options` 增 `missions?: { service?: MissionWiringOptions; worker?: Partial<Omit<MissionWorkerOptions, "store"|"service">>; startWorker?: boolean }`。
- 既有 `m4` 选项与行为不变。

## 6. 验收（对应 CT1 验收条件与 T01/T02/T03/T15）

### 6.1 自动化测试（主控最终复跑）
- `apps/server/test/mission-lifecycle.test.ts`（CT1-BE-02a，≥10 条）：创建（DRAFT + revisions v1 + policy v1 + lead agent + 事件 mission.created）→ 列表/详情；PATCH contract（版本+1、revision 追加、policy 追加、冲突 409、RUNNING 时 409、非法契约 400）；非法流转 409/404；start（READY + start trigger + mission.started）；wake（READY/SLEEPING 202 + trigger + wake.triggered；DRAFT/PAUSED/ARCHIVED 409；client_request_id 幂等返回同 trigger）；pause（含取消 running cycle + cycle.cancelled + mission.paused）；resume（PAUSED→READY + mission.resumed）；stop（→ARCHIVED、schedules cancelled、pending triggers skipped、mission.stopped + mission.archived；终止后任何动作 409；事件仍可查）；events 分页（after_seq/limit/has_more/head_seq/last_seq 升序）；无 token 401；WS `mission.event` 收到广播（可借助 `ws` 连接或验证订阅回调——若测 WS 需按既有 team-api 测试的 WS 方式）。
- `apps/server/test/mission-worker.test.ts`（CT1-BE-02b，≥9 条，注入假时钟/短 interval/`startWorker:false` 手动 tick）：start → tick 运行首个周期（RUNNING→SLEEPING、cycle completed、checkpoint、`cycle.started/checkpointed/completed`、`wake.scheduled`、lead agent 存在、无模型调用/mock 未被触发）；interval schedule 到期 → trigger + cycle；**重复 tick/重复到期只产生一个周期（T02 核心）**；wake 期间 RUNNING → 后续 pending trigger 被 skipped(coalesced) 且只一个周期；pause 后到期 schedule 不触发、resume 后 tick 补偿一次并推进 next_wake_at；missed 多周期（时钟跳 3 个 interval）→ 只一个 trigger + `wake.skipped(skipped_count=2)`；租约过期 running cycle 在 tick 中被中断并继续；`recover()` 处理 running cycle（interrupted + cycle.failed + recovery.started/completed + ready）+ 幂等；失败/异常（如 schedule 指向 archived mission）→ 取消 schedule 不崩。
- `apps/server/test/mission-acceptance.test.ts`（CT1-BE-02c，≥4 条，按 T 编号命名场景）：
  - **T01**：创建使命 + 用 `runtime.createSession(input, { missionId })` 造内部会话 → `GET /api/v1/sessions` 不含、`?include_mission=1` 含；使命数据在重启（二次 `createApp` 同 dataDir）后仍在（独立恢复）。
  - **T02**：使命 interval 调度 + 到点；重复 tick/重复到期触发只产生 1 个主控周期（cycle 数=1，trigger dedupe 不重复），并验证 `GET /api/v1/missions/:id/events` 可看到 `wake.triggered`/`cycle.completed`。
  - **T03**：模拟崩溃：先完成一个周期，再用 store 直接布置「mission=running + 一条 running cycle 带租约与 checkpoint」模拟中断；关闭并同 dataDir 重建 app（或调用 recover）→ cycle interrupted、recovery 事件、mission ready；时钟越过多个 interval → 下一次 tick 只运行一个补偿周期且不重复已完成周期（cycle 总数=2），`wake.skipped` 记录跳过数。
  - **T15**：stop 后推进时钟 + 多次 tick + wake API → 不新增 cycle/trigger，wake 返回 409；历史周期与事件仍可查询；已有 pending triggers 已 skipped；`mission.stopped`/`mission.archived` 存在。
- `contracts` 测试（CT1-BE-01，≥8 新增 + 冻结计数更新）；全部既有 contracts/server 测试保持通过（仅允许更新冻结计数/默认对象断言：`MISSION_EVENT_TYPES` 30→31 及 wakePolicy 默认期望）。

### 6.2 主控最终复核
- `pnpm -r test`（全仓）、`server test` 两遍、contracts test、typecheck/build 全部 exit 0。
- 主控独立冒烟（真实 `dist/main.js` 可选，或通过 API 脚本）：创建使命 → start → 等 worker 自动运行周期 → events 展示 → stop；重启后使命仍在。
- `~/.nexuscore` 无新写入；`.box-agent*` 清理；无遗留进程；既有团队/会话流程回归（至少 server 测试内覆盖）。

## 7. 拆单

| 工单 | 内容 | 允许改动 |
|---|---|---|
| CT1-BE-01 | 契约追加（§2）：cycle.ts `interval_seconds`、mission-events.ts +`cycle.cancelled`(31)、新 `ct/mission-api.ts`、events.ts `mission.event`、index.ts、测试（新增 + 冻结计数 30→31） | `packages/contracts/src/ct/cycle.ts`、`ct/mission-events.ts`、`ct/mission-api.ts`(新)、`events.ts`、`index.ts`、`contracts/test/ct-schema-core.test.ts`（仅冻结 30→31 与 wakePolicy 默认）、`contracts/test/ct-schema-mission-api.test.ts`(新) |
| CT1-BE-02a | MissionService（§3）+ 路由（§5.1）+ http WS 广播（§5.2）+ app 接线（§5.3 仅 Missions 部分，worker 可先占位构造？——本单先构造 worker 类尚未存在不行：改为本单只接 service/routes，worker 在 02b 加入 app） + `test/mission-lifecycle.test.ts` | `apps/server/src/missions/service.ts`(新)、`routes.ts`、`http.ts`、`app.ts`（仅接 MissionService + server 选项）、`test/mission-lifecycle.test.ts`(新) |
| CT1-BE-02b | MissionWorker（§4）+ Store `listDueSchedules` + app 构造/恢复/start/close 接入 + `test/mission-worker.test.ts` | `apps/server/src/missions/worker.ts`(新)、`db.ts`（仅追加 `listDueSchedules`）、`app.ts`、`test/mission-worker.test.ts`(新) |
| CT1-BE-02c | T01/T02/T03/T15 验收测试 `test/mission-acceptance.test.ts`（+如发现缺陷允许最小修复 `missions/service.ts`/`missions/worker.ts` 并在报告列出） | `apps/server/test/mission-acceptance.test.ts`(新)、必要时 `missions/service.ts`/``worker.ts` |
| CT1-BE-03 | 文档：`docs/contracts/API_v1.md` 追加「v1 追加：CT1 使命生命周期与调度」；`README.md` CT1 章节 | `docs/contracts/API_v1.md`、`README.md` |

主控另行输出 `docs/VERIFICATION_CT1.md`、更新 `docs/ROADMAP.md` 进度。

## 8. 明确不做 / 留待后续
- 策略引擎/决策中心/预算池/审批流（CT2）；记忆/审查（CT3）；Lead 规划与真实模型周期执行、团队任务联动（CT4）；使命 UI/通知/审批界面（CT5）；远程 TLS/多设备（CT5/CT6）。
- 不做任务（Mission Task）创建/依赖/执行；占位周期不产生任务、不调用适配器。
- 不改既有团队/会话/M4 路由与语义；`WsServerMessage` 只追加 `mission.event`。
