# 8.10 真链路验证记录（agy / Codex / cc-haha）

日期：2026-12-21。

## 1. agy（Antigravity 1.6.1）— 已通过认证代理凭据通道解卡（正门真跑通过；MCP 工具桥无头授权待核）

### 第一阶段（解卡前 · `agy-front-door-result.json`）

使用既有登录态（`HOME=<AGY_HOME>`，二进制 `<AGY_BIN>`，未重新登录、未读取凭据文件内容）和仓库外全新隔离 `NEXUSCORE_DATA_DIR` / 工作区，经 `createApp` → HTTP `/api/v1/sessions` → `POST /messages` 产品正门实跑：

1. **第一道门（严格记忆接管闸）**：直接发消息返回 `409 NXC-MEMORY-TAKEOVER_BLOCKED`（`antigravity` 尚未证明原生记忆关闭）。随后经正式接口 `PATCH /api/v1/memory/takeover/settings` 显式切到 `compat` 模式。
2. **第二道门（代理阻塞，已修复）**：此前因云端容器带认证代理被剥离且 `checkUrl()` 拒绝带认证 URL，在资格检查阶段报 `tls: first record does not look like a TLS handshake`。
3. **顺带抓到的账本问题**：前置资格检查失败时，`usage_receipts` 保守按 `200000` `unknown` 结算。

### 第二阶段（补齐认证代理凭据通道后 · `agy-auth-proxy-result.json` / `agy-2turn-result.json` / `agy-bridge-result.json`）

已补齐认证代理正式通道：`splitProxyUrl()` 剥离 userinfo 入 `CredentialService` 凭据库（SQLite 只存脱敏 URL 与 `proxy_credential_ref`），`injectProxyAuth()` 仅在 `prepareSessionRun()` 启动子进程时按需注入 env；`managed-config.ts` 同步增加 URL 凭据脱敏；新增 provider/instance `proxy-credential`（PUT/DELETE/`/import`）路由及 6 条 CLI 命令。复用既有 `agy` 1.6.1 登录态（未重新登录、未读凭据值），共跑 4 次短会话（合计 60,991 provider total tokens：1,432 output tokens，含 thinking）：

1. **正门单轮（`agy-auth-proxy-result.json`）**：
   - `passphrase_vault` 初始化 → `POST /api/v1/instances/:id/proxy-credential/import` 从环境变量 `HTTPS_PROXY` 导入（`proxy` 仅存 `http://hatch-egress-proxy:3128`，明文零落盘）。
   - 严格模式先被 `409 NXC-MEMORY-TAKEOVER_BLOCKED` 拦截，切 `compat` 后真实回复 `PONG_AGY_OK\n`，`turn.completed` = `succeeded`。
   - 账本：`usage_source: "provider"`，`input: 12,529` / `output: 46` / `total: 12,575`（注：脚本首版误轮询 `s.json.turns` 导致摘要字段 `turn_status` 打印 `unknown`，实际事件流内 `turn.completed.status` 为 `succeeded`）。
   - 零泄露核验：`proxy_response` / `events_response` / `sqlite_db` / `sqlite_wal` 全为 `false`。
2. **两轮暗号续接 + 录制夹具（`agy-2turn-result.json` + `docs/evidence/d18-fixtures/antigravity-1.6.1-stream-json.ndjson`）**：
   - Turn 1：`17.2s`，`succeeded`，识别并发现 `nexuscore` MCP 工具（`read_file` 读取了 `nexus_status_session.json` / `nexus_memory_search.json` / `nexus_memory_upsert.json`）；账本 `in: 16,360` / `out: 1,094` / `total: 17,454`。
   - Turn 2：`6.0s`，`succeeded`，`same_native_session: true`（复用 `conversation_id`），**暗号 `AGY_ECHO_7419` 准确召回**；账本 `in: 17,009` / `out: 77` / `total: 17,086`（确认 `result.usage` 是累计值，未重复计费）。
   - `.gemini/config/mcp_config.json` 轮末原样恢复（`mcp_config_restored_verbatim: true`）。
   - 实录抓到 3 个适配器解析缺陷并已修复：① 补充 `thinking_tokens` → `reasoning_tokens`；② 处理工具 `state: "ERROR"` 并读 `tool_info.output`/`tool_info.error`；③ 识别 `result.denied_actions` 进降级诊断；④ 接 `tool_channel` 时加 `--no-server` 防共享 server 复用旧桥 env。
3. **MCP 工具桥核验（`agy-bridge-result.json`，含修复前后各 1 次）**：
   - 修复后 `reasoning_tokens: 138`（`in: 13,248` / `out: 175` / `total: 13,423`）、`tool_results` 准确报 `error`、`RUN_DIAGNOSTICS` 明确提示动作被拒、`mcp_config_restored_verbatim: true`。
   - **如实标注缺口**：即使补齐 `readOnlyHint: true` 注解并传 `--mode auto` + `--no-server`，`agy` 1.6.1 无头 print 模式仍拒绝执行 `mcp(nexuscore/nexus_status_session)`（`tool_bridge_audit` 为空 `[]`）。需待确认 `agy` 无头模式 MCP 授权白名单配置后再将 `tool_bridge` 标为已验证（`harness-channels.ts` 如实标为 `limited`）。

## 2. Codex — 跳过（按约定保留额度）

- 现状：Codex 处于 Plus 五小时窗口冷却且需留额度给 Astra 的 Ember 旗舰主题施工。
- 本轮未发起任何 Codex 模型调用。等冷却结束且 Ember 完工、额度余量确认后再经产品正门验证。

## 3. cc-haha — 真实 `providers.json` 阻塞

- 现状：当前环境无真实 `cc-haha` `providers.json` 与付费账号，未发起真实远端供应商会话。
- 黑盒续接协议根因与跨工作区 3 轮续接修复已在 8.2 完成并留痕（`docs/evidence/stage8-cchaha-resume/`）。
