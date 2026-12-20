# NexusCore 团队运行时规格（TEAM_RUNTIME_SPEC）v1.0 草案

> 依据：`docs/TASK_BOOK_v2.md` §6（团队语义）、§18（持久化/恢复/重试/消息）、§21（M3 门槛），`docs/PRODUCT_DECISIONS.md` D-011、D-013、D-019（契约 v1 向后兼容追加）、T-006（状态命名）。主控（MCode 根会话）编写，实施者（小浣熊 MiniMax M4）按工单执行；**实现与本文冲突时以主控工单为准并回报**。

## 1. 范围与验收

M3 交付「自研团队运行时」后端 + 前端团队视图：
- 团队 = **lead + members**（全是持久成员，每人绑定一个 NexusCore 会话，挂自己的 harness / 槽位 / profile / model / effort / permission）。
- 任务板（DAG 依赖、负责人、可写范围、验收标准、优先级、状态、产物引用）。
- 信箱：**点对点 + 广播**（一条广播 = 一个 feed item + 每个收件人独立投递行；每收件人有 `seq` 游标、`delivered_at`、校验失败隔离 + `repair()`；消息落盘到每个收件人自己的路径）。
- 生命周期：暂停 / 恢复 / 取消 / 重派 / 成员管理；父会话约束（一个父会话同时只有一个活动团队；`parentSessionId` 不匹配 403）。
- 执行：成员会话轮次由团队 worker 驱动（经 `SessionRuntime.postMessage` + 订阅 `runtime.subscribe` 事件）；任务执行尝试实体 `attempt`；失败分类、有上限退避重试、无输出超时、取消（只按自己的 PID/进程树）；重启恢复（未知/中断不盲目重做）。
- 团队事件：持久化 `team_events` 表（自增 `seq`），WS 实时广播 `{"type":"team.event","event":…}`（只实时推、不写会话 `events` 表、不动会话 `seq`/`ready`；断线重连用 REST `GET /teams/:id/events?after_seq=` 补齐）。
- **M3 验收**：≥2 个持久成员多轮互发消息（点对点 + 广播真实投递，各自收件人游标/已投递时间正确）；任务依赖（DAG 环拒绝、依赖未满足不启动）；权限（成员/团队范围外的操作被拒；跨团队/错父会话 403）；消息去重（同一 id 重复发送不产生重复投递）；暂停/恢复；崩溃重启恢复；安全重试（有上限、新 attempt、不重做已完成任务）。

## 2. 实体与数据表（SQLite，`db.ts` 追加；schema 版本迁移）

命名统一 snake_case 落盘，API 输出与 `packages/contracts` 的 zod 类型对应（字段 camel/snake 以契约文件为准，沿用现有契约风格：snake_case）。

