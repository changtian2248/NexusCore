# M6 验收记录 · 打包与交付（Tauri 2 壳 / 本地同源网关 / Windows 安装器 / Linux 脚本+CI / 文档）

> 日期：2026-12-20 · 依据：ROADMAP M6、D-015（TS 全栈 + Tauri 2 壳）、D-034（桌面端只是客户端，本地/远程 Runtime）、D-046 ④（本机补齐 WSL/Docker 构建 Linux 包；若虚拟化/重启限制无法完成则如实记录并改交脚本 + CI；Windows 安装包未签名）。
> 实现：`M6-BE-01`（网关 + Tauri 壳 + 图标 + 离线构建验证）、`M6-BE-02`（打包脚本/NSIS/Linux 脚本+CI/许可清单/中文手册/打包文档）、`CT6-BE-04`（远程模式与远程部署资产，归 CT6 验收，见 `VERIFICATION_CT6.md`）、`FINAL-DOC-01`（README/API/手册/M6_PACKAGING 收尾）。

## 1. 交付物

### 1.1 Tauri 2 桌面壳（`apps/desktop/src-tauri/`）

- `Cargo.toml`（`nexuscore-desktop` 0.1.0，`license = "GPL-3.0-only"`；`tauri = "=2.11.1"`、`tauri-build = "=2.6.1"`、`serde`、`serde_json`；无其它依赖）、`Cargo.lock`（423 包，版本固定，支持离线复现）、`build.rs`、`tauri.conf.json`（productName `NexusCore`、identifier `com.nexuscore.desktop`、`frontendDist: "../renderer/dist"`、窗口由代码创建）、`capabilities/default.json`、`icons/`（`icon.ico` 16/32/48/256 + PNG）、`src/main.rs`。
- 启动逻辑：定位资源根（`resource_dir` / exe 目录及其 `resources` 子目录，或环境变量覆盖）→ 定位 `node.exe`（`<resources>/node/node.exe` → `NEXUSCORE_NODE_EXE` → `node`）→ `CREATE_NO_WINDOW` 启动网关（`cwd=<resources>/app`，注入 `NEXUSCORE_DATA_DIR/RENDERER_DIR/RUNTIME_DIR/RUNTIME_ENTRY/NODE_EXE/GATEWAY_PORT=0/PORT=0`）→ 轮询 `<dataDir>/runtime/gateway.json`（150ms，最多约 25s，校验 `pid == 子进程 pid`，子进程提前退出即失败退出）→ 创建主窗口加载 `<gateway url>/host.html`（标题「NexusCore · 枢核工作台」，1280×820，最小 960×640）→ `RunEvent::Exit/ExitRequested` 用 `AtomicBool` 保证仅清理一次（终止网关子进程树）。
- **WebView2 数据目录**：主窗口构建时调用 `WebviewWindowBuilder::data_directory(<dataDir>/webview)`（默认 `%USERPROFILE%\.nexuscore\webview`）；启动前 `fs::create_dir_all` 失败则打印错误、清理网关并非零退出。运行时不写 `%LOCALAPPDATA%\com.NexusCore.desktop`（旧版本生成的该缓存目录在卸载时由安装器清理）。
- 远程模式（CT6-BE-04）：存在 `<dataDir>/remote.json` 时读取并校验（非法报错非零退出），不传本地 runtime 环境变量而传 `NEXUSCORE_REMOTE_URL/TOKEN`（`insecure` 时 `NEXUSCORE_REMOTE_INSECURE=1`）；无 `remote.json` 时本地模式不变。

### 1.2 本地同源网关（`apps/desktop/gateway/server.mjs`）

