# CT6 验收记录 · 长期演化与扩展（Agent 派生与显式继承 / 改进提案 / 使命洞察 / 远程部署）

> 日期：2026-12-20 · 依据：ROADMAP CT6、D-034（桌面端 + 本地后台服务 + 远程服务器/NAS）、D-035（自我改进四层、人工审批、不自动替换承载运行时）、D-046 ②（长期团队保留成员、显式选择继承、不复制权限与私有历史、不自动启用）、D-046 ④（Linux 包受环境限制则交付脚本 + CI）。
> 实现：`FINAL-BE-01`（CT6 契约，与 CT5 同单）、`CT6-BE-03`（后端 + 主库迁移 v6）、`CT6-BE-04`（远程部署：网关远程模式 + Tauri 远程配置 + systemd/反代/脚本/文档；原单 worker 中断后由 `CT6-BE-04-R` 恢复完成）。

## 1. 契约（FINAL-BE-01，`packages/contracts/src/ct6.ts`）

- `agentInheritanceSchema`、`deriveAgentBodySchema`（`inherit_entry_ids` ≤100 默认 `[]`）、`agentDeriveResponseSchema`、`agentActivateResponseSchema`。
- `IMPROVEMENT_LAYERS = ["skill","workflow","plugin","system"]`、`IMPROVEMENT_PROPOSAL_STATUSES = ["pending_approval","approved","rejected"]`、`improvementProposalSchema`、`createImprovementProposalBodySchema`（`proposal` 序列化 ≤ 65536 字符）、`respondImprovementProposalBodySchema`（approve/reject + note ≤1000）、`improvementProposalResponseSchema`/`ListResponseSchema`/`ListQuerySchema`（limit 默认 50 上限 200）。
- `missionInsightsSchema`（cycles/tasks 分状态计数、budget 摘要、`memory_entries_count`、`review_runs_count`、`review_findings_count`、`pending_decisions_count`、`last_cycle_summary`）+ `missionInsightsResponseSchema`。
- 错误码：`NOTIFICATION_NOT_FOUND` / `IMPROVEMENT_PROPOSAL_NOT_FOUND` 等（与 CT5 同批加入 `errors.ts`，`ERROR_AREAS` 追加 `NOTIFICATION`、`IMPROVEMENT`）。
- 测试：`packages/contracts/test/final-phase-schema.test.ts`（19 条，含 CT5+CT6）；contracts 总计 **150**。

## 2. 后端实现（CT6-BE-03）

- **主库迁移 v6**（`apps/server/src/db.ts`，追加在 v5 之后，不改 v1–v5 SQL）：
  - 新表 `agent_inheritances`（id、source_agent_id、target_agent_id、mission_id、inherited_entry_ids_json、note、created_at + source/target 索引）；
  - 新表 `improvement_proposals`（id、mission_id、agent_id、layer、title、rationale、proposal_json、status、reviewed_by、reviewed_at、review_note、created_at、updated_at + status/created_at 与 mission_id 索引）；
  - Store：`insert/get/listAgentInheritances`、`insert/get/listImprovementProposals`（status/missionId/layer 过滤，默认 100 上限 200，created_at DESC, id DESC）、`updateImprovementProposal`（白名单 update）。
  - 既有 3 个 store 迁移版本断言最小更新（`ct-store-core.test.ts`、`m4-store.test.ts`、`team-store.test.ts`：版本列表/计数追加 6），属预期迁移；无其它既有测试改动。
