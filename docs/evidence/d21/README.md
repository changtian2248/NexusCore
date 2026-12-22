# D21 15 个端到端场景验收证据汇总

日期：2026-12-21 · 基线提交：`6804225` · 平台：`linux/x64`（Node `v24.22.1`）。
全部真模型调用均走产品正门（`createApp` + HTTP API + `passphrase_vault` + 认证代理凭据通道），MiniMax 仅用国内端点 `https://api.minimaxi.com/anthropic`（模型 `MiniMax-M3.1-Flash`），`agy` 1.6.1 复用既有登录态（未重登、未读凭据），Codex 按约定跳过（额度留给 Ember）。全部临时目录位于仓库外，落盘前全目录扫描确认零 API Key 与零代理密码泄露。

> 诚实口径：模拟执行器跑通的标「模拟闭环通过」，缺关键真实环节的标「部分」，受环境/账号/拍板阻塞的标「阻塞」并写死解锁条件；绝不把模拟或阻塞改名叫通过。

## 15 场景逐项判定表

| # | 场景 | 判定 | 对端类型 | 证据文件 | 花费（output tokens） | 阻塞 / 遗留缺口与解锁条件 |
|---|---|---|---|---|---|---|
| 01 | 清洁安装 | **阻塞** | 无（缺真机） | `docs/PACKAGING.md`、`docs/evidence/a10-a11/` | 0 | 缺 Windows 10/11 真机/VM（无 Node、中文用户名）、缺 `appimagetool`/Rust/`libwebkit2gtk`（无法打出最终 AppImage）、未在干净 Ubuntu VM 实装 `.deb`。解锁：接入 Windows/Linux CI runner 与真机矩阵。 |
| 02 | 逐家运行 | **部分** | 真实模型（6+1 家） | `docs/evidence/d18-fixtures/conformance-real-2026-12-21.json`、`stage5-claude/`、`stage6-adapters/`、`stage9-codex-live/` | 见 D18 与 stage9-codex-live（Codex 0.164: 587 out / 0.179: 83 out） | 2026-12-22 按版本分格登记 Codex（`gpt-6-luna`）：`0.164.0-alpha.9` 已证 `streaming`/`resume`/`cancel`/`usage`（宿主缺 `codex-code-mode-host` 阻塞 `tool_bridge`）；`0.179.0` 完整发行包已证 `tool_bridge`/`streaming`/`usage`（`resume`/`cancel` 待补跑）；`cc-haha` 缺真实 `providers.json`（仅用黑盒 sidecar + MiniMax）。 |
| 03 | 统一供应商 | **部分** | 本地桩 + MiniMax 真模型 | [`03-unified-providers.json`](03-unified-providers.json) | MiniMax 8（桩 5） | 双供应商不串 Key、重启后认证代理与配置生效、MiniMax 真请求 `PONG_D21_03` 全过；**缺口（归 Astra）**：渲染层 `apps/desktop/renderer/src/features/m5/panels/ProfilesPanel.tsx:276` 仍保留 `providerOptional` 文本框。 |
| 04 | 普通会话并存 | **部分** | Claude Code + `agy 1.6.1` 真模型 | [`04-coexisting-sessions.json`](04-coexisting-sessions.json) | MiniMax 11 + `agy` 166 | 并发两轮暗号、首轮后锁定（改 harness 409）、重启恢复、原生 ID 稳定、归档与导出均过（另抓获 `agy` 第 2 轮 `total=in+out` 不含 `cache_read`）；**缺口**：截图附件真收仅 mcode/DSH 验过（`stage7-attachments/`），Claude/cc-haha 为桩捕获，`agy`/Codex 未测。 |
| 05 | 持久跨 Harness 团队 | **阻塞**（`Claude+DSH` 对照部分） | 真实模型跨 Harness | [`05-cross-harness-team.json`](05-cross-harness-team.json)、[`05b-claude-dsh-team.json`](05b-claude-dsh-team.json) | `05`：MiniMax 8,422 + `agy` 5,693；`05b`：2 笔结算前退出未落数（`reserved`） | **主场景阻塞**：`agy 1.6.1` 无头 print 模式拒执行 `mcp(nexuscore/nexus_team_send_message)` 与 `nexus_team_submit_result`，无法作为团队对等成员主动发信/交任务；Codex 跳过。解锁：确认 `agy` 无头 MCP 授权白名单并重跑。**对照 `05b`**：`claude-code` lead ↔ `dsh` keeper 广播与真实非回声 MCP 私信（`RELAY_CC_DSH_7142`）已证，未覆盖自主拆依赖任务与产物回收。 |
| 06 | 团队干预 | **通过**（注：单家取消） | Claude Code 真模型 | [`06-team-intervention.json`](06-team-intervention.json) | 0（两笔取消诚实记 `unknown`） | `POST /tasks/:id/cancel` 200、无残留 `sleep` 进程、暂停/恢复 10 次收据数（2→2）与 `attempt_count`（1→1）不增、改换锁定成员 409。缺口：未逐家验证不支持 steer 的排队提示；取消前未显式断言 `sleep` 已进入进程树（已在后续 D18 复验取消）。 |
| 07 | 并发与故障 | **模拟闭环通过** | 模拟执行器 + 真实 `SIGKILL` | [`07-concurrency-faults.json`](07-concurrency-faults.json) | 0 | 33/34 pass（0 fail，1 skip 为容器 root 绕过只读权限位）。隔离/冲突/验收门打回、唤醒冻结、死租约回收、工具幂等账 `unknown` 全过。缺口：未在真实多模型并发写同仓库与真实断网下复跑。 |
| 08 | 预算共享 | **通过**（跨家口径已齐） | 离线账本 + 七家真实 usage 样本 | [`08-budget-sharing-offline.json`](08-budget-sharing-offline.json)、`docs/evidence/stage9-codex-live/` | 0（Codex 样本见场景 02） | 37/37 pass。原子预留、额度池串联、未知不记零、交互保留区、自批增额拒绝、冷却自动挂起与续跑全过。2026-12-22 补齐 Codex 4 轮样本（`total=in+out` 含缓存与推理），七家真实 cache 口径全部对账并冻结。 |
| 09 | 统一记忆 | **部分** | Claude Code → DSH 真模型 MCP | [`09-unified-memory.json`](09-unified-memory.json) | MiniMax 1,876 | 零手工授权、`claude-code` 写入 → `dsh 0.2.2-rc.5` 跨家检索命中 `NXM_CANARY_6529`、`no_read` 注入为空、忘记成功、`disabled` 设置持久化。**缺口**：① C13 真模型改写绕过精确墓碑复活（`docs/evidence/c13-c14-minimax/`）；② 全 7 家原生关闭 canary 未齐（`docs/evidence/c10-takeover/`）。 |
| 10 | 隐私与负向权限 | **模拟闭环通过** | 离线服务/FS + Linux `bwrap` | [`10-privacy-negative.json`](10-privacy-negative.json) | 0 | 45/45 pass。跨项目/私有会话/审查员隔离拒绝、只读成员拒绝写入、假 Key 脱敏不入日志/索引/导出、UI 包写 API 拒绝、Linux `bwrap` 沙箱金丝雀通过。缺口：真实模型逐家负向越权未覆盖全部 7 家。 |
| 11 | 长期使命 | **模拟闭环通过** | 模拟执行器多周期 | [`11-mission-multicycle-sim.json`](11-mission-multicycle-sim.json) | 0 | 43/43 pass。第二周期提示词含第一周期结果、审批回流、盲审强隔离或拒标独立、预算刷新唤醒。历史单周期真跑见 `docs/evidence/b1112-mission/b1112-mission-real.json`。缺口：真实多周期无人值守未跑。 |
| 12 | 使命授权 | **模拟闭环通过** | 模拟执行器 + 真实策略引擎 | [`12-mission-authorization.json`](12-mission-authorization.json) | 0 | 25/25 pass。倾向与权限解耦、越界进统一审批队列、批/拒语义、增额过期与部分批准、撤权即停。缺口：真实模型越界审批仅 Claude Code 有单家证据（`docs/evidence/a7-approvals/`）。 |
| 13 | 托盘与重启（条件项） | **部分（后端已落地，UI 归 Astra）** | 真实子进程生命周期 + XDG 落盘 | [`13-tray-lifecycle-foundation.json`](13-tray-lifecycle-foundation.json)、`apps/server/test/stage9-desktop-lifecycle.test.ts` | 0 | 青柠已拍板托盘与默认关开机自启。服务端地基、单实例锁、干净退出无孤儿、Linux XDG 真验与 7 条 CLI 已落地（详见 `docs/B14_LIFECYCLE.md`）。托盘 UI 本体归 Astra；Windows/macOS 真机注册表/LaunchAgent 登录与休眠剧本仍阻塞（缺对应真机）。 |
| 14 | 备份与恢复 | **离线通过** | 离线双隔离目录 | [`14-backup-restore.json`](14-backup-restore.json) | 0 | 49/49 pass。真 ZIP、Ed25519 验签、按实际内容判定含 Key 强制加密、错密码/篡改/伪造拒绝、恢复不自动开跑、双隔离目录完整换机迁移演练、v19→v22 升级回滚。缺口：跨 Windows↔Linux 真机迁移未测。 |
| 15 | 实际发布包 | **阻塞** | 无（缺真机/构建链） | `docs/PACKAGING.md` | 0 | 同场景 01：缺 Windows 10/11 真机矩阵、Linux 干净 `.deb` 实装 VM、以及云端缺 `appimagetool`/Rust/`libwebkit2gtk`。解锁：CI runner 产出并真机验收。 |

## 本轮观察到的真实协议漂移
- `09-unified-memory.json` 中 `claude-code 2.1.353` 对接 MiniMax 国内端点时，触发 `PROTOCOL_MAY_HAVE_CHANGED` 诊断：`19 条未知事件（system/thinking_tokens×19）`。
- `04-coexisting-sessions.json` 中 `antigravity 1.6.1` 第 2 轮返回 `input_tokens: 2918, cache_read_tokens: 11846, output_tokens: 61, total_tokens: 2979`（`total = input + output`，不含 `cache_read`），与 `hermes` 口径同类，异于 Anthropic 兼容四家（`total = input + output + cache`）。
