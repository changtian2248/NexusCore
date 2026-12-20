# M2.5 验证记录（安装中心 + 备份中心 + 多执行器槽位，后端）

> 日期：2026-12-18 下午 · 主控（MCode 根会话）独立复核
> 状态：**M2.5 后端工程闭环 ✅ 通过主控复核**（安装中心、备份中心、多执行器一键安装与槽位全部落地并由主控逐单复跑；**真实 npm 联网安装、真实 registry、真实 harness 端到端按 D-016/D-037 待与用户确认后用其 ChatGPT Plus 账号（codex 执行器）真测**；界面在 M5 接入）。
> 依据：`docs/BACKUP_SPEC.md`、`docs/TASK_BOOK_v2.md`（G10/G11）、`docs/PRODUCT_DECISIONS.md` D-023～D-031、D-034。
> 实现通道：01a–02c 由旧通道（cc-haha / grok-4.7）完成；**02c 失败后按 D-031 改由小浣熊 ACP · MiniMax M4（`sn-minimax-m4-p`）完成全部后续工单**（02c-R、02d、03a、03b、03c1–03c3、03d），每单均由主控独立复跑验收。报告在 `docs/reports/<工单>.md`，协议日志在 `logs/raccoon/<工单>.log`。

## 1. 工单与交付总览

| 工单 | 内容 | 关键结果（主控复跑） | 报告 |
|---|---|---|---|
| M2.5-BE-01a | 通用槽位 + 安装目录/目录登记 | 174 测试（当时） | `docs/reports/M2.5-BE-01a.md` |
| M2.5-BE-01b | 安装任务引擎（npm `--ignore-scripts`、独立缓存、取消/失败分类/恢复） | 189 测试 | `docs/reports/M2.5-BE-01b.md` |
| M2.5-BE-01c | 安装中心路由 + `install.job` WS + 集成测试 + 文档 | 10 端点；199 测试 | `docs/reports/M2.5-BE-01c.md` |
| M2.5-BE-02a | 归档容器 `NXCB` + AES-256-GCM + scrypt 加密核心 | 206 测试 | `docs/reports/M2.5-BE-02a.md` |
| M2.5-BE-02b | 备份预设（settings/standard/full/custom + 用户预设）+ 采集器（8 家源表、密钥剥离、dsh 插件清单） | 223 测试 | `docs/reports/M2.5-BE-02b.md` |
| M2.5-BE-02c | 备份服务层 `BackupCenter`（备份/恢复/预先备份/预览） | 首轮 9/10（dsh 插件恢复失败，旧通道失败）→ 见 02c-R | `docs/reports/M2.5-BE-02c.md` |
| **M2.5-BE-02c-R** | 修复恢复 dsh 插件设置的槽位解析（小浣熊 MiniMax M4） | 主控复跑：server **233/233** 两遍、backup-service 单文件 10/10；根因＝恢复先写回备份的 `slots.json` 覆盖目标机槽位 → 修复为恢复前快照本机槽位、优先按本机槽位写插件、回退已恢复槽位表 | `docs/reports/M2.5-BE-02c-R.md` |
| **M2.5-BE-02d** | 备份中心 13 个 REST 端点 + `backup.job` WS + `backup-api.test.ts`（9 用例）+ `API_v1.md`/README 追加 | 主控复跑：server **242/242** 两遍、backup-api 单文件 9/9 | `docs/reports/M2.5-BE-02d.md` |
| **M2.5-BE-03a** | `install/slots.ts` 通用槽位存储 + npm 包校验（`SlotRecord`、`readSlots/writeSlots`、`slotRoot/slotHome`、`allocateSlotIdFor`、`checkNpmPackage`、`inspectSlotFor/listSlots`） | 主控复跑：server **248/248** 两遍 | `docs/reports/M2.5-BE-03a.md` |
| **M2.5-BE-03b** | `install/catalog.ts` + `install/engine.ts` 去 dsh 特化：dsh/mcode/claude-code/codex 均可一键安装到各自槽位、校验 bin 入口、通用删除槽位 | 主控复跑：server **253/253** 两遍 | `docs/reports/M2.5-BE-03b.md` |
| **M2.5-BE-03c1** | `McodeAdapter` 接入槽位（`slots: true`，`harness_slot` → config → 首个可用槽位 → 全局 npm；错误路径） | 主控复跑：server **257/257** 两遍 | `docs/reports/M2.5-BE-03c1.md` |
| **M2.5-BE-03c2** | `ClaudeCodeAdapter` 接入槽位（JS 入口用 `node + cli.js`，`launchSpec` 支持 `.js/.mjs/.cjs`） | 主控复跑：server **261/261** 两遍 | `docs/reports/M2.5-BE-03c2.md` |
| **M2.5-BE-03c3** | `CodexAdapter` 接入槽位（复用 `entryFromPackage`，`CODEX_HOME` 语义不变） | 主控复跑：server **265/265** 两遍 | `docs/reports/M2.5-BE-03c3.md` |
| **M2.5-BE-03d** | 文档收尾：README 安装中心新文案 + 「多执行器槽位」；`API_v1.md` 追加「多执行器一键安装与槽位」 | 主控复跑：server **265/265**、contracts 8/8、typecheck/build exit 0 | `docs/reports/M2.5-BE-03d.md` |

