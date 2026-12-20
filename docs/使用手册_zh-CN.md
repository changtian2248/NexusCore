# NexusCore · 枢核工作台 使用手册（v0.1.0）

> 面向最终用户。本手册只描述 0.1.0 版本中**真实存在**的功能与限制；界面细节可能随构建略有差异，凡是标注「以实际界面为准」的地方，请以你安装的版本为准。开发、构建与打包说明见 `docs/M6_PACKAGING.md`，API 契约见 `docs/contracts/API_v1.md`，UI 包制作见 `docs/UI_PACK_SPEC.md` 与 `docs/UI_PACK_CLOUD_AGENT_HANDBOOK.md`，远程部署见 `docs/REMOTE_DEPLOY.md`。

## 1. 系统要求

| 项目 | 要求 |
| --- | --- |
| 操作系统 | Windows 10/11 x64（主要交付形态）；Linux x64 的 `.deb`/AppImage 由脚本与 CI 交付，**未在开发机本机验证** |
| WebView2 | Windows 10/11 通常已内置 Microsoft Edge WebView2 运行时；若缺失需自行安装 |
| Node.js | **不需要**单独安装：已随包提供 `resources\node\node.exe` |
| 真实执行器（harness） | 按需自行安装并登录：`codex`、`cc-haha` 等（`mock` 是模拟演练执行器，默认隐藏，在新建会话里显式勾选才出现） |
| 用户数据 | 默认 `%USERPROFILE%\.nexuscore`（与安装目录分离；可用 `NEXUSCORE_DATA_DIR` 覆盖） |

## 2. 安装、卸载与升级

### 2.1 Windows 安装器

1. 运行 `NexusCore-Setup-0.1.0-win-x64.exe`。
2. **未签名提示**：安装包未做代码签名，Windows SmartScreen 可能提示「已保护你的电脑」。确认来源后点击「更多信息 → 仍要运行」。
3. 默认安装到 `%LOCALAPPDATA%\NexusCore`（当前用户目录，不需要管理员权限），可在目录页改选其它可写目录。
4. 安装完成后会创建开始菜单顶层快捷方式 `NexusCore`（按 Win 键打开开始菜单即可看到/搜索到）、开始菜单文件夹「NexusCore」（`NexusCore` 与 `卸载` 快捷方式）和桌面快捷方式 `NexusCore`；安装器为现代品牌界面（自定义图标/欢迎页/完成页可直接运行）。
5. 静默安装（适合脚本/冒烟测试）：`NexusCore-Setup-0.1.0-win-x64.exe /S /D=C:\Apps\NexusCore`。`/D=` 必须放在最后且**不要加引号**（即使路径含空格，NSIS 也按行尾全部读取）。

安装目录结构：

```
NexusCore.exe                       桌面壳（Tauri）
resources\node\node.exe             随包 Node 运行时
resources\app\gateway\server.mjs    本地同源网关（只监听 127.0.0.1）
resources\app\runtime\              本地运行时（服务端 dist + 依赖）
resources\app\renderer\             内置界面（host.html / index.html / assets）
resources\docs\使用手册.md          本手册
resources\docs\LICENSES.md          依赖与许可清单
resources\README.md                 项目说明（随包）
Uninstall.exe                       卸载程序
```

### 2.2 便携包

