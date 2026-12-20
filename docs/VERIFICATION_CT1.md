# CT1 验证记录（持续思考模式 · 阶段 1：使命生命周期 / 持久调度 / 恢复）

> 日期：2026-12-19 下午 · 主控（MCode 根会话）独立复核
> 状态：**CT1 ✅ 通过主控复核**——使命 HTTP 路由与独立使命列表（T01）、版本化契约、Mission 生命周期状态机、持久调度（定时/人工 + 租约 + 去重 + 冷却/错过补偿）、暂停/恢复/停止（T15）、重启恢复（T03）、`mission.event` WS 与事件分页；CT1 周期执行为**确定性占位执行器**（不调用模型、不创建任务，Lead 规划/策略/预算/记忆/审查留 CT2–CT4）。全部实现由**小浣熊 ACP · MiniMax M4**完成、主控逐单独立复跑；本阶段无真实模型调用、无新迁移。
> 依据：`docs/CT1_SPEC.md` v1.0、`docs/CT_DESIGN.md` v0.1（§3.3/§4/§16/§17/§19 T01·T02·T03·T15）、`docs/ROADMAP.md` CT1、D-032/D-033/D-034。

## 1. 工单与交付总览

| 工单 | 内容 | 主控复跑后结果 | 报告 |
|---|---|---|---|
| 主控设计 | `docs/CT1_SPEC.md` v1.0：状态机表（draft/ready/running/sleeping/paused/waiting_approval/budget_blocked/recovering/completed/archived）、契约追加清单、MissionService 接口、MissionWorker 调度/租约/占位周期/恢复规则、9 个端点与 202/201/200 语义、T01/T02/T03/T15 验收口径、拆单 | 设计冻结 | — |
| CT1-BE-01 | 契约追加：`wakePolicySchema.interval_seconds`（可选正整数/null 默认 null）；`MISSION_EVENT_TYPES` +`cycle.cancelled`（31 个）；新 `ct/mission-api.ts`（`missionActionBodySchema`、`wakeMissionBodySchema`、`missionDetailSchema`、`missionListQuerySchema`、`missionEventsQuerySchema`、`missionEventsPageSchema`、`wakeMissionResponseSchema` + 7 类型）；`events.ts` `WsServerMessage` +`{type:"mission.event", event}`；`index.ts` 导出；新增 `ct-schema-mission-api.test.ts` 10 条；更新冻结计数 30→31 与 wake_policy 默认期望 | contracts **73/73**（63→73），build 0 | `docs/reports/CT1-BE-01.md` |
| CT1-BE-02a | `apps/server/src/missions/service.ts`：`MissionService`（视图/事件 `appendEvent`+去重+订阅/`listEvents`；`createMission`（DRAFT + revisions v1 + policy v1 + lead agent + `mission.created`）、`listMissions`、`getDetail`（agents/schedules/active_cycle/latest_cycle）、`patchContract`（版本冲突 409、revision 追加、policy 按预设变化追加、wake schedule 同步）、`start`（READY + start trigger + wake schedule + `mission.started`）、`wake`（READY/SLEEPING 202、`client_request_id` 幂等）、`pause`（取消 running cycle + `cycle.cancelled` + `mission.paused`）、`resume`、`stop`（ARCHIVED + 取消周期/schedules/skipped triggers + `mission.stopped`/`mission.archived`）、`beginCycle`/`checkpointCycle`/`completeCycle`/`interruptCycle`）；`routes.ts` 9 个使命路由；`http.ts` `mission.event` WS 广播/取消订阅；`app.ts` 构造 MissionService 并暴露 `AppHandle.missions`；`mission-lifecycle.test.ts` 新增（含 WS 广播、401、分页、非法流转） | server **488/488** ×2（476→488），typecheck/build 0 | `docs/reports/CT1-BE-02a.md` |
| CT1-BE-02b | `apps/server/src/missions/worker.ts`：`MissionWorker`（`recover()` 幂等：running cycle→interrupted+`cycle.failed(process_restart)`+`recovery.started/completed`+mission ready、paused 仅中断、archived/completed 不动、残留 recovering→ready；`tick()` 防重入；`promoteDueSchedules` 到期去重键 `schedule:<id>:<scheduled_for>`、`wake.triggered`、定频步进 `wake.skipped(skipped_count)`、一次性→fired、刷新 `mission.next_wake_at`；pause/waiting 等不推进到期 schedule；`processTriggers` pending 合并 `coalesced`、running 有效租约 `cycle_in_progress`、租约过期中断 `lease_expired` 后继续、terminal→skipped；`runStubCycle` planned 检查点 + 按 interval/agent_decides/manual_only 计算 next（clamp max_next_wake_days）+ 单条 active wake schedule 同步 + `completeCycle`；异常不抛、置 failed/ready/skipped；`start/stop` 250ms unref）；`db.ts` 追加 `listDueSchedules`；`app.ts` 构造 worker、`budget.recoverAll()` 后 `missionWorker.recover()`、默认启动、`close()` 先停；`mission-worker.test.ts` 11 条 | server **499/499** ×2（488→499），typecheck/build 0（注：小浣熊自测期间 1 次 `ct-store-core.test.js` 文件级偶发失败，单独复跑 8/8、其后两遍 499/499；主控两遍亦全绿） | `docs/reports/CT1-BE-02b.md` |
| CT1-BE-02c | 新增 `apps/server/test/mission-acceptance.test.ts` 4 条：**T01**（使命内部会话不进普通会话列表、`?include_mission=1` 可见、重启后使命与事件仍在）、**T02**（定时到期连续 tick 只产生 1 个主控周期 + schedule trigger 恰 1 条 + `wake.triggered`/`cycle.completed` 计数 + `client_request_id` 幂等）、**T03**（模拟崩溃现场→重启恢复：running cycle interrupted + `cycle.failed(process_restart)` + `recovery.started/completed` + ready；越过 3 个 interval 后 tick 只补偿 1 次、不重跑已完成周期、`wake.skipped.skipped_count >= 2`）、**T15**（stop→archived：schedules 全 cancelled、pending trigger skipped、后续 tick/wake 不新增周期且 wake 409、记录保留可查）；**未修改 service/worker** | server **503/503** ×2（499→503） | `docs/reports/CT1-BE-02c.md` |
| CT1-BE-03 | 文档：`docs/contracts/API_v1.md` 追加「v1 追加：CT1 使命生命周期与调度」（9 端点、状态机、调度/占位周期/恢复语义、事件与 WS、错误码、未包含）；`README.md` 追加 CT1 章节 | 只改文档（代码/测试不变） | `docs/reports/CT1-BE-03.md` |

