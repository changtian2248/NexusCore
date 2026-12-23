# NexusCore 多端节点与远程手机控制协议 v1

> 版本：v1（`NODE_PROTOCOL_VERSION = 1`，`PHONE_CONTROL_PROTOCOL_VERSION = 1`）  
> 适用范围：阶段 1（节点连接基础）+ 阶段 4（手机操控授权骨架协议层）  
> 契约单一事实源：[`packages/contracts/src/nodes.ts`](../packages/contracts/src/nodes.ts)、[`packages/contracts/src/phone-control.ts`](../packages/contracts/src/phone-control.ts)

## 1. 核心架构与安全边界

1. **三端对等节点**：手机、电脑、服务器均可运行内核，均可主动连接其他节点或接受连接。不依赖中心中继或官方托管服务器。
2. **保留回环默认保护**：现有 `config.ts` 的非回环静态令牌拦截保持不变；远端设备统一使用每设备签发的 `nxd_` 凭据，仅可访问 `/api/v1/node-rpc/*` 与 `/node/ws`，绝不可访问主人面 API（反之主人静态令牌也被禁止冒充远端设备连入 `/node/ws`）。
3. **长期信任与单次操控解耦**：
   - `node_peers` + `identity_credentials(principal_kind='remote_device')` 表示长期设备配对信任。
   - `phone_control_sessions` 表示单次任务级的手机操控授权，绑定 `peer_id`、`target_node_id`、`task_id`、`auth_request_hash` 与 `version`。
   - **“批准一次”永不解释为永久开启手机控制**；终止态（`completed` / `denied` / `timed_out` / `stopped` / `interrupted`）不可复活。
4. **三层权限显式分层**：
   1. `harness_workspace`：Agent/Harness 工作权限（文件/命令/常规工具）。
   2. `system_bridge`：Shizuku / ADB 系统桥能力权限。
   3. `phone_control_task`：手机 App 内针对当前任务的显式操控授权。
   前两层（即便设为 `full_access`）均不得跳过第 3 层。

## 2. 二维码与手动连接地址（阶段 1）

- URI 方案：`nexuscore://pair?v=1&node_id=...&name=...&role=...&host=...&port=...&tls=0|1&code=...&exp=...`
- 主机名校验：`isValidNodeHost` 仅接受合法域名、IPv4 或 IPv6 字面量（拒绝空白、协议头、路径与 `user@` 注入）。
- 配对邀请码：`NXC-XXXX-XXXX-XXXX`，数据库仅存 sha256 哈希与末 4 位提示，默认单次有效、300 秒过期。
- 一次性设备凭据发放：
  1. 手机调用 `POST /api/v1/node-rpc/pair/request` 提交配对码与设备信息，服务端原子递增邀请使用次数并一次性返回 `poll_token`（库内仅存哈希）。
  2. 桌面/服务端主人调用 `POST /api/v1/nodes/pair/requests/:id/approve` 批准配对，签发 `nxd_` 令牌（库内仅存哈希，明文仅在内存暂存 5 分钟）。
  3. 手机携带请求头 `x-nexuscore-pair-poll-token` 调用 `GET /api/v1/node-rpc/pair/status/:id`，首次轮询一次性领取 `device_token`，随后立即销毁内存副本。
- 撤销信任：`POST /api/v1/nodes/peers/:peerId/revoke` 原子执行：标记 `trust_status=revoked` → 吊销全部 `nxd_` 凭据 → 关闭在线 `/node/ws`（关闭码 `4003`）→ 停止该设备全部活跃操控会话（`stop_source=peer_trust_revoked`）。撤销后必须重新扫码/输入新邀请码并再次批准。

## 3. 退避重连策略

默认参数（`DEFAULT_RECONNECT_POLICY`）：`initial_delay_ms=1000`、`max_delay_ms=30000`、`backoff_multiplier=2`、`max_retries=5`、`jitter_ratio=0.2`。  
自动重试耗尽后进入 `retry_exhausted`，停止盲目重试并交由用户选择重连或切换节点。