- 零依赖 ESM（仅 `node:*`）。静态托管 `host.html`、`index.html`、`assets/*`（`/`→302 `/host.html`、MIME/缓存头、`nosniff`、`no-referrer`、HEAD 无 body、防 `..`/空字节/反斜杠/越界符号链接、非 GET/HEAD 405、其它路径 404）；`/api/*` 流式代理并现读 `runtime/server.json` 覆盖 `Authorization: Bearer <token>` 与 `Host`，不可用返回 502 `NXC-CLIENT-LOCAL_SERVICE_UNAVAILABLE` 信封；（`/ws` 原始隧道保留 `after_seq`、清除客户端 token 只补一份 runtime token）；原子写 `runtime/gateway.json`；托管 runtime 子进程（移除 `NEXUSCORE_AUTH_TOKEN`、端口默认 `"0"`、Windows 只按自有 PID `taskkill /T /F`、`close()` 幂等）；**远程模式**（`NEXUSCORE_REMOTE_URL/TOKEN/INSECURE` 或 `<dataDir>/remote.json`，不启动本地 runtime，`gateway.json` 含 `mode`/`remote_url` 不含 token，支持 `http`/`https`/`ws`/`wss`）。
- 测试 `apps/desktop/gateway/gateway.test.mjs`：**13 条全过**（本地 8 条：gateway.json/静态/`/` 跳转/路径穿越/API 代理注入 Bearer/502/WS 隧道/子进程托管与不向 runtime 传 `NEXUSCORE_AUTH_TOKEN`/HEAD/405/真实 renderer dist；远程 5 条：远程 HTTP 注入与不 spawn 且不泄 token、不可达 502+WS 销毁、远程 WS token/after_seq、remote.json 读取/非法报错/forceLocal、选项校验/insecure 来源）。修复记录：测试 6 曾有启动时序竞态（假 runtime 顶层写 `child-env.json` 后、`listen` 回调写 `server.json` 前测试就发请求，全套运行偶发 502），已改为轮询等待 `server.json` 就绪，未削弱语义，修复后连续 3 次全绿。

### 1.3 打包脚本与 Windows 产物

- `scripts/package/build-windows.ps1`（参数：`-Configuration Release`、`-SkipBuild`、`-SkipInstaller`、`-SkipPortable`、`-NodeExe`、`-Makensis`、`-OutputDir`；纯 ASCII 源码避免 PS 5.1 编码问题；依次执行 pnpm 三包 build、`cargo build --release --offline --target-dir .dispatch/cargo-target`、`pnpm --filter @nexuscore/server deploy --prod --config.node-linker=hoisted <staging>/resources/app/runtime`、复制 gateway/renderer/node.exe/exe/文档、调用 `makensis`、`Compress-Archive`、写 `build-info.txt`（UTC 时间、版本、未签名声明、SHA256）；每步失败明确报错退出 1）。
- `packaging/windows/nexuscore.nsi`（NSIS 3.13，`Unicode true`，MUI2 简体中文 + **现代品牌界面**：`assets/installer.ico`、`assets/welcome.bmp`（164×314）、`assets/header.bmp`（150×57）、`assets/unwelcome.bmp`，由 `packaging/windows/generate-branding.ps1` 生成；`RequestExecutionLevel user`，默认 `$LOCALAPPDATA\NexusCore`；开始菜单**顶层** `NexusCore.lnk` + 文件夹内卸载入口；桌面快捷方式读取真实 `User Shell Folders\Desktop` 路径（兼容 OneDrive 重定向）并回退 `$DESKTOP`/`$PROFILE\Desktop`；`SHChangeNotify` 刷新外壳；卸载项含 `EstimatedSize`/`URLInfoAbout`；完成页提供「立即运行」与项目主页链接；卸载清理安装目录/快捷方式/注册表/WebView2 旧缓存 `%LOCALAPPDATA%\com.NexusCore.desktop`，个人数据目录 `%USERPROFILE%\.nexuscore` 交互卸载弹窗询问（默认“是”=删除），静默 `/S` 默认保留，`/S /PURGEDATA` 彻底删除；支持 `/S`、`/S /D=<目录>`）。
- **最终实跑结果（2026-12-20 UI 重做后重建，`.dispatch/verify/M6-FINAL5-package.txt` + `dist-package/build-info.txt`）**：
  - `built_at_utc: 2026-12-20T06:21:27Z`，version `0.1.0`，platform `win-x64`，`signed: false`，`skip_build: false`，`skip_installer: false`，`skip_portable: false`，构建完成 exit 0；
  - Tauri 离线 cargo release 构建：exit 0、**0 警告**（全新 target 4m33s）；
  - `NexusCore.exe`（staging，由 `nexuscore-desktop.exe` 改名）：**8,841,728 字节**，SHA256 `3c96e5182472fb5cf5269d8d720984b4cb6cdb22e05c0f701173897b5c0d2a3c`；
  - `dist-package/NexusCore-Setup-0.1.0-win-x64.exe`：**31,102,488 字节（29.66 MB）**，SHA256 `f758dc62afd455c451edc1057c200005a5a964d2d576c48af3cc6142ca4abba5`；
  - `dist-package/NexusCore-0.1.0-win-x64-portable.zip`：**48,230,680 字节（46.00 MB）**，SHA256 `a7a365ca59ce8ab746bbf2b123b897c2e377fc9ce2aa42456ad909884cac0e31`；
  - 包含：新 UI 重做 renderer dist（`UiPackCenter-BWnv9xAD.js`、`index-D2c8emeS.js` 等）、服务端 ZIP 反斜杠兼容修复、更新后的 README/使用手册；`dist-package/build-info.txt` 含上述哈希与 staged core 哈希（node.exe 100,089,160 字节 / gateway server.mjs 37,034 字节等）。
  - 上一轮（品牌界面 + 彻底卸载修订）`M6-FINAL4` 数字：Setup 31,056,073 字节 / portable 48,171,010 字节 / exe 8,817,664 字节，证据保留于 `.dispatch/verify/M6-FINAL4-*`。