| 表 | 关键字段 |
|---|---|
| `teams` | `id` PK, `name`, `parent_session_id`（唯一约束：同一父会话最多 1 个 `status IN ('active','paused')` 的团队，用事务内检查 + 部分唯一索引/查询兜底）, `status`（`active`/`paused`/`completed`/`archived`）, `lead_member_id`, `max_messages`（默认 500，防失控）, `created_at`, `updated_at` |
| `team_members` | `id` PK, `team_id`, `name`（团队内唯一）, `role`（`lead`/`member`）, `harness_id`, `harness_slot`, `harness_profile`, `model`, `effort`, `permission_mode`, `writable_scope_json`（字符串数组，可为 null 表示只读/未知）, `status`（`idle`/`running`/`waiting_approval`/`waiting_message`/`suspended`/`unavailable`/`failed`/`stopped`）, `session_id`（成员自己的 NexusCore 会话，团队创建时建好）, `last_error_json`, `created_at`, `updated_at` |
| `team_tasks` | `id` PK, `team_id`, `title`, `description`, `acceptance`（可空）, `assignee_member_id`（可空）, `status`（`pending`/`blocked`/`ready`/`running`/`paused`/`review`/`succeeded`/`failed`/`cancelled`）, `priority`（整数，默认 50，越大越先）, `depends_on_json`（task id 数组，同团队，**入板时校验无环**）, `writable_scope_json`, `artifacts_json`（产物引用数组 `{kind,ref,label?}`）, `max_attempts`（默认 3）, `attempt_count`（冗余计数，事务维护）, `result_summary`（成功时成员最终答复摘录）, `created_by_member_id`, `created_at`, `updated_at`, `started_at`, `ended_at` |
| `team_attempts` | `id` PK, `task_id`, `member_id`, `team_id`, `attempt_no`（任务内 1..n，唯一 `(task_id, attempt_no)`）, `status`（`queued`/`starting`/`running`/`interrupted`/`succeeded`/`failed`/`cancelled`/`unknown`）, `session_id`, `turn_id`（可空，启动轮次后写入）, `error_json`, `usage_json`, `result_text`（成员最终答复原文，🈶上限截断，如 20KB）, `created_at`, `started_at`, `ended_at` |
| `team_messages` | `id` PK（uuid）, `client_message_id`（可空，**同团队内唯一**，幂等去重键）, `team_id`, `from_member_id`, `kind`（`dm`/`broadcast`）, `to_member_id`（dm 必填；broadcast 为 null）, `body`, `auto_reply`（0/1，自动回复标记）, `in_reply_to_message_id`（可空）, `created_at` |
| `team_deliveries` | `id` PK, `team_id`, `message_id`, `recipient_member_id`, `seq`（**每收件人独立自增**，唯一 `(recipient_member_id, seq)`）, `status`（`pending`/`delivered`/`quarantined`）, `delivered_at`（可空）, `delivered_turn_id`（可空）, `validation_error`（可空）, `file_rel`（相对 `<data_dir>/teams/<team_id>/mailbox/<member_id>/` 的文件名）, `created_at` |
| `team_events` | `seq` INTEGER PK AUTOINCREMENT（全局自增，排序即可；也可按 team 分），`team_id`, `ts`, `type`, `data_json` |

**信箱落盘（满足“消息落盘到每个收件人自己的路径”）**：
- 每个收件人目录 `<data_dir>/teams/<team_id>/mailbox/<member_id>/`，每次投递写一个文件 `<seq 左补零 8 位>-<delivery_id>.json`，内容 `{delivery_id, seq, message_id, from_member_id, kind, body, auto_reply, created_at}`；`team_deliveries.file_rel` 记录文件名。
- 读取收件人收件箱：按 `seq` 读 `pending` 行并读取对应文件、用 zod 校验文件内容；文件缺失 / JSON 坏 / 字段不合法 → 该投递 `status='quarantined'`、写 `validation_error`，文件移动到 `<mailbox>/<member_id>/quarantine/`（不丢弃，不投递）。
- `repair(memberId)`：扫描该成员 `quarantine/` 文件，重新校验：合法 → 移回收件箱并把投递行恢复为 `pending`（保留原 seq）；仍非法 → 留在隔离区并累计计数。返回 `{repaired, remaining}`。
- 发送消息时即写入投递行 + 文件（同一事务后落文件；文件写失败则该条投递保持 `pending` 并记 `validation_error`？不允许半写：先写临时文件再 rename，失败直接抛出、事务回滚）。广播：`team_messages` 一条 + 对每个**其余成员**（不含发送者）各生成一条 delivery；dm：只给 `to_member_id`（不能发给自己）。

**幂等/去重**：`POST /teams/:id/messages` 可带 `client_message_id`；若同团队已有该 `client_message_id` 的消息 → 直接返回已存在消息与它的 deliveries（不重复写）；无该字段则每次新建。

## 3. 状态机与语义

### 3.1 任务状态
- 新建：计算依赖——`depends_on` 为空或全部 `succeeded` → `ready`；否则 `blocked`。
- 依赖任务变为 `succeeded` 时，把依赖它的 `blocked` 任务重算为 `ready`（其他状态不动）。
- `blocked → ready → running → succeeded / failed / cancelled`；`running` 的尝试被暂停/中断 → 任务退回 `ready`（`attempt_no < max_attempts`）或 `failed`（用尽重试）；`review` 保留给“结果需人工/lead 确认”，M3 默认不产生；`pending` 保留不用（schema 允许）。
- 依赖成环、引用不存在任务、跨团队引用 → 400 `NXC-TEAM-INVALID_TASK`（或统一 `NXC-VALIDATION-INVALID_REQUEST`，以契约为准）。
- 终态任务不再被 worker 选中；`cancel` 任务 → `cancelled` 并取消在跑的 attempt 轮次。

