# B14 后台服务与生命周期现状说明

更新日期：2026-12-21。

## 一句话现状

**系统托盘 UI、开机自启（默认关）、Windows 计划任务 / Linux 常驻后台唤醒服务（NexusWake）尚未拍板，当前不做。** 服务端已经把「关窗口使命就停」涉及的退出清理、重启漏跑策略、去重和诚实状态提示收口完毕，避免子进程孤儿和重复触发。

## 已落地（服务端地基）

1. **单实例锁**：`apps/server/src/instance-lock.ts` 在 `createApp()` 最先获取数据目录级文件锁，阻止双开并发写同一 SQLite WAL；启动失败自动释放。
2. **干净退出无孤儿进程（修复 B13-4 / B14）**：`app.close()`（同时服务于桌面嵌入退出与 `main.ts` 的 `SIGINT` / `SIGTERM`）会先停掉 `quotaCenter` / `wakeTimer` / `missionWorker` / `teamWorker` / `memoryAutomationWorker`，再调 `runtime.cancelAll()` 并有界等待（最长 3 秒）回收活跃轮次与子进程树，最后关闭 HTTP 服务、SQLite（主库与记忆库）并释放单实例锁。
3. **重启后漏跑策略与去重**：
   - `catchup: "once"`（默认）：离线或停机期间错过多次定频唤醒时，重启后只补发 **1 次**并累加 `missed_count`，`last_result` 记 `fired_catchup_missed_<N>`。
   - `catchup: "skip"`：离线错过的周期不补发，直接推进到下一个未来时刻并累加 `missed_count`，`last_result` 记 `skipped_missed_<N>`。
   - 使命唤醒去重键：`wake:<wake_id>:<scheduled_for>`，重复 tick 或重启不会向同一使命插入两条相同 `trigger_events`。
   - 崩溃中途认领恢复：`tick()` 先以条件更新写 `firing:<scheduled_for>`，进程崩在触发中途时，下次启动 `wakes.recover()` 将其标为 `unknown` 且不自动补发，防重复花钱。
4. **诚实状态提示**：`GET /api/v1/runtime/presence` 明确返回 `background_service: false`、`tray: false`、`autostart: false`、`tray_status: "pending_decision"`、`autostart_status: "pending_decision"`、`clean_shutdown: true`、`misfire_policy: "catchup_once_or_skip_with_dedupe"` 及中英文警示文案，明确告知用户「关窗口使命就停，但不会留孤儿进程」。

## 自动化验证

- `apps/server/test/stage8-b14-lifecycle.test.ts`：
  - 真实起独立子进程（`setInterval` 长驻），经 `app.close()` 退出后验证 PID 已终止（`ESRCH`，无孤儿进程）。
  - 错过 5 个周期时验证 `catchup: "once"` 只触发 1 次并去重、`catchup: "skip"` 零触发只记数。
  - `firing:` 中断状态重启后诚实标为 `unknown` 不自动重发。
  - `/api/v1/runtime/presence` 诚实字段核验。

## 等拍板与阻塞项

- **托盘 UI 与 NexusWake 常驻触发**：等青柠拍板是否进下一版核心。
- **开机自启（默认关）**：等青柠拍板（涉及办公本常驻资源与用户感知）。
- **Windows 真机休眠 / 关机 / 重启剧本（D21 #13 托盘分支）**：阻塞于上述拍板及 Windows 10/11 真机/虚拟机环境。