- **`missions/inheritance.ts` — `AgentDerivationService`**：
  - `derive(sourceAgentId, body)`：parse → 源 agent 不存在 404 `NXC-AGENT-NOT-FOUND`；源为 `temp_reviewer` 或 `memory_scope==="none"` → 409 `NXC-MISSION-INVALID-STATE`（无可继承记忆）；使命不存在 404 `NXC-MISSION-NOT-FOUND`、archived/completed 409；**预检全部通过才创建数据**：`inherit_entry_ids` 去重保序，条目不存在 404 `NXC-MEMORY-ENTRY-NOT-FOUND`、非 active 400、`scope_id` 必须为源 Agent 的使命作用域 `scope_mission_<source.mission_id>` 或自身 `scope_agent_<sourceId>`（否则 403 `NXC-MEMORY-ACCESS-DENIED`，不复制权限/私有历史）；选继承条目但 `memory_scope==="none"` → 400；插入新 agent（`role:"member"`、`status:"suspended"`、`current_binding_id:null`、`memory_scope` 默认 `"agent"`、behavior_tendency 缺省继承源）；非 none 时 `provisioner.ensureAgentScope` 建 `scope_agent_<newId>` 并将所选条目复制过去（`idempotency_key: inherit:<inheritanceId>:<entryId>`、`change_reason: "inherited experience"`、`source_refs` 追加 `inherit:<sourceId>:<entryId>`）；写 `agent_inheritances` 记录。
  - `activate(agentId)`：不存在 404；非 `suspended` → 409 `NXC-MISSION-INVALID-STATE`；改为 `active`。
  - `listInheritances(filter?)`。
- **`improvements/service.ts` — `ImprovementProposalService`**：`create`（mission/agent 存在性校验 404；初始 `pending_approval`；proposal_json 存储）；`list`（过滤 + limit）；`respond`（不存在 404 `NXC-IMPROVEMENT-NOT-FOUND`；非 pending 409 `NXC-MISSION-INVALID-STATE`；写 `approved/rejected`、`reviewed_by:"owner"`、`reviewed_at`、`review_note`）。**只记录审批结果，不自动应用提案内容、不改文件、不重启运行时、不扩权限（D-035）**。
- **`missions/insights.ts` — `InsightsService`**：使命不存在 404；统计 cycles 各状态、团队任务各状态、预算视图（used/reserved/unknown/hard/available）、使命 scope 记忆条目数、审查运行数与发现数、pending 决策数、最近 completed 周期摘要；返回严格 `missionInsightsSchema`。
- **路由（6 个，均受既有 `/api/` Bearer 钩子保护）**：
  - `POST /api/v1/agents/:agentId/derive` → 201 `{ agent, inheritance }`
  - `POST /api/v1/agents/:agentId/activate` → 200 `{ agent }`
  - `POST /api/v1/improvement-proposals` → 201 `{ proposal }`
  - `GET /api/v1/improvement-proposals`（query 严格校验）→ `{ proposals }`
  - `POST /api/v1/improvement-proposals/:proposalId/respond` → `{ proposal }`
  - `GET /api/v1/missions/:id/insights` → `{ insights }`
  - `routes.ts` 在 `ct5` 参数后追加 `ct6?: { inheritance, improvements, insights }`；`http.ts`/`app.ts` 构造三服务、`AppHandle` 增 `agentDerivation`/`improvementProposals`/`insights`。`MISSION_EVENT_TYPES` 等既有契约不变。
- **新增测试 15 条**：`agent-inheritance.test.ts`（6：派生+显式继承+复制到自身 scope+未复制权限、显式启用/重复激活 409/不存在 404、预检拒绝不产生数据（不存在条目/无关 scope 403/none+条目 400/archived 使命 409/源不存在 404）、源 temp_reviewer/none 409、非法 body/无 token）、`improvement-proposals.test.ts`（5：四层创建与列表、过滤/非法 query/401、审批与重复审批 409、404/400、不自动应用）、`mission-insights.test.ts`（4：空使命、运行一周期、任务/记忆/审查/决策计数、404/401）。
- **主控独立验收**（`.dispatch/verify/CT6-BE-03-MC-*.txt`）：
  - `contracts test`：tests 150 / suites 54 / pass 150 / fail 0
  - `server typecheck`：exit 0
  - `server test` 第 1 遍：**tests 751 / suites 168 / pass 751 / fail 0**；第 2 遍：**751 / 168 / pass 751 / fail 0**（自然退出；基线 736 + 新增 15）
  - `server build`：exit 0（主控补跑确认，`.dispatch/verify/CT6-BE-03-MC-build2.txt`）

## 3. 远程部署（CT6-BE-04）

