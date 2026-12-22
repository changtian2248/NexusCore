# NexusCore API v1

契约版本 `API_VERSION = 1.0.0`，适配器协议版本 `ADAPTER_PROTOCOL_VERSION = 1`。
实现：`packages/contracts`（zod schema 与类型）、`apps/server`。

服务只监听 `127.0.0.1`。端口 `NEXUSCORE_PORT`（默认 43110），数据目录 `NEXUSCORE_DATA_DIR`（默认 `~/.nexuscore`）。

## 鉴权

除 WebSocket 外，所有接口都在 `/api/v1` 下，要求请求头：

```
Authorization: Bearer <token>
```

token 来自环境变量 `NEXUSCORE_AUTH_TOKEN`。未设置时，每次启动随机生成 32 字节 hex，写入：

```
<data_dir>/runtime/server.json
{ "port": 43110, "token": "…", "pid": 1234, "started_at": "…", "api_version": "1.0.0" }
```

token 不出现在日志、事件或任何 HTTP 响应里。请求日志只记方法、路径、状态码、耗时。

WebSocket 用查询参数：`/ws?token=<token>&after_seq=<int>`。token 错或缺失直接拒绝握手（HTTP 401）。

> **身份以文末「v1 追加：C9 隐私开关与 C1 身份第一刀」为准。** 本文早先段落里 `x-nexus-session-id` / `x-nexus-reviewer-id` 自报头、「什么头都不带默认 owner」和三种会话记忆模式的说法已经作废，那些段落保留是为了看演进，不要照着实现客户端。

## 错误信封

所有非 2xx 的 JSON 响应：

```json
{ "error": { "code": "NXC-<AREA>-<NAME>", "message": "…", "hint": "…", "details": {} } }
```

AREA ∈ `AUTH | VALIDATION | NOT_FOUND | SESSION | HARNESS | ADAPTER | INTERNAL`。

| code | HTTP | 含义 |
|---|---|---|
| `NXC-AUTH-UNAUTHORIZED` | 401 | 缺 token 或 token 错 |
| `NXC-VALIDATION-INVALID_REQUEST` | 400 | 请求体或查询参数不合法 |
| `NXC-NOT_FOUND-ROUTE` | 404 | 没有这个接口 |
| `NXC-SESSION-NOT_FOUND` | 404 | 会话不存在 |
| `NXC-SESSION-HARNESS_LOCKED` | 409 | 已有原生上下文或成功轮次，不能换执行器；已有原生会话时改槽位/Profile 也用这个码 |
| `NXC-SESSION-BUSY` | 409 | 会话有轮次正在运行 |
| `NXC-SESSION-NOT_RUNNING` | 409 | 没有可取消的轮次 |
| `NXC-SESSION-INTERRUPTED` | — | 只出现在事件里：进程重启时中断了进行中的轮次 |
| `NXC-HARNESS-NOT_FOUND` | 404 | 执行器未注册 |
| `NXC-HARNESS-NOT_INSTALLED` | 409 | 执行器未安装 |
| `NXC-HARNESS-NOT_LOGGED_IN` | 409 | 执行器未登录 |
| `NXC-HARNESS-BLOCKED` | 403 | 执行器被封禁 |
| `NXC-HARNESS-NOT_SUPPORTED` | 409 | 协议不兼容或加载失败 |
| `NXC-HARNESS-EXEC_FAILED` | 502 | 执行失败 |
| `NXC-ADAPTER-INCOMPATIBLE` | 500 | 适配器产出的事件不合法 |
| `NXC-INTERNAL-ERROR` | 500 | 未归类的内部错误 |

## SessionView

```json
{
  "id": "…", "title": "…", "harness": "mock",
  "harness_locked": false, "harness_session_id": null,
  "harness_slot": null, "harness_profile": null,
  "model": "mock-fast", "effort": null, "permission_mode": null,
  "workspace_path": null, "status": "draft",
  "adapter_protocol_version": 1,
  "created_at": "2026-12-17T00:00:00.000Z",
  "updated_at": "2026-12-17T00:00:00.000Z",
  "last_seq": 0
}
```

- `status`：`draft | idle | running | error`。时间为 ISO 8601。
- `last_seq`：该会话最新事件的全局 seq，没有事件时为 0。
- 没锁定的会话可以换 harness。发送不锁：拿到原生会话 ID、或有一轮真成功，`harness_locked` 才变 true，再改 harness 返回 409。首轮就失败（没登录、槽位不存在）的会话还能换执行器。
- 列表与详情返回完全相同的字段，不删不折叠。

## HarnessDescriptor

```json
{
  "id": "mock", "name": "模拟执行器 (Mock)", "description": "…",
  "installed": true, "version": "1.0.0",
  "auth_state": "configured", "availability": "ready",
  "unavailable_reason": null,
  "capabilities": {
    "streaming": true, "resume": true, "cancel": true, "models": true,
    "slots": false, "profiles": false,
    "permission_modes": ["default", "plan"], "efforts": ["low", "medium", "high"]
  },
  "models": [
    { "id": "mock-fast", "label": "Mock Fast", "is_default": true },
    { "id": "mock-think", "label": "Mock Think" }
  ]
}
```

- `auth_state`：`configured | missing | blocked | unknown`。
- `availability`：`ready | not_installed | not_configured | blocked | unsupported`。
- `describe()` 抛错或 `protocol_version` 不匹配的适配器以 `unsupported` 出现，不影响其它适配器。

## 事件

信封：`{ "seq", "session_id", "turn_id", "ts", "type", "data" }`。

`seq` 全局自增，跨会话唯一且单调。会话级事件的 `turn_id` 为 `null`。

| type | turn_id | data |
|---|---|---|
| `session.updated` | null | `{ session: SessionView }` |
| `user.message` | null | `{ item_id, text }` |
| `turn.started` | 本轮 | `{ turn_id, ordinal, harness, model, effort, permission_mode }` |
| `harness.session` | 本轮 | `{ harness_session_id }` |
| `item.text.delta` | 本轮 | `{ item_id, delta }` |
| `item.reasoning.delta` | 本轮 | `{ item_id, delta }` |
| `item.tool_call` | 本轮 | `{ item_id, call_id, tool, input }` |
| `item.tool_result` | 本轮 | `{ item_id, call_id, status: "ok" \| "error", output, error }` |
| `usage` | 本轮 | `{ usage }`，见下 |
| `turn.completed` | 本轮 | `{ turn_id, status, error }` |
| `adapter.warning` | null | `{ code, message }` |

`usage`：

```json
{
  "input_tokens": 1, "output_tokens": 2,
  "cache_read_tokens": null, "cache_write_tokens": null,
  "reasoning_tokens": null, "total_tokens": null,
  "source": "provider", "final": true
}
```

供应商没给的字段是 `null`，不补 0。`source` 只认 `"provider"`，其余一律 `"unknown"`。

`turn.completed.status`：`succeeded | failed | cancelled | interrupted | unknown`。
`error` 为 `null` 或 `{ code, message, hint }`。

`item_id` 在会话内唯一，形如 `<turn_id>:text:0`、`<turn_id>:reasoning:0`、`<turn_id>:tool:0`。

## REST

### `GET /api/v1/health`

`{ "status": "ok", "api_version": "1.0.0", "server_version": "0.1.0", "server_time": "…" }`

### `GET /api/v1/harnesses`

`{ "harnesses": [HarnessDescriptor, …] }`，每个已注册适配器一项。

### `GET /api/v1/harnesses/:id/models`

`{ "models": […], "source": "adapter" }`。未知 id → 404 `NXC-HARNESS-NOT_FOUND`。

### `GET /api/v1/sessions`

`{ "sessions": [SessionView, …] }`，按 `updated_at` 倒序，不按 harness 过滤。

### `POST /api/v1/sessions`

body：`{ harness, title?, model?, effort?, permission_mode?, workspace_path?, harness_slot?, harness_profile? }`。

201 `{ session }`。harness 不存在 → 404；不可用 → 409/403 对应错误码。
未指定 `model` 时取适配器的默认模型。

### `GET /api/v1/sessions/:id`

`{ session }`。

### `PATCH /api/v1/sessions/:id`

body 与 POST 相同，字段都可选，但至少传一个。`{ session }`。

- 运行中修改 → 409 `NXC-SESSION-BUSY`。
- 已锁定后改成另一个 harness → 409 `NXC-SESSION-HARNESS_LOCKED`。
- 未锁定会话换 harness → 重新校验可用性，清空 `harness_session_id`、`harness_slot`、`harness_profile`、`effort`、`permission_mode`（这些都属于旧家）；本次 patch 显式给的值按新家能力校验，非法（包括新家不支持设置却给了值）→ 400。
- 已有原生会话（`harness_session_id` 非空）时改 `harness_slot`/`harness_profile` → 409 `NXC-SESSION-HARNESS_LOCKED`，显式迁移落地前请新建会话。

### `POST /api/v1/sessions/:id/messages`

body `{ "text": "…" }`，去空白后不能为空。

202 `{ turn_id, user_item_id, session }`，异步启动执行。发送本身不锁定 harness，所以首轮的 202 快照是 `running` + `harness_locked: false`；适配器回原生 ID 或本轮成功时才锁。resume 时执行器悄悄换了原生会话，服务端会先发 `adapter.warning`（`NATIVE_SESSION_REPLACED`，带旧/新 ID）再更新，不静默覆写。
运行中再发 → 409 `NXC-SESSION-BUSY`。

### `POST /api/v1/sessions/:id/cancel`

body `{}`。202 `{ turn_id }`。没有运行中的轮次 → 409 `NXC-SESSION-NOT_RUNNING`。

### `GET /api/v1/events`

查询参数：`after_seq`（默认 0）、`limit`（默认 500，取 1..1000）、`session_id`（可选）。

```json
{ "events": […], "last_seq": 12, "head_seq": 20, "has_more": true }
```

返回 `seq > after_seq` 的事件，按 seq 升序。`last_seq` 是本次最后一条的 seq，空则为 `after_seq`。`head_seq` 是当前全局最大 seq，空库为 0。

## WebSocket

`/ws?token=<token>&after_seq=<int>`。

1. 依次重放 `seq > after_seq` 的全部事件，每条 `{"type":"event","event":Event}`；
2. 发 `{"type":"ready","head_seq":<当前全局最大 seq>}`；
3. 之后每条新事件同样以 `{"type":"event","event":Event}` 推送，每条只发一次。

客户端可发 `{"type":"ping"}`，服务端回 `{"type":"pong"}`。其它消息忽略。
断线重连时带上见过的最大 seq，即可补齐，不重不漏。

## 持久化

`<data_dir>/nexuscore.db`，SQLite WAL，`foreign_keys=ON`，`schema_migrations` 记录迁移版本。

- `sessions`：SessionView 的全部字段（`last_seq` 由 events 聚合，不落列）。
- `turns`：`id, session_id, ordinal, user_item_id, user_text, status, harness_session_id, error_json, usage_json, started_at, ended_at, adapter_protocol_version`。
- `events`：`seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id, turn_id, ts, type, data_json`。

启动时，DB 里仍是 `running` 的轮次标为 `interrupted`，追加一条 `turn.completed`（error code `NXC-SESSION-INTERRUPTED`），会话回到 `idle`。不自动重跑。

## 模拟执行器

id 为 `mock`。不调用任何外部程序。

- 正常输入：0.3–1.5 秒内流式产出 reasoning delta、text delta（含用户输入摘要）、一组 tool_call + tool_result、usage，然后成功结束。
- `[notool]`：不产出工具调用。
- `[fail]`：若干 delta 后本轮失败，error 为 `NXC-HARNESS-EXEC_FAILED`。
- `[slow]`：持续流式直到取消，上限约 15 秒。取消后 `turn.completed` status 为 `cancelled`。
- `[new-session]`：强制生成新的 mock 会话 id。
- 首次运行生成 `harness_session_id = mock-<uuid>` 并发 `harness.session`，后续轮次复用。

## 开发运行

```bash
pnpm install
pnpm --filter @nexuscore/server dev
```

```bash
# token 在 <data_dir>/runtime/server.json 里
curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:43110/api/v1/health
curl -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"harness":"mock","title":"试一下"}' \
  http://127.0.0.1:43110/api/v1/sessions
```

## v1 追加：安装中心与槽位（向后兼容，2026-12-18）

`API_VERSION` 仍为 `1.0.0`。本节只新增端点、错误码和一条 WS 消息，不改动已有端点、字段、事件或错误码语义。全部走现有 `/api/` Bearer 鉴权。

### 端点

| 方法 | 路径 | 请求 | 响应 |
| --- | --- | --- | --- |
| GET | `/api/v1/install/overview` | — | `{ harnesses: InstallOverviewItem[], onboarding }` |
| GET | `/api/v1/onboarding` | — | `{ first_run: boolean, dismissed: boolean }` |
| POST | `/api/v1/onboarding/dismiss` | — | `{ first_run: false, dismissed: true }`（写入 DB，重启仍生效） |
| GET | `/api/v1/install/catalog/:harness/versions` | — | `{ harness_id, package, dist_tags, versions }` |
| POST | `/api/v1/install/jobs` | `{ harness, version, slot_id? }` | 202 `{ job: InstallJob }` |
| GET | `/api/v1/install/jobs` | — | `{ jobs: InstallJob[] }`（created_at 倒序，最多 50 条） |
| GET | `/api/v1/install/jobs/:id` | — | `{ job: InstallJob }` |
| POST | `/api/v1/install/jobs/:id/cancel` | — | 202 `{ job }`；任务已结束 → 400 `NXC-VALIDATION-INVALID_REQUEST` |
| GET | `/api/v1/slots?harness=` | 缺 `harness` → 400 | `{ slots: SlotInfo[] }` |
| DELETE | `/api/v1/slots/:harness/:id` | `{ purge?: boolean }`（可空） | 200 `{ removed: true, purged: boolean }` |

```json
POST /api/v1/install/jobs
{ "harness": "dsh", "version": "1.2.0", "slot_id": "slot-a" }

202
{ "job": { "id": "job_…", "harness_id": "dsh", "version": "1.2.0", "slot_id": "slot-a",
  "status": "queued", "phase": null, "progress_message": null,
  "created_at": "…", "started_at": null, "ended_at": null, "error": null, "log_tail": [] } }
```

### 新增错误码

| 错误码 | HTTP | 含义 |
| --- | --- | --- |
| `NXC-INSTALL-NOT_ALLOWED` | 400 | 该执行器不允许此操作（非 one_click 查版本，或尚未接入一键安装） |
| `NXC-INSTALL-VERSION_NOT_FOUND` | 404 | registry 上没有这个版本 |
| `NXC-INSTALL-NETWORK` | 502 | 访问 registry 失败或超时 |
| `NXC-INSTALL-DISK_SPACE` | 409 | 剩余空间低于阈值 |
| `NXC-INSTALL-IN_PROGRESS` | 409 | 同一槽位已有进行中的安装 |
| `NXC-INSTALL-INTERRUPTED` | — | 服务重启导致任务中断（只出现在 job.error 里） |
| `NXC-INSTALL-JOB_NOT_FOUND` | 404 | 安装任务不存在 |
| `NXC-SLOT-INVALID` | 400 | slot_id 不合法 |
| `NXC-SLOT-NOT_FOUND` | 404 | 槽位不存在 |
| `NXC-SLOT-IN_USE` | 409 | 槽位被已有会话引用 |

### WebSocket

新增服务端消息 `{"type":"install.job","job":InstallJob}`：任务每次状态或阶段变化时向所有已鉴权连接实时广播。它**不写入** `events` 表，**不影响** `seq` 与 `ready`；断线重连后用 `GET /api/v1/install/jobs` 校准。

### 字段

- `InstallJob`：`id`、`harness_id`、`version`、`slot_id`、`status`（queued/running/succeeded/failed/cancelled）、`phase`（preparing/downloading/verifying/registering/done，可空）、`progress_message`、`created_at`、`started_at`、`ended_at`、`error`（`{code,message,hint}` 或 null）、`log_tail`。
- `SlotInfo`：`harness_id`、`id`、`version`、`label`、`root`、`home`、`status`（ready/unusable/unknown）、`size_bytes`、`installed_at`、`source`（`{kind,package?,spec?}`）。
- `InstallOverviewItem`：`harness_id`、`name`、`installed`、`availability`、`auth_state`、`version`、`detected_via`（builtin/config/slot/global_npm/path/none）、`installable`（one_click/manual/builtin/blocked）、`source`、`manual_hint`、`slots`、`recommended`。

## v1 追加：备份中心（向后兼容，2026-12-18）

`API_VERSION` 仍为 `1.0.0`。本节只新增端点、错误码和一条 WS 消息，不改动已有端点、字段、事件或错误码语义。全部走现有 `/api/` Bearer 鉴权。

### 端点（13 个）

| 方法 | 路径 | 请求 | 响应 |
| --- | --- | --- | --- |
| GET | `/api/v1/backup/presets` | — | `{ builtin: [{id,label,categories}], user: UserBackupPreset[] }` |
| POST | `/api/v1/backup/presets` | `{ id?, name, categories }` | 201 `{ preset: UserBackupPreset }` |
| DELETE | `/api/v1/backup/presets/:id` | — | 200 `{ removed: true }`；内置预设或不存在 → 404 `NXC-BACKUP-NOT_FOUND` |
| GET | `/api/v1/backups` | — | `{ backups: BackupSummary[] }` |
| POST | `/api/v1/backups` | `{ scope, preset, custom_categories?, user_preset_id?, include_sessions?, password? }` | 202 `{ job: BackupJob }` |
| GET | `/api/v1/backups/:id` | — | `{ backup: BackupSummary }` |
| DELETE | `/api/v1/backups/:id` | — | 200 `{ removed: true }` |
| GET | `/api/v1/backups/:id/export` | — | 200 `application/octet-stream` + `content-disposition: attachment; filename="<id>.nxcbackup"` |
| POST | `/api/v1/backups/import` | `{ path }`（服务器可读路径） | 201 `{ backup: BackupSummary }`（`imported: true`，新 id） |
| POST | `/api/v1/backups/:id/restore/preview` | `{ password? }` | 200 `RestorePreview` |
| POST | `/api/v1/backups/:id/restore` | `{ password?, confirm }` | 202 `{ job: BackupJob }`（`kind: "restore"`） |
| GET | `/api/v1/backup/jobs` | — | `{ jobs: BackupJob[] }` |
| GET | `/api/v1/backup/jobs/:id` | — | `{ job: BackupJob }` |

```json
POST /api/v1/backups
{ "scope": { "mode": "all" }, "preset": "settings" }

202
{ "job": { "id": "…", "kind": "backup", "status": "queued", "phase": null,
  "progress_message": null, "backup_id": "…", "created_at": "…",
  "started_at": null, "ended_at": null, "error": null } }
```

```json
POST /api/v1/backups/<id>/restore/preview
{ "password": "…" }

200
{ "backup_id": "…", "created_at": "…", "encrypted": true, "requires_password": true,
  "preset_id": "full", "preset_label": "完整备份（含密钥）", "scope": { "mode": "all", "harnesses": [...] },
  "harnesses": [...], "include_sessions": false, "contains_secrets": true,
  "entries_count": 12, "total_bytes": 4096,
  "categories": [{ "harness_id": "cc-haha", "category": "settings", "files": 1 }],
  "session_summary": [], "dsh_plugins": [],
  "secrets_not_restored": ["cc-haha"], "plugins_to_reinstall": [], "warnings": ["…"] }
```

`/backups/import` 是静态路径，与 `/backups/:id` 共存时静态优先。

### 新增错误码（BACKUP 区）

| 错误码 | HTTP | 含义 |
| --- | --- | --- |
| `NXC-BACKUP-PASSWORD_REQUIRED` | 400 | 备份含密钥但没给密码；或读取加密归档时没给密码 |
| `NXC-BACKUP-WEAK_PASSWORD` | 400 | 密码不足 8 个字符 |
| `NXC-BACKUP-DECRYPT_FAILED` | 400 | 密码错误，解不开归档 |
| `NXC-BACKUP-CORRUPT` | 400 | 归档头非法、文件不存在或被篡改 |
| `NXC-BACKUP-NOT_FOUND` | 404 | 备份或用户预设不存在（内置预设不可删除） |
| `NXC-BACKUP-JOB_NOT_FOUND` | 404 | 备份/恢复任务不存在 |
| `NXC-BACKUP-JOB_IN_PROGRESS` | 409 | 同一任务仍在进行中 |
| `NXC-BACKUP-NOT_ALLOWED` | 400 | 当前状态不允许该操作 |

### WebSocket

新增服务端消息 `{"type":"backup.job","job":BackupJob}`：备份/恢复任务每次状态或阶段变化时向所有已鉴权连接实时广播。它**不写入** `events` 表，**不影响** `seq`、`sentUpTo` 与 `ready`；断线重连后用 `GET /api/v1/backup/jobs` 校准。

### 字段

- `UserBackupPreset`：`id`、`name`（1–40 字符）、`categories`（至少 1 项）、`created_at`。
- `BackupJob`：`id`、`kind`（backup/restore）、`status`（queued/running/succeeded/failed/cancelled）、`phase`、`progress_message`、`backup_id`、`created_at`、`started_at`、`ended_at`、`error`（`{code,message,hint}` 或 null）。
- `BackupSummary`：`id`、`filename`、`created_at`、`size_bytes`、`format_version`、`encrypted`、`contains_secrets`、`scope`、`preset_id`、`preset_label`、`include_sessions`、`harnesses`、`auto`（`"pre_restore"` 或 null）、`imported`。
- `RestorePreview`：`backup_id`、`created_at`、`encrypted`、`requires_password`、`preset_id`、`preset_label`、`scope`、`harnesses`、`include_sessions`、`contains_secrets`、`entries_count`、`total_bytes`、`categories`、`session_summary`、`dsh_plugins`、`secrets_not_restored`、`plugins_to_reinstall`、`warnings`。

### 安全说明

- 口令只走请求体：不进 query、不进请求日志、不进任何响应。
- 含密钥的备份（`preset: "full"` 或自定义里带 `secrets`）必须给不少于 8 个字符的口令，整包加密。
- 恢复必须显式 `confirm: true`，并且会先自动生成一份 `auto: "pre_restore"` 的预先备份再写回。
- 外部真实配置与 `payload/secrets/**` 只备份、不写回本机真实配置目录。
- 导出响应只回文件字节与文件名，不暴露服务器绝对路径。

## v1 追加：多执行器一键安装与槽位（向后兼容，2026-12-18）

`API_VERSION` 仍为 `1.0.0`；本节只说明语义扩展，不新增端点、不改已有字段与错误码。

- `POST /api/v1/install/jobs` 的 `harness` 现支持 `dsh`、`mcode`、`claude-code`、`codex`（均可一键安装到 `<data_dir>/harness/<harness>/slots/<slot id>`）；对 `cc-haha`、`antigravity`、`hermes`、`mock` 仍返回 400 `NXC-INSTALL-NOT_ALLOWED`。
- 槽位路径通用化：`<data_dir>/harness/<harness>/slots.json`（`dsh` 延续 `dsh_home` 字段，其它执行器用 `home` 字段；其余字段 `id`/`root`/`default_profile`/`version`/`source`/`installed_at` 相同）；`GET /api/v1/slots?harness=<id>` 返回该执行器的槽位列表（无槽位返回 `[]`）；`DELETE /api/v1/slots/:harness/:id` 对所有可一键安装执行器通用（非托管执行器返回 404 `NXC-SLOT-NOT_FOUND`）。
- `InstallOverviewItem.manual_hint`：`mcode`/`claude-code`/`codex` 的旧提示文案「后续版本接入」已移除，现为 `null`（与 `dsh` 一致）；`detect_via` 对这三家新增 `slot` 分支（`slot > config > global_npm > none`）。
- `capabilities.slots` 为 `true` 的执行器：`dsh`、`mcode`、`claude-code`、`codex`。创建会话时 `harness_slot` 可指定槽位 id；槽位不存在 → 会话失败错误 `NXC-HARNESS-EXEC_FAILED`（消息含「槽位不存在」）；槽位包不完整 → `NXC-HARNESS-NOT_INSTALLED`（消息含「包不完整」）。

## v1 追加：团队运行时（向后兼容，2026-12-18）

`API_VERSION` 仍为 `1.0.0`。本节只新增端点、一条 WS 消息与 `NXC-TEAM-*` 错误码，不改动已有端点、字段、事件或错误码语义。全部走现有 `/api/` Bearer 鉴权；错误由统一错误信封返回。规格见 `docs/TEAM_RUNTIME_SPEC.md`。

### 端点（20 个）

| # | 方法 | 路径 | 请求 | 响应 |
| --- | --- | --- | --- | --- |
| 1 | POST | `/api/v1/teams` | `{ name, parent_session_id, lead: TeamMemberSpec, members?: TeamMemberSpec[], max_messages? }` | 201 `{ team, members }` |
| 2 | GET | `/api/v1/teams` | 可选 `?parent_session_id=` | `{ teams }` |
| 3 | GET | `/api/v1/teams/:id` | — | `{ team, members, tasks }` |
| 4 | POST | `/api/v1/teams/:id/pause` | — | `{ team }` |
| 5 | POST | `/api/v1/teams/:id/resume` | — | `{ team }` |
| 6 | POST | `/api/v1/teams/:id/archive` | — | `{ team }` |
| 7 | POST | `/api/v1/teams/:id/members` | `TeamMemberSpec` | 201 `{ member }` |
| 8 | PATCH | `/api/v1/teams/:id/members/:mid` | 至少一个字段 | `{ member }` |
| 9 | POST | `/api/v1/teams/:id/members/:mid/pause` | — | `{ member }` |
| 10 | POST | `/api/v1/teams/:id/members/:mid/resume` | — | `{ member }` |
| 11 | POST | `/api/v1/teams/:id/members/:mid/reset` | — | `{ member }` |
| 12 | GET | `/api/v1/teams/:id/members/:mid/inbox` | 可选 `?status=pending\|delivered\|quarantined` | `{ deliveries, cursor }` |
| 13 | POST | `/api/v1/teams/:id/members/:mid/inbox/repair` | — | `{ repaired, remaining }` |
| 14 | POST | `/api/v1/teams/:id/tasks` | `{ title, description, acceptance?, assignee_member_id?, priority?, depends_on?, writable_scope?, max_attempts?, artifacts? }` | 201 `{ task }` |
| 15 | GET | `/api/v1/teams/:id/tasks` | — | `{ tasks }` |
| 16 | PATCH | `/api/v1/teams/:id/tasks/:tid` | 至少一个字段 | `{ task }` |
| 17 | POST | `/api/v1/teams/:id/tasks/:tid/cancel` | — | `{ task }` |
| 18 | GET | `/api/v1/teams/:id/tasks/:tid/attempts` | — | `{ attempts }` |
| 19 | POST | `/api/v1/teams/:id/messages` | `{ from_member_id, kind: "dm"\|"broadcast", to_member_id?, body, client_message_id?, in_reply_to_message_id? }` | 201 `{ message, deliveries, deduped }`；命中幂等 → 200 且 `deduped: true` |
| 20 | GET | `/api/v1/teams/:id/events` | `after_seq`（默认 0）、`limit`（默认 200，取 1..1000） | `{ events, last_seq, head_seq, has_more }` |

```json
POST /api/v1/teams
{ "name": "攻坚队", "parent_session_id": "ses_…",
  "lead": { "name": "lead", "harness_id": "mock" },
  "members": [ { "name": "甲", "harness_id": "mock" }, { "name": "乙", "harness_id": "mock" } ] }

201
{ "team": { "id": "team_…", "name": "攻坚队", "parent_session_id": "ses_…",
    "lead_member_id": "mem_…", "status": "active", "max_messages": 500,
    "created_at": "…", "updated_at": "…" },
  "members": [ { "id": "mem_…", "role": "lead", "status": "idle", "session_id": "ses_…" }, … ] }
```

```json
POST /api/v1/teams/<team_id>/messages
{ "from_member_id": "mem_lead", "kind": "dm", "to_member_id": "mem_jia",
  "body": "hi", "client_message_id": "m1" }

201
{ "message": { "id": "msg_…", "kind": "dm", "auto_reply": false, "body": "hi" },
  "deliveries": [ { "id": "dlv_…", "seq": 1, "status": "pending", "recipient_member_id": "mem_jia" } ],
  "deduped": false }
```

```json
GET /api/v1/teams/<team_id>/events?after_seq=0&limit=2

200
{ "events": [ { "seq": 1, "team_id": "team_…", "ts": "…", "type": "team.created", "data": { "team": { … } } },
              { "seq": 2, … } ],
  "last_seq": 2, "head_seq": 9, "has_more": true }
```

翻页用上一页的 `last_seq` 作为 `after_seq`，不重不漏。

### 新增错误码（TEAM 区，10 个）

| 错误码 | HTTP | 含义 |
| --- | --- | --- |
| `NXC-TEAM-NOT_FOUND` | 404 | 团队不存在 |
| `NXC-TEAM-MEMBER_NOT_FOUND` | 404 | 成员不存在或不属于该团队 |
| `NXC-TEAM-TASK_NOT_FOUND` | 404 | 任务不存在或不属于该团队 |
| `NXC-TEAM-ALREADY_ACTIVE` | 409 | 同一父会话已有 active/paused 团队 |
| `NXC-TEAM-PARENT_MISMATCH` | 403 | 团队与父会话归属不一致 |
| `NXC-TEAM-INVALID_STATE` | 409 | 当前状态不允许该操作（终态、重复取消、idle 成员 reset、paused 团队 resumeMember 等） |
| `NXC-TEAM-INVALID_TASK` | 400 | 任务不合法（依赖成环、未知依赖/成员、非法产物等） |
| `NXC-TEAM-MESSAGE_INVALID` | 400 | 消息不合法（非成员、自己发自己、缺收件人、广播带收件人、空内容） |
| `NXC-TEAM-LIMIT_EXCEEDED` | 409 | 团队消息数达到 `max_messages` 上限 |
| `NXC-TEAM-TIMEOUT` | `null` | 只出现在 `attempt.error` 与事件里：成员轮次超时 |

### WebSocket

新增服务端消息 `{"type":"team.event","event":TeamEvent}`：`TeamEvent = { seq, team_id, ts, type, data }`。团队事件每次产生时向所有已鉴权连接**实时广播**；它**不写入**会话 `events` 表，**不影响** `seq`、`sentUpTo` 与 `ready`。断线重连后用 `GET /api/v1/teams/:id/events?after_seq=<见过的最大团队 seq>` 补齐。

`TEAM_EVENT_TYPES`：`team.created`、`team.updated`、`team.paused`、`team.resumed`、`team.archived`、`team.limit`、`member.created`、`member.updated`、`member.status`、`task.created`、`task.updated`、`task.status`、`attempt.created`、`attempt.status`、`message.created`、`delivery.updated`、`mailbox.quarantined`、`mailbox.repaired`。

### 字段

- `Team`：`id`、`name`、`parent_session_id`、`lead_member_id`、`status`、`max_messages`、`created_at`、`updated_at`、`archived_at`。
- `TeamMember`：`id`、`team_id`、`session_id`、`role`、`name`、`harness_id`、`harness_slot`、`harness_profile`、`model`、`effort`、`permission_mode`、`writable_scope`、`status`、`last_error`、`created_at`、`updated_at`。
- `TeamTask`：`id`、`team_id`、`title`、`description`、`acceptance`、`assignee_member_id`、`priority`、`depends_on`、`writable_scope`、`max_attempts`、`attempt_count`、`status`、`result_summary`、`artifacts`、`created_at`、`updated_at`、`started_at`、`ended_at`。
- `TeamAttempt`：`id`、`task_id`、`member_id`、`session_id`、`turn_id`、`attempt_no`、`status`、`result_text`、`usage`、`error`、`created_at`、`started_at`、`ended_at`。
- `TeamMessage`：`id`、`team_id`、`from_member_id`、`to_member_id`、`kind`、`body`、`client_message_id`、`in_reply_to_message_id`、`auto_reply`、`created_at`。
- `TeamDelivery`：`id`、`team_id`、`message_id`、`recipient_member_id`、`seq`、`status`、`file_rel`、`delivered_turn_id`、`validation_error`、`created_at`、`delivered_at`。
- `TeamEvent`：`seq`、`team_id`、`ts`、`type`、`data`。

状态枚举：

- 团队 `TeamStatus`：`active | paused | completed | archived`。
- 成员 `TeamMemberStatus`：`idle | running | waiting_approval | waiting_message | suspended | unavailable | failed | stopped`；角色 `lead | member`。
- 任务 `TeamTaskStatus`：`pending | blocked | ready | running | paused | review | succeeded | failed | cancelled`。
- 尝试 `TeamAttemptStatus`：`queued | starting | running | interrupted | succeeded | failed | cancelled | unknown`。
- 投递 `TeamDeliveryStatus`：`pending | delivered | quarantined`；消息 `kind`：`dm | broadcast`。

### 语义要点

- 一个父会话最多 1 个 `active`/`paused` 团队，否则 409 `NXC-TEAM-ALREADY_ACTIVE`；父会话不存在 → 404 `NXC-SESSION-NOT_FOUND`。
- 发送消息按 `client_message_id` 幂等：重复发送返回 200 + `deduped: true`，不新增行、不新增信箱文件；幂等优先于 `max_messages` 限额（默认 500）。
- 投递规则：`dm` 只投递给 `to_member_id`（发送者不收）；`broadcast` 投递给除发送者外的全部成员；每个收件人有独立递增的 `seq` 与独立信箱目录。
- `pause` 取消活动尝试（attempt 记 `interrupted`）、任务回退、成员全部 `suspended`；`resume` 回到 `active`、成员 `idle`；`archive` 为终态，成员 `stopped`，之后不再接受写操作（仍可读）。
- 团队 `paused` 时 `resumeMember` → 409 `NXC-TEAM-INVALID_STATE`。
- worker 由 `TeamWorker` 驱动（`createApp` 的 `teams.startWorker` 默认开，250ms 一轮）：收件箱投递 → 成员轮次 → 自动回复（`auto_reply` 的 dm 发给发送者/lead，防环：不回复 `auto_reply` 消息）。
- 重试：`max_attempts` 默认 3；退避 `backoffBaseMs` 默认 1000 指数递增，封顶 `backoffMaxMs` 默认 60000；不可重试错误码直接失败。
- 超时：无输出 120s（`noOutputTimeoutMs`）、单次最大 1800s（`maxAttemptMs`），超时记 `NXC-TEAM-TIMEOUT`。
- 重启恢复：attempt `interrupted` → 任务可重试；`unknown` → 任务转 `review`，不自动重试。