## 4. 版本化 RPC 与事件信封

### 4.1 `/node/ws` 帧格式（`v: 1`）

- 握手：`node.hello`（携带 `supported_protocol_versions` 与 `after_node_seq`）→ `node.welcome`（返回协商版本 `negotiated_version`、`server_node`、`head_seq`、`heartbeat_interval_ms`、`reconnect_policy`），随后按 `after_node_seq` 重放**仅属于该设备**（`target_node_id === actor.nodeId`）的事件。
- 心跳：`ping` / `pong`（30 秒周期）。
- RPC：`rpc.request` → `rpc.response` / `rpc.error`（支持双向调用）。
- 事件：`event`（桌面 `/ws` 同步转发为 `node.event` 与 `phone_control.event`，不写入会话 `events` 表）。

### 4.2 支持的 RPC 方法

| 方法 | 方向 | 说明 |
|---|---|---|
| `node.ping` / `node.info` / `node.capabilities` | 双向 | 存活探测、节点信息与能力声明 |
| `node.pair.revoke_self` | 设备 → 宿主 | 设备主动撤销自身配对信任 |
| `sessions.list` / `sessions.get` | 设备 → 宿主 | 需 `sessions:read` 范围 |
| `tasks.list` / `approvals.list` | 设备 → 宿主 | 需 `tasks:read` / `approvals:read` 范围 |
| `files.upload.init` | 设备 → 宿主 | 阶段 3 占位（当前诚实返回不支持） |
| `bridge.status` | 双向 | 查询系统桥当前状态 |
| `phone_control.request_auth` | 宿主 → 手机 | 发起任务级手机操控授权请求 |
| `phone_control.auth_response` | 手机 → 宿主 | 回传批准/拒绝/超时与悬浮窗状态 |
| `phone_control.submit_action` | 宿主 → 手机 | 下发有序操控动作 |
| `phone_control.action_result` | 手机 → 宿主 | 上报执行结果或拒绝原因 |
| `phone_control.confirm_external` | 手机 → 宿主 | 回传对外发送二次确认结果 |
| `phone_control.stop` | 双向 | 强制停止（手机端悬浮窗“×”优先） |
| `phone_control.overlay_state` / `phone_control.bridge_state` | 手机 → 宿主 | 上报悬浮窗与系统桥实时状态 |
| `phone_control.policy_sync` / `phone_control.status` | 手机 → 宿主 | 拉取硬禁策略与禁用名单 / 查询会话 |

## 5. 手机操控状态机与强制停止语义（阶段 4）

```mermaid
stateDiagram-v2
    [*] --> requested
    requested --> awaiting_auth
    awaiting_auth --> authorized: App内批准 + 悬浮窗已授权且可见 + 哈希/版本一致
    awaiting_auth --> denied: 用户拒绝
    awaiting_auth --> timed_out: 超时
    authorized --> executing: 动作通过检查点
    executing --> executing: 后续有序动作
    authorized --> awaiting_external_confirm: send_message / post_content
    executing --> awaiting_external_confirm: send_message / post_content
    awaiting_external_confirm --> executing: 用户逐条确认或拒绝该动作
    authorized --> completed: agent_completed
    executing --> completed: agent_completed
    awaiting_external_confirm --> completed: agent_completed
    requested --> stopped
    awaiting_auth --> stopped
    authorized --> stopped: 悬浮窗×停止 / 用户停 / 撤销信任 / 紧急停止
    executing --> stopped
    awaiting_external_confirm --> stopped
    authorized --> interrupted: 悬浮窗权限撤销 / 断连 / 系统错误
    executing --> interrupted
    awaiting_external_confirm --> interrupted
```

### 硬性限制（服务端 + 手机本地执行桥双重强制执行）