- **网关远程模式**（`apps/desktop/gateway/server.mjs`）：
  - 配置：`NEXUSCORE_REMOTE_URL` / `NEXUSCORE_REMOTE_TOKEN` / `NEXUSCORE_REMOTE_INSECURE`，或 `<dataDir>/remote.json` `{ url, token, insecure? }`（优先级 options > 环境变量 > 文件；文件存在但 JSON/字段非法时启动报错、**不静默回退本地**；`forceLocal` 测试开关）；`url` 仅允许 `http:`/`https:`；非法协议/缺 token 抛错且错误消息不泄露 token。
  - 远程模式**不启动**本地 runtime 子进程；`gateway.json` 仍原子写入并含 `mode:"remote"` 与 `remote_url`（绝不含 token）；本地模式写 `mode:"local"`。
  - HTTP `/api/*` 用 `http`/`https` 转发，注入远程 `Authorization: Bearer <token>` 与正确 `Host`（删除客户端伪造 `authorization`）；支持 `insecure`（仅显式开启时放宽 TLS 校验，默认严格）；连接超时 15 秒，不可达返回兼容 502 信封（`code:"NXC-CLIENT-LOCAL_SERVICE_UNAVAILABLE"`，`details.upstream:"remote"`，hint 指向远程排查）。
  - WS `/ws` 用 `net`/`tls` 隧道，保留 `after_seq`、清除客户端 token 只补一份远程 token。
- **Tauri 壳远程模式**（`apps/desktop/src-tauri/src/main.rs`）：启动时读取 `<dataDir>/remote.json`（外部 `NEXUSCORE_DATA_DIR` 或 `~/.nexuscore`）；非法则 stderr 清晰报错非零退出；远程模式不传 `NEXUSCORE_RUNTIME_DIR/ENTRY/NODE_EXE`，改传 `NEXUSCORE_REMOTE_URL/TOKEN`（`insecure` 时 `NEXUSCORE_REMOTE_INSECURE=1`，并清除可能继承的同名环境变量）；无 remote.json 时本地模式行为不变。
- **部署资产**：
  - `packaging/remote/nexuscore.env.example`（占位 token、chmod 600 说明）、`nexuscore.service`（systemd：nexuscore 用户、`EnvironmentFile=/etc/nexuscore/nexuscore.env`、`ExecStart=/usr/bin/node /opt/nexuscore/runtime/dist/main.js`、`Restart=on-failure`、加固 `NoNewPrivileges/PrivateTmp/ProtectSystem=strict/ProtectHome/ReadWritePaths=/var/lib/nexuscore`）、`Caddyfile.example`（自动 HTTPS 反代 127.0.0.1:43110）、`nginx-nexuscore.conf.example`（443 ssl、Upgrade/Connection、Authorization 透传、`proxy_read_timeout 3600s`、`client_max_body_size 64m`、证书占位）。
  - `scripts/remote/install-remote.sh`（root/node≥24/systemctl 检查；创建 nexuscore 系统用户；备份旧 runtime；复制 unit；生成 `/etc/nexuscore/nexuscore.env`（不存在时生成 32 字节 hex token，chmod 600，不打印 token）；`enable --now`；curl 带 token 健康检查 ≤10 次；失败给 journalctl 提示并 exit 1；不泄露 token）、`upgrade-remote.sh`（备份 prev → 替换 → restart → 健康检查失败自动回滚 prev）、`uninstall-remote.sh`（disable --now、删除 unit/opt/env；默认保留 `/var/lib/nexuscore`，仅 `--purge-data --yes-purge-data` 才删除）。
  - `docs/REMOTE_DEPLOY.md`（28,616 字节）：架构、Node 24 前提（无 Docker 镜像，如实说明）、本地 `pnpm deploy` 准备 runtime 目录、安装/升级/卸载、Caddy/Nginx TLS、桌面端 `%USERPROFILE%\.nexuscore\remote.json` 示例与权限提示、离线表现、安全清单（必须 TLS、仅反代 443、token 保护、自签风险、日志脱敏）、故障排查、**如实标注验证状态**。