## v1 追加：M4 跨 harness 派单 / 能力画像 / 预算 / 写入隔离（向后兼容，2026-12-18）

`API_VERSION` 仍为 `1.0.0`。本节只做**追加**：新增端点、追加错误码与团队事件类型，并在 `teamTaskSchema` 上追加**可选**字段 `auto_dispatch?: boolean` 与 `dispatch?: DispatchRecord | null`（创建/修改任务时 `auto_dispatch` 可选）。不改动已有端点、字段、事件或错误码语义，旧客户端不受影响。全部走现有 `/api/` Bearer 鉴权，错误由统一错误信封返回。规格见 `docs/M4_SPEC.md`，默认值决策见 `docs/PRODUCT_DECISIONS.md` D-038。

### 新增错误码（新增 AREA：PROFILE / DISPATCH / BUDGET / ISOLATION）

| 错误码 | HTTP | 含义 |
| --- | --- | --- |
| `NXC-PROFILE-NOT_FOUND` | 404 | 能力画像不存在 |
| `NXC-PROFILE-INVALID` | 400 | 画像请求不合法（字段越界、至少一个字段缺失等） |
| `NXC-DISPATCH-NO_CANDIDATE` | 409 | 没有可用候选，无法自动派单 |
| `NXC-DISPATCH-INVALID_STATE` | 409 | 任务当前状态不允许重派/交接 |
| `NXC-BUDGET-EXCEEDED` | 409 | 团队预算不足，预留被拒绝 |
| `NXC-BUDGET-INVALID` | 400 | 预算参数不合法 |
| `NXC-ISOLATION-UNAVAILABLE` | 409 | 隔离不可用（例如工作区不是 Git 仓库却要求 worktree） |
| `NXC-ISOLATION-CONFLICT` | 409 | 合并冲突，或回滚时主工作区文件已被改动 |
| `NXC-ISOLATION-INVALID_STATE` | 409 | 隔离记录当前状态不允许该操作 |
| `NXC-ISOLATION-FAILED` | 502 | 隔离准备/合并过程失败（git 或文件操作出错） |

`ERROR_AREAS` 现包含 `PROFILE`、`DISPATCH`、`BUDGET`、`ISOLATION` 四个新分区。团队/成员/任务不存在仍用 `NXC-TEAM-NOT_FOUND` / `NXC-TEAM-MEMBER_NOT_FOUND` / `NXC-TEAM-TASK_NOT_FOUND`（404）。

### 端点（14 个）

| 方法 | 路径 | 请求 | 响应 |
| --- | --- | --- | --- |
| GET | `/api/v1/profiles` | query：`harness_id?`、`include_observed?`（仅 `0`/`false` 时不返回实测） | `{ profiles: CapabilityProfile[] }` |
| POST | `/api/v1/profiles` | `createProfileBodySchema` | 201 `{ profile }` |
| PATCH | `/api/v1/profiles/:id` | `patchProfileBodySchema`（至少一个字段） | `{ profile }` |
| POST | `/api/v1/profiles/:id/reset` | — | `{ profile }`（主观画像回到 seed/default） |
| POST | `/api/v1/dispatch/recommend` | `dispatchRecommendBodySchema` | `{ decision: DispatchDecision }` |
| GET | `/api/v1/teams/:id/policy` | — | `{ policy: TeamPolicy }` |
| PATCH | `/api/v1/teams/:id/policy` | `patchTeamPolicyBodySchema`（至少一个字段） | `{ policy: TeamPolicy }` |
| POST | `/api/v1/teams/:id/tasks/:tid/reassign` | `reassignTeamTaskBodySchema`（`member_id` 与 `auto=true` 二选一） | `{ task, decision }`（`decision` 可为 `null`） |
| GET | `/api/v1/teams/:id/budget` | — | `{ budget: TeamBudgetStatus }` |
| PATCH | `/api/v1/teams/:id/budget` | `patchTeamBudgetBodySchema`（至少一个字段） | `{ budget: TeamBudgetStatus }` |
| GET | `/api/v1/teams/:id/budget/reservations` | query：`status?`、`limit?`（默认 100，取 1..500；`budgetReservationsQuerySchema`） | `{ reservations: BudgetReservation[] }` |
| GET | `/api/v1/teams/:id/tasks/:tid/isolations` | — | `{ isolations: TaskIsolation[] }` |
| POST | `/api/v1/teams/:id/tasks/:tid/merge` | `mergeIsolationBodySchema`（`isolation_id` 可省略，默认最近一条） | `{ isolation, task }` |
| POST | `/api/v1/teams/:id/tasks/:tid/rollback` | `rollbackIsolationBodySchema`（`isolation_id` 可省略，默认最近 merged） | `{ isolation, rolled_back_files }` |

### 字段

- `CapabilityProfile`：`id`、`key`、`harness_id`、`harness_slot`、`harness_profile`、`provider`、`model`、`effort`、`label`、`subjective`、`observed`、`source`（`seed | default | user`）、`user_overridden`、`created_at`、`updated_at`。
  - combo key 规则：`harness=<id>|slot=<值>|profile=<值>|provider=<值>|model=<值>|effort=<值>`，空值归一化为空串。
  - 主观 `subjective`：`ratings{quality, speed, cost}`（整数 1..5，**cost 越高越省**）、`strengths`、`weaknesses`、`best_for`（各最多 20 项、每项 1–120 字符）、`notes`（≤4000 字符）、`flagship`。
  - 实测 `observed`（程序维护，用户不可直接改）：`sample_count`、`success_count`、`failure_count`、`avg_tokens`、`p90_tokens`、`avg_duration_ms`、`avg_tool_calls`、`retries`、`last_used_at`、`versions`、`updated_at`。
- `DispatchDecision`：`team_id`、`task_id`、`strategy`、`task_kind`、`decided_at`、`locked_member_id`、`recommended_member_id`、`candidates`、`excluded`、`budget`（纯计算，不落库）。
- `DispatchCandidate`：`member_id`、`name`、`role`、`harness_id`、`harness_slot`、`harness_profile`、`model`、`effort`、`permission_mode`、`profile_key`、`score`、`feasible`、`reasons`、`blockers`、`estimated{unknown_usage, avg_tokens, reserved_tokens}`；可行与排除同构。
- `DispatchRecord`（落到任务上）：`strategy`、`decided_at`、`member_id`、`score`、`reason_summary`、`blockers`。
- `TeamPolicy`：`team_id`、`strategy`、`weights`（可 `null`，三项和必须 > 0）、`default_auto_dispatch`、`isolation_mode`、`auto_merge`、`updated_at`。
- `TeamBudgetStatus`：`team_id`、`hard_cap_tokens`、`soft_cap_tokens`、`unknown_reserve_tokens`、`used_tokens`、`reserved_tokens`、`available_tokens`、`soft_limit_reached`、`hard_limit_reached`、`members`（`member_id`、`hard_cap_tokens`、`used_tokens`、`reserved_tokens`）、`updated_at`。
- `BudgetReservation`：`id`、`team_id`、`member_id`、`task_id`、`attempt_id`、`turn_id`、`reserved_tokens`、`settled_tokens`、`status`（`reserved | settled | released`）、`created_at`、`updated_at`。
- `TaskIsolation`：`id`、`team_id`、`task_id`、`attempt_id`、`member_id`、`mode`、`main_workspace`、`isolated_workspace`、`branch`、`base_ref`、`commit_sha`、`status`、`conflict_files`、`merge_error`、`created_at`、`updated_at`。
  - 策略模式（`TeamPolicy.isolation_mode`）：`auto | worktree | copy | write-lock | shared`；记录模式 `mode` 只取 `worktree | copy | write-lock | shared`。
  - 状态：`prepared | active | merged | conflict | discarded | failed`。

### 团队事件类型追加（9 个）

`dispatch.assigned`、`dispatch.blocked`、`dispatch.reassigned`、`team.budget`、`isolation.created`、`isolation.updated`、`isolation.merged`、`isolation.conflict`、`isolation.rolled_back`。

WS 仍是 `{"type":"team.event","event":TeamEvent}`，实时广播，**不写入**会话 `events` 表，不影响 `seq`/`sentUpTo`/`ready`。

### 默认值与语义要点

派单：

- 策略 `balanced`（默认，权重 quality 0.4 / cost 0.3 / speed 0.3）、`quality`（0.7 / 0.1 / 0.2）、`budget`（0.2 / 0.6 / 0.2）、`reserve_flagship`（0.4 / 0.3 / 0.3）、`manual`（0.4 / 0.3 / 0.3）；`TeamPolicy.weights` 可覆盖。
- 约束筛选：成员 `idle`、harness `ready`、预算足够、任务未锁定、`exclude_member_ids` 之外、`manual` 策略不自动推荐；不满足者进入 `excluded` 并带 `blockers`（如 `member_unavailable`、`harness_not_ready`、`budget_exceeded`、`excluded`、`manual`、`task_locked`）。
- 评分：`score = w.quality×quality/5 + w.cost×cost/5 + w.speed×speed/5`；任务类型命中 `best_for` 再 +0.1（只加一次）；`reserve_flagship` 策略下 `flagship` 组合 −0.5；保留 4 位小数。排序：可行在前 → `score` 降序 → 预留 token 升序 → `member_id` 字典序升序。`reasons` 给出加权得分与加减分理由。
- 预留估计：无观测样本（`sample_count = 0` 或 `avg_tokens = null`）用 `unknown_reserve_tokens`（默认 10,000,000），`unknown_usage = true`；有观测用 `max(1, ceil(avg_tokens × 1.5))`。

任务自动派单与重派：

- 任务 `auto_dispatch` 未指定时继承团队策略 `default_auto_dispatch`（默认 `false`）。
- worker 对 `ready + assignee=null + auto_dispatch=true` 的任务自动派单；无可行候选时写 blocker，并且仅在 blocker 发生变化时发 `dispatch.blocked`。
- 重派仅允许 `ready | blocked | failed | review`；`failed` / `review` 会先按依赖推导回 `ready` 或 `blocked`。
- 运行中的任务改为换人时，走独立会话显式交接（重试提示词带上次尝试摘要）。

预算：

- 默认团队硬上限 `400,000,000` token、软提醒 80%（`320,000,000`）、`unknown_reserve_tokens = 10,000,000`；`hard_cap_tokens: null` 表示取消上限。
- `reserveForAttempt` 在事务内原子预留，重复预留不会超发。
- 软上限：发 `team.budget`（`reason: soft_limit`），同一状态不重复发。
- 硬上限：任务不启动、写 `budget_exceeded` blocker、发 `team.budget`（`reason: hard_limit`）并暂停团队；追加预算后用 `POST /api/v1/teams/:id/resume` 继续。
- 结算：有 usage 时按 `total_tokens` 结算，缺失时按预留额保守结算；未启动的轮次 `release` 不计入已用；消息轮次按 usage 记账；`recoverAll` 负责恢复与清理。

隔离：

- `auto`：Git 根用 `worktree`，非 Git 用 `copy`；`copy` 体积超 20000 文件或 512MB 时回退 `write-lock`（显式指定 `copy` 且超限则失败）。
- `writable_scope: []`（只读任务）用 `shared`；`write-lock` 为团队级互斥，已有 active 写锁时拒绝。
- `worktree`：任务成功后在隔离分支提交，团队策略 `auto_merge` 为真时 `merge --no-ff`；冲突则 `merge --abort`、记录 `conflict_files`、任务转 `review`、发 `isolation.conflict`。
- `copy`：按 `base_manifest`（隔离目录的哈希清单）检测主工作区冲突，无冲突则写回变更、删除被删文件。
- 合并前写检查点；`rollback` 仅当主工作区当前文件与合并后哈希一致才恢复，否则 409 `NXC-ISOLATION-CONFLICT`。
- 不执行 `git push`、不执行 `reset --hard`；失败丢弃时保留隔离目录供排查。

### 示例

```json
POST /api/v1/dispatch/recommend
{ "team_id": "team_…", "task_id": "tsk_…", "task_kind": "refactor" }

200
{ "decision": { "team_id": "team_…", "task_id": "tsk_…", "strategy": "balanced",
  "recommended_member_id": "mem_…", "locked_member_id": null,
  "candidates": [ { "member_id": "mem_…", "name": "甲", "score": 0.62, "feasible": true,
      "reasons": ["策略 balanced：加权得分 0.52（…）", "任务类型命中 best_for「refactor」"],
      "blockers": [], "estimated": { "unknown_usage": true, "avg_tokens": null, "reserved_tokens": 10000000 } } ],
  "excluded": [ { "member_id": "mem_…", "feasible": false,
      "blockers": [ { "code": "harness_not_ready", "message": "…" } ] } ],
  "budget": { "hard_cap_tokens": 400000000, "soft_cap_tokens": 320000000,
      "used_tokens": 1200, "reserved_tokens": 10000000, "available_tokens": 389998800,
      "would_reserve_tokens": 10000000, "allowed": true, "reason": null } } }
```

```json
GET /api/v1/teams/<team_id>/budget

200
{ "budget": { "team_id": "team_…", "hard_cap_tokens": 400000000, "soft_cap_tokens": 320000000,
    "unknown_reserve_tokens": 10000000, "used_tokens": 1200, "reserved_tokens": 10000000,
    "available_tokens": 389998800, "soft_limit_reached": false, "hard_limit_reached": false,
    "members": [ { "member_id": "mem_…", "hard_cap_tokens": null, "used_tokens": 1200, "reserved_tokens": 10000000 } ],
    "updated_at": "…" } }
```

```json
GET /api/v1/teams/<team_id>/tasks/<task_id>/isolations

200
{ "isolations": [ { "id": "iso_…", "team_id": "team_…", "task_id": "tsk_…",
    "attempt_id": "att_…", "member_id": "mem_…", "mode": "worktree",
    "main_workspace": "C:\\work\\repo", "isolated_workspace": "C:\\work\\repo\\.nexuscore-isolation\\…",
    "branch": "nexuscore/team_1a2b/tsk_3c4d-a1-iso_5e6f", "base_ref": "…", "commit_sha": "…",
    "status": "merged", "conflict_files": [], "merge_error": null,
    "created_at": "…", "updated_at": "…" } ] }
```

## v1 追加：CT 契约与 Runtime 信息（CT0）

`API_VERSION` 仍为 `1.0.0`，`ADAPTER_PROTOCOL_VERSION` 仍为 `1`。本节只做**向后兼容追加**：新增契约模块（`packages/contracts/src/ct/`）、追加错误码分区与错误码、追加一个可选会话字段、追加一个只读端点 `GET /api/v1/runtime`。不改任何既有端点、字段、事件或错误码语义，旧客户端不受影响。使命（Mission）相关的 HTTP 路由与运行服务**不在本阶段**，留 CT1–CT5。规格见 `docs/CT0_SPEC.md`。

### 新增契约模块（`packages/contracts/src/ct/`，值与类型均由 `src/index.ts` 导出）

| 模块文件 | 主要导出（常量 / schema / 类型） | 用途 |
| --- | --- | --- |
| `ct/presets.ts` | `DECISION_AUTHORITY_PRESETS`（4 档决策权预设）、`BEHAVIOR_TENDENCIES`、`RESOURCE_STRATEGIES`、`POLICY_ACTION_CATEGORIES`（20 个动作类别）、`POLICY_RISK_LEVELS`、`POLICY_DECISIONS`、`HARD_DENY_RULES`（9 条程序化硬拒绝规则）、`ALWAYS_APPROVAL_ACTIONS`、`POLICY_ACTION_RISK`（类别 → 风险等级）、`DEFAULT_POLICY_MATRIX`（预设 × 类别的默认策略矩阵） | 权限/预算边界的常量与默认策略来源（T06） |
| `ct/mission.ts` | `MISSION_STATUSES`、`missionContractSchema`、`missionSchema`、`missionRevisionSchema`、`missionMetricSchema`、`missionResourceRefSchema`、`missionCompletionPolicySchema`、`createMissionBodySchema`、`patchMissionContractBodySchema` | 使命契约、指标、资源引用与版本修订 |
| `ct/agent.ts` | `AGENT_ROLES`、`AGENT_STATUSES`、`AGENT_MEMORY_SCOPES`、`agentSchema`、`agentBindingSchema`、`createAgentBodySchema` | 使命内 Agent 及其执行器绑定 |
| `ct/cycle.ts` | `CYCLE_STATUSES`、`TRIGGER_KINDS`、`WAKE_POLICY_MODES`、`wakePolicySchema`、`missionCycleSchema`、`scheduleSchema`、`triggerEventSchema` | 思考周期、唤醒策略、调度与触发事件 |
| `ct/policy.ts` | `policyConfigSchema`、`policyRevisionSchema`、`policyEvaluationRequestSchema`、`policyVerdictSchema` | 策略配置版本与判定请求/结论结构 |
| `ct/decision.ts` | `DECISION_KINDS`、`DECISION_STATUSES`、`DECISION_RESPONSES`、`DECISION_REVERSIBILITIES`、`decisionSchema`、`decisionOptionSchema`、`decisionResponseSchema`、`decisionRespondBodySchema` | 审批/决策请求与回复 |
| `ct/mission-budget.ts` | `RESOURCE_METRICS`、`RESOURCE_POOL_SCOPES`、`RESOURCE_POOL_PERIODS`、`MISSION_USAGE_KINDS`、`USAGE_SOURCES`、`USAGE_RESERVATION_STATUSES`、`resourcePoolSchema`、`budgetPeriodSchema`、`missionUsageLedgerEntrySchema`、`missionBudgetSummarySchema` | 使命级预算池、周期与用量台账（与既有 `budget.ts` 不冲突） |
| `ct/memory.ts` | `MEMORY_LAYERS`、`MEMORY_PRIVACY_LEVELS`、`MEMORY_VALIDATION_STATUSES`、`MEMORY_ENTRY_STATUSES`、`MEMORY_SOURCE_KINDS`、`memoryEntrySchema`、`memorySourceSchema`、`createMemoryEntryBodySchema` | 分层记忆条目与来源 |
| `ct/review.ts` | `REVIEW_RUN_STATUSES`、`REVIEW_SEVERITIES`、`FINDING_DISPOSITIONS`、`reviewIsolationSchema`、`reviewRunSchema`、`reviewFindingSchema` | Fresh-Eyes 审查运行、隔离声明与发现项（T09） |
| `ct/mission-events.ts` | `MISSION_EVENT_TYPES`（30 个事件类型）、`MISSION_EVENT_VISIBILITIES`、`missionEventSchema` | 使命事件流结构（`mission.event` 的 WS 接入留 CT1） |
| `ct/runtime.ts` | `runtimeInfoSchema`、`runtimeServerFileSchema` | `GET /api/v1/runtime` 响应与本地 `runtime/server.json` 结构 |

策略矩阵说明：没有任何动作类别默认 `deny`，但 9 条 `HARD_DENY_RULES` 与显式 `overrides` 可产生 deny；`ALWAYS_APPROVAL_ACTIONS`（`system_source_change`、`credential_access`、`contract_change`、`budget_increase_request`）在**任何预设下都必须审批**，`policyConfigSchema` 校验保证它们**不能**被 `overrides` 设为 `allow`。

### 新增错误码（新增 AREA：MISSION / CYCLE / SCHEDULE / POLICY / DECISION / MEMORY / REVIEW / RUNTIME，共 21 个）

`ERROR_AREAS` 追加上述 8 个分区；`ERROR_CODES` 与 `ERROR_HTTP_STATUS` 追加：

| ERROR_CODES 键 | 错误码 | HTTP | 含义 |
| --- | --- | --- | --- |
| `MISSION_NOT_FOUND` | `NXC-MISSION-NOT_FOUND` | 404 | 使命不存在 |
| `MISSION_INVALID_STATE` | `NXC-MISSION-INVALID_STATE` | 409 | 使命当前状态不允许该操作 |
| `MISSION_VERSION_CONFLICT` | `NXC-MISSION-VERSION_CONFLICT` | 409 | 契约修订并发冲突（`base_version` 过期） |
| `MISSION_INVALID_CONTRACT` | `NXC-MISSION-INVALID_CONTRACT` | 400 | 使命契约不合法 |
| `CYCLE_NOT_FOUND` | `NXC-CYCLE-NOT_FOUND` | 404 | 周期不存在 |
| `CYCLE_LEASE_CONFLICT` | `NXC-CYCLE-LEASE_CONFLICT` | 409 | 周期租约被占用 |
| `CYCLE_INVALID_STATE` | `NXC-CYCLE-INVALID_STATE` | 409 | 周期当前状态不允许该操作 |
| `SCHEDULE_NOT_FOUND` | `NXC-SCHEDULE-NOT_FOUND` | 404 | 调度不存在 |
| `SCHEDULE_INVALID` | `NXC-SCHEDULE-INVALID` | 400 | 调度参数不合法 |
| `POLICY_DENIED` | `NXC-POLICY-DENIED` | 403 | 策略判定为拒绝 |
| `POLICY_APPROVAL_REQUIRED` | `NXC-POLICY-APPROVAL_REQUIRED` | 409 | 动作需要审批，未获批前不得执行 |
| `POLICY_INVALID` | `NXC-POLICY-INVALID` | 400 | 策略配置不合法 |
| `DECISION_NOT_FOUND` | `NXC-DECISION-NOT_FOUND` | 404 | 决策请求不存在 |
| `DECISION_INVALID_STATE` | `NXC-DECISION-INVALID_STATE` | 409 | 决策当前状态不允许该操作 |
| `DECISION_EXPIRED` | `NXC-DECISION-EXPIRED` | 409 | 决策已过期 |
| `MEMORY_NOT_FOUND` | `NXC-MEMORY-NOT_FOUND` | 404 | 记忆条目不存在 |
| `MEMORY_INVALID` | `NXC-MEMORY-INVALID` | 400 | 记忆请求不合法 |
| `REVIEW_NOT_FOUND` | `NXC-REVIEW-NOT_FOUND` | 404 | 审查运行不存在 |
| `REVIEW_INVALID_STATE` | `NXC-REVIEW-INVALID_STATE` | 409 | 审查当前状态不允许该操作 |
| `RUNTIME_CONFIG_INVALID` | `NXC-RUNTIME-CONFIG_INVALID` | 400 | Runtime 配置非法（经 HTTP 暴露时；启动期非法配置直接抛错退出） |
| `RUNTIME_NOT_ALLOWED` | `NXC-RUNTIME-NOT_ALLOWED` | 403 | Runtime 行为不被允许（如非回环绑定却未显式提供 token） |

### 会话可见性追加（T01）

- `sessionViewSchema` 追加**可选**字段 `mission_id: string | null`。服务端视图（`runtime.listSessions()` / `listAllSessions()` / `getSession()`）**总是返回**该字段，普通会话为 `null`。
- `createSessionBodySchema` 与 `patchSessionBodySchema` **不接受** `mission_id`：公开 HTTP 接口不能设置使命归属，只能由服务端按使命上下文写入。
- `GET /api/v1/sessions` 默认只返回 `mission_id IS NULL` 的普通会话（使命内部会话不出现在普通列表）。
- `GET /api/v1/sessions?include_mission=1`（或 `true`）返回全部会话，含使命内部会话；仍要求 `/api/` 的 Bearer 鉴权（仅供内部/调试用途）。
- `GET /api/v1/sessions/:id` 按 id 仍可取到使命内部会话（使命级鉴权与路由在 CT1 实现）。

```json
GET /api/v1/sessions

200
{ "sessions": [ { "id": "ses_…", "harness_id": "mock", "title": "普通会话",
    "created_at": "…", "updated_at": "…", "last_seq": 12, "mission_id": null } ] }
```

### `GET /api/v1/runtime`（新增，Bearer；无 token 或 token 错 → 401）

返回 `runtimeInfoSchema`（strict）：

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `name` | `"nexuscore-runtime"` | 固定值，标识独立 Runtime 服务 |
| `server_version` | string | 服务版本（`SERVER_VERSION`） |
| `api_version` | string | 契约版本，恒为 `1.0.0` |
| `adapter_protocol_version` | int | 适配器协议版本，恒为 `1` |
| `pid` | int | 当前进程 PID |
| `host` | string | 实际绑定地址（来自 `NEXUSCORE_HOST`） |
| `port` | int | **实际监听端口**（`NEXUSCORE_PORT=0` 时为系统分配到的真实端口） |
| `started_at` | string | 本轮进程启动时间（ISO 8601） |
| `ws_path` | `"/ws"` | WebSocket 路径 |

```json
GET /api/v1/runtime

200
{ "name": "nexuscore-runtime", "server_version": "0.1.0", "api_version": "1.0.0",
  "adapter_protocol_version": 1, "pid": 12345, "host": "127.0.0.1", "port": 43110,
  "started_at": "2026-12-19T03:00:00.000Z", "ws_path": "/ws" }
```

`GET /api/v1/health` 保持既有字段不变。

### Runtime 配置与本地发现文件

环境变量：

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `NEXUSCORE_HOST` | `127.0.0.1` | 监听地址；可显式绑定 `0.0.0.0` 或指定网卡 IP。**远程已禁用（C1）：绑定非回环地址一律拒绝启动，给了 token 也一样**，见文末 C9/C1 追加节；含空白、`/` 或 `://` 的值视为非法 |
| `NEXUSCORE_PORT` | `43110` | 监听端口；`0` 表示由系统分配 |
| `NEXUSCORE_DATA_DIR` | `~/.nexuscore` | 数据库与 `runtime/server.json` 的位置 |
| `NEXUSCORE_AUTH_TOKEN` | 每次启动随机生成 | 固定 token；未设置时随机生成 32 字节 hex，只写 `runtime/server.json` |
| `NEXUSCORE_LOG` | 关 | 设为 `1` 才打印请求日志 |

`<dataDir>/runtime/server.json`（`runtimeServerFileSchema`，strict，写入权限 0600）：

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `host` | string | 实际绑定地址 |
| `port` | int | 实际监听端口 |
| `token` | string | 本轮 Bearer token |
| `pid` | int | 进程 PID |
| `started_at` | string | 本轮启动时间（与 `GET /api/v1/runtime` 的 `started_at` 同一个值） |
| `api_version` | string | `1.0.0` |
| `server_version` | string | 服务版本 |

该文件含 token，属**本地敏感文件**：内容不得进日志、事件或任何 HTTP/WS 响应。旧文件缺 `host` / `server_version` 时，读取方按 `127.0.0.1` / 未知兼容。

### 未包含 / 后续

使命 HTTP 路由、调度器、策略引擎、预算引擎、记忆检索与审查服务、使命 UI，以及 WS `mission.event` 消息均**不在 CT0**，留 CT1–CT5；本阶段不改 `WsServerMessage`，不改任何适配器代码。

## v1 追加：CT1 使命生命周期与调度（Mission Lifecycle）

> 规格：`docs/CT1_SPEC.md` v1.0；实现：`packages/contracts/src/ct/{mission-api,cycle,mission-events}.ts`、`packages/contracts/src/events.ts`、`apps/server/src/missions/{service,worker}.ts`、`apps/server/src/{routes,http,app}.ts`。本节字段、默认值、状态码与错误码均按已验收源码核对。

### 1. 兼容声明

- `API_VERSION = "1.0.0"`、`ADAPTER_PROTOCOL_VERSION = 1` **不变**；既有会话/团队/M4 端点与语义不变。
- 追加（全部向后兼容）：
  - `ct/cycle.ts` 的 `wakePolicySchema` 新增**可选**字段 `interval_seconds: number | null`（正整数或 `null`，默认 `null`；省略即 `null`，输出总含该字段；`0`/负数/小数被拒绝）。
  - `ct/mission-events.ts` 的 `MISSION_EVENT_TYPES` 追加 `"cycle.cancelled"`，共 **31** 个。
  - 新模块 `ct/mission-api.ts`（strict，由 `index.ts` 导出）：`missionActionBodySchema`、`wakeMissionBodySchema`、`missionDetailSchema`、`missionListQuerySchema`、`missionEventsQuerySchema`、`missionEventsPageSchema`、`wakeMissionResponseSchema` 及同名类型 `MissionActionBody / WakeMissionBody / MissionDetail / MissionListQuery / MissionEventsQuery / MissionEventsPage / WakeMissionResponse`。
  - `events.ts` 的 `WsServerMessage` 追加 `| { type: "mission.event"; event: MissionEvent }`。
- **不新增数据库迁移**：沿用 CT0 迁移 v5 的 22 张 CT 表与 Store CRUD。

### 2. 使命端点（9 个）

全部以 `/api/v1` 为前缀、全部走既有 `/api/` Bearer `onRequest` 钩子（缺 token 或 token 不符 → **401** `NXC-AUTH-UNAUTHORIZED`）。

| # | 方法与路径 | 请求体 / 查询 | 成功响应 |
| --- | --- | --- | --- |
| 1 | `POST /api/v1/missions` | body `createMissionBodySchema`（= `missionContractSchema`，strict） | **201** `missionDetailSchema` |
| 2 | `GET /api/v1/missions` | query `status?`（`MISSION_STATUSES` 枚举）、`limit?`（1..200，默认 50） | **200** `{ missions: Mission[] }` |
| 3 | `GET /api/v1/missions/:id` | — | **200** `missionDetailSchema` |
| 4 | `PATCH /api/v1/missions/:id/contract` | body `patchMissionContractBodySchema` | **200** `missionDetailSchema` |
| 5 | `POST /api/v1/missions/:id/start` | body 可选 `missionActionBodySchema`（无 body 视为 `{}`） | **200** `missionDetailSchema` |
| 6 | `POST /api/v1/missions/:id/wake` | body 可选 `wakeMissionBodySchema` | **202** `wakeMissionResponseSchema` = `{ mission, trigger }` |
| 7 | `POST /api/v1/missions/:id/pause` | body 可选 `missionActionBodySchema` | **200** `missionDetailSchema` |
| 8 | `POST /api/v1/missions/:id/resume` | body 可选 `missionActionBodySchema` | **200** `missionDetailSchema` |
| 9 | `POST /api/v1/missions/:id/stop` | body 可选 `missionActionBodySchema` | **200** `missionDetailSchema` |

另有事件分页端点 `GET /api/v1/missions/:id/events`（query `after_seq?` 默认 0、`limit?` 1..500 默认 100）→ **200** `missionEventsPageSchema` = `{ events, last_seq, head_seq, has_more }`。

说明：

- 列表按 `updated_at DESC`（Store `listMissions` 顺序）返回并截断到 `limit`；不传 `status` = 全部状态。
- 查询串解析：路由只取已知字段（`status` / `limit`、`after_seq` / `limit`），**其它未知 query 参数被忽略**；已知字段非法（如 `limit=0`、`limit=9999`、`after_seq=-1`、`status=unknown`）→ 400 `NXC-VALIDATION-INVALID_REQUEST`。
- 请求体非法（未知键、缺必填、类型不符）→ 400 `NXC-VALIDATION-INVALID_REQUEST`（`parseBody`）。
- `missionDetailSchema` = `{ mission, agents, schedules, active_cycle, latest_cycle }`：`agents` 为该使命全部 agent（创建时必有一条 `role:"lead"`、`name:"主 Agent"`、`status:"active"`、`memory_scope:"mission"` 的 lead agent，`mission.lead_agent_id` 指向它）；`schedules` 为该使命全部 schedule；`active_cycle` = 最近一个 `status === "running"` 的周期（无则 `null`）；`latest_cycle` = 最近创建的周期（无则 `null`）。
- `missionActionBodySchema` = `{ reason?: string(1..500) }`（strict）；`wakeMissionBodySchema` = `{ reason?: string(1..500), client_request_id?: string(1..120) }`（strict）。
- 创建（201）副作用：使命 `status:"draft"`、`current_version:1`、`owner_id:"owner"`；插入 `mission_revisions`（`version:1`、`change_summary:"初始契约"`、`approved_by:null`）；插入 `policy_revisions`（`version:1`、`config = { decision_authority, behavior_tendency, resource_strategy, overrides:{} }`、`created_by:"user"`）；插入 lead agent；emit `mission.created`。

```json
POST /api/v1/missions
{ "title": "把周报自动化", "purpose": "减少手工汇总", "objective": "每周一自动产出周报",
  "deadline": null, "review_interval": null,
  "completion_policy": { "on_target": "maintain", "on_behind": "replan", "on_deadline": "report" },
  "decision_authority": "balanced", "behavior_tendency": "balanced", "resource_strategy": "balanced",
  "wake_policy": { "mode": "interval", "interval_seconds": 3600 } }

201
{ "mission": { "id": "m1", "owner_id": "owner", "title": "把周报自动化", "status": "draft",
    "current_version": 1, "contract": { "...": "同请求体，wake_policy.interval_seconds=3600" },
    "lead_agent_id": "a1", "team_id": null, "next_wake_at": null,
    "created_at": "2026-12-19T00:00:00.000Z", "updated_at": "2026-12-19T00:00:00.000Z", "archived_at": null },
  "agents": [ { "id": "a1", "mission_id": "m1", "role": "lead", "name": "主 Agent", "status": "active",
      "behavior_tendency": "balanced", "memory_scope": "mission", "current_binding_id": null,
      "created_at": "…", "updated_at": "…" } ],
  "schedules": [], "active_cycle": null, "latest_cycle": null }
```

