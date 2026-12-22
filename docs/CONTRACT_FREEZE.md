# A3 契约冻结评估（2026-12-21 · 基于阶段 8/9、D18 与 D21 新证据复核）

先说结论：**冻的是已经被真实链路证明的语义和已经落地的形状，不是零实现的 `HarnessAdapterV2` 草案接口。** 2026-12-21 第三单补齐了 Hermes 1.0.6（v1.0.8 CLI）shim 隔离修复与 D18 带版本格、C13 无明文 keyed SimHash/MinHash 指纹墓碑、`claude-code`/`cc-haha` 取消子进程组与 `setsid` 后代回收、`agy 1.6.1` 会话级 `--settings` MCP 精确白名单（只读+写入双通）、跨家 Usage 缓存统一口径与三个独立 v2 诊断事件（`context.compacted`/`model.replaced`/`adapter.unknown_event`）。

真实接口在 `packages/contracts/src/adapter.ts`（v1 增量）。Claude Code 2.1.353、cc-haha v0.9.6（黑盒 sidecar）、mcode 0.8.9、DSH 0.2.2-rc.5、antigravity 1.6.1（含 MCP 读写工具桥）及 Hermes 1.0.6（v1.0.8 CLI）均已走真实链路，证据格子由 `apps/server/src/conformance/cells.ts` 与 `a19-conformance.test.ts` 机器对账。

## 逐条款冻结评估（按最新证据更新）

| 草案条款 | 结论 | 新证据或未冻结缺口 / 解锁条件 |
|---|---|---|
| 错误分类枚举（18 类）+ 两条硬规则 | **冻结** | A2 122 份原始录制回放全过（`a19-conformance`）。**缺口**：限流/额度/封禁/模型撤销仍为 `pending_real_call`；解锁条件：拿到对应真实样本并补分类规则。 |
| 能力声明三态（supported/unsupported/unknown+解锁） | **语义冻结，形状以矩阵为准** | 唯一事实源 `packages/contracts/src/capability-matrix.ts` + `CONFORMANCE_UNKNOWNS`；本轮 `cc-haha.cancel`（0.9.6）、`hermes.{streaming,resume,usage}`（1.0.6）与 `antigravity.tool_bridge`（1.6.1）已凭实录升 `verified`。 |
| 工具通道句柄（轮次级 capability、0600、不进 argv） | **冻结（adapter.ts 落地版）** | `claude-code`/`cc-haha`/`dsh`/`mcode`/`antigravity 1.6.1` 五家真模型调通 MCP 桥（`agy` 经会话级 `--settings permissions.allow` 精确放行 `mcp(<server>/<tool>)`，无通配、不改用户 `settings.json`，只读 `nexus_status.session` 与写入 `nexus_memory.upsert` 双通）。**例外**：Hermes 因常驻 gateway 缓存旧环境故意不接；Codex 等账号后复跑。 |
| 审批回调 + 权限降级必须明说 | **冻结** | Claude 真审批回流（`a7`）；Codex RPC 协议级测试已过（真链路待 Ember 后复跑）。`cc-haha`/`dsh`/`mcode`/`antigravity` 事前档位、`hermes` 无档位，降级说明每轮可见。 |
| 认证代理凭据通道（`proxy_credential_ref`） | **已冻结（`1931557`）** | `splitProxyUrl` / `injectProxyAuth` 已入 `providers.ts` 与凭据库，SQLite 零明文，仅启动子进程按需注入 env；已被 `agy 1.6.1`、`claude-code`、`cc-haha`、`dsh`、`mcode`、`hermes` 在 D21 与 D18 全部真链路证实（`key_scan_hits: []`）。 |
| 会话身份（kind 是服务端事实）+ 团队自签发身份 | **冻结（扩充 8.6）** | `session.ts` 唯一来源；8.6 新增 `nxc_tid_` 自签发团队身份令牌与消息核验（`docs/TEAM_IDENTITY.md`），D21-05b 实测 `identity_source: "nexuscore_team_identity"`。 |
| 受管配置流水线（预览/漂移/回滚） | **语义冻结，形状以 providers.ts 为准** | A4 真落地且 D21-03 双供应商不串 Key 与重启生效已证；Hermes 1.0.6 `config.yaml` 格式经验证完全兼容，真正根因 `~/.local/bin/hermes` shim 覆盖 `HERMES_HOME` 已修复并通过 D18 复跑。 |
| 供应商/实例/模型目录 | **部分冻结（`providers.ts`）** | `modelCatalogEntrySchema` 与实例模型已冻结。**未冻结缺口**：UI `ProfilesPanel.tsx:276` 仍留 `providerOptional` 旧文本框（归 Astra 清理）。 |
| 事件尾页与 `before_seq` + 扩展通知 | **已冻结（`30b8a1b`）** | `/events`、`team/:id/events`、`mission/:id/events` 补齐 `tail` / `before_seq`，通知类型扩充并支持 `kind` 前缀过滤。 |
| 跨家 Usage 缓存口径归一化 | **已冻结（七家样本齐）** | `packages/contracts/src/budget.ts` 已新增 `total_includes_cache`、`effectiveInputTokens`、`normalizedUsageTotals`。2026-12-22 补齐 Codex `0.164.0-alpha.9`（`gpt-6-luna`）4 轮真实样本（`docs/evidence/stage9-codex-live/`），证实 OpenAI 口径（`input_includes_cache=true, total_includes_cache=true, output_includes_reasoning=true`）；七家真实口径全部有实证收据对账。 |
| 有效配置快照（四级解析） | **未冻结** | 设置解析仍在服务端内部，未形成跨适配器契约。解锁条件：需要多级可视化与跨适配器统一读取时升版本立契约。 |
| 附件 | **未冻结** | mcode/DSH 图片与文本正门真跑通过（`docs/evidence/stage7-attachments/`），Claude/cc-haha 为桩捕获，`agy`/Codex 未测。解锁条件：补齐 Claude/cc-haha/`agy`/Codex 真模型图片验收。 |
| v2 新增诊断事件（`context.compacted` / `model.replaced` / `adapter.unknown_event`） | **已冻结（契约与适配器落地）** | 与 `contract-v2.ts` 共享唯一 schema 并提升至 `packages/contracts/src/events.ts` 一等事件；`mcode` 发 `model.replaced`（`runtime.ts` 回填 `modelActual`）、`claude-code` `compact_boundary` 发 `context.compacted`、七家统一通过 `RunDiagnostics.unknownEventItems()` 发去重脱敏的 `adapter.unknown_event`。 |
| 健康检查三档 | **语义冻结** | 展示状态由安装/配置轴 + 验证轴推导（`honest-state.ts`）；端点形状未按三档收口，不冻形状。 |
| `HarnessAdapterV2` 整接口 | **退役** | 零实现；各面已在服务端服务层独立成契约。 |