- **测试与构建**（主控独立复跑）：
  - `node --test apps/desktop/gateway/gateway.test.mjs`：**tests 13 / pass 13 / fail 0**（本地 8 条 + 远程新增 5 条：HTTP 注入/不 spawn/不泄 token、不可达 502+WS 销毁、远程 WS token/after_seq、remote.json 读取与非法报错与 forceLocal、选项校验/insecure 来源）；`.dispatch/verify/CT6-BE-04-MC-gateway-test.txt`。
  - `cargo build --release --offline --manifest-path apps/desktop/src-tauri/Cargo.toml --target-dir .dispatch/cargo-target`：exit 0、0 警告（远程版 exe 8,816,128 字节，2026-12-20 11:14:41，晚于 `main.rs`；最终打包时仅追加 Cargo `license` 元数据会再次增量重建，最终 exe 大小/时间见 `docs/VERIFICATION_M6.md`）。
  - `bash -n` 三个远程脚本（Git Bash 逐文件）：全部 exit 0（`.dispatch/verify/CT6-BE-04-bash-syntax.txt`）。
  - 修复记录：恢复单 worker 发现既有 `gateway.test.mjs` 测试 6 存在启动竞态（假 runtime 写 `server.json` 与首个代理请求的时序竞争，偶发 502；全套运行触发、单跑通过），已改为轮询等待 `server.json` 就绪后断言，未削弱语义；修复后连续 3 次全绿。

## 4. 已知限制 / 未验证项（如实记录）

- **systemd / Caddy / Nginx 反代 / 三个远程脚本未在真实远程服务器（VPS/NAS）上执行**：本机 `VirtualizationFirmwareEnabled=False`、WSL 未安装（`wsl --status` 退出码 50）、无 Docker/Hyper-V；仅通过网关自动化测试、`bash -n` 语法检查与静态审阅。真实服务器上的安装、启动、重启恢复、反代 TLS、稳定运行未被验证。
- **未做真实 HTTPS/WSS 握手与自签 `insecure` 握手测试**（自动化测试覆盖 `http:` 远程与选项解析；TLS 逻辑走 Node `https`/`tls` 标准库，未实测证书校验/自签场景）。
- **桌面壳远程连接 GUI 端到端未验证**：`main.rs` 远程配置读取与传参已审阅并编译通过，但未在真实远程 Runtime 上启动桌面窗口验证；本地模式 GUI 已验证（见 `VERIFICATION_M6.md`）。
- **远程安全注意**：`<dataDir>/remote.json` 以明文保存远程 token（文档要求权限仅本人可读；Windows 上未做 ACL 强制，依赖用户目录权限）；Runtime 本身不内置 TLS 终结，必须放在 HTTPS 反代之后；`insecure:true` 会关闭证书校验，仅限内网自签应急；建议 VPN/内网；反向代理访问日志需自行脱敏 `Authorization`。
- **改进提案仅记录审批结果**：不自动生成/修改技能、工作流、插件或系统配置，不替换承载运行时（D-035 明确边界）；提案后续受控实施与回滚流程未实现。
- **继承边界**：仅复制显式选择、来自源 Agent 所在使命作用域或自身作用域且 `active` 的条目；不复制 grant/权限、不复制私有历史/会话；派生成员默认 `suspended` 必须 `activate`；跨使命迁移审批流未实现；`temp_reviewer` / `memory_scope:"none"` 源不可派生。
- **真实模型长期演化 / 多周期 E2E 未跑**：CT6 自动化与冒烟使用 mock/脚本数据；真实 harness 仅 CT3 小额度 canary；长周期模拟可持续性未验证。
- **跨机器同步 / 多设备管理 UI 未做**：远程连接通过 `<dataDir>/remote.json` 手动配置，桌面端没有远程登录/连接管理界面；远程 token 轮换需手动改服务端 env 与客户端 remote.json。
- 主库迁移 v6 只向前执行；降级需备份恢复；SQLite 单进程/单实例假设不变。

## 5. 证据文件索引（`.dispatch/verify/`）

- `CT6-BE-03-MC-contracts.txt`、`CT6-BE-03-MC-typecheck.txt`、`CT6-BE-03-MC-test1.txt`、`CT6-BE-03-MC-test2.txt`、`CT6-BE-03-MC-build2.txt`
- `CT6-BE-04-MC-gateway-test.txt`、`CT6-BE-04-gateway-test.txt`、`CT6-BE-04-cargo-build.txt`、`CT6-BE-04-bash-syntax.txt`
- `FINAL-all-tests.txt`、`FINAL-all-typecheck.txt`、`FINAL-server-build.txt`、`FINAL-renderer-build.txt`