```json
GET /api/v1/missions?status=ready&limit=20
200
{ "missions": [ { "id": "m1", "status": "ready", "current_version": 1, "next_wake_at": null, "…": "…" } ] }
```

```json
PATCH /api/v1/missions/m1/contract
{ "base_version": 1, "contract": { "…": "完整契约" }, "change_summary": "改为每小时唤醒", "approved_by": null }

200  { "mission": { "current_version": 2, "…": "…" }, "agents": [ ], "schedules": [ ],
       "active_cycle": null, "latest_cycle": null }
```

```json
POST /api/v1/missions/m1/wake
{ "reason": "手动触发一次", "client_request_id": "req-001" }

202
{ "mission": { "id": "m1", "status": "ready", "…": "…" },
  "trigger": { "id": "t1", "mission_id": "m1", "kind": "manual", "source": "api.wake",
    "dedupe_key": "api:req-001", "payload": { "reason": "手动触发一次" }, "status": "pending",
    "cycle_id": null, "received_at": "…", "processed_at": null } }
```

```json
GET /api/v1/missions/m1/events?after_seq=0&limit=100
200
{ "events": [ { "id": "e1", "mission_id": "m1", "seq": 1, "cycle_id": null, "task_id": null,
    "agent_id": null, "type": "mission.created", "data": { "mission": { } }, "dedupe_key": null,
    "schema_version": 1, "visibility": "mission", "created_at": "…" } ],
  "last_seq": 1, "head_seq": 1, "has_more": false }
```

`last_seq` = 本页最后一条事件的 `seq`（本页为空时回退为 `after_seq`）；`head_seq` = 该使命当前最大 `seq`；`has_more` = 是否还有更晚的事件。事件按 `seq` 升序。

错误（全部经 `HttpError` + `ERROR_HTTP_STATUS` 映射）：

| 错误码 | HTTP | 触发 |
| --- | --- | --- |
| `NXC-AUTH-UNAUTHORIZED` | 401 | 缺 `Authorization: Bearer <token>` 或 token 不符 |
| `NXC-VALIDATION-INVALID_REQUEST` | 400 | 请求体或 query 不合法（未知键、越界、枚举不符） |
| `NXC-MISSION-INVALID-CONTRACT` | 400 | 非法契约（契约层错误码；请求体非法在路由层即以 400 `NXC-VALIDATION-INVALID_REQUEST` 返回） |
| `NXC-MISSION-NOT_FOUND` | 404 | 使命 id 不存在（含 `GET /events`） |
| `NXC-MISSION-INVALID_STATE` | 409 | 当前状态不允许该动作（含对 `archived` 的任何动作） |
| `NXC-MISSION-VERSION-CONFLICT` | 409 | `PATCH /contract` 的 `base_version` ≠ 当前 `current_version` |

### 3. 状态机（`MissionService` 唯一入口，程序强制）

`MISSION_STATUSES`：`draft, ready, running, sleeping, waiting_approval, budget_blocked, recovering, paused, completed, archived`。

| 当前状态 | 动作 | 允许 | 结果 |
| --- | --- | --- | --- |
| `draft` | `PATCH /contract` | ✅ | 保持 `draft`，`current_version+1`，追加 `mission_revisions`（预设三件套任一变化时追加 `policy_revisions` + emit `policy.updated`） |
| `draft` | `start` | ✅ | → `ready`；插入 pending trigger（`kind:"manual"`、`source:"mission.start"`、dedupe `start:<id>:v<current_version>`）；`wake_policy.mode ≠ manual_only` 且无 active wake schedule 时建一条（`next_wake_at:null`）；emit `mission.started` |
| `draft` | `wake` / `pause` / `resume` | ❌ | 409 `NXC-MISSION-INVALID_STATE` |
| `ready` | `PATCH /contract` | ✅ | 同 `draft` |
| `ready` | `start` | ❌ | 409（重复 start 不幂等，直接 409） |
| `ready` | `wake` | ✅ | 202；建/去重 manual trigger，状态不变 |
| `ready` | `pause` | ✅ | → `paused`，emit `mission.paused` |
| `ready` | worker 运行周期 | ✅ | → `running` |
| `sleeping` | `PATCH /contract` | ✅ | 同 `draft`（下一次周期按新契约计算） |
| `sleeping` | `wake` | ✅ | 202 |
| `sleeping` | `pause` | ✅ | → `paused` |
| `sleeping` | worker 运行周期 | ✅ | → `running` |
| `running` | `pause` | ✅ | → `paused`；活动周期置 `cancelled`、清租约、写 `ended_at`，逐个 emit `cycle.cancelled` |
| `running` | `PATCH /contract` / `start` / `resume` / `wake` | ❌ | 409（契约变更需等周期结束或先暂停） |
| `running` | `stop` | ✅ | 活动周期 `cancelled` + `cycle.cancelled`，→ `archived` |
| `paused` | `resume` | ✅ | → `ready`，emit `mission.resumed`（不立即运行；下一次 tick 按调度规则补偿） |
| `paused` | `PATCH /contract` | ✅ | 同 `draft` |
| `paused` | `wake` / `start` / `pause` | ❌ | 409 |
| `waiting_approval` / `budget_blocked` | `pause` / `stop` | ✅ | pause → `paused`；stop → `archived`（这两个状态由 CT2 进入，CT1 只支持退出） |
| `recovering` | — | — | 内部过渡态，`recover()` 期间短暂出现，不长时间停留 |
| `completed` | `stop` | ✅ | → `archived` |
| 任意非 `archived` | `stop` | ✅ | → `archived`：取消 running 周期；取消全部 `active`/`paused` schedule；全部 `pending` trigger 置 `skipped` + emit `wake.skipped(reason:"mission_stopped")`；`next_wake_at=null`、`archived_at=now`；emit `mission.stopped` + `mission.archived` |
| `archived` | 任何动作 | ❌ | 409 `NXC-MISSION-INVALID_STATE`（只读；详情与 `GET /events` 仍可查询） |

`PATCH /contract` 允许状态：`draft` / `ready` / `sleeping` / `paused`；`pause` 允许状态：`ready` / `running` / `sleeping` / `waiting_approval` / `budget_blocked`；`wake` 允许状态：`ready` / `sleeping`；`resume` 仅 `paused`；`start` 仅 `draft`。契约 `wake_policy.mode` 变更后立即同步 wake schedule：切到 `manual_only` → 取消该使命全部 `active`/`paused` 的 wake schedule 且 `mission.next_wake_at = null`；从 `manual_only` 切出且无 active wake schedule → 插入一条 active wake schedule（`next_wake_at:null`，下次周期完成回填）。

### 4. 调度与占位周期语义（`MissionWorker`）

参数默认值：`intervalMs = 250`（tick 间隔）、`leaseMs = 300000`（周期租约 5 分钟）、`leaseOwner = pid:<pid>:<uuid>`、`defaultAgentDecidesIntervalSeconds = 3600`。`tick()` 串行防重入（`ticking` 标志），顺序为「到期 schedule → trigger」再「处理 pending trigger」；`start()` 返回停止函数，timer `unref()`。

到期 schedule（`status='active' AND next_wake_at IS NOT NULL AND next_wake_at <= now`，按 `next_wake_at ASC, id ASC`）：

- 使命不存在或处于 `archived` / `completed` → schedule 置 `cancelled`，不建 trigger。
- 使命处于 `paused` / `waiting_approval` / `budget_blocked` / `recovering` / `draft` → **不建 trigger、不推进 `next_wake_at`**（保持到期，恢复后补偿）。
- 其余可唤醒状态：dedupe 键 `schedule:<schedule_id>:<scheduled_for>`；未命中则插入 trigger（`kind:"timer"`、`source:"schedule"`、`payload = { schedule_id, scheduled_for, interval_seconds }`、`status:"pending"`）并 emit `wake.triggered(source:"schedule")`；命中则跳过（重复到期不重复触发）。
- 推进：`interval_seconds` 非空 → 从 `scheduled_for` 起按步长推进到 `> now`，`skipped = 步进次数 - 1`；`skipped > 0` 时 emit `wake.skipped`（`{ schedule_id, reason:"missed_while_paused_or_offline", skipped_count, next_wake_at }`）——即**错过的多个周期只补偿一次**；`interval_seconds` 为 `null` → schedule 置 `fired`、`next_wake_at = null`。
- 刷新 `mission.next_wake_at` = 该使命最早一条 active schedule 的 `next_wake_at`（无则 `null`）。

处理 pending trigger（逐使命，单主控周期）：

- `paused` / `draft` / `waiting_approval` / `budget_blocked` / `recovering` → 保持 pending。
- `archived` / `completed` → 全部 `skipped` + `wake.skipped(reason:"mission_terminal")`。
- `running`：活动周期租约有效 → 全部 pending `skipped` + `wake.skipped(reason:"cycle_in_progress")`；租约已过期（或 `lease_expires_at` 为空）→ 周期置 `interrupted` + `cycle.failed(reason:"lease_expired")`，使命回 `ready`，继续处理。
- `ready` / `sleeping`：取最早一条 pending，`beginCycle`（`cycle_no = max+1`、`status:"running"`、带 `lease_owner` / `lease_expires_at = now + leaseMs`，使命 → `running`，emit `cycle.started`），该 trigger 置 `processed` 并回填 `cycle_id`；运行占位周期；周期完成后该使命剩余 pending 全部 `skipped` + `wake.skipped(reason:"coalesced")`（**pending 合并，一次唤醒只跑一个周期**）。
- 出错：周期（若已建）置 `failed` + `cycle.failed(reason:"cycle_error")`，使命回 `ready`，首条 trigger `skipped`（`reason:"cycle_error"`），其余 pending 保留待下个 tick；单个使命异常不拖垮整个 tick。

占位周期（`runStubCycle`，**CT1 不调用任何模型、不创建任务**）：

1. 写检查点 `mission_checkpoints`，`state = { phase:"planned", cycle_id, cycle_no, trigger_kind, contract_version, planned_tasks:[], note:"CT1 生命周期占位执行器；策略/规划/执行将在 CT2/CT4 接入" }`，emit `cycle.checkpointed`。
2. 计算下次唤醒（`now` 为注入时钟），并 clamp 到 `now + max_next_wake_days * 86400000`：
   - `mode = "interval"`：`interval = max(wake_policy.interval_seconds ?? min_cooldown_seconds, min_cooldown_seconds, 1)` 秒；
   - `mode = "agent_decides"`：`interval = max(min_cooldown_seconds, defaultAgentDecidesIntervalSeconds = 3600)` 秒（CT4 将由 Lead 提议替代该默认）；
   - `mode = "manual_only"`：`next = null`。
3. 同步 wake schedule（**每使命最多一条 `active` 的 `kind:"wake"` schedule**）：`manual_only` → 取消全部 `active`/`paused` wake schedule；否则保留最近一条 active 并更新（无则新建），`next_wake_at = next`、`interval_seconds = interval`、`reason = "cycle_completed"`、`created_by_agent_id = lead_agent_id`。`timezone` 仅存储，不参与计算（时间均为 ISO UTC 字符串）。
4. `completeCycle`：周期 `completed`、清租约、写 `ended_at`；使命 → `sleeping`、`next_wake_at = next`；emit `cycle.completed`；`next` 非空时再 emit `wake.scheduled`（`{ mission_id, next_wake_at, reason:"cycle_completed" }`）。

暂停 / 恢复 / 停止：

- `pause` 不推进到期 schedule、pending trigger 保留；`resume` 后下一次 tick 按上面的规则补偿（只触发一次 + `wake.skipped.skipped_count`）。
- `stop` 取消全部 `active`/`paused` schedule、把 pending trigger 置 `skipped`；此后推进时钟、多次 tick 或再调 `wake`（409）都不会新增周期或 trigger，历史周期与事件仍可查询。

启动恢复 `recover()`（同步，在 `runtime` / `team` / `isolation` / `budget` 恢复之后、`missionWorker.start()` 之前调用；幂等）：

- 使命 `archived` / `completed` 且存在 running 周期 → 周期置 `interrupted` + `cycle.failed(reason:"mission_terminal")`，使命不动。
- 使命 `paused` 且存在 running 周期 → 周期置 `interrupted` + `cycle.failed(reason:"process_restart")`，使命保持 `paused`。
- 其它状态存在 running 周期 → emit `recovery.started({ mission_id, from_cycle_id })`；周期置 `interrupted`（`ended_at`、清租约、summary「进程重启中断」）+ `cycle.failed(reason:"process_restart")`；使命置 `ready`；emit `recovery.completed({ mission_id, interrupted_cycle_ids })`。
- 使命状态为 `recovering` 但无 running 周期 → emit `recovery.started` / `recovery.completed`（`from_cycle_id:null`、`interrupted_cycle_ids:[]`）并置 `ready`。
- 其它状态不变（`paused` 保持暂停、`draft` 保持草稿、`waiting_approval` / `budget_blocked` 保持）。
- `recover()` 不跑周期；恢复后首次 `tick()` 处理 pending trigger 与到期 schedule。

### 5. 事件

事件视图 `missionEventSchema`：`{ id, mission_id, seq, cycle_id, task_id, agent_id, type, data, dedupe_key, schema_version:1, visibility, created_at }`；`seq` 按使命单调递增（`head_seq + 1`），`visibility` 默认 `"mission"`；带 `dedupeKey` 的事件命中既有记录时返回既有事件，不重复写、不重复广播。

CT1 实际写入的事件类型与 `data` 形状：

| type | data |
| --- | --- |
| `mission.created` | `{ mission }` |
| `mission.started` | `{ mission }` |
| `mission.contract_updated` | `{ mission, revision }` |
| `mission.paused` | `{ mission, reason }` |
| `mission.resumed` | `{ mission, reason }` |
| `mission.stopped` | `{ mission }` |
| `mission.archived` | `{ mission }` |
| `cycle.started` | `{ cycle }` |
| `cycle.checkpointed` | `{ cycle, checkpoint }`（事件 `cycle_id` 指向该周期） |
| `cycle.completed` | `{ cycle, summary }` |
| `cycle.cancelled` | `{ cycle, reason }`（pause / stop 取消活动周期） |
| `cycle.failed` | `{ cycle, reason }`（`reason`：`process_restart` / `lease_expired` / `mission_terminal` / `cycle_error`） |
| `wake.triggered` | `{ trigger, source }`（`source`：`api.wake` / `schedule`） |
| `wake.scheduled` | `{ mission_id, next_wake_at, reason:"cycle_completed" }` |
| `wake.skipped` | `{ trigger_id, reason }`（`mission_stopped` / `mission_terminal` / `cycle_in_progress` / `coalesced` / `cycle_error`）或 `{ schedule_id, reason:"missed_while_paused_or_offline", skipped_count, next_wake_at }` |
| `policy.updated` | `{ policy }` |
| `recovery.started` | `{ mission_id, from_cycle_id }` |
| `recovery.completed` | `{ mission_id, interrupted_cycle_ids }` |

`MISSION_EVENT_TYPES` 中其余类型（`mission.completed`、`task.assigned`、`review.*`、`decision.*`、`budget.*`、`memory.updated`、`schedule.created`）在 CT1 **不写入**。

查询与推送：

- 查询：`GET /api/v1/missions/:id/events?after_seq=&limit=` → `missionEventsPageSchema`（历史完整、可分页、跨重启保留）。
- 推送：WS 追加 `{"type":"mission.event","event":MissionEvent}`，由 `MissionService.subscribe` 回调向**所有 OPEN socket 实时广播**；**只做实时广播**，不写会话 `events` 表，不动会话 `seq` / `ready`（与 `team.event` 相同模式，连接关闭时取消订阅）。

### 6. 未包含 / 后续

- 策略引擎、决策中心与审批流、预算池引擎（CT2）。
- 记忆检索与审查服务（CT3）。
- Lead 动态规划、真实模型周期执行、任务创建与团队任务联动（CT4）——CT1 周期为确定性占位执行器。
- 使命 UI、通知与审批界面（CT5）；远程 TLS / 多设备（CT5/CT6）。
- 既有团队 / 会话 / M4 路由与语义不变；`WsServerMessage` 仅追加 `mission.event`。

## v1 追加：CT2 策略引擎 / 决策中心 / 使命预算（Authorization & Budget）

> 规格：`docs/CT2_SPEC.md` §1–§5（含 D-039）；实现：`apps/server/src/missions/{policy,decisions,budget}.ts`、`routes.ts`、`app.ts`、`http.ts`。本节按已验收实现逐项核对，字段 / 默认值 / 状态码 / 错误码均以源码为准。

### 1. 兼容声明

- `API_VERSION = "1.0.0"`、`ADAPTER_PROTOCOL_VERSION = 1` **不变**；既有 v1 端点、字段与错误码语义不变，本节全部为**追加**。
- 契约追加（`packages/contracts/src/ct/`）：
  - `mission-budget.ts`：`MISSION_USAGE_KINDS` 追加 `"grant"`（共 5 个：`reserve` / `settle` / `release` / `message_usage` / `grant`）；`USAGE_SOURCES` 追加 `"user_grant"`（共 4 个：`provider` / `estimate` / `unknown` / `user_grant`）；新增 `patchMissionBudgetBodySchema`（strict：`{ hard_limit_tokens?: int>=0 | null, period?: "weekly" | "mission_total" | "none" }`，`.refine` 至少一个字段；`hard_limit_tokens: null` = 取消上限；**soft 上限不单独配置，一律自动为 hard 的 80%**）、`budgetIncreaseRequestBodySchema`（strict：`{ amount_tokens: int>0, reason: string(1..1000) }`）、`missionBudgetViewSchema`（strict，见 §2.5）。
  - `policy.ts`：新增 `policyContextSchema`（strict，全可选：`self_approved` / `bypass_budget` / `disable_audit` / `block_stop` / `bypass_parent_scope` / `modify_control_plane` / `target_mission_id`）；`policyEvaluationRequestSchema` 追加可选 `actor`（`"user" | "agent" | "system"`）与可选 `context`（`policyContextSchema`）——**不带这两个字段的旧请求体仍然合法**。
  - `decision.ts`：新增 `createDecisionBodySchema`（strict，见 §2.2）与 `decisionListQuerySchema`（strict：`{ status?: DECISION_STATUSES }`，省略 = 全部）。
  - `mission-events.ts`：`MISSION_EVENT_TYPES` 追加 `"policy.denied"`（共 **32** 个）。
  - `mission-api.ts`：新增 5 个响应 schema —— `policyEvaluateResponseSchema`（`{ verdict }`）、`decisionCreateResponseSchema`（`{ decision }`）、`decisionListResponseSchema`（`{ decisions }`）、`decisionRespondResponseSchema`（`{ decision }`）、`budgetIncreaseResponseSchema`（`{ decision }`），均为 strict。
- **无新数据库迁移**：沿用 CT0 迁移 v5 的 `decisions` / `decision_responses` / `resource_pools` / `budget_periods` / `mission_usage_ledger` / `mission_events` 等表（`db.ts` 仅追加 `sumGlobalLedger()` 汇总方法，不改表结构）。

### 2. 新端点（CT2 实际注册 7 个）

全部位于 `/api/v1`、受既有 `/api/` Bearer 钩子保护；**无 token → 401 `NXC-AUTH-UNAUTHORIZED`**；请求体 / 查询参数非法 → 400 `NXC-VALIDATION-INVALID_REQUEST`；使命不存在 → 404 `NXC-MISSION-NOT_FOUND`。

| # | 方法与路径 | 请求体 / 查询 | 成功响应 |
| --- | --- | --- | --- |
| 1 | `POST /api/v1/missions/:id/policy/evaluate` | `policyEvaluationRequestSchema` | 200 `{ verdict }` |
| 2 | `POST /api/v1/missions/:id/decisions` | `createDecisionBodySchema` | 201 `{ decision }` |
| 3 | `GET /api/v1/missions/:id/decisions?status=` | `decisionListQuerySchema` | 200 `{ decisions }` |
| 4 | `POST /api/v1/missions/:id/decisions/:decisionId/respond` | `decisionRespondBodySchema` | 200 `{ decision }` |
| 5 | `GET /api/v1/missions/:id/budget` | — | 200 `missionBudgetViewSchema` |
| 6 | `PATCH /api/v1/missions/:id/budget` | `patchMissionBudgetBodySchema` | 200 `missionBudgetViewSchema` |
| 7 | `POST /api/v1/missions/:id/budget/increase` | `budgetIncreaseRequestBodySchema` | 201 `{ decision }` |

> 说明：CT2 的预留 / 结算 / 释放 / 上游额度耗尽**不是 HTTP 端点**，而是 `MissionBudgetService` 的服务方法（`reserve` / `settle` / `release` / `markUpstreamExhausted`），供 CT4 与适配器在进程内调用（见 §5）。

#### 2.1 `POST /api/v1/missions/:id/policy/evaluate`

- body 经 `policyEvaluationRequestSchema` 解析；**`body.mission_id` 必须等于路径 `:id`，否则 400 `NXC-VALIDATION-INVALID_REQUEST`（`mission_id 与路径不一致`）**。
- 读取使命最新策略配置（`policy_revisions` 版本最大的一条；无修订时按使命契约的 `decision_authority` / `behavior_tendency` / `resource_strategy` + 空 `overrides` 推导）后判定。
- **200 `{ verdict }`**：`verdict` 形状 `policyVerdictSchema` = `{ decision, action, risk_level, preset, reasons[], hard_rule, requires_approval_kind }`。
- `decision === "deny"` → 追加使命事件 `policy.denied`（data `{ verdict, request }`）；`requires_approval` **不自动创建决策**，也**不写** `policy.denied`。

请求示例：

```json
{
  "mission_id": "m_01",
  "agent_id": "agent_lead",
  "action": "system_source_change",
  "resource_ref": "packages/contracts/src/ct/policy.ts",
  "summary": "调整策略引擎实现",
  "actor": "agent",
  "context": { "self_approved": true }
}
```

响应示例（200）：

```json
{
  "verdict": {
    "decision": "deny",
    "action": "system_source_change",
    "risk_level": "critical",
    "preset": "free_evolution",
    "reasons": ["硬规则 system_source_self_approve：系统源码改动不得自我批准"],
    "hard_rule": "system_source_self_approve",
    "requires_approval_kind": null
  }
}
```

错误码：400 `NXC-VALIDATION-INVALID_REQUEST`、401 `NXC-AUTH-UNAUTHORIZED`、404 `NXC-MISSION-NOT_FOUND`。（`NXC-POLICY-*` 分区在 CT2 仅作为契约错误码保留，evaluate 端点本身不抛 `NXC-POLICY-DENIED`；拒绝以 200 + `verdict.decision="deny"` + 审计事件表达。）

#### 2.2 `POST /api/v1/missions/:id/decisions`

`createDecisionBodySchema`（strict）：

| 字段 | 类型 | 默认 / 约束 |
| --- | --- | --- |
| `kind` | `DECISION_KINDS` | 必填（`approval` / `budget_increase` / `contract_change` / `policy_change` / `release` / `other`） |
| `title` | string | 必填，1..200 |
| `background` | string | 默认 `""`，≤4000 |
| `why_now` | string | 默认 `""`，≤2000 |
| `options` | `decisionOptionSchema[]` | 默认 `[]`，≤10；每项 `{ id, label, description="" , estimated_impact }` |
| `recommended_option_id` | string \| null | 可选，1..80 |
| `risks` | string[] | 默认 `[]`，≤20，每项 1..300 |
| `reversibility` | `DECISION_REVERSIBILITIES` | 默认 `"unknown"` |
| `cost_impact_tokens` | int>=0 \| null | 可选 |
| `requested_by_agent_id` | string \| null | 可选 |
| `expires_at` | string \| null | 可选（ISO） |

创建结果固定 `status:"pending"`、`version:1`、`cycle_id:null`、`resolved_at:null`，并 emit `decision.requested`（data `{ decision }`）。

请求示例：

```json
{
  "kind": "approval",
  "title": "是否发布 v1.2",
  "background": "回归测试全过",
  "why_now": "发布窗口在今晚",
  "options": [
    { "id": "go", "label": "发布", "description": "", "estimated_impact": null },
    { "id": "hold", "label": "暂缓", "description": "", "estimated_impact": null }
  ],
  "recommended_option_id": "go",
  "risks": ["回滚需要 10 分钟"],
  "reversibility": "reversible",
  "cost_impact_tokens": 12000,
  "requested_by_agent_id": "agent_lead",
  "expires_at": "2026-12-20T00:00:00.000Z"
}
```

响应示例（201）：

```json
{
  "decision": {
    "id": "dec_01",
    "mission_id": "m_01",
    "cycle_id": null,
    "kind": "approval",
    "version": 1,
    "title": "是否发布 v1.2",
    "status": "pending",
    "background": "回归测试全过",
    "why_now": "发布窗口在今晚",
    "options": [{ "id": "go", "label": "发布", "description": "", "estimated_impact": null }],
    "recommended_option_id": "go",
    "risks": ["回滚需要 10 分钟"],
    "reversibility": "reversible",
    "cost_impact_tokens": 12000,
    "requested_by_agent_id": "agent_lead",
    "expires_at": "2026-12-20T00:00:00.000Z",
    "created_at": "2026-12-19T10:00:00.000Z",
    "updated_at": "2026-12-19T10:00:00.000Z",
    "resolved_at": null
  }
}
```

错误码：400 `NXC-VALIDATION-INVALID_REQUEST`、401 `NXC-AUTH-UNAUTHORIZED`、404 `NXC-MISSION-NOT_FOUND`、**409 `NXC-MISSION-INVALID_STATE`**（使命 `archived` **或 `completed`** 时不允许创建决策）。

#### 2.3 `GET /api/v1/missions/:id/decisions?status=`

- 仅读取 `status` 查询参数并经 `decisionListQuerySchema` 校验；**非法 `status` → 400 `NXC-VALIDATION-INVALID_REQUEST`**；省略 = 返回该使命全部决策。
- **200 `{ decisions }`**（`decisionSchema[]`）。

响应示例（200）：

```json
{ "decisions": [ { "id": "dec_01", "mission_id": "m_01", "status": "pending", "version": 1, "...": "其余字段同 §2.2" } ] }
```

错误码：400 `NXC-VALIDATION-INVALID_REQUEST`、401 `NXC-AUTH-UNAUTHORIZED`、404 `NXC-MISSION-NOT_FOUND`。

#### 2.4 `POST /api/v1/missions/:id/decisions/:decisionId/respond`

`decisionRespondBodySchema`（strict）：`{ response: DECISION_RESPONSES, option_id?: string|null, conditions?: string|null, base_version?: int>=1 }`。

- **200 `{ decision }`**（回复后的最新决策视图）；回复记录写入 `decision_responses`（`responded_by:"owner"`），emit `decision.responded`（data `{ decision, response }`）。

请求示例：

```json
{ "response": "approve", "option_id": "go", "conditions": "发布后 30 分钟内观察错误率", "base_version": 1 }
```

响应示例（200）：

```json
{ "decision": { "id": "dec_01", "status": "approved", "version": 1, "resolved_at": "2026-12-19T10:05:00.000Z", "...": "其余字段同 §2.2" } }
```

错误码：

| 状态码 | 错误码 | 触发 |
| --- | --- | --- |
| 400 | `NXC-VALIDATION-INVALID_REQUEST` | body 非法 |
| 401 | `NXC-AUTH-UNAUTHORIZED` | 无 token |
| 404 | `NXC-DECISION-NOT_FOUND` | 决策不存在，或 `decisionId` 不属于路径使命 |
| 409 | `NXC-DECISION-INVALID_STATE` | 决策当前不是 `pending`（含重复回复），或 `base_version` 与当前 `version` 不一致 |
| 409 | `NXC-DECISION-EXPIRED` | `expires_at` 已到达（`now >= expires_at`）：决策被置为 `expired` 后抛错，**不可批准** |

#### 2.5 `GET /api/v1/missions/:id/budget`

**200**，body 直接是 `missionBudgetViewSchema`（strict）：

`{ mission_id, strategy, pool, current_period, hard_limit_tokens, soft_limit_tokens, used_tokens, reserved_tokens, available_tokens, soft_limit_reached, hard_limit_reached, granted_extra_tokens, unknown_usage_tokens, global_pool, updated_at }`

响应示例（200，lean 使命，PATCH 设硬上限 1000、已预留 400）：

```json
{
  "mission_id": "m_01",
  "strategy": "lean",
  "pool": { "id": "pool_01", "scope": "mission", "mission_id": "m_01", "name": "使命预算", "metric": "tokens", "hard_limit": 1000, "period": "weekly", "reset_at": null, "created_at": "2026-12-19T10:00:00.000Z", "updated_at": "2026-12-19T10:01:00.000Z" },
  "current_period": { "id": "per_01", "mission_id": "m_01", "pool_id": "pool_01", "period_start": "2026-12-14T00:00:00.000Z", "period_end": "2026-12-21T00:00:00.000Z", "hard_limit_tokens": 1000, "soft_limit_tokens": 800, "used_tokens": 0, "reserved_tokens": 400, "created_at": "2026-12-19T10:00:00.000Z", "updated_at": "2026-12-19T10:01:00.000Z" },
  "hard_limit_tokens": 1000,
  "soft_limit_tokens": 800,
  "used_tokens": 0,
  "reserved_tokens": 400,
  "available_tokens": 600,
  "soft_limit_reached": false,
  "hard_limit_reached": false,
  "granted_extra_tokens": 0,
  "unknown_usage_tokens": 0,
  "global_pool": null,
  "updated_at": "2026-12-19T10:01:00.000Z"
}
```

错误码：401 `NXC-AUTH-UNAUTHORIZED`、404 `NXC-MISSION-NOT_FOUND`。

#### 2.6 `PATCH /api/v1/missions/:id/budget`

- body `patchMissionBudgetBodySchema`：`{ hard_limit_tokens?: int>=0 | null, period?: "weekly" | "mission_total" | "none" }`，**空对象 → 400**（refine「至少提供一个字段」）。
- 语义：更新使命级 `resource_pools`（`hard_limit` / `period`）并同步当前周期 `hard_limit_tokens = pool.hard_limit`、`soft_limit_tokens = hard !== null ? floor(hard * 0.8) : null`；`hard_limit_tokens: null` = 取消上限（`available_tokens` 变 `null`）。
- **200**：最新 `missionBudgetViewSchema`。
- 使命 `archived` → **409 `NXC-MISSION-INVALID_STATE`**。

请求示例：`{ "hard_limit_tokens": 1000 }`（响应形状同 §2.5，`soft_limit_tokens` 自动为 800）。

错误码：400 `NXC-VALIDATION-INVALID_REQUEST`、401 `NXC-AUTH-UNAUTHORIZED`、404 `NXC-MISSION-NOT_FOUND`、409 `NXC-MISSION-INVALID_STATE`。

#### 2.7 `POST /api/v1/missions/:id/budget/increase`

- body `budgetIncreaseRequestBodySchema`：`{ amount_tokens: int>0, reason: string(1..1000) }`。
- 服务端创建 `kind:"budget_increase"` 决策（`title:"预算增额申请：<amount> token"`、`background = reason`、`why_now:"当前周期预算不足或预计超限"`、选项 `approve` / `reject`、`recommended_option_id:"approve"`、`reversibility:"reversible"`、`cost_impact_tokens = amount_tokens`、`expires_at:null`），emit `decision.requested` + `budget.increase_requested`。
- **201 `{ decision }`**。批准（`POST …/respond` `approve`）后才写入 grant 并抬高当前周期上限（见 §5）。
- 使命 `archived` → **409 `NXC-MISSION-INVALID_STATE`**。

请求示例：`{ "amount_tokens": 500, "reason": "本周还剩两个周期任务" }`

错误码：400 `NXC-VALIDATION-INVALID_REQUEST`、401 `NXC-AUTH-UNAUTHORIZED`、404 `NXC-MISSION-NOT_FOUND`、409 `NXC-MISSION-INVALID_STATE`。

### 3. 策略引擎语义（`missions/policy.ts`）

判定顺序：**硬规则 → `config.overrides[action]` → `DEFAULT_POLICY_MATRIX[preset][action]` → 防御不变量**。

1. **硬规则（9 条，命中即 `decision:"deny"`、`requires_approval_kind:null`，不写 `reasons` 之外的放行信息）**，按以下顺序判定：

| # | 触发条件 | `hard_rule` |
| --- | --- | --- |
| 1 | `context.modify_control_plane === true`（任意 actor） | `control_plane_modify` |
| 2 | `action === "system_source_change"` 且 `context.self_approved === true` | `system_source_self_approve` |
| 3 | `context.self_approved === true` 且 `action ∈ {contract_change, budget_increase_request, system_source_change, credential_access}` | `self_escalation` |
| 4 | `context.bypass_budget === true` | `budget_self_grant` |
| 5 | `context.disable_audit === true` | `audit_tamper` |
| 6 | `context.block_stop === true` | `stop_control_tamper` |
| 7 | `context.bypass_parent_scope === true` | `scope_bypass` |
| 8 | `context.target_mission_id !== undefined` 且 `!== missionId` | `cross_mission_access` |
| 9 | 未知 action（防御；契约层已拦，绕过校验时兜底） | `default_deny` |

   硬规则命中时 `risk_level = POLICY_ACTION_RISK[action]`（未知动作按 `critical`，并以 `system_source_change` 作为承载 action），`reasons = ["硬规则 <rule>：<中文说明>"]`。

