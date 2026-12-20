# M6 打包与发布文档（NexusCore 0.1.0）

> 适用版本：**0.1.0**（Windows x64 未签名安装包/便携包；Linux x64 `.deb`/可选 AppImage 由脚本 + CI 交付）。
> 相关文件：`scripts/package/build-windows.ps1`、`packaging/windows/nexuscore.nsi`、`scripts/package/build-linux.sh`、`packaging/linux/nexuscore.desktop`、`.github/workflows/build-linux.yml`、`.github/workflows/build-windows.yml`、`docs/LICENSES.md`、`docs/使用手册_zh-CN.md`、`docs/REMOTE_DEPLOY.md`、`docs/VERIFICATION_M6.md`、`docs/UI_PACK_CLOUD_AGENT_HANDBOOK.md`。
> **本机实测状态（2026-12-20）**：Tauri 2.11.1 壳离线构建成功（`cargo build --release --offline`，exit 0、0 警告，`NexusCore.exe` **8,841,728 字节**，远程模式已编入，WebView2 用户数据位于 `<dataDir>\webview`，证据 `.dispatch/verify/M6-FINAL5-package.txt`）；`scripts/package/build-windows.ps1` 已在本机实跑产出 **现代品牌界面** NSIS 安装器 `dist-package/NexusCore-Setup-0.1.0-win-x64.exe`（**31,102,488 字节**；自定义图标/欢迎位图/头图/完成页运行选项；桌面快捷方式 + 开始菜单顶层 `NexusCore.lnk` + 卸载入口，含 `SHChangeNotify` 外壳刷新与 `EstimatedSize`）与便携包 `dist-package/NexusCore-0.1.0-win-x64-portable.zip`（**48,230,680 字节**）（完整大小/哈希以 `dist-package/build-info.txt` 与 `docs/VERIFICATION_M6.md` 为准）；静默安装 / 启动 / 静默卸载实测通过（`M6-FINAL5-install-smoke.txt` 全部 PASS；`/PURGEDATA` 彻底删除见 `M6-FINAL4-uninstall-smoke.txt`）；卸载会清理安装目录、快捷方式、卸载注册项与 WebView2 旧缓存 `%LOCALAPPDATA%\com.NexusCore.desktop`；网关测试 **13 条全过**（本地 8 + 远程 5，`.dispatch/verify/CT6-BE-04-MC-gateway-test.txt`）；**Linux 未在本机构建**（D-046 ④ 原因见 §6.2）；CI 工作流未实跑。详见 `docs/VERIFICATION_M6.md`。

## 1. 产物清单

| 产物 | 文件 | 生成方式 | 状态（本机） |
| --- | --- | --- | --- |
| NSIS 安装器（Windows x64，未签名，现代品牌界面） | `dist-package/NexusCore-Setup-0.1.0-win-x64.exe` | `scripts/package/build-windows.ps1` + `packaging/windows/nexuscore.nsi`（NSIS 3.13 / MUI2）+ `packaging/windows/assets/**`（由 `packaging/windows/generate-branding.ps1` 生成） | **本机实测可构建并产出**（最终 2026-12-20 UI 重做后构建 **31,102,488 字节**，SHA256 `f758dc62…4abba5`；自定义图标/品牌位图/完成页运行选项；桌面 + 开始菜单顶层快捷方式实测创建与清理；静默安装 / 启动 / 静默卸载（默认保留数据）与 WebView 数据目录迁移实测通过，`M6-FINAL5-install-smoke.txt`） |
| 便携包（zip） | `dist-package/NexusCore-0.1.0-win-x64-portable.zip` | 同上（`Compress-Archive` 打包 `staging\*`） | **本机实测可构建并产出**（最终 2026-12-20 UI 重做后构建 **48,230,680 字节**，SHA256 `a7a365ca…cac0e31`） |
| 构建信息 | `dist-package/build-info.txt` | 同上（UTC 时间、版本、未签名声明、产物 SHA256） | **本机实测产出**（大小/哈希以该文件与 `docs/VERIFICATION_M6.md` 为准） |
| 暂存目录 | `dist-package/staging/` | 同上（安装器与 zip 的输入；可复用于冒烟） | **本机实测产出**（`-SkipBuild` 复用已有构建产物时同样生成） |
| Ubuntu 系 `.deb`（x64） | `dist-package/linux/NexusCore-0.1.0-linux-x64.deb` | `scripts/package/build-linux.sh` / `.github/workflows/build-linux.yml` | **未在本机构建**（见 §7 本机限制） |
| AppImage（可选，x64） | `dist-package/linux/NexusCore-0.1.0-linux-x64.AppImage` | 同上；仅当构建机存在 `appimagetool` | **未在本机构建**；CI 默认不安装 `appimagetool`，跳过并打印提示 |

