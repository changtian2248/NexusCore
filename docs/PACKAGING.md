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
- 关掉桌面窗口就是停：服务端和正在跑的使命一起停。现在不驻留托盘、
  不开机自启（等拍板）；想让任务继续跑，在终端里用 `nexuscore` 拉起服务端。

## 验收真跑了什么

两个 build workflow 都含「真装 + 干净 HOME 验 CLI」步
（`scripts/package/verify-cli-install.mjs`，只认 PATH 上的 `nexuscore`）：
version 并断言构建 commit 在包里 → 中英 help → 服务端没起时 status 退出 5 →
建 mock 会话（CLI 自拉起服务端）→ 发一条等回复 → 列表和账本 → 首次使用
状态 → 再 start 不开第二个 → 停服务端。mock 是离线模拟执行器，这里验的是
安装和 CLI 接线，不冒充真实执行器端到端。

| 平台 | 记录 |
|---|---|
| Linux .deb | 2026-12-21 首次全绿（run 50689918447；983eca8 复跑 run 50699032412，验收 13/13、SHA256 校验过、dirty=false）：干净 runner 构建、真装、卸载后 `/usr/bin` 干净。此前这份脚本只做过 `bash -n`。 |
| Windows NSIS | 2026-12-21 首次全绿（run 50697384199，983eca8）：门禁 → Tauri 壳 cargo 真编译 → NSIS 真编译（安装器 29.21 MB、便携 zip 47.22 MB）→ 静默真装 → 注册表用户 PATH 有 `bin\`、没根目录 → 只用注册表组 PATH，`nexuscore` 解析到 `bin\nexuscore.cmd` → 干净 HOME 验收 13/13 → 静默卸载后 PATH 干净。此前 workflow 从没跑过一次，首跑连拆四颗雷：CLI 判死忙服务端、runner 没预装 NSIS、随包检查吃不了 Windows 绝对路径、验收脚本没给带空格参数加引号。 |

## 签名方案（8.4）

- **当前制品状态**：CI 产出的 `.deb` / NSIS 仍为未签名制品（`signed: false`），旁边附 `SHA256SUMS`。
- **统一分离签名工具**：新增 [sign-release.mjs](../scripts/package/sign-release.mjs)（Node 内置 Ed25519，零外部依赖）：
  - `node scripts/package/sign-release.mjs keygen <out-dir>` 生成发布密钥对（私钥权限 `0600`、严禁入库；只输出 16 位公钥指纹）。
  - `sign <priv> <file>...` 产出 `<file>.sig.json`（含 `algorithm`、`sha256`、`signer_fingerprint`、`signature_base64`、`signed_at`）。
  - `verify <pub> <file>...` 同时校验哈希、指纹和 Ed25519 签名，任意篡改即退出码 `1`。
- **后续平台原生签名路径**：
  - Linux：GPG detached signature（`gpg --armor --detach-sign`）或 CI OIDC/cosign，配合上述 Ed25519 `.sig.json` 双轨验证。
  - Windows：正式发版前申请代码签名证书走 `signtool` / Azure Trusted Signing（需付费证书，未申请前如实标未签名）。

## 还没验的（如实）

- Windows 10/11 虚拟机普通权限、中文用户名、无 Node 的完整矩阵（向导 →
  一键安装一家 → 登录 → 首个真实会话 → 双开聚焦 → 覆盖更新保数据 →
  卸载保留/删除两条路）。CI runner 是管理员、英文用户名、预装一堆工具，
  它证明不了中文用户名和 WebView2 缺失那几格；**当前云端环境无 Windows 真机/虚拟机，如实标阻塞**。
- 桌面窗口本身在 CI 里没打开过：Tauri 壳真编译、真装，但无头 runner 上
  没人看过窗口长什么样，单实例聚焦也没在真机上双击验过。
- 两个带 tag 的构建之间覆盖安装和迁移失败回退，还没走过（单库 v19→v22 升级与快照回滚已在 9.8 `stage9-upgrade-uninstall.test.ts` 验证）。
- AppImage：本地云端容器无 `appimagetool`、`cargo`/`rustc` 和 `libwebkit2gtk`，无法在此真打出最终 `.AppImage`；`build-linux.sh` 已通过 `bash -n` 语法检查，待 Linux CI runner 装入 `appimagetool` 后实跑产出。
- 正式发布密钥尚未生成/托管到 CI Secrets，当前未对历史 CI 包补签。

版本策略：语义化版本 + `v*` tag + `CHANGELOG.md`，tag 构建的 build-info
commit 应该等于 tag 指向的 commit。首个正式 tag 还没打，版本号和首发口径
等青柠拍板；仓库现在是 0.1.0，不要在文案里叫它 v1.0。