## 2. 主控最终复核（2026-12-19 下午，最终代码版本）

| 项 | 结果 | 证据（`.dispatch/verify/`） |
|---|---|---|
| `pnpm -r test`（全仓） | **705 条全过，fail 0**：contracts **73/73** + server **503/503** + renderer **129/129**（14 文件），exit 0 | `CT1-FINAL-all-tests.txt` |
| `pnpm --filter @nexuscore/server test` | **503 / 503，fail 0**，连续两遍 | `CT1-BE-02c-test1.txt`、`CT1-BE-02c-test2.txt` |
| `server typecheck` / `server build` | exit 0 / exit 0 | `CT1-FINAL-server-typecheck.txt`、`CT1-FINAL-server-build.txt` |
| `contracts test` / `contracts build` | 73/73、exit 0 | `CT1-BE-02c-contracts.txt`、`CT1-FINAL-contracts-build.txt` |
| `renderer typecheck` / `renderer test` / `renderer build` | exit 0；14 文件 129/129；exit 0 | `CT1-FINAL-renderer-typecheck.txt`、`CT1-FINAL-all-tests.txt`、`CT1-FINAL-renderer-build.txt` |
| **主控独立冒烟**（真实构建产物 `apps/server/dist/main.js`，脚本 `.dispatch/verify/ct1-mission-smoke.mjs`，临时数据目录） | **通过**：`POST /missions` 201 `draft`（1 个 lead agent）→ `POST /start` 200 `ready` → 默认 250ms worker 自动跑完周期 1：mission `sleeping`、`latest_cycle=completed(cycle_no 1)`、active wake schedule（`interval_seconds=3600`、有 `next_wake_at`）、`mission.next_wake_at` 已回填；`GET /events` 200 共 6 条含 `mission.created/mission.started/cycle.started/cycle.checkpointed/cycle.completed/wake.scheduled`；`POST /stop` 200 `archived`；按自有 PID 终止 → 同数据目录重启（新 pid）→ 使命仍为 `archived`、`latest_cycle=completed`、列表含该使命、事件保留 | — |
| 受保护路径 | 全部测试/冒烟用临时数据目录；`~/.nexuscore` 无新增写入（仍仅保留 M4 记录在案的空 `tmp/` 目录）；`.box-agent*` 每单清理；仓库根无遗留临时日志；未新增依赖/未联网/未调用真实模型 | — |

