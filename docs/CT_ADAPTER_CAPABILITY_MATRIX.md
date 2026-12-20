# 适配器能力矩阵（CT0 · 历史输入）

> **A1 后这份文档不再是事实源。** 唯一事实源是
> `packages/contracts/src/capability-matrix.ts`，服务端、UI、README、使用手册
> 都从它出。本文保留作 CT0 当时的设计输入；里面「真实验证通过」的说法按
> `docs/VERIFICATION_GOVERNANCE.md` 已降为历史记录（原始证据没入库、代码路径
> 已改），不要再引用本文宣称任何执行器已验证。

> 日期：2026-12-19 · 主控（MCode 根会话）依据适配器源码 `apps/server/src/adapters/*.ts`、`docs/VERIFICATION_M2.md`、`docs/HARNESS_SHAPES.md`、`docs/VERIFICATION_M4.md` 与真实测试记录整理。
> 状态图例：**真实验证通过**（真实模型/真实 CLI 跑通并主控复核）/ **仅模拟通过**（夹具/假进程或 mock 测试通过，真实未验）/ **未验证**（无证据或已知参数未真测）/ **明确不支持**（适配器或底层能力不具备）/ **当前不可用**（本机环境不可用/被封/未安装）。
> 约束：本矩阵是 CT0/T09 的设计输入；**未列「真实验证通过」的能力不得在后续阶段按已验证宣传**。CT3 实现 Fresh-Eyes 审查时把「原生自动记忆/项目指令加载」结构化进能力声明。

## 1. 总览（截至 2026-12-19）

