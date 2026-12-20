# NexusCore（枢核工作台）接力交接 — 2026-12-17

> 接手人：商汤小浣熊（Box-Agent）。来源：反重力桌面版会话 `f8ab8baf-8ff5-4892-bf76-def11d3c3682`
> （工作区 `c:\chang_tian_\Hermes改进`）。该会话最后因 **Antigravity 账号 403（TOS 封禁）** 中断，
> 全部 8 条用户消息与 629 步执行轨迹已从 `~/.gemini/antigravity/conversations/f8ab8baf-….db` 读出并核对。

---

## 1. 用户要什么（完整需求清单，按提出顺序）

1. 了解上一版（0.10.0-team.2 patched）改了什么，并把最新安装包解包好继续改 —— **已完成**。
2. **分工**：主控只做交接 / 派活 / 轻量前端；真正的代码工程交给子代理（原先交给 cc-haha 里的 grok-4.7，只做后端）。
3. **多 Harness 工作台**：模型选择旁边加一个「选择 harness 运行」的按钮；模型列表随所选 harness 动态变化。
4. **设置页大幅重做**：保留现有 UI 风格，但「模型 / 供应商 / 技能」那一块的布局不好看要重做；并且要提供**各工具各自的配置**。
5. **DSH 适配**（`@deepseek-ai/dsh`）：版本很多、每个版本适配的插件都很大，不同人喜欢不同版本 → 要做多版本适配。
6. **项目改名**：软件名 = 项目名。用户从 5 个候选里选了 **NexusCore · 枢核工作台**
   （备选：OmniHarness 万驭 / AgentDock 智坞 / MaestroBench 协奏 / ForgeDeck 铸驭）。
7. **所有 harness 的会话都要同时显示**（不可以切换）；**多智能体团队的分工合作要跨 harness 生效**。
8. **新增：MiniMax Code 适配**（最后一条，尚未开工）。

## 2. 已确认的架构决策（用户在 ask_question 里亲自选的）

| 议题 | 决定 |
| --- | --- |
| DSH 多版本组织 | **单一 DSH 入口 + 多版本隔离槽位**：0.1.x / 0.2.x / 0.3.x / 桌面版各自独立 `DSH_HOME` 与插件目录；创建对话时可选具体版本和 Profile |
| 改名方式 | **彻底使用全新应用名 + 全新独立数据目录**，不读取、不兼容旧 Hermes 目录 |
| 应用名 | **NexusCore · 枢核工作台** |

## 3. 现状（已逐项核实，不是猜测）

### 3.1 后端 · 第一阶段（`docs/BACKEND_HARNESS_SPEC.md`）—— 已完成
- Teams 修复合入（`board/lifecycle/mailbox/storage`、`/api/teams/events` WS、`toolsets`）。
- 新增 `hermes_cli/harnesses.py`、`hermes_cli/web_routers/harnesses.py`、`tui_gateway/harness_runner.py`。
- 5 个 harness（hermes / codex / claude-code / cc-haha / antigravity）检测、真实模型目录、配置读写、一键安装白名单、会话 harness 锁定（草稿可切、首轮后 `4009`）、`state.db` 持久化、外部执行器流式事件映射。
- `installer/hermes-patch/` 已同步，`apply_kernel_patch.py` 幂等。
- **我复跑验证：`unpacked/runtime/python/python.exe tests/test_multi_harness.py` → 30 passed, 0 failed。**

### 3.2 后端 · 第二阶段（`docs/BACKEND_DSH_TEAMS_SPEC.md`）—— 只做了一半（grok-4.7 在 12-16 21:09 被中断）
已有（全部 `py_compile` 通过）：
- `hermes_cli/dsh_harness.py`（版本预设 / 槽位 / `resolve_dsh_entry` / `build_dsh_argv` / 版本能力判定）。
- `hermes_cli/harnesses.py`（`HARNESS_IDS` 含 `dsh`）、`web_routers/harnesses.py`、`harness_runner._drive_dsh`。
- `tui_gateway/server.py`：`config.set` 支持 `harness_slot` / `harness_profile`。
- `teams/validation.py`：`CLI_AGENTS` 含 `dsh`；`teams/workers/cli_invoke.py` 走 `build_dsh_argv`。

