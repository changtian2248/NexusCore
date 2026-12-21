# 团队自签发身份令牌（工作包 8.6）

决策口径：按 `product-gaps-plan.md` 第 5 节问题 4 推荐落地——**NexusCore 自己签发独立的团队身份令牌**，不复用、不绑定任何第三方 harness 的登录凭据。

## 契约与权限模型

- **令牌前缀**：`nxc_tid_`（32 字节随机值，明文仅在轮换响应中出现一次；数据库 `identity_credentials` 只存 SHA-256 哈希和前 16 位十六进制指纹）。
- **主体键**：`principal_kind = "team_identity"`，`principal_id = "<team_id>:<member_id>"`。
- **角色作用域**：
  - `lead`：`["team:message:send", "team:broadcast", "team:dispatch"]`
  - `member`：`["team:message:send"]`（默认不可广播）
- **HTTP 边界**：`team-identity` 令牌只允许调用所属团队的 `POST /api/v1/teams/:id/messages`（且 `from_member_id` 必须与令牌成员一致、`broadcast` 必须具备 `team:broadcast` 作用域）与 `GET /api/v1/teams/:id/identity`。跨团队、审批、预算、备份和设置等接口一律 403 并记审计。
- **生命周期**：创建团队和新增成员时自动签发；存量团队发送消息时懒补签；移除成员时吊销该成员令牌；归档或完成团队时吊销全队令牌；轮换时立即吊销旧令牌并返回新令牌明文一次。
- **消息完整性摘要**（数据库迁移 v20）：`team_messages` 新增 `identity_source`（`nexuscore_team_identity` / `owner` / `system`）、`identity_credential_id`、`identity_fingerprint`、`identity_digest`（SHA-256 绑定凭据 ID、团队、发件人、类型、收件人、正文哈希和创建时间）。存量旧消息保持 `null`，核验接口诚实返回 `verified: false`。

## 接口与 CLI

- `GET /api/v1/teams/:id/identity` ↔ `nexuscore team identity <team-id>`
- `POST /api/v1/teams/:id/identity/rotate` ↔ `nexuscore team identity-rotate <team-id> [--member <member-id>]`
- `GET /api/v1/teams/:id/messages/:mid/verify` ↔ `nexuscore team message-verify <team-id> <message-id>`

## 视图层交接点（留给 Astra）

- 团队详情页可展示每名成员的 `identity.issuer`、`fingerprint`、`scopes`、`revoked_at`（绝无明文）及“轮换身份令牌”按钮（提示明文只显示一次）。
- 团队消息气泡可展示 `identity_source` 与核验徽章（调用 `GET /api/v1/teams/:id/messages/:mid/verify`）。
