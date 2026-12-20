# M3 验证记录（团队运行时：后端 + 团队视图前端）

> 日期：2026-12-18 下午 — 傍晚 · 主控（MCode 根会话）独立复核
> 状态：**M3 工程闭环 ✅ 通过主控复核**（后端：契约/数据表/任务板/信箱/`TeamService`/`TeamWorker`/20 个 REST 端点/`team.event` WS/文档；前端：渲染层团队 lib + 团队工作区 UI（创建/成员/任务板/消息收件箱/事件）+ 真实浏览器交互测试 40 项全过 + 既有会话交互回归 62 项全过。后端与前端实现均**由小浣熊 ACP · MiniMax M4 完成、主控逐单审阅并独立复跑**）；**真实 harness 成员轮次按 D-016 / D-037 待用户确认后用其 ChatGPT Plus 账号（`codex` 执行器）真测**。
> 规格：`docs/TEAM_RUNTIME_SPEC.md` v1.0（§1–§8）；契约：`packages/contracts/src/team.ts` + `API_v1.md`「v1 追加：团队运行时」。

## 1. 工单与交付总览（后端）

| 工单 | 内容 | 主控复跑后测试数 | 报告 |
|---|---|---|---|
| M3-BE-01a | 契约 `team.ts`（8 组常量、8 个实体 schema、8 个请求 schema）+ `NXC-TEAM-*` 10 个错误码 + `WsServerMessage` 增 `team.event` + 契约测试 7 条 | contracts **15/15**，server 265 | `docs/reports/M3-BE-01a.md` |
| M3-BE-01b | `db.ts` 迁移 version 3：7 张团队表 + 7 个 Row 接口 + 34 个 Store CRUD 方法（列白名单更新、固定列插入）+ `team-store.test.ts` 8 条 | server **273/273** ×2 | `docs/reports/M3-BE-01b.md` |
| M3-BE-02 | `teams/board.ts` 任务板纯域逻辑（`normalizeDependsOn`、`findDependencyCycle`/`assertAcyclic`、`deriveInitialStatus`、`computeUnblocked`、`TASK_TRANSITIONS`/`canTransition`/`assertTransition`、`pickNextReadyTask`、`nextAttemptNo`/`canRetry`、`normalizeScope`/`normalizeArtifacts`）+ 28 条测试 | server **301/301** ×2 | `docs/reports/M3-BE-02.md` |
| M3-BE-03 | `teams/mailbox.ts` 信箱落盘层（`safeSegment`/`assertSafeSegment`、`deliveryFileName` 8 位左补零、`mailboxFileSchema.strict()`、原子 `writeDelivery`、不抛异常的 `readDelivery`、`quarantineDelivery`、`listQuarantined`、`repairMailbox`）+ 12 条测试。**注：小浣熊任务被用户新消息中断（后台命令 aborted，无其报告），代码与测试已写完；主控亲自审阅代码并复跑两遍通过后验收** | server **313/313** ×2 | （无小浣熊报告；主控复核见本节） |
| M3-BE-04a | `teams/service.ts` 的 `TeamService` 骨架：`TeamSessionPort`、`teamView/memberView`、`subscribe/emitEvent`、`createTeam`（父会话存在性、同父唯一活动团队 409、成员重名 400、全部 harness 预检、逐个 `createSession`、事务落库、`team.created`+`member.created`）、`addMember`、`patchMember`（改名查重/会话字段走 `patchSession`/已锁定会话拒绝换执行器）、`getTeamDetail`、`listTeams`、`assertParent` 403 + 12 条测试 | server **325/325** ×2 | `docs/reports/M3-BE-04a.md` |
| M3-BE-04b | `createTask`/`updateTask`/`cancelTask`（依赖规整+环检测先于落库、初始状态派生、状态重算 + `task.status`、取消活动尝试 best-effort `runtime.cancel` + attempt cancelled）、`taskView`、`getTeamDetail` 增 `tasks`、`listTasks`、`TeamSessionPort` 增 `cancel` + 10 条测试 | server **335/335** ×2 | `docs/reports/M3-BE-04b.md` |
| M3-BE-04c | 消息/收件箱/生命周期：`deliverMessage`（先写每个收件人文件、后事务写库、失败尽力删文件）、`sendMessage`（dm/广播、`client_message_id` 幂等**优先于**限额、`max_messages` 409）、`sendAutoReply`（`auto_reply:1`）、`getInbox`（status 过滤 + 全量最大 seq 作 cursor）、`repairInbox`（隔离文件回迁 + 行恢复 pending + `mailbox.repaired`）、`pauseTeam`/`resumeTeam`/`archiveTeam`、`pauseMember`/`resumeMember`/`resetMember`、`messageView`/`deliveryView` + 13 条测试 | server **348/348** ×2 | `docs/reports/M3-BE-04c.md` |
| M3-BE-04d | `attemptView`、`teamEventView`、`listAttempts(teamId, taskId)`、`listEvents(teamId, afterSeq, limit)` 分页（`last_seq`/`head_seq`/`has_more`）+ 6 条测试 | server **354/354** ×2 | `docs/reports/M3-BE-04d.md` |
| M3-BE-05 | `teams/worker.ts` 的 `TeamWorker`：`recover()`（queued/无 turn → cancelled；按 turn 终态收敛；turn 缺失/仍 running → attempt `unknown` + 任务 `review` 不自动重试；成员归位；孤儿 running 任务收尾）、`tick()`（轮次收尾/超时/收件箱投递+隔离/任务启动/自动回复防环）、`start()/stop()`；`db.ts` 仅追加 `latestTurn(sessionId)` + 12 条测试（含 `[fail]` 重试退避/用尽、不可重试、`[slow]` 两种超时、坏文件隔离、`recover()`、`start/stop`） | server **366/366** ×2 | `docs/reports/M3-BE-05.md` |
| M3-BE-06 | `app.ts` 接线（`teams?: TeamWiringOptions`，`runtime.recover() → install.recover() → worker.recover()`，`startWorker` 默认 true，`close()` 先停 worker）、`http.ts`（`team.event` 只实时广播、不动 `events`/`seq`/`sentUpTo`/`ready`；**服务端 `ws.on("error")` 加固**；取消订阅）、`routes.ts`（20 个团队端点）、`team-api.test.ts` 12 条（含 WS `team.event` 与 head_seq 不变、worker 关/开两种模式）、`API_v1.md` 追「v1 追加：团队运行时」、README 追「团队运行时（后端）」 | server **378/378** ×2；contracts 15 | `docs/reports/M3-BE-06.md` |