**缺（待收尾）**：
- `tui_gateway/methods_session.py`：`session.create` 白名单**没有 dsh**（第 77 行仍是 5 个）；`session.resume` 未恢复 `harness_slot` / `harness_profile`。
- `teams/workers/gateway.py`：没把成员的 `cliModel` / `cliProvider` / `harnessSlot` / `harnessProfile` / `effort` 传给 `cli_invoke.build(...)`。
- `teams/cli.py`：`prepare_payload` 没有 `HERMES_TEAM_PARENT_SESSION_ID` 注入。
- `coding_agents.py` + `web_routers/coding_agents.py`：没把 `cc-haha` / `dsh`（含 slots）列进 `/api/coding-agents`。
- `web_server.py`：`/api/sessions` 未暴露 `harness_slot` / `harness_profile`。
- `installer/hermes-patch/`：三个模块是旧的（无 dsh），`apply_kernel_patch.py` 未更新，缺 `dsh_harness.py`。
- `tests/test_multi_harness.py`：没有 DSH 用例；无 `docs/grok47-dsh-teams-report.md`。

### 3.3 前端（`unpacked/installer/hermes-ui/assets/*.js`）—— **零改动**
既有 marker 都在：模型选择器重做、倍速 chip、推理块、团队 CLI 执行器下拉、模型可见性等。
`unpacked/hermes-ui-99.0.8-backup/` 是 UI 槽备份（21MB）。

### 3.4 品牌改名 / 安装包 —— **零改动**
反重力那边刚查到 `hermes-agent-cn-desktop.exe` 里：`cn.org.hermesagent.desktop.teams`（Tauri 标识，出现在 CSP、hot-update、runtime/plugins 路径）、
`Hermes Agent CN Desktop` / `Hermes Agent CN Contributors`（PE 品牌串）、`teams-import-v1`、
以及 bundled runtime 签名校验 / UI manifest 签名校验 / `current.json` 相关字符串。
`installer/bundled-runtime/stable-win32-x64.json` 带 `sha256` + `signature`；`bootstrap.ps1` 负责解压 runtime、套补丁、部署 UI 槽、写注册表与快捷方式。

### 3.5 MiniMax Code —— **未调研**
本机是 Electron 桌面版：`%LOCALAPPDATA%\Programs\MiniMax Code\MiniMax Code.exe`（`resources/app.asar` 467MB）。
家目录 `~/.minimax`（`~/.mavis` 是联接）：`config.yaml`（`provider: minimax`、`defaultModel: minimax/MiniMax-M3.1-Flash`、
`permissionMode: bypassPermissions`、`defaultModelThinking.effort: max`、`defaultModelContextWindow: 512000`）、
`skills/`（159 个，已被技能同步程序覆盖）、`sessions/mvs_*/`、`agents/`、`plugins/`、`auth/prod/`。
**是否有可用的 headless / CLI / stream-json 模式未验证**（需解包 asar 或找 CLI 入口）。

## 4. 硬性约束（所有子代理必读）