- **金融/支付类硬禁**：内置银行、支付宝、云闪付、PayPal、加密钱包等包名清单 + 边界关键词 + 应用展示名 + 敏感支付组件（如微信 `.plugin.wallet` / `.plugin.remittance` / `.plugin.luckymoney`）规则。**即使用户显式表示允许也不能覆盖**。
- **用户禁用名单**：支持精确包名与 `pkg.*` 通配，`effect` 仅允许 `deny`。
- **对外发送二次确认**：`send_message` 与 `post_content` 绝不直接下发，必须逐条用户确认。
- **悬浮窗停止语义**：授权批准前与动作提交前均强制校验 `overlay_permission === "granted" && overlay_visible === true`；运行中丢失权限或不可见立即进入 `interrupted` 并取消队列；悬浮窗“×”触发后立即置 `stopped`、原子取消全部未执行动作，并忽略迟到结果（且记录 `phone_control.action.late_result_ignored` 审计）。
- **强停优先级**：`emergency_stop (100) > overlay_stop_button (95) > overlay_permission_revoked (90) > peer_trust_revoked (85) > user_in_app_stop (80) > remote_stop (50) > peer_disconnected / bridge_disconnected (40) > system_error (30) > auth_timeout (20) > agent_completed (10)`。若会话已处于低优先级终止态，迟到的高优先级手机端强停会提升 `stop_source` 并写入 `phone_control.stop.priority_override` 审计，但**绝不复活会话为活跃态**。
- **审计必记字段**（`GET /api/v1/phone-control/audit`，支持 `peer_id` / `task_id` / `session_id` / `stop_source` 过滤；完整安全审计事件轨迹：`GET /api/v1/phone-control/audit/:sessionId/events`）：`session_id`、`task_id`、`initiating_node_id`、`peer_id`、`target_node_id`、`auth_outcome`、`requested_at`、`started_at`、`ended_at`、`failure_reason`、`stop_source`、`cancelled_action_count`。

## 6. HTTP API 路由一览

### 主人面（需 owner Bearer 令牌）

- 节点：`GET/PATCH /api/v1/nodes/self`、`GET/POST /api/v1/nodes/peers`、`GET/PATCH /api/v1/nodes/peers/:peerId`、`POST /api/v1/nodes/peers/:peerId/revoke`、`POST /api/v1/nodes/peers/:peerId/reconnect-state`、`POST /api/v1/nodes/peers/:peerId/rpc`
- 配对：`GET/POST /api/v1/nodes/pair/invites`、`DELETE /api/v1/nodes/pair/invites/:inviteId`、`GET /api/v1/nodes/pair/requests`、`POST /api/v1/nodes/pair/requests/:requestId/approve`、`POST /api/v1/nodes/pair/requests/:requestId/reject`、`GET /api/v1/nodes/events`
- 手机操控：`GET /api/v1/phone-control/policy`、`GET/POST /api/v1/phone-control/blocklist`、`DELETE /api/v1/phone-control/blocklist/:packagePattern`、`GET /api/v1/phone-control/check-app`、`GET /api/v1/phone-control/devices`、`POST /api/v1/phone-control/devices/:peerId/overlay`、`POST /api/v1/phone-control/devices/:peerId/bridge`、`GET/POST /api/v1/phone-control/sessions`、`GET /api/v1/phone-control/sessions/:sessionId`、`POST /api/v1/phone-control/sessions/:sessionId/auth`、`GET/POST /api/v1/phone-control/sessions/:sessionId/actions`、`POST /api/v1/phone-control/sessions/:sessionId/actions/:actionId/confirm-external`、`POST /api/v1/phone-control/sessions/:sessionId/stop`、`POST /api/v1/phone-control/sessions/:sessionId/complete`、`GET /api/v1/phone-control/audit`、`GET /api/v1/phone-control/audit/:sessionId/events`

### 远端设备协议面

- 免 Bearer（短时码 / 一次性 `poll_token`）：`POST /api/v1/node-rpc/pair/request`、`GET /api/v1/node-rpc/pair/status/:requestId`
- 需 `nxd_` 设备凭据：`POST /api/v1/node-rpc/hello`、`POST /api/v1/node-rpc/call`、`GET /api/v1/node-rpc/events`、WebSocket `/node/ws`
