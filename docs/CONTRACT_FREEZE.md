# A3 契约冻结评估（2026-12-21 · 基于阶段 8/9、D18 与 D21 新证据复核）

先说结论：**冻的是已经被真实链路证明的语义和已经落地的形状，不是零实现的 `HarnessAdapterV2` 草案接口。** 2026-12-21 本轮新增了 `antigravity 1.6.1`（认证代理通道解卡）、`mcode 0.8.9` 真取消、D18 六家脱敏 NDJSON 实录夹具（`docs/evidence/d18-fixtures/`）与 D21 15 场景验收证据（`docs/evidence/d21/`），**可冻结面进一步收实，但未真测或存在真实回归的缺口一律保持未冻结并写死解锁条件**。

真实接口在 `packages/contracts/src/adapter.ts`（v1 增量）。Claude Code 2.1.353、cc-haha v0.9.6（黑盒 sidecar）、mcode 0.8.9、DSH 0.2.2-rc.5、antigravity 1.6.1（无 MCP 写）及旧版 Hermes 均已走真实链路，证据格子由 `apps/server/src/conformance/cells.ts` 与 `a19-conformance.test.ts` 机器对账。

## 逐条款冻结评估（按最新证据更新）

| 草案条款 | 结论 | 新证据或未冻结缺口 / 解锁条件 |
|---|---|---|
| 错误分类枚举（18 类）+ 两条硬规则 | **冻结** | A2 122 份原始录制回放全过（`a19-conformance`）。**缺口**：限流/额度/封禁/模型撤销仍为 `pending_real_call`；D18 新捕获 Hermes 1.0.6 `Unknown provider 'nexuscore-...'` 目前落入 `unknown`，解锁条件：拿到对应真实样本并补分类规则。 |
| 能力声明三态（supported/unsupported/unknown+解锁） | **语义冻结，形状以矩阵为准** | 唯一事实源 `packages/contracts/src/capability-matrix.ts` + `CONFORMANCE_UNKNOWNS`；本轮 `mcode.cancel`（0.8.9）与 `antigravity.{streaming,resume,cancel}`（1.6.1）已凭 D18 实录升 `verified`，`antigravity.tool_bridge` 按实测降/对齐为 `limited`。 |
| 工具通道句柄（轮次级 capability、0600、不进 argv） | **冻结（adapter.ts 落地版）** | `claude-code`/`cc-haha`/`dsh`/`mcode` 四家真模型调通 MCP 桥（D18 复验 + D21-09 跨家记忆 + D21-05b 跨家私信）。**例外与解锁**：Hermes 因常驻 gateway 缓存旧环境故意不接；`antigravity 1.6.1` 已接 `syncAgyToolBridge` + `--no-server` 但无头模式拒执行 `mcp(nexuscore/*)`，解锁需确认官方无头 MCP 白名单。 |
| 审批回调 + 权限降级必须明说 | **冻结** | Claude 真审批回流（`a7`）；Codex RPC 协议级测试已过（真链路待 Ember 后复跑）。`cc-haha`/`dsh`/`mcode`/`antigravity` 事前档位、`hermes` 无档位，降级说明每轮可见。 |
| 认证代理凭据通道（`proxy_credential_ref`） | **新增冻结（`1931557`）** | `splitProxyUrl` / `injectProxyAuth` 已入 `providers.ts` 与凭据库，SQLite 零明文，仅启动子进程按需注入 env；已被 `agy 1.6.1`、`claude-code`、`cc-haha`、`dsh`、`mcode` 在 D21 与 D18 全部真链路证实（`key_scan_hits: []`）。 |
| 会话身份（kind 是服务端事实）+ 团队自签发身份 | **冻结（扩充 8.6）** | `session.ts` 唯一来源；8.6 新增 `nxc_tid_` 自签发团队身份令牌与消息核验（`docs/TEAM_IDENTITY.md`），D21-05b 实测 `identity_source: "nexuscore_team_identity"`。 |
| 受管配置流水线（预览/漂移/回滚） | **语义冻结，形状以 providers.ts 为准** | A4 真落地且 D21-03 双供应商不串 Key 与重启生效已证；草案 `ManagedConfigPlan` 退役。**缺口**：Hermes 1.0.6 报 `Unknown provider`，需更新 Hermes 受管配置生成并重跑。 |
| 供应商/实例/模型目录 | **部分冻结（`providers.ts`）** | `modelCatalogEntrySchema` 与实例模型已冻结。**未冻结缺口**：UI `ProfilesPanel.tsx:276` 仍留 `providerOptional` 旧文本框（归 Astra 清理）。 |
| 事件尾页与 `before_seq` + 扩展通知 | **新增冻结（`30b8a1b`）** | `/events`、`team/:id/events`、`mission/:id/events` 补齐 `tail` / `before_seq`，通知类型扩充并支持 `kind` 前缀过滤。 |
| 跨家 Usage 缓存口径归一化 | **未冻结** | **本轮 D21-04 / D21-08 / D18 实证新缺口**：`claude-code`/`cc-haha`/`mcode`/`dsh` 为 `total = in + out + cache`；`hermes` 与 `antigravity` 为 `total = in + out`（不含 `cache_read_tokens`）。解锁条件：在契约层明确定义 `input_tokens` 是否含缓存并补全 7 家（含 Codex）真实样本对账。 |
| 有效配置快照（四级解析） | **未冻结** | 设置解析仍在服务端内部，未形成跨适配器契约。解锁条件：需要多级可视化与跨适配器统一读取时升版本立契约。 |
| 附件 | **未冻结** | mcode/DSH 图片与文本正门真跑通过（`docs/evidence/stage7-attachments/`），Claude/cc-haha 为桩捕获，`agy`/Codex 未测。解锁条件：补齐 Claude/cc-haha/`agy`/Codex 真模型图片验收。 |
| v2 新增事件（`compacted` / `model.replaced` / `unknown_event`） | **未冻结（部分落地）** | approval 两条已落地。D21-09 与 D18 真测 `claude-code 2.1.353` 对接 MiniMax 触发 `PROTOCOL_MAY_HAVE_CHANGED`（`system/thinking_tokens`），但尚为一等诊断警告而非独立事件类型。解锁条件：定义并落地 `model.replaced` / `context.compacted` / `adapter.unknown_event` 事件 schema。 |
| 健康检查三档 | **语义冻结** | 展示状态由安装/配置轴 + 验证轴推导（`honest-state.ts`）；端点形状未按三档收口，不冻形状。 |
| `HarnessAdapterV2` 整接口 | **退役** | 零实现；各面已在服务端服务层独立成契约。 |

