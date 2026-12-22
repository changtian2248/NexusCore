# 第六阶段其余适配器真测（2026-12-21）

`stage6-real.json` 是 `scripts/adapters/stage6-adapters-real.mjs` 的原始记录：全新数据目录，产品正门建供应商、实例和会话，MiniMax 国内端点真调用。没登录任何账号，密钥扫描全目录零命中。

- mcode 0.8.9：官方 `minimax_api` 首轮读+写+MCP 状态工具，暗号续接，服务端重启后恢复。取消那轮的 `sleep 60` 被 mcode 自己的权限确认拦下、根本没跑起来，所以取消不算验过。
- DSH 0.2.2-rc.5：每轮 Cordis patch 的自定义供应商首轮读+写+MCP，长回答触发 8 KiB 截断并补发，续接、取消、重启恢复都通。DeepSeek 官方路由没真 Key。
- Hermes 官方安装：命名供应商加 `key_env`，读+写、工具卡片、`--resume local-…`、取消、重启恢复。常驻 gateway 守护进程在取消后仍在（空闲退出），工具桥因此故意不接。
- Codex 0.179.0：`model/list` 免登录拉到 12 个官方模型；`login status` 未登录。真链路等 OpenAI/ChatGPT 账号或官方 API Key。
- Antigravity 1.6.1：`login --status` 退出 1 并直说 not signed in。真链路等 Google 账号。

正式真测输出 12,420 token（13 张收据）。探针和排障轮次另有千级消耗，挂起轮次的上游消耗未知，报告里单独说明。
