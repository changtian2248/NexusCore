# 8.10 真链路验证记录（agy / Codex / cc-haha）

日期：2026-12-21。

## 1. agy（Antigravity）— 经产品正门实跑，受限于带认证出口代理（如实标阻塞）

使用既有登录态（`HOME=/home/hatch/.agy-qingning/home`，二进制 `/home/hatch/.agy-qingning/bin/agy`，未重新登录、未读取凭据文件内容）和仓库外全新隔离 `NEXUSCORE_DATA_DIR` / 工作区，经 `createApp` → HTTP `/api/v1/sessions` → `POST /messages` 产品正门实跑：

1. **第一道门（严格记忆接管闸）**：直接发消息返回 `409 NXC-MEMORY-TAKEOVER_BLOCKED`（`antigravity` 尚未证明原生记忆关闭）。随后经正式接口 `PATCH /api/v1/memory/takeover/settings` 显式切到 `compat` 模式。
2. **第二道门（真实拉起 `agy`）**：成功拉起 `/home/hatch/.agy-qingning/bin/agy`，但在资格检查阶段返回：
   `NXC-HARNESS-EXEC_FAILED: Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": tls: first record does not look like a TLS handshake`
3. **根因与责任边界**：
   - 本云端容器出口代理 `HTTPS_PROXY` 携带认证信息（`has_auth: true`，未打印或落盘任何代理凭据值）。
   - NexusCore `apps/server/src/adapters/child-env.ts` 按 A4/C5 隔离规则剥离基础 `HTTP_PROXY`/`HTTPS_PROXY`；`apps/server/src/providers/service.ts` `checkUrl()` 亦明确拒绝带用户名/密码的代理 URL（`"代理需要认证的话现在还不支持，明说在这"`）。
   - 因此未绕过安全边界、未将代理凭据写入数据库/环境变量；本轮实跑**未能拿到真实模型回复**，如实标注**受环境带认证代理与产品不支持认证代理阻塞**。
   - 需待直连网络或免认证代理环境复跑，或后续为 NexusCore 代理凭据库补齐认证代理通道。
4. **顺带抓到的真实账本改进点**：前置资格检查失败（未发出有效推理）时，`NXC-HARNESS-EXEC_FAILED` 不在 `NO_CALL_ERROR_CODES`，`usage_receipts` 保守按 `200000` `unknown` 结算（`provider_tokens: 0`）。实际未消耗模型推理额度。
5. 原始脱敏结果见 `agy-front-door-result.json`。

## 2. Codex — 跳过（按约定保留额度）

- 现状：Codex 处于 Plus 五小时窗口冷却且需留额度给 Astra 的 Ember 旗舰主题施工。
- 本轮未发起任何 Codex 模型调用。等冷却结束且 Ember 完工、额度余量确认后再经产品正门验证。

## 3. cc-haha — 真实 `providers.json` 阻塞

- 现状：当前环境无真实 `cc-haha` `providers.json` 与付费账号，未发起真实远端供应商会话。
- 黑盒续接协议根因与跨工作区 3 轮续接修复已在 8.2 完成并留痕（`docs/evidence/stage8-cchaha-resume/`）。