### 1.1 前端工单（团队视图）

| 工单 | 内容 | 主控复跑后结果 | 报告 |
|---|---|---|---|
| M3-FE-01 | 渲染层 lib：`api.ts` 追加 20 个团队方法（响应形状校验、id 编码、URLSearchParams）、`ws.ts` 新增 `onTeamEvent` + `isTeamEventLike`、`useNexus.onTeamEvent(listener)` 订阅、纯函数 `teamState.ts`（`applyTeamEventToDetail` / `appendTeamEvent` / `upsertMember` / `upsertTask` / `sortTeamsForList`）+ 3 个新 Vitest 文件 15 条 | renderer **81/81**（66+15）；typecheck/build exit 0 | `docs/reports/M3-FE-01.md` |
| M3-FE-02a | `teamFormat.ts` + 5 条测试；`useTeams`（首载/事件 upsert/重连刷新）、`useTeamWorkspace`（切团队 reload、事件归并、`team.limit` 警告、`applyAction` 统一 Toast+refresh、`loadAttempts/loadInbox`）；`TeamCreatePanel`（父会话/负责人/1..5 成员/校验/testid）、`TeamMembersPanel`（成员卡 + 暂停/恢复/重置/打开会话 + 添加成员，归档只读）、`TeamWorkspace` 外壳（头部/暂停/恢复/归档二次确认/提示条/四标签页）、`Sidebar` 团队区（不动会话/执行器 DOM）、`App` 的 `teamView` 切换、i18n `team` 全量命名空间、`.team-*` 样式；遗留临时 `styles/team-append.tmp.css` 由主控核对（内容已在 `app.css`）后删除 | renderer **86/86**（81+5）；typecheck/build exit 0 | `docs/reports/M3-FE-02a.md` |
| M3-FE-02b | `TeamTasksPanel`（状态统计、新建任务表单含依赖多选/负责人/优先级/最大尝试次数、按状态排序任务卡、取消、展开尝试）、`TeamMessagesPanel`（发送 dm/广播、去重/投递数提示、收件箱按成员/状态加载、修复隔离、由 events 派生的消息记录倒序）、`TeamEventsPanel`（倒序事件流 + 类型徽标 + 摘要 + 刷新）、`TeamWorkspace` 接线、样式/i18n 追加 | renderer **86/86**；typecheck/build exit 0 | `docs/reports/M3-FE-02b.md` |
| M3-FE-03 / R | 新增独立脚本 `apps/desktop/renderer/scripts/interact-teams.mjs`（CDP 驱动无头 Edge/Chrome，零新依赖，仅 `mock` 适配器、临时目录、只按自有 PID 清理）。**首次由主控实跑**：前 3 节 20 项 PASS，第 4 节因脚本两处写法与源码不符中止（按钮文案「打开会话」误写为「打开成员会话」；事件载荷误读 `event.payload` 应为 `event.data`）→ 派 `M3-FE-03-R` 仅改脚本（小浣熊运行时禁止它执行引用该脚本的命令）→ 主控复跑 **PASS 40 / FAIL 0** | 浏览器交互 **40/40**；exit 0 | `docs/reports/M3-FE-03.md`、`docs/reports/M3-FE-03-R.md` |

