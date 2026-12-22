# B14 后台服务、系统托盘与开机自启（服务端地基）

更新日期：2026-12-22。

## 青柠拍板结论

- **系统托盘**：确认需要。服务端地基（隐藏到托盘偏好、单实例锁、宿主挂载状态、窗口事件裁决、后台继续运行计数、干净退出接线）由后端完成；**托盘 UI 本体（Tauri `TrayIconBuilder`、菜单、图标、`CloseRequested` 拦截）归 Astra**。
- **开机自启**：确认需要，**默认关闭**，用户可在设置与 CLI 中显式开关。
- **诚实原则**：在桌面托盘 UI 尚未调用 `POST /api/v1/runtime/tray/attach` 挂载前，`GET /api/v1/runtime/presence` 与 `GET /api/v1/runtime/desktop` 如实返回 `tray: false`、`tray_status: "ready_backend_awaiting_ui"`、`effective_close_behavior: "quit"`，绝不虚报已在后台托盘运行。

## 已落地（服务端地基与 CLI）

1. **单实例锁**：`apps/server/src/instance-lock.ts` 在 `createApp()` 最先获取 `<dataDir>/runtime/instance.lock` 排他锁，阻止双开并发写 SQLite WAL；`GET /api/v1/runtime/desktop` 返回锁文件路径与启用状态。
2. **干净退出无孤儿进程**：`app.close()`（同时接入 `SIGINT` / `SIGTERM`、`desktop.setQuitHandler()`、`POST /api/v1/runtime/quit` 与 `window-event` `quit_requested --execute`）先幂等停止 `quotaCenter` / `wakeTimer` / `missionWorker` / `teamWorker` / `memoryAutomationWorker`，再调 `runtime.cancelAll()` 并有界等待（最长 3 秒）回收活跃轮次与子进程树，最后关闭 HTTP 服务、SQLite 并释放单实例锁。
3. **托盘宿主状态与窗口事件裁决（`apps/server/src/desktop/`）**：
   - `GET /api/v1/runtime/desktop`：返回偏好、`effective_close_behavior`、`tray_host`、单实例锁、自启明细与活跃使命/唤醒/轮次计数。
   - `PATCH /api/v1/runtime/desktop`：调整 `close_behavior`（`hide_to_tray` / `quit`）与 `start_minimized`。
   - `POST /api/v1/runtime/tray/attach`：Astra 托盘 UI 挂载/卸载登记（写入安全审计）。
   - `POST /api/v1/runtime/window-event`：裁决 `close_requested` / `hidden_to_tray` / `restored` / `quit_requested`。
   - `POST /api/v1/runtime/quit`：触发幂等干净退出。
4. **开机自启三平台后端（默认关闭）**：`apps/server/src/desktop/autostart.ts`
   - Linux（`xdg_desktop`）：写入/解析/删除 `$XDG_CONFIG_HOME/autostart/nexuscore.desktop`（默认 `~/.config/autostart/nexuscore.desktop`），遵循 Desktop Entry 规范转义，拒绝换行/NUL 注入。**已在本 Linux 云端宿主真验**。
   - macOS（`launch_agent`）：写入/解析/删除 `~/Library/LaunchAgents/com.nexuscore.desktop.plist`，XML 实体严格转义。**逻辑与文件渲染已单测；macOS 真实登录自启阻塞（无 macOS 机器）**。
   - Windows（`windows_registry`）：经 `reg.exe` 参数数组（零 shell 拼接）操作 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\NexusCore`，拒绝双引号与控制字符。**参数与状态机已用注入 runner 单测；Windows 真实注册表读写与登录自启阻塞（无 Windows 10/11 机器）**。
   - 接口：`GET /api/v1/runtime/autostart`、`PUT /api/v1/runtime/autostart`。
   - CLI：`nexuscore runtime desktop`、`runtime desktop-set`、`runtime autostart`、`runtime autostart-set`、`runtime tray-attach`、`runtime window-event`、`runtime quit --yes`。
5. **重启后漏跑策略与去重**：保持 `catchup: "once"` / `"skip"`、`wake:<id>:<scheduled_for>` 去重键、`firing:` 崩溃恢复标 `unknown` 不自动重发。

## 自动化验证

- `apps/server/test/stage8-b14-lifecycle.test.ts`：真实子进程退出零孤儿、漏跑策略与去重、`firing:` 恢复、`/api/v1/runtime/presence` 诚实字段。
- `apps/server/test/stage9-desktop-lifecycle.test.ts`：Linux XDG 真实落盘与解析、macOS plist 单测、Windows `reg.exe` runner 单测、非 Windows 宿主诚实阻塞、单实例锁拒绝、托盘挂载/隐藏/恢复/卸载、策略切换、非法路径 400 校验、安全审计留痕、`POST /api/v1/runtime/quit` 真杀活跃子进程零孤儿。

## 给 Astra 的接线交接点

- 桌面启动完成并成功创建托盘图标后调用 `POST /api/v1/runtime/tray/attach`（`attached: true, tray_available: true, platform, version, pid`）。
- 主窗口收到 `CloseRequested` 时调用 `POST /api/v1/runtime/window-event`（`event: "close_requested"`）：返回 `action === "hide_to_tray"` 时隐藏窗口并上报 `hidden_to_tray`；返回 `"quit"` 时走退出。
- 托盘「打开主窗口」恢复后上报 `restored`；托盘「退出」调用 `POST /api/v1/runtime/quit`。
- 设置页展示并读写 `GET/PATCH /api/v1/runtime/desktop` 与 `GET/PUT /api/v1/runtime/autostart`（标注默认关闭与跨平台验证状态）。

## 阻塞与解锁条件

- **Windows 注册表与登录自启真验**：缺 Windows 10/11 真机/虚拟机；解锁后在普通权限与中文用户名账号下实测开关、注销重登、最小化启动与卸载清理。
- **macOS LaunchAgent 登录自启真验**：缺 macOS 机器；解锁后实测 `~/Library/LaunchAgents/com.nexuscore.desktop.plist` 注销重登。
- **托盘 UI 本体与原生系统托盘交互**：归 Astra（Tauri 2 `TrayIconBuilder` + 菜单 + 图标 + 桌面环境托盘可用性实测）。
