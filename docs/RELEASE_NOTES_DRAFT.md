# NexusCore 发布说明草稿（未发布 / Draft — 待青柠拍板版本号）

> **状态**：草稿，尚未打 tag、尚未发布。仓库当前 `package.json` 版本为 `0.1.0`，**切勿在对外文案中称为 v1.0**。正式版本号、发布渠道与首发口径待青柠拍板后，再将定稿移入 `CHANGELOG.md` 并切 `v*` tag。

- **草稿日期**：2026-12-22
- **代码分支**：`nexuscore-backend-stage8`（本地收口，未推送）
- **合并基线**：视图线 `nexuscore-real-product`（`5a26a55`）已合入（`b8d03c6`）

---

## 中文摘要

### 新增与整合功能

1. **三套内置主题与桌面感官体验**：合入 Plain / Ember / Abyss 三主题（含 Ember 启动影片、时段光轨、指针跟随、扫描转场与七音音频）；UI 包文件路由与桌面网关补齐单区间 `Range` / `206` / `416`、`If-Range` 与媒体 MIME 支持。
2. **控制平面与新增工作台视图**：
   - **额度中心**：窗口用量来源标注（官方 / 手动 / 估算 / 未知）、跨天冷却倒计时与手动提前解除。
   - **分工规则**：按任务类型与路径 glob 选择执行器、模型与成员，支持新建、编辑、删除与试匹配。
   - **团队身份与核验**：成员身份指纹查看、令牌轮换（仅显示一次）与消息摘要核验。
   - **安全与资源**：进程沙箱能力展示与金丝雀核验；后台资源档位（自动 / 低配 / 均衡 / 性能）。
   - **手机只读视图与首次引导**：视口宽度 `≤ 680px` 自动切换无审批/录入按钮的只读状态页；首次向导复用实例登录、主题选择与新建会话。
3. **系统托盘、三平台开机自启（默认关）与可恢复全局暂停**：
   - 接入原生托盘图标（空闲 / 在跑 / 等审批 / 冷却 / 未知 / 已暂停六态）与关闭主窗口策略（隐藏到托盘或退出；未挂载托盘时关闭即退出）；开机自启在三平台均**默认关闭**。
   - 新增**可恢复的全局暂停**（`GET/POST /api/v1/runtime/pause`、`POST /api/v1/runtime/resume`、CLI `runtime pause-status|pause|resume`、托盘菜单「暂停全部 / 恢复全部」与设置页卡片）：**不取消**正在运行的轮次，只冻结团队 worker、使命 worker、定时唤醒、记忆自动化、额度冷却自动续跑与会话排队自动排空；显式人工发消息、审批、紧急停止、安装与备份不受影响，与 C6 紧急停止相互独立。
4. **CLI 与双语手册**：新增 3 条全局暂停命令并重生成覆盖盘点与中英手册——共 **404 条命令（A 379 / B 11 / C 14）、394 条 `/api/v1` 路由（仅 4 条刻意未覆盖）**。
5. **发布签名链路（Ed25519）**：统一发布签名工具 [sign-release.mjs](../scripts/package/sign-release.mjs)（零外部依赖）、公开验签公钥 [release-ed25519.pub](../packaging/signing/release-ed25519.pub)（指纹 `c3a37179642a7e88`）及 Linux / Windows CI 签名与复验接线。
6. **打包脚本修复**：修复 `scripts/package/build-linux.sh` 中 `DEBIAN/control` 未转义反引号与 AppImage 分支未定义 `$ICON_SRC` 两处隐患。
7. **跨家适配器与安全加固**：冻结跨家 Usage 口径；补齐 Codex（`0.164.0-alpha.9` 与 `0.179.0` 完整发行包 `tool_bridge`）、agy `1.6.1` 会话级 MCP 白名单工具桥与 Hermes `1.0.6` 回归证据；C13 无明文 keyed SimHash/MinHash 指纹墓碑与 Linux 取消子进程组/脱离后代有界回收。

### 迁移与数据目录影响

- 数据目录仍默认 `~/.nexuscore`；卸载、覆盖安装默认**保留数据**（Linux purge 与 Windows 静默卸载均不删；仅 Windows `/S /PURGEDATA` 删除）。
- 新增 `app_kv` 键 `runtime.global_pause` 保存全局暂停状态（重启后保持；记录损坏时按安全方向失败关闭为 `paused: true`）。
- 既有 SQLite v19 → v22 升级与快照回滚由 `stage9-upgrade-uninstall.test.ts` 覆盖。

### 当前验证数字（2026-12-22，全部离线 / mock 接线）