## 2. 主控最终复核（2026-12-18 傍晚）

| 项 | 结果 |
|---|---|
| `pnpm -r test`（全仓一次汇总） | **479 条全过，fail 0**：contracts **15/15** + server **378/378** + renderer **86/86**（exit 0） |
| `pnpm --filter @nexuscore/server test` | **378 / 378，fail 0**（连续两遍：16.05s / 17.34s） |
| `pnpm --filter @nexuscore/renderer test` | **10 文件 / 86 条全过**（902ms / 1.49s） |
| `server typecheck` / `server build` / `renderer typecheck` / `renderer build` | 全部 exit 0（renderer build ✓ built in 398ms） |
| 主控只读冒烟（真实 `dist/main.js` + 临时数据目录，端口随机） | **PASS**：health → 建父会话（mock）→ 建团队（lead+甲+乙）`active` 3 成员 → lead 广播 → 201 / 2 条投递 → 事件流 17 条：`message.created` 3（1 广播 + 2 自动回复 `auto_reply=true`）、`member.status` 观察到 `running`/`idle`（worker 默认 250ms 定时器真实驱动了成员轮次）→ 详情 200（3 成员，0 任务）→ `pause`→`paused`、`resume`→`active`、`archive`→`archived`；结束按自有 PID `taskkill /PID … /T /F` |
| **真实浏览器团队交互测试**（`node apps/desktop/renderer/scripts/interact-teams.mjs`，主控第二次实跑） | **PASS 40 / FAIL 0，exit 0**：页面就绪（侧栏「新建团队」）→ API 预置 mock 父会话并刷新可见 → UI 创建团队（默认父会话、领队/甲/乙全 mock）→ 工作区出现/标题「浏览器攻坚队」/「进行中」/3 张成员卡/侧栏团队项/`GET /teams` 复核 active×1 成员×3 → 成员「甲」暂停→「已暂停」、恢复→「空闲」、「打开会话」切到成员会话（标题「浏览器攻坚队 · 甲」）→ 返回团队 → 广播「请各位报到」：消息记录含内容且「自动回复」≥ 2 次（后端口径 `message.created=3 auto_reply=2`）→ 私信「单独问你」记录增加 → 任务「冒烟任务一」（负责人甲）跑完变「成功」+ 结果摘要 + 展开尝试见 `#1` → 无负责人「待办任务二」保持「就绪」1.2s 不被自动执行 → 取消→「已取消」→ 团队暂停「已暂停」+提示条、恢复「进行中」、归档二次确认→「已归档」+提示条（API 复核 `archived`、3 成员 `stopped`）→ 事件流 55 行含 `team.created`/`message.created`/`task.status`、刷新后仍在 → 整页刷新后侧栏团队仍在、点开显示「已归档」+提示条、页面无未捕获错误 → 清理守卫：`~/.nexuscore` 前后一致 false、临时数据/浏览器目录已删、5173/后端/CDP 端口已释放 |
| **既有会话交互回归**（`node apps/desktop/renderer/scripts/interact.mjs`） | **PASS 62 / FAIL 0，exit 0**（新建会话/流式输出/[slow] 停止/重命名/effort/权限/模型/草稿切换 harness 与槽位/主题/断线重连恢复/清理守卫全部通过；确认 FE-02a 对 `Sidebar`/`App`/`useNexus` 的改动未破坏原流程） |
| 受保护路径 | `~/.nexuscore` 始终未创建；测试、冒烟、两套浏览器测试全部临时数据目录；零真实模型调用（D-016）；仅 `mock` 适配器 |
| 清理 | 每单清理小浣熊运行时残留（`.box-agent*/`）、扫描调试残留（`console.`/`DEBUG`/占位注释等）；无残留；浏览器测试的临时数据/浏览器 profile/端口释放均有断言 |

