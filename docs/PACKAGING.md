# 打包与真装验收（D19/D20，2026-12-21）

「桌面包装完，新终端里 `nexuscore` 直接能用」是产品要求，不是锦上添花。
这一页记两个平台的包怎么打、验收真跑了什么、还没验什么。

## 怎么打

版本只有一个来源：根 `package.json`。两个脚本都通过
`scripts/package/build-info.mjs` 读它，顺便把 commit、工作区是否脏、构建
时间、平台和工具链版本写进包里的 `resources/build-info.json`。服务端
（`GET /api/v1/runtime`）、`nexuscore version --json` 和界面关于页读同一份，
用户装的是哪份代码只有一个答案。开发目录直跑没有这份文件，如实报
「开发构建」，不编 commit。

- **Linux**：`bash scripts/package/build-linux.sh`。干净 Ubuntu 22.04 能跑
  （需要 Node 24+、pnpm 12、Rust、WebKitGTK 4.1 开发包）。产出 `.deb`、
  `SHA256SUMS`、`build-info.txt`，有 appimagetool 时另出 AppImage。deb 带
  maintainer scripts（装完刷桌面/图标缓存，卸载前提醒还开着但不强杀）和
  md5sums；数据在 `~/.nexuscore`，卸载、甚至 purge 都不碰。
- **Windows**：`scripts\package\build-windows.ps1`。默认允许 cargo 联网拉
  crate，干净机器能构建；开发机有预热缓存时加 `-Offline`。node 默认取 PATH
  上的，不再写死某台机器的绝对路径。产出未签名 NSIS 安装器、便携 zip 和
  `build-info.txt`（含 commit 和 SHA256）。

`-SkipBuild` 复用产物前会验构建章（commit + 工作区指纹）。没章、或源码
动过之后拿旧 exe 打包，会被当场拒绝——这条旧产物漂移的通道以前是敞着的。

两个包都断言运行时里没有 `src/`、`test/`、`dist-test/`（`files: ["dist"]`
白名单管 deploy，脚本再验一遍）。随包 Node + npm 按已知执行器的 engines
交集校验，不只看主版本。

## 安装后是什么样

- Windows 装到当前用户目录，不需要管理员；安装器把 `$INSTDIR\bin` 进当前
  用户 PATH（不是根目录，PATHEXT 会让 `NexusCore.exe` 盖住 CLI），卸载时
  摘干净。覆盖安装不碰数据目录。交互卸载会问删不删数据，**默认保留**，
  一路回车不会丢会话和记忆；静默卸载同样保留，`/PURGEDATA` 才删。
  NexusCore 还开着时，安装/卸载会停下来让你先关，不强杀正在跑的使命。
- Linux 的 deb 装 `/usr/bin/nexuscore`（CLI）和 `/usr/bin/nexuscore-desktop`，
  应用本体在 `/opt/nexuscore`。
- 桌面和 CLI 共用数据目录和服务端。服务端没起时 CLI 自己拉起；服务端忙着
  （同步重活堵事件循环）时 CLI 会重试探测，不会把它判死再另拉一个。
- 桌面窗口现已接入原生系统托盘与三平台开机自启（**默认关闭**），以及可恢复的全局暂停（托盘菜单「暂停全部 / 恢复全部」与设置页共用，不取消在跑轮次）；关闭主窗口的行为取决于托盘是否可用与用户偏好（`hide_to_tray` 或 `quit`），未挂载托盘时关闭即退出。想让任务在无窗口时继续跑，可在终端用 `nexuscore` 拉起服务端或启用托盘驻留。

## 验收真跑了什么

两个 build workflow 都含「真装 + 干净 HOME 验 CLI」步
（`scripts/package/verify-cli-install.mjs`，只认 PATH 上的 `nexuscore`）：
version 并断言构建 commit 在包里 → 中英 help → 服务端没起时 status 退出 5 →
建 mock 会话（CLI 自拉起服务端）→ 发一条等回复 → 列表和账本 → 首次使用
状态 → 再 start 不开第二个 → 停服务端。mock 是离线模拟执行器，这里验的是
安装和 CLI 接线，不冒充真实执行器端到端。