## 2. 主控最终复核（2026-12-18 下午）

| 项 | 结果 |
|---|---|
| `pnpm --filter @nexuscore/contracts test` | **8 / 8**（fail 0） |
| `pnpm --filter @nexuscore/server test` | **265 / 265，fail 0**（连续两遍：7.50s / 7.41s；03d 后再跑一遍 7.43s） |
| `pnpm --filter @nexuscore/server typecheck` | exit 0 |
| `pnpm --filter @nexuscore/server build` | exit 0 |
| 受保护路径 | `~/.nexuscore` 始终未创建；测试与冒烟全部临时数据目录 + 临时 homeDir；零真实模型调用（D-016） |
| 调试残留 | 每单扫描 `console.`/`DEBUG`/`last-restore`/`diff.txt`/`globSync` 等，无残留；小浣熊运行时残留（`.box-agent*/`、`apps/server/_dbg.mjs`）由主控清理，`.box-agent/` 与 `.box-agent-scratch/` 已加入 `.gitignore` |

> 说明：M2.5 过程中主控多次不采信执行器“已验证”的自述——例如 03c1 报告称 build exit 0 而日志显示该次调用失败，主控复跑确认 build exit 0；02c 首轮由旧通道失败（9/10）后由主控改派小浣熊修复并复跑通过。

## 3. 交付面（后端）

- **安装中心**（`install/{slots,catalog,engine}.ts`，契约 `install.ts`）：10 个 REST 端点（overview / onboarding / dismiss / catalog versions / install jobs×4 / slots×2），WS `install.job`（只实时广播）；`installable`：`mock` builtin、`dsh/mcode/claude-code/codex` one_click、`cc-haha/antigravity/hermes` manual；一键安装仅走 npm（`--prefix <slot root> --ignore-scripts --no-audit --no-fund`，缓存 `<dataDir>/cache/npm`），安装前磁盘阈值检查（默认 1.5GB，`NEXUSCORE_INSTALL_MIN_FREE_BYTES` 可调），任务状态机 `queued/running/succeeded/failed/cancelled` + 阶段 `preparing/downloading/verifying/registering/done`，取消按自有 PID 树，重启恢复标 `NXC-INSTALL-INTERRUPTED`。
- **通用多执行器槽位**：`<dataDir>/harness/<harness>/slots.json`（dsh 落 `dsh_home`，其它落 `home`；`id/root/default_profile/version/source/installed_at` 相同）、`slots/<id>`、`homes/<id>`；`GET /api/v1/slots?harness=`、`DELETE /api/v1/slots/:harness/:id`（有会话引用 409，purge 只在托管目录内）；适配器 `dsh/mcode/claude-code/codex` 的 `capabilities.slots: true`，会话 `harness_slot` 选槽位，未指定时 mcode/claude-code/codex 顺序为「显式 config → 首个可用槽位 → 全局安装」，槽位不存在 → `NXC-HARNESS-EXEC_FAILED`，包不完整 → `NXC-HARNESS-NOT_INSTALLED`。
- **备份中心**（`backup/{archive,presets,collect,service}.ts`，契约 `backup.ts` + BACKUP 错误码 + WS `backup.job`）：13 个 REST 端点；归档 `NXCB` 容器（未加密：gzip(ustar tar)；加密：AES-256-GCM + scrypt N=2^17,r=8,p=1 + 随机盐/nonce + AAD=header 原始字节；错误密码/篡改统一 `NXC-BACKUP-DECRYPT_FAILED`；口令 ≥8 强制）；三内置预设 `settings/standard/full` + `custom` + 用户预设 CRUD（≤20，存 `app_kv`）；采集 8 家源表、密钥字段剥离并记 skipped、dsh 插件按槽位记录 name@version + `plugins_to_reinstall` 清单；恢复必须 `confirm:true`、先自动生成 `auto:"pre_restore"` 预先备份、只写回 NexusCore 托管数据（不写外部真实配置、不写回 `payload/secrets/**`）；导出只回字节与文件名，不暴露服务器路径。
- **文档**：`docs/contracts/API_v1.md` 追加三节（安装中心与槽位、备份中心、多执行器一键安装与槽位）；`README.md` 追加「安装中心（后端）」「多执行器槽位」「备份中心（后端）」；`docs/BACKUP_SPEC.md` v1.0。