1. **只改工作区** `c:\chang_tian_\Hermes改进\`；**严禁**写入/删除用户运行态与外部配置：
   `%APPDATA%\cn.org.hermesagent.desktop.teams`、`%LOCALAPPDATA%\Hermes Agent CN Teams`、`~/.codex`、`~/.claude`、`~/.dsh`、`~/.minimax`、`C:\Users\Administrator\grok-proxy\mihomo.yaml`。
2. **不泄露密钥**：任何 API key / OAuth token / secret 不进代码、日志、HTTP 返回值、报告。
3. **后端不改前端**（`unpacked/installer/hermes-ui/`）；**前端不改后端**。
4. **前端是混淆 Vite chunk**：只做幂等字符串补丁 + 唯一 anchor（打印命中计数）+ marker；改完 `node --check`；
   **禁止 ResizeObserver / MutationObserver**（此前踩坑导致切换模型卡死）；每次 UI 改动新建槽位、不删旧槽。
5. **保持向后兼容**：默认 `harness="hermes"` 时，原有 Hermes 会话 / Teams / MCP / 技能 / 记忆行为不得回归。
6. Python 一律用 `c:\chang_tian_\Hermes改进\unpacked\runtime\python\python.exe`（系统 Python 缺 `orjson`）。
7. 单元测试只写临时目录（注入 `codex_home` / `claude_home` / `hermes_home` / `dsh` 路径），绝不碰真实家目录。

## 5. 风险

- **Antigravity 账号已被 403 TOS 封禁**（`antigravity.google.com/appeal`）→ `antigravity` / `agy` harness 目前不可用，桌面版与 CLI 都受影响；前端要能优雅显示「未登录 / 被封」。
- **改名涉及 PE / Tauri 标识与签名校验链**：改错会让安装包或启动直接失败 → 必须先只读分析、只改工作区副本、逐步验证。
- grok-4.7 中断时 `teams/workers/cli_invoke.py` 正在编辑中（虽能编译，但 dsh 分支未端到端验证）→ 收尾时重点回归。
- 前端无法在无桥环境完整验收（依赖 `window.hermesDesktop`），至少保证 `node --check` + marker 幂等 + 补丁脚本可重放。

## 6. 分工（子代理工作包）

| 包 | 范围 | 依赖 | 状态 |
| --- | --- | --- | --- |
| **A. 后端 · DSH + 跨 Harness Teams 收尾** | `unpacked/runtime/_internal/**`、`unpacked/installer/hermes-patch/**`、`tests/**`、`docs/` 报告 | 无 | 待派 |
| **B. 后端 · MiniMax Code 适配** | 先只读调研 → `docs/BACKEND_MINIMAX_CODE_SPEC.md`；实现等 A 落地后进行 | 调研独立；实现依赖 A | 待派（先调研） |
| **C. 前端 · 多 Harness 工作台 + 设置重做** | `unpacked/installer/hermes-ui/**`、`scripts/frontend/**` | 依赖 A/B 的 API 契约（已在 spec 里定稿） | 待派 |
| **D. 品牌改名 NexusCore + 独立数据目录 + 安装包** | 先只读分析 → `docs/NEXUSCORE_REBRAND_PLAN.md`；实现等 A/B/C 落地 | 依赖 A/B/C | 待派（先分析） |
| **E. 集成验收** | 起后端、跑测试、UI 截图、装包冒烟 | A/B/C/D | 最后 |

主控（我）负责：交接、派活、审查子代理产出、跨包冲突裁决、最终验收与汇报。

---

## 7. 本轮进展（2026-12-17，小浣熊接手后第一波）

### 7.1 已完成并复核
- **前端「多 Harness 工作台」**（子代理）：`unpacked/installer/hermes-ui/` 已打补丁（6 个文件 / 12 处写入），补丁脚本 `scripts/frontend/apply_harness_workbench.py`（幂等、可重放），报告 `docs/FRONTEND_WORKBENCH_REPORT.md`。
  **主控独立复核**：从 `scratch/frontend-base/hermes-ui-orig/` 重放 → 与真实槽 `diff -rq` 无差异；4 个改动 chunk `node --check` 全 OK。
  未做在线冒烟；设置页「布局重做」目前只是挂载既有 CSS（未改 React 结构），需要视觉验收后再迭代。
- **MiniMax Code 调研**（子代理）：`docs/BACKEND_MINIMAX_CODE_SPEC.md`（42KB，**未回读校验**，接手先通读）。
  结论：桌面版不可驱动；可驱动入口是 npm 包 `@minimax-ai/code`（bin `mcode`，`mcode exec --input - --input-format json --output-format stream-json`，NDJSON 事件 `exec.*/session.*/turn.*/item.*`）；**本机未安装该 CLI** → 现阶段只能「检测 + 状态 + 一键安装」，选为主会话执行器要返回 `4010`。
- **改名分析**（子代理）：`docs/NEXUSCORE_REBRAND_PLAN.md`（38KB）。
  结论：标识 `cn.org.hermesagent.desktop.teams`(32B) → 建议 `cn.org.nexuscore.agent.workbench`(32B)，桌面 exe 3 处 + `hermes.exe` 2 处必须同步；品牌串可等长替换；两个 exe 无 Authenticode，改完重算 PE checksum；**签名链不参与改名**（基线做法是解压未改动的签名 zip 后再打补丁）；NSIS 安装壳无源码、需重写 `.nsi`（**机器上有 NSIS 3.13：`C:\Program Files (x86)\NSIS\Bin\makensis.exe`**；工作区内没有 makensis / 7z）；最大风险是 `profiles.py` 的首次启动自动迁移后门，与「不兼容旧目录」直接冲突，必须双重堵截。

### 7.2 后端第二阶段：勘察完成、代码未动（待收尾清单，均已核实）
- `tui_gateway/methods_session.py`：dsh 白名单、`dsh_slot` / `dsh_profile` 初始值、resume 恢复 harness 全字段、list / info 带 harness 字段。
  **坑**：`method_ctx.HandlerRegistry.install` 会把 handler 的 `__globals__` 换成 `server.py` 命名空间 → `methods_session.py` 里的模块级 helper 对已安装 handler 不可见，helper 必须放 `server.py` 或写成嵌套函数。
- `tui_gateway/server.py`：`_session_info` 缺 `harness_session_id`；`_lazy_resume_info` 缺 slot / profile / session_id 参数。
- `tui_gateway/harness_runner.py`：`_coordination_env` 只有 `_drive_dsh` 调用（claude / antigravity 的 `Popen` 没有 `env=`；codex 的 `CodexAppServerClient` 是否支持 env 未核实）；`_drive_dsh` 每轮泄漏 `mkdtemp` 目录。
- `hermes_cli/teams/workers/gateway.py:226` 没把成员 `cliModel` / `cliProvider` / `harnessSlot` / `harnessProfile` / `effort` 传进 `cli_invoke.build(...)`。
- `hermes_cli/teams/workers/cli_invoke.py`：dsh 分支不可用（读 `options["node"] / ["overlay"] / ["permissionFlags"]` 但 `build()` 从不设置；prompt 走 argv 而 dsh 必须走 stdin；`_card("dsh")` 因 `coding_agents` 无 dsh 会抛「未知的 CLI 执行器」）。
- `hermes_cli/teams/cli.py:266` `prepare_payload` 未注入 `HERMES_TEAM_PARENT_SESSION_ID`。
- `hermes_cli/coding_agents.py`：只有 claude-code / codex / antigravity，缺 cc-haha 与带 `slots` 的 dsh。
- 会话列表 API 在 `hermes_cli/web_routers/sessions.py`（**不是** `web_server.py`）；`_strip_session_list_rows` 会 pop `model_config`，harness 字段必须在 strip 之前投影；当前列表未按 harness 过滤（符合「所有 harness 会话同时显示」）。
- `installer/hermes-patch/` 三个模块是旧的（无 dsh），缺 `dsh_harness.py`，`apply_kernel_patch.py` 未更新；测试未扩 dsh 用例；无报告。

### 7.3 派单时踩到的工具限制（下次派单前先看）
- 子代理的 `write_scope` **不允许两个条目落在同一个父目录**（首轮派单即被 `INVALID_DELEGATION_SPEC` 拒绝）。
- 同一字段连续失败两次后，框架会直接拒收后续调用（不再重新校验），所以**第一次就要把写入范围规划对**。
- 建议：每个子代理的写入范围用「目录级、每个目录一个条目、互不重叠」的形式；后端可按 `tui_gateway/` 与 `hermes_cli/` 拆成两路，测试各自放 `tests/<子目录>/`。

### 7.4 下一波（待派）
1. 后端 A1：会话层 + 执行器协调环境（`tui_gateway/` + `tests/tui_gateway/`）。
2. 后端 A2：Teams 跨 harness + dsh 执行链 + 会话列表字段 + coding_agents（`hermes_cli/` + `tests/hermes_cli/`）。
3. 隔离验证环境（临时 `HERMES_HOME` + 补丁 UI 槽 + 内置浏览器截图）→ `docs/VERIFY_ENV.md`。
4. MiniMax Code 后端实现（按 7.1 的规范）。
5. 设置页布局重做（视觉验收后迭代）、NexusCore 改名实施 + 安装包重建、集成验收。

---

## 8. 派单被框架锁死 + 只读方案已落盘（2026-12-17 第二轮）

### 8.1 现状
- **带写入范围的子代理在本会话已被框架拒收**：`write_scope` 校验连续失败后，任何新规格（哪怕全新目录、单条目、极小任务）都直接返回 `REPEATED_FRAMEWORK_FAILURE`，不再重新校验。**新开会话可恢复。**
- 只读子代理仍可用。本轮已用只读子代理完成文档核验与后端精确方案，**未改任何产品代码**。

### 8.2 已落盘的可执行方案（照做即可）
- `docs/PLAN_BACKEND_SESSION_LAYER.md` —— `tui_gateway/` 的 DSH 会话层 + 执行器协调环境，逐条给到行号 / anchor / 建议代码 / 风险 + 最小离线验证法。
  关键结论：`method_ctx.install()` 把 handler 的 `__globals__` 换成 `server.py`，新 helper 必须定义在 `server.py`；`_deferred_session_record` 其实已恢复 harness，真正缺陷是**库作用域**；`_init_session` 与 `_fallback_session_info` 两条 resume 分支同样丢 harness；`CodexAppServerClient` **支持 `env=`**（`codex_app_server.py:71-92`）。
- `docs/PLAN_BACKEND_TEAMS_DSH.md` —— `hermes_cli/` 的 Teams 跨 harness + DSH 执行链 + 会话列表字段。
  关键结论：全仓只有 `gateway.py:226` 一处 `build()` 调用；`route()` 会把 `cliModel` 折叠进 `modelId`（传参要防 `--model codex`）；dsh 必须在 shim 分支之前早退并走 stdin；dsh 卡片不能用 `_AgentSpec`（`_run_version` 对 `bin.js` 无意义）；`prepare_payload` 注入必须限定 `team.create`，否则 lead actor 会 403；`cc_haha_provider_env` 返回明文密钥，绝不能进 argv / 事件。

### 8.3 文档核验结论（只读子代理实测）
`docs/BACKEND_MINIMAX_CODE_SPEC.md` —— **需修订**（主结论可信，无密钥泄露）：
1. L48 表格因行内裸 `|` 破损；
2. **L168 错误码 4010 已被占用**（`methods_session.py:3879` steer、`:3923` active-turn redirect），须换码；
3. L447 / L82 说 `apply_kernel_patch.py` 有 `_HARNESS_IDS` —— 实测 **0 命中**，补丁器是整文件复制，同步点写错；
4. L45 engines 引文失真（实测 `">=22.19 <23 || >=24 <27"`）；
5. L199 示例 `output_limit: 0` 与实测 `limit.output=128000` 矛盾；
6. L115-116 / L148 / L244 关于 `minimaxModelSource` 的判据自相矛盾（该键实测不在 config.yaml）；
7. L151 `acp/appServer: true` 与「二期可选」冲突。

`docs/NEXUSCORE_REBRAND_PLAN.md` —— **需修订**（核心结论成立，等长替换抽查 10 条全部等长）：
1. **实施阻塞**：L126 / L223 —— `apply_kernel_patch.py:35` 的 `backup()` 用 `path.relative_to(runtime/"_internal")`，而 `profiles.py` 在 **runtime 根**，直接复用会抛 `ValueError`，须先扩补丁器作用域；
2. L224「不修改系统 PATH」与实际冲突：`bootstrap.ps1:108-120` 会把 `%LOCALAPPDATA%\agy\bin` 写进用户 PATH，`:122-129` 写用户级 `HTTPS_PROXY/HTTP_PROXY=http://127.0.0.1:7890`；
3. **L74 替换顺序错误**：应为 `#8/#9 → #10 → #7`（#10 比 #7 长且在 `hermes.exe` 0x010d9f05 同偏移重叠，先跑 #7 会吞掉 #10 目标）；
4. L60「UTF-8 需 25 字节」实测 28 字节；L137 公钥偏移与片段不对齐；若干计数偏差（346→347 等）；
5. L18 把「自动导入旧目录」写成事实，实际需经 `entry.py:22-26` 的 `--teams-profile-maintenance` + `first-use`，与 §7.6「是否触发未核实」口径不一致。