## 七家当前例外与阻塞清单（冻结不掩盖这些）

- **Claude Code 2.1.353**：官方订阅登录未跑；取消子进程组与 `setsid` 后代回收已修并通过 D18 复跑（`before=true, after=false`）；对接 MiniMax 端点出现 `system/thinking_tokens` 已转为独立 `adapter.unknown_event`。
- **cc-haha v0.9.6（黑盒）**：无逐动作审批；去 `#` 运算符后 `cancel` 已通过复跑升 `verified`（`before=true, after=false`）；缺真实 `providers.json` 与 Grok 账号。
- **DSH 0.2.2-rc.5**：DeepSeek 官方路由缺真 Key；一键安装槽位可运行性未独立验收。
- **mcode 0.8.9**：`cancel` 已在 D18（`permission_mode=full` 隔离沙箱）升 `verified`；真账号登录未跑，自定义供应商仍需 MiniMax 登录或官方 Key 打底。
- **Hermes 1.0.6（v1.0.8 CLI）**：shim 覆盖 `HERMES_HOME` 已修复，D18 `streaming`/`resume`/`usage` 全绿并建带版本格（`hermes-recheck-2026-12-21.json`）；常驻 gateway 取消与工具桥仍故意不接。
- **Antigravity 1.6.1**：`streaming`/`resume`/`cancel`（流式）及 `tool_bridge`（会话级 `--settings` 精确白名单，只读+写入双通）已升 `verified`；`usage` 原始 `total=in+out` 不含 `cache_read`（已在契约层用 `normalizedUsageTotals` 统一可比总量）；工具子进程树取消未单独验；原生记忆自动回忆无开关。
- **Codex 0.164.0-alpha.9 / 0.179.0（`gpt-6-luna`）**：2026-12-22 按版本分开登记（`docs/evidence/stage9-codex-live/`）：`0.164.0-alpha.9` 验过 `streaming`/`resume`/`cancel`（流式）/`usage`，宿主 `/opt/hatch-image/bin/codex` 缺同级 `codex-code-mode-host` 阻塞 `tool_bridge`；`0.179.0` 完整发行包单轮复跑已证 `tool_bridge`（`nexus_status.session`，`tool_bridge_audit=ok`）/`streaming`/`usage`（`45826+83=45909`），`0.179.0` 协议新增 `skills/changed` 与多项字段，故能力格不混记，`0.179.0` 的 `resume`/`cancel` 待补跑。

## 冻结之后怎么改

1. 冻结面（`adapter.ts`、错误枚举、代理凭据通道、团队身份、v2 诊断事件、矩阵等级语义）改形状须升 `ADAPTER_PROTOCOL_VERSION` 并写迁移说明。
2. 真实脱敏样本持续入库 `docs/evidence/d18-fixtures/`，手写夹具仅补负例（任务书规矩 1/5）。
3. `contract-v2.ts` 保留作历史与在用 schema 指针，禁止继续追加草案形状。

## 仍未闭环的基础缺口（含解锁条件）
1. **Codex 跨版本补齐**（`tool_bridge` 已在 `0.179.0` 完整包收口；宿主 `0.164.0-alpha.9` 缺 `codex-code-mode-host` 仍阻塞；待在 `0.179.0` 补跑 `resume`/`cancel`；`streaming`/`usage` 两版均已证，跨家 Usage 口径已于 2026-12-22 收口）。
2. **旁路表版本化**（供应商/设置/工具桥 `CREATE TABLE IF NOT EXISTS` 纳入主迁移版本链）。
3. **真机与发行包**（解锁：Windows 10/11 真机/VM、Ubuntu 干净 `.deb` 实装、Linux CI `appimagetool`/Rust/`libwebkit2gtk`）。
4. **B14 托盘/自启（服务端地基已落地）**：青柠已拍板托盘与默认关闭自启；托盘 UI 本体归 Astra，Windows/macOS 真实登录自启待对应平台验证。
5. **UI 遗留清理（归 Astra）**（`ProfilesPanel.tsx:276` `providerOptional` 旧文本框）。
6. **`cc-haha` 真 `providers.json`**（解锁：提供真实配置文件与账号后实测）。