### 3.2 成员状态
- 创建 → `idle`。worker 启动成员轮次 → `running`；轮次终态 → `idle`（除非被暂停/停止）。
- 团队暂停 → 所有成员（除 lead？含 lead）`idle/running` → `suspended`（在跑轮次取消，attempt → `interrupted`，任务 → `ready`）；团队恢复 → `suspended` → `idle`。
- 成员轮次因适配器错误（未安装/未登录/执行失败）失败 → 成员 `failed` + `last_error_json`；用户/lead 可 `POST /members/:id/reset` 重置为 `idle`（M3 提供）；`unavailable` 用于 describe 判定不可用（worker 启动前检查）；`stopped` 为手动停用。
- `waiting_approval` / `waiting_message` 预留给 M4/CT；M3 可不产生。

### 3.3 执行尝试与重试（安全重试）
- 任务进入执行：worker 为 `ready` 且已指派（`assignee_member_id` 非空；为空则跳过并在事件里提示）的任务创建 attempt（`attempt_no = attempt_count + 1`），状态 `queued → starting`：调用 `runtime.postMessage(member.session_id, prompt)` → 写 `turn_id` → `running`。
- 任务提示词模板（worker 生成，简洁）：任务标题、描述、验收标准、可写范围、依赖/相关上下文说明；不带无关完整聊天历史。
- 轮次结果：`turn.completed.status === succeeded` → attempt `succeeded`、任务 `succeeded`、`result_summary` = 成员最终答复（截断）；`failed` → attempt `failed`：
  - **可重试**（`error.code` 属于 `NXC-HARNESS-EXEC_FAILED` / 网络类 / 超时类且 attempt_no < max_attempts）→ 退避（`backoffMs * 2^(n-1)`，默认 `backoffMs=1000`，测试可注入 0/小值）后任务回 `ready` 再建新 attempt；
  - **不可重试**（`HARNESS_NOT_INSTALLED`/`HARNESS_NOT_CONFIGURED`/`HARNESS_BLOCKED`/`HARNESS_NOT_SUPPORTED`、或 attempt 用尽、或 `unknown`）→ 任务 `failed`（`unknown` 时任务 `review` 且不自动重试，等待用户/lead 决定）。
  - `cancelled`（用户取消 / 团队暂停取消）→ attempt `cancelled`（暂停时记 `interrupted`）；任务：用户取消 → `cancelled`；暂停/超时中断 → 回 `ready`（若 attempt_no 用尽则 `failed`）。
- **无输出超时 / 最大执行时限**：attempt 运行期间若在 `noOutputTimeoutMs`（默认 600000；真实 codex max effort 长静默实测可达 229.8s，见 VERIFICATION_REAL_TEST_1.md）内没有收到该轮次的任何适配器事件（`item.*` / `usage`），或总时长超过 `maxAttemptMs`（默认 3600000），worker 取消轮次（`runtime.cancel(session_id)`）并记 attempt `failed`（错误码 `NXC-TEAM-TIMEOUT`），按可重试处理（≤ max_attempts）。测试可注入短超时。
- 每次重试**新建 attempt**，旧 attempt 与历史保留（唯一 `(task_id, attempt_no)`）。
- worker 单并发：同一成员同一时刻只跑一个轮次（`SessionRuntime` 本身会 `SESSION_BUSY` 拒绝并发；worker 以 `member.status === running` 或 session 状态判断）。同一任务同时最多一个活动 attempt。
- 取消进程红线：只经 `SessionRuntime.cancel` / 适配器自带的 `killTree`（按已知 PID/进程树），禁止按镜像名批量杀进程。

### 3.4 重启与恢复（`TeamRuntime.recover()`）
- 启动顺序：`SessionRuntime.recover()`（把残留 `running` 轮次标 `interrupted` 并发事件）→ `TeamRuntime.recover()`：
  - 对 `team_attempts` 中 `status IN ('queued','starting','running')` 的行：若 `turn_id` 对应轮次为 `interrupted` → attempt 记 `interrupted`；无 `turn_id`（queued/starting）→ `cancelled`；两者都让任务按 §3.3 规则回 `ready`（次数未用尽）或 `failed`。无法判定（有 turn_id 但轮次不在库中/状态不明）→ attempt `unknown`，任务 `review`，**不自动重试**。
  - 把残留 `team_members.status='running'` 归位：团队 `active` → `idle`；团队 `paused` → `suspended`。
  - `paused` 团队保持暂停（不自动恢复）；`active` 团队恢复后由 worker 继续（再次读取 pending 投递与 ready 任务）。