### 8.4 待裁决
后端这两块由谁落地：**新开会话继续派子代理**（保持「代码全交子代理」的规矩，方案已在盘上），或**本会话由主控照方案直接落地**（破例一次，子代理只做只读审查）。

---

## 9. 新会话第一步（用户已选定：继续由子代理写代码）

本会话（2026-12-17）带写入范围的子代理被框架锁死，用户选择**新开会话继续派子代理**。新会话按下面做：

1. **先读**：`docs/HANDOVER_接力.md`（§3 现状、§4 硬性约束、§7 进展、§8 核验结论）→ `docs/PLAN_BACKEND_SESSION_LAYER.md` → `docs/PLAN_BACKEND_TEAMS_DSH.md`。
2. **派单顺序（一批只派一路，确认被接受再派下一路**，避免重复失败再次触发锁死）**：
   - 第一路：后端会话层（`unpacked/runtime/_internal/tui_gateway/` + `tests/tui_gateway/`），照 `PLAN_BACKEND_SESSION_LAYER.md` 执行。
   - 第二路：后端 Teams/DSH（`unpacked/runtime/_internal/hermes_cli/` + `tests/hermes_cli/`），照 `PLAN_BACKEND_TEAMS_DSH.md` 执行。
   - 第三路：隔离验证环境（`scratch/verify-env/` + `scripts/verify-env/` + `docs/VERIFY_ENV.md`），产出截图后再迭代前端设置页布局。
   - 第四路：MiniMax Code 后端实现（先按 §8.3 修订 `docs/BACKEND_MINIMAX_CODE_SPEC.md` 的 7 处，再实现）。
   - 第五路：hermes-patch 同步 + 从零重放验证（可复用 `scratch/dsh-patch-verify/` 里已解压的原始 runtime）+ 全量测试 + 汇总报告。
   - 第六路：NexusCore 改名实施 + 安装包重建（先按 §8.3 修订 `docs/NEXUSCORE_REBRAND_PLAN.md` 的 5 处；机器上有 `C:\Program Files (x86)\NSIS\Bin\makensis.exe`）。