## 3. CT1 验收对照（ROADMAP CT1 行）

| 验收条件 | 结果 |
|---|---|
| 独立使命列表、使命契约、运行周期（Cycle/Task）、持久调度（定时/事件/人工/监控 + 冷却/退避/去重/租约）、状态机、暂停/恢复/停止、重启恢复、错过定时补偿 | 使命 HTTP 9 端点 + `MissionService`（状态机/版本化契约/事件/WS）+ `MissionWorker`（定时/人工触发、租约、去重、冷却、错过补偿、恢复）；Mission Task 与事件/监控/审批/预算刷新触发源与真实 Lead 执行为后续阶段（CT2/CT4）；CT1 周期为确定性占位执行器 |
| **T01** 普通列表不出现使命内部会话；使命可独立恢复 | `mission-acceptance.test.ts` T01：`GET /api/v1/sessions` 排除 `mission_id` 会话、`?include_mission=1` 可见；同 dataDir 重启后使命/事件仍在；CT0 的 `sessions.mission_id` 机制 + CT1 使命持久化 |
| **T02** 到期正确触发；重复触发只产生一个有效主控周期 | 单元测试（到点触发、重复 tick 幂等、pending `coalesced`、有效租约 `cycle_in_progress`、schedule 槽位去重键）+ T02 验收测试（同刻三连 tick 只新增 1 周期、schedule trigger 恰 1 条、`client_request_id` 幂等） |
| **T03** 崩溃/重启/错过定时从检查点恢复，不重复已完成副作用 | `recover()` 幂等（running cycle → interrupted + `cycle.failed(process_restart)` + `recovery.started/completed` + ready；paused 保持；archived 清理周期）+ 错过多周期只触发一次并记录 `wake.skipped.skipped_count` + T03 验收测试（崩溃现场 → 重启 → 补偿一次、已完成周期不重跑）；占位周期无外部副作用，真实副作用幂等留 CT4 |
| **T15** 停止后不再新增未获准调用或唤醒 | `stop` 取消 running cycles/schedules、pending triggers 置 skipped + `wake.skipped(mission_stopped)`、archive 后全部动作 409、worker tick 不新增 trigger/cycle；T15 验收测试覆盖 |
| 额外 | `mission.event` WS 广播（`http.ts` 订阅 `MissionService`，不进会话 events 表）；事件分页 `after_seq/limit/has_more/head_seq/last_seq`；无 token 401；`API_VERSION`/`ADAPTER_PROTOCOL_VERSION` 未变；无新数据库迁移（沿用 v5） |

## 4. 关键语义摘要（详见 `docs/CT1_SPEC.md` 与 `API_v1.md` 追加节）

- **状态机**：`draft →(start) ready →(worker 周期) running →(完成) sleeping →(到期/人工) running …`；`pause` 可从 `ready/running/sleeping/waiting_approval/budget_blocked` → `paused`（取消 running cycle + `cycle.cancelled`）；`resume` 仅 `paused → ready`（不立即运行，下次 tick 补偿）；`stop` 任意非 `archived` → `archived`（只读）；`archived` 后 `wake/start/pause/...` 均 409。
- **契约**：`PATCH /contract` 需 `base_version === current_version`（409 版本冲突）；只允许 `draft/ready/sleeping/paused`；预设变化追加 `policy_revisions`；`wake_policy.mode` 切 `manual_only` 取消 wake schedules、切出则补建。
- **唤醒**：`interval` 用 `max(interval_seconds ?? min_cooldown_seconds, min_cooldown_seconds, 1)`；`agent_decides` CT1 占位用 `max(min_cooldown_seconds, 3600s)`（CT4 由 Lead 提议替代）；`manual_only` 无自动 schedule；所有 next 受 `max_next_wake_days` 上限 clamp。
- **租约/去重**：worker `leaseMs=300000`；到期 schedule 触发去重键 `schedule:<scheduleId>:<scheduledFor>`；同使命多 pending 触发只跑一个周期其余 `coalesced`；运行中有效租约期间新 pending 标 `cycle_in_progress`；过期租约中断旧周期并继续。
- **恢复**：启动 `missionWorker.recover()`（在 runtime/team/isolation/budget 恢复之后、worker `start()` 之前）；幂等；不自动跑周期，首个 tick 处理 pending triggers 与到期 schedule。
- **事件**：`mission.created/started/contract_updated/paused/resumed/stopped/archived`、`cycle.started/checkpointed/completed/cancelled/failed`、`wake.triggered/scheduled/skipped`、`policy.updated`、`recovery.started/completed`；WS `{"type":"mission.event","event":MissionEvent}`。