- 重启不重发已 `delivered` 的投递（游标在库）；不重做已 `succeeded` 的任务。

### 3.5 成员轮次（消息投递驱动）
- worker 循环（`TeamRuntime.tick()`，可注入定时器/手动调用；默认 `setInterval` 250ms 且 `unref`）：对每个 `active` 团队：
  1. **收件箱投递**：若成员 `status in ('idle')` 且其 `session_id` 不忙且 `team_deliveries` 有 `pending`：
     - 读取并校验这些投递（隔离坏文件见 §2）；取全部合法 pending（最多一次 20 条，按 seq 升序）。
     - 组装提示词：`你所在团队「<name>」收到新消息（按时间顺序）：\n[#seq 来自 <from_name>（广播/私信）] <body>\n…\n请基于以上消息行动；必要时用团队 API 回复或继续任务。`（M3 先用自然语言提示；工具化接口 M4/CT 接入）
     - `runtime.postMessage(member.session_id, prompt)` → 把这些 delivery 标 `delivered`、写 `delivered_at`、`delivered_turn_id`；成员 → `running`；等待该 turn 结束（订阅 runtime 事件或按 turn 状态轮询，由 tick 状态机推进，不在 tick 内阻塞等待）。
  2. **任务执行**：若成员 `status='idle'`、session 空闲，且存在 `assignee_member_id = 成员`、`status='ready'`、退避时间已到、无活动 attempt 的任务 → 取优先级最高 + 最早创建的一个 → 建 attempt 并 `runtime.postMessage` 任务提示词（同上）。
  3. 轮次结束处理（tick 时对 `member.status='running'` 的成员查其最近 turn 的状态；或订阅 runtime 事件即时处理）：按 §3.3 更新 attempt / task；成员 → `idle`。
     - 若该轮次由**消息投递**触发且成员不是 lead、且触发批次中存在非 `auto_reply` 的消息：将成员最终答复（非空）作为 `kind='dm'`、`auto_reply=true` 的新消息发给 **触发批次唯一发送者**（多发送者时发给 lead；回复给 lead 时也走 dm）；**不**对 `auto_reply` 消息再自动回复（防止来回自动刷屏）；同团队消息总数达到 `max_messages` 后，worker 不再自动回复、也不再投递新消息（记录事件 `team.limit`）。
- 团队暂停：不进行上述 1/2；在跑轮次被取消（见 §3.2）。

## 4. 模块布局（`apps/server/src/teams/`）

| 文件 | 职责 |
|---|---|
| `teams/board.ts` | 纯域逻辑：任务入板校验（依赖存在、无环拓扑检查）、状态重算（`ready`/`blocked`）、状态迁移校验、可写范围/产物的规整（不碰 DB/HTTP） |
| `teams/mailbox.ts` | 信箱落盘 + 校验 + 隔离 + `repair`，收件人路径/seq/游标工具（读 `<dataDir>/teams/...`） |
| `teams/store.ts`（或在 `db.ts` 追加方法） | 团队相关表的 CRUD（事务：建团队+成员+lead、发消息+投递行、attempt 领取/终态、任务状态变更 + 事件写入） |
| `teams/service.ts` | `TeamService`：业务方法（创建/查询/暂停恢复/取消/重派/成员管理/任务/消息/事件/repair）+ `recover()` + `tick()` + 定时器（可注入 `now`/`setTimeout`/`backoffMs`/超时/`sessionPrompt` 等测试依赖） |
| `teams/worker.ts`（可并入 service） | worker 循环：投递、启动轮次、跟踪轮次结束、重试/退避、超时检测 |
| `routes.ts` 追加 | 团队 REST 端点（见 §5），`registerTeamRoutes(app, teams)`；`app.ts` 构造 TeamService（options.teams 可注入测试依赖），`recover()` 在 `runtime.recover()` 之后；`http.ts` 订阅 `teams.subscribe((event)=>广播 {"type":"team.event",event})` |