- `@nexuscore/contracts`：typecheck / build PASS，**162/162 pass**（56 suites，0 fail，0 skip）
- `scripts/probes/probes.test.mjs`：**20/20 pass**（0 fail，0 skip）
- `@nexuscore/renderer`：typecheck / build PASS，**34/34 文件 = 334/334 pass**（0 fail，0 skip）
- `@nexuscore/gateway`：typecheck PASS，**13/13 pass**（0 fail，0 skip，含真实 `renderer/dist` 与 W4 `Range`/`206`/`416`）
- `@nexuscore/server`：typecheck / build PASS（含三主题打包），**119/119 文件 = 1,207 tests：1,206 pass / 0 fail / 0 cancelled / 1 skipped**（唯一 skip：`d10-fault-injection.test.ts` 只读库测试，因容器 `root` 绕过 POSIX 权限位；CI 非 root 会真跑）
- Ed25519 签验链路复验：仓外私钥（`0600`）+ 库内公钥（`c3a37179642a7e88`），`sign-release` exit 0、`verify-release` exit 0（6/6）、1 字节篡改 exit 1、零私钥泄露

### 已知阻塞与未验证项（如实声明）

- **执行器整家验证状态**：以 [capability-matrix.ts](../packages/contracts/src/capability-matrix.ts) 为唯一来源，当前**无任何真实执行器被标为端到端全量 verified**（如 Codex `0.179.0` 仅复跑 `tool_bridge`，resume/cancel/tool_approval/memory_takeover 未按新版本复跑）。
- **Windows Authenticode 代码签名**：**阻塞**（缺商业 EV/OV 代码签名证书或 Azure Trusted Signing 账号；未消除 SmartScreen 提示）。
- **正式私钥托管与历史包补签**：GitHub Actions `NEXUSCORE_RELEASE_ED25519_PRIVATE_KEY` Secret 尚未配置，历史 CI 包仍为未签名。
- **新 HEAD 安装包未重打**：本机容器缺 `pnpm`、`libwebkit2gtk-4.1-dev`/`libgtk-3-dev`（重启后 `/tmp/nxc-deps` 已清空）、`appimagetool`、`makensis` 与 Windows 宿主，且容器 `/usr/bin/node`（`v24.22.1`）低于 `dsh 0.3` 交集下限 `^24.22.3`；同时按要求未推送远端，故未触发新 HEAD 的 CI `.deb` / NSIS 构建（历史全绿 CI run `50699032412` / `50697384199` 对应 `983eca8`）。
- **桌面壳实机验证**：`tray.rs` / `main.rs` 已通过 `rustfmt --edition 2021 --check` 与 Tauri `2.11.1` API 签名/Send+Sync 核对，但重启后缺少 `gdk-3.0.pc`，本轮 `cargo check --locked --offline` 在 `gdk-sys` 阻塞；原生托盘图标/菜单、开机自启登录后最小化、Windows 10/11 普通权限与中文用户名矩阵仍待真机验证。

---

## English Draft Summary

**Status:** Unreleased draft. Repo version is `0.1.0`; **do not call it v1.0**. Version, tag, and public launch notes await sign-off.

- **Highlights:** Merged Plain / Ember / Abyss themes, quota center, dispatch rules, team identity rotation & message verification, process sandbox canary, background resource profiles, ≤680px read-only mobile view, onboarding wizard, native tray & opt-in autostart (off by default), **reversible global pause** (`GET/POST /api/v1/runtime/pause`, `POST /api/v1/runtime/resume`, CLI `runtime pause-status|pause|resume`, tray menu toggle & Settings card — holds background workers and auto-drain without cancelling in-flight turns, independent from emergency stop), Ed25519 release-signing chain (`c3a37179642a7e88`), and `build-linux.sh` fixes (`DEBIAN/control` backticks & undefined `$ICON_SRC`).
- **CLI docs:** **404 commands (A 379 / B 11 / C 14)** across **394 `/api/v1` routes** (4 intentionally uncovered).
- **Offline verification (2026-12-22):** `contracts` **162/162**, `probes` **20/20**, `renderer` **34 files / 334/334**, `gateway` **13/13**, `server` **119 files / 1,206 pass, 0 fail, 1 skipped** (`d10` root POSIX permission skip). Ed25519 sign/verify/tamper check passed with zero key leakage.
- **Open blockers:** No executor marked fully verified end to end; Windows Authenticode blocked without commercial EV/OV cert or Azure Trusted Signing; `NEXUSCORE_RELEASE_ED25519_PRIVATE_KEY` not yet hosted in CI; fresh `.deb` / AppImage / NSIS installers not rebuilt for this unpushed HEAD; post-restart `cargo check` blocked on missing `gdk-3.0.pc`; native tray and Windows clean-machine / Chinese-username matrices remain unverified.