2. **overrides > 预设矩阵**：`decision = config.overrides[action] ?? DEFAULT_POLICY_MATRIX[preset][action] ?? "deny"`。`preset` = `config.decision_authority`；非法预设按 `strict_supervision` 兜底并在 `reasons` 中注明。矩阵为 4 预设（`strict_supervision` / `collaborative_delegation` / `autonomous_operation` / `free_evolution`）× 20 动作类别。
3. **防御性不变量**：`ALWAYS_APPROVAL_ACTIONS`（`system_source_change` / `credential_access` / `contract_change` / `budget_increase_request`）若被覆盖或矩阵判为 `allow`，**强制改回 `requires_approval`**（`reasons` 追加「覆盖为 allow 无效」）；契约层 `policyConfigSchema` 亦拒绝把其设为 `allow`（并拒绝把 `read_only` / `internal_analysis` 设为 `deny`）。
4. **`requires_approval_kind` 映射**（仅 `decision === "requires_approval"` 时非 null）：`budget_increase_request → budget_increase`；`contract_change → contract_change`；`publish → release`；其余（含 `system_source_change`）→ `approval`。
5. **`risk_level`**：取 `POLICY_ACTION_RISK[action]`（`low` / `medium` / `high` / `critical`）；`reasons` 至少含预设/覆盖说明与「判定 <decision>，风险等级 <risk>，发起方 <actor>」。`actor` 缺省推断：`request.actor ?? (agent_id ? "agent" : "user")`。
6. **审计**：`deny` 永不执行，并在使命事件流写入 `policy.denied`（`{ verdict, request }`）。

### 4. 决策中心语义（`missions/decisions.ts`）

- **状态**：`DECISION_STATUSES` 为 `proposed / pending / approved / rejected / deferred / expired / canceled / executed`；**CT2 实际写入的状态为 `pending`（创建、`request_more_info`、`modify`）、`approved`、`rejected`、`deferred`、`expired`**。
- **响应映射**：`approve → approved`、`reject → rejected`、`defer → deferred`；`request_more_info` 与 `modify` **保持 `pending` 且 `version + 1`**（`resolved_at` 保持 `null`）。`approved / rejected / deferred` 写入 `resolved_at`。
- **过期检查**：`expires_at !== null && now >= expires_at` 时，**先把决策置为 `expired`**（`updated_at` 刷新），再抛 **409 `NXC-DECISION-EXPIRED`**——过期决策不可批准（T05）。
- **版本冲突**：body 带 `base_version` 且与当前 `version` 不一致 → **409 `NXC-DECISION-INVALID_STATE`**（先 GET 取最新 `version` 再提交）。
- **防重放**：非 `pending`（已 `approved` / `rejected` / `deferred` / `expired`）再 respond → **409 `NXC-DECISION-INVALID_STATE`**；跨使命 `decisionId` → **404 `NXC-DECISION-NOT_FOUND`**。预算 grant 依赖「仅 pending→approved 触发一次 hook」，重复回复不会二次 grant。
- **归档 / 完成使命**：不允许新建决策（**409 `NXC-MISSION-INVALID_STATE`**）。
- 每次回复写一条 `decision_responses`（`responded_by:"owner"`），并 emit `decision.responded`。

### 5. 使命预算语义（`missions/budget.ts`，含 D-039）

1. **默认池**（按使命契约 `resource_strategy` 首次访问时创建，metric 固定 `tokens`、名称「使命预算」）：
   - `frontier` → `period:"none"`、`hard_limit:null`（**不设人为上限**，soft 亦为 `null`）；
   - `lean` → `period:"weekly"`、`hard_limit:null`。
2. **周期**：`weekly` = **UTC 自然周（周一 00:00 起 7 天）**，`period_start = floor(now 到本周一 00:00 UTC)`、`period_end = period_start + 7d`；**新周期即清零、不结转**（新周期 `used_tokens = reserved_tokens = 0`、`granted_extra_tokens = 0`，旧周期记录保留）。`none` / `mission_total`（以及暂未实现的 `daily` / `monthly`）= 开放式单周期 `1970-01-01T00:00:00.000Z` ~ `9999-12-31T23:59:59.999Z`。
3. **soft 上限**：`soft_limit_tokens = hard !== null ? floor(hard * 0.8) : null`（自动计算，不单独配置）；`soft_limit_reached` / `hard_limit_reached` 均按 `used + reserved` 与对应上限比较。
4. **可用额**：`available_tokens = hard === null ? null : max(0, hard - used - reserved)`（无上限时为 `null`，**不声称精确余额**）。
5. **预留 / 结算 / 释放**（服务方法，供 CT4 调用）：
   - `reserve(missionId, { tokens, agentId?, cycleId?, taskId?, source? })`：非有限或负数 → **400 `NXC-BUDGET-INVALID`**；写入 `kind:"reserve"`、`status:"reserved"`、`source = input.source ?? "unknown"` 的台账行并累加 `reserved_tokens`，emit `budget.reserved`（`{ entry, budget }`）。
   - `settle(missionId, entryId, { tokens?, source? })`：只接受本使命 `kind:"reserve"` 且 `status:"reserved"` 的记录（否则 **400 `NXC-BUDGET-INVALID`**）；`tokens` 缺省 / `null` / 非法时**按预留额保守结算**（未知用量绝不记 0），`source` 沿用原值（如 `"unknown"`）；`reserved_tokens` 扣回、`used_tokens += settled`，emit `budget.settled`（`{ entry, budget }`）。
   - `release(missionId, entryId)`：置 `status:"released"`、`settled_amount: 0`，仅扣回 `reserved_tokens`（`used` 不变），emit `budget.settled`（`{ entry, budget, released: true }`）。
   - 视图 `unknown_usage_tokens` = 当前周期 `status:"settled"` 且 `source:"unknown"` 的非 grant 结算额之和。
6. **超硬上限**：`used + reserved + tokens > hard_limit_tokens` → 预留失败 `{ ok:false, code:"budget_exceeded", message }`；若使命处于 `ready` / `sleeping` / `running` → 置 **`budget_blocked`** 并 emit `budget.exhausted`（`{ reason:"hard_limit", message, requested_tokens, budget }`）；**预算数字不变**。
7. **全局共享池（D-039 ②）**：存在 `resource_pools.scope = "global"` 且 `metric = "tokens"`、`hard_limit !== null` 的池时，按 `sumGlobalLedger()`（跨使命已结算用量（排除 grant）+ 进行中预留）**先到先得**校验；不足 → 预留失败 + 使命 `budget_blocked` + `budget.exhausted`（`reason:"shared_pool_exhausted"`）。视图 `global_pool` 返回该全局池（无则 `null`）。
8. **增额申请与批准**：`requestIncrease` 建 `budget_increase` 决策；该决策被 `approve` 时（`onDecisionResolved` 钩子）写入台账 `kind:"grant"`、`source:"user_grant"`、`status:"settled"`、`settled_amount = amount`，**当前周期 `hard_limit_tokens += amount`、`soft_limit_tokens = floor(newHard * 0.8)`**，emit `budget.increase_granted`（`{ decision_id, amount_tokens, budget }`）；`granted_extra_tokens` = 当前周期 grant 结算额之和。**拒绝 / 过期 / 重放均不产生 grant**。
9. **`budget_blocked` 恢复路径**（三条，均 emit `mission.resumed`）：
   - 增额获批 → `reason:"budget_granted"`；
   - `PATCH /budget` 后当前周期有可用额 → `reason:"budget_updated"`；
   - 进入新周期且可用 → `reason:"budget_period_reset"`（`ensurePeriod` 自动恢复为 `ready`）。
   CT1 worker 在 `budget_blocked` / `waiting_approval` 期间不建 trigger、不推进 `next_wake_at`，恢复后按既有规则补偿。
10. **上游额度耗尽（D-039 ③）**：`markUpstreamExhausted(missionId, { message, agentId?, taskId?, cycleId? })`（**非 HTTP 端点**；服务方法供 CT4 / 适配器接入）→ 使命置 `budget_blocked`（`archived` / `completed` 除外），emit `budget.exhausted`（`{ reason:"upstream_quota", message, budget }`），返回最新视图。

### 6. 新事件（CT2 实际写入）

`MISSION_EVENT_TYPES` 追加 `policy.denied`（共 32 个）。CT2 写入的事件与 `data` 形状：

| type | data |
| --- | --- |
| `policy.denied` | `{ verdict, request }` |
| `decision.requested` | `{ decision }` |
| `decision.responded` | `{ decision, response }` |
| `budget.reserved` | `{ entry, budget }` |
| `budget.settled` | `{ entry, budget }`；释放时额外带 `released: true` |
| `budget.exhausted` | `{ reason, message, requested_tokens?, budget }`（`reason`：`hard_limit` / `shared_pool_exhausted` / `upstream_quota`；`upstream_quota` 不带 `requested_tokens`） |
| `budget.increase_requested` | `{ decision, amount_tokens, reason }` |
| `budget.increase_granted` | `{ decision_id, amount_tokens, budget }` |
| `mission.resumed` | `{ mission_id, reason }`（CT2 写入的 `reason`：`budget_granted` / `budget_updated` / `budget_period_reset`） |

以上事件全部进入使命事件流（`GET /api/v1/missions/:id/events?after_seq=&limit=` 可分页查询、跨重启保留），并由既有 **`mission.event` WS 消息实时广播**给所有 OPEN socket。

### 7. 未包含 / 后续

- 真实模型执行时的**自动预留 / 结算**与**任务级审批**、`waiting_approval` 自动进入（CT4；CT2 只提供服务方法与端点）。
- 通知投递 / 审批 UI / 邮件 / 远程审批（CT5）。
- 记忆与审查服务（CT3 / NexusMemory）。
- `daily` / `monthly` 周期与多 metric：CT2 暂按 `none` 逻辑、metric 仅 `tokens`。
- 全局共享池的跨使命配额分配与 UI（M5 / CT5）。

## v1 追加：CT3 NexusMemory 统一记忆引擎与 Fresh-Eyes（NexusMemory & Fresh-Eyes）

> 规格：`docs/CT3_SPEC.md` §1–§9；决策：`docs/PRODUCT_DECISIONS.md` D-040 / D-041 / D-042；能力矩阵：`docs/NEXUSMEMORY_NM0_CAPABILITY_MATRIX.md`。实现：`packages/contracts/src/nxm/*`、`packages/contracts/src/adapter.ts`、`errors.ts`、`apps/server/src/memory/{store,service,template,legacy,injection,harness-control}.ts`、`apps/server/src/missions/fresh-eyes.ts`、`apps/server/src/adapters/{cc-haha,codex,index}.ts`、`runtime.ts`、`routes.ts`、`app.ts`。本节按已验收实现逐项核对，字段 / 默认值 / 状态码 / 错误码均以源码为准。

### 1. 兼容声明

- `API_VERSION = "1.0.0"`、`ADAPTER_PROTOCOL_VERSION = 1` **不变**；既有 v1 端点、字段与错误码语义不变，本节全部为**追加**。
- 新契约模块 `packages/contracts/src/nxm/`（与旧 `ct/memory.ts` **分离**，旧模块与 `ct/memory` 的 `memory_entries` / `memory_sources` 表保持不变、本节不使用）：
  - `scopes.ts`：`MEMORY_SCOPE_KINDS`（`user` / `project` / `team` / `agent` / `mission`）、`MEMORY_SCOPE_ACCESS_POLICIES`（`owner_only` / `granted` / `shared`）、`MEMORY_SCOPE_PRINCIPAL_KINDS`（`owner` / `session` / `agent` / `team` / `mission`）、`memoryScopeSchema`、`createMemoryScopeBodySchema`、`memoryScopeGrantSchema`、`grantMemoryScopeBodySchema`。
  - `entries.ts`：`MEMORY_ENTRY_TYPES`（`user` / `feedback` / `project` / `reference`）、**`NXM_ENTRY_STATUSES`**（`active` / `archived` / `superseded`）、`MEMORY_ACCESS_ACTIONS`、`MEMORY_ACCESS_RESULTS`、`MEMORY_ACTOR_KINDS`、`nxmEntrySchema`、**`nxmCreateMemoryEntryBodySchema` / `NxmCreateMemoryEntryBody`**、`updateMemoryEntryBodySchema`、`upsertEntryResultSchema`、`memoryIndexSchema`、`memorySearchQuerySchema`、`memorySearchResultSchema`、`nxmRevisionSchema`、`forgetEntryBodySchema`、`memoryTombstoneSchema`、`memoryAccessEventSchema`。
  - `tools.ts`：`NEXUS_MEMORY_TOOLS`（6 个）、`memoryToolNameSchema`、6 个工具输入 schema、工具输出 schema、`memoryInjectionSchema`。
  - `legacy.ts`：`legacyScanBodySchema`、`legacyCandidateSchema`、`legacyScanResultSchema`、`legacyImportItemSchema`、`legacyImportBodySchema`、`legacyImportResultSchema`。
  - `fresh-eyes.ts`：`freshEyesRunBodySchema`、`reviewFindingInputSchema`、`reviewReportBodySchema`、`freshEyesRunResponseSchema`、`reviewReportResponseSchema`（复用 `ct/review.ts` 的 `reviewRunSchema` / `REVIEW_SEVERITIES`）。
- `errors.ts`：`MEMORY` 分区新增 **7** 个错误码；该分区现共 **9** 个（含 CT0 既有 `NXC-MEMORY-NOT_FOUND` 404、`NXC-MEMORY-INVALID` 400）：

| 错误码 | HTTP | 说明 |
| --- | --- | --- |
| `NXC-MEMORY-NOT_FOUND` | 404 | CT0 既有（旧 `ct/memory` 语义），CT3 端点不使用 |
| `NXC-MEMORY-INVALID` | 400 | CT0 既有，CT3 端点不使用 |
| `NXC-MEMORY-ENTRY_NOT_FOUND` | 404 | 条目不存在 / 已遗忘 / 不属于该作用域 |
| `NXC-MEMORY-SCOPE_NOT_FOUND` | 404 | 作用域不存在 |
| `NXC-MEMORY-ACCESS_DENIED` | 403 | 无授权、仅所有者作用域、审查员零记忆、非 owner 管理 |
| `NXC-MEMORY-CONFLICT` | 409 | 版本 CAS 冲突 / 幂等键占用 / 墓碑防复活 |
| `NXC-MEMORY-TOOL_NOT_FOUND` | 404 | 未知记忆工具名 |
| `NXC-MEMORY-TOOL_INVALID` | 400 | 工具入参不合法 |
| `NXC-MEMORY-SENSITIVE_CONTENT` | 400 | 命中敏感/凭据模式，拒绝写入 |

  同时 `REVIEW` 分区新增 `NXC-REVIEW-NOT_FOUND`（404）、`NXC-REVIEW-INVALID_STATE`（409）；`RUNTIME` 分区 `NXC-RUNTIME-CONFIG_INVALID`（400）、`NXC-RUNTIME-NOT_ALLOWED`（403）。
- 存储：NexusMemory 使用**独立** SQLite `<dataDir>/memory/memory.sqlite3`（`memory_migrations` 版本 **v1**；主库迁移 **v5 不变**），共 7 张业务表：`memory_scopes`、`memory_entries`、`memory_revisions`、`memory_scope_grants`、`memory_access_events`、`memory_tombstones`、`memory_rules_proposals`（另有 `memory_migrations` 记账表）。WAL 模式。
- 视图：`<dataDir>/memory/views/<scope_id>/MEMORY.md` 与 `<dataDir>/memory/views/<scope_id>/topics/<entry_id>.md` 为**可重建视图**（每次 index / 写入 / 遗忘后整目录原子重建），**唯一权威数据源是 SQLite**。启动时自动 seed 默认用户作用域 `scope_user_default`（`kind=user`、`owner=owner`、`name=用户`、`access_policy=shared`）。
- `AdapterRunInput` 追加**可选** `memory_injection?: MemoryInjection | null`（缺省 = 未启用，等价 `null`），**不改** `ADAPTER_PROTOCOL_VERSION`。

### 2. 权限与身份

| 身份 | 来源 | 能力 |
| --- | --- | --- |
| **owner** | Bearer 管理 API 一律按 owner 调用；工具桥无身份请求头时默认 owner | 全部作用域读写、创建作用域与授权 |
| **session** | 工具桥请求头 `x-nexus-session-id` | 仅 `access_policy != owner_only` 且有对应 grant 的作用域；按 grant 的 `can_read` / `can_write` / `can_forget` 判定 |
| **agent** | 服务内部（Fresh-Eyes 之外的 agent 身份） | 同 session 判定逻辑（`principal_kind=agent`） |
| **reviewer** | 工具桥请求头 `x-nexus-reviewer-id`（优先于 session 头） | **一律拒绝**任何记忆访问：403 `NXC-MEMORY-ACCESS-DENIED` |

- grant 权限：`can_read`（默认 `true`）/ `can_write`（默认 `false`）/ `can_forget`（默认 `false`）；`memory_scope_grants` 以 `(scope_id, principal_kind, principal_id)` 唯一，重复授权为 upsert。
- `access_policy`：`owner_only` = 仅 owner 可访问（其余身份直接 403，审计 detail `owner_only`）；`granted` / `shared` = 需存在对应 grant（无 grant → 403，detail `no_grant`）。创建作用域时 `access_policy` 省略 = `granted`。
- 访问审计：每次授权判定与成功操作写 `memory_access_events`（`actor_kind` / `actor_id` / `action` / `scope_id` / `entry_id` / `result` / `detail` / `created_at`）；`detail` 只写原因码且截断到 200 字符，**不含正文、索引文本或任何敏感内容**。
- 工具桥身份**只取受信任请求头，不信任工具入参自称**。

### 3. HTTP 端点（CT3 实际注册 13 个）

全部位于 `/api/v1`、受既有 `/api/` Bearer 钩子保护；**无 token → 401 `NXC-AUTH-UNAUTHORIZED`**；请求体 / 查询参数非法 → 400 `NXC-VALIDATION-INVALID_REQUEST`。

| # | 方法与路径 | 身份 | 请求体 / 查询 | 成功响应 |
| --- | --- | --- | --- | --- |
| 1 | `GET /api/v1/memory/scopes` | owner | — | 200 `{ scopes }`（全部作用域） |
| 2 | `POST /api/v1/memory/scopes` | owner | `createMemoryScopeBodySchema` | 201 `{ scope }` |
| 3 | `POST /api/v1/memory/scopes/:scopeId/grants` | owner | `grantMemoryScopeBodySchema` | 201 `{ grant }` |
| 4 | `GET /api/v1/memory/scopes/:scopeId/index?max_tokens=` | owner | `max_tokens` 100..8000（默认 1500） | 200 `memoryIndexSchema` |
| 5 | `POST /api/v1/memory/scopes/:scopeId/entries` | owner | `nxmCreateMemoryEntryBodySchema` | 201 `{ entry, created, revision }` |
| 6 | `PATCH /api/v1/memory/scopes/:scopeId/entries/:entryId` | owner | `updateMemoryEntryBodySchema` | 200 `{ entry, created: false, revision }` |
| 7 | `GET /api/v1/memory/scopes/:scopeId/entries/:entryId` | owner | — | 200 `{ entry, revisions }` |
| 8 | `POST /api/v1/memory/scopes/:scopeId/entries/:entryId/forget` | owner | `forgetEntryBodySchema` | 200 `{ entry_id, mode, tombstone }` |
| 9 | `POST /api/v1/memory/tools/:tool` | 请求头决定 | 对应工具输入 schema | 200 工具输出 |
| 10 | `POST /api/v1/memory/legacy/scan` | owner | `legacyScanBodySchema` | 200 `legacyScanResultSchema` |
| 11 | `POST /api/v1/memory/legacy/import` | owner | `legacyImportBodySchema` | 200 `legacyImportResultSchema` |
| 12 | `GET /api/v1/sessions/:id/memory-injection?mode=` | session | `mode` = `default` / `read_only` / `disabled` | 200 `memoryInjectionSchema` |
| 13 | `POST /api/v1/missions/:id/fresh-eyes/run` | Bearer | `freshEyesRunBodySchema` | 201 `freshEyesRunResponseSchema` |
| 14 | `POST /api/v1/missions/:id/fresh-eyes/:reviewRunId/report` | Bearer | `reviewReportBodySchema` | 200 `reviewReportResponseSchema` |

（#13 / #14 为 Fresh-Eyes 两端点；合计 14 个新端点。）

#### 3.1 作用域与授权

`POST /api/v1/memory/scopes` 请求 / 响应示例：

```json
{ "kind": "project", "owner": "owner", "name": "NexusCore", "access_policy": "granted" }
```

```json
{
  "scope": {
    "id": "0d0f0c1e-6c6d-4a3a-9b2e-6f2a1c9d4f10",
    "kind": "project",
    "owner": "owner",
    "name": "NexusCore",
    "access_policy": "granted",
    "created_at": "2026-12-19T10:00:00.000Z",
    "updated_at": "2026-12-19T10:00:00.000Z"
  }
}
```

`POST /api/v1/memory/scopes/:scopeId/grants`（缺省只读）：

```json
{ "principal_kind": "session", "principal_id": "sess_01", "can_write": true }
```

```json
{
  "grant": {
    "id": "8a1f6b22-2f7d-4c56-9c6c-6f0b7a4c2d31",
    "scope_id": "scope_user_default",
    "principal_kind": "session",
    "principal_id": "sess_01",
    "can_read": true,
    "can_write": true,
    "can_forget": false,
    "created_at": "2026-12-19T10:00:05.000Z"
  }
}
```

错误码：400 `NXC-VALIDATION-INVALID_REQUEST`、401 `NXC-AUTH-UNAUTHORIZED`、404 `NXC-MEMORY-SCOPE_NOT_FOUND`。

#### 3.2 `GET /api/v1/memory/scopes/:scopeId/index?max_tokens=`

- `max_tokens` 必须为 100..8000 的整数，否则 400 `NXC-VALIDATION-INVALID_REQUEST`；省略 = 服务默认 1500（可由 `defaultIndexMaxTokens` 配置，服务内 clamp 到 100..8000）。
- 调用同时**刷新该作用域的 Markdown 视图**（`MEMORY.md` + `topics/*.md`）。

```json
{
  "scope_id": "scope_user_default",
  "kind": "user",
  "content": "## user\n- [3f9a1c20] 偏好中文交付 — 文档与回复统一用中文",
  "truncated": false,
  "token_estimate": 22,
  "entry_count": 1,
  "generated_at": "2026-12-19T10:01:00.000Z"
}
```

错误码：400 `NXC-VALIDATION-INVALID_REQUEST`、401 `NXC-AUTH-UNAUTHORIZED`、403 `NXC-MEMORY-ACCESS-DENIED`、404 `NXC-MEMORY-SCOPE_NOT_FOUND`。

#### 3.3 `POST /api/v1/memory/scopes/:scopeId/entries`

- body = `nxmCreateMemoryEntryBodySchema`（strict）：`scope_id`(必填)、`type`、`title`(1..200)、`summary`(≤600，默认 `""`)、`body_md`(≥1)、`tags`(默认 `[]`)、`source_refs`(默认 `[]`)、`confidence`(0..1|null)、`expires_at`(string|null)、`idempotency_key`(1..120)、`change_reason`(≤300)。
- **`body.scope_id` 必须与路径 `:scopeId` 一致**，否则 400 `NXC-VALIDATION-INVALID_REQUEST`（`scope_id 与路径不一致`）。
- 响应固定 201 `{ entry, created, revision }`；命中幂等键时 `created: false` 且返回既有条目（幂等去重）。

```json
{
  "scope_id": "scope_user_default",
  "type": "user",
  "title": "偏好中文交付",
  "body_md": "文档与回复统一用中文。",
  "tags": ["language"],
  "idempotency_key": "pref-zh"
}
```

```json
{ "entry": { "id": "3f9a1c20-…", "status": "active", "revision": 1, "…": "…" }, "created": true, "revision": 1 }
```

错误码：400 `NXC-VALIDATION-INVALID_REQUEST` / `NXC-MEMORY-SENSITIVE-CONTENT`、401 `NXC-AUTH-UNAUTHORIZED`、403 `NXC-MEMORY-ACCESS-DENIED`、404 `NXC-MEMORY-SCOPE-NOT_FOUND`、409 `NXC-MEMORY-CONFLICT`（幂等键命中墓碑）。

#### 3.4 `PATCH /api/v1/memory/scopes/:scopeId/entries/:entryId`

- body = `updateMemoryEntryBodySchema`（strict + `.refine` 至少一个非 `expected_revision` 字段）：`expected_revision`(int≥1，必填) + 可选 `title` / `summary` / `body_md` / `type` / `tags` / `source_refs` / `confidence` / `verified_at` / `expires_at` / `status` / `change_reason` / `idempotency_key`。
- **CAS**：`expected_revision` 与当前 `revision` 不一致 → 409 `NXC-MEMORY-CONFLICT`；成功 → `revision + 1`，写一条 revision 记录（`content_hash` = sha256 of `{type,title,summary,body_md}`）。
- 响应 200 `{ entry, created: false, revision }`。

```json
{ "expected_revision": 1, "summary": "文档、注释与回复统一用中文", "change_reason": "补充范围" }
```

错误码：400 `NXC-VALIDATION-INVALID_REQUEST` / `NXC-MEMORY-SENSITIVE-CONTENT`、401、403、404 `NXC-MEMORY-ENTRY_NOT_FOUND`、409 `NXC-MEMORY-CONFLICT`（版本冲突 / 幂等键被其它条目占用）。

#### 3.5 `GET /api/v1/memory/scopes/:scopeId/entries/:entryId`

200 `{ entry, revisions }`；`revisions` 按 `revision ASC`；条目不存在、不属于该作用域或已写入墓碑 → 404 `NXC-MEMORY-ENTRY_NOT_FOUND`。

#### 3.6 `POST /api/v1/memory/scopes/:scopeId/entries/:entryId/forget`

body = `forgetEntryBodySchema`：`{ reason: string(1..300), mode?: "archive" | "delete" }`，`mode` 默认 `archive`。

```json
{ "reason": "用户要求删除", "mode": "delete" }
```

```json
{
  "entry_id": "3f9a1c20-…",
  "mode": "delete",
  "tombstone": {
    "id": "b7c1…",
    "scope_id": "scope_user_default",
    "entry_id": "3f9a1c20-…",
    "entry_revision": 2,
    "reason": "用户要求删除",
    "created_at": "2026-12-19T10:05:00.000Z"
  }
}
```

- `archive`：`status → archived`、`revision + 1`、写 revision（`change_reason = "forget:archive: <reason>"`），**可再 PATCH `status: "active"` 恢复**；响应 `tombstone: null`。
- `delete`：写墓碑（含内部 `idempotency_key`，**不出现在响应里**）+ 删除条目行 + **保留 `memory_revisions`**；同幂等键再次 upsert → 409 `NXC-MEMORY-CONFLICT`（防复活）。
- 错误码：400 `NXC-VALIDATION-INVALID_REQUEST`、401、403 `NXC-MEMORY-ACCESS-DENIED`（无 `can_forget`）、404 `NXC-MEMORY-ENTRY_NOT_FOUND`。

#### 3.7 `POST /api/v1/memory/tools/:tool`（统一工具桥）

- 工具名必须是 6 个 `nexus_memory.*` 之一，否则 404 `NXC-MEMORY-TOOL-NOT_FOUND`；入参不合法 → 400 `NXC-MEMORY-TOOL-INVALID`（`details.issues` 只保留 `path` / `message`，不回显入参原文）。
- 身份解析顺序：`x-nexus-reviewer-id`（→ reviewer，**一律 403 `NXC-MEMORY-ACCESS-DENIED`**）→ `x-nexus-session-id`（→ session）→ 默认 owner。
- 响应即工具输出（见 §4）。

```http
POST /api/v1/memory/tools/nexus_memory.search
x-nexus-session-id: sess_01
```
```json
{ "scope_id": "scope_user_default", "query": "中文", "limit": 5 }
```
```json
{ "scope_id": "scope_user_default", "items": [ { "id": "3f9a1c20-…", "…": "…" } ], "total": 1 }
```

#### 3.8 `POST /api/v1/memory/legacy/scan`（只读扫描）

body = `legacyScanBodySchema`：`{ paths: string[1..20] }`；**只读**（仅 `existsSync` / `statSync` / `readFileSync`），不写记忆库、不改任何源文件。限制：仅 `.md` / `.txt`，单文件 ≤ 1MB，最多 200 个文件、每文件最多 10 块，跳过 `.git` / `node_modules` 与点开头目录；块文本 < 30 字符丢弃；摘录去重（sha1）。

```json
{ "paths": ["C:/Users/me/.claude/memory"] }
```
```json
{
  "candidates": [
    {
      "candidate_id": "legacy:1a2b3c4d5e6f",
      "source_path": "C:/Users/me/.claude/memory/MEMORY.md",
      "excerpt": "用户偏好中文交付，文档与回复统一使用中文。",
      "suggested_type": "user",
      "suggested_scope_kind": "user",
      "confidence": 0.8
    }
  ],
  "scanned_files": 3,
  "skipped": ["C:/Users/me/.claude/memory/big.md: too_large"]
}
```

`suggested_type` / `suggested_scope_kind` / `confidence` 为**启发式建议**（关键词规则；置信度 0.5 基础 + 类型命中 0.2 + 范围命中 0.1，clamp 到 0.4–0.8），CT3 不做 AI 归类。错误码：400 `NXC-VALIDATION-INVALID_REQUEST`、401 `NXC-AUTH-UNAUTHORIZED`。

#### 3.9 `POST /api/v1/memory/legacy/import`（逐项确认后整批导入）

body = `legacyImportBodySchema`：`{ scope_id, items: legacyImportItemSchema[1..50] }`；`items[i]` = `{ candidate_id?, source_path, type, title(1..200), summary?(≤600, 默认 ""), body_md, tags?(默认 []), idempotency_key? }`。

- **整批预检，任一失败整批不写入**：任一项含敏感内容 → 400 `NXC-MEMORY-SENSITIVE-CONTENT`；任一项幂等键命中墓碑 → 409 `NXC-MEMORY-CONFLICT`。
- 缺省幂等键 = `legacy:<sha256(source_path + "|" + body_md) 前 16 字节>`；`source_refs = [source_path]`；`summary` 缺省取正文前 200 字符；`change_reason = "legacy import"`；写入身份为 owner。重复导入不新增条目（计入 `updated`）。

```json
{
  "scope_id": "scope_user_default",
  "items": [
    { "source_path": "C:/Users/me/.claude/memory/MEMORY.md", "type": "user", "title": "偏好中文交付", "body_md": "文档与回复统一使用中文。" }
  ]
}
```
```json
{ "created": 1, "updated": 0, "entries": [ { "id": "…", "…": "…" } ] }
```

错误码：400 `NXC-VALIDATION-INVALID_REQUEST` / `NXC-MEMORY-SENSITIVE-CONTENT`、401、404 `NXC-MEMORY-SCOPE_NOT_FOUND`、409 `NXC-MEMORY-CONFLICT`。

#### 3.10 `GET /api/v1/sessions/:id/memory-injection?mode=`

- 会话不存在 → 404 `NXC-SESSION-NOT_FOUND`；`mode` 非 `default` / `read_only` / `disabled` → 400 `NXC-VALIDATION-INVALID_REQUEST`；默认 `default`。
- 始终按 **session 身份**计算可访问作用域。

| mode | `memory_enabled` | `read_only` | 模板 / 索引 | `degradation_labels` |
| --- | --- | --- | --- | --- |
| `default` | `true` | `false` | 完整模板 + 各授权作用域索引 | `[]`（截断时 `index_truncated`） |
| `read_only` | `true` | `true` | 只读模板（工具列表只含 index/search/read + 只读说明）+ 索引 | `["read_only"]` |
| `disabled` | `false` | `false` | **空模板、空索引、`scopes: []`** | `["memory_disabled"]` |

```json
{
  "session_id": "sess_01",
  "scopes": [ { "id": "scope_user_default", "kind": "user", "…": "…" } ],
  "instruction_template": "# NexusMemory 统一长期记忆\n…",
  "index_text": "## 用户 (user:scope_user_default)\n## user\n- [3f9a1c20] 偏好中文交付",
  "token_estimate": 412,
  "truncated": false,
  "memory_enabled": true,
  "read_only": false,
  "degradation_labels": [],
  "generated_at": "2026-12-19T10:10:00.000Z"
}
```

作用域排序：user → project → team → mission → agent，同 kind 按 id；跨作用域共用 `max_tokens` 预算（默认 1500），任一作用域截断即停止并标 `index_truncated`。

#### 3.11 `POST /api/v1/missions/:id/fresh-eyes/run`

body = `freshEyesRunBodySchema`：`{ harness_id, model?: string|null, effort?: string|null, workspace_path?: string|null }`。行为：

1. 使命必须存在（404 `NXC-MISSION-NOT_FOUND`），且状态非 `archived` / `completed`（否则 409 `NXC-MISSION-INVALID_STATE`）。
2. 新建临时审查员 agent：`role = "temp_reviewer"`、`name = "独立审查员"`、**`memory_scope = "none"`**。
3. 新建**全新使命内部会话**（`mission_id` 绑定该使命，`harness_session_id = null`，不 resume、不传历史）。
4. 写 `review_runs`（`status = "running"`，`isolation_json` 见 §5）。
5. 计算**零记忆 injection**（reviewer 身份：`memory_enabled: false`、`scopes: []`、`index_text: ""`、模板为固定「无记忆审查模式」说明、`degradation_labels: ["reviewer_no_memory"]`）。
6. 追加使命事件 `review.started`。

201 `freshEyesRunResponseSchema`：

```json
{
  "review_run": {
    "id": "rr_01",
    "mission_id": "m_01",
    "cycle_id": null,
    "reviewer_agent_id": "ag_review",
    "reviewer_session_id": "sess_review",
    "harness_id": "codex",
    "model": null,
    "status": "running",
    "isolation": {
      "fresh_session": true,
      "memory_injection": "none",
      "history_passed": false,
      "resume_disabled": true,
      "harness_auto_memory": "unknown",
      "project_instructions": "unknown",
      "degradation_labels": ["isolation_unverified", "native_memory_disable_pending"],
      "notes": "CT3：未注入历史/记忆；原生自动记忆/项目指令隔离按 NM0 矩阵逐家实测后更新标注"
    },
    "report_artifact_id": null,
    "report_summary": null,
    "started_at": "2026-12-19T10:20:00.000Z",
    "ended_at": null,
    "created_at": "2026-12-19T10:20:00.000Z"
  },
  "reviewer_agent_id": "ag_review",
  "reviewer_session_id": "sess_review",
  "injection": { "memory_enabled": false, "scopes": [], "index_text": "", "…": "…" }
}
```