## 5. 未验证 / 已知限制（如实）

- **周期执行为占位**：CT1 的 `runStubCycle` 不调用任何模型/适配器、不创建团队或任务、不读写记忆；`cycle.completed.summary = "CT1 占位周期完成（未调用模型）"`。真正的 Lead 动态规划/团队执行/交付验收在 CT4（策略拒绝/审批与预算在 CT2、记忆/审查在 CT3）。
- **部分触发源未实现**：事件唤醒（外部连接器）、监控触发、审批回复唤醒、预算刷新唤醒与 `waiting_approval`/`budget_blocked` 状态进入条件留 CT2/CT4/CT5；CT1 仅支持定时（interval/agent_decides 占位）与人工 `wake`/`start`。
- **仅单进程内存定时器**：`MissionWorker` 默认 250ms `setInterval`（unref）+ SQLite 租约/去重；多实例同时连同一数据库的分布式租约仲裁未设计（D-034 远程部署为单 Runtime 服务；多实例不在 CT1 范围）。
- **时区仅存储**：`wake_policy.timezone`/`schedules.timezone` 仅落库，不做本地时区换算（时间为 ISO UTC 字符串）。
- **`agent_decides` 默认间隔 3600s 为占位**；真实由 Lead 提议的 next wake 在 CT4 接入；`max_next_wake_days` 上限 clamp 生效。
- **验收测试文件偶发**：小浣熊自测期间见过 1 次既有 `ct-store-core.test.js` 文件级偶发失败（与本单改动无关，单独复跑 8/8、后续两遍全绿）；主控最终两遍 503/503 全绿；该观察项继续保留。
- **实现与规格文字的小偏差**：`recovery.completed` 事件 data 字段实现为 `interrupted_cycle_ids`（数组；规格草稿写单数 `interrupted_cycle_id`），`API_v1.md` 按实现记录；`NXC-MISSION-INVALID-CONTRACT` 在 CT1 路由层未使用（请求体非法由 `parseBody` 统一返回 400 `NXC-VALIDATION-INVALID_REQUEST`），该错误码保留给服务层/后续阶段。
- **`~/.nexuscore`**：仍仅保留 M4 记录在案的空 `tmp/` 目录（本阶段未新增写入）；建议用户手动删除。
- 使命 UI/独立工作空间、通知/审批界面、远程 TLS/多设备（CT5/CT6）未实现；M5 的槽位/额度/体验面板亦未开始。

## 6. 下一步（CT2 资源与授权）

1. **CT2**：策略引擎（`PolicyEngine.evaluate`：硬拒绝规则 → `overrides` → 预设矩阵；`deny` 写审计事件、`requires_approval` 生成/复用决策请求；T06 自动化）、决策中心（决策请求/回复/版本/过期/防重放、预算增额申请；T05/T08）、预算池（`resource_pools`/`budget_periods`/`mission_usage_ledger`、预留/结算/释放、硬上限 `BUDGET_BLOCKED`、未知用量保守估算；T04/T17）、四层自我改进档位（D-035 默认保守、系统源码永远审批）、与使命周期/worker 的集成（待审批/超预算时暂停新派发但不阻塞无关任务）。
2. 进入 CT2 前按 D-033 需向用户确认 `CT_DESIGN.md` §20 的对应待确认项（预算周期细则 §20-4、极限探索冷却/并发/无收益上限 §20-5 等）——主控将在开工前用问卷向用户请示；其余可先按保守默认推进。
3. 之后 CT3（记忆/盲审）→ CT4（使命循环与跨 harness 团队）→ CT5（产品化/UI）→ M5（设置/槽位/体验，O-002/O-004）→ M6（双平台安装包，O-006/签名）→ CT6。