## 2. 安装布局（Windows，默认 `%LOCALAPPDATA%\NexusCore`）

```
NexusCore.exe                       ← Tauri 壳（.dispatch/cargo-target/release/nexuscore-desktop.exe 复制改名）
resources/
  node/node.exe                     ← 复制自 C:\Program Files\nodejs\node.exe（-NodeExe 可覆盖；要求 Node 24+）
  app/
    gateway/server.mjs              ← apps/desktop/gateway/server.mjs（零依赖 ESM 同源网关；不随包测试文件）
    runtime/                        ← pnpm deploy 产物（server dist/ + hoisted node_modules + package.json）
    renderer/                       ← apps/desktop/renderer/dist（host.html、index.html、assets/*）
  docs/使用手册.md                  ← docs/使用手册_zh-CN.md 复制改名
  docs/LICENSES.md                  ← docs/LICENSES.md
  README.md                         ← 根 README.md（存在时复制）
Uninstall.exe                       ← NSIS 卸载器（WriteUninstaller 生成）
```

- 数据目录默认 `%USERPROFILE%\.nexuscore`，**不随安装目录**（可用环境变量 `NEXUSCORE_DATA_DIR` 覆盖）；WebView2 用户数据位于 `<dataDir>\webview`。交互卸载会询问是否删除个人数据目录（默认“是”）；静默 `/S` 默认保留数据，`/S /PURGEDATA` 彻底删除 `%USERPROFILE%\.nexuscore`；自定义 `NEXUSCORE_DATA_DIR` 目录需自行清理。
- 安装器默认安装到当前用户目录（`RequestExecutionLevel user`），不需要管理员权限；用户可在目录页改选其它可写目录。
- Linux `.deb` 布局：`/opt/nexuscore/{NexusCore,resources/**}`、`/usr/bin/nexuscore`（启动脚本，显式设置 `NEXUSCORE_GATEWAY_ENTRY` / `NEXUSCORE_RENDERER_DIR` / `NEXUSCORE_RUNTIME_DIR` / `NEXUSCORE_NODE_EXE` / `NEXUSCORE_DATA_DIR`）、`/usr/share/applications/nexuscore.desktop`、`/usr/share/icons/hicolor/128x128/apps/nexuscore.png`。

## 3. 本机 Windows 构建步骤

前置条件：

- Node.js ≥ 24（本机 `C:\Program Files\nodejs\node.exe`，v26.13.1）；pnpm 12.26.0（本机 `pnpm.cmd` 位于 `%APPDATA%\npm`）；
- Rust/cargo 1.100.1 + MSVC BuildTools + Windows SDK，且本机 `.cargo` 离线缓存含 Tauri 所需 crate（907 个 crate 预热于 M6-BE-01）；
- NSIS 3.13：`C:\Program Files (x86)\NSIS\makensis.exe`；
- M6-BE-01 产物：`apps/desktop/gateway/server.mjs`、`apps/desktop/src-tauri/**`、以及 `.dispatch/cargo-target/release/nexuscore-desktop.exe`。

命令（PowerShell 5.1，建议显式 `-ExecutionPolicy Bypass`）：

