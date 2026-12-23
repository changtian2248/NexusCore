# Astra 前端精修交接说明（桌面节点面板 + Android 端）

> 后端与协议骨架已就绪；视觉精修、真实 CameraX 扫码 UI、可拖动 WindowManager 悬浮窗 View 及厂商后台引导卡片交由 **Astra** 接手。

## 1. 桌面端渲染层可对接接口

- **实时推送（复用现有 `/ws`）**：
  - `{ type: "node.event", event: NodeProtocolEvent }`（配对申请、批准/拒绝、连接/断开、撤销）
  - `{ type: "phone_control.event", event: NodeProtocolEvent }`（操控授权请求/决定、对外发送二次确认、动作状态变化、悬浮窗/桥状态变化、停止）
- **配对与节点管理面板**：
  - 本机身份：`GET/PATCH /api/v1/nodes/self`
  - 生成二维码：`POST /api/v1/nodes/pair/invites` → 直接将返回字段 `qr_uri` 渲染为二维码，展示 `pair_code` 与 `invite.expires_at` 倒计时
  - 审批队列：`GET /api/v1/nodes/pair/requests?status=pending` + `POST .../approve` / `POST .../reject`
  - 节点列表与撤销：`GET /api/v1/nodes/peers`、`POST /api/v1/nodes/peers`、`POST .../revoke`、`POST .../reconnect-state`
- **手机操控审计与策略面板**：
  - 设备在线/悬浮窗/桥状态：`GET /api/v1/phone-control/devices`
  - 策略与禁用名单：`GET /api/v1/phone-control/policy`、`POST/DELETE /api/v1/phone-control/blocklist`
  - 会话控制与强制停止：`GET/POST /api/v1/phone-control/sessions`、`POST .../stop`、`GET /api/v1/phone-control/audit`

完整协议字段见 [`NODE_CONTROL_PROTOCOL.md`](NODE_CONTROL_PROTOCOL.md)。

## 2. Android 端工程入口与替换边界

目录：`apps/android/`

- **保持不动（协议与安全核心）**：
  - `core/models/*`（NodeModels、PhoneControlModels、WorkbenchModels）
  - `core/security/FinancialHardBan.kt`（金融/支付硬禁终审，不可提供放行入口）
  - `core/control/PhoneControlEngine.kt`（本地任务级授权与强制停止状态机）
  - `core/network/*`（HTTP RPC、`/node/ws` 客户端、退避重连控制器）
  - `core/AppContainer.kt`（统一依赖注入与状态源）
- **可全面精修与替换（UI 层）**：
  - `ui/theme/NexusTheme.kt`（替换默认浅色主题，接入移动端设计系统）
  - `ui/components/CommonScaffold.kt`（替换朴素横滑 Chip 导航为底部栏/抽屉/手势导航）
  - `ui/screens/*`（共 9 个页面：首次运行模式选择 + 节点、会话、任务、审批、终端、文件、设置、桥状态）
  - 唯一状态契约：`ui/state/AppUiState.kt` 中的 `AppUiState` 与 `AppActions`（如扩字段请先同步通知后端）

### 待 Astra 补齐的原生能力挂载点

1. **CameraX 扫码**：扫描到 `nexuscore://pair?...` 后调用 `actions.onQrUriScanned(rawUri)`。
2. **真实悬浮窗 View**：实现 `OverlayController` 接口替换 `ProtocolOverlayController`，确保：尺寸适中、可拖动、带明显“×”停止按钮，点击后立即调用 `onStopPressed` 回调（协议层会同步取消队列并通知桌面端）。
3. **Android Keystore**：实现 `DeviceCredentialStore` 替换 `InMemoryDeviceCredentialStore`，加密持久化 `nxd_` 设备凭据。
4. **通知权限与厂商后台引导**：基于真实设备品牌与系统版本提供引导，不伪装系统包名。

## 3. 精修时不可削弱的安全与产品红线

- 远程模式（连接电脑 / 连接服务器）全程不得触发 PRoot 系统包下载。
- 手机操控授权弹窗必须清楚显示发起节点、任务 ID、操作用途；不得隐式同意，也不得显示“永久允许操作手机”。
- 金融与支付类硬禁清单仅只读展示，禁止提供“仍要允许”按钮。
- 发送聊天消息 / 发布内容等对外动作的二次确认弹窗必须与任务级授权弹窗明确区分。
- 应用内免打扰（DND）仅改变通知提示方式，不得静音/跳过安全授权或关闭悬浮窗。
- 悬浮窗权限未授予或悬浮窗未显示时，批准按钮必须保持不可执行或明确报错提示。
- Shizuku / ADB 桥未连接或设备不支持某能力时，必须诚实标注，不得假装成功。