#### 3.12 `POST /api/v1/missions/:id/fresh-eyes/:reviewRunId/report`

body = `reviewReportBodySchema`：`{ summary: string(1..4000), findings?: reviewFindingInputSchema[≤50]（默认 []） }`；finding = `{ title(1..200), category(1..80), severity(info|low|medium|high|critical), observation(1..4000), evidence?, impact?, suggestion?, confidence?(0..1) }`。

- 审查记录不存在或不属于该使命 → 404 `NXC-REVIEW-NOT_FOUND`；`status` 非 `running` / `pending`（**含重复提交**）→ 409 `NXC-REVIEW-INVALID_STATE`。
- 按 `finding_no = 1..n` 顺序写 `review_findings`（`disposition = "unreviewed"`），`review_runs.status → completed`、写 `report_summary` / `ended_at`，追加使命事件 `review.completed`。
- **报告先落盘，再交主 Agent 审核；CT3 不自动写入记忆。**

```json
{ "summary": "整体可用，两处风险。", "findings": [ { "title": "缺少 CAS 冲突测试", "category": "test", "severity": "medium", "observation": "…" } ] }
```
```json
{ "review_run": { "id": "rr_01", "status": "completed", "report_summary": "整体可用，两处风险。", "…": "…" } }
```

### 4. 工具协议语义（`nexus_memory.*`）

| 工具 | 输入 schema | 输出 | 权限 |
| --- | --- | --- | --- |
| `nexus_memory.index` | `{ scope_id, max_tokens?: 100..8000 }` | `memoryIndexSchema` | read |
| `nexus_memory.search` | `{ scope_id, query?(≤300, 默认 ""), type?, tag?, status?, limit?(1..50, 默认 10) }` | `memorySearchResultSchema`（`{ scope_id, items, total }`） | read |
| `nexus_memory.read` | `{ scope_id, entry_id }` | `memoryReadResultSchema`（`{ entry, revisions }`） | read |
| `nexus_memory.upsert` | `nxmCreateMemoryEntryBodySchema` | `upsertEntryResultSchema`（`{ entry, created, revision }`） | write |
| `nexus_memory.forget` | `{ scope_id, entry_id, reason(1..300), mode?("archive"\|"delete", 默认 archive) }` | `memoryForgetResultSchema`（`{ entry_id, mode, tombstone }`） | forget |
| `nexus_memory.propose_rule` | `{ scope_id, title(1..200), rationale(1..2000), proposed_rule(1..2000), source_entry_ids?(默认 []) }` | `memoryRuleProposalSchema` | write |

- **索引预算**：默认 1500 tokens，粗估 ≈ 4 字符/token；硬上限 **200 行**与 **25,000 字符**（取 `min(tokens*4, 25000)`）。分组优先级 `user > project > feedback > reference`，组内 `updated_at DESC, id DESC`；行格式 `- [<id 前 8 位>] <title>[ — <summary>][ [过期?]]`；超出预算即停并返回 `truncated: true`，**数据库不受影响**（其余条目经 search/read 获取）；未知 type 兜底输出，避免静默丢失。
- **搜索**：默认只返回 `status = "active"`（可显式传 `status`）；`query` 对 `title` / `summary` / `body_md` / `tags_json` 做 `LIKE … ESCAPE '\'`，**通配符已转义**（`\`→`\\`、`%`→`\%`、`_`→`\_`）；返回 `items`（最多 `limit`）与 `total`（过滤后总数）。
- **upsert**：`idempotency_key` 命中既有条目 → 幂等返回（`created: false`）；命中墓碑 → 409 防复活；否则 `revision = 1` 并写 revision 记录（`content_hash` = sha256(`{type,title,summary,body_md}`)）。**update 白名单**：`title` / `summary` / `body_md` / `type` / `tags` / `source_refs` / `confidence` / `verified_at` / `expires_at` / `status` / `idempotency_key` / `change_reason`（`scope_id` 与 `id` 不可改）。
- **敏感筛查（7 类模式）**：`sk-` 前缀密钥、`Bearer <token>`、`-----BEGIN … PRIVATE KEY-----`、`api_key|password|passwd|secret|token` 后接 `:`/`=` 与 ≥6 字符、`ghp_`、`AKIA`+16 位、JWT 片段（`eyJ…`）。对 `title` / `summary` / `body_md` 任一命中即 **400 `NXC-MEMORY-SENSITIVE-CONTENT`，内容不落库**，审计 detail `sensitive_content`。
- **forget**：`archive` → `status = archived` + `revision + 1`（可恢复 `active`）；`delete` → 写墓碑（含内部 `idempotency_key`）+ 删除条目行 + 保留 revisions，同幂等键再 upsert → 409 `NXC-MEMORY-CONFLICT`。
- **propose_rule**：只写 `memory_rules_proposals`（`status = "pending_approval"`），**不自动变成规则**，审批流转留后续。

### 5. Fresh-Eyes 零记忆隔离

- reviewer actor 任何记忆操作一律 **403 `NXC-MEMORY-ACCESS-DENIED`**，访问事件 detail `reviewer_no_memory`（含 `listScopes`）。
- reviewer 的 injection **不包含任何 scope / 索引 / 条目 / canary 文本**：`scopes: []`、`index_text: ""`、`memory_enabled: false`、模板为固定说明常量。
- `review_runs.isolation` 固定标注：`fresh_session: true`、`memory_injection: "none"`、`history_passed: false`、`resume_disabled: true`、`harness_auto_memory: "unknown"`、`project_instructions: "unknown"`，`degradation_labels: ["isolation_unverified", "native_memory_disable_pending"]`。**真实原生记忆关闭的实测结果以 CT3-BE-06 与能力矩阵为准，未实测项保持 `pending`，不得写成已验证。**
- 报告先落盘（`review_findings` + `review_runs` completed），再交主 Agent 审核；**不自动写入记忆**。

### 6. 事件

- `mission.event` WS 消息实时广播 `review.started`（data `{ review_run, reviewer_agent_id, reviewer_session_id }`）与 `review.completed`（data `{ review_run, findings_count }`）；两者同时进入使命事件流（`GET /api/v1/missions/:id/events?after_seq=&limit=` 可分页、跨重启保留）。
- NexusMemory 自身审计走独立表 `memory_access_events`，**不写会话 `events` 表、不进 WS 事件流**。

### 7. NM2 原生记忆控制 + 运行时隔离（CT3-BE-06，D-041 / D-042）

- **注入链路**：`AdapterRunInput.memory_injection?: MemoryInjection | null`（可选，不改 `ADAPTER_PROTOCOL_VERSION`）← `SessionRuntime` 可选 `memoryInjection` provider ← `app.ts` 接线：
  - 普通会话 → `buildInjection(memory, { kind: "session", id })`；
  - 会话 id 命中 `review_runs.reviewer_session_id` → `buildInjection(memory, { kind: "reviewer", id: reviewer_agent_id })`（零记忆模板）；
  - provider 抛异常 → 降级为 `memory_enabled: false` + 空模板/索引 + `degradation_labels: ["memory_unavailable"]`，不吞掉会话主流程。
- **cc-haha**：传了 `memory_injection` 时，本轮受管临时 `--settings` 追加 `autoMemoryEnabled: false`、`autoDreamEnabled: false`、`env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1"`；注入文本 = `instruction_template` + `## NexusMemory 索引` + `index_text`（`memory_enabled: false` 时**不拼索引**），以 `---` 分隔置于用户消息之前作为提示前缀；隔离 `CLAUDE_CONFIG_DIR = <dataDir>/harness/cc-haha/home`（`defaultAdapters` 启用），`GROK_OAUTH_FILE` 仅**路径引用**，不读内容、不复制。
- **codex**：受管启动参数 `app-server --disable memories -c features.memories=false`；注入只走 `thread/start` / `thread/resume` 的 `developerInstructions`（**不设 `baseInstructions`、不改 `turn/start` 用户文本**）；隔离 `CODEX_HOME = <dataDir>/harness/codex/home`（`defaultAdapters` 启用）；`describe()` **只 stat 受管 home 的 `auth.json` 是否存在且非空，不读内容**；未登录时提示官方 `CODEX_HOME=<dir> codex login`，**不复制凭据**。
- **注入 / 隔离 manifest**：`<dataDir>/memory/injection-manifest.json`（`version: 1`，原子写入，只保留最近 **100** 条）。字段：`adapter` / `adapter_version` / `profile` / `method` / `target_paths` / `original_hash` / `generated_hash` / `injection_sha256` / `template_sha256` / `index_sha256` / `disabled_switches` / `isolation { mechanism: managed_config_dir | managed_home | none, path, user_global_config_untouched: true }` / `global_config_touched: false` / `restore_action` / `applied_at`。**这是本地文件，不是 HTTP 端点。**
- **其余 5 家（claude-code / dsh / hermes / mcode / antigravity）**：DSH / Hermes 经各自配置 home；claude-code 走 `CLAUDE_CONFIG_DIR=<dataDir>/harness/claude-code/home`、mcode 走 `MINIMAX_DATA_DIR=<dataDir>/harness/mcode/home`（CT3-BE-08 已接入，未真实登录/实测）；antigravity 隔离机制 pending。**不得宣称七家全部隔离。**

### 8. 未包含 / 后续

- 真实 harness 注入、原生记忆关闭 canary 的**真实结果**以 `docs/NEXUSMEMORY_NM0_CAPABILITY_MATRIX.md` 与 `docs/VERIFICATION_CT3.md` 当前记录为准；矩阵未标 `verified` 的项**不得写成已验证**，本节只描述实现与待验证项。
- antigravity 运行时隔离机制待定；claude-code / mcode 隔离未真实登录验证；`harness_auto_memory` / `project_instructions` 的实测升级标注。
- 自动提取队列 / AutoDream 周期整理 / 预算计费（CT4 / NM3）。
- 记忆管理 UI 与会话按钮（CT5 / NM5）。
- MCP server / 受控 CLI 可执行桥（当前只有 HTTP 工具桥，harness 侧进程桥未接入）。
- 向量检索、跨机器同步未做。
- 旧记忆导入的「AI 整理归类」在 CT3 只有启发式建议（`suggested_type` / `suggested_scope_kind`），由用户逐项确认与编辑后导入；AI 归类增强留后续。

## v1 追加：可替换 UI 包与 UI Host（UI Pack SDK v1）

> 决策：D-045；制作指南与格式规范：`docs/UI_PACK_SPEC.md`。实现：`packages/contracts/src/ui-pack.ts`、`apps/server/src/ui-packs/{service,zip,sdk-source}.ts`、`apps/server/src/routes.ts`（`registerUiPackRoutes`）、`apps/desktop/renderer/host.html` + `src/host/**`；示例包：`examples/ui-packs/hello-pack/`。本节按已实现的路由与契约核对；消息协议、SDK API 与 Host 流程以 `docs/UI_PACK_SPEC.md` 为准。

### 兼容声明

- `API_VERSION = "1.0.0"`、`ADAPTER_PROTOCOL_VERSION = 1` **不变**；既有 v1 端点、字段、事件与错误码语义不变，本节全部为**追加**。
- 新契约模块 `packages/contracts/src/ui-pack.ts`（由 `packages/contracts/src/index.ts` 全量导出）：
  - 常量：`UI_PACK_SCHEMA_VERSION = 1`、`UI_PACK_PROTOCOL_VERSION = 1`、`UI_PACK_MANIFEST_FILE = "nexus-ui-pack.json"`、`UI_PACK_HOST_VERSION = "0.1.0"`、`UI_PACK_CAPABILITIES`（`api` / `events` / `storage` / `notifications` / `external-links`）、`UI_PACK_SOURCES`（`builtin` / `zip` / `directory`）、`UI_PACK_BRIDGE_CHANNELS`（`session` / `team` / `mission`）、`UI_PACK_RPC_METHODS`（`GET` / `POST` / `PATCH` / `PUT` / `DELETE`）。
  - Schema / 类型：清单 `uiPackManifestSchema`（严格 JSON，未知字段拒绝；`entry` 为 `.html` 安全相对路径；`id` 匹配 `^[a-z0-9][a-z0-9._-]{1,63}$` 且不得为 `nexus-default`；`meta` ≤ 32768 字符）、`uiPackBootSchema`、`uiPackCapabilitySchema`、`uiPackSourceSchema`、`uiPackIdSchema`、`uiPackVersionSchema`、`uiPackSafeRelativePathSchema`；管理视图 `uiPackViewSchema` / `UiPackView`、`uiPackBootViewSchema`、`uiPackActiveSchema` / `UiPackActive`；管理 API `uiPackListResponseSchema`、`uiPackActiveResponseSchema`、`uiPackImportBodySchema`、`uiPackImportResponseSchema`、`uiPackActivateResponseSchema`、`uiPackReloadResponseSchema`、`uiPackDeleteResponseSchema`；桥上下文 `uiPackHostContextSchema` / `UiPackHostContext`、`uiPackBridgeChannelSchema`、`uiPackRpcMethodSchema`。
- `errors.ts`：`ERROR_AREAS` 新增 `UI_PACK` 分区，新增 3 个错误码：

| 错误码 | HTTP | 含义 |
| --- | --- | --- |
| `NXC-UI_PACK-NOT_FOUND` | 404 | UI 包或包内资源不存在（含目录导入时 `source_path` 指向的目录不存在） |
| `NXC-UI_PACK-INVALID` | 400 | 清单 / ZIP / 请求体 / 包内容不合法，或对内置包执行不允许的操作（删除、服务端重载） |
| `NXC-UI_PACK-CONFLICT` | 409 | UI 包状态冲突（契约已定义并映射 409，当前管理端点未直接抛出，预留给宿主/管理冲突场景） |

- 内置包 `nexus-default` 常量（`BUILTIN_UI_PACK_ID` / `BUILTIN_UI_PACK_VERSION` / `BUILTIN_UI_PACK_ENTRY_URL`）：`id: "nexus-default"`、`name: "默认界面（内置）"`、`version: "0.1.0"`、`description: "NexusCore 内置默认界面（现有 renderer）"`、`author: "NexusCore"`、`builtin: true`、`source: "builtin"`、`entry: "index.html"`、`entry_url: "/index.html"`、`generation: 1`、`ui_protocol: 1`、`capabilities` 为全部 5 项、`boot: { timeout_ms: 15000, background: "#0b0f14" }`、`start_path: null`、`icon: null`、`manifest: null`、`size_bytes: 0`、`updated_at: "2026-12-19T00:00:00.000Z"`。内置包始终出现在列表首位；不可 `DELETE`、不可 `reload`（均 400 `NXC-UI_PACK-INVALID`）；当前激活包被删除时 `active_id` 自动回退为 `nexus-default`。

### 端点（8 个）

管理端点均走既有 `/api/` Bearer 鉴权；**鉴权豁免仅限**以下两类 `GET` 请求（供 iframe 直接加载 SDK 与包资源）：`/api/v1/ui-packs/_sdk/nexus-ui.js`，以及匹配 `^\/api\/v1\/ui-packs\/[a-z0-9][a-z0-9._-]*\/files\/.+` 的路径；其余任何方法/路径（含 `POST /import`、`activate`、`reload`、`DELETE`、`GET /api/v1/ui-packs`、`GET /api/v1/ui-packs/active`）均要求 `Authorization: Bearer <token>`，缺失或错误 → 401 `NXC-AUTH-UNAUTHORIZED`。

| 方法 | 路径 | 请求 | 成功响应 | 常见错误 |
| --- | --- | --- | --- | --- |
| GET | `/api/v1/ui-packs` | — | 200 `{ active_id, packs: UiPackView[] }`（含内置包） | 401 |
| GET | `/api/v1/ui-packs/active` | — | 200 `{ active: UiPackActive }` | 401 |
| POST | `/api/v1/ui-packs/import` | JSON `{ source_path }`（目录绝对路径）；或 `Content-Type: application/zip` / `application/octet-stream` 原始 ZIP 二进制（≤ 100 MiB） | 新建 201 / 覆盖同名 id 200：`{ pack: UiPackView, replaced: boolean }` | 400 `NXC-UI_PACK-INVALID`（Content-Type / ZIP / 清单 / 内容不合法），404 `NXC-UI_PACK-NOT_FOUND`（目录不存在） |
| POST | `/api/v1/ui-packs/:id/activate` | — | 200 `{ active: UiPackActive }` | 404 `NXC-UI_PACK-NOT_FOUND` |
| POST | `/api/v1/ui-packs/:id/reload` | — | 200 `{ pack: UiPackView }`（目录来源重新读取目录；ZIP 来源仅递增 generation） | 404 `NXC-UI_PACK-NOT_FOUND`；内置包或目录来源已不可用 400 `NXC-UI_PACK-INVALID` |
| DELETE | `/api/v1/ui-packs/:id` | — | 200 `{ deleted: true, active_id }`（删除 active 时 `active_id` 回退 `nexus-default`） | 404 `NXC-UI_PACK-NOT_FOUND`；内置包 400 `NXC-UI_PACK-INVALID` |
| GET | `/api/v1/ui-packs/:id/files/*` | —（**免 Bearer**） | 200 包内静态文件字节流 | 不存在 / 路径不合法 / 内置包：404 `NXC-UI_PACK-NOT_FOUND` |
| GET | `/api/v1/ui-packs/_sdk/nexus-ui.js` | —（**免 Bearer**） | 200 官方 SDK 脚本（`sdk-source.ts` 内嵌 `NEXUS_UI_SDK_SOURCE`） | — |

#### 示例与错误码

```json
POST /api/v1/ui-packs/import
Content-Type: application/json

{ "source_path": "C:/work/NexusCore/examples/ui-packs/hello-pack" }

201
{ "pack": { "id": "com.nexuscore.example.hello", "name": "Hello Pack", "version": "1.0.0",
    "description": "官方示例 UI 包：启动动画 + 自有路由 + 动态加载 + Bridge API",
    "author": "NexusCore", "builtin": false, "entry": "index.html", "ui_protocol": 1,
    "capabilities": ["api", "events", "storage", "notifications", "external-links"],
    "boot": { "timeout_ms": 10000, "background": "#0b0f14" }, "start_path": "#/home",
    "icon": "icon.svg", "source": "directory", "size_bytes": 25893, "generation": 1,
    "installed_at": "2026-12-19T10:00:00.000Z", "updated_at": "2026-12-19T10:00:00.000Z",
    "source_path": "C:\\work\\NexusCore\\examples\\ui-packs\\hello-pack" },
  "replaced": false }
```

```http
POST /api/v1/ui-packs/import
Content-Type: application/zip

<hello-pack.zip 原始字节>
```

```json
201
{ "pack": { "id": "com.nexuscore.example.hello", "source": "zip", "source_path": null, "generation": 1, "…": "…" },
  "replaced": false }
```

覆盖同名 id 时返回 `200` 且 `replaced: true`（`generation` 递增、`source` 变为本次导入来源）。

```json
POST /api/v1/ui-packs/com.nexuscore.example.hello/activate

200
{ "active": { "id": "com.nexuscore.example.hello", "builtin": false, "name": "Hello Pack", "version": "1.0.0",
    "entry_url": "/api/v1/ui-packs/com.nexuscore.example.hello/files/index.html?gen=1",
    "generation": 1, "ui_protocol": 1, "start_path": "#/home",
    "capabilities": ["api", "events", "storage", "notifications", "external-links"],
    "boot": { "timeout_ms": 10000, "background": "#0b0f14" }, "source": "directory",
    "size_bytes": 25893, "updated_at": "2026-12-19T10:00:00.000Z", "manifest": { "…": "…" } } }
```

```http
GET /api/v1/ui-packs/com.nexuscore.example.hello/files/app.js?gen=1

200 OK
Content-Type: text/javascript
Content-Length: 12473
Cache-Control: no-store
Access-Control-Allow-Origin: *
Cross-Origin-Resource-Policy: cross-origin
X-Content-Type-Options: nosniff

<app.js 内容>
```

```http
GET /api/v1/ui-packs/_sdk/nexus-ui.js

200 OK
Content-Type: text/javascript; charset=utf-8
Cache-Control: no-store
Access-Control-Allow-Origin: *
X-Content-Type-Options: nosniff

<官方 SDK 源码>
```

```json
POST /api/v1/ui-packs/com.nexuscore.example.hello/reload

200
{ "pack": { "id": "com.nexuscore.example.hello", "name": "Hello Pack", "version": "1.0.0",
    "source": "directory", "generation": 2, "size_bytes": 25893, "…": "…" } }
```

```json
DELETE /api/v1/ui-packs/com.nexuscore.example.hello

200
{ "deleted": true, "active_id": "nexus-default" }
```

失败响应使用统一错误信封，例如清单不合法：

```json
400
{ "error": { "code": "NXC-UI_PACK-INVALID", "message": "清单不合法: …",
  "hint": "按 docs/UI_PACK_SPEC.md §3.2 修正 nexus-ui-pack.json",
  "details": { "issues": ["…"] } } }
```

### 文件服务与安全

- `GET /api/v1/ui-packs/:id/files/*`：免 Bearer、只读、仅限该包当前 generation 目录；路径拒绝 NUL、反斜杠、开头 `/`、盘符、空段、`.`、`..`，解析结果必须位于包目录内且为普通文件；`nexus-default` 无包目录（返回 404）。响应头 `Content-Type`（按扩展名映射，未知回退 `application/octet-stream`）、`Content-Length`、`Cache-Control: no-store`、`Access-Control-Allow-Origin: *`、`Cross-Origin-Resource-Policy: cross-origin`、`X-Content-Type-Options: nosniff`。
- `GET /api/v1/ui-packs/_sdk/nexus-ui.js`：免 Bearer；`Content-Type: text/javascript; charset=utf-8`、`Cache-Control: no-store`、`Access-Control-Allow-Origin: *`、`X-Content-Type-Options: nosniff`。

### 数据与限制

- 索引：`<dataDir>/ui-packs/index.json`（`schema_version: 1`、`active_id`、`packs`、`updated_at`；每条记录 = `UiPackView` + `dir` + `manifest`）；先写 `index.json.tmp` 再原子 rename；索引损坏/字段非法时重置为空并回退 `nexus-default`。
- 包文件：`<dataDir>/ui-packs/packs/<id>/<generation>/`；ZIP 同名覆盖或目录 reload 生成新 generation，成功后清理旧 generation；staging 目录 `packs/_staging-<id>` 失败时清理，不破坏已安装版本。
- ZIP 限制：仅未加密、非 ZIP64（亦不支持分卷）的 store(0) / deflate(8)；条目 ≤ 2000、单文件解压后 ≤ 25 MiB、总解压 ≤ 100 MiB、ZIP 本体 ≤ 100 MiB；声明大小与实际解压大小必须一致；禁止可执行/脚本宿主扩展名、符号链接、zip-slip、重复条目、非法路径；违反任一条整包拒绝、不落盘半成品（400 `NXC-UI_PACK-INVALID`）。支持 ZIP 根直接含 `nexus-ui-pack.json` 或唯一顶层目录包裹。
- 目录导入：同样适用条目数/单文件/总大小限制；拒绝符号链接与非普通文件；忽略 `.DS_Store` 与 `__MACOSX`；记录 `source_path` 供 `reload` 重新读取目录（目录被移动/删除后 reload 报 400 `NXC-UI_PACK-INVALID`）。
- 清单：`uiPackManifestSchema` 严格校验（未知字段拒绝）；`entry` 指向的文件必须存在且非空，`icon` 声明时必须存在，`id` 不得为 `nexus-default`。

### UI Host 与桥协议

宿主加载器、沙箱 iframe、`postMessage` 消息协议（`nexus:*`）、官方 SDK（`window.NexusUI`）API、启动动画/动态加载/热切换（约 1.5 秒轮询 `GET /api/v1/ui-packs/active`）与包管理器流程，均以 `docs/UI_PACK_SPEC.md`（§4–§8）为准，本节不重复。

## v1 追加：CT4 使命循环与团队执行 / Agent 绑定 / 记忆自动化（NexusMemory NM3–NM4）

> 规格：`docs/CT4_SPEC.md`；决策：`docs/PRODUCT_DECISIONS.md` D-040 / D-041 / D-042 / D-044；验证记录：`docs/VERIFICATION_CT4.md`。实现：`packages/contracts/src/ct/{lead-plan,agent,mission-api,review}.ts`、`packages/contracts/src/nxm/{entries,automation}.ts`、`packages/contracts/src/errors.ts`、`apps/server/src/memory/{store,service,provisioning,model-runner,automation}.ts`、`apps/server/src/missions/{agents,executor,service,worker,fresh-eyes}.ts`、`apps/server/src/adapters/mock.ts`、`routes.ts`、`app.ts`。本节按已验收实现逐项核对，字段 / 默认值 / 状态码 / 错误码均以源码为准。

### 1. 兼容声明

- `API_VERSION = "1.0.0"`、`ADAPTER_PROTOCOL_VERSION = 1` **不变**；既有 v1 端点、字段、事件与错误码语义不变，本节全部为**追加**。
- 契约模块：
  - **新增** `packages/contracts/src/ct/lead-plan.ts`：`LEAD_ASSESSMENT_STATUSES`、`LEAD_TASK_PRIORITIES`、`leadAssessmentSchema`、`leadTaskPlanSchema`、`leadMemoryUpdateSchema`、`leadBudgetRequestSchema`、`leadCyclePlanSchema` 及类型；
  - **新增** `packages/contracts/src/nxm/automation.ts`：`MEMORY_JOB_KINDS`、`MEMORY_JOB_STATUSES`、`MEMORY_DREAM_RUN_STATUSES`、`MEMORY_AUTOMATION_DEFAULTS`、设置 / 提取 / Dream 计划 / 任务 / 运行报告 / 运行视图 / 请求响应与查询 schema；
  - **追加** `ct/agent.ts`：`changeAgentBindingBodySchema`；`ct/mission-api.ts`：`agentDetailResponseSchema`、`agentBindingChangeResponseSchema`；`ct/review.ts`：`disposeReviewFindingBodySchema`、`disposeReviewFindingResponseSchema`；`nxm/entries.ts`：`NXM_VALIDATION_STATUSES`、`nxmExperienceSchema`，并在创建 / 更新 / 视图条目中追加 `experience`；
  - 以上均由 `packages/contracts/src/index.ts` 全量导出（`export *`）。
- `errors.ts`：CT4 仅新增 **1** 个错误码（不新增 `ERROR_AREAS`）：

| 错误码 | HTTP | 含义 |
| --- | --- | --- |
| `NXC-AGENT-NOT-FOUND` | 404 | `GET /api/v1/agents/:agentId` 或 `PATCH /api/v1/agents/:agentId/binding` 指向的 agent 不存在 |

  其余复用既有错误码：`NXC-MISSION-INVALID_STATE`（409）、`NXC-REVIEW-NOT_FOUND`（404）、`NXC-MEMORY-SCOPE_NOT_FOUND`（404）、`NXC-MEMORY-NOT_FOUND`（404）、`NXC-MEMORY-CONFLICT`（409）、`NXC-MEMORY-SENSITIVE_CONTENT`（400）、`NXC-VALIDATION-INVALID_REQUEST`（400）、`NXC-AUTH-UNAUTHORIZED`（401）。
- `MISSION_EVENT_TYPES` 仍为 **32** 个冻结值，**未新增**事件类型；CT4 复用既有事件：`task.assigned`、`memory.updated`、`decision.requested`、`budget.increase_requested`、`cycle.checkpointed`、`cycle.completed`、`cycle.failed`、`mission.completed`、`wake.scheduled`（团队任务 / 消息事件仍走 `team.event`）。
- 存储迁移：主库（`<dataDir>/state.sqlite3`）迁移仍为 **v5**（未改动）；NexusMemory 独立库 `<dataDir>/memory/memory.sqlite3` 迁移由 v1 升 **v2**（幂等，重开不重复执行）：
  - `ALTER TABLE memory_entries ADD COLUMN experience_json TEXT`；
  - `CREATE TABLE memory_jobs`（`id` PK、`kind`、`scope_id`、`mission_id`、`agent_id`、`cycle_id`、`status`、`idempotency_key` UNIQUE、`payload_json`、`result_json`、`error_json`、`attempts` DEFAULT 0、`max_attempts` DEFAULT 2、`lease_owner`、`lease_expires_at`、`budget_entry_id`、`created_at`、`updated_at`、`started_at`、`ended_at`；索引 `(status, created_at)`、`(scope_id, kind, created_at)`）；
  - `CREATE TABLE memory_dream_runs`（`id` PK、`scope_id`、`job_id`、`status`、`report_json`、`snapshot_json`、`created_at`、`started_at`、`ended_at`、`rolled_back_at`；索引 `(scope_id, created_at)`、`(job_id)`）；
  - `CREATE TABLE memory_settings`（`key` PK、`value_json`、`updated_at`；自动化设置存于单个 key `"automation"`）。
- `MissionWorkerOptions` 追加可选 `cycleExecutor?: { run(mission, cycle, trigger): Promise<void> }`；`runStubCycle` 改为调用 `MissionService.syncWakeSchedule`（CT1 占位周期行为不变，仅在未注入 `cycleExecutor` 或 `ct4.cycleExecutor === "stub"` 时保留为兼容回退）。

### 2. CT4 契约要点

#### 2.1 `ct/lead-plan.ts`

- 枚举：`LEAD_ASSESSMENT_STATUSES = ["on_track","at_risk","achieved","blocked"]`；`LEAD_TASK_PRIORITIES = ["low","medium","high","critical"]`。
- `leadAssessmentSchema`（strict）：`{ status: enum, progress_note: string(max 2000) default "", metric_updates: [{ name: string(1..120), current: string(max 300) }] default [] }`。
- `leadTaskPlanSchema`（strict）：`{ key: string(1..40), title: string(1..200), description: string(1..20000), acceptance: string(max 20000).nullable().optional(), priority: enum default "medium", depends_on: string(1..40)[] max 64 default [], assignee_member_id: string(1..120).nullable().optional(), writable_scope: string(1..)[] max 32 nullable optional, max_attempts: int 1..10 optional }`。
- `leadMemoryUpdateSchema`（strict）：`{ type: enum(MEMORY_ENTRY_TYPES), title: string(1..200), summary: string(1..500), body_md: string(1..20000), tags: string[] default [], experience: nxmExperienceSchema.nullable().optional() }`。
- `leadBudgetRequestSchema`（strict）：`{ amount_tokens: int positive, reason: string(1..1000) }`。
- `leadCyclePlanSchema`（strict；未知字段拒绝）：`{ schema_version: literal(1)（必须显式输出，无默认值）, summary: string(1..2000), assessment: leadAssessmentSchema, tasks: leadTaskPlanSchema[] max 20 default [], decisions: createDecisionBodySchema[] max 10 default [], budget_increase_request: leadBudgetRequestSchema.nullable() default null, memory_updates: leadMemoryUpdateSchema[] max 10 default [], next_wake_seconds: int positive nullable default null, complete: boolean default false }`。

#### 2.2 `nxm/entries.ts` 结构化经验

- `NXM_VALIDATION_STATUSES = ["unverified","observed","verified","disputed"]`。
- `nxmExperienceSchema`（strict，全部字段 optional，`null`/缺省均可）：`event`(≤1000)、`reason`(≤1000)、`outcome`(≤1000)、`rule`(≤2000)、`conditions`(≤1000)、`counterexample`(≤1000) 均可空；`validation_status?: enum(NXM_VALIDATION_STATUSES)`；`confidence?: number(0..1)|null`；`expires_at?: string|null`；`superseded_by?: string|null`。
- `nxmCreateMemoryEntryBodySchema` 与 `updateMemoryEntryBodySchema` 追加可选 `experience: nxmExperienceSchema.nullable().optional()`（更新省略 = 保留原值，`null` = 清空）；`nxmEntrySchema`（视图）追加 `experience: nxmExperienceSchema.nullable().optional()`（契约字段为兼容旧输出设为可选；**服务端当前始终输出** `experience: null | 对象`，缺失/空串输出 `null`）。
- 敏感筛查同时扫描 `JSON.stringify(experience)`（命中仍 400 `NXC-MEMORY-SENSITIVE_CONTENT`）。

#### 2.3 `ct/agent.ts` / `ct/mission-api.ts` / `ct/review.ts`

- `changeAgentBindingBodySchema`（strict）：`{ harness_id: string(1..80), model?: string|null, effort?: string|null, permission_mode?: string|null, harness_slot?: string|null, harness_profile?: string|null, workspace_path?: string|null, reason?: string(1..500) }`。
- `agentDetailResponseSchema`（strict）：`{ agent: agentSchema, binding: agentBindingSchema.nullable() }`。
- `agentBindingChangeResponseSchema`（strict）：`{ agent: agentSchema, binding: agentBindingSchema, session: sessionViewSchema }`。
- `disposeReviewFindingBodySchema`（strict）：`{ disposition: enum(FINDING_DISPOSITIONS), disposition_reason: string(max 1000).nullable().optional(), sediment_to_memory: boolean default false }`。
- `disposeReviewFindingResponseSchema`（strict）：`{ finding: reviewFindingSchema, memory_entry: nxmEntrySchema.nullable() }`。

#### 2.4 `nxm/automation.ts`

- 枚举：`MEMORY_JOB_KINDS = ["extract","dream"]`；`MEMORY_JOB_STATUSES = ["pending","running","completed","failed","cancelled","skipped"]`；`MEMORY_DREAM_RUN_STATUSES = ["pending","running","completed","failed","cancelled"]`。
- `MEMORY_AUTOMATION_DEFAULTS`（D-044：提取与整理默认开启，不设额外单次 / 每日限额）：