- **品牌与图标核验**：安装器 exe 关联图标提取为 NexusCore 六边形 N 图标（`.dispatch/verify/installer-preview/setup-icon.png`）；`FileVersionInfo`：ProductName `NexusCore · 枢核工作台`、FileDescription `NexusCore 安装程序（Windows x64，未签名）`、FileVersion 0.1.0、LegalCopyright `Copyright (C) 2026 NexusCore contributors. GPL-3.0-only.`；欢迎/头图 PNG 预览见 `.dispatch/verify/installer-preview/{welcome.png,header.png}`。
- **2026-12-20 UI 重做后新包实测（`.dispatch/verify/M6-FINAL5-install-smoke.txt`，`RESULT: ALL PASS`）**：静默安装 `/S /D=<临时目录>` exit 0；安装目录含 `NexusCore.exe`、`Uninstall.exe`、`resources/app/runtime/dist/main.js`、`resources/app/runtime/dist/ui-packs/zip.js`、`resources/app/gateway/server.mjs`、`resources/app/renderer/{host,index}.html`、`resources/docs/使用手册.md`、`resources/docs/LICENSES.md`、`resources/README.md`、`resources/node/node.exe`；新 UI bundle `UiPackCenter-BWnv9xAD.js`（338,062 字节）存在；已编译 `zip.js` 含 `.replace(/\\/g, "/")` 反斜杠归一化；随包手册含「演化工作空间」章节；开始菜单顶层 `NexusCore.lnk`、卸载文件夹快捷方式、桌面快捷方式与卸载注册项（`DisplayVersion=0.1.0`、`EstimatedSize=132194`）创建；启动 app → `gateway.json`（`mode=local`）+ `/host.html` 200 + `/index.html` 200 + 新 UI 资源 `assets/index-D2c8emeS.js`（472,858 字节）200 + `/api/v1/health` 200 + `/api/v1/ui-packs` 200（含 `nexus-default`，网关注入 Bearer）+ WebView2 数据写入 `<dataDir>\webview`（154 文件）+ `%LOCALAPPDATA%\com.NexusCore.desktop` 未创建；`taskkill /T /F` 后 app/gateway/runtime 进程全部退出；静默卸载 `/S` exit 0 → 安装目录、快捷方式、卸载注册项清理且数据目录保留。
- **最终安装 / 卸载实测（`.dispatch/verify/M6-FINAL4-uninstall-smoke.txt` 与 `M6-FINAL3-install-smoke.txt`）**：
  - 静默安装 `NexusCore-Setup-0.1.0-win-x64.exe /S /D=<临时目录>`：exit 0；`NexusCore.exe`、`Uninstall.exe`、`resources/app/runtime/dist/main.js`、`resources/node/node.exe`、`resources/app/gateway/server.mjs`、`resources/app/renderer/host.html`、`resources/docs/使用手册.md`、`resources/docs/LICENSES.md` 全部存在；HKCU 卸载项、开始菜单顶层 `NexusCore.lnk`、开始菜单 `NexusCore\卸载.lnk`、桌面 `NexusCore.lnk` 均创建；快捷方式目标/描述（`NexusCore · 枢核工作台`）与 `EstimatedSize=132063`、`URLInfoAbout=https://github.com/changtian2248/NexusCore` 校验正确（旧版无品牌界面版本已淘汰，先前的 `M6-FINAL*` 证据保留于 `.dispatch/verify/`）。
  - 启动已安装 `NexusCore.exe`（隔离 `NEXUSCORE_DATA_DIR`）：窗口标题「NexusCore · 枢核工作台」；`gateway.json`（`mode=local`、`runtime_pid` 有值）；网关 `GET /host.html` 200（622 字节）；网关 `GET /api/v1/health` 200；WebView2 数据写入 `<dataDir>\webview`（172 个文件）且 `%LOCALAPPDATA%\com.NexusCore.desktop` 未被新 exe 修改（最新文件时间与启动前一致）；终止进程树后 exe/网关/runtime 进程全部退出。
  - 静默卸载 `Uninstall.exe /S`（默认）：exit 0；安装目录、HKCU 卸载项、桌面/开始菜单快捷方式全部清理；旧版 WebView2 缓存 `%LOCALAPPDATA%\com.NexusCore.desktop` 被清理；数据目录保留（`runtime/server.json` 与 `webview/` 仍存在）。
  - 静默卸载 `Uninstall.exe /S /PURGEDATA`：exit 0；默认数据目录 `%USERPROFILE%\.nexuscore`（测试用 marker 文件）被彻底删除；安装目录/卸载项/快捷键清理；自定义 `NEXUSCORE_DATA_DIR` 目录按设计不自动删除（需用户自行清理）。
  - 交互卸载：弹窗询问是否删除个人数据（默认“是”=删除，选“否”保留），与静默 `/PURGEDATA` 共用同一删除路径；未做 GUI 自动化点按，静默两种语义均已实测。
  - 另：早期多轮打包/安装证据（`M6-MC-package-skipbuild.txt`、`M6-FINAL-package.txt`、`M6-FINAL2-*`、`M6-FINAL3-*`）保留于 `.dispatch/verify/`，记录品牌界面与卸载清理的迭代过程。