3. **写入范围规则（踩过坑，务必照做）**：
   - 每个子代理的 `write_scope` 用**目录级**条目，**同一父目录下只能有一个条目**；两个子代理不要落在同一个目录。
   - 失败一次就按诊断改规格再试，**同一字段不要连续失败两次**（第二次之后框架会拒收所有同类调用）。
   - 需要写文件的子代理必须显式列出 `write_file` / `edit_file` / `bash` 等工具；只读子代理不要挂写入范围。
4. 不要动用户运行态（见 §4）；`scratch/dsh-patch-verify/`（742MB）是补丁重放验证用的原始 runtime 解包，可复用。
5. 前端已完成的部分不要重做（见 §7.1）；前端补丁脚本 `scripts/frontend/apply_harness_workbench.py` 幂等可重放。

---

## 10. 2026-12-17 第四轮（新会话）：后端两路已落地 + 隔离验证环境已建成

### 10.1 已完成，且全部由主控亲自复跑过（子代理写码，主控不信报告）
| 路 | 范围 | 复验结果 |
| --- | --- | --- |
| A1 会话层 | `tui_gateway/`（A1-A8 / B1-B6 / C1-C3 / D-4） | 新测试 `tests/tui_gateway/test_dsh_session_layer.py` **53 passed**；基线 30 passed；`py_compile` OK |
| A2 Teams/DSH | `hermes_cli/`（A1-A7 + B + C 部分） | 新测试 `tests/hermes_cli/test_teams_dsh.py` **9 passed**；基线 30 / 53 仍绿；`py_compile` 7 文件 OK |
| 收尾小单 | `web_routers/sessions.py` 搜索投影死代码 + `coding_agents.py` 形状统一 | 三套测试 9 / 30 / 53 全绿 |
| 隔离验证环境 | `scripts/verify-env/` + `docs/VERIFY_ENV.md` | 主控复跑 `bash scripts/verify-env/run_verify.sh` → **23 passed / 0 failed**；隔离守卫 0 改动；进程与端口已清理 |