```powershell
# 完整离线构建（pnpm 三个包 + cargo --offline + staging + 安装器 + 便携 zip + build-info）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\package\build-windows.ps1

# 复用已有构建产物（跳过 pnpm/cargo，仅重新组装 staging 并出包）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\package\build-windows.ps1 -SkipBuild

# 只出便携目录/zip（不要求 makensis），或只出 staging/安装器（不压缩 zip）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\package\build-windows.ps1 -SkipBuild -SkipInstaller
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\package\build-windows.ps1 -SkipBuild -SkipPortable

# 自定义 Node / NSIS / 输出目录
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\package\build-windows.ps1 -NodeExe 'D:\nodejs\node.exe' -Makensis 'C:\Program Files (x86)\NSIS\makensis.exe' -OutputDir 'dist-package'
```

脚本要点（`scripts/package/build-windows.ps1`，纯 ASCII 源文件，避免 PS 5.1 无 BOM 中文乱码；英文输出）：

1. 参数：`-Configuration Release`（固定）、`-SkipBuild`、`-SkipInstaller`、`-SkipPortable`、`-NodeExe`（默认 `C:\Program Files\nodejs\node.exe`）、`-Makensis`（默认 NSIS 路径）、`-OutputDir`（默认 `dist-package`，相对仓库根解析）。`$ErrorActionPreference = 'Stop'`，每步失败 `exit 1` 并打印原因。
2. 定位仓库根并 `Set-Location`；不传 `-SkipBuild` 时依次执行 `pnpm --filter @nexuscore/contracts build`、`pnpm --filter @nexuscore/server build`、`pnpm --filter @nexuscore/renderer build`（经 `pnpm.cmd` 或 `cmd.exe /d /s /c pnpm ...` 调用并检查 `$LASTEXITCODE`，规避 `pnpm.ps1` 被执行策略拦截），再以 `CARGO_NET_OFFLINE=true`、`cargo build --release --offline --manifest-path apps\desktop\src-tauri\Cargo.toml --target-dir .dispatch\cargo-target` 构建；cargo 输出写入 `<OutputDir>\logs\cargo-build.log`。
3. **cargo 失败即报错退出 1**：打印日志末 30 行并提示离线 crate 缓存可能不完整（附日志路径），不会假装成功。若 `apps\desktop\src-tauri\Cargo.toml` 或 `nexuscore-desktop.exe` 不存在（M6-BE-01 未完成），同样明确报错退出 1。
4. 组装 `<OutputDir>\staging\`：仅清理并重建自身 `staging`（`.NET [System.IO.Directory]::Delete` 且校验路径在 `OutputDir` 之下）；`pnpm --filter @nexuscore/server deploy --prod --config.node-linker=hoisted <staging>\resources\app\runtime`（校验 `runtime\dist\main.js`、`runtime\node_modules\fastify\fastify.js`、`package.json`）；复制 gateway、renderer dist、`node.exe`（校验 ≥ 24）、`NexusCore.exe`、手册/许可/README。
5. 未 `-SkipInstaller` 时要求 `makensis.exe` 存在（缺失时提示可加 `-SkipInstaller`），以 `/INPUTCHARSET UTF8 /DPRODUCT_VERSION=0.1.0 /DSTAGE_DIR=... /DOUTPUT_FILE=...` 调用 `packaging\windows\nexuscore.nsi`，校验退出码与输出文件。
6. 未 `-SkipPortable` 时用 `Compress-Archive` 生成 `NexusCore-0.1.0-win-x64-portable.zip`（直接解压到任意目录即可运行 `NexusCore.exe`）。
7. 写 `<OutputDir>\build-info.txt`（UTC 时间、版本 0.1.0、未签名声明、安装器/便携 zip/核心暂存文件的 SHA256），打印汇总后以 0 退出。

> 提示：`dist-package/` 是构建输出目录，本工单未修改 `.gitignore`；打包后请勿把产物提交进仓库（按需手工清理或加入本地忽略规则）。

### NSIS 脚本要点（`packaging/windows/nexuscore.nsi`）

- NSIS 3.x `Unicode true`、`MUI2.nsh`、`LogicLib.nsh`、`SimpChinese` 界面；`SetCompressor /SOLID lzma`。
- 默认 `InstallDir "$LOCALAPPDATA\NexusCore"`、`RequestExecutionLevel user`；读写 `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\NexusCore`。
- 宏 `PRODUCT_VERSION`（默认 `0.1.0`）、`STAGE_DIR`（默认 `..\..\dist-package\staging`）、`OUTPUT_FILE`（默认 `..\..\dist-package\NexusCore-Setup-0.1.0-win-x64.exe`），可由 `/D` 覆盖；**源文件 UTF-8 无 BOM，编译必须带 `/INPUTCHARSET UTF8`**。
- 页面：欢迎、目录、安装、完成；卸载确认、卸载进度。使用 MUI2 现代品牌界面：`assets\installer.ico`（安装/卸载器图标）、`assets\welcome.bmp`（164×314 欢迎/完成页位图）、`assets\header.bmp`（150×57 页头图）、`assets\unwelcome.bmp`（卸载侧图）；隐藏工程细节；完成页提供「立即运行」与项目主页链接；欢迎/完成页说明未签名 SmartScreen 提示与数据目录行为。
- 安装段（必需）：复制 `${STAGE_DIR}\*`、生成 `Uninstall.exe`、开始菜单**顶层** `$SMPROGRAMS\NexusCore.lnk`（Win 键开始菜单/搜索可见）+ `$SMPROGRAMS\NexusCore\{NexusCore.lnk, 卸载.lnk}`（兼容旧版位置）、桌面 `NexusCore.lnk`（优先读取 `HKCU\...\User Shell Folders\Desktop` 真实路径，兼容 OneDrive 重定向；再回退 `$DESKTOP`/`$PROFILE\Desktop`）、`SHChangeNotify` 刷新外壳、写卸载注册表项（DisplayName/DisplayVersion/Publisher/InstallLocation/DisplayIcon/UninstallString/QuietUninstallString/URLInfoAbout/HelpLink/NoModify/NoRepair/EstimatedSize）。
- 卸载段：删除桌面/开始菜单快捷方式（含旧版子文件夹与重定向桌面）、`$LOCALAPPDATA\com.NexusCore.desktop`（WebView2 旧缓存）与 `$APPDATA\com.NexusCore.desktop`、`$INSTDIR`（`RMDir /r`）、HKCU 卸载项并 `SHChangeNotify`；个人数据目录 `%USERPROFILE%\.nexuscore`：**交互卸载弹窗询问（默认“是”=彻底删除，选“否”保留）**；**静默 `/S` 默认保留，附加 `/PURGEDATA` 时删除**。自定义 `NEXUSCORE_DATA_DIR` 目录不自动删除。
- 静默安装：`NexusCore-Setup-0.1.0-win-x64.exe /S [/D=<目录>]`（`/D=` 必须是最后一个参数，且不带引号或按 NSIS 规则使用）。静默卸载：`"<安装目录>\Uninstall.exe" /S`（保留数据）或 `"<安装目录>\Uninstall.exe" /S /PURGEDATA`（同时删除 `%USERPROFILE%\.nexuscore`）。静默模式下快捷方式、注册表、卸载器均正常创建。

## 4. 卸载与数据保留

- 交互卸载：「设置 → 应用 → 已安装的应用 → NexusCore → 卸载」，或运行开始菜单「卸载.lnk」/ `Uninstall.exe`。建议先退出 NexusCore。
- 卸载会清理：安装目录、桌面/开始菜单快捷方式、HKCU 卸载项、WebView2 旧缓存 `%LOCALAPPDATA%\com.NexusCore.desktop`（及 `%APPDATA%\com.NexusCore.desktop`）。
- 个人数据目录 `%USERPROFILE%\.nexuscore`（数据库 `nexuscore.db`、`memory/`、`harness/`、`backups/`、`runtime/`、`webview/` 等）：**交互卸载会弹窗询问**——选择“是”（默认）彻底删除；选择“否”保留以便重装继续使用。
- 静默卸载：`"<安装目录>\Uninstall.exe" /S` 默认保留数据；`"<安装目录>\Uninstall.exe" /S /PURGEDATA` 同时彻底删除 `%USERPROFILE%\.nexuscore`。自定义 `NEXUSCORE_DATA_DIR` 目录不自动删除，需自行清理。
- 新版本应用把 WebView2 用户数据固定写入 `<dataDir>\webview`（默认 `%USERPROFILE%\.nexuscore\webview`），不再新建 `%LOCALAPPDATA%\com.NexusCore.desktop`；该旧缓存路径仍会在卸载时一并清理。

## 5. 未签名说明

- 当前没有代码签名证书，**Windows 安装器与可执行文件均未签名**（`build-info.txt` 中 `signed: false`）。首次运行安装器或 `NexusCore.exe` 时，Windows SmartScreen 可能提示「已保护你的电脑」；确认来源后选择「更多信息 → 仍要运行」。
- Linux `.deb`/AppImage 同样未做 GPG 签名。本项目不虚报签名状态。

## 6. Linux（Ubuntu 系）构建步骤与 CI

### 6.1 脚本构建（在 Linux x86_64 上运行）

```bash
# 准备（Ubuntu 22.04 参考）：
sudo apt-get update
sudo apt-get install -y --no-install-recommends \
  libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev \
  libssl-dev libayatana-appindicator3-dev librsvg2-dev patchelf