### 1.4 Linux（Ubuntu 系）脚本与 CI —— 未在本机构建（如实记录）

- 交付：`scripts/package/build-linux.sh`（检查 Linux x86_64/node≥24/pnpm/cargo/dpkg-deb；构建三包、`pnpm deploy --prod --config.node-linker=hoisted`、复制 gateway/renderer/node、按 `Cargo.lock` 加 `--locked`、`TAURI_OFFLINE=1` 时 `--offline`；组装 `/opt/nexuscore/**`、`/usr/bin/nexuscore` 启动脚本、`.desktop`、128×128 图标；`dpkg-deb --build` 产出 `dist-package/linux/NexusCore-0.1.0-linux-x64.deb`；存在 `appimagetool` 时额外生成 AppImage，否则跳过并提示）；`packaging/linux/nexuscore.desktop`；`.github/workflows/build-linux.yml`（ubuntu-22.04、pnpm 12.26.0、Node 24、Rust stable、Tauri Linux apt 依赖、运行脚本、上传 `*.deb`/`*.AppImage`）；可选 `.github/workflows/build-windows.yml`。
- 检查：`bash -n scripts/package/build-linux.sh` exit 0（Git Bash，M6-BE-02 静态检查）；两个 workflow YAML 经 PyYAML `safe_load` 通过（M6-BE-02）；脚本/文档审阅。**CI 工作流未在本机通过 GitHub Actions 实跑**（本机无 git 远端时仅静态校验；推送 GitHub 后需手动触发验证）。
- **本机限制事实（只读核验，未尝试启用 WSL/重启机器）**：`Win32_Processor.VirtualizationFirmwareEnabled=False`、`SecondLevelAddressTranslationExtensions=False`；`wsl.exe --status` 退出码 50（未安装适用于 Linux 的 Windows 子系统）；无 `docker`、无 `Hyper-V`（`vmms` 不存在）。按 **D-046 ④** 兜底：**未在本机构建 Linux 安装包**，改交可复现脚本 + GitHub Actions 工作流，并如实标注未在 Linux 实机/CI 验证。Linux 实机可能需按发行版调整依赖与 node 二进制 glibc 兼容性。

