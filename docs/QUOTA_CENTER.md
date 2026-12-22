# 额度中心（工作包 9.1，后端）

针对真实痛点（如 Codex Plus 五小时窗口冷却需要人工或外部脚本续跑），在服务端统一提供额度窗口状态、来源标注、冷却倒计时与到期自动续跑能力。

## 来源语义（绝不混同）

每个额度窗口均带 `source` 字段：

- `official`：供应商官方接口或官方返回值。
- `manual`：用户手工录入（含重置时间/百分比/剩余量）。
- `estimated`：根据 `usage_receipts` 已结算账本收据推算（非模拟用量）。
- `unknown`：缺少用量或上限（冷却中未录入窗口时也会生成一条 `unknown` 行，确保“谁在冷却、还剩多久”可见）。

## 冷却自动挂起与续跑

- 进入冷却（手动 `POST /api/v1/quota-center/cooldowns` 或断路器因 `rate_limited`/`quota_exhausted` 打开）：
  - 匹配 `session_queue` 中 `queued` 条目改为 `held` 并打上 `cooldown:<id>:<until_at>` 标记（与备份恢复产生的 `held` 严格隔离，绝不误放行恢复的旧队列）。
  - 匹配 `team_deliveries` 中 `pending` 条目推迟 `next_attempt_at` 至 `until_at`。
  - 匹配 `wake_schedules` 中早于 `until_at` 的 `active` 会话唤醒暂设为 `paused`。
- 服务端每 15 秒执行一次 `tick()`（也可通过 `POST /api/v1/quota-center/tick` 立即触发）：
  - 紧急停止按下时保持冻结，不解除、不续跑。
  - 冷却到期后自动释放该冷却名下的挂起项、重置断路器并调用 `runtime.drainQueue(sessionId)` 续跑排队消息，无需人工点“继续”。
  - 所有进入/到期续跑/手动解除动作写入安全审计日志（`quota.cooldown.*`）。

## REST 接口与 CLI

- `GET /api/v1/quota-center` ↔ `nexuscore quota status`
- `GET /api/v1/quota-center/windows` ↔ `nexuscore quota windows`
- `POST /api/v1/quota-center/windows` ↔ `nexuscore quota window-set`
- `DELETE /api/v1/quota-center/windows/:id` ↔ `nexuscore quota window-delete <window-id>`
- `GET /api/v1/quota-center/cooldowns` ↔ `nexuscore quota cooldowns`
- `POST /api/v1/quota-center/cooldowns` ↔ `nexuscore quota cooldown-start`
- `POST /api/v1/quota-center/cooldowns/:id/clear` ↔ `nexuscore quota cooldown-clear <cooldown-id>`
- `POST /api/v1/quota-center/tick` ↔ `nexuscore quota tick`

## 视图层交接点（留给 Astra）

- 额度中心视图消费 `GET /api/v1/quota-center`：按 `source` 显示徽章（官方/手填/推算/未知），按 `active_cooldown_count` / `cooldowns[].remaining_seconds` 显示倒计时与挂起任务数。
- 手填表单提交 `POST /api/v1/quota-center/windows`，提前解除按钮提交 `POST /api/v1/quota-center/cooldowns/:id/clear`。
- 官方订阅窗口抓取适配器尚未逐家接通，前端必须按 `source` 如实区分，不可把 `manual`/`estimated` 展示为官方读数。
