# CT4 验证记录（持续思考模式 · 阶段 4：使命循环与跨 Harness 团队 + Agent 绑定 + NexusMemory NM3/NM4）

> 日期：2026-12-19 晚 · 主控（MCode 根会话）独立复核
> 状态：**CT4 ✅ 通过主控复核**——真实使命周期执行器（Lead 动态规划 JSON 协议、任务落团队任务板、目标评估与完成策略、预算预留/结算/上游耗尽、失败路径与幂等检查点）、Agent 身份绑定/换绑（`agent_id` 与 harness/model 解耦、旧会话封存不 resume、保留授权记忆）、NM3 记忆自动化（回合后按价值自动提取 + AutoDream 周期整理 + 记忆模型调用计入预算 + 取消/手跑/报告/回滚 + CAS 不覆盖新版本）、NM4 整合（mission/agent/team 作用域自动供给与授权、结构化 `experience` 字段、审查发现处置沉淀、使命暂停跳过后台记忆模型调用）。全部实现由主控在 **MiniMax Code 内 `task` 子代理**（`worker`）完成（**D-043**），主控逐单独立复跑验收；同阶段并行交付 **D-045 可替换 UI 包系统**（见 `docs/UI_PACK_SPEC.md` §13 与 `docs/ROADMAP.md`）。
> 依据：`docs/CT4_SPEC.md` v1.0、`docs/CT_DESIGN.md` v0.1（§3/§5/§6/§9/§10/§11/§13/§15–§19）、`docs/NEXUSMEMORY_SPEC.md` v0.1（§5/§6/§12/§14/§15）、`docs/ROADMAP.md`（CT4 / NM3 / NM4）、**D-039 / D-040 / D-041 / D-042 / D-043 / D-044**。

## 1. 工单与交付总览