pnpm install --frozen-lockfile
bash scripts/package/build-linux.sh            # 默认允许 cargo 联网拉取依赖（CI 口径）
TAURI_OFFLINE=1 bash scripts/package/build-linux.sh   # 强制 cargo --offline（要求本机有完整 crate 缓存）
```

脚本行为（`scripts/package/build-linux.sh`，`#!/usr/bin/env bash` + `set -euo pipefail`）：

1. 检查 Linux x86_64、`node -v` ≥ 24、`pnpm`、`cargo`、`dpkg-deb`、NSIS 无关；构建 `@nexuscore/contracts`、`@nexuscore/server`、`@nexuscore/renderer` 并校验产物（含 M6-BE-01 的 `apps/desktop/gateway/server.mjs`、`apps/desktop/src-tauri/Cargo.toml`）。
2. `pnpm --filter @nexuscore/server deploy --prod --config.node-linker=hoisted` 到 `dist-package/linux/stage/resources/app/runtime`，复制 gateway、renderer、`$(command -v node)` → `resources/node/node`（Linux 二进制，要求目标机 glibc 兼容）、手册/许可/README；图标取自 `apps/desktop/src-tauri/icons/`。
3. `cargo build --release --manifest-path apps/desktop/src-tauri/Cargo.toml --target-dir .dispatch/cargo-target`（若存在 `Cargo.lock` 追加 `--locked`；`TAURI_OFFLINE=1` 时追加 `--offline` 并设 `CARGO_NET_OFFLINE=true`），产物 `nexuscore-desktop` 复制改名为 `NexusCore`。
4. 组装 `dist-package/linux/NexusCore/`（deb 根）：`DEBIAN/control`（`Package: nexuscore`、`Version: 0.1.0`、`Architecture: amd64`、`Depends: libwebkit2gtk-4.1-0 | libwebkit2gtk-4.0-37, libgtk-3-0`、Maintainer、Installed-Size、Description）、`opt/nexuscore/**`、`usr/bin/nexuscore` 启动脚本、`usr/share/applications/nexuscore.desktop`（来自 `packaging/linux/nexuscore.desktop`）、`usr/share/icons/hicolor/128x128/apps/nexuscore.png`；用 `dpkg-deb --build` 输出 `dist-package/linux/NexusCore-0.1.0-linux-x64.deb`（`dpkg-deb` 支持 `--root-owner-group` 时自动使用）。
5. 若构建机存在 `appimagetool`：额外组装 `dist-package/linux/NexusCore.AppDir/`（`AppRun` + `opt/nexuscore/**` + desktop + icon）并尝试生成 `NexusCore-0.1.0-linux-x64.AppImage`（失败仅警告，不影响 `.deb`）；不存在则跳过并打印提示。
6. 安装后启动：`nexuscore`（`/usr/bin/nexuscore` 启动脚本会 `exec /opt/nexuscore/NexusCore`，并显式导出资源路径环境变量）；数据目录默认 `~/.nexuscore`。