### 1.5 依赖许可、中文手册与打包文档

- `docs/LICENSES.md`：随包组件（Node.js 26.13.1 / Fastify 5.12.10 / ws / Tauri / tao / wry / serde / tokio 等）与仅构建期组件（NSIS、Vite、TypeScript 等）许可清单，人工整理、以各包 LICENSE 原文为准；顶部注明项目自身 GPL-3.0-only。
- `docs/使用手册_zh-CN.md`：安装（Windows 安装器/便携包、 SmartScreen 未签名提示）、首次启动（壳自动拉起本地运行时与网关、数据目录 `%USERPROFILE%\.nexuscore`）、界面总览、顶部工作空间条/通知/快捷键、首次向导、各 harness 配置与真实验证状态、团队/使命/记忆/UI 包/备份恢复/设置工作空间、远程连接 `remote.json` 说明、故障排查（502、端口占用、WebView2、受保护路径、日志、环境变量）、已知限制（如实）。
- `docs/M6_PACKAGING.md`：产物清单/布局/构建步骤与参数/NSIS 说明/卸载与数据保留/未签名/版本与更新（0.1.0 手动升级，无自动更新）/Linux 步骤与本机限制/CI 说明；已更新为 2026-12-20 本机实测结果。
- `docs/REMOTE_DEPLOY.md`（28,616 字节，CT6-BE-04）：见 `VERIFICATION_CT6.md`。
- UI 包云端制作材料：`docs/UI_PACK_CLOUD_AGENT_HANDBOOK.md`（自包含手册）、`dist-docs/ui-pack-cloud-bundle/`（README、手册、任务提示词模板、`UI_PACK_SPEC.md`、`hello-pack/` 示例 6 文件）与 `dist-docs/UI_PACK_cloud_agent_bundle_v1.0.zip`（10 文件，已校验可解压；**2026-12-20 重建**：条目统一 `/`、同步 Windows ZIP 兼容说明，**62,346 字节**，SHA256 `ae316fd31bcb65cb7107fad3d2428d9e2c5a3b8b0adf806a47353e778cd0cedf`）。**UI Host 浏览器回归冒烟**（`.dispatch/verify/ui-pack-browser-smoke.mjs`）在最终代码上复跑：**19 PASS / 0 FAIL**（内置包 → 导入/激活 hello-pack → 1.5s 热切换 → SDK 握手/启动动画/home/storage/hash 路由/Bridge `/api/v1/sessions`/动态 import/打开管理器/reload gen2 热重载/切回内置包）。

## 2. 最终全仓验证（主控独立复跑）