| 工单 | 内容 | 主控复跑后结果 | 报告 |
|---|---|---|---|
| 主控设计 | `docs/CT4_SPEC.md` v1.0（周期执行器协议/策略表、Agent 绑定、NM3 jobs/dreams/settings 迁移 v2、NM4 作用域供给与 experience、审查处置、拆单）；PRODUCT_DECISIONS 记 **D-043**（实现通道切回 MiniMax Code `task` 子代理）与 **D-044**（AutoDream 默认开不设额外限额；自动提取默认开按价值触发入预算）；`docs/UI_PACK_SPEC.md`（D-045 制作文档） | 设计冻结 | — |
| CT4-BE-01 | 契约：`ct/lead-plan.ts`（`leadCyclePlanSchema`/assessment/task/memory/budget）；`ct/agent.ts` +`changeAgentBindingBodySchema`；`ct/mission-api.ts` +`agentDetailResponseSchema`/`agentBindingChangeResponseSchema`；`ct/review.ts` +`disposeReviewFindingBodySchema`/Response；`nxm/entries.ts` +`nxmExperienceSchema` 与 `experience` 字段；`nxm/automation.ts`（settings/jobs/extract/dream 全部 schema + `MEMORY_AUTOMATION_DEFAULTS`）；`errors.ts` +`AGENT_NOT_FOUND`；`index.ts` 导出；`ct4-schema.test.ts` 14 条（契约测试 113 → **131**，实际 +18 含新用例） | contracts **131/131**，build 0，server typecheck 0 | — |
| CT4-BE-02 | `memory/store.ts` 迁移 **v2**：`ALTER TABLE memory_entries ADD COLUMN experience_json`；`memory_jobs`/`memory_dream_runs`/`memory_settings` 及 CRUD、`claimNextMemoryJob`、`recoverStaleMemoryJobs`、`findActiveDreamJob`；`memory/service.ts`：`entryView` 始终输出 `experience`、upsert/update 敏感扫描与读写、`ensureScopeById`；`memory-migration-v2.test.ts` 9 条（+ `memory-store.test.ts` 最小夹具/版本断言更新） | server **619/619** ×2（610→619），typecheck/build 0 | — |
| CT4-BE-03 | `memory/provisioning.ts`（`MemoryProvisioner`：确定性 `scope_mission_<id>`/`scope_agent_<id>`/`scope_team_<id>` + grant 幂等供给）；`missions/agents.ts`（`AgentService`：`ensureLeadBinding` 复用/新建任务内部会话+binding、`changeBinding` 保留 agent id/旧 binding retired/新会话 `harness_session_id:null`/授权新会话、`ensureMissionTeam` 使命团队）；`routes.ts` +`GET /api/v1/agents/:id`、`PATCH /api/v1/agents/:id/binding`；`app.ts` 接线（lead 默认 `options.ct4.lead` → env `NEXUSCORE_CT_LEAD_HARNESS` → `"mock"`，不自动选真实 harness）；`agent-binding-scopes.test.ts` 11 条 | server **630/630** ×2（619→630） | — |
| CT4-BE-04 | NM3：`memory/model-runner.ts`（`MemoryModelRunner` 接口 + `RuntimeMemoryModelRunner` 建 `NexusMemory …` 内部会话、轮询终态、收集文本/usage，未知→null/unknown）；`memory/automation.ts`（`MemoryAutomationService`：settings 持久化、`shouldExtract` 价值触发、`enqueueExtractForTurn` 幂等/跳过审查员与 `NexusMemory `/`使命主控 ` 标题、`maybeScheduleDreams`（≥24h 且 ≥5 会话、审计事件 distinct session actor）、`requestDream`/`tick`（预算 reserve/settle/release、暂停/归档使命跳过、失败重试、extract 敏感/冲突跳过、Dream CAS 合并/归档/快照报告）、`cancelDream`/`rollbackDream`（逆序恢复、revision+1、`dream rollback` 修订、`manage` 审计、rebuildViews、不覆盖新版本）、`recover`、`MemoryAutomationWorker` 5s/unref）；`adapters/mock.ts` +EXTRACT/DREAM 标记；路由 settings/jobs/dreams/cancel/rollback；`app.ts` 接线（`NexusMemory ` 会话注入 disabled `automation_internal`、`turn.completed` 订阅入队、worker start/stop）；`memory-automation.test.ts` 11 条 + `memory-dream.test.ts` 10 条 | server **651/651** ×2（630→651） | — |
| CT4-BE-05 | 审查发现处置：`FreshEyesService.disposeFinding`（先写 mission scope 记忆再更新 finding，敏感/冲突不留半状态；idempotency `review:<runId>:<finding_no>`；事件 `memory.updated` source `review_finding`）+ 路由 `POST /api/v1/missions/:id/fresh-eyes/:reviewRunId/findings/:findingId/disposition`；`review-finding-disposition.test.ts` 6 条 | server **657/657** ×2（651→657） | — |
| CT4-BE-06 | 真实周期执行器：`missions/executor.ts`（`MissionCycleExecutor`：lead 提示词含 `NEXUSCORE_LEAD_PLAN_V1` 标记/契约/预算/上周期摘要/pending 决策/团队成员/使命记忆索引；预算 reserve 200000 → postMessage → 轮询终态 → settle（provider 实际或 unknown 保守）；解析/语义校验计划（key 唯一/依赖环/assignee/decision）；checkpoint planned/applied/assessed；应用 memory_updates（跳过敏感/冲突）→ budget_increase_request → decisions → 团队任务（`task.assigned` 事件）；策略表 `mission_completed`/`maintain`/`expand_decision`/`extension_decision`/`replan`/`report`/`budget_request`/`normal`；失败路径 `lead_binding_failed`/`team_setup_failed`/`lead_turn_error`/`lead_turn_failed`/`lead_turn_timeout`/`lead_plan_invalid`/`plan_apply_failed` → sleeping + 下次唤醒；`upstream_quota` → `markUpstreamExhausted` + `budget_blocked`；reserve 失败 → `budget_exceeded` + `budget_blocked`；暂停/归档阶段间复查返回）；`missions/service.ts` +`syncWakeSchedule`/`failCycle`/`completeMission`；`missions/worker.ts` 注入异步 `cycleExecutor`（缺省/`stub` 保留 CT1 占位回退）；`adapters/mock.ts` +LEAD 标记（返回最小合法计划 JSON + usage）；`app.ts` 构造 executor 并传给 worker；`mission-executor.test.ts` 16 条；三个 CT1/CT2 既有测试仅在 boot options 加 `ct4: { cycleExecutor: "stub" }` | server **709/709** ×2（693→709，含 UI 包 32 条 + CT4 16 条） | — |
| CT4-BE-07 | 验收测试集 `mission-ct4-acceptance.test.ts` 6 条：**T11** 跨 harness 持久成员（alpha lead + beta member 依赖任务链经 TeamWorker 执行；成员 id/session 持久；Fresh-Eyes 审查员 `memory_scope:none` 非团队成员且记忆 index 403）；**T12** 换绑保留 agent id/旧 binding retired/新会话 `harness_session_id:null`、新会话注入含 mission 记忆、下周期只用新 harness、旧会话封存；**T13** complete/maintain/expand_or_complete/request_budget/replan/extension 策略分支；**T16** 并发 tick 只 1 周期/1 预留、重放已完成 cycle 不重复、`applied` 检查点不重复建实体、memory 幂等键；**T17** HARNESS_BLOCKED → budget_blocked + upstream_quota + 未知用量按 200000 保守结算且不再调用；**T18** interval 连跑 5 周期无泄漏（1 会话/1 binding/1 team/1 active wake/5 任务/5 记忆/索引预算内/5 预留全 settled，stop 后不再新增） | server **715/715** ×2（709→715） | — |
| CT4-BE-08 | 文档：`docs/contracts/API_v1.md` 追加「v1 追加：CT4 使命循环与团队执行 / Agent 绑定 / 记忆自动化（NexusMemory NM3–NM4）」；`README.md` 追加 CT4 章节（不重复已有 UI 包章节） | 只改文档（契约/服务器测试维持 131/715） | — |
| 并行交付：D-045 可替换 UI 包 | `docs/UI_PACK_SPEC.md` + UIP-BE-01..04（契约/后端服务+SDK/Host 加载器+桥+管理器/示例包 hello-pack+文档）；主控真实浏览器冒烟 19 PASS/0 FAIL（`.dispatch/verify/ui-pack-browser-smoke-out.txt`）；契约 131 / server 693→715（含示例 4 条）/ renderer 156（含 bridge 27 条） | 见 `docs/UI_PACK_SPEC.md` §13 与 `docs/ROADMAP.md` | — |