| 平台 | 记录 |
|---|---|
| Linux .deb (x64) | 2026-12-21 首次全绿（run 50689918447；983eca8 复跑 run 50699032412，验收 13/13、SHA256 校验过、dirty=false）：干净 runner 构建、真装、卸载后 `/usr/bin` 干净。此前这份脚本只做过 `bash -n`。 |
| Linux .deb (arm64) | 已接入 `build-linux.yml` 的独立 job `build-linux-arm64`（`ubuntu-24.04-arm`）；`build-linux.sh` 自动识别 `aarch64/arm64` 并产出 `NexusCore-<ver>-linux-arm64.deb`，CI 内校验 `Architecture: arm64` 与 ELF 架构并做干净 HOME 验收。**待推送触发 CI 真跑验证**（当前 Linux x64 容器无 arm64 交叉工具链与 WebKitGTK 开发包）。 |
| Windows NSIS (x64) | 2026-12-21 首次全绿（run 50697384199，983eca8）：门禁 → Tauri 壳 cargo 真编译 → NSIS 真编译（安装器 29.21 MB、便携 zip 47.22 MB）→ 静默真装 → 注册表用户 PATH 有 `bin\`、没根目录 → 只用注册表组 PATH，`nexuscore` 解析到 `bin\nexuscore.cmd` → 干净 HOME 验收 13/13 → 静默卸载后 PATH 干净。 |
| Windows NSIS (arm64) | 已接入 `build-windows.yml` 的独立 job `build-windows-arm64`（`windows-11-arm`，不改 `build-windows-x64`）；`build-windows.ps1 -Arch arm64 -CargoTarget aarch64-pc-windows-msvc` 与 `nexuscore.nsi`（`PRODUCT_ARCH`）支持原生 ARM64 打包并校验 `NexusCore.exe` 与随包 `node.exe` 的 PE Machine 头为 `0xAA64`。**待推送触发 CI 真跑验证**（私有仓库需开启 ARM64 larger runner）。 |
| macOS .dmg / -app.zip (arm64 + x64) | 已新增 `build-macos.yml`（`macos-15` Apple Silicon + `macos-15-intel` Intel x86_64；`macos-13` 已于 2025-12-04 退休）与 `scripts/package/build-macos.sh`、`packaging/macos/{nexuscore,install-cli.sh}`。未配置 Apple 证书时执行 **ad-hoc 签名**（满足 Apple Silicon AMFI 启动要求），但会触发 Gatekeeper 提示（需右键打开或 `xattr -dr com.apple.quarantine`）。解锁正式分发需 Apple Developer Program（$99/年）+ Developer ID Application 证书 + `notarytool` 公证 + `stapler` 装订。**待推送触发 CI 真跑验证**。 |

## 签名方案（8.4 / 阶段 9）

- **全流程文档与公钥保管**：见 [RELEASE_SIGNING.md](./RELEASE_SIGNING.md)；公开验签公钥已入库 [release-ed25519.pub](../packaging/signing/release-ed25519.pub)（指纹 `c3a37179642a7e88`），私钥绝不进仓库不进日志。
- **统一发布签名工具**：[sign-release.mjs](../scripts/package/sign-release.mjs)（Node 内置 Ed25519，零外部依赖）支持 `keygen`（拒绝写入 Git 工作树）、`fingerprint`、`sign`、`verify`、`sign-release`（自动生成确定性 `SHA256SUMS`、逐包 `.sig.json` 与签名版 `update-manifest.json` 并自验）和 `verify-release`。支持 `--private-key-env` 供 CI 从 Secret 内存读取私钥。
- **CI 接线**：`build-linux.yml` 与 `build-windows.yml` 均已接 Ed25519 签名与库内公钥复验；`build-windows.yml` 同时预留可选 `signtool` Authenticode 签名步。
- **macOS 代码签名与公证（Gatekeeper）**：**阻塞**（无 Apple Developer Program 成员资格与 Developer ID Application 证书）。当前 `build-macos.yml` / `build-macos.sh` 无证书时默认执行 ad-hoc 签名并校验通过，但会触发 Gatekeeper 提示；配置 `APPLE_CERTIFICATE_P12_BASE64`、`APPLE_CERTIFICATE_PASSWORD`、`APPLE_SIGNING_IDENTITY`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID` 后自动走正式签名与 `notarytool` 公证 + `stapler` 装订。
- **Windows 代码签名证书（Authenticode）**：**阻塞**（无商业 OV/EV 证书或 Azure Trusted Signing 账号），解锁条件见 [RELEASE_SIGNING.md](./RELEASE_SIGNING.md)。
- **当前历史 CI 包状态**：历史 run 产物尚未补签（仍标 `signed: false`），配置 `NEXUSCORE_RELEASE_ED25519_PRIVATE_KEY` Secret 后新构建自动签名。