## 3. 交付面（M3 后端 + 前端）

- **模块**：`apps/server/src/teams/{board,mailbox,service,worker}.ts`；契约 `packages/contracts/src/team.ts`（+ `errors.ts`/`events.ts`/`index.ts` 追加）；`db.ts` 迁移 v3 + `latestTurn`。
- **7 张表**：`teams`、`team_members`、`team_tasks`、`team_attempts`、`team_messages`、`team_deliveries`、`team_events`（唯一约束：成员 `(team_id,name)`、attempt `(task_id,attempt_no)`、消息 `(team_id,client_message_id)`、投递 `(recipient_member_id,seq)` 与 `(message_id,recipient_member_id)`）。
- **信箱落盘**：`<data_dir>/teams/<team_id>/mailbox/<member_id>/<seq 8位>-<delivery_id>.json`（`<data_dir>/teams/<team>/mailbox/<member>/quarantine/` 隔离坏文件）；校验失败 → `quarantined` + `validation_error` + 事件；`repairInbox` 合法文件回迁 + 行恢复 `pending`。
- **20 个 REST 端点**（`/api/v1/teams…`）与 WS `{"type":"team.event","event":TeamEvent}`（`TEAM_EVENT_TYPES` 18 种）；10 个 `NXC-TEAM-*` 错误码（`TEAM_TIMEOUT` 只出现在 attempt.error/事件）。
- **状态机**：团队 `active/paused/completed/archived`；成员 `idle/running/waiting_approval/waiting_message/suspended/unavailable/failed/stopped`；任务 `pending/blocked/ready/running/paused/review/succeeded/failed/cancelled`（实际产生 blocked/ready/running/review/succeeded/failed/cancelled；`pending`/`paused` 保留）；尝试 `queued/starting/running/interrupted/succeeded/failed/cancelled/unknown`。
- **worker 默认参数**：`backoffBaseMs=1000`、`backoffMaxMs=60000`、`noOutputTimeoutMs=600000`、`maxAttemptMs=3600000`、`deliveryBatchLimit=20`、`intervalMs=250`（均可经 `createApp(..., { teams: { worker: {...} } })` 注入；超时默认值在真实模型测试后由 120000/1800000 调大，见 `docs/VERIFICATION_REAL_TEST_1.md` 与 M3-BE-14）。
- **文档**：`docs/TEAM_RUNTIME_SPEC.md` v1.0；`docs/contracts/API_v1.md`「v1 追加：团队运行时」（20 端点表 + 示例 + 错误码表 + WS 说明 + 字段/状态/语义要点）；`README.md`「团队运行时（后端）」。
- **前端**（`apps/desktop/renderer/src/`）：`lib/{api,ws,useNexus,teamState,teamFormat,useTeams,useTeamWorkspace}.ts`；`components/team/{TeamWorkspace,TeamCreatePanel,TeamMembersPanel,TeamTasksPanel,TeamMessagesPanel,TeamEventsPanel}.tsx`；`components/Sidebar.tsx`（团队区，不改会话/执行器区）、`App.tsx`（`teamView` 视图切换）、`i18n/zh-CN.ts`（`team` 命名空间）、`styles/app.css`（`.team-*`）；`scripts/interact-teams.mjs`（真实浏览器团队交互测试，993 行）。