## 2. 主控最终复核（2026-12-19 晚，最终代码版本）

| 项 | 结果 | 证据（`.dispatch/verify/`） |
|---|---|---|
| `pnpm -r test`（全仓） | **1002 条全过，fail 0**：contracts **131** + server **715** + renderer **156**（15 文件），exit 0 | `CT4-FINAL-all-tests.txt` |
| `pnpm --filter @nexuscore/contracts test` | **131/131**，fail 0 | `CT4-BE-07-MC-contracts.txt` |
| `pnpm --filter @nexuscore/server test` | **715/715**，fail 0，连续两遍且自然退出 | `CT4-BE-07-MC-test1.txt`、`CT4-BE-07-MC-test2.txt` |
| `server typecheck` / `server build` | exit 0 / exit 0 | `CT4-BE-07-MC-typecheck.txt`、`CT4-BE-07-MC-build.txt` |
| `renderer typecheck` / `renderer test` / `renderer build` | exit 0；**156/156**；exit 0，产出 `dist/index.html` 与 `dist/host.html` | `UIP-BE-03-MC-*.txt`、`CT4-BE-06-MC-renderer-test.txt` |
| **主控独立冒烟（CT4，真实 `dist/main.js`，临时数据目录）** | **PASS 17 / FAIL 0**：默认装配真实 executor（门控 `ct4.cycleExecutor !== "stub"`）；创建使命 201 → start ready → 250ms worker 首周期由 mock LEAD 标记规划完成（`[normal] 模拟规划完成`，mission sleeping）→ events 含 `cycle.started/checkpointed/budget.reserved/budget.settled/cycle.completed/wake.scheduled` → 预算 `used_tokens>0/reserved=0/unknown=0` → lead binding 创建且使命内部会话不出现在普通会话列表 → `PATCH /agents/:leadId/binding` 返回新会话（`harness_session_id:null`，`model:"mock-think"`）→ 写入记忆 201 → 索引含标题 → `GET /memory/automation/settings` 默认（extract/dream 开、24h/5 会话）→ `POST /scopes/scope_user_default/dreams` 202 → 后台 worker 完成报告「模拟整理完成」→ kill 自有 PID 重启：使命/周期/新绑定/记忆/dream 全部保留 | `CT4-mission-smoke.txt` |
| **主控真实浏览器冒烟（UI 包）** | **PASS 19 / FAIL 0**（无头 Edge + Vite dev + 真实后端）：Host 加载内置 `nexus-default` → API 导入/激活 `hello-pack` 后 1.5s 内热切换（无重启）→ 沙箱 iframe 内 SDK 握手、启动动画结束 home 渲染、包级 storage 访问计数、自有 hash 路由经 Bridge 调 `/api/v1/sessions` 显示测试会话、`#/dynamic` 动态 `import()`、`NexusUI.openManager()` 打开宿主管理器并关闭、`reload` generation=2 自动重载并重新启动、切回内置包重新渲染 | `ui-pack-browser-smoke-out.txt`、`ui-pack-browser-smoke.mjs` |
| 受保护路径 | 所有测试/冒烟/浏览器均使用临时数据目录或工作区 `.dispatch`；`~/.nexuscore` 无新增写入（仍仅保留 M4 记录在案的空 `tmp/` 目录）；未写 `~/.codex`/`~/.claude`；未 `pnpm install`/未新增依赖；无遗留子代理临时文件与自有进程 | — |