## 4. 负向场景与安全核对

- 鉴权：全部新端点走 `/api/` Bearer 钩子；未带 token → 401 `NXC-AUTH-UNAUTHORIZED`（install/backup 测试均覆盖）。
- 安装负向：版本不存在 404、非一键 400 `NXC-INSTALL-NOT_ALLOWED`、非法 `slot_id` 400、磁盘不足 409、同槽位并发 409、npm 失败脱敏且清半成品、包版本不符失败不留槽位、取消走注入的 killTree（只对假 pid 记录、不对真实进程 taskkill）、重启恢复中断任务。
- 备份负向：缺密码/弱密码/错密码/坏归档/缺 `confirm`/未知 id/任务不存在/内置预设删除/非法请求体全部有明确错误码与测试；导出只回 `application/octet-stream` 字节；导入外部归档新 id + 字节一致；坏归档 `NXC-BACKUP-CORRUPT`。
- 槽位负向：越界路径 `assertManagedPath` 拒绝；slot 被会话引用删除 409；非托管执行器删槽位 404；槽位包缺入口文件视为不可用（unusable）/ 报「包不完整」。
- 小浣熊派单器加固：权限请求仅在 cwd 内或授权目录为 cwd 祖先时 `allow_once`，其余（用户主目录/受保护目录/无关盘符）一律 reject 并统计；每单日志 `logs/raccoon/<id>.log`、报告 `docs/reports/<id>.md`；模型非 MiniMax M4 拒跑（exit 2）。

## 5. 未验证 / 已知限制（如实）

- **真实 npm 联网安装、真实 npm registry 访问**：全部用假 fetch / 假 npm / 假 statfs 验证（未联网、未真实下载安装）；真实安装时的网络/权限/校验/实际包入口（尤其 `@anthropic-ai/claude-code` 的 `bin` 结构与 postinstall 依赖、`@openai/codex` 的平台原生包体积）待真测。
- **真实 harness 槽位启动**：mcode/claude-code/codex/dsh 的槽位运行只验证了 spawn 参数构造（假进程）；真实进程与 Windows cmd 环境下 JS 入口启动待真测。
- **备份中心限制**：dsh 插件恢复只给重装清单不联网重装；跨机恢复时按备份写回的 `slots.json` 绝对路径可能仍指向源机（README 已注明）；`readArchive` 整段解压进内存（大归档流式优化留后）；备份任务内存列表最多保留 50 条。
- **契约**：新增 4 个备份请求体 schema 未单独在 contracts 测试里加用例（由 server API 测试覆盖）；contracts 仍 8 测试。
- **可清理小项**：`install/engine.ts` 中 `run()` 的 `pkg === ""` 防御分支错误文案写成“校验失败”（该分支由 `createJob` 条件保证不可达）。
- **前端**：安装中心 / 备份中心 / 首次上手向导 / 槽位管理界面按 D-023 安排在 M5；M2.5 只有后端与契约。

## 6. 下一步

1. **M3 团队运行时**（`docs/TEAM_RUNTIME_SPEC.md` v1.0 主控设计已写）：M3-BE-01（契约 + DB 团队表 + CRUD）→ 02（任务板 DAG）→ 03（信箱落盘/隔离/repair）→ 04（TeamService 核心）→ 05（worker：投递→轮次→attempt→重试/退避/超时/恢复）→ 06（路由 + `team.event` WS + 集成 + 文档）→ M3-FE（前端团队视图，交小浣熊）→ `docs/VERIFICATION_M3.md`。
2. 之后 M4（跨 harness 成员 + 画像派单 + 预算 + 并发写入隔离）、M5（设置/槽位/额度/安装中心与备份中心 UI/首次上手向导/CT 工作空间雏形）、M6（打包交付）；CT0–CT6 按 `docs/ROADMAP.md` 插入（已确认 D-034 部署形态 A+c：桌面端 + 本地后台服务 + 远程服务器/NAS 首发都支持，CT0 起抽离可独立部署 Runtime）。
3. **真实模型验收测试**：用户 2026-12-18 傍晚已指定用其 **ChatGPT Plus 账号（`codex` 执行器）** 做验收真测（D-037）——需要发起真实调用时主控先向用户确认/请用户在场；测试任务要完整真实（D-016）。CT §20 其余 7 个产品问题在对应阶段再问用户。