- `pnpm -r test`（`.dispatch/verify/FINAL-all-tests.txt`）：**1117 条全过**——contracts **150** / 150、server **751** / 751（suites 168、fail 0）、renderer **17 文件 / 216** 通过、fail 0；exit 0。
- **2026-12-20 UI 重做后复跑**：contracts **150**、server **751**（含 UI 包 ZIP 反斜杠兼容新用例）、renderer **19 文件 / 229** 全过；server/renderer typecheck 与 build 均 exit 0（`.dispatch/verify/UI2-MC-contracts-test.txt`、`UI2-MC-server-{typecheck,test,build}.txt`、`UI2-MC-renderer-{typecheck,test,build}.txt`）；详见 `docs/VERIFICATION_UI_REDESIGN.md`。
- `pnpm -r typecheck`：exit 0（`.dispatch/verify/FINAL-all-typecheck.txt`）。
- `pnpm --filter @nexuscore/server build` exit 0；`pnpm --filter @nexuscore/renderer build` exit 0（`dist/index.html`、`dist/host.html` 存在）（`.dispatch/verify/FINAL-server-build.txt`、`FINAL-renderer-build.txt`）。
- 浏览器冒烟：CT5+M5 端到端 `ct5-browser-smoke.mjs` **49 PASS / 0 FAIL**；UI 包宿主 **19 PASS / 0 FAIL**；M5 性能实测 **10 PASS / 0 FAIL**（详见 `VERIFICATION_CT5.md` / `VERIFICATION_M5.md`）。
- **新 UI 真实浏览器功能 QA（2026-12-20）**：`ui-redesign-func-qa.mjs` **30 PASS / 0 FAIL**、`ui-redesign-func-qa2.mjs` **28 PASS / 0 FAIL**（含 UI 包 ZIP 上传导入 Hello Pack、演化工作空间派生/改进提案审批、设置 7 标签；0 控制台错误 / 0 异常；截图 `.dispatch/verify/ui-redesign-shots/` 与 `ui-redesign-shots3/`），详见 `docs/VERIFICATION_UI_REDESIGN.md`。
- 测试期间未新增写入 `~/.nexuscore`（仍仅有 M4 遗留空 `tmp/` 目录，待用户手动删除）；所有冒烟/打包使用临时或工作区目录。

## 3. 已知限制 / 未验证项（如实记录）

- **Windows 安装器与 exe 未签名**：`build-info.txt` 记录 `signed: false`；首次运行/安装可能触发 SmartScreen 提示；未做代码签名。
- **无自动更新**：无更新服务器/签名校验/增量更新；0.1.0 升级为手动覆盖安装或解压新版便携包；数据目录独立保留；SQLite 迁移只向前（降级需先备份数据目录）。
- **卸载清理边界**：新版交互卸载弹窗询问是否删除 `%USERPROFILE%\.nexuscore`（默认“是”），静默 `/S` 默认保留、`/S /PURGEDATA` 彻底删除；卸载同时清理 `%LOCALAPPDATA%\com.NexusCore.desktop`（旧版 WebView2 缓存）。通过 `NEXUSCORE_DATA_DIR` 自定义的数据目录不会被卸载器自动删除，需手动清理；交互弹窗未做 GUI 自动化点按（静默两种语义实测）；HiBit 等工具若按名称匹配到源码工作区 `C:\chang_tian_\NexusCore` 或开发期缓存（如 `claude-cli-nodejs` 缓存），不属于安装器产生的残留。
- **Linux 包未在本机产出、CI 未实跑**：仅交付 `build-linux.sh`、`.desktop`、`build-linux.yml`（另可选 `build-windows.yml`）；原因见 §1.4（D-046 ④）；Linux 实机 `.deb`/AppImage 行为、依赖列表、glibc 兼容性未经实测。
- **远程部署未在真实远程服务器验证**：systemd/Caddy/Nginx/远程脚本仅语法与静态审阅，网关远程模式仅自动化测试（见 `VERIFICATION_CT6.md`）。
- **真实 harness 未打包**：`codex`/`cc-haha`/`dsh`/`mcode`/`claude-code`/`hermes`/`antigravity` 由用户本机安装与登录，安装包只带 NexusCore 运行时与 Node；未做真实模型端到端（CT3 canary 除外）。
- 安装包内置 Node.js 26.13.1（约 100 MB 原始体积）；安装器 LZMA 压缩后约 29.6 MB、便携 zip 约 45.9 MB；Node 升级需替换 `resources/node/node.exe` 后重打包。
- 便携包 zip 由 PowerShell `Compress-Archive` 生成；未对 zip 做解压后再启动的独立冒烟（staging 目录等价内容已实测启动）。
- Tauri 壳当前为单窗口、无系统托盘/自定义菜单；启动失败（如找不到 node/网关未就绪）以 stderr 报错退出，无 GUI 错误对话框。
- UI 包宿主默认仍加载内置界面 `nexus-default`（`/index.html`）；切换可在默认界面顶栏「UI 包」按钮 /「设置 → 界面与 UI 包 → UI 包中心」导入并激活外部包，或在宿主管理器（`host.html?manager=1` / `Ctrl+Shift+U`）中操作（2026-12-20 UI 重做后）。
- 文档 `docs/USE`/英文版未提供；当前仅中文文档。