## 还没验的（如实）

- Windows 10/11 虚拟机普通权限、中文用户名、无 Node 的完整矩阵（向导 →
  一键安装一家 → 登录 → 首个真实会话 → 双开聚焦 → 覆盖更新保数据 →
  卸载保留/删除两条路）。CI runner 是管理员、英文用户名、预装一堆工具，
  它证明不了中文用户名和 WebView2 缺失那几格；**当前云端环境无 Windows 真机/虚拟机，如实标阻塞**。
- 桌面窗口本身在 CI 里没打开过：Tauri 壳真编译、真装，但无头 runner 上
  没人看过窗口长什么样，单实例聚焦也没在真机上双击验过。
- 两个带 tag 的构建之间覆盖安装和迁移失败回退，还没走过（单库 v19→v22 升级与快照回滚已在 9.8 `stage9-upgrade-uninstall.test.ts` 验证）。
- AppImage：本地云端容器无 `appimagetool`、`cargo`/`rustc` 和 `libwebkit2gtk`，无法在此真打出最终 `.AppImage`；`build-linux.sh` 已通过 `bash -n` 语法检查，待 Linux CI runner 装入 `appimagetool` 后实跑产出。
- 仓库外初始自签私钥（`~/.nexuscore-secrets/nexuscore-release/release-ed25519.key`，`0600`）已于 2026-12-22 与库内公钥（指纹 `c3a37179642a7e88`）完成复验（`sign-release` exit 0、`verify-release` exit 0 / 6 checks、1 字节篡改 exit 1、零私钥泄露）；正式托管到 CI Secrets 与历史 CI 包补签仍待处理。
- **2026-12-22 打包脚本修复与本机容器阻塞**：
  - 修复 `scripts/package/build-linux.sh` 两处隐患：① `DEBIAN/control` 未加引号 heredoc 中的 `` `nexuscore` `` 反引号改为普通文本（避免构建机 PATH 存在 `nexuscore` 时误执行）；② AppImage 分支未定义 `$ICON_SRC`（`set -u` 下必崩）改为 `apps/desktop/src-tauri/icons/icon.png`。
  - 本机容器无法打出新 `.deb` / `.AppImage` / Windows NSIS：缺 `pnpm`、`libwebkit2gtk-4.1-dev` / `libgtk-3-dev`（运行时重启后 `/tmp/nxc-deps` 已清空）、`appimagetool`、`makensis` 与 Windows 宿主；且容器 `/usr/bin/node` 为 `v24.22.1`，低于 `dsh 0.3` 交集下限 `^24.22.3`（`npm` 亦位于 `/opt/hatch-image/bin/npm` 而非 `node` 同级目录）。本次收口未推送远端，故未触发新 HEAD 的 CI 打包；历史全绿 CI run（`50699032412` / `50697384199`）仍对应 `983eca8`。

版本策略：语义化版本 + `v*` tag + `CHANGELOG.md`，tag 构建的 build-info
commit 应该等于 tag 指向的 commit。首个正式 tag 还没打，版本号和首发口径
等青柠拍板；仓库现在是 0.1.0，不要在文案里叫它 v1.0。