## 4. 负向场景与安全核对（均有测试）

- 鉴权：所有团队端点走 `/api/` Bearer；无 token → 401。
- 团队：同父会话重复团队 409；父会话不存在 404 `SESSION_NOT_FOUND`；成员重名 400（不创建任何会话）；harness 不可用（`dsh` 无槽位 → `HARNESS_NOT_LOGGED_IN`、幽灵 → `HARNESS_NOT_FOUND`，不创建任何会话/团队行）；已锁定成员会话拒绝换 harness（`TEAM_INVALID_STATE`）；`assertParent` 父不一致 403。
- 任务：依赖未知/自依赖/成环 → 400 `TEAM_INVALID_TASK` 且不落库；终态任务不可改/取消 → 409；跨团队任务/成员 → 404。
- 消息：dm 缺收件人/收件人为非成员/发给自己 → 400 `TEAM_MESSAGE_INVALID`；归档团队发消息 409；`max_messages` 409（幂等重发仍 200 `deduped:true`）；损坏投递文件被隔离不投递、`repairInbox` 返回 `remaining`。
- worker：`SESSION_BUSY/SESSION_NOT_FOUND` 保持 pending 重试；不可重试错误（未安装/未登录/被封/不支持/适配器不兼容）直接 `failed` 且成员 `failed`（`resetMember` 可恢复）；`unknown` 结果任务 `review` 不自动重试；超时 `NXC-TEAM-TIMEOUT`；`recover()` 对 paused 团队保持暂停（成员 `suspended`）。
- 路径安全：`teamId`/`memberId`/`fileRel` 经 `safeSegment`/纯文件名校验，拒绝 `..` 与分隔符。
- 进程红线：取消只经 `SessionRuntime.cancel`（适配器按 PID killTree）；无 `taskkill /IM` 批量杀。
- 加固：`http.ts` 服务端 WS 增加 `ws.on("error")` 监听（客户端异常断开不再可能抛未捕获 error 事件）。

## 5. 未验证 / 已知限制（如实）