## 3. 验收映射（CT4 行 + NM3/NM4）

| 验收项 | 结果 |
|---|---|
| **T11** 跨 harness 持久成员交换消息并继续任务；临时审查会话独立 | `mission-ct4-acceptance.test.ts` T11（alpha/beta 两个真实适配器接口的脚本化执行器、依赖任务链由 TeamWorker 执行成功、captured 输入对应各自任务会话、成员/会话跨 tick 不变；Fresh-Eyes 审查员 `memory_scope:none`、非团队成员、记忆拒绝且不调用 beta）；既有 M3/M4 团队消息/隔离/RP 测试继续全绿 |
| **T12** 更换模型/Harness 保留 Agent 身份、使命与授权记忆、新原生会话正确初始化 | T12 + `agent-binding-scopes.test.ts`：`PATCH /agents/:id/binding` 保留 `agent.id`、旧 binding retired、旧会话保留不 resume、新会话 `harness_session_id:null`/`mission_id` 绑定、新会话获 mission scope 授权且 `/memory-injection` 含「使命钥匙」；下一周期仅新 harness 被调用，提示词含原使命契约与记忆 |
| **T13** 提前达标/落后产生不同后续策略 | T13 + `mission-executor.test.ts`：complete→completed+`mission.completed`+取消唤醒；maintain→sleeping+active wake；expand_or_complete→创建「扩展目标」决策；deadline+request_extension→「申请延长」决策；behind+request_budget→budget_increase 决策；behind+replan→正常唤醒无增额决策 |
| **T16** 并发预算与外部副作用不重复预留/发布 | T16：三并发 `tick` 只 1 周期/1 次 lead 调用/1 条 reserve 台账/1 套任务决策记忆；已完成 cycle 重放直接返回；`phase:"applied"` 检查点不重复创建实体；`cycle:<id>:m0` 幂等键重复 upsert 不新增条目；既有 CT2 并发预留测试保持通过 |
| **T17** 无法获取额度显示未知/估计并保守预算 | T17：HARNESS_BLOCKED → `budget_blocked` + `budget.exhausted(upstream_quota)` + cycle failed + 预留按 200000 保守结算 `source:"unknown"`，blocked 后不再调用/不增周期；成功但无 usage → settled=200000、`unknown_usage_tokens=200000`、`source:"unknown"`、sleeping |
| **T18** 长期运行无无限唤醒/孤儿进程/记忆失控/无收益循环 | T18：interval 60s 连跑 5 周期：5 cycles 全 completed、mission 会话 1、bindings 1、team 1、active wake 1、任务 5、使命 scope 条目 5（带 experience）、索引 `token_estimate<=1500`、5 条 reserve 全 settled；`stop` 归档后 tick 不再新增/调用；任务由 TeamWorker 执行后无孤儿会话 |
| 规范 **T05** 自动提取（高价值保存、重复/临时/秘密不落库） | `memory-automation.test.ts`：价值触发判定（短/跳过标记/关键词/长文本/禁用）、幂等入队、审查员与自动化/主控会话跳过、合法候选入库（带 experience）、敏感候选跳过不落库、mission 事件 `memory.updated`、重试/失败、预算不足不调用、暂停跳过、取消 |
| 规范 **T06** 周期整理（合并重复/冲突/压缩索引/不覆盖新版本） | `memory-dream.test.ts`：阈值调度（24h/5 会话可配）、手跑去重、merged/archived/conflicts、revision 变化跳过不覆盖、快照与回滚（恢复 active + revision+1、已被修改则 skipped、二次回滚 409）、取消、报告/列表、lease recover、预算 |
| 规范 **T13**（记忆调用预算不足不产生未批准调用） | 自动化 extract/dream 均在模型调用前 reserve；预算不足 job failed 且 runner 调用次数 0、mission `budget_blocked` + `budget.exhausted`（自动化与执行器均覆盖） |
| 规范 **T17**（重启/租约恢复） | `recoverStaleMemoryJobs` + `MemoryAutomationService.recover` 测试；CT4 主控冒烟真实进程重启后使命/周期/绑定/记忆/dream 保留 |
| D-044 用户决策落档 | 默认 `extract_enabled:true`、`dream_enabled:true`、`dream_min_interval_hours:24`、`dream_min_sessions:5`；不设额外单次/每日限额，只有预算预留估算（`extract_reserve_tokens:50000`、`dream_reserve_tokens:200000`、`leadPlanReserveTokens:200000`），实际用量按 provider 结算或未知按预留保守结算 |