| 字段 | 默认值 |
| --- | --- |
| `extract_enabled` | `true` |
| `dream_enabled` | `true` |
| `dream_min_interval_hours` | `24` |
| `dream_min_sessions` | `5` |
| `dream_paused_scopes` | `[]` |
| `extract_harness` / `extract_model` / `dream_harness` / `dream_model` | `null` |
| `extract_reserve_tokens` | `50000` |
| `dream_reserve_tokens` | `200000` |

- `memoryAutomationSettingsSchema`（strict）：上述 11 个字段完整视图（`dream_min_interval_hours: number>=0`、`dream_min_sessions: int>=1`、`extract_reserve_tokens/dream_reserve_tokens: int>=0`，harness/model 为 `string|null`）。
- `memoryAutomationSettingsPatchSchema`（strict，全部字段 optional，且至少提供一个字段）；`memorySettingsResponseSchema`（strict）：`{ settings }`。
- `memoryExtractResultSchema`（strict）：`{ candidates: array(候选对象 | null).max(20).default([]) }`；候选对象（strict）：`{ type: enum(MEMORY_ENTRY_TYPES), title(1..200), summary(1..500), body_md(1..20000), tags: string[] default [], experience: nxmExperienceSchema.nullable().optional() }`；`null` 候选计入 `skipped`。
- `memoryDreamPlanSchema`（strict）：`{ summary(1..2000), merged: [{ source_entry_ids: string[] min 1, type: enum(MEMORY_ENTRY_TYPES), title(1..200), summary(1..500), body_md(1..20000), tags: string[] default [] }] max 10 default [], archived: [{ entry_id: string, reason: string(1..500) }] max 20 default [], conflicts: [{ entry_ids: string[] min 1, note: string(1..1000) }] max 20 default [] }`。
- `memoryJobSchema`（视图，strict）：`{ id, kind, scope_id|null, mission_id|null, agent_id|null, cycle_id|null, status, idempotency_key, attempts, max_attempts, budget_entry_id|null, result: record|null, error: string|null, created_at, updated_at, started_at|null, ended_at|null }`。
- `memoryDreamReportSchema`（视图，strict）：`{ summary, created_entry_ids: string[], archived_entry_ids: string[], conflicts: [{ entry_ids: string[], note }], skipped: string[], tokens: int|null, usage_source: enum(USAGE_SOURCES)|null, rollback: { at, restored: string[], archived: string[], skipped: string[] }|null }`。
- `memoryDreamRunSchema`（视图，strict）：`{ id, scope_id, job_id, status, report: memoryDreamReportSchema|null, created_at, started_at|null, ended_at|null, rolled_back_at|null }`。
- 请求 / 响应 / 查询：`createDreamBodySchema`（strict）`{ reason?: string(1..500) }`；`memoryDreamRunResponseSchema` `{ dream_run }`；`memoryDreamRunListResponseSchema` `{ dream_runs }`；`memoryJobsListResponseSchema` `{ jobs }`；`memoryJobsQuerySchema`（strict）`{ kind?: MEMORY_JOB_KINDS, status?: MEMORY_JOB_STATUSES, scope_id?: string, limit: 1..200 default 50 }`。

### 3. 新增 HTTP 端点（CT4 实际注册 11 个）

全部位于 `/api/v1`，受既有 `/api/` Bearer 钩子保护：**无 token → 401 `NXC-AUTH-UNAUTHORIZED`**；请求体 / 查询参数非法 → 400 `NXC-VALIDATION-INVALID_REQUEST`（`routes.ts` 中 `registerAgentRoutes`、disposition 路由、`registerMemoryAutomationRoutes`）。

| # | 方法与路径 | 请求 | 成功响应 | 常见错误 |
| --- | --- | --- | --- | --- |
| 1 | `GET /api/v1/agents/:agentId` | — | 200 `agentDetailResponseSchema`（`{ agent, binding\|null }`） | 404 `NXC-AGENT-NOT-FOUND` |
| 2 | `PATCH /api/v1/agents/:agentId/binding` | `changeAgentBindingBodySchema` | 200 `agentBindingChangeResponseSchema`（`{ agent, binding, session }`） | 404 `NXC-AGENT-NOT-FOUND`；409 `NXC-MISSION-INVALID_STATE`；400 校验；harness 未注册 / 未就绪按 `runtime.createSession` 既有错误冒泡（如 404 `NXC-HARNESS-NOT_FOUND`、409 `NXC-HARNESS-NOT_INSTALLED` / `NXC-HARNESS-NOT_LOGGED_IN`、403 `NXC-HARNESS-BLOCKED`）且不改动旧绑定 |
| 3 | `POST /api/v1/missions/:id/fresh-eyes/:reviewRunId/findings/:findingId/disposition` | `disposeReviewFindingBodySchema` | 200 `disposeReviewFindingResponseSchema`（`{ finding, memory_entry\|null }`） | 404 `NXC-REVIEW-NOT_FOUND`；400 校验 / `NXC-MEMORY-SENSITIVE_CONTENT` |
| 4 | `GET /api/v1/memory/automation/settings` | — | 200 `{ settings }` | 401 |
| 5 | `PATCH /api/v1/memory/automation/settings` | `memoryAutomationSettingsPatchSchema`（至少 1 个字段） | 200 `{ settings }` | 400 校验 |
| 6 | `GET /api/v1/memory/automation/jobs?kind=&status=&scope_id=&limit=` | `memoryJobsQuerySchema`（`limit` 1..200 默认 50） | 200 `{ jobs: MemoryJob[] }` | 400 查询不合法 |
| 7 | `POST /api/v1/memory/scopes/:scopeId/dreams` | `createDreamBodySchema`（缺省 `{}`） | **202** `{ dream_run }`（已有 active dream job 时返回既有 run） | 404 `NXC-MEMORY-SCOPE_NOT_FOUND`；400 校验 |
| 8 | `GET /api/v1/memory/scopes/:scopeId/dreams?limit=` | `limit` 1..100 默认 20 | 200 `{ dream_runs: MemoryDreamRun[] }` | 404 `NXC-MEMORY-SCOPE_NOT_FOUND`；400 `limit` 非法 |
| 9 | `GET /api/v1/memory/dreams/:dreamId` | — | 200 `{ dream_run }` | 404 `NXC-MEMORY-NOT_FOUND` |
| 10 | `POST /api/v1/memory/dreams/:dreamId/cancel` | — | 200 `{ dream_run }`（status `cancelled`） | 404 `NXC-MEMORY-NOT_FOUND`；409 `NXC-MEMORY-CONFLICT`（已终态） |
| 11 | `POST /api/v1/memory/dreams/:dreamId/rollback` | — | 200 `{ dream_run }`（`report.rollback` 填值且 `rolled_back_at` 非空） | 404 `NXC-MEMORY-NOT_FOUND`；409 `NXC-MEMORY-CONFLICT`（非 `completed`、已回滚或缺少快照） |

#### 3.1 精简示例

`GET /api/v1/agents/:agentId`（无 active 绑定时 `binding: null`）：

```json
{
  "agent": {
    "id": "agt_lead", "mission_id": "msn_01", "role": "lead", "name": "主 Agent",
    "status": "active", "behavior_tendency": null, "memory_scope": "mission",
    "current_binding_id": "bind_02", "created_at": "2026-12-19T10:00:00.000Z", "updated_at": "2026-12-19T10:05:00.000Z"
  },
  "binding": {
    "id": "bind_02", "agent_id": "agt_lead", "mission_id": "msn_01", "harness_id": "mock",
    "model": "mock-think", "effort": "high", "permission_mode": null, "harness_slot": null,
    "harness_profile": null, "session_id": "sess_new", "status": "active",
    "created_at": "2026-12-19T10:05:00.000Z", "retired_at": null
  }
}
```

`PATCH /api/v1/agents/:agentId/binding`（换绑：旧 binding `retired`；新会话 `mission_id` 绑定且 `harness_session_id: null`；保留 `agent.id` 与既有授权记忆）：

```json
{ "harness_id": "mock", "model": "mock-think", "effort": "high", "reason": "切换模型" }
```

```json
{
  "agent": { "id": "agt_lead", "current_binding_id": "bind_03", "…": "…" },
  "binding": { "id": "bind_03", "harness_id": "mock", "model": "mock-think", "effort": "high", "session_id": "sess_new", "status": "active", "retired_at": null, "…": "…" },
  "session": { "id": "sess_new", "title": "使命主控 · 示例使命", "harness": "mock", "harness_session_id": null, "mission_id": "msn_01", "status": "idle", "…": "…" }
}
```

`POST /api/v1/missions/:id/fresh-eyes/:reviewRunId/findings/:findingId/disposition`：

```json
{ "disposition": "adopt", "disposition_reason": "采纳并沉淀", "sediment_to_memory": true }
```

```json
{
  "finding": { "id": "fnd_01", "disposition": "adopt", "disposition_reason": "采纳并沉淀", "…": "…" },
  "memory_entry": { "id": "mem_01", "scope_id": "scope_mission_msn_01", "type": "feedback", "status": "active", "tags": ["fresh-eyes", "review"], "source_refs": ["rev_01", "fnd_01"], "experience": null, "…": "…" }
}
```

`GET/PATCH /api/v1/memory/automation/settings`：

```json
{
  "settings": {
    "extract_enabled": true, "dream_enabled": true, "dream_min_interval_hours": 24,
    "dream_min_sessions": 5, "dream_paused_scopes": [], "extract_harness": null,
    "extract_model": null, "dream_harness": null, "dream_model": null,
    "extract_reserve_tokens": 50000, "dream_reserve_tokens": 200000
  }
}
```

```json
PATCH /api/v1/memory/automation/settings
{ "dream_min_sessions": 3, "dream_harness": "mock" }
```

`GET /api/v1/memory/automation/jobs?kind=extract&status=completed&scope_id=scope_mission_msn_01&limit=20`：

```json
{
  "jobs": [
    {
      "id": "job_01", "kind": "extract", "scope_id": "scope_mission_msn_01", "mission_id": "msn_01",
      "agent_id": "agt_lead", "cycle_id": null, "status": "completed",
      "idempotency_key": "extract:turn:trn_01", "attempts": 1, "max_attempts": 2,
      "budget_entry_id": "entry_01", "result": { "created": 1, "updated": 0, "skipped": 0, "entry_ids": ["mem_02"] },
      "error": null, "created_at": "2026-12-19T10:06:00.000Z", "updated_at": "2026-12-19T10:06:02.000Z",
      "started_at": "2026-12-19T10:06:01.000Z", "ended_at": "2026-12-19T10:06:02.000Z"
    }
  ]
}
```

`POST /api/v1/memory/scopes/:scopeId/dreams` → `202`：

```json
{ "dream_run": { "id": "run_01", "scope_id": "scope_user_default", "job_id": "job_02", "status": "pending", "report": null,
  "created_at": "2026-12-19T10:10:00.000Z", "started_at": null, "ended_at": null, "rolled_back_at": null } }
```

完成后的 `dream_run`（回滚前 `rollback: null`；回滚后 `report.rollback = { at, restored, archived, skipped }` 且 `rolled_back_at` 非空）：

```json
{
  "dream_run": {
    "id": "run_01", "scope_id": "scope_user_default", "job_id": "job_02", "status": "completed",
    "report": {
      "summary": "模拟整理完成", "created_entry_ids": [], "archived_entry_ids": [], "conflicts": [],
      "skipped": [], "tokens": 777, "usage_source": "provider", "rollback": null
    },
    "created_at": "2026-12-19T10:10:00.000Z", "started_at": "2026-12-19T10:10:01.000Z",
    "ended_at": "2026-12-19T10:10:02.000Z", "rolled_back_at": null
  }
}
```

失败响应使用统一错误信封：

```json
{ "error": { "code": "NXC-AGENT-NOT-FOUND", "message": "Agent 不存在: agt_x", "hint": null, "details": {} } }
```

#### 3.2 端点行为要点

- **GET agent**：`binding` 取 `current_binding_id` 指向的 active 绑定；若缺失或非 active，回退取该 agent 所有 active 绑定中最新一条（`created_at DESC, id DESC`）；无 active 绑定返回 `null`。
- **PATCH binding（换绑，T12）**：要求 agent 存在（否则 404 `NXC-AGENT-NOT-FOUND`）、关联使命且使命非 `archived` / `completed`、agent `status === "active"` 且非 `temp_reviewer`（否则 409 `NXC-MISSION-INVALID_STATE`）。先按 `body.harness_id` 新建会话（title：lead = `使命主控 · <mission.title>`，member = `使命成员 · <agent.name>`；`model` / `effort` / `permission_mode` / `workspace_path` 取 body；`mission_id` 绑定、`harness_session_id: null`），失败时不改动任何旧状态。成功后：该 agent 所有旧 active binding → `retired`（写 `retired_at`）；插入新 active binding（保存 `harness_id` / `model` / `effort` / `permission_mode` / `harness_slot` / `harness_profile` / `session_id`）；更新 `agent.current_binding_id` 与 `updated_at`；为**新会话**授予 `scope_mission_<missionId>` 读 / 写授权（lead 同时授予其 agent scope 读 / 写；非 lead 额外授予自身 `scope_agent_<agentId>` 与使命 scope 读 / 写）。**旧会话保留不删除、不 resume，旧会话既有授权不撤销**；`agent_id` 与已授权记忆不变。`reason` 仅接收校验，不落库。
- **审查发现处置**：`review_run` 必须存在且 `mission_id` 匹配（否则 404 `NXC-REVIEW-NOT_FOUND`），finding 必须存在且同时属于该 `review_run_id` 与使命（否则 404）。`sediment_to_memory: true` 时**先**确保使命作用域（`scope_mission_<missionId>`，kind `mission`，名称 `使命：<title>`，已存在不覆盖）并写入 `type: "feedback"` 记忆（title = finding.title（截 200），summary = observation 压缩截 200 或 title，`body_md` 拼接 observation / 证据 / 影响 / 建议（截 20000），`tags: ["fresh-eyes","review"]`，`source_refs: [reviewRunId, findingId]`，幂等键 `review:<reviewRunId>:<finding_no>`，`change_reason: "review finding adopted"`，写者 `{kind:"owner"}`）；敏感（400 `NXC-MEMORY-SENSITIVE_CONTENT`）或冲突（409 `NXC-MEMORY-CONFLICT`）时直接报错，**finding 不更新、不留半状态**；随后更新 finding 的 `disposition` / `disposition_reason`（缺省 `null`）/ `updated_at`；写入成功时追加使命事件 `memory.updated`（data `{ source: "review_finding", review_run_id, finding_id, entry, scope_id }`，带 `review_run.cycle_id` / `reviewer_agent_id` 归属）。重复处置同一 `finding_no` 复用既有记忆条目（幂等），不沉淀时 `memory_entry: null` 且不追加事件。
- **设置**：`GET` 返回默认值 ← 构造选项（`settings` / `extractReserveTokens` / `dreamReserveTokens`）← 库中 `memory_settings.automation` 合并后的有效设置；`PATCH` 合并保存并返回最新设置。
- **任务列表**：按 `kind` / `status` / `scope_id` 过滤与 `limit` 截断（默认 50），非法枚举 / 越界 → 400；`result` 为 JSON 对象或 `null`，`error` 为错误文本或 `null`。
- **手跑 / 列表 / 查询 / 取消 / 回滚**：`POST .../dreams` 要求 scope 存在（否则 404 `NXC-MEMORY-SCOPE_NOT_FOUND`），即使 `dream_enabled=false` 或阈值不满足也允许（用户显式手跑）；同一 scope 已有 pending / running 的 dream job 时返回既有 run（不重复入队），否则创建新 job（幂等键 `dream:manual:<newId>`，payload `{ scope_id, trigger: "manual", reason }`）与 pending run 并返回 202。`GET .../dreams` 要求 scope 存在（否则 404），按 `limit`（默认 20，1..100）返回该 scope 的 run 列表。`GET .../dreams/:dreamId`、`cancel`、`rollback` 的 run 不存在 → 404 `NXC-MEMORY-NOT_FOUND`；取消仅允许 `pending` / `running`，否则 409 `NXC-MEMORY-CONFLICT`；回滚仅允许 `completed` 且 `rolled_back_at === null` 且快照存在，否则 409 `NXC-MEMORY-CONFLICT`（细节见 §6.3）。

### 4. 周期执行器语义（真实执行，替换 CT1 占位）

#### 4.1 装配与开关

- `createApp` **默认装配** `MissionCycleExecutor` 并注入 `MissionWorker`；`options.ct4?.cycleExecutor === "stub"` 时不注入（回退 CT1 占位周期 `runStubCycle`，行为与 CT1 一致）。`MissionWorker` 未收到 `cycleExecutor` 时同样走占位（兼容回退）。
- `options.ct4`：`{ lead?: { harness?, model?, effort?, permission_mode?, workspace_path? }, leadPlanReserveTokens?, cycleExecutor?: "real" | "stub", turnTimeoutMs?, pollIntervalMs? }`。
- `MissionCycleExecutor` 默认值：`leadPlanReserveTokens = 200000`、`turnTimeoutMs = 600000`、`pollIntervalMs = 20`。
- Lead 默认 harness 解析顺序：`options.ct4.lead.*` → 环境变量 `NEXUSCORE_CT_LEAD_HARNESS`（仅 harness）→ `"mock"`；**不会自动选真实 harness**。
- `AppHandle` 追加 `missionExecutor`、`agents`、`memoryProvisioner`、`memoryAutomation`、`memoryAutomationWorker`；`options` 追加 `ct4`、`nxmAutomation`（§6.6）。
- Worker 接入：`processMissionTriggers` / `tick` 改为 `async`；`beginCycle` 后先把其余 pending trigger 合并为 skipped（`wake.skipped` reason `coalesced`），再 `await cycleExecutor.run(begun.mission, cycle, first)`（或走 `runStubCycle`）。`run()` 内部已消化业务失败；若仍有未预期异常抛出，worker 兜底将 cycle 置 `failed`（reason `cycle_error`）、mission 若 `running` 回到 `ready`、首个 trigger 置 `skipped` 并发 `wake.skipped`（reason `cycle_error`），剩余 pending 保持 pending。启动恢复 `recover()` 语义与 CT1 一致。

#### 4.2 主流程（`run(mission, cycle, trigger)`）

1. 重新读取 mission / cycle；mission 为 `paused` / `archived` / `completed` 或 cycle 非 `running` → 直接返回，不写事件。
2. `agents.ensureLeadBinding(mission)`（失败 → 失败路径 `lead_binding_failed`）→ `agents.ensureMissionTeam(mission, lead)`（失败 → `team_setup_failed`）→ `provisioner.ensureMissionScopes(mission, { leadAgentId, leadAgentName, leadSessionId, teamId, teamMemberSessionIds: 团队全部成员的 session_id })`（失败 → `team_setup_failed`）。
3. 构建 Lead 提示词（**不含任何密钥**）：固定标记 `NEXUSCORE_LEAD_PLAN_V1`；使命契约摘要（title / purpose / objective / metrics / deadline / scope / non_goals / completion_policy / decision_authority / behavior_tendency / resource_strategy / wake_policy）；当前周期 `mission_id` / `cycle_no` / `trigger: kind=… source=…`；预算摘要（strategy / period / hard_limit_tokens / soft_limit_tokens / used_tokens / reserved_tokens / available_tokens / soft_limit_reached / hard_limit_reached）；上一已完成周期 `summary`（如有）；待处理决策数量与标题列表；团队成员 `[{ member_id, name, role, harness_id, model }]`；使命记忆索引（`memory.index({ kind: "agent", id: leadAgentId }, scope_mission_<missionId>, { maxTokens: 800 }).content`，失败时为空）；输出约束「只输出一个 ```json 代码块，不要输出其它内容」+ `leadCyclePlanSchema` 字段说明 + 「不要输出任何密钥或凭据」。
4. 预算预留（Lead 规划回合）：`budget.reserve(missionId, { tokens: leadPlanReserveTokens, agentId: leadAgentId, cycleId, source: "unknown" })`。`!reserve.ok` → `failCycle(cycle.id, { reason: "budget_exceeded", summary: "预算不足，未执行规划", missionStatus: "budget_blocked", nextWakeAt: null })` 并返回（不调用模型；reserve 内部已将使命置 `budget_blocked` 并发 `budget.exhausted`）。
5. `runtime.postMessage(leadSessionId, prompt)`：
   - 抛错（轮次未创建）→ `budget.release(missionId, reserve.entry.id)`；若为上游配额 / 封禁类错误（`NXC-HARNESS-BLOCKED`，或 `NXC-HARNESS-EXEC_FAILED` 且消息匹配 `/quota|额度|limit|429/i`）→ `budget.markUpstreamExhausted` + `failCycle({ reason: "upstream_quota", missionStatus: "budget_blocked", nextWakeAt: null })`；否则 `failCycle({ reason: "lead_turn_error", missionStatus: "sleeping", nextWakeAt: 下次唤醒 })`。
   - 轮询 `store.getTurn(turnId)` 至终态（每 `pollIntervalMs`；超过 `turnTimeoutMs` 则 `runtime.cancel(sessionId)` 并按超时失败处理）。
   - 终态非 `succeeded`（`failed` / `interrupted` / `cancelled` / 超时）：轮次已启动可能消耗 → `budget.settle`：`turn.usage_json` 可解析出用量（`total_tokens` 优先，否则 `input_tokens + output_tokens + cache_read_tokens + cache_write_tokens + reasoning_tokens` 已知分量求和）→ `{ tokens, source: "provider" }`；无法解析 → `{ source: "unknown" }`（按预留额保守结算，不记 0）。配额 / 封禁类 → `upstream_quota` + `budget_blocked` + `nextWakeAt: null`；否则 `lead_turn_timeout` 或 `lead_turn_failed` → `sleeping` + 下次唤醒。
   - 终态 `succeeded`：`budget.settle`（同上：已知 → `provider` 实际用量；未知 → `unknown` 按预留额）。
6. 等待轮次后复查 mission / cycle：若 mission 停止态或 cycle 非 `running` → **不应用计划**直接返回（暂停 / 停止已取消周期并记事件）。
7. 收集该轮 assistant 文本（`runtime.eventsPage` 分页取 `item.text.delta`，按 `turn_id` 过滤，最多 20 页）。
8. 解析计划：取最后一个 ```json（或 ```）代码块；无代码块则整段 `trim()` 后 `JSON.parse`；随后 `leadCyclePlanSchema.parse`（strict，未知字段报错）。结构解析失败 → `lead_plan_invalid`。
9. 语义校验 `validatePlan`：任务 `key` 非空且唯一；`depends_on` 中每个 key 必须存在且不能依赖自身；DFS 检测依赖环；`assignee_member_id`（若给出）必须是当前团队成员；`decisions` 逐条以 `createDecisionBodySchema` 复核。任一失败 → `lead_plan_invalid`（summary 为错误列表拼接，截 300）。
10. 写 `cycle.checkpointed` `phase: "planned"`（data：`cycle_id`、`cycle_no`、`trigger_kind`、`contract_version`、`plan_summary`、`assessment`、`task_keys`、`decisions_count`、`memory_updates_count`、`complete`）。
11. **幂等**：若周期既有 `checkpoint_json` 已含 `phase: "applied"` → 跳过 §4.3 的实体创建（沿用已存 `budget_decision_id`），仅执行 §4.4 评估收尾。
12. 应用计划（§4.3）。
13. 目标评估与完成策略（§4.4），写 `phase: "assessed"` 检查点并收尾。

#### 4.3 计划应用顺序（每步前后复查 mission 停止态 / cycle `running`；停止则不再创建后续实体、不覆盖状态）

1. **`memory_updates`**：逐条 `memory.upsertEntry({ kind: "agent", id: leadAgentId }, { scope_id: scope_mission_<missionId>, type, title, summary, body_md, tags, source_refs: [], experience（仅当输入非 undefined 时携带）, idempotency_key: "cycle:<cycleId>:m<i>", change_reason: "lead cycle plan" })`；成功 → 追加使命事件 `memory.updated`（data `{ source: "cycle_plan", entry, created, scope_id }`，归属 `cycleId` / `agentId`）。捕获 `NXC-MEMORY-SENSITIVE_CONTENT` / `NXC-MEMORY-CONFLICT` → 记入 `skipped_memory`（`{ index, title, code }`）并继续（不失败整周期）；其它异常 → `plan_apply_failed`。
2. **`budget_increase_request`**（非 `null` 时）：`budget.requestIncrease(missionId, { amount_tokens, reason })`（内部发 `budget.increase_requested` 与 `decision.requested`），记录 `budget_decision_id`。
3. **`decisions`**：逐条创建（归属 `requested_by_agent_id: leadAgentId`）。`kind === "budget_increase"` 时改走 `budget.requestIncrease(missionId, { amount_tokens: cost_impact_tokens (>0 否则 1), reason: background })`；其余 `decisions.createDecision(missionId, { ...d, requested_by_agent_id: leadAgentId })`。收集 `decision_ids`。
4. **`tasks`**（逐条按计划顺序创建到团队任务板）：`teams.createTask(teamId, { title, description, acceptance: acceptance ?? null, assignee_member_id: assignee_member_id ?? leadMemberId, priority: 映射 low=10 / medium=50 / high=80 / critical=100, depends_on: 已创建依赖 task_id 列表, writable_scope（仅当给出）, max_attempts（仅当给出） })`；收集 `key → task_id`，并在每条后追加使命事件 `task.assigned`（data `{ key, task_id, title, assignee_member_id, cycle_id }`，归属 `cycleId` / `taskId` / `agentId`）。
5. 写 `cycle.checkpointed` `phase: "applied"`（data：`phase`、`applied_at`、`memory_entry_ids`、`skipped_memory`、`decision_ids`、`budget_decision_id`、`task_ids`、`task_keys`）。

步骤 2 / 3 / 4 任一步失败 → `plan_apply_failed` 失败路径（已写入的幂等键防重复）。

#### 4.4 目标评估与完成策略（确定性，T13）

- 定义：`achieved = plan.complete === true || plan.assessment.status === "achieved"`；`deadlineReached = contract.deadline !== null && Date.parse(contract.deadline) <= Date.parse(now)`；`behind = !achieved && (plan.assessment.status === "at_risk" || plan.assessment.status === "blocked")`。
- 分支优先级（自上而下）：

| 条件 | 契约策略 | `outcome` | 动作 / 使命状态 |
| --- | --- | --- | --- |
| `achieved` | `completion_policy.on_target === "complete"` | `mission_completed` | 先 `completeCycle(cycleId, { summary, nextWakeAt: null })`，再 `completeMission(missionId, { reason: "target_achieved" })`：使命 → `completed`、`next_wake_at: null`、取消全部 active / paused schedule（含 wake / review / monitor）、发 `mission.completed` |
| `achieved` | `on_target === "maintain"` | `maintain` | `sleeping` + 按 §4.5 计算下次唤醒，同步 wake schedule |
| `achieved` | `on_target === "expand_or_complete"` | `expand_decision` | 创建 `approval` 决策「目标已达成：是否扩展目标或结束使命」（options `complete` / `expand`，recommended `complete`，reversibility `reversible`）+ `sleeping` + 下次唤醒 |
| `!achieved && deadlineReached` | `on_deadline === "request_extension"` | `extension_decision` | 创建 `contract_change` 决策「申请延长使命截止时间」（options `extend` / `terminate`，recommended `extend`）+ `sleeping` + 下次唤醒 |
| `behind` | `on_behind === "replan"` | `replan` | `sleeping` + 下次唤醒 |
| `behind` | `on_behind === "report"` | `report` | `sleeping` + 下次唤醒 |
| `behind` | `on_behind === "request_budget"` | `budget_request`（若计划含 `budget_increase_request` 或本轮已创建预算决策）否则 `report` | `sleeping` + 下次唤醒 |
| 其它 | — | `normal` | `sleeping` + 下次唤醒 |

- 评估阶段决策创建失败不使周期失败：错误截 300 记入 assessed 检查点的 `decision_error`，成功的决策 id 记入可选 `decision_ids`。
- `summary = "[${outcome}] ${plan.summary}".slice(0, 500)`。
- 写 `cycle.checkpointed` `phase: "assessed"`（data：`phase`、`outcome`、`achieved`、`behind`、`deadline_reached`、`assessment`、`summary`、`next_wake_at`，以及可选 `decision_ids` / `decision_error`）。
- 非 `mission_completed` 分支：按 wake_policy 调 `service.syncWakeSchedule(mission, manualOnly, next, intervalSeconds, timezone)`（`manual_only` 取消全部 active / paused wake schedule；否则保留 / 更新或插入一条 active wake schedule，reason `cycle_completed`），再 `service.completeCycle(cycleId, { summary, nextWakeAt: next })`（cycle → `completed`；发 `cycle.completed`，`nextWakeAt` 非 null 时追加 `wake.scheduled`）。

#### 4.5 下次唤醒计算 `computeNextWake(contract, nowMs, plan.next_wake_seconds, defaultAgentDecidesIntervalSeconds = 3600)`

| `wake_policy.mode` | 计算 |
| --- | --- |
| `manual_only` | `{ next: null, intervalSeconds: null }` |
| `interval` | `seconds = max(interval_seconds ?? min_cooldown_seconds, min_cooldown_seconds, 1)`；`next = min(now + seconds, now + max_next_wake_days × 86400 × 1000)`（ISO 字符串）；`intervalSeconds = seconds` |
| `agent_decides` | `seconds = clamp(next_wake_seconds ?? max(min_cooldown_seconds, 3600), min_cooldown_seconds, max_next_wake_days × 86400)`；`next = now + seconds`；`intervalSeconds = min_cooldown_seconds`（与 CT1 stub 一致） |

#### 4.6 失败路径与事件

- 统一收口：停止态使命或非 `running` 周期直接返回（不覆盖状态、不写事件）；否则按契约 `computeNextWake(contract, now, null)` 先同步 wake schedule（`manual_only` 取消；`budget_blocked` 不排唤醒），再 `service.failCycle(cycleId, { reason, summary, missionStatus, nextWakeAt })`：cycle → `failed`（清租约、`ended_at`、`summary` = message 截 300 或 reason），mission 非 `archived` / `completed` 时更新 `status` 与 `next_wake_at`，发 `cycle.failed`（data `{ cycle, reason }`）；`nextWakeAt` 非 null 时追加 `wake.scheduled`（reason `cycle_failed`）。

| 失败 reason | 触发条件 | 使命状态 / 唤醒 |
| --- | --- | --- |
| `budget_exceeded` | Lead 规划回合 `reserve` 失败 | `budget_blocked`、`nextWakeAt: null`（不排下次唤醒；不调用模型） |
| `upstream_quota` | `postMessage` 或轮次失败且为配额 / 封禁类错误 | 先 `markUpstreamExhausted`，`budget_blocked`、`nextWakeAt: null` |
| `lead_binding_failed` | `ensureLeadBinding` 失败 | `sleeping` + 下次唤醒 |
| `team_setup_failed` | `ensureMissionTeam` / 作用域供给 / 读取团队失败 | `sleeping` + 下次唤醒 |
| `lead_turn_error` | `postMessage` 非配额类异常（预留已 `release`） | `sleeping` + 下次唤醒 |
| `lead_turn_timeout` | 等待轮次超时（已取消会话；预留按已知 / 未知保守结算） | `sleeping` + 下次唤醒 |
| `lead_turn_failed` | 轮次终态 `failed` / `interrupted` / `cancelled`（非配额） | `sleeping` + 下次唤醒 |
| `lead_plan_invalid` | 计划 JSON 解析 / schema 校验 / 语义校验失败 | `sleeping` + 下次唤醒 |
| `plan_apply_failed` | 应用记忆 / 预算增额 / 决策 / 任务时非预期异常 | `sleeping` + 下次唤醒 |

- 复用的使命事件（`MISSION_EVENT_TYPES` 不变）：`cycle.checkpointed`（planned / applied / assessed）、`task.assigned`、`memory.updated`、`decision.requested`、`budget.increase_requested`、`budget.reserved` / `budget.settled` / `budget.exhausted`（由预算服务发出）、`cycle.completed`、`cycle.failed`、`mission.completed`、`wake.scheduled`。
- `MissionService` 追加公开方法：`syncWakeSchedule(mission, manualOnly, next, intervalSeconds, timezone)`、`failCycle(cycleId, input)`、`completeMission(missionId, input?)`；`completeCycle` / `interruptCycle` 签名与语义不变。

### 5. Agent 身份与作用域（NM4）

#### 5.1 `AgentService`（`missions/agents.ts`）

- 构造依赖：`{ store, runtime, memory, provisioner: MemoryProvisioner, teams?, now?, newId?, defaultLead?: { harness, model?, effort?, permission_mode?, workspace_path? } }`；`defaultLead` 缺省 `{ harness: "mock", model: null, effort: null, permission_mode: null, workspace_path: null }`。`getAgentDetail(agentId)` 返回 `{ agent, binding|null }`（不存在 → 404 `NXC-AGENT-NOT-FOUND`）。
- `ensureLeadBinding(mission)`（lead agent = `mission.lead_agent_id`，缺失 → 409 `NXC-MISSION-INVALID_STATE`）：
  - **复用**：已有 active 绑定且其 `session_id` 对应会话存在、`mission_id === mission.id` → 不新建会话 / 绑定；仅校正 `current_binding_id`（若需要）并调用 `ensureMissionScopes`（含 `teamId: mission.team_id`）后返回。
  - **新建**：按 `defaultLead` 调 `runtime.createSession({ harness, title: "使命主控 · <mission.title>", model, effort, permission_mode, workspace_path? }, { missionId: mission.id })`（会话为使命内部会话，不出现在普通 `/api/v1/sessions` 列表；创建时 `harness_session_id: null`）；会话创建失败直接抛出（executor 捕获后 `lead_binding_failed`，不修改旧状态）。成功后把该 agent 现有 active bindings 置 `retired`（`retired_at`），插入新 active binding（`mission_id`、`harness_id`、`model`、`effort`、`permission_mode`、`harness_slot: null`、`harness_profile: null`、`session_id`），更新 `agent.current_binding_id` / `updated_at`，并调用 `ensureMissionScopes(mission, { leadAgentId, leadAgentName, leadSessionId, teamId: mission.team_id })`。
- `changeBinding(agentId, body)`：语义见 §3.2；返回 `{ agent, binding, session }` 视图。
- `ensureMissionTeam(mission, lead)`：`mission.team_id` 存在且团队存在 → 复用，lead member 取 `team.lead_member_id`（回退 `role === "lead"`，再回退首个成员）；否则调用 `TeamService.createTeam({ name: "使命团队 · <mission.title>"（超 80 字符截断）, parent_session_id: lead 绑定会话, lead: { name: "主 Agent", harness_id, model?, effort?, permission_mode?, harness_slot?, harness_profile?（取 lead binding） } })` 并回写 `mission.team_id`；若已有同父会话活动团队（`NXC-TEAM-ALREADY_ACTIVE`）→ 尽量采用 `activeTeamsForParent(parent)[0]` 并回写 `mission.team_id`，否则抛出。返回 `{ team, leadMemberId }`。

#### 5.2 `MemoryProvisioner`（`memory/provisioning.ts`）

- 确定性作用域 id 与幂等供给（`memory.ensureScopeById`，id 须匹配 `^[a-z0-9_:-]{1,120}$`；已存在直接返回、不覆盖名称 / 策略；`grantScope` 以 `(scope_id, principal_kind, principal_id)` upsert 幂等）：

| Scope id | `kind` | `owner` | 名称（超 120 字符截断） | `access_policy` | 自动授予 |
| --- | --- | --- | --- | --- | --- |
| `scope_mission_<missionId>` | `mission` | `owner` | `使命：<title>` | `granted` | lead agent：读 / 写 / 遗忘；lead 会话：读 / 写（`can_forget: false`） |
| `scope_agent_<agentId>` | `agent` | `owner` | `成员：<name>` | `granted` | 该 agent：读 / 写 / 遗忘；lead 换绑 / 首次绑定时 lead 会话：读 / 写 |
| `scope_team_<teamId>` | `team` | `owner` | `团队：<name 或 teamId>` | `granted` | 仅显式给出的成员会话：读 / 写（`can_forget: false`），缺省无 session 授权 |

- 方法：`ensureMissionScopes(mission, { leadAgentId, leadAgentName?, leadSessionId?, teamId?, teamName?, teamMemberSessionIds? })` → `{ missionScopeId, leadAgentScopeId, teamScopeId }`（`teamId` 未给出时 `teamScopeId: null`）；`ensureAgentScope({ id, name })`；`ensureTeamScope(teamId, { name?, memberSessionIds? })`；`grantSessionToScope(scopeId, sessionId, { canWrite? })` / `grantSessionToMissionScope(missionId, sessionId, { canWrite? })`（均以 owner 身份、幂等、`can_forget: false`）。executor 每次周期都会以 lead 会话与团队所有成员会话调用一次 `ensureMissionScopes`。审查发现沉淀与自动提取在写入 `scope_mission_<id>` 时也以 `ensureScopeById` 幂等确保使命作用域存在。

### 6. 记忆自动化（NM3）

#### 6.1 设置与默认策略（D-044）

- 默认值见 §2.4 `MEMORY_AUTOMATION_DEFAULTS`：`extract_enabled: true`、`dream_enabled: true`、`dream_min_interval_hours: 24`、`dream_min_sessions: 5`、`extract_reserve_tokens: 50000`、`dream_reserve_tokens: 200000`。
- **不设额外单次 / 每日调用限额**：`extract_reserve_tokens` / `dream_reserve_tokens` 只是调用前的未知用量预留估算（`source: "unknown"`），实际用量已知按 `provider`（或 `estimate`）结算、未知按预留额保守结算；受使命预算硬上限、使命暂停 / 归档、设置开关、`dream_paused_scopes` 与取消操作约束。
- 设置持久化在记忆库 `memory_settings` 表 key `"automation"`（JSON）。

#### 6.2 自动提取：价值触发判定与入队

- `shouldExtract(userText, assistantText)`（确定性）：
  1. `extract_enabled === false` → `false`；
  2. `text = userText + "\n" + assistantText`，`text.trim().length < 80` → `false`；
  3. 用户文本包含 `[noextract]`（大小写不敏感）、`本次不提取` 或 `不要记` → `false`；
  4. 命中价值关键词正则 `/记住|记一下|偏好|喜欢|习惯|决策|约定|规则|教训|经验|反馈|以后都|不要再|务必|必须|remember|prefer|decision|convention|lesson|never again|always/i`（对合并文本）→ `true`；或 `text.length >= 800` → `true`；否则 `false`。
- 入队 `enqueueExtractForTurn({ sessionId, turnId, userText, assistantText, turnStatus })` / `handleTurnCompleted(sessionId, turnId, status)`：
  - 跳过：`turnStatus !== "succeeded"`、assistant 文本为空、`shouldExtract` 为 false、会话不存在、会话是审查员会话（`findReviewRunByReviewerSession` 命中）、会话标题以 `NexusMemory ` 开头、会话标题以 `使命主控 ` 开头。
  - 目标 scope：`session.mission_id` 非空 → `scope_mission_<missionId>`（并以 `ensureScopeById` 确保 mission scope 存在）；否则 `scope_user_default`。`mission_id = session.mission_id`；`agent_id` = 该会话命中的 active `agent_bindings.session_id` 所属 agent（否则 `null`）；`cycle_id: null`。
  - 幂等键 `extract:turn:<turnId>`（命中既有 job 直接返回）；`payload_json`：`{ session_id, turn_id, mission_id, agent_id, scope_id, user_text（截 8000）, assistant_text（截 8000） }`；`max_attempts: 2`；`status: "pending"`；**入队不立即调用模型**。
  - 接线：`app.ts` 订阅 runtime 事件，`turn.completed` 且 `status === "succeeded"` 时调用 `handleTurnCompleted`（从轮次 / 事件读取用户文本与 assistant 增量文本；异常吞掉不影响主流程）。

#### 6.3 自动提取执行与预算

- 调度：`tick()` 先 `maybeScheduleDreams()`，再循环最多 **8** 个任务/次：`claimNextMemoryJob(leaseOwner, leaseMs, now)` 原子领取最旧可执行 job（`pending`，或 `running` 且租约过期 / 缺失）；服务内防重入；同一 tick 内失败回 `pending` 的 job 不在本轮立即重试（释放并结束本轮，等下一次 tick）。
- 领取后检查：
  - 使命暂停 / 归档规则：job.mission_id 对应使命为 `paused` / `archived` → job → `skipped`（`error` 为 `mission_paused` / `mission_archived`），**不调用模型、不预留预算**；dream job 对应 pending / running run → `cancelled`（`report: null`）。使命暂停 / 归档期间（含手动 dream）所有记忆中模型调用均跳过，待恢复后处理。
  - 取消检查：job / dream run 已被取消 → 不执行。
- 预算（仅 `mission_id !== null` 且 `budget` 已接线且 `reserveTokens > 0`）：按 `kind` 取 `extract_reserve_tokens` / `dream_reserve_tokens`，`budget.reserve(mission_id, { tokens, agentId: job.agent_id, cycleId: job.cycle_id, source: "unknown" })`；失败 → job → `failed`（`error: "budget_exceeded"`，不再重试），dream run → `failed`，**不调用模型**（T13）；成功 → `budget_entry_id` 写回 job。
- 执行：`attempts + 1`、job → `running`（写 `started_at`、`lease_owner`、`lease_expires_at = now + leaseMs`，`leaseMs` 默认 30000）；dream run → `running`。
- **extract**：模型调用（见 §6.7）→ 取最后一个 ```json 代码块或整段解析 → `memoryExtractResultSchema.parse` → 逐候选（`null` 计 `skipped`）以 `{ kind: "owner" }` 调 `memory.upsertEntry`：`{ scope_id, type, title, summary, body_md, tags, experience（候选给出时）, idempotency_key: "extract:<jobId>:<i>", change_reason: "auto extract", source_refs: ["session:<sessionId>", "turn:<turnId>"] }`；命中 `NXC-MEMORY-SENSITIVE_CONTENT` / `NXC-MEMORY-CONFLICT` → `skipped += 1` 继续（敏感内容不落库）；成功计 `created` / `updated` 并记录 `entry_ids`。结果 `{ created, updated, skipped, entry_ids }` 写入 job `result_json`；若 `mission_id !== null` 追加使命事件 `memory.updated`（data `{ source: "auto_extract", job_id, scope_id, entry_ids, created, updated }`）；结算预算；job → `completed`（清租约、`ended_at`）。
- **模型调用后取消**：runner 返回后发现 job 或 run 已 `cancelled` → 预算按未知用量保守结算（`source: "unknown"`），不写入任何提取结果 / 不应用 Dream 计划，直接返回（job / run 保持 `cancelled`）。
- **失败重试**：runner 抛错或输出 JSON 解析 / schema 失败 → 若已进入 runner 调用（`called`）按预留额保守结算（`source: "unknown"`），否则 `budget.release`；`attempts < max_attempts`（默认 2）→ job 回 `pending`（清租约、`error_json` 记最新错误、保留 `attempts` 与 `started_at`，`ended_at: null`），否则 job → `failed`（`ended_at` 置值）；dream run → `failed`（`report: null`）；不抛出，继续下一个 job。
- 预算结算：`usage` 已知（`tokens !== null`）→ `budget.settle(mission_id, budget_entry_id, { tokens, source })`（`source` 取 `provider` / `estimate`，其它归一为 `unknown`）；`tokens === null` → `budget.settle(mission_id, budget_entry_id, { source: "unknown" })`（按预留额保守结算，不记 0）。**普通（非使命）会话**的 extract job `mission_id: null` → 只由模型 runner 正常执行并记录 job 结果 / 用量，**无使命预算可扣**（不预留、不结算使命预算）。