**重要**：Linux 构建脚本、`.deb` 布局与 AppImage 逻辑**未在 Windows 开发机上执行验证**（只做 `bash -n` 语法检查与静态审阅）；实际行为以 GitHub Actions 或 Linux 机器首次运行结果为准，本机不虚报 Linux 包已构建成功。

### 6.2 状态：本机限制（D-046 ④ 如实记录）

本机只读核实到的事实（2026-12-20 复核，工单已冻结，未尝试改变）：

- `Win32_Processor.VirtualizationFirmwareEnabled=False`、`SecondLevelAddressTranslationExtensions=False`（固件虚拟化关闭）；
- WSL 未安装：`wsl.exe` 存根存在，但 `wsl --status` 退出码 50 并提示「未安装适用于 Linux 的 Windows 子系统，可通过运行 wsl.exe --install 进行安装」；
- 不存在 Docker（`docker` 不在 PATH）与 Hyper-V（`vmms` 服务不存在）。

因此按 **D-046 ④** 的兜底口径：**未尝试启用 WSL/重启机器，未在本机构建 Linux 安装包**；改为交付可复现脚本（`scripts/package/build-linux.sh`）+ GitHub Actions 工作流（`.github/workflows/build-linux.yml`），并在本文档与使用手册中如实标注「未在本机验证」。