## 5. REST 端点（`API_v1` 向后兼容追加，`API_VERSION` 仍 `1.0.0`）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/v1/teams` | 建团队：`{ name, parent_session_id, lead: MemberSpec, members?: MemberSpec[] }` → 201 `{ team }`（parent 会话不存在 404；该父会话已有活动/暂停团队 → 409 `NXC-TEAM-ALREADY_ACTIVE`；`MemberSpec`：`{ name, harness_id, harness_slot?, harness_profile?, model?, effort?, permission_mode?, writable_scope? }`；lead/成员各自建一个 NexusCore 会话） |
| GET | `/api/v1/teams` | `{ teams: TeamView[] }`（可 `?parent_session_id=`） |
| GET | `/api/v1/teams/:id` | `{ team, members, tasks, summary }` |
| POST | `/api/v1/teams/:id/pause` | `{ team }`（202/200；非 active → 409 `NXC-TEAM-INVALID_STATE`） |
| POST | `/api/v1/teams/:id/resume` | `{ team }`（paused → active） |
| POST | `/api/v1/teams/:id/archive` | 归档（终态） |
| POST | `/api/v1/teams/:id/members` | 加成员（active/paused 均可；暂停中的团队新成员 `suspended`）→ 201 `{ member }` |
| PATCH | `/api/v1/teams/:id/members/:mid` | 改 name/writable_scope/model/effort/permission（改 harness 仅在成员会话未锁定前允许，否则 409 `NXC-TEAM-INVALID_STATE`） |
| POST | `/api/v1/teams/:id/members/:mid/pause` / `resume` / `reset` | 成员暂停/恢复/重置（`failed` → `idle`） |
| POST | `/api/v1/teams/:id/tasks` | 建任务 `{ title, description, acceptance?, assignee_member_id?, priority?, depends_on?, writable_scope?, max_attempts?, artifacts? }` → 201 `{ task }` |
| GET | `/api/v1/teams/:id/tasks` | `{ tasks }`（含派生状态） |
| PATCH | `/api/v1/teams/:id/tasks/:tid` | 改 title/description/acceptance/assignee/priority/depends_on（校验 DAG）/writable_scope |
| POST | `/api/v1/teams/:id/tasks/:tid/start` | 手动把 `ready` 任务置为 `ready`+立即调度（M3 可选；worker 本来就会跑） |
| POST | `/api/v1/teams/:id/tasks/:tid/cancel` | 取消任务（在跑轮次取消）→ `{ task }` |
| GET | `/api/v1/teams/:id/tasks/:tid/attempts` | `{ attempts }` |
| POST | `/api/v1/teams/:id/messages` | `{ from_member_id, kind: "dm"|"broadcast", to_member_id?, body, client_message_id?, in_reply_to_message_id? }` → 201 `{ message, deliveries }`（重复 `client_message_id` → 200 同一结果） |
| GET | `/api/v1/teams/:id/members/:mid/inbox` | `{ deliveries, cursor }`（可选 `?status=`；含 quarantined 行） |
| POST | `/api/v1/teams/:id/members/:mid/inbox/repair` | `{ repaired, remaining }` |
| GET | `/api/v1/teams/:id/events` | `?after_seq=&limit=` → `{ events, last_seq, head_seq, has_more }`（同会话 events 分页风格） |

WS：新增 `{"type":"team.event","event": TeamEvent}`（`TeamEvent = { seq, team_id, ts, type, data }`），只实时广播、不写会话 events、不动会话 `seq`/`sentUpTo`/`ready`；断线重连后用 `GET /teams/:id/events?after_seq=` 校准。`team.event` 类型（`type` 字符串，`data` 宽松对象，具体字段在契约里用 zod 松散校验或仅字符串枚举）：`team.created`、`team.updated`、`team.paused`、`team.resumed`、`team.archived`、`team.limit`、`member.created`、`member.updated`、`member.status`、`task.created`、`task.updated`、`task.status`、`attempt.created`、`attempt.status`、`message.created`、`delivery.updated`、`mailbox.quarantined`、`mailbox.repaired`。