## 4. 证据文件索引（`.dispatch/verify/`）

- `M6-BE-01-MC-gateway-test.txt`、`CT6-BE-04-MC-gateway-test.txt`（13/13）、`CT6-BE-04-cargo-build.txt`、`CT6-BE-04-bash-syntax.txt`
- **`M6-FINAL5-package.txt`**（2026-12-20 UI 重做后完整打包）、**`M6-FINAL5-install-smoke.txt`**（新包安装/启动/新 UI 资源/卸载冒烟；脚本 `M6-FINAL5-install-smoke.ps1`）、`dist-package/build-info.txt`
- **`M6-FINAL4-package.txt`**（品牌界面 + WebView 数据目录 + 新卸载逻辑）、`nsis-ppo-check.txt`
- **`M6-FINAL4-uninstall-smoke.txt`**（卸载验证：WebView 目录迁移、旧缓存清理、`/S` 保留数据、`/S /PURGEDATA` 删除默认数据目录）、`M6-FINAL3-install-smoke.txt`（品牌安装器快捷方式/`EstimatedSize`/启动验证）
- 新 UI 重做验收：`docs/VERIFICATION_UI_REDESIGN.md`、`ui-redesign-func-qa.mjs`/`ui-redesign-func-out.txt`（30 PASS）、`ui-redesign-func-qa2.mjs`/`ui-redesign-func2-out.txt`（28 PASS）、`ui-redesign-shots.mjs`、截图 `ui-redesign-shots/` 与 `ui-redesign-shots3/`
- `installer-preview/{welcome.png,header.png,setup-icon.png}`（品牌位图与安装器图标预览）
- 迭代记录：`M6-MC-package-skipbuild.txt`、`M6-FINAL-package.txt`、`M6-FINAL2-package.txt`、`M6-FINAL3-package.txt`、`M6-FINAL-install-smoke.txt`、`M6-FINAL2-install-smoke.txt`、`M6-FINAL3-install-smoke.txt`
- `M5-BE-02-static-check.txt`（Linux 脚本 `bash -n`、workflow YAML、NSIS 探针）、`M6-BE-02-static-check.txt`、`M6-BE-02-nsis-probe.txt`、`M6-BE-02-deploy-probe.txt`
- `ui-pack-browser-smoke.mjs`、`ui-pack-browser-smoke-out.txt`（19 PASS / 0 FAIL）
- `FINAL-all-tests.txt`、`FINAL-all-typecheck.txt`、`FINAL-server-build.txt`、`FINAL-renderer-build.txt`、`FINAL-DOC-01-check.txt`