**主控审查发现并已修的真缺陷**：`search_sessions` 的 harness 投影原是死代码 —— payload 由显式 key 构造、
永不含 `model_config`，守卫 `if "model_config" in payload` 恒为假。已改为从 rich row 投影后写进 payload。

**实现提示（接手必读）**：
- `harness_runner._drive_dsh` 仍直接用 `build_dsh_argv`（未切到新的 `build_dsh_command`），两处逻辑等价但**未合并**，
  改任一处要同步另一处。
- `Invocation.env` 持有 dsh 槽位 `.env`（可能含 `DEEPSEEK_API_KEY`）：只喂 `Popen`，**不得序列化 / 进事件 / 进日志**。
  `describe()` 只打 `argv[:6]`，目前无泄漏。
- `_drive_claude` 的局部 `env` 已改名 `cc_env`，新增 `spawn_env` 传 Popen（避免拿 provider env 去 spawn）。

### 10.2 契约缺口（前端要做多版本选择时注意）
`/api/harnesses` 的 dsh 行**不带 `slots` 数组**（只有 `loginDetail`「槽位 v0.3 · 0.3.0-rc.3」与 `version`）；
完整 `slots` / `activeSlotId` / `profiles` 只在 `/api/coding-agents` 的 dsh 卡片里。