## 6. 错误码（`NXC-TEAM-*`，追加到 errors.ts）

| 错误码 | HTTP | 含义 |
|---|---|---|
| `NXC-TEAM-NOT_FOUND` | 404 | 团队不存在 |
| `NXC-TEAM-MEMBER_NOT_FOUND` | 404 | 成员不存在 |
| `NXC-TEAM-TASK_NOT_FOUND` | 404 | 任务不存在 |
| `NXC-TEAM-ALREADY_ACTIVE` | 409 | 该父会话已有活动/暂停中的团队 |
| `NXC-TEAM-PARENT_MISMATCH` | 403 | 父会话与请求不一致 |
| `NXC-TEAM-INVALID_STATE` | 409 | 当前状态不允许该操作（暂停非 active、恢复非 paused、取消已终态任务等） |
| `NXC-TEAM-INVALID_TASK` | 400 | 任务依赖非法（环/不存在/跨团队）或参数非法 |
| `NXC-TEAM-MESSAGE_INVALID` | 400 | 消息非法（dm 缺收件人、发给自己、成员不在团队等） |
| `NXC-TEAM-LIMIT_EXCEEDED` | 409 | 团队消息/轮次达到上限 |
| `NXC-TEAM-TIMEOUT` | — | 仅出现在 attempt.error / 事件中：无输出超时或超过最大执行时限 |

## 7. 安全与边界

- 不新增外部网络访问；测试全部临时数据目录 + `mock` 适配器/假进程；`~/.nexuscore` 不得被创建。
- 成员会话创建沿用 `SessionRuntime.createSession` 的校验与适配器可用性检查；不绕过引擎锁定与权限模式校验。
- 凭据不进入消息、事件、日志、`result_text`（截断前的文本来自适配器已脱敏后的事件流）。
- 路径安全：`<dataDir>/teams/**` 下所有路径由组件内部生成（`safeSegment` 校验 member id/team id 为 `[A-Za-z0-9._-]+`，拒绝 `..`）。
- 进程红线：只通过 `SessionRuntime.cancel`（适配器 killTree 按 PID）；不做 `taskkill /IM` 批量杀。
- 真实验收（D-037）：M3/M4 的真实模型端到端测试统一使用用户的 **ChatGPT Plus 账号（`codex` 执行器）**，主控在需要发起真实调用前向用户确认/请用户在场；开发期自动化验证一律用 `mock` 适配器与假进程，真测结果与 mock 结果分开标注。

## 8. 工单拆分（建议，主控按依赖逐单派发）

| 单号 | 内容 | 主要文件 |
|---|---|---|
| M3-BE-01 | 契约 `team.ts` + 错误码 + `db.ts` 团队表与 CRUD 方法 + 迁移测试 | `packages/contracts/src/{team,errors,index}.ts`、`apps/server/src/db.ts`、`test/team-store.test.ts` |
| M3-BE-02 | 任务板域逻辑（DAG/状态/校验） | `teams/board.ts`、`test/team-board.test.ts` |
| M3-BE-03 | 信箱落盘 + 校验 + 隔离 + repair | `teams/mailbox.ts`、`test/team-mailbox.test.ts` |
| M3-BE-04 | `TeamService` 核心（团队/成员/任务/消息/暂停恢复/取消/事件）+ 注入依赖 | `teams/service.ts`（或拆 store 访问）、`test/team-service.test.ts` |
| M3-BE-05 | worker（投递→轮次→attempt→重试/退避/超时/恢复） | `teams/worker.ts`（或 service 内）、`test/team-worker.test.ts` |
| M3-BE-06 | 路由 + `team.event` WS 广播 + app/http 接线 + 集成测试 + 文档 | `routes.ts`、`http.ts`、`app.ts`、`test/team-api.test.ts`、`docs/contracts/API_v1.md`、`README.md` |
| M3-FE-01/02 | 前端团队视图（团队列表/创建、成员/任务板/信箱/事件流、暂停恢复取消重派）+ 真实浏览器交互测试 | `apps/desktop/renderer/**` |

（每单都要求：先读后写、小单、连续两遍 `server test` 真实汇总、主控独立复跑验收。M3 完成后写 `docs/VERIFICATION_M3.md`。）