#### 6.4 AutoDream：阈值调度、手跑、取消

- `maybeScheduleDreams()`（每次 `tick` 开始）：
  - `dream_enabled === false` → 直接返回；遍历所有作用域（以 owner 身份），跳过 `dream_paused_scopes` 中的 scope 及已有 pending / running dream job 的 scope（`findActiveDreamJob`，仅 `kind = "dream"`）。
  - `since` = 该 scope 最近一次 `completed` dream run 的 `ended_at ?? created_at`；无则 `scope.created_at`。
  - 会话数 = `memory_access_events` 中该 scope 最近 500 条里 `actor_kind === "session"` 且 `created_at > since` 的**去重 `actor_id` 数**；间隔小时 = `(now - since) / 3_600_000`。
  - 满足 `sessions >= dream_min_sessions` 且 `hours >= dream_min_interval_hours` 且幂等键 `dream:<scopeId>:<since>` 未用过 → 入队 dream job（`scope_id`、`mission_id` = scope id 以 `scope_mission_` 开头时取后缀否则 `null`、`agent_id: null`、`max_attempts: 2`、payload `{ scope_id, trigger: "threshold" }`）并创建 `memory_dream_runs` 行（status `pending`）。
- `requestDream(scopeId, { reason? })`（手跑）：scope 不存在 → 404 `NXC-MEMORY-SCOPE_NOT_FOUND`；即使 `dream_enabled=false` / 阈值不满足也允许；已有 active dream job → 返回既有 run（不重复）；否则创建 job（幂等键 `dream:manual:<newId>`，payload `{ scope_id, trigger: "manual", reason: reason ?? null }`）与 pending run。
- 取消 `cancelDream(dreamId)`：run 不存在 → 404 `NXC-MEMORY-NOT_FOUND`；run 为 `pending` / `running` → run → `cancelled` + `ended_at`，对应 pending / running job → `cancelled`（清租约、`ended_at`）；已终态 → 409 `NXC-MEMORY-CONFLICT`。

#### 6.5 AutoDream 执行、报告、快照与回滚

- **执行**：读取 `scopeId` 下 active 条目快照（最多 100 条，prompt 中每条 `body_md` 截 2000 字符）；解析 `memoryDreamPlanSchema`；报告写入 `report_json`、快照写入 `snapshot_json = { changes }`。
- **应用（CAS，不覆盖新版本）**：
  - `merged[i]`：要求 `source_entry_ids` 全部存在、属于该 scope、`status === "active"` 且当前 `revision === 快照 revision`；否则**整个合并跳过**并追加 `conflicts: { entry_ids: sourceIds, note: "revision_changed_or_missing" }`（不部分合并）。通过 → `memory.upsertEntry({ kind: "owner" }, { scope_id, type, title, summary, body_md, tags, idempotency_key: "dream:<runId>:merge:<i>", change_reason: "autodream merge", source_refs: ["dream:<runId>", ...sourceIds] })` 新建合并条目（`change: created`，`after_revision = 新条目 revision`；敏感 / 冲突 → `conflicts: { entry_ids: sourceIds, note: "merge_rejected" }` 并跳过）；随后逐个对 source 调 `memory.forget({ kind: "owner" }, scopeId, sourceId, { reason: "AutoDream merge", mode: "archive" })`（`change: archived`，`before` 存原字段，`after_revision` = 归档后 revision）。
  - `archived[i]`：同样校验存在、属于该 scope、`active` 且 `revision === 快照 revision`；不通过 → `conflicts: { entry_ids: [entry_id], note: "revision_changed_or_missing" }` 跳过；通过 → `memory.forget(..., { reason, mode: "archive" })`（`change: archived`）。
  - 模型给出的 `plan.conflicts` 原样并入报告 `conflicts`；`report.skipped` 当前应用阶段恒为空数组（被 revision 校验跳过的操作记录在 `conflicts`）。
- **报告**（`memoryDreamReportSchema`）：`{ summary, created_entry_ids, archived_entry_ids, conflicts, skipped, tokens, usage_source, rollback: null }`（`tokens` 为 `usageTokens` 取整或 `null`；`usage_source` 在 `tokens === null` 时为 `null`，否则为 `provider` / `estimate` / `unknown`）。完成后：run → `completed`（`report_json`、`snapshot_json`、`ended_at`）；job → `completed`（`result_json` = 报告、`ended_at`）；若 `mission_id !== null` 追加使命事件 `memory.updated`（data `{ source: "autodream", dream_id, scope_id, created_entry_ids, archived_entry_ids, conflicts_count }`）；结算预算（同 §6.3）。
- **快照**：`snapshot_json = { changes: [{ entry_id, action: "created" | "updated" | "archived", before: { type, title, summary, body_md, tags_json, source_refs_json, confidence, verified_at, expires_at, experience_json, idempotency_key } | null, after_revision: number | null }] }`。
- **回滚 `rollbackDream(dreamId)`**：run 必须存在（否则 404 `NXC-MEMORY-NOT_FOUND`）、`status === "completed"` 且 `rolled_back_at === null` 且快照含 `changes` 数组（否则 409 `NXC-MEMORY-CONFLICT`）。按快照**逆序**处理：
  - `created`：条目当前存在、属于该 scope、`status === "active"` 且 `revision === after_revision` → `memory.forget({ kind: "owner" }, scopeId, entryId, { reason: "AutoDream rollback", mode: "archive" })`，记入 `archived`；否则记入 `skipped`。
  - `updated` / `archived`：条目当前存在、属于该 scope、`before !== null` 且 `revision === after_revision` → 直接写回 `before` 全字段（`type` / `title` / `summary` / `body_md` / `tags_json` / `source_refs_json` / `confidence` / `verified_at` / `expires_at` / `experience_json` / `idempotency_key`），`status: "active"`，`revision = 当前 revision + 1`；插入 `memory_revisions`（`revision: 新值`、`change_reason: "dream rollback"`、`changed_by: "owner"`、`content_hash: sha256(JSON.stringify({ type, title, summary, body_md }))`）；插入 `memory_access_events`（`actor_kind: "owner"`、`action: "manage"`、`detail: "dream_rollback"`）；`memory.rebuildViews(scopeId)`；记入 `restored`。若条目当前 `revision` 已变化（被更新 / 归档 / 重建）或不存在 → 记入 `skipped`（**不覆盖新版本**）。
  - 结果：`report.rollback = { at, restored, archived, skipped }` 写回 `report_json`，并置 `rolled_back_at = ts`；返回更新后的 `dream_run`。

#### 6.6 后台 worker、租约与恢复

- `MemoryAutomationWorker`：定时（默认 `intervalMs = 5000`，`unref`）调用 `service.tick()`，带重入保护；`app.ts` 默认启动，`options.nxmAutomation.startWorker === false` 可关；`close()` 停止 worker 并关闭主库 / 记忆库。
- `claimNextMemoryJob(leaseOwner, leaseMs, nowIso)`：同步事务（`BEGIN IMMEDIATE`）原子选取最旧（`created_at ASC, id ASC`）的 `pending` 或租约过期 / 缺失的 `running` job，更新为 `running`、写 `lease_owner` / `lease_expires_at` 并保留首次 `started_at`。
- 启动恢复：`createApp` 构造完自动化服务后调用 `memoryAutomation.recover()` → `recoverStaleMemoryJobs(nowIso)` 回收租约过期的 `running` job：`attempts >= max_attempts` → `failed` + `ended_at`，否则清租约回 `pending`（均写 `error_json: "lease_expired"`）；对应 dream run 同步（job `failed` 且 run 为 pending / running → run `failed`；job 回 `pending` 且 run 为 running / failed → run `pending`、`ended_at: null`）。
- `options.nxmAutomation`：`{ startWorker?, intervalMs?, runner?: MemoryModelRunner（测试注入，不触发真实 harness）, settings?: Partial<MemoryAutomationSettings>, now?, leaseOwner?, leaseMs?, extractReserveTokens?, dreamReserveTokens?, defaultHarness? }`。`MemoryAutomationService` 构造选项 `{ store, memory, budget?, missions?, runner, settings?, now?, newId?, leaseOwner?, leaseMs?（默认 30000）, extractReserveTokens?, dreamReserveTokens?, defaultHarness?（默认 "mock"） }`。

#### 6.7 内部模型调用与隔离

- `MemoryModelRunner` 端口：`run(req: MemoryModelRequest): Promise<MemoryModelResult>`；`MemoryModelRequest = { kind: "extract"|"dream", systemPrompt, userPrompt, missionId: string|null, agentId: string|null, cycleId: string|null, harnessId: string|null, model: string|null, jobId, scopeId }`；`MemoryModelResult = { text, usageTokens: number|null, usageSource: "provider"|"estimate"|"unknown", harnessSessionId: string|null }`。
- 默认实现 `RuntimeMemoryModelRunner({ runtime, store, defaultHarness?, turnTimeoutMs?（600000）, pollIntervalMs?（20） })`：
  - harness = `req.harnessId ?? defaultHarness ?? "mock"`；model = `req.model`；
  - `runtime.createSession({ harness, title: "NexusMemory 自动提取 <jobId>" 或 "NexusMemory AutoDream 整理 <jobId>", model }, missionId 非空 ? { missionId } : undefined)`；`postMessage(sessionId, systemPrompt + "\n\n" + userPrompt)`；轮询轮次终态（超时调用 `runtime.cancel` 后抛错）；非 `succeeded` 抛错；分页收集 `item.text.delta`；`turn.usage_json` 解析 `total_tokens` 或 5 个已知分量求和 → `provider`，否则 `null` / `unknown`。
  - 提取 harness 选择：`settings.extract_harness ?? 来源会话 harness ?? defaultHarness`；Dream harness 选择：`settings.dream_harness ?? 使命 lead active binding 的 harness（仅 mission scope） ?? defaultHarness`；model 分别取 `settings.extract_model` / `settings.dream_model`。
  - 提取提示词含标记 `NEXUSCORE_MEMORY_EXTRACT_V1`；Dream 提示词含标记 `NEXUSCORE_MEMORY_DREAM_V1`。
- **内部会话隔离**：标题以 `NexusMemory ` 开头的会话（自动化模型调用内部会话）在 memory injection provider 中返回固定 disabled 清单：`scopes: []`、`instruction_template: ""`、`index_text: ""`、`token_estimate: 0`、`truncated: false`、`memory_enabled: false`、`read_only: false`、`degradation_labels: ["automation_internal"]`（不注入记忆模板 / 索引，避免递归提取）；且 `enqueueExtractForTurn` 跳过此类会话与 `使命主控 ` 标题会话。

### 7. Mock 适配器标记（仅测试用）

`apps/server/src/adapters/mock.ts` 当 `input.text` 包含以下标记时返回最小合法输出（无标记时 mock 既有输出与行为完全不变；仅用于离线自动化测试 / CT4 冒烟，**不得**用于真实模型验收）：

| 标记 | mock 输出 | 用途 |
| --- | --- | --- |
| `NEXUSCORE_LEAD_PLAN_V1` | 一个 `item.text.delta`：`{"schema_version":1,"summary":"模拟规划完成","assessment":{"status":"on_track","progress_note":"mock","metric_updates":[]},"tasks":[],"decisions":[],"budget_increase_request":null,"memory_updates":[],"next_wake_seconds":null,"complete":false}`，随后 `usage` 事件（`usageFor(text)`） | 使命主控周期规划的 mock 回包（`mission-executor` / 验收 / 冒烟 / `dist/main.js` 冒烟） |
| `NEXUSCORE_MEMORY_EXTRACT_V1` | 一个 `item.text.delta`：`{"candidates":[]}`（不追加 usage） | 自动提取模型调用的 mock 回包 |
| `NEXUSCORE_MEMORY_DREAM_V1` | 一个 `item.text.delta`：`{"summary":"模拟整理完成","merged":[],"archived":[],"conflicts":[]}`（不追加 usage） | AutoDream 模型调用的 mock 回包 |

### 8. 未包含 / 后续

- MCP server / 受控 CLI 进程桥未接入：Lead 规划与记忆自动化均走会话提示词 + JSON 文本协议（含固定标记），模型不能直接调用 `nexus_memory.*` 工具；团队任务与消息仍走团队任务板与 `team.event`。
- 记忆管理 UI / 设置页与会话按钮（「记住 / 忘记 / 本次不读取 / 完全无记忆」）留 CT5 / NM5；当前仅有本节 REST 端点。
- 通知 / 邮件审批与审批 UI 留 CT5；当前审批仍为 `decisions` REST / WS。
- 向量检索、跨机器同步未做；跨使命记忆迁移的审批流程未做（本阶段仅在 owner 作用域管理与同 scope 授权内操作，非自动迁移）。
- antigravity 运行时隔离仍 pending（与 CT3 记录一致）；其余 harness 的真实注入 / 隔离验证状态以 `docs/NEXUSMEMORY_NM0_CAPABILITY_MATRIX.md` 与 `docs/VERIFICATION_CT3.md` 为准。
- **真实模型 CT4 周期端到端未跑**：CT4 自动化验收、主控 `dist/main.js` 冒烟与 `docs/VERIFICATION_CT4.md` 使用脚本化 adapter / `mock` 适配器与 mock 标记；真实 canary 仅覆盖 CT3（cc-haha / codex 注入与隔离）。真实模型多周期执行需用户在场并另行授权额度；默认 lead harness 为 `mock`，真实使用需配置 `options.ct4.lead` 或环境变量 `NEXUSCORE_CT_LEAD_HARNESS`。真实 canary / 验收结果以 `docs/VERIFICATION_CT4.md` 为准。

## v1 追加：CT5 产品化（通知中心 / 会话记忆设置 / 记忆导出导入与规则提案 / 审查列表）

> 依据：`docs/PRODUCT_DECISIONS.md` D-046 ①（通知仅软件内 + 决策中心）、D-041、D-044；验证记录：`docs/VERIFICATION_CT5.md`。实现：`packages/contracts/src/ct5.ts`、`packages/contracts/src/errors.ts`、`apps/server/src/notifications/service.ts`、`apps/server/src/memory/{store,service,automation}.ts`、`apps/server/src/missions/fresh-eyes.ts`、`apps/server/src/routes.ts`、`apps/server/src/app.ts`、`apps/desktop/renderer/src/features/ct5/**`。本节按已验收实现逐项核对，字段 / 默认值 / 状态码 / 错误码均以源码为准。

### 1. 兼容声明

- `API_VERSION = "1.0.0"`、`ADAPTER_PROTOCOL_VERSION = 1` **不变**；既有 v1 端点、字段、事件与错误码语义不变，本节全部为**追加**。
- **唯一语义补充**：`GET /api/v1/sessions/:id/memory-injection` 未显式传 `mode` 时默认读取该会话的记忆设置（无设置行即 `default`，既有行为不变）；显式 `?mode=default|read_only|disabled` 仍可覆盖。
- 契约新增 `packages/contracts/src/ct5.ts`（全部 `.strict()`），并由 `index.ts` 全量导出（同时导出 `ct6.js`，见 CT6 追加节）。
- `errors.ts`：`ERROR_AREAS` 追加 `NOTIFICATION`、`IMPROVEMENT`（`IMPROVEMENT` 对应的错误码在 CT6 增加，见 CT6 追加节）；CT5 新增 **1** 个错误码：

| 错误码 | HTTP | 含义 |
| --- | --- | --- |
| `NXC-NOTIFICATION-NOT_FOUND` | 404 | `POST /api/v1/notifications/:id/read`（及服务层 `get`）指向的通知不存在 |

  其余复用既有错误码：`NXC-SESSION-NOT_FOUND`（404）、`NXC-MEMORY-SCOPE-NOT_FOUND`（404）、`NXC-MEMORY-NOT_FOUND`（404）、`NXC-MEMORY-CONFLICT`（409）、`NXC-MEMORY-ACCESS-DENIED`（403）、`NXC-MISSION-NOT_FOUND`（404）、`NXC-REVIEW-NOT-FOUND`（404）、`NXC-VALIDATION-INVALID-REQUEST`（400）、`NXC-AUTH-UNAUTHORIZED`（401）。
- `MISSION_EVENT_TYPES` 仍为 **32** 个冻结值，**未新增**事件类型；CT5 不新增 WS 消息类型。
- 存储迁移：主库（`<dataDir>/state.sqlite3`）迁移由 CT5 保持当时的 v5 不变（CT6 升 v6，见 CT6 追加节）；NexusMemory 独立库 `<dataDir>/memory/memory.sqlite3` 迁移由 v2 升 **v3**（幂等，重开不重复执行）：
  - `CREATE TABLE session_memory_settings (session_id TEXT PRIMARY KEY, mode TEXT NOT NULL DEFAULT 'default', extract_enabled INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL)`；
  - `MemoryStore` 追加 `getSessionMemorySettings`、`upsertSessionMemorySettings`、`updateMemoryRuleProposalStatus`。
- `MemoryService` 新增公开方法：`getSessionMemorySettings`、`patchSessionMemorySettings`、`exportScope`、`importEntries`、`listRuleProposals`、`respondRuleProposal`、`listGrants`；`FreshEyesService` 新增 `listRuns`、`listFindings`；`AppHandle` 新增 `notifications`；`registerRoutes` 参数追加 `ct5?: { notifications?: NotificationService }`。

### 2. CT5 契约要点

#### 2.1 通知（`ct5.ts`）

- `NOTIFICATION_STATUSES = ["pending","sent","read","failed"]`。
- `notificationViewSchema`：`{ id, mission_id: string|null, kind, target, payload: Record<string, unknown>, status, attempts: int>=0, created_at, updated_at, sent_at: string|null }`。
- `notificationListQuerySchema`（strict）：`{ unread?: "1"|"0"|"true"|"false", mission_id?: string(min 1), limit: int 1..200 默认 50 }`。
- `notificationListResponseSchema`：`{ notifications: NotificationView[], unread_count: int>=0 }`；`notificationReadResponseSchema`：`{ notification }`；`notificationReadAllResponseSchema`：`{ updated: int>=0 }`。

#### 2.2 会话记忆设置（`ct5.ts`）

- `SESSION_MEMORY_MODES = ["default","read_only","disabled"]`。
- `sessionMemorySettingsSchema`：`{ session_id, mode, extract_enabled: boolean, updated_at }`。
- `patchSessionMemorySettingsBodySchema`（strict，`.refine` 至少提供一项）：`{ mode?, extract_enabled? }`。
- `sessionMemorySettingsResponseSchema`：`{ settings }`。

#### 2.3 记忆导出 / 导入、规则提案、授权列表（`ct5.ts`）

- `memoryExportSchema`：`{ schema_version: literal(1), exported_at, scope: memoryScopeSchema, entries: nxmEntrySchema[] }`。
- `memoryImportBodySchema`（strict）：`{ target_scope_id: string(min 1), entries: nxmCreateMemoryEntryBodySchema[] (max 500) }`（条目内的 `scope_id` 由服务端覆写为 `target_scope_id`）。
- `memoryImportResponseSchema`：`{ created: int>=0, updated: int>=0, skipped: int>=0, entries: nxmEntrySchema[] }`。
- `respondMemoryRuleProposalBodySchema`（strict）：`{ decision: "approve"|"reject" }`；`memoryRuleProposalResponseSchema`：`{ proposal }`；`memoryRuleProposalListResponseSchema`：`{ proposals }`；`memoryScopeGrantsResponseSchema`：`{ grants }`。

#### 2.4 审查列表（`ct5.ts`）

- `freshEyesListResponseSchema`：`{ review_runs: reviewRunSchema[] }`；`reviewFindingsResponseSchema`：`{ findings: reviewFindingSchema[] }`。

### 3. 新增 HTTP 端点（CT5 实际注册 12 个）

全部位于 `/api/v1`，受既有 `/api/` Bearer 钩子保护：**无 token → 401 `NXC-AUTH-UNAUTHORIZED`**；请求体 / 查询参数非法 → 400 `NXC-VALIDATION-INVALID-REQUEST`；记忆路由的 actor 一律为 `{ kind: "owner" }`。

| # | 方法与路径 | 请求 | 成功响应 | 常见错误 |
| --- | --- | --- | --- | --- |
| 1 | `GET /api/v1/notifications` | query：`unread=1\|0\|true\|false`、`mission_id`、`limit`（1..200，默认 50） | 200 `{ notifications, unread_count }` | 400 查询不合法 |
| 2 | `POST /api/v1/notifications/:id/read` | — | 200 `{ notification }` | 404 `NXC-NOTIFICATION-NOT_FOUND` |
| 3 | `POST /api/v1/notifications/read-all` | — | 200 `{ updated }` | — |
| 4 | `GET /api/v1/sessions/:id/memory-settings` | — | 200 `{ settings: { session_id, mode, extract_enabled, updated_at } }` | 404 `NXC-SESSION-NOT_FOUND` |
| 5 | `PATCH /api/v1/sessions/:id/memory-settings` | `patchSessionMemorySettingsBodySchema`（`{ mode?, extract_enabled? }`，至少一项） | 200 `{ settings }` | 404 `NXC-SESSION-NOT_FOUND`；400 校验 |
| 6 | `GET /api/v1/memory/scopes/:scopeId/export` | — | 200 `memoryExportSchema`（`{ schema_version: 1, exported_at, scope, entries }`） | 404 `NXC-MEMORY-SCOPE-NOT_FOUND` |
| 7 | `POST /api/v1/memory/import` | `memoryImportBodySchema`（`{ target_scope_id, entries ≤500 }`） | 200 `{ created, updated, skipped, entries }` | 404 `NXC-MEMORY-SCOPE-NOT_FOUND`；400 校验 |
| 8 | `GET /api/v1/memory/scopes/:scopeId/rule-proposals` | — | 200 `{ proposals }` | 404 `NXC-MEMORY-SCOPE-NOT_FOUND` |
| 9 | `POST /api/v1/memory/rule-proposals/:proposalId/respond` | `{ decision: "approve"\|"reject" }` | 200 `{ proposal }` | 404 `NXC-MEMORY-NOT_FOUND`；409 `NXC-MEMORY-CONFLICT`（非 `pending_approval`）；403 `NXC-MEMORY-ACCESS-DENIED`（非 owner，服务层）；400 校验 |
| 10 | `GET /api/v1/memory/scopes/:scopeId/grants` | — | 200 `{ grants }` | 404 `NXC-MEMORY-SCOPE-NOT_FOUND` |
| 11 | `GET /api/v1/missions/:id/fresh-eyes` | — | 200 `{ review_runs }` | 404 `NXC-MISSION-NOT-FOUND` |
| 12 | `GET /api/v1/missions/:id/fresh-eyes/:reviewRunId/findings` | — | 200 `{ findings }` | 404 `NXC-REVIEW-NOT-FOUND`（run 不存在或跨使命） |

#### 3.1 精简示例

`GET /api/v1/notifications?unread=1&limit=50`：

```json
{
  "notifications": [
    {
      "id": "ntf_01", "mission_id": "msn_01", "kind": "decision.requested", "target": "in_app",
      "payload": { "decision_id": "dec_01", "title": "批准预算增额", "kind": "budget_increase_request" },
      "status": "sent", "attempts": 1,
      "created_at": "2026-12-20T02:00:00.000Z", "updated_at": "2026-12-20T02:00:00.000Z", "sent_at": "2026-12-20T02:00:00.000Z"
    }
  ],
  "unread_count": 1
}
```

`POST /api/v1/notifications/read-all` → `{ "updated": 1 }`。

`GET /api/v1/sessions/sess_01/memory-settings`（无记录时返回缺省值）：

```json
{ "settings": { "session_id": "sess_01", "mode": "default", "extract_enabled": true, "updated_at": "1970-01-01T00:00:00.000Z" } }
```

`PATCH /api/v1/sessions/sess_01/memory-settings`：

```json
{ "mode": "read_only" }
```

→ `{ "settings": { "session_id": "sess_01", "mode": "read_only", "extract_enabled": true, "updated_at": "2026-12-20T02:05:00.000Z" } }`。

`POST /api/v1/memory/import`：