### 10.3 派单纪律（这一轮踩实了）
- 子代理默认会把预算全花在读代码上：**派单必须写死「读完方案就动手，最多 N 次读取」**，并把已核实 anchor 直接写进任务文本。
- 子代理报告里的「已验证」不可信：两轮都出现过「预算耗尽、一步验证没跑」或「跑完又改、没复跑」。**主控必须自己复跑测试**。
- `resume_from` 字段在本框架被拒收（`INVALID_DELEGATION_SPEC`），不要用；同一字段失败两次后框架会锁死。
- `write_scope` 规则同 §9：目录级、每个目录一条、互不重叠。

### 10.4 下一波（按序）
1. MiniMax Code 后端实现（先按 §8.3 修订 `docs/BACKEND_MINIMAX_CODE_SPEC.md` 的 7 处；注意 4010 已被占用，须换错误码）。
2. `installer/hermes-patch/` 同步（三个 tui_gateway 模块 + dsh_harness.py + `apply_kernel_patch.py`）+ 从零重放验证 + 全量测试 + 汇总报告。
3. 设置页布局重做（视觉验收后迭代）——可复用 `scripts/verify-env/` 起服务。
4. NexusCore 改名实施 + 安装包重建（先按 §8.3 修订 `docs/NEXUSCORE_REBRAND_PLAN.md` 的 5 处；机器上有 NSIS 3.13）。
5. 集成验收。