- 解压 `NexusCore-0.1.0-win-x64-portable.zip` 到任意可写目录（保持 `NexusCore.exe` 与 `resources\` 的相对位置不变），双击 `NexusCore.exe` 即可运行。
- 便携包与安装器使用同一份程序文件；数据同样保存在 `%USERPROFILE%\.nexuscore`（想隔离数据可在启动前设置 `NEXUSCORE_DATA_DIR`）。

### 2.3 Linux（.deb，未在本机验证）

- 产物由 CI（`.github/workflows/build-linux.yml`）或 Linux 上运行 `scripts/package/build-linux.sh` 生成：`NexusCore-0.1.0-linux-x64.deb`（可选 AppImage）。
- `.deb` 安装：`sudo dpkg -i NexusCore-0.1.0-linux-x64.deb`（依赖 `libwebkit2gtk-4.1-0 | libwebkit2gtk-4.0-37`、`libgtk-3-0`）；安装后执行 `nexuscore` 启动。
- 该流程**未在 Windows 开发机上验证**，以 CI 构建结果与 Linux 实机为准。

### 2.4 卸载与数据保留

- 交互卸载：Windows「设置 → 应用 → 已安装的应用 → NexusCore → 卸载」，或开始菜单「卸载」/ 运行安装目录下 `Uninstall.exe`。建议先退出 NexusCore。
- 静默卸载：`"<安装目录>\Uninstall.exe" /S`（默认保留个人数据）；`"<安装目录>\Uninstall.exe" /S /PURGEDATA`（同时彻底删除 `%USERPROFILE%\.nexuscore`）。
- 卸载会清理：安装目录、桌面/开始菜单快捷方式、卸载注册表项，以及 WebView2 旧缓存 `%LOCALAPPDATA%\com.NexusCore.desktop`。
- 个人数据目录 `%USERPROFILE%\.nexuscore`（数据库、会话、使命、记忆、执行器配置、WebView 缓存等）：**交互卸载会弹窗询问**——选择“是”（默认）彻底删除，卸载更干净；选择“否”则保留数据以便重装继续使用。
- 新版本把 WebView2 用户数据写入 `%USERPROFILE%\.nexuscore\webview`（随数据目录一起处理），不再在 `%LOCALAPPDATA%` 下新建 `com.NexusCore.desktop`。
- 如果你用环境变量 `NEXUSCORE_DATA_DIR` 指定了自定义数据目录，卸载器不会自动删除该自定义目录，请自行清理。

### 2.5 升级与回滚

- **当前没有自动更新**。升级方式：下载新版安装器覆盖安装（安装器会记住上次的安装目录），或解压新版便携包到新目录。
- 用户数据目录独立保留。数据库迁移只向前执行，跨版本降级前请先备份数据目录（见 §8）。

### 2.6 远程连接（当前已禁用）

远程模式在 2026-12-20 的 C1 收口中被**直接禁用**，不是暂时藏起来的入口。以前的远程访问只靠一个静态全权令牌：拿到它的人能调每一个 API、读全部会话和记忆、还能替你批准决策，而且没有设备身份、撤销和权限分级。在设备配对、每设备凭据、撤销和分级权限设计并做完之前，NexusCore 只在本机回环地址上运行。

具体表现：运行时拒绝绑定非回环地址，就算你给了 `NEXUSCORE_AUTH_TOKEN` 也一样；数据目录里留着旧 `remote.json`、或环境里设了 `NEXUSCORE_REMOTE_URL` 等变量时，网关和桌面壳会明确报错退出，不会静默改连本地数据。要继续用本机版，删掉或改名 `remote.json` 并清掉那几个环境变量再启动。旧的部署脚本和 `docs/REMOTE_DEPLOY.md` 只作历史材料保留，不要按它部署。

## 3. 首次启动

1. 启动 `NexusCore.exe`。桌面壳会在后台依次启动：
   - 本地同源网关：`resources\node\node.exe resources\app\gateway\server.mjs`；
   - 本地运行时：`resources\app\runtime\dist\main.js`（由网关看护，退出壳时一并结束）。
2. 网关与运行时默认只监听 `127.0.0.1`，端口由系统分配（避免端口冲突）；就绪后写入：
   - `<数据目录>\runtime\gateway.json`（网关地址、pid）；
   - `<数据目录>\runtime\server.json`（运行时端口与本地访问 token）。
3. 壳等待就绪后打开窗口，加载同源 `host.html`（UI Host），默认激活内置界面包 `nexus-default`。WebView 不接触本地 token：所有 `/api/*` 与 `/ws` 请求由网关代为注入鉴权。
4. 首次启动时数据目录尚未初始化：会自动创建数据库 `nexuscore.db`、`runtime/`、`harness/`、`memory/` 等。**首次使用真实执行器前，需要配置对应 harness（见 §5）**；只想演练界面时，在新建会话里显式勾选「显示模拟执行器」。
5. 如果窗口提示「未连接到本地服务」或长时间停在加载界面，见 §9 故障排查。

## 4. 界面总览（以实际界面为准）

| 区域 | 说明 |
| --- | --- |
| 顶部工作空间条 | 「会话」「使命」「记忆」「演化」「设置」五个工作空间切换；右侧命令面板（`Ctrl+K`）、**「UI 包」按钮**（打开 UI 包中心）、`?` 快捷键帮助与通知铃铛（未读角标与通知中心：单条/全部已读，纯软件内通知，不发邮件/Webhook） |
| 左侧侧栏 | 新建会话、搜索筛选框（按当前会话列表的标题/执行器/模型/状态与团队名/状态本地过滤）、会话列表（可置顶/取消置顶，保存在本机浏览器存储）、团队列表（新建团队）、执行器列表（安装/配置与验证两条轴；模拟执行器默认不在正式列表里；可查看详情、刷新）、主题切换（跟随系统/浅色/深色循环）、折叠/展开侧栏、本地服务连接状态（已连接/连接中/未连接） |
| 会话工作台 | 新建会话（选执行器、标题，以及可选的模型、推理强度、权限模式、槽位、Profile、工作目录；首轮成功或建立原生上下文后锁定执行器，首轮就失败还能换；锁定后仍可调整模型/推理强度/权限模式，已有原生上下文时槽位/Profile 不能直接改）；消息时间线（思考过程、工具调用/结果、用量、错误码）；停止本轮、重命名会话、断线自动重连；会话视图上方的会话记忆条（见 §7.1） |
| 团队工作区 | 团队详情：成员 / 任务 / 消息 / 事件 / 派单 / 画像 / 预算 面板；暂停、恢复、归档团队；查看尝试记录、收件箱隔离修复等 |
| 使命工作空间 | 使命列表与新建表单；选中使命的契约卡、洞察/进度、预算、周期事件、决策中心（批准/拒绝/暂缓）、独立审查发现处置 |
| 记忆工作空间 | 作用域选择/新建；导出/导入；条目搜索/新建/编辑/归档/删除；索引；自动提取与 AutoDream；权限（grants）；规则提案；旧记忆扫描导入；接管状态 |
| 演化工作空间 | Agent 成员列表（按使命）：查看当前绑定、派生成员（源/目标使命、行为倾向、记忆域、显式继承条目或手填条目 ID、备注；新派生成员默认 `suspended`）、启用 Agent、换绑配置（harness/模型/推理力度/权限/槽位/配置/工作区/原因）；改进提案：新建（层级 skill/workflow/plugin/system、标题、理由、提案 JSON）、状态/层级筛选、人工审批（批准/拒绝 + 备注，仅记录结果不自动应用） |
| 设置工作空间 | 7 个标签：执行器 / 槽位 / 模型画像 / 额度与预算 / 备份与恢复 / 关于与帮助 / 界面与 UI 包（见 §11） |
| UI 包中心 | 顶栏「UI 包」按钮或「设置 → 界面与 UI 包」内打开：导入 ZIP（选择 `.zip` 上传）、按本地目录绝对路径导入、导入后自动激活、激活/重载/删除、恢复默认界面、查看清单、打开宿主管理器（见 §10） |
| UI 包管理器（宿主） | 由 UI Host 提供（`Ctrl+Shift+U` 或宿主恢复条打开），用于导入/激活/重载/删除 UI 包与恢复默认界面 |

### 4.1 顶部工作空间条、通知与快捷键

- 顶部工作空间条提供「会话」「使命」「记忆」「演化」「设置」五个工作空间，点击即可切换（支持方向键/Home/End 在标签间移动）；原会话/团队视图仍属于「会话」工作空间（团队从左侧团队列表进入）。
- **通知铃铛**显示未读数量，点击打开通知中心：默认加载最近 50 条，可单条标记已读、「全部已读」或刷新；使命类通知（待你决策、预算耗尽/增额请求、使命完成、审查完成）可点「查看使命」直接跳到使命工作空间并选中对应使命。通知**仅在软件内**展示，未读角标约每 15 秒轮询一次；不发送邮件、Webhook，也没有系统托盘/桌面推送。
- 快捷键：
  - `Ctrl/Cmd+1` → 会话，`Ctrl/Cmd+2` → 使命，`Ctrl/Cmd+3` → 记忆，`Ctrl/Cmd+4` → 演化，`Ctrl/Cmd+5` → 设置；焦点在输入框/文本域/下拉/可编辑元素或已打开的对话框内时不触发。
  - `Ctrl/Cmd+K`：打开命令面板（快速跳转工作空间与常用操作，`Esc` 关闭）。
  - `?`（问号，非输入状态）：打开快捷键帮助。
  - `Ctrl+Shift+U`：在宿主/内置界面聚焦时打开 UI 包管理器（见 §10）。

### 4.2 首次上手向导

- 首次运行（服务端 `onboarding` 状态为 `first_run` 且尚未关闭）且界面就绪后会弹出向导浮层，**不阻塞主界面**；本次会话关闭后不再弹出：
  1. 「本机执行器扫描」：只读扫描本机执行器（不执行安装、不读取凭据），列出各执行器卡片与状态，可刷新；仅对「可一键安装」且尚未安装的执行器提供「一键安装」按钮——点击后还会弹出确认框，**确认后才会创建安装任务**并显示进度（可取消）；需手动安装的执行器只显示安装指引。
  2. 「起步配置（如实版）」：推荐只列真实端到端通过的执行器（目前没有，所以不推荐任何一家）；已安装但未验证的单独列出来，可以照常试。
- 向导**不会静默安装任何东西**；一键安装走真实 npm 安装，受网络与权限影响，失败会显示错误码、消息与提示。
- 可随时点右上角关闭或「完成并关闭」退出（会调用 `POST /api/v1/onboarding/dismiss`，之后不再自动弹出；接口失败不影响关闭）。

## 5. 配置执行器（harness）

执行器卡片同时给两条轴：**安装/配置**（服务端只读探测的事实，不读取凭据内容）和**验证**（这条代码路径有没有被真测过，证据在哪）。2026-12-20 时七家真实执行器验证轴全部「未验证」，所以界面上不会出现「就绪」或「推荐」——未验证不等于不能用，装好登录好就能直接试，界面会把警告写在运行之前。状态的唯一事实源是 `packages/contracts/src/capability-matrix.ts`，规矩见 `docs/VERIFICATION_GOVERNANCE.md`。所有执行器配置位于 `<数据目录>\harness\<harness>\`；**真实模型调用需要本机已安装并已登录对应 harness**。

| 执行器 | 安装 / 登录方式 | 说明与当前验证状态 |
| --- | --- | --- |
| `mock` | 内置，无需配置 | 模拟演练执行器，不调用真实模型。默认不在正式列表、不是任何功能的默认值、永不推荐；显式勾选后才能选，用量标「模拟数字」 |
| `cc-haha` | 本机已安装 `cc-haha`，且 `~/.claude/cc-haha` 下已有 provider 配置/登录（OAuth 文件） | NexusCore 调用时使用隔离配置目录 `CLAUDE_CONFIG_DIR=<数据目录>\harness\cc-haha\home`（不把会话写进日常 `~/.claude`）；真实调用依赖本机 Grok 官方 OAuth 与本地代理（默认 `http://127.0.0.1:7899`，可用 `NEXUSCORE_CC_HAHA_GROK_PROXY_URL` 覆盖）。历史记录：旧路径上跑过小额度 canary 与 M4 跨 harness 团队任务，原始证据没入库且路径已改，当前验证轴为未验证 |
| `codex` | 本机已安装 codex（全局 npm 包或 `codex.exe`/`codex.cmd` 在 PATH） | 登录态只读检查 `<codex_home>/auth.json`。NexusCore 会话使用受管 `CODEX_HOME=<数据目录>\harness\codex\home`：需在该目录下用官方命令登录一次（`CODEX_HOME=<数据目录>\harness\codex\home codex login`），不复制你的 `~/.codex` 凭据。历史记录：旧路径（用户 `~/.codex` 登录态）跑过真实团队任务链，当前受管目录路径未真测，验证轴为未验证；已知当前网络下 codex 启动新 app-server 时可能先等待 WebSocket 超时约 114s 再回落到 HTTPS |
| `dsh` | 通过「槽位」使用：安装中心一键安装（`@deepseek-ai/dsh`，需联网 npm）或手工写入 `<数据目录>\harness\dsh\slots.json` 槽位 | 仅夹具/模拟测试验证，真实调用未验证；只支持槽位，不支持全局安装 |
| `mcode` | 槽位 + 可选 `<数据目录>\harness\mcode\config.json`（`root` / `data_dir` / `omit_model_flag`）；安装中心支持一键安装 | 夹具验证，真实调用未验证；隔离数据目录 `MINIMAX_DATA_DIR=<数据目录>\harness\mcode\home` 代码已接入但未真实登录实测 |
| `claude-code` | 槽位 + 可选 `<数据目录>\harness\claude-code\config.json`（`exe`）；安装中心支持一键安装 | 本机未安装官方 `claude`；夹具验证，真实调用未验证。隔离目录 `CLAUDE_CONFIG_DIR=<数据目录>\harness\claude-code\home` |
| `hermes` | 手工配置 `<数据目录>\harness\hermes\config.json`（`root`、`home`、可选 `python`、`channel`=`gateway`/`chat`） | 只使用隔离的 `HERMES_HOME`，不继承 `~/.hermes`；夹具/源码核实，真实调用未验证 |
| `antigravity` | 手工安装 `agy`（默认 `%LOCALAPPDATA%\agy\bin\agy.exe`）；可选 `<数据目录>\harness\antigravity\config.json`（`exe`、`blocked`、`mode`） | 夹具验证，真实调用未验证；运行时隔离仍为 pending（未完成） |

补充：

- **安装中心 / 一键安装**：后端支持对 `dsh`、`mcode`、`claude-code`、`codex` 发起 npm 安装任务（`--ignore-scripts`，缓存位于 `<数据目录>\cache\npm`，默认要求磁盘剩余 ≥ 1.5GB，可用 `NEXUSCORE_INSTALL_MIN_FREE_BYTES` 调整）；`cc-haha`、`antigravity`、`hermes` 只提供手动安装指引。**真实 npm 联网安装仍待联网真测**；离线环境不会真实安装。
- **多槽位**：`dsh`/`mcode`/`claude-code`/`codex` 可在会话头部选择「槽位」；未指定时 `mcode`/`claude-code`/`codex` 依次取「显式 config → 第一个可用槽位 → 全局安装」，`dsh` 只认槽位。
- **审批**：codex 的审批请求当前没有交互界面，一律自动拒绝并给出警告（`NXC-HARNESS-APPROVAL_DENIED`）。
- 各执行器的模型目录与更细的探测规则见 README 与 `docs/contracts/API_v1.md`；具体字段以 `<数据目录>\harness\<harness>\config.json` 实际生效为准。

## 6. 建团队与使命

### 6.1 团队

1. 先至少有一个已创建的会话（作为父会话），并确保至少一家真实执行器能跑（已配置就行，不必等验证；未验证的会在选择器里标出来）。
2. 左侧「团队 → 新建团队」：填写团队名称、选择父会话、指定负责人（lead，含名称与执行器）与若干成员（名称 + 执行器），提交创建。
3. 团队工作区各面板（以实际界面为准）：
   - **成员**：添加/暂停/恢复/重置成员，修改模型/推理强度，打开成员会话；
   - **任务**：新建任务（标题、描述、验收标准、负责人、优先级、依赖、可写范围、最大尝试次数）、取消任务、查看尝试记录；
   - **消息**：私信/广播、投递计数、按成员查看收件箱（待投递/已投递/已隔离）并修复隔离文件；
   - **事件**：团队事件流；
   - **派单 / 画像 / 预算**：M4 能力画像、派单策略（默认 `balanced` 均衡；可选质量优先/预算优先/保留旗舰额度等）、任务重派、团队预算（默认硬上限 4 亿 token、软提醒 80%、未知用量每次预留 1,000 万 token）、隔离合并与回滚；
   - 团队可暂停、恢复、归档（归档后只读）。
4. 写入隔离默认优先 Git worktree，非 Git 目录退到隔离副本或写锁；合并/回滚在任务面板操作（回滚为文件级恢复，不回退 git 提交）。
5. 真实模型限制：团队成员跑真实 harness 的验证范围见 §12；`mock` 只能演练界面流程，跑通不代表真实执行器可用。

### 6.2 使命（持续思考模式）

1. 顶部工作空间条切到「使命」→ 新建使命：填写标题、目的、目标，选择唤醒模式（`interval` 定时 / `manual_only` 仅手动 / `agent_decides` 由 Agent 决定；`interval` 需填间隔秒数）、决策权限（严格监督/协作托管/自主运营/自由演化等预设，具体标签以界面为准）、行为倾向与资源策略（如 `lean`/`frontier` 等）。
2. 使命详情包含：状态与下次唤醒时间、契约卡、洞察/进度（周期数、任务统计、待决策数）、预算卡（已用/预留/可用/硬上限/未知估算/批准增额及来源标签；`frontier` 显示「无上限（极限探索）」）、周期与事件列表、**决策中心**与**独立审查**。
3. 可用操作随状态变化：`draft` → 启动；`ready`/`sleeping` → 唤醒；`running` → 暂停；`paused` → 恢复；非归档状态可「停止并归档」。
4. **决策中心 / 审批**：需要你决定的事项（含系统源码改动、凭据访问、预算增额等永远需审批的动作）会出现在使命详情里，可「批准」「拒绝」（可填条件）或「暂缓」；已处理项只读。审批只在软件内进行（通知中心 + 决策中心），**不发送邮件或 Webhook**。
5. **独立审查（Fresh-Eyes）**：使命可产生审查运行与发现（findings）；对每条发现选择处置（采纳/试行/暂缓/拒绝/交由用户决策等）并可「处置并沉淀到记忆」。
6. 使命运行消耗计入使命预算；使命主控没有默认执行器：没用环境变量 `NEXUSCORE_CT_LEAD_HARNESS` 指定时，使命页会明确显示「未配置执行器」，周期不会自己跑。**多周期真实模型执行尚未真测**；想先熟悉流程可以显式指定 `mock` 演练，输出和用量都会标模拟。
7. 使命结束/归档后会保留成员身份与经验库；派生/继承须显式选择可继承条目（只复制到新成员自身作用域，不复制权限、私有历史与凭据，新成员默认 `suspended`，须显式启用；D-046 ②）。当前版本该能力通过 REST API 使用（`POST /api/v1/agents/:agentId/derive` 与 `POST /api/v1/agents/:agentId/activate`，见 `docs/contracts/API_v1.md` 的 CT6 追加节）；改进提案（四层，仅记录人工审批、不自动应用）同样只有 REST API（`/api/v1/improvement-proposals`）。使命洞察（`GET /api/v1/missions/:id/insights`）已显示在使命工作空间的洞察/进度卡中。

## 7. 记忆（NexusMemory 统一记忆）

NexusCore 托管的会话共用一套长期记忆服务（NexusMemory）：

- **四类记忆**：`user`（用户偏好）、`feedback`（反馈/纠正）、`project`（项目知识）、`reference`（参考资料）；**五类作用域**：user / project / team / agent / mission。默认有一个用户作用域 `scope_user_default`，使命/团队/Agent 会自动获得各自作用域。
- **唯一权威源**：`<数据目录>\memory\memory.sqlite3`；同时生成可重建的 Markdown 视图 `memory/views/<scope_id>/MEMORY.md` 与 `memory/topics/<entry_id>.md`（仅供人读，不反向作为事实源）。
- **安全**：写入做敏感信息筛查、幂等键去重、版本（revision）CAS 校验；遗忘为墓碑式，防止被旧版本复活。

### 7.1 会话记忆工具条：四个模式、记住、忘记、删除

选中一个会话后，会话视图上方显示记忆工具条。这几个开关由服务端强制，不只是界面上换个标签：每次记忆工具调用都会现查当前会话设置，所以你刚关掉记忆，已经在跑的会话下一回调用就会被拒。

| 模式 | 服务端实际做什么 |
| --- | --- |
| 默认（`default`） | 注入记忆索引，给全部记忆工具，回合后可自动提取 |
| 本次不读取（`no_read`） | **不生成也不注入索引**，不给 `index`/`search`/`read` 检索工具，服务端拒绝读取调用。写入还开着，但模型看不见条目，所以也不许它盲删（遗忘被拒） |
| 本次不生成（`read_only`） | 还能读记忆，但不给写入工具、回合后不提取，服务端拒绝 `upsert`/`propose_rule`/`forget` |
| 完全无记忆（`disabled`） | 读取、写入、自动提取全部关闭 |

旧版本把 `read_only` 标成了「本次不读取」，可它其实照样注入索引。这一轮补了真正的 `no_read`，并用 canary 测试证明「不读取」和「完全无记忆」会话交给模型的上下文里查不到那条记忆。

工具条上还有几个独立开关和入口：

- **关自动提取**（`extract_enabled`）只关回合后的自动提取，手动记住和模型写入不受影响。提取入队时会同时看模式和这个开关；任务入队后你才关掉记忆，执行前还会复查一次，把任务跳过并抹掉里面存的对话原文。
- **私有会话**：私有会话、以及所有记忆模式不是「默认」的会话，默认不进备份。备份时只有你显式勾选「连私有 / 关了记忆的会话也包含」才会带上，清单里只记跳过了几个，不写私有会话的标题。
- **记住…**：填标题和内容，可选作用域与类型，不选时服务端按会话的使命绑定推断，来源引用也由服务端写。当前模式不允许写入时会直接拒绝。
- **忘记…**：跨作用域搜条目，逐条选归档或真删。这是你本人在桌面端的操作，任何模式下都允许；模型走工具通道该被拒的还是会被拒。
- **删除会话**：先出预览，列清会连带清掉多少回合、事件、记忆来源引用、带原文的后台任务、会话凭据和作用域授权，以及删完还会留下什么（只含 ID 与动作的访问审计、旧备份、执行器自己的原生历史）。默认只摘掉派生记忆的来源引用，勾上那一格才连条目一起删。被团队、使命、活跃 Agent 绑定或审查运行引用的会话、还有回合在跑的会话，现在删不了，预览会说清原因。

### 7.2 记忆工作空间

顶部切到「记忆」后（标签页名称以实际界面为准）：

- **作用域**：选择/新建作用域（授权默认「需授权」）。
- **条目**：搜索、查看正文/修订/标签/来源、新建、编辑（带版本校验）、归档、删除（遗忘）；支持**导出 JSON**（浏览器下载）与**导入**（粘贴导出 JSON 或 `{entries:[...]}`；只保留可写字段、自动改为当前作用域、保留幂等键；上限以界面校验为准，超 500 条会拒绝）。
- **索引**：查看当前作用域的常驻索引内容、token 估算、是否截断与条目数。
- **自动提取 / AutoDream**：回合后自动记忆提取与周期整理 **默认开启**（D-044），按价值触发、不设额外单次/每日限额，其模型调用计入所属使命/团队预算（普通会话只记用量，不扣使命预算）；可在此开关、调整阈值、手动「手跑整理」，查看任务与整理记录，并对整理记录执行「取消」或「回滚」。
- **权限**：查看并新增作用域授权（主体类型 owner/session/agent/team/mission 与读/写/遗忘权限）。
- **规则提案**：查看并批准/拒绝由记忆流程提出的规则候选。
- **旧记忆扫描导入**：输入本机路径（每行一个）只读扫描旧记忆文件，列出候选并跳过项；**需你逐项确认后**才会导入为记忆，不自动导入、不修改/删除源文件（D-041）。
- **接管状态**：如实展示各 harness 的记忆接管矩阵（哪些已注入/关闭原生记忆并经隔离 canary 实测，哪些仅代码接入或 pending）。当前真实小额度 canary 仅覆盖 `cc-haha` 与 `codex`（标记为 limited）；`claude-code`/`mcode` 隔离代码已接入未真测；`dsh`/`hermes` 经各自配置 home；`antigravity` 隔离仍 pending；**MCP / CLI 工具桥尚未接入**（目前只有 HTTP 工具桥，模型不能直接调用 `nexus_memory.*` 工具）。以 `docs/NEXUSMEMORY_NM0_CAPABILITY_MATRIX.md` 为准。

## 8. 备份与恢复

备份中心把各执行器的设置、提示词、技能、记忆、插件、（可选）密钥与（可选）会话打包为 `.nxcbackup` 归档（魔数 `NXCB`），用于换机或回滚。

### 8.1 界面入口与归档位置

- 默认界面已提供「设置 → 备份与恢复」：点击顶部工作空间条的「设置」（或按 `Ctrl/Cmd+5`）后选择「备份与恢复」标签，可保存/删除预设、新建备份、查看任务进度与备份列表、预览并确认恢复、导出下载、删除、按路径导入（操作说明与注意事项见 §11.5）。
- 若需要在脚本中操作或界面不可用，可按 §8.3 通过本地 API 使用，或按 §8.4 手动备份数据目录。
- 归档文件位于 `<数据目录>\backups\<id>.nxcbackup`，同目录 `<id>.meta.json` 为摘要元数据。

### 8.2 预设与限制

| 预设 | 内容 | 说明 |
| --- | --- | --- |
| `settings` | 设置 + 提示词 | 不含密钥，不加密 |
| `standard` | 设置 + 提示词 + 技能 + 记忆 | 不含密钥 |
| `full` | 含插件与密钥 | **必须提供不少于 8 个字符的口令**，整包加密 |
| `custom` | 自选类别（`custom_categories`） | 若包含密钥类别同样需要口令 |
| 我的预设 | 用户自定义组合（最多 20 个） | 内置三条不可删除 |

已知限制：`dsh` 插件只给出 `plugins_to_reinstall` 清单，不自动联网重装；不写回外部真实配置；`payload/secrets/**` 只备份不恢复；恢复会写回 `harness/<h>/slots.json`，其中的绝对路径（如 `dsh_home`）跨机后可能仍指向源机，建议新机先重建槽位或核对恢复预览里的警告；导出只返回文件字节，不暴露服务器绝对路径。

### 8.3 通过本地 API 使用（需要本地 token）

token 位于 `<数据目录>\runtime\server.json` 的 `token` 字段；运行时端口同文件内 `port`。以下请求均带 `Authorization: Bearer <token>`：

| 操作 | 方法与路径 |
| --- | --- |
| 列出/创建备份 | `GET /api/v1/backups`；`POST /api/v1/backups`（体：`{scope, preset, custom_categories?, user_preset_id?, include_sessions?, password?}`） |
| 查看/删除 | `GET /api/v1/backups/:id`；`DELETE /api/v1/backups/:id` |
| 导出下载 | `GET /api/v1/backups/:id/export` |
| 从服务器可读路径导入 | `POST /api/v1/backups/import`（体：`{path}`） |
| 恢复预览 / 恢复 | `POST /api/v1/backups/:id/restore/preview`（体：`{password?}`）；`POST /api/v1/backups/:id/restore`（体：`{password?, confirm:true}`） |
| 任务查询 | `GET /api/v1/backup/jobs`、`GET /api/v1/backup/jobs/:id` |
| 预设 | `GET/POST /api/v1/backup/presets`、`DELETE /api/v1/backup/presets/:id` |

恢复必须显式 `confirm: true`；恢复前系统会自动生成一份 `auto: "pre_restore"` 的预先备份，出问题可回滚。口令只走请求体，不进 URL/日志/响应。任务进度通过 WebSocket `backup.job` 广播。

### 8.4 手动备份数据目录（推荐换机方式）

退出 NexusCore 后直接复制整个 `%USERPROFILE%\.nexuscore`（含 `nexuscore.db`、`memory/`、`harness/`、`backups/`、`runtime/`）；恢复时退出应用后覆盖回同一位置。跨机时注意槽位里的绝对路径，按需重新配置槽位。

## 9. 常见问题与故障排查

### 9.1 界面显示「未连接到本地服务」/ API 返回 502 `NXC-CLIENT-LOCAL_SERVICE_UNAVAILABLE`

- 含义：本地同源网关暂时读不到 `<数据目录>\runtime\server.json`（文件不存在、内容损坏，或运行时尚未启动/已退出）。界面每 2 秒自动重试，也可点「立即重试」。
- 检查顺序：
  1. 数据目录下是否生成了 `runtime\server.json` 与 `runtime\gateway.json`（确认 `%USERPROFILE%\.nexuscore` 是否被 `NEXUSCORE_DATA_DIR` 改到别处）；
  2. 安装目录是否完整：`resources\node\node.exe`、`resources\app\gateway\server.mjs`、`resources\app\runtime\dist\main.js`、`resources\app\runtime\node_modules\fastify\fastify.js`、`resources\app\renderer\host.html`；
  3. 是否有残留进程占用数据目录或被杀毒软件拦截；关闭所有 NexusCore 窗口后重试；
  4. 仍失败时可手动在命令行启动网关观察输出（见 §9.5）。

### 9.2 端口占用

- 打包后的壳默认让网关与运行时都使用**系统分配的端口**（`NEXUSCORE_GATEWAY_PORT=0`、`NEXUSCORE_PORT=0`），一般不会冲突；实际端口分别记录在 `runtime\gateway.json`（网关）与 `runtime\server.json`（运行时）。
- 如果你手工设置了 `NEXUSCORE_PORT`（开发模式 `pnpm dev` 默认 `43110`）或 `NEXUSCORE_GATEWAY_PORT` 且被占用：对应进程会打印原因并以非 0 退出，界面会表现为连不上。清除这两个环境变量后重启，或换一个空闲端口。
- 非回环绑定（`NEXUSCORE_HOST` 设为非 `127.0.0.1`）必须同时显式设置 `NEXUSCORE_AUTH_TOKEN`，否则运行时拒绝启动。

### 9.3 WebView2 相关

- 若窗口空白/启动即退出并提示 WebView2，请安装/修复 Microsoft Edge WebView2 Runtime（Windows 11 及已更新的 Windows 10 通常已内置）。安装包不捆绑 WebView2 安装器。

### 9.4 受保护路径

- 不要把安装目录、数据目录或会话工作目录设在受保护/不可写位置（如 `C:\Windows`、`C:\Program Files` 下未授权的目录、只读网络盘）。默认安装到 `%LOCALAPPDATA%\NexusCore`、数据在 `%USERPROFILE%\.nexuscore`，均为当前用户可写。工作目录不可写会导致命令执行/文件修改失败。

### 9.5 日志与诊断信息位置

- 当前 0.1.0 版本的网关与运行时把输出写到标准输出/标准错误，**不会自动在数据目录创建 `logs/` 目录**。若你使用的版本/构建在 `<数据目录>\logs\` 下生成日志文件，请优先查看该目录（以实际为准）。
- 可直接查看的诊断文件：`<数据目录>\runtime\gateway.json`、`<数据目录>\runtime\server.json`、`<数据目录>\nexuscore.db`（SQLite）。
- 需要详细日志时，在 cmd/PowerShell 手动运行（先退出所有 NexusCore 窗口）：
  ```powershell
  $env:NEXUSCORE_DATA_DIR = "$env:USERPROFILE\.nexuscore"
  $env:NEXUSCORE_RENDERER_DIR = "<安装目录>\resources\app\renderer"
  $env:NEXUSCORE_RUNTIME_DIR = "<安装目录>\resources\app\runtime"
  $env:NEXUSCORE_RUNTIME_ENTRY = "<安装目录>\resources\app\runtime\dist\main.js"
  $env:NEXUSCORE_NODE_EXE = "<安装目录>\resources\node\node.exe"
  $env:NEXUSCORE_LOG = "1"          # 打开运行时请求日志
  & "<安装目录>\resources\node\node.exe" "<安装目录>\resources\app\gateway\server.mjs"
  ```
  网关会在当前控制台打印 `nexuscore gateway listening on http://127.0.0.1:<端口>`，并转发运行时输出（`[runtime] ...`）；按 `Ctrl+C` 结束（会一并结束它启动的运行时）。

### 9.6 环境变量

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `NEXUSCORE_DATA_DIR` | `%USERPROFILE%\.nexuscore` | 数据目录（数据库、`runtime/`、`harness/`、`memory/`、`backups/`、`teams/`、`cache/`） |
| `NEXUSCORE_PORT` | 壳内为 `0`（系统分配）；独立运行时 `43110` | 运行时监听端口 |
| `NEXUSCORE_HOST` | `127.0.0.1` | 监听地址；非回环必须显式设置 `NEXUSCORE_AUTH_TOKEN` |
| `NEXUSCORE_AUTH_TOKEN` | 每次启动随机生成并写入 `runtime\server.json` | 固定 API token |
| `NEXUSCORE_LOG` | 关 | 设为 `1` 打印请求日志 |
| `NEXUSCORE_GATEWAY_PORT` | `0` | 网关端口 |
| `NEXUSCORE_GATEWAY_ENTRY` | 自动探测 | 壳查找网关入口的覆盖路径 |
| `NEXUSCORE_REMOTE_URL` / `NEXUSCORE_REMOTE_TOKEN` / `NEXUSCORE_REMOTE_INSECURE` | 无 | 远程已禁用：设了任一个都会让网关拒绝启动，见 §2.6 |
| `NEXUSCORE_RENDERER_DIR` / `NEXUSCORE_RUNTIME_DIR` / `NEXUSCORE_RUNTIME_ENTRY` / `NEXUSCORE_NODE_EXE` | 自动探测 | 资源与 Node 路径覆盖（Linux 启动脚本会显式设置） |
| `NEXUSCORE_CC_HAHA_GROK_PROXY_URL` | `http://127.0.0.1:7899` | cc-haha 使用的本地代理地址 |
| `NEXUSCORE_CT_LEAD_HARNESS` | 无（未配置就不跑） | 使命周期 lead 使用的执行器；显式填 `mock` 是模拟演练 |
| `NEXUSCORE_MEMORY_HARNESS` | 无（未配置就不跑） | 记忆自动化（自动提取/AutoDream）使用的执行器 |
| `NEXUSCORE_INSTALL_MIN_FREE_BYTES` | `1.5GB` | 一键安装要求的最小磁盘剩余空间 |

## 10. UI 包（可替换界面）

NexusCore 的窗口界面由 UI Host（`host.html`）与 UI 包（UI Pack）组成；默认界面就是内置包 `nexus-default`。UI 包是完整的前端应用，可替换整套布局/导航/视觉，支持启动动画与动态加载，不只是换主题。

- **打开 UI 包中心与管理器**：
  - 默认界面顶栏的 **「UI 包」按钮**，或「设置 → 界面与 UI 包 → UI 包中心」：可直接选择 `.zip` 上传导入、按本地目录绝对路径导入（导入后自动尝试激活，约 1.5 秒内热切换）、归档/激活/重载/删除/恢复默认、查看清单，并可点「打开宿主管理器」；
  - 在窗口内按 `Ctrl+Shift+U`（内置界面聚焦时有效；外部 UI 包聚焦时请在包内调用 `NexusUI.openManager()`）；
  - 启动时若当前包异常，Host 会显示恢复条，可点击「打开 UI 管理器」或「恢复默认界面」；
  - 开发模式可访问 `host.html?manager=1` 或 `host.html#manager`。
- **Windows ZIP 兼容**：资源管理器「压缩为 ZIP」或 PowerShell `Compress-Archive` 生成的 ZIP 条目名可能用 `\` 分隔，服务端读取时会先规范化为 `/` 再校验路径安全（`..`、绝对路径、盘符、NUL 仍拒绝）；`nexus-ui-pack.json` 清单中的路径仍必须使用 `/`。
- **管理器功能**：列出内置包与已安装包（名称/版本/来源/大小/激活标记/错误信息）；导入 ZIP（选择 `.zip` 文件）；按本机目录绝对路径导入；激活；重载；删除（内置包不可删除）；查看清单 JSON；恢复默认界面（激活 `nexus-default`）。
- **热切换**：激活/重载/导入后约 1.5 秒内自动切换，无需重启应用；导入失败会显示错误（如 `NXC-UI_PACK-INVALID`），不影响当前运行的包。
- **安全边界**：外部 UI 包运行在沙箱 iframe 中，不能接触宿主 DOM、本地 token、宿主存储或包目录以外的文件；只能通过宿主桥访问 `/api/v1/**` 与包级存储。
- **示例与制作**：示例包位于仓库 `examples/ui-packs/hello-pack/`；完整格式、SDK（`window.NexusUI`）、消息协议、热重载与发布清单见 `docs/UI_PACK_SPEC.md`。
- **面向外部作者/云端 Agent 的制作资料**：没有源码的制作者请直接看完全自包含手册 `docs/UI_PACK_CLOUD_AGENT_HANDBOOK.md`（含 REST API 速查与完整示例）；配套云端制作包（含 `hello-pack/` 示例源码、手册、规范原文与可直接粘贴的任务提示模板）位于仓库/发布目录 `dist-docs/ui-pack-cloud-bundle/`（压缩包 `dist-docs/UI_PACK_cloud_agent_bundle_v1.0.zip`）。

## 11. 设置工作空间

点击顶部工作空间条的「设置」（或按 `Ctrl/Cmd+5`）进入。设置工作空间包含 7 个标签页，每次只挂载当前标签页，各页独立加载/报错/刷新（界面细节以实际界面为准）：

### 11.1 执行器

- 展示本机执行器卡片（已安装/版本/可用性/登录态/探测来源/是否可一键安装/手动安装提示/槽位/推荐等），可查看各执行器模型列表，选择版本后创建安装任务。
- **一键安装**：点击安装按钮后会先弹出确认框，**确认后才会创建任务，不静默安装**；任务进度约每 1.5 秒轮询直到结束，可取消，失败时显示错误码、消息与提示。
- 真实 npm 安装受网络与权限影响（缓存位于 `<数据目录>\cache\npm`，默认要求磁盘剩余 ≥ 1.5GB，可用 `NEXUSCORE_INSTALL_MIN_FREE_BYTES` 调整），离线环境不会真实安装。首次启动的「首次上手向导」使用同一套扫描与安装能力（见 §4.2）。

### 11.2 槽位

- 列出槽位（执行器/ID/版本/标签/状态/大小/安装时间/来源），可删除槽位。
- 删除槽位有**两次确认**：第一次确认删除，第二次询问「同时清除槽位文件？」——确认 = 同时清除槽位文件（`purge: true`），取消 = 仅移除登记（`purge: false`）。
- `dsh` 只支持槽位模式（不支持全局安装）；不同版本槽位彼此隔离，0.1.x 等只读成员限制以界面说明与 `docs/DSH_VERSION_MATRIX.md` 为准。

### 11.3 模型画像

- 查看/新建/编辑/重置模型能力画像：标签、评分（1..5）、强项/弱项/最适合场景、备注、旗舰标记等；编辑只提交发生变更的字段，重置会重置该画像。供团队派单（见 §6.1）与模型选择参考。

### 11.4 额度与预算

- 团队预算：查看/修改硬上限、软提醒、未知用量预留、成员预算（`member_caps`），并查看预留记录。
- 使命预算：展示当前周期本地台账（已用/预留/未知估算/硬上限/可用/批准增额/周期等）；`frontier`（极限探索）显示无上限。
- **设计边界（D-046 ③）**：额度来自本地台账/手填配置 + 本机只读探测；**不访问任何供应商额度接口，不读取任何凭据**，因此供应商真实余额不可见属预期行为。

### 11.5 备份与恢复

- **备份预设**：内置 3 个（`settings` 设置 + 提示词、`standard` 设置 + 提示词 + 技能 + 记忆、`full` 含插件与密钥且强制口令）与「我的预设」（最多 20 个；可另存为我的预设/删除，内置三条不可删除）。
- **新建备份**：选择备份范围（全量或指定执行器）、预设（或自定义类别，8 类中文标签）、是否包含会话记录（默认关闭）、可选口令（两次输入需一致，附强度提示；含密钥类别强制口令）。提交后由后台任务执行，界面约每 1.5 秒刷新进度，完成后刷新列表与摘要。
- **备份列表与操作**：显示时间/范围/预设/大小/含密钥/含会话/导入标记；支持**预览恢复**（展示条目数/大小/分类/会话摘要/警告/不恢复的密钥/需重装的插件）→ **确认恢复**（必须确认，可填口令；恢复前系统会自动生成 `pre_restore` 预先备份）、**导出下载**、**删除**（需确认）、**按本机可读路径导入**，以及备份/恢复任务列表。
- **重要风险**：口令只存在于你的输入中，NexusCore 不保存口令，也不提供找回或后门密钥——**忘记密码将永久无法恢复该加密归档**，请妥善保管口令与归档文件。
- 与 §8 一致的限制：`secrets`（密钥）只备份不恢复；`dsh` 插件只给出重装清单、不自动联网重装；不写回外部真实配置；跨机恢复槽位绝对路径需核对。

### 11.6 关于与帮助

- 版本信息（0.1.0）、数据目录说明、能力矩阵与已知限制摘要、快捷键说明（`Ctrl/Cmd+1..5` 切换工作空间、`Ctrl+K` 命令面板、`?` 快捷键帮助；焦点在输入框/文本域/下拉/可编辑元素内时不触发）。
- **本地性能自测**：点击「运行本地性能自测（30 次）」连续 30 次纯本地逻辑计时，展示 P50/P95/Max/Mean 以及是否满足 P95 < 150ms；仅作前端自测参考，不代表完整界面或真实设备上的性能数据（M5 验收实测见 `docs/VERIFICATION_M5.md`）。

### 11.7 界面与 UI 包

- **外观**：强调色（多色可选）、显示密度（舒适/紧凑）、减少动效开关、主题模式（跟随系统/浅色/深色循环，可点「切换主题」）；修改即时生效并保存在当前浏览器/WebView 的本地存储，不跨设备同步、不写入服务端数据库。
- **UI 包中心**：导入 ZIP、按本地目录绝对路径导入、激活/重载/删除/恢复默认、查看清单、打开宿主管理器（详见 §10）。
- **快捷键**：界面内快捷键速查表。
- **系统信息**：当前连接状态、版本与数据目录等只读信息。

> 如实说明：设置工作空间的 7 个标签与关于面板已在真实浏览器中验证渲染（M5/CT5 冒烟 49 PASS / 0 FAIL 与 2026-12-20 新 UI 功能 QA 30 PASS + 28 PASS，见 `docs/VERIFICATION_CT5.md` 与 `docs/VERIFICATION_UI_REDESIGN.md`），但备份/恢复/安装/槽位/画像/额度等写操作未在浏览器冒烟中实际点击（后端由既有测试覆盖，前端由纯逻辑单测覆盖）；首次向导未在真实浏览器逐屏点击。详见 §12 与 `docs/VERIFICATION_M5.md`。

## 12. 已知限制（如实）

- **未签名**：Windows 安装包/可执行文件（以及 Linux 包）均无代码签名，首次运行可能出现 SmartScreen 提示。
- **无自动更新**：升级需手动下载新安装器覆盖安装或解压新便携包；没有更新服务器、签名校验或增量更新通道。
- **Linux 包本机未产出**：开发机固件虚拟化被禁用、WSL 未安装（`wsl --status` 退出码 50）、无 Docker/Hyper-V，Linux `.deb`/AppImage 仅交付可复现脚本（`scripts/package/build-linux.sh`）与 GitHub Actions 工作流（`.github/workflows/build-linux.yml`），**未在开发机本机构建，CI 也未实跑**。
- **真实 harness 当前全部未验证**：2026-12-20 A1 口径下，七家真实执行器验证轴都是「未验证」。`codex`（2026-12-18）和 `cc-haha`（2026-12-19）在旧代码路径上有真实运行记录，但原始证据没入库、之后隔离目录等路径又改过，所以只算历史；其余五家只有假进程夹具回归。未验证的执行器可以直接试，界面会先把警告摆出来。真实 npm 一键安装仍未经联网真测；真实 harness 未随安装包分发。
- **真实模型多周期执行未跑**：使命主控没有默认执行器，没配置就不跑；CT4/CT5/CT6 的自动化验收与浏览器冒烟使用 `mock`/脚本化数据，真实模型长期演化与多周期端到端未验证。
- **界面缺口**：侧栏搜索筛选为本机列表过滤与置顶（保存在浏览器本地存储），不是后端全文搜索；会话归档、项目模板、可复用团队模板未实现；派生/启用/换绑与改进提案已可在「演化」工作空间操作（审批仅记录），远程模式已禁用，旧配置会让启动明确报错（见 §2.6）；首次上手向导未在真实浏览器逐屏点击，设置页的安装/备份等写操作未在浏览器逐项点击。
- **通知仅软件内**：仅通知中心 + 未读角标 + 决策中心（未读角标约每 15 秒轮询），无邮件、Webhook、远程审批或系统托盘/桌面推送。
- **MCP / CLI 进程桥未接入**：模型不能直接调用 `nexus_memory.*` 工具；记忆自动化通过提示词 + JSON 文本协议完成。
- **远程已禁用**：单个静态全权令牌的远程访问在 C1 中被移除，运行时拒绝非回环绑定，旧 `remote.json`/远程环境变量会让启动报错。设备配对、每设备凭据、撤销和权限分级还没做，做完之前不要把 NexusCore 暴露到局域网或公网（见 §2.6）。
- **提案审批仅记录**：改进提案（skill/workflow/plugin/system）与记忆规则提案的批准只更新状态，不自动应用、不替换运行时、不修改文件或扩大权限（D-035）。
- **单实例**：运行时层已实现数据目录锁（C1，`<数据目录>/runtime/instance.lock`），同一数据目录第二个运行时会被直接拒绝并说清是谁占着，不会再有双写者；桌面壳还没做单实例插件，重复双击不会自动唤起已有窗口，第二个实例会在启动时报错。
- **数据与备份限制**：SQLite 单机存储；备份口令忘记后无法恢复加密归档；备份不恢复 `secrets` 类别、不自动重装 dsh 插件、跨机恢复槽位绝对路径需核对；额度面板不访问供应商接口，真实余额不可见。
- **antigravity 运行时隔离仍为 pending**；旧记忆导入的「AI 整理归类」目前仅提供启发式建议，需用户确认后导入。