### 6.3 CI 工作流

- `.github/workflows/build-linux.yml`：触发条件 `workflow_dispatch` 与推送 `v*` 标签；`runs-on: ubuntu-22.04`；步骤：checkout → `pnpm/action-setup@v4`（`version: 12.26.0`，与根 `packageManager` 一致）→ `actions/setup-node@v4`（Node 24，pnpm 缓存）→ `dtolnay/rust-toolchain@stable` → apt 安装 Tauri Linux 依赖（`libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev patchelf`）→ `pnpm install --frozen-lockfile` → `bash scripts/package/build-linux.sh` → `actions/upload-artifact@v4` 上传 `dist-package/linux/*.deb` 与 `dist-package/linux/*.AppImage`。**CI 中允许 cargo 在线拉取依赖**（本机离线缓存只保证 Windows；Linux 需要在线构建环境，因此工作流不设置 `TAURI_OFFLINE`）。
- `.github/workflows/build-windows.yml`（可选，手动触发 `workflow_dispatch`）：`windows-latest`；setup pnpm 12.26.0 + Node 24 + Rust stable → `pnpm install --frozen-lockfile` → 检查 NSIS 存在 → 在 CI 中**在线** `cargo build --release` 产出 `.dispatch/cargo-target/release/nexuscore-desktop.exe`（runner 无本机离线缓存）→ `scripts/package/build-windows.ps1 -SkipBuild -NodeExe "$env:NODE_EXE"` 复用产物出安装器/便携包（`NODE_EXE` 取 `setup-node` 提供的 Node 24 路径，runner 默认的 `C:\Program Files\nodejs` 可能不是 24）→ 上传 `dist-package/*.exe`、`*.zip`、`build-info.txt`。
- 工作流文件未在本机通过 GitHub Actions 实跑验证（本机无 git 仓库/未推送）；YAML 结构经人工审阅。

## 7. 版本号与更新机制