| 执行器 | 会话续接（resume） | 取消/终止 | 用量统计（usage） | 权限/沙箱 | 隔离能力（控制平面） | 原生自动记忆 / 项目指令加载（T09 输入） | 模型目录 / 槽位·Profile | 真实端到端状态 |
|---|---|---|---|---|---|---|---|---|
| `mock` | 支持（模拟；`[new-session]` 可测） | 支持（模拟） | 模拟估算（`source:"provider"` 仅测试语义） | `default`/`plan`（模拟） | 无原生；由控制平面 worktree/copy/write-lock/shared 提供 | 无原生记忆、无自动指令加载（**仅模拟通过**） | 静态模型列表；无槽位/Profile | 仅测试用，不用于真实能力验证 |
| `cc-haha` | 声明支持（`--resume <id>`）；**参数拼写未真测**（M4 真测均为新会话未触发 resume） | 支持（`taskkill /PID /T /F` 终止进程树；仅模拟通过） | **真实验证通过**：provider usage（`input/output/cache_read/cache_write`）；缺 `total_tokens` 由适配器归一化求和（M4-BE-08）；M4 真测总计 125,147 token | `default`/`acceptEdits`/`plan`/`dontAsk`/`bypassPermissions`（`bypassPermissions` 真实验证通过） | 无原生隔离；控制平面 worktree 真测通过（M4） | **未验证**：cc-haha（Claude Code 形态）可能加载 `CLAUDE.md`/全局记忆/项目指令，T09 需实测并标注降级；临时 `--settings` 只切供应商 | 静态单模型 `grok-4.7`（Grok 官方，经本机 OAuth + 本地代理 7899 临时 `--settings` 注入）；无槽位/Profile；其它供应商注入留 M5 | **真实验证通过（受限）**：`grok-4.7`/`effort=max` 完成 M4 实施任务并写文件（2026-12-19）；依赖本机 Grok OAuth + 本地代理；其它模型/续聊未真测 |
| `codex` | 支持 `thread/resume`（`threadId`）；**未在真实续聊中验证**（M3/M4 真测为新会话） | 支持 `turn/interrupt` + 终止进程树（仅模拟通过；M4 未触发取消） | **真实验证通过**：app-server provider usage（`input/output/cache_read/reasoning/total_tokens`）；M4 T2 = 27,169 token | `read-only`/`workspace-write`/`danger-full-access`（`workspace-write` **真实验证通过**：真实读写文件/跑测试，M3/M4）；审批策略固定 `never`（审批请求自动拒绝并警告） | 无原生隔离；控制平面 worktree 真测通过（M4）；`workspace-write` 为进程级沙箱（写入范围受 cwd 约束） | **未验证**：codex 可能自动加载 `AGENTS.md`/项目级说明；T09 需实测并标注降级 | `models` 目录声明为空（模型用会话直接传入；`gpt-6-luna` **真实验证通过**，`effort=max` 真测通过，但 capabilities.efforts 声明仅 low/medium/high，M5 统一）；支持槽位（install 中心管理） | **真实验证通过**：codex 0.177.4 + `gpt-6-luna`/`effort=max` 完成 M3 真实团队（4 任务链，41 分钟）与 M4 审查补测任务；当前网络直连 `chatgpt.com` 超时，真测进程需本地代理环境（`127.0.0.1:7899`） |
| `dsh` | 支持（`--session-id <id>`，launcher 旗）；仅静态/夹具验证 | 支持（终止进程树；仅模拟通过） | 夹具验证：`--json` 事件流 camelCase usage 累加；真实进程未验证 | 版本门控：`>=0.2.2-alpha.2` 才有 `--permission-mode`；K0 组（21 个版本）无头不可用、K1（18）无权限旗需标注降级、K2（16）齐全 | 无原生隔离；控制平面提供 | **未验证**：DSH 自带 `$DSH_HOME` profile/插件/skills 与可能的项目指令加载；可用独立 `DSH_HOME`/槽位隔离部分状态（需 CT3 实测） | `models` 目录为空；支持槽位（`slots.json`/多版本）与 Profile（`headless`/`interactive` 等） | **当前不可用/未安装**（本机无 dsh 槽位：`not_configured`）；仅静态 + 夹具 |
| `mcode` | 声明支持（`--session` 待真测，契约 `resume:true`）；**未验证** | 支持（终止进程树；仅模拟通过） | 夹具映射（usage 键名待真测；`usageIncomplete=true` 时 `source:"unknown"`） | `low/medium/high/max` effort；permission 映射存在（真实未验证） | 无原生隔离；控制平面提供 | **未验证**：MiniMax Code 可能读取 `~/.minimax` memory/skills/项目说明；T09 需实测 | `models:true`（目录来自 CLI，本机未安装）；支持槽位 | **当前不可用/未安装**（本机 `mcode` 不在 PATH / `not_installed`）；仅夹具 |
| `antigravity` | 支持（`-r/--resume` 声明；真实未验） | 支持（终止进程树；仅模拟通过） | 夹具累加 usage（真实未验证；`source` 待真实样本） | 权限模式声明存在（`capabilities.permission_modes`；真实未验） | 无原生隔离；控制平面提供 | **未验证**：`agy` 自动加载项目指令/全局配置情况未知；T09 需实测 | `models:false`（目录为空）；无槽位/Profile | **当前不可用**：本机账号曾被 403 TOS 封禁（`docs/HANDOVER_接力.md` 记录），适配器可优雅显示 blocked；仅静态 + 夹具 |
| `claude-code` | 支持 `--resume <session_id>`（声明；真实未验） | 支持（终止进程树；仅模拟通过） | 夹具映射（真实未验证） | 权限模式声明存在（真实未验） | 无原生隔离；控制平面提供 | **未验证**：Claude Code 会加载 `CLAUDE.md`、用户/项目 memory、skills；T09 需实测并可能显著降级 | `models:false`；支持槽位；本机未安装官方 claude | **当前不可用/未安装**（`not_installed`）；仅静态 + 夹具 |
| `hermes` | Gateway 通道声明 `resume:true`（`session.resume` 源码存在）；真实未验；`chat` 通道不支持 resume | 支持（终止进程树；仅模拟通过） | Gateway 夹具映射（真实未验证；`chat` 无结构化 usage） | 不支持权限模式（`permission_modes: []`，传入被拒绝） | 无原生隔离；控制平面提供 | **未验证**：Hermes 持有 `HERMES_HOME` profile/memory；可尝试独立 home 隔离，需 CT3 实测 | `models:false`；无槽位/Profile | **当前不可用/未配置**（本机 `not_installed`/未配置）；仅静态 + 夹具 |