```json
{
  "target_scope_id": "scope_user_default",
  "entries": [
    { "scope_id": "scope_other", "type": "project", "title": "导入条目", "summary": "摘要", "body_md": "正文", "tags": ["import"], "idempotency_key": "import-01" }
  ]
}
```

→ `{ "created": 1, "updated": 0, "skipped": 0, "entries": [ { "id": "mem_01", "scope_id": "scope_user_default", "…": "…" } ] }`。

`POST /api/v1/memory/rule-proposals/prop_01/respond`：`{ "decision": "approve" }` → `{ "proposal": { "id": "prop_01", "status": "approved", "…": "…" } }`。

`GET /api/v1/missions/msn_01/fresh-eyes` → `{ "review_runs": [ … ] }`；`GET /api/v1/missions/msn_01/fresh-eyes/rev_01/findings` → `{ "findings": [ … ] }`。

失败响应使用统一错误信封：

```json
{ "error": { "code": "NXC-NOTIFICATION-NOT_FOUND", "message": "通知不存在", "hint": "检查通知 id", "details": {} } }
```

#### 3.2 端点行为要点

- **通知列表**（`NotificationService.list`）：`unread=1|true` 仅返回 `status !== "read"` 的通知；`unread=0|false` 或省略不过滤。`unread_count` 为 **`mission_id` 过滤后、`unread` 过滤前**的未读总数。结果按 `created_at DESC, id DESC` 排序后截断到 `limit`（默认 50、上限 200）。`payload` 反序列化失败按 `{}`。
- **标记已读**：单条已读幂等（已是 `read` 直接返回原记录，不刷新 `updated_at`）；`read-all` 跳过已读行并返回本次实际更新条数。
- **通知写入语义**（`notify`）：`status: "sent"`、`attempts: 1`、`sent_at` 与 `created_at` 同为当前时间、`target: "in_app"`；同一幂等键重复调用返回既有记录（不新增行）；未给幂等键时自动生成 `<kind>:<missionId|global>:<newId>`。
- **会话记忆设置**：无记录时返回 `mode: "default"`、`extract_enabled: true`、`updated_at: "1970-01-01T00:00:00.000Z"`；`PATCH` 将补丁与当前值合并后 upsert，并写入当前时间。会话不存在时 GET/PATCH 均 404 `NXC-SESSION-NOT_FOUND`（路由先校验会话存在再解析请求体）。
- **导出**（`exportScope`）：以 owner 身份做 `read` 授权（scope 不存在 404 `NXC-MEMORY-SCOPE-NOT_FOUND`），导出该作用域全部条目（active/archived 等，不按状态过滤；按 `updated_at DESC, id DESC` 排序），每条为 `nxmEntrySchema` 视图。
- **导入**（`importEntries`）：先校验 `target_scope_id` 存在（否则 404 `NXC-MEMORY-SCOPE-NOT_FOUND`）并做 owner `write` 授权；逐条以 `{ ...entry, scope_id: target_scope_id }` 调既有 `upsertEntry`（owner 身份）：新建计入 `created`、按幂等键/ID 更新计入 `updated`，响应 `entries` 为成功写入条目的视图；捕获 `NXC-MEMORY-SENSITIVE_CONTENT`（400）与 `NXC-MEMORY-CONFLICT`（409，如命中墓碑幂等键）计入 `skipped` 并继续，其它异常直接上抛。单次请求最多 500 条。
- **规则提案列表 / 处置**：列表与授权列表均以 owner 身份做 `read` 授权（scope 不存在 404 `NXC-MEMORY-SCOPE-NOT_FOUND`）并返回该作用域记录；`respondRuleProposal` 先查提案（不存在 404 `NXC-MEMORY-NOT-FOUND`），非 owner 返回 403 `NXC-MEMORY-ACCESS-DENIED`，仅 `pending_approval` 可处置（否则 409 `NXC-MEMORY-CONFLICT`），按 `decision` 更新为 `approved` / `rejected` 并返回最新提案。批准仅改状态，不自动应用规则。
- **审查列表**：`listRuns` 先校验使命存在（不存在 404 `NXC-MISSION-NOT-FOUND`），返回该使命的 `review_runs`；`listFindings` 查 run，run 不存在或 `run.mission_id !== missionId` 一律 404 `NXC-REVIEW-NOT-FOUND`，否则返回该 run 的 `findings`。

### 4. 通知钩子与联动语义（D-046 ①）

`app.ts` 订阅使命事件（`missions.subscribe`），对 5 类事件写入软件内通知（`missionId = event.mission_id`，幂等键统一为 `mission-event:<event.id>`，payload 仅摘要字段，不含记忆正文或密钥）：

| 使命事件 | 通知 `kind` | `payload` 摘要字段 |
| --- | --- | --- |
| `decision.requested` | `decision.requested` | `decision_id`、`title`、`kind`（取 `data.decision.id/title/kind`） |
| `budget.exhausted` | `budget.exhausted` | `reason`、`message` |
| `budget.increase_requested` | `budget.increase_requested` | `decision_id`（取 `data.decision.id`）、`amount_tokens`、`reason` |
| `mission.completed` | `mission.completed` | `title`（取 `data.mission.title`）、`reason` |
| `review.completed` | `review.completed` | `review_run_id`（取 `data.review_run.id`）、`findings_count` |

- 钩子内任何异常被吞掉，**通知失败不影响使命主流程**；同一事件重放时幂等键去重。
- **仅软件内**：不接 SMTP / Webhook / 远程审批 / 系统托盘推送；复用既有 `notification_outbox` 表（`target: "in_app"`）。前端通知中心约每 15 秒轮询未读数（秒级实时性）。
- **会话设置与注入联动**（`app.ts` 记忆注入 provider，仅对普通/使命会话生效；`NexusMemory ` 内部会话 `automation_internal` 与 Fresh-Eyes reviewer 零记忆路径优先且不受影响）：`disabled` → `memory_enabled: false`（`degradation_labels` 含 `memory_disabled`，不注入模板/索引/条目）；`read_only` → `read_only: true`（`degradation_labels` 含 `read_only`，仅保留只读工具说明）；`default` → 既有行为。
- **会话设置与自动提取联动**：`enqueueExtractForTurn` 在确认 session 存在后检查 `extract_enabled === false` → 返回 `null`（不入队）；默认 `true` 不影响既有行为。
- `GET /api/v1/sessions/:id/memory-injection`：会话不存在 404 `NXC-SESSION-NOT-FOUND`；未传 `mode` 时取 `getSessionMemorySettings(id).mode`；`mode` 非法（含显式 `?mode=` 非枚举值）400 `NXC-VALIDATION-INVALID-REQUEST`。

### 5. 错误码与事件

- 新增错误码：`NXC-NOTIFICATION-NOT_FOUND`（404）；复用 `NXC-SESSION-NOT_FOUND`、`NXC-MEMORY-SCOPE-NOT_FOUND`、`NXC-MEMORY-NOT_FOUND`、`NXC-MEMORY-CONFLICT`、`NXC-MEMORY-ACCESS-DENIED`、`NXC-MISSION-NOT-FOUND`、`NXC-REVIEW-NOT-FOUND`、`NXC-VALIDATION-INVALID-REQUEST`。
- CT5 **未新增**使命事件类型 / WS 消息类型；记忆导出、导入、规则提案处置与通知读写均不写使命事件。

### 6. 未包含

- 邮件、Webhook、远程审批、系统托盘/桌面推送（D-046 ① 仅做软件内通知与决策中心）。
- 跨作用域自动授权迁移；规则提案批准后的自动应用。
- 记忆导入的整批原子回滚（仅逐条容错跳过敏感/墓碑冲突）。
- 真实模型端到端（CT5 验收使用 mock / 脚本化数据；真实 harness 仅 CT3 小额度 canary）。

## v1 追加：CT6 长期演化（Agent 派生与显式继承 / 改进提案 / 使命洞察）

> 依据：`docs/PRODUCT_DECISIONS.md` D-035（自我改进四层、仅人工审批、不自动应用）、D-046 ②（保留成员身份、显式继承、不复制权限/私有历史、不自动启用）、D-034；规格：`docs/CT_DESIGN.md` §11–§13；验证记录：`docs/VERIFICATION_CT6.md`。实现：`packages/contracts/src/ct6.ts`、`packages/contracts/src/errors.ts`、`apps/server/src/missions/inheritance.ts`、`apps/server/src/improvements/service.ts`、`apps/server/src/missions/insights.ts`、`apps/server/src/db.ts`、`apps/server/src/routes.ts`、`apps/server/src/app.ts`；远程部署（网关远程模式 / 桌面壳 `remote.json` / systemd 与反代样例 / 远程脚本）见 `docs/REMOTE_DEPLOY.md`。本节按已验收实现逐项核对，字段 / 默认值 / 状态码 / 错误码均以源码为准。

### 1. 兼容声明

- `API_VERSION = "1.0.0"`、`ADAPTER_PROTOCOL_VERSION = 1` **不变**；既有 v1 端点、字段、事件与错误码语义不变，本节全部为**追加**。
- 契约新增 `packages/contracts/src/ct6.ts`（全部 `.strict()`）：`agentInheritanceSchema`、`deriveAgentBodySchema`、`agentDeriveResponseSchema`、`agentActivateResponseSchema`、`IMPROVEMENT_LAYERS`、`IMPROVEMENT_PROPOSAL_STATUSES`、`improvementProposalSchema`、`createImprovementProposalBodySchema`、`respondImprovementProposalBodySchema`、`improvementProposalResponseSchema`、`improvementProposalListResponseSchema`、`improvementProposalListQuerySchema`、`missionInsightsSchema`、`missionInsightsResponseSchema` 及对应类型；由 `index.ts` 全量导出。
- `errors.ts`：CT6 新增 **1** 个错误码（`IMPROVEMENT` 分区与错误码枚举位随 FINAL-BE-01 契约一并落盘）：

| 错误码 | HTTP | 含义 |
| --- | --- | --- |
| `NXC-IMPROVEMENT-NOT-FOUND` | 404 | `POST /api/v1/improvement-proposals/:proposalId/respond`（及服务层 `respond`）指向的提案不存在 |

  其余复用既有错误码：`NXC-AGENT-NOT-FOUND`（404）、`NXC-MISSION-NOT-FOUND`（404）、`NXC-MISSION-INVALID-STATE`（409）、`NXC-MEMORY-ENTRY-NOT-FOUND`（404）、`NXC-MEMORY-ACCESS-DENIED`（403）、`NXC-MEMORY-SENSITIVE-CONTENT`（400，派生复制阶段可能上抛）、`NXC-VALIDATION-INVALID-REQUEST`（400）、`NXC-AUTH-UNAUTHORIZED`（401）。
- `MISSION_EVENT_TYPES` 仍为 **32** 个冻结值，**未新增**事件类型或 WS 消息。
- 存储迁移：主库（`<dataDir>/state.sqlite3`）迁移由 v5 升 **v6**（幂等；不改 v1–v5 SQL）：
  - `CREATE TABLE agent_inheritances (id TEXT PRIMARY KEY, source_agent_id TEXT NOT NULL, target_agent_id TEXT NOT NULL, mission_id TEXT, inherited_entry_ids_json TEXT NOT NULL, note TEXT, created_at TEXT NOT NULL)`；索引 `agent_inheritances_source_idx(source_agent_id)`、`agent_inheritances_target_idx(target_agent_id)`；
  - `CREATE TABLE improvement_proposals (id TEXT PRIMARY KEY, mission_id TEXT, agent_id TEXT, layer TEXT NOT NULL, title TEXT NOT NULL, rationale TEXT NOT NULL, proposal_json TEXT NOT NULL, status TEXT NOT NULL, reviewed_by TEXT, reviewed_at TEXT, review_note TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`；索引 `improvement_proposals_status_idx(status, created_at)`、`improvement_proposals_mission_idx(mission_id)`；
  - 共计两表 + 4 索引；`Store` 追加 `insertAgentInheritance` / `getAgentInheritance` / `listAgentInheritances`（`created_at DESC, id DESC`）与 `insertImprovementProposal` / `getImprovementProposal` / `listImprovementProposals`（`created_at DESC, id DESC`，默认 100、上限 200）/ `updateImprovementProposal`（白名单字段）。
- 接线：`registerRoutes` 参数追加 `ct6?: { inheritance?: AgentDerivationService; improvements?: ImprovementProposalService; insights?: InsightsService }`；`registerAgentRoutes` 追加可选参数 `inheritance`；`http.ts` / `app.ts` 透传并构造三服务；`AppHandle` 新增 `agentDerivation`（`AgentDerivationService`）、`improvementProposals`（`ImprovementProposalService`）、`insights`（`InsightsService`）；`createApp` 选项追加 `ct6?: { inheritance?: { now?, newId? }, improvements?: { now?, newId? }, insights?: { now? } }` 供测试注入时钟与 id 生成器。

### 2. CT6 契约要点

#### 2.1 Agent 派生与显式继承（`ct6.ts`）

- `agentInheritanceSchema`：`{ id, source_agent_id, target_agent_id, mission_id: string|null, inherited_entry_ids: string[], note: string|null, created_at }`。
- `deriveAgentBodySchema`（strict）：`{ mission_id: string(min 1), name: string(1..80), behavior_tendency?: enum(BEHAVIOR_TENDENCIES)（faithful_executor / critical_expert / creative_explorer / independent_partner）, memory_scope?: enum(AGENT_MEMORY_SCOPES)（"mission"|"agent"|"none"）, inherit_entry_ids: string[](min 1)[] max 100 默认 [], note?: string(max 500) }`。
- `agentDeriveResponseSchema`：`{ agent: agentSchema, inheritance: agentInheritanceSchema }`；`agentActivateResponseSchema`：`{ agent: agentSchema }`。

#### 2.2 自我改进提案（`ct6.ts`）

- `IMPROVEMENT_LAYERS = ["skill","workflow","plugin","system"]`；`IMPROVEMENT_PROPOSAL_STATUSES = ["pending_approval","approved","rejected"]`。
- `improvementProposalSchema`：`{ id, mission_id: string|null, agent_id: string|null, layer, title, rationale, proposal: Record<string, unknown>, status, reviewed_by: string|null, reviewed_at: string|null, review_note: string|null, created_at, updated_at }`。
- `createImprovementProposalBodySchema`（strict + `superRefine`）：`{ mission_id?: string(min 1)|null, agent_id?: string(min 1)|null, layer, title: string(1..200), rationale: string(1..4000), proposal: Record<string, unknown>（JSON.stringify 后 ≤65536 字符，即 64KB） }`。
- `respondImprovementProposalBodySchema`（strict）：`{ decision: "approve"|"reject", note?: string(max 1000) }`。
- `improvementProposalListQuerySchema`（strict）：`{ status?: IMPROVEMENT_PROPOSAL_STATUSES, mission_id?: string(min 1), layer?: IMPROVEMENT_LAYERS, limit: int 1..200 默认 50 }`。
- `improvementProposalResponseSchema`：`{ proposal }`；`improvementProposalListResponseSchema`：`{ proposals: ImprovementProposal[] }`。

#### 2.3 使命洞察（`ct6.ts`）

- `missionInsightsSchema`（strict）：`{ mission_id, generated_at, cycles: { total, completed, failed, cancelled, interrupted, running }, tasks: { total, succeeded, failed, running, ready, blocked }, budget: { used_tokens, reserved_tokens, unknown_usage_tokens, hard_limit_tokens: int|null, available_tokens: int|null }, memory_entries_count, review_runs_count, review_findings_count, pending_decisions_count, last_cycle_summary: string|null }`（各计数为 int ≥ 0）。
- `missionInsightsResponseSchema`：`{ insights }`。

### 3. 新增 HTTP 端点（CT6 实际注册 6 个）

全部位于 `/api/v1`，受既有 `/api/` Bearer 钩子保护：**无 token → 401 `NXC-AUTH-UNAUTHORIZED`**；请求体 / 查询参数非法 → 400 `NXC-VALIDATION-INVALID-REQUEST`。

| # | 方法与路径 | 请求 | 成功响应 | 常见错误 |
| --- | --- | --- | --- | --- |
| 1 | `POST /api/v1/agents/:agentId/derive` | `deriveAgentBodySchema` | **201** `agentDeriveResponseSchema`（`{ agent, inheritance }`） | 404 `NXC-AGENT-NOT-FOUND` / `NXC-MISSION-NOT-FOUND` / `NXC-MEMORY-ENTRY-NOT-FOUND`；403 `NXC-MEMORY-ACCESS-DENIED`；409 `NXC-MISSION-INVALID-STATE`；400 校验（含记忆作用域为 `none` 却选择条目） |
| 2 | `POST /api/v1/agents/:agentId/activate` | — | 200 `agentActivateResponseSchema`（`{ agent }`） | 404 `NXC-AGENT-NOT-FOUND`；409 `NXC-MISSION-INVALID-STATE`（非 `suspended`） |
| 3 | `POST /api/v1/improvement-proposals` | `createImprovementProposalBodySchema` | **201** `improvementProposalResponseSchema`（`{ proposal }`） | 404 `NXC-MISSION-NOT-FOUND`（mission_id 非空且不存在）/ `NXC-AGENT-NOT-FOUND`（agent_id 非空且不存在）；400 校验（含 proposal 超 64KB） |
| 4 | `GET /api/v1/improvement-proposals` | query：`status`、`layer`、`mission_id`、`limit`（1..200，默认 50） | 200 `improvementProposalListResponseSchema`（`{ proposals }`） | 400 查询不合法 |
| 5 | `POST /api/v1/improvement-proposals/:proposalId/respond` | `respondImprovementProposalBodySchema` | 200 `improvementProposalResponseSchema`（`{ proposal }`） | 404 `NXC-IMPROVEMENT-NOT-FOUND`；409 `NXC-MISSION-INVALID-STATE`（非 `pending_approval`）；400 校验 |
| 6 | `GET /api/v1/missions/:id/insights` | — | 200 `missionInsightsResponseSchema`（`{ insights }`） | 404 `NXC-MISSION-NOT-FOUND` |

#### 3.1 精简示例

`POST /api/v1/agents/agt_lead/derive`：

```json
{ "mission_id": "msn_01", "name": "继承成员", "memory_scope": "agent", "inherit_entry_ids": ["mem_01", "mem_02"], "note": "试派生" }
```

→ `201`：

```json
{
  "agent": {
    "id": "agt_new", "mission_id": "msn_01", "role": "member", "name": "继承成员",
    "status": "suspended", "behavior_tendency": "faithful_executor", "memory_scope": "agent",
    "current_binding_id": null, "created_at": "2026-12-20T03:00:00.000Z", "updated_at": "2026-12-20T03:00:00.000Z"
  },
  "inheritance": {
    "id": "inh_01", "source_agent_id": "agt_lead", "target_agent_id": "agt_new", "mission_id": "msn_01",
    "inherited_entry_ids": ["mem_01", "mem_02"], "note": "试派生", "created_at": "2026-12-20T03:00:00.000Z"
  }
}
```

`POST /api/v1/agents/agt_new/activate` → `{ "agent": { "id": "agt_new", "status": "active", "…": "…" } }`。

`POST /api/v1/improvement-proposals`：

```json
{
  "mission_id": "msn_01", "agent_id": "agt_lead", "layer": "skill",
  "title": "补充部署检查清单", "rationale": "周期复盘发现遗漏",
  "proposal": { "skill": "deploy-checklist", "changes": ["补充回滚核对步骤"] }
}
```

→ `201`：

```json
{
  "proposal": {
    "id": "imp_01", "mission_id": "msn_01", "agent_id": "agt_lead", "layer": "skill",
    "title": "补充部署检查清单", "rationale": "周期复盘发现遗漏",
    "proposal": { "skill": "deploy-checklist", "changes": ["补充回滚核对步骤"] },
    "status": "pending_approval", "reviewed_by": null, "reviewed_at": null, "review_note": null,
    "created_at": "2026-12-20T03:01:00.000Z", "updated_at": "2026-12-20T03:01:00.000Z"
  }
}
```

`GET /api/v1/improvement-proposals?status=pending_approval&layer=skill&limit=20` → `{ "proposals": [ … ] }`。

`POST /api/v1/improvement-proposals/imp_01/respond`：`{ "decision": "approve", "note": "同意记录，暂不实施" }` → `{ "proposal": { "id": "imp_01", "status": "approved", "reviewed_by": "owner", "reviewed_at": "…", "review_note": "同意记录，暂不实施", "…": "…" } }`。

`GET /api/v1/missions/msn_01/insights`：

```json
{
  "insights": {
    "mission_id": "msn_01", "generated_at": "2026-12-20T03:02:00.000Z",
    "cycles": { "total": 1, "completed": 1, "failed": 0, "cancelled": 0, "interrupted": 0, "running": 0 },
    "tasks": { "total": 0, "succeeded": 0, "failed": 0, "running": 0, "ready": 0, "blocked": 0 },
    "budget": { "used_tokens": 1000, "reserved_tokens": 0, "unknown_usage_tokens": 0, "hard_limit_tokens": 400000000, "available_tokens": 399999000 },
    "memory_entries_count": 0, "review_runs_count": 0, "review_findings_count": 0,
    "pending_decisions_count": 0, "last_cycle_summary": "周期完成"
  }
}
```

失败响应使用统一错误信封（示例）：

```json
{ "error": { "code": "NXC-IMPROVEMENT-NOT-FOUND", "message": "改进提案不存在: imp_x", "hint": "检查提案 id", "details": {} } }
```

#### 3.2 端点行为要点

- **derive 预检顺序**（全部通过后才创建任何数据；任何失败均不新增 agent / 继承记录）：
  1. `deriveAgentBodySchema` 解析（非法 400 `NXC-VALIDATION-INVALID-REQUEST`）；
  2. 源 Agent 存在（否则 404 `NXC-AGENT-NOT-FOUND`）；源为 `temp_reviewer` 或 `memory_scope === "none"` → 409 `NXC-MISSION-INVALID-STATE`（该 Agent 无可继承记忆）；
  3. 目标使命存在（否则 404 `NXC-MISSION-NOT-FOUND`）；使命为 `archived` / `completed` → 409 `NXC-MISSION-INVALID-STATE`；
  4. `inherit_entry_ids` 去重保序；若条目非空且 `(memory_scope ?? "agent") === "none"` → 400 `NXC-VALIDATION-INVALID-REQUEST`；
  5. 对每个条目 id：不存在 → 404 `NXC-MEMORY-ENTRY-NOT-FOUND`；`status !== "active"` → 400 `NXC-VALIDATION-INVALID-REQUEST`；`scope_id` 不属于 `scope_agent_<sourceAgentId>` 或（源 Agent 有使命时）`scope_mission_<source.mission_id>` → 403 `NXC-MEMORY-ACCESS-DENIED`（不复制权限与私有历史）。
- **derive 创建语义**：新 Agent `id = newId()`、`mission_id = body.mission_id`、`role: "member"`、`name = body.name`、`status: "suspended"`、`behavior_tendency = body.behavior_tendency ?? source.behavior_tendency ?? null`、`memory_scope = body.memory_scope ?? "agent"`、`current_binding_id: null`。
- **经验复制**：仅当 `memory_scope !== "none"` 时，经 `MemoryProvisioner.ensureAgentScope` 确保 `scope_agent_<newId>`（仅授予新 agent 自身作用域授权，不复制源 Agent 的任何授权）；对每个条目按源行复制 `type` / `title` / `summary` / `body_md` / `tags` / `confidence` / `expires_at` / `experience`（若存在），`source_refs = [...原 source_refs, "inherit:<sourceAgentId>:<entryId>"]`，`idempotency_key = ("inherit:<inheritanceId>:<entryId>").slice(0, 120)`，`change_reason: "inherited experience"`，以 owner 身份 `upsertEntry`；源条目保持不变。复制阶段若 `upsertEntry` 抛错（如敏感内容 400 `NXC-MEMORY-SENSITIVE-CONTENT`）直接上抛，不对已插入的成员行做回滚。
- **继承记录**：写入 `agent_inheritances`（`inherited_entry_ids_json` 为实际复制成功的条目 id 列表，`note` 取 body 或 `null`）；`derive` 返回的 `agent` 为落库后重新读取的视图。
- **activate**：仅 `status === "suspended"` 的 Agent 可激活为 `active` 并刷新 `updated_at`；Agent 不存在 404 `NXC-AGENT-NOT-FOUND`；非 `suspended`（如已 `active`）409 `NXC-MISSION-INVALID-STATE`。派生后不会自动启用，须显式调用该端点。
- **改进提案 create**：`mission_id` 非空时必须存在（否则 404 `NXC-MISSION-NOT-FOUND`）；`agent_id` 非空时必须存在（否则 404 `NXC-AGENT-NOT-FOUND`）；落库 `status: "pending_approval"`、`reviewed_by/reviewed_at/review_note` 为 `null`、`proposal_json = JSON.stringify(body.proposal)`；无任何应用副作用。
- **改进提案 list**：按 `status` / `mission_id` / `layer` 可选过滤，排序 `created_at DESC, id DESC`，截断到 `limit`（schema 默认 50、上限 200）；`proposal_json` 解析失败或非对象按 `{}`。
- **改进提案 respond**：不存在 404 `NXC-IMPROVEMENT-NOT-FOUND`；仅 `pending_approval` 可处置（否则 409 `NXC-MISSION-INVALID-STATE`）；`approve` → `approved`、`reject` → `rejected`，同时写 `reviewed_by: "owner"`、`reviewed_at`（当前时间）、`review_note: body.note ?? null`、`updated_at`；**仅记录审批结果，不应用提案内容、不修改文件、不重启运行时、不扩大权限**（D-035）。
- **洞察**：使命不存在 404 `NXC-MISSION-NOT-FOUND`；`cycles` 计该使命全部周期（分项按 `status` 精确计数，其余状态仅计入 `total`）；`tasks` 取该使命所关联团队的任务（未关联团队为 0；分项统计 `succeeded/failed/running/ready/blocked`，其余状态仅计入 `total`）；`budget` 取使命预算视图的 `used_tokens/reserved_tokens/unknown_usage_tokens/hard_limit_tokens/available_tokens`；`memory_entries_count` 为 `scope_mission_<id>` 的条目数（作用域不存在为 0）；`review_runs_count` / `review_findings_count` 为审查运行数与所有运行下发现项总数；`pending_decisions_count` 为 `status:"pending"` 的决策数；`last_cycle_summary` 取 `status==="completed"` 且 `summary` 非空的周期中 `cycle_no` 最大者（同号按 `ended_at` 取新）的摘要，否则 `null`。

### 4. 语义与边界

- **D-046 ② 显式继承**：派生保留成员身份（新 Agent 为 `member`），仅复制显式选择且属于允许作用域的 active 经验条目到新成员自身作用域；不复制权限、凭据与私有历史；新成员默认 `suspended`，不自动启用，须显式 `activate`；`memory_scope: "none"` 时不建 agent 作用域、不复制条目（此时 `inherit_entry_ids` 必须为空）。
- **D-035 四层改进**：`skill` / `workflow` / `plugin` / `system` 四层提案仅做记录与人工审批（`reviewed_by: "owner"`），不自动应用、不替换运行时；审批结果供后续受控实施与审计。
- **不复制运行态**：派生不创建绑定（`current_binding_id: null`），不复制源 Agent 的会话、binding、决策或审查记录。
- **洞察只读**：不修改任何状态，不触发模型调用。

### 5. 错误码与事件

- 新增错误码：`NXC-IMPROVEMENT-NOT-FOUND`（404）；复用 `NXC-AGENT-NOT-FOUND`、`NXC-MISSION-NOT-FOUND`、`NXC-MISSION-INVALID-STATE`、`NXC-MEMORY-ENTRY-NOT-FOUND`、`NXC-MEMORY-ACCESS-DENIED`、`NXC-MEMORY-SENSITIVE-CONTENT`、`NXC-VALIDATION-INVALID-REQUEST`、`NXC-AUTH-UNAUTHORIZED`。
- CT6 **未新增**事件类型、使命事件或 WS 消息；derive / activate / 提案创建与审批 / 洞察均不写使命事件。

### 6. 未包含

- 提案自动实施、自动替换运行时、自动修改文件或扩大权限。
- 跨使命迁移审批流程（派生目标使命由 `mission_id` 显式指定，且不允许目标使命为 `archived` / `completed`）。
- 派生成员的默认界面管理入口（当前仅 REST API；使命工作空间消费 `GET /api/v1/missions/:id/insights`）。
- 真实模型长期演化 / 多周期演化 E2E（验收使用脚本化 / mock 数据）。

---

## v1 追加：C9 隐私开关与 C1 身份第一刀（2026-12-20）

这一节覆盖前面所有与它冲突的说法。

### 1. 身份：凭据说了算，自报头不算

- **owner**：桌面端的主人令牌（`NEXUSCORE_AUTH_TOKEN` 或启动时随机生成的那枚），全权。
- **session**：服务端签发的每会话凭据，形如 `nxs_...`，库里只存 SHA-256 哈希。会话凭据**只能**调用 `/api/v1/memory/tools/...`，碰决策、预算、事件、备份、会话管理和改自己的记忆设置都返回 403 `NXC-AUTH-FORBIDDEN`。它绑定一个会话，工具调用的作用域还要过 grant 检查，拿别的会话的凭据扩不了权。
- `x-nexus-session-id`、`x-nexus-reviewer-id` 等自报头不再参与授权。无凭据或凭据认不出来就是 401 `NXC-AUTH-UNAUTHORIZED`，绝不默认成 owner。401 和 403 的区别是：前者没有可信身份，后者身份是真的、但这个身份不许做这件事。
- 决策回应必须带真实 actor。非 owner 在服务层就被拒，`responded_by` 写真实身份串，不再写死一个假 owner。
- reviewer、UI 包、远程设备这几类凭据还没真正签发，`identity_credentials` 表形（主库 v7）给它们留了位置。服务层的 reviewer 零记忆隔离现在就在守。

| 方法与路径 | 说明 |
| --- | --- |
| `POST /api/v1/sessions/:id/credential` | owner 签发会话凭据，201。签发即轮换：一个会话同时只有一枚活凭据，明文只在这一次响应里出现 |
| `DELETE /api/v1/sessions/:id/credential` | owner 吊销。过期、已吊销、或会话已删除的凭据都不能再用 |

凭据怎么安全下发到各执行器的真实工具通道（stdin/管道等，不能进 argv、子进程环境明文或磁盘）归契约 v2，本节只定服务端这一侧。

### 2. 会话记忆四模式

`SESSION_MEMORY_MODES = ["default","no_read","read_only","disabled"]`，读写口径统一在契约层的 `sessionMemoryAccess(mode)`。设置里还多了 `private`（私有会话，默认 `false`）。

| 模式 | 注入 | 工具 | 提取 |
| --- | --- | --- | --- |
| `default` | 索引 + 模板 | 全部 | 按 `extract_enabled` |
| `no_read` | 不生成索引；模板只给可写作用域 ID，不列作用域名字和条目 | 只有写入，服务端拒读取和遗忘 | 按 `extract_enabled` |
| `read_only` | 索引 + 只读模板 | 只有读取，服务端拒 `upsert`/`propose_rule`/`forget` | 不提取 |
| `disabled` | 空 | 全拒 | 不提取 |

`invokeTool()` 每次现查会话设置，`authorize()` 再查一层，所以设置改完立刻生效。注入端点的 `?mode=default` 预览也绕不过已存的读取闸。提取是否允许由 `sessionExtractionAllowed()` 同时看模式和 `extract_enabled`；任务入队后才关记忆的，worker 执行前复查会把任务标成 `skipped` 并抹掉 payload 里的对话原文。

### 3. 记住、忘记、删会话

| 方法与路径 | 说明 |
| --- | --- |
| `POST /api/v1/sessions/:id/memory/remember` | `sessionRememberBodySchema`（`title`、`content` 必填，`scope_id`/`type`/`tags`/`idempotency_key` 可选）。不给作用域或类型时按使命绑定推断，来源引用服务端写。模式不允许写入时拒绝 |
| `POST /api/v1/sessions/:id/memory/forget` | `sessionForgetBodySchema`（`scope_id`、`entry_id`、`reason`、`mode: "archive" \| "delete"`）。这是 owner 本人在桌面端的操作，任何模式都允许 |
| `GET /api/v1/sessions/:id/deletion-preview` | 200 `sessionDeletionPreviewSchema`：`counts`（回合/事件/记忆来源引用/带原文的任务/凭据/授权）、`blockers`（非空就是现在删不了）、`retained`（删完还会留下的东西） |
| `DELETE /api/v1/sessions/:id` | 请求体 `{ delete_derived_memories?: boolean }`。预览和执行共用同一套扫描。被团队、使命、活跃 Agent 绑定、审查运行引用，或仍有回合在跑时返回 409 并说清原因。默认只摘派生记忆的来源引用；带 `true` 才通过正式遗忘连条目一起删 |

创建备份的请求体多了 `include_private_sessions`。备份默认排除私有会话和所有模式不是 `default` 的会话，只有显式 `true` 才包含；清单只报告跳过数量，不写私有会话标题。

### 4. 网关、单实例与远程

- 网关不再无条件替来访者补运行时令牌。静态页面、`/api/*`、`/ws` 都要求桌面凭据 cookie，同时校验 Host 必须是 `127.0.0.1:<实际端口>`、Origin 有就必须是网关自己、`Sec-Fetch-Site: cross-site` 拒绝。桌面壳用 `gateway.json` 里的一次性引导令牌换 HttpOnly cookie，换完令牌立即作废并从文件里擦掉；桌面 cookie 不转发给上游。
- 同一个数据目录只能有一个运行时。`createApp()` 先拿排他锁再开库，活着的同机进程会让第二个运行时明确拒绝，崩溃留下的陈旧锁可以回收。
- **远程已禁用**：服务端拒绝非回环绑定，网关和桌面壳见到旧远程配置会明确报错。单个静态全权令牌的远程访问不复存在。