- **真实 harness 成员轮次**：全部自动化测试与冒烟仅用 `mock` 适配器；真实 `codex`/`dsh`/`mcode`/`claude-code` 成员的实际多轮通信、自动回复质量、超时行为待真测——**按 D-037 使用用户 ChatGPT Plus 账号（`codex`）并由主控在需要时向用户确认/请用户在场**。
- **跨进程/断电重启恢复**：`recover()` 通过直接布置 DB 行 + 真实 `runtime.recover()` 验证，未做真实杀进程后重启的集成测试（M4/M6 前补真测）。
- **worker 长时行为**：`start()` 默认 250ms 定时器的长时间运行、真实计时下的 120s/1800s 超时阈值未实测（测试用注入短阈值/可控时钟）。
- **自动回复语义**：依赖成员会话的最终文本（mock 输出）；真实模型是否给出有意义的回复需真测；防环规则为「不回复 `auto_reply` 消息 + 每轮最多一条」。
- 未实现：`POST /teams/:id/tasks/:tid/start`（规格可选，未做）；团队改名（PATCH team）未提供；消息列表端点未提供（消息内容经 `GET /teams/:id/events` 的 `message.created` 与收件箱端点获取）。
- **前端团队视图**：已完成（见 §1.1 与 §7）。限制：Node 环境 Vitest 只测纯 lib（`teamState`/`teamFormat`/`teamsApi`/`wsTeams`），React 组件无 jsdom/testing-library 单测，组件行为由真实浏览器 40 项交互测试覆盖；未做独立视觉/多分辨率截图评审（交互脚本以无头浏览器 DOM 断言为主）；团队列表只列当前已加载的父会话视角（`GET /teams` 全部团队，不按会话过滤）；成员编辑（model/effort）UI 未做；任务产物附件 UI 未做；收件箱需手动点「加载收件箱」刷新。
- **测试脚本维护**：`interact-teams.mjs` 首次运行时曾因脚本两处写法与源码不符失败（按钮文案/事件字段），由 `M3-FE-03-R` 修正后主控复跑通过；小浣熊运行时对「执行引用该脚本的命令」有拦截（`CHAT_REFERENCE_PROTECTED`），此类浏览器脚本的运行由主控执行。

## 6. 下一步

1. **M3 已完成**（后端 + 前端 + 真实浏览器交互测试 + 既有交互回归）。**真实模型端到端验收待用户确认**：按 D-037 用用户 ChatGPT Plus 账号（`codex` 执行器）——主控已向用户发起确认（用户在需要时答复）。
2. **M4**（跨 harness 成员 + 能力画像派单 + 预算预留 + 并发写入隔离）；M5；M6；CT0–CT6 按 ROADMAP 插入。
3. 真实模型端到端验收按 D-037：用户 GPT Plus 账号（`codex`），主控在需要时向用户确认。

## 7. 前端验收（M3-FE，已完成）

- **M3-FE-01** ✅：renderer 81/81（66+15 新增）；typecheck/build exit 0。新增 `teamState.ts` 纯函数 + `teamsApi.test.ts`（7）/`wsTeams.test.ts`（3）/`teamState.test.ts`（5）。
- **M3-FE-02a** ✅：renderer 86/86（+5 `teamFormat.test.ts`）；typecheck/build exit 0。hooks（`useTeams`/`useTeamWorkspace`）、`TeamCreatePanel`、`TeamMembersPanel`、`TeamWorkspace` 外壳、侧栏团队区、App `teamView` 切换、i18n `team` 命名空间、`.team-*` 样式。
- **M3-FE-02b** ✅：renderer 86/86；typecheck/build exit 0。`TeamTasksPanel`、`TeamMessagesPanel`、`TeamEventsPanel` 接入 `TeamWorkspace`，样式/i18n 补齐。
- **M3-FE-03 / R** ✅：`scripts/interact-teams.mjs`（993 行，零新依赖）主控实跑 **PASS 40 / FAIL 0**（exit 0）：从页面就绪、UI 创建团队（领队+甲+乙全 mock）、成员暂停/恢复/打开会话、广播自动回复（UI ≥2 次「自动回复」+ 后端 `message.created=3 auto_reply=2`）、私信、任务「冒烟任务一」成功+摘要+尝试 `#1`、无负责人任务保持就绪并被取消、暂停/恢复/归档二次确认与只读提示（API 复核 archived、成员全 stopped）、事件流 55 行与刷新、整页刷新恢复、无未捕获错误、清理守卫（`~/.nexuscore`、临时目录、三个端口）全部通过。
- **既有会话交互回归**：`scripts/interact.mjs` 主控实跑 **PASS 62 / FAIL 0**（exit 0）——FE 改动未破坏任何既有会话/执行器/主题/断线恢复流程。
- **全仓**：`pnpm -r test` = contracts 15 + server 378 + renderer 86 = **479 条全过**（fail 0，exit 0）。