## 2. 关键结论（对 CT0–CT4 的直接影响）

1. **真实端到端只有 `codex` 与 `cc-haha`**（D-037/D-038 授权范围）。其余 5 个真实执行器（dsh/mcode/antigravity/claude-code/hermes）本机未安装、未配置或被封，不能宣称已验证；它们的续接/权限/用量能力仅有源码与夹具证据。
2. **续接（resume）**：所有适配器都实现了续接语义或声明支持，但**没有任何适配器经过真实续聊验证**（M3/M4 真测均为新会话；cc-haha `--resume` 拼写、codex `thread/resume`、dsh `--session-id`、mcode `--session` 等均待真测）。CT1 的「重启后恢复目标与唤醒计划」应以**持久化使命/周期/调度状态 + 新会话摘要恢复**为主，不得假设原生会话可无损续接。
3. **用量统计**：`codex` 与 `cc-haha` 的 provider usage 真实验证通过（cc-haha 经 M4-BE-08 归一化 `total_tokens`）；未知/缺失字段必须标未知或用保守估算（CT §9.2）；所有适配器都经由统一 `usage` 事件进预算台账（CT2 实现）。
4. **原生隔离**：没有任何适配器提供「Fresh-Eyes 盲审级」上下文隔离保证；控制平面只能保证不注入使命历史/记忆/审查报告、强制新会话且不 resume。**项目级指令/自动记忆（CLAUDE.md/AGENTS.md/DSH profile/Hermes home 等）在真实执行器上的加载行为均未验证** → CT3 实现盲审时必须逐适配器实测并在 `review_runs.isolation` 中如实标注 `degraded`/`unknown`/`present`，不得静默声称完全隔离。
5. **权限/沙箱**：只有 `codex`（`workspace-write` 沙箱）与 `cc-haha`（`bypassPermissions`）有真实运行证据；`dsh` 旧版本（K0/K1 组）无权限旗或无法无头运行，若未来使用必须显式标注降级；`hermes` 不支持权限模式。控制平面（CT2 PolicyEngine）必须独立于适配器的权限参数做程序化拒绝/审批，不能依赖模型或适配器自觉。
6. **模型目录与槽位**：槽位（install 中心）支持 `dsh`/`codex`/`mcode`/`claude-code`；`cc-haha` 仅静态单模型 `grok-4.7` 且依赖本机 Grok 官方 OAuth 与本地代理（`grokProxyUrl` 默认 `http://127.0.0.1:7899`，可用 `NEXUSCORE_CC_HAHA_GROK_PROXY_URL` 或选项覆盖）。M5 再统一模型目录与真实配置探测。
7. **网络环境**：当前网络直连 `chatgpt.com` 超时（codex 需进程级 `HTTPS_PROXY/HTTP_PROXY/ALL_PROXY=http://127.0.0.1:7899` 才能稳定完成 workspace routing discovery）；cc-haha 的 grok 官方通道也走本地代理 7899。远程部署/真实模型运行需在环境说明中写明代理依赖（M5/M6 引导）。

## 3. 证据索引

- 适配器源码：`apps/server/src/adapters/{mock,cc-haha,codex,dsh,mcode,claude-code,hermes,antigravity}.ts`（`describe()` 的 `capabilities` 与调用参数构造）。
- 静态探测与协议形态：`docs/HARNESS_SHAPES.md`、`docs/DSH_VERSION_MATRIX.md`、`docs/VERIFICATION_M2.md`。
- 真实测试：`docs/VERIFICATION_REAL_TEST_1.md`（codex 团队 4 任务链）、`docs/VERIFICATION_M4.md`（codex + cc-haha 跨 harness 端到端、cc-haha 临时 `--settings` 与 usage 归一化、codex 代理环境）。
- Mock/夹具：`apps/server/test/{cc-haha,codex,dsh,mcode,claude-code,hermes,antigravity}.test.ts` 与 `apps/server/test/fixtures/**`。