## 4. 关键语义摘要（详见 `docs/CT4_SPEC.md` 与 `API_v1.md` 追加节）

- **真实周期执行器**：`createApp` 默认装配 `MissionCycleExecutor`（`ct4.cycleExecutor:"stub"` 才回退 CT1 占位）；Lead 默认 harness `options.ct4.lead` → env `NEXUSCORE_CT_LEAD_HARNESS` → `"mock"`（不自动选择真实 harness，避免测试/默认误调真实模型与额度）；提示词含固定标记 `NEXUSCORE_LEAD_PLAN_V1`、输出 `leadCyclePlanSchema` JSON 代码块；解析取最后 ```json 代码块或整段；计划先结构校验（key 唯一、依赖存在且无环、assignee 属于团队、decisions 合法）再应用。
- **预算**：lead 规划回合 reserve `leadPlanReserveTokens`（默认 200000，`source:"unknown"`）；成功/失败已启动按 provider 用量结算或未知按预留额保守结算并保持 `source:"unknown"`；reserve 失败 → `budget_blocked` + cycle failed `budget_exceeded`；配额/封禁错误 → `markUpstreamExhausted` + `budget_blocked` + `nextWakeAt:null`；普通失败 → sleeping + 按 wake_policy 排下次唤醒。memory_updates 的未知用量同样在自动化中处理。
- **目标评估策略**：`achieved = complete || assessment.status==="achieved"`；`achieved` + on_target complete/maintain/expand_or_complete → 完成使命 / 保持睡眠 / 创建扩展决策；未达成且到 deadline + on_deadline request_extension → 创建延长决策；落后（at_risk/blocked）+ on_behind replan/request_budget/report → 重新规划 / 预算增额（有 request 或已建决策）/ 报告；否则 normal。
- **Agent 身份**：`agents` 行保留 `agent_id`；`agent_bindings` 换绑新增 active 行、旧行 retired + retired_at；旧会话保留不删不 resume；新会话 `harness_session_id:null`、`mission_id` 绑定且不出现在普通 `/api/v1/sessions`；使命/团队作用域授权按 agent/session principal 供给（`scope_mission_<missionId>`/`scope_agent_<agentId>`/`scope_team_<teamId>`）。
- **NM3 自动化**：设置存 `memory_settings.automation`（默认 ← options.settings ← 库合并）；`enqueueExtractForTurn` 幂等键 `extract:turn:<turnId>`，跳过失败轮次、空回复、短文本无价值、`[noextract]`/`本次不提取`/`不要记`、审查员会话、`NexusMemory `/`使命主控 ` 标题；`tick` 最多 8 个/次且防重入、claim lease 30s；extract 候选 `memoryExtractResultSchema`，upsert 幂等 `extract:<jobId>:<i>` 且敏感/墓碑冲突跳过；Dream `memoryDreamPlanSchema`（merged/archived/conflicts），应用前逐条 revision 校验（变更即 conflict 跳过），快照 changes 供回滚（created→archive、updated/archived→恢复 before 并 revision+1、已被修改 skipped）；任务 onTurn 订阅由 `turn.completed`（succeeded）触发。
- **事件**：`MISSION_EVENT_TYPES` 保持 32 个不变；周期执行复用 `task.assigned`/`memory.updated`/`decision.requested`/`budget.increase_requested`/`cycle.checkpointed`/`cycle.completed`/`cycle.failed`/`mission.completed`/`wake.scheduled`；团队任务/消息事件仍走 `team.event`。

## 5. 未验证 / 已知限制（如实）

- **CT4 未做真实模型端到端**：所有 CT4 自动化与主控冒烟使用 `mock` / 测试内脚本化 `HarnessAdapter`；真实模型闭环仅有 CT3 小额度 canary（cc-haha + codex 注入/隔离）。CT4 真实多周期模型执行留后续真测（须用户在场并授权额度）；默认 lead harness 为 `mock`，真实使用需配置 `options.ct4.lead` 或环境变量 `NEXUSCORE_CT_LEAD_HARNESS`（CT5 设置界面接入）。
- **MCP/CLI 进程桥未接入**：Lead 与团队成员通过提示词 + 团队任务板交互；规划输出为 JSON 文本协议而非工具调用协议；模型不能直接调用 `nexus_memory.*`。
- **自动提取价值触发的启发式**：仅按长度/关键词/跳过标记判定（非模型判别价值）；普通（非使命）会话的自动提取记录用量但不扣使命预算（无使命归属）；提取去重依赖模型返回与幂等键，不保证语义级合并（AutoDream 负责整理）。
- **AutoDream**：按 D-044 默认开启不设额外单次/每日限额（只有预算预留估算与暂停/归档跳过）；会话数按 `memory_access_events` 中 distinct session actor 近似；长程后台触发/AutoDream 多轮调度只做了确定性单测与冒烟手跑，未做长时间真实模型运行；回滚基于快照与 revision 校验，若条目被删除/重新创建按 missing 跳过。
- **跨使命记忆迁移**：未实现“经策略/审批的跨使命迁移”流程（owner 作用域管理与同 scope 授权已具备；跨使命复制留 CT5/NM5 与记忆管理 UI 一起设计）。
- **通知/审批 UI、记忆管理 UI/设置页、会话按钮**：留 CT5 / NM5；当前仅 REST/WS 与宿主管理器。
- **UI 包系统**：ZIP 上传、目录导入、热切换/重载已通过自动化与真实浏览器冒烟；系统通知/外部链接/主题语言推送有桥与单测但未在浏览器逐项触发；包管理器 ZIP 文件选择 UI 未做浏览器自动化（后端 API 已测）；跨窗口/多客户端广播未做（每窗口轮询 active）。
- **真实 canary/模型数据隔离**：CT3 真实 canary 登录与数据保留在工作区 `.dispatch/real-test/ct3-canary-data`（含受管 codex auth.json，未复制 `~/.codex`）；正式使用需在正式数据目录重新登录一次受管 home。
- **`~/.nexuscore`**：仍仅保留 M4 记录在案的空 `tmp/` 目录（本阶段未新增写入）；建议用户手动删除。
- **观察项**：server 全量测试偶发单文件级时序失败（如 `runtime-standalone.test.js`），多轮两遍复跑均全绿；子代理偶发临时日志由主控每单清理核验。

## 6. 下一步（CT5 → M5 → M6 → CT6）

1. **CT5（持续思考模式阶段 5：产品化与可靠性）**：含 **NM5** 记忆管理 UI（分类浏览/搜索/正文/版本/编辑/删除/归档/导入导出/自动提取与 AutoDream 设置/预算与整理报告/权限管理/原生隔离状态与接管详情）、会话「记住/忘记/本次不读取/完全无记忆」按钮、通知 outbox/审批 UI、使命工作空间与决策中心 UI、故障恢复与可观测性；接入 MCP/受控 CLI 进程桥评估与跨使命迁移审批流程；CT5 开始前按 D-033/CT §20 向用户确认通知与审批渠道/超时/复议、长期团队继承范围等。
2. **M5**：各 harness 配置页、模型/effort/权限选择器、DSH 多版本槽位 UI、额度/预算面板、搜索/快捷键/通知/主题/归档；O-002（额度窗口口径）、O-004（真实 harness 配置只读探测范围）开工前问用户；UI 包系统的宿主主题/语言推送、安装器/设置页入口纳入 M5。
3. **M6**：Tauri 2 桌面壳 + Win10/11 与 Ubuntu 系安装包（O-006 安装器/自动更新与代码签名、Linux 构建环境对用户确认）；把 UI 包宿主/内置包接入桌面壳路由（`host.html` 为默认入口；内置包 `nexus-default` 走同源资产；生产环境同源 API/WS 代理方案落实）。
4. **CT6**：跨机器同步、远程审批/通知、多用户/托管等（跨机器同步前问用户）。