## 七家当前例外与阻塞清单（冻结不掩盖这些）

- **Claude Code 2.1.353**：官方订阅登录未跑；D18 取消瞬间观测到 `sleep_process_alive=true`（随后退出），Linux Bash 子进程组清理待查；对接 MiniMax 端点出现 `system/thinking_tokens` 未知事件。
- **cc-haha v0.9.6（黑盒）**：无逐动作审批；D18 取消命令因 `#` 注释触发安全拒执行，`cancel` 保持 `implemented_unverified`；缺真实 `providers.json` 与 Grok 账号。
- **DSH 0.2.2-rc.5**：DeepSeek 官方路由缺真 Key；一键安装槽位可运行性未独立验收。
- **mcode 0.8.9**：`cancel` 已在 D18（`permission_mode=full` 隔离沙箱）升 `verified`；真账号登录未跑，自定义供应商仍需 MiniMax 登录或官方 Key 打底。
- **Hermes**：旧安装（未记版本）曾通过 S6；**D18 实测本机 `1.0.6`（v1.0.8 CLI）报 `Unknown provider 'nexuscore-...'` 回归**；常驻 gateway 取消与工具桥仍未接。
- **Antigravity 1.6.1**：`streaming`/`resume`/`cancel`（流式）已升 `verified`；`tool_bridge` 受限于无头模式拒执行 `mcp(nexuscore/*)` 保持 `limited`（导致 D21-05 团队主场景阻塞）；`usage` 第 2/3 轮不含 `cache_read`；子进程树取消未单独验；原生记忆自动回忆无开关。
- **Codex 0.179.0**：按约定跳过真跑（额度留给 Ember），整家零 `verified` 格。解锁条件：Ember 完工且额度余量确认后经产品正门跑 D18/D21。

## 冻结之后怎么改

1. 冻结面（`adapter.ts`、错误枚举、代理凭据通道、团队身份、矩阵等级语义）改形状须升 `ADAPTER_PROTOCOL_VERSION` 并写迁移说明。
2. 真实脱敏样本持续入库 `docs/evidence/d18-fixtures/`，手写夹具仅补负例（任务书规矩 1/5）。
3. `contract-v2.ts` 保留作历史与在用 schema 指针，禁止继续追加草案形状。

## 仍未闭环的基础缺口（含解锁条件）
1. **跨家 cache 口径统一**（解锁：定义契约口径 + Codex 真实样本）。
2. **`model.replaced` / `context.compacted` / `adapter.unknown_event` 一等事件**（解锁：schema + 持久化 + 测试）。
3. **Hermes 1.0.6 自定义供应商兼容**（解锁：适配 config.yaml 格式并通过 D18 建带版本格）。
4. **C13 改写复活防护**（解锁：不存明文的 keyed simhash/minhash 指纹拦截改写副本）。
5. **旁路表版本化**（供应商/设置/工具桥 `CREATE TABLE IF NOT EXISTS` 纳入主迁移版本链）。
6. **真机与发行包**（解锁：Windows 10/11 真机/VM、Ubuntu 干净 `.deb` 实装、Linux CI `appimagetool`/Rust/`libwebkit2gtk`）。
7. **B14 托盘/自启范围拍板**（解锁：青柠决定进核心还是保持关窗口即停）。