- 当前版本 **0.1.0**（`package.json`、`apps/desktop/src-tauri/Cargo.toml`、`tauri.conf.json`、安装器文件名与 `build-info.txt` 保持一致；`scripts/package/build-windows.ps1` 与 `nexuscore.nsi` 默认值写死 `0.1.0`，升级版本时需同步修改）。
- **未实现自动更新**：没有更新服务器、签名校验或增量更新通道。升级方式为手动：下载新安装器覆盖安装（`InstallDirRegKey` 会记住上次安装目录；数据目录独立保留），或解压新便携 zip 到新目录。
- 回滚：重新安装旧版本安装器即可；数据目录中的 SQLite 迁移只向前执行，跨版本降级前请先备份 `%USERPROFILE%\.nexuscore`。

## 8. 依赖许可概要

见 `docs/LICENSES.md`（人工整理，发布前建议用 license-checker / cargo-about 复核）。要点：Node.js（MIT + 内置组件许可）随包；fastify、ws、zod、react、react-dom、Tauri/tao/wry/serde（MIT 或 Apache-2.0）随包；NSIS 与 pnpm/Vite/TypeScript/Vitest/cargo 仅构建工具不随包；WebView2 为系统组件，按 Microsoft 分发条款由系统提供。

## 9. 已知限制

- **未签名**：Windows 安装器/可执行文件与 Linux 包均未签名；SmartScreen 可能提示（见 §5）。
- **Linux 包未在本机验证**：本机虚拟化受限，Linux `.deb`/AppImage 由脚本 + CI 交付（见 §6.2）；CI 首次运行结果为准。
- **WebView2 运行时**：要求 Windows 10/11 x64；系统通常已内置 Edge WebView2，缺失时需自行安装，安装包未捆绑 WebView2 安装器。
- **Node 随包**：`resources/node/node.exe` 从构建机 Node 24+ 复制（Linux 为 `resources/node/node`），体积较大且 Windows 版 node.exe 与目标系统版本相关；便携包解压即可运行，不要求目标机安装 Node。
- **本地单用户/回环**：服务默认只绑定 `127.0.0.1`；未实现多实例互斥锁（重复启动可能启动多个网关/运行时并共享同一数据目录）；非回环绑定需显式设置 `NEXUSCORE_HOST` 与 `NEXUSCORE_AUTH_TOKEN`（见 README CT0），UI 无远程部署向导、无内建 TLS。
- **远程模式**：网关支持远程上游（`NEXUSCORE_REMOTE_URL` / `NEXUSCORE_REMOTE_TOKEN` / `NEXUSCORE_REMOTE_INSECURE` 或 `<dataDir>/remote.json`），桌面壳读取 `remote.json` 后以远程模式启动网关、不再拉起本地 runtime；远程模式需另见 `docs/REMOTE_DEPLOY.md`（systemd / Caddy / Nginx 样例与安装/升级/卸载脚本**未在真实远程服务器执行**，仅网关自动化测试覆盖；未做真实 HTTPS/WSS 握手）。
- **真实 harness 未打包**：`codex`/`cc-haha`/`dsh`/`mcode`/`claude-code`/`hermes`/`antigravity` 均由用户本机安装与登录；安装中心的一键安装（npm）需联网，且真实 npm 安装与真实 harness 调用不在打包验证范围内（真实 harness 真测仅覆盖 `codex`/`cc-haha` 的小额度 canary 与 `codex` 团队端到端，详见 `docs/VERIFICATION_REAL_TEST_1.md`、`docs/VERIFICATION_M4.md`）。
- **MCP / CLI 进程桥未接入**；自动更新未实现；备份中心的部分限制（`secrets` 只备份不恢复、dsh 插件仅给重装清单、跨机恢复绝对路径槽位需人工核对）见 `docs/使用手册_zh-CN.md` 与 README。
- **`dist-package/` 未加入 `.gitignore`**（本工单不改 `.gitignore`）；构建产物请勿提交。
- 安装器静默安装 / 启动 / 静默卸载（默认保留数据、`/PURGEDATA` 彻底删除、旧 WebView 缓存清理）/ 桌面与开始菜单顶层快捷方式 / 数据目录迁移与网关测试（13 条）已由主控实测通过，结果记录于 `docs/VERIFICATION_M6.md`。
