# 本机执行器清单（M0，只读元数据）

> 日期：2026-12-17。只记录路径是否存在和文件大小。**没有**打开任何凭据文件，**没有**执行 harness（含 `--version`）。
> 大小来自 `stat`。登录态只写存在 / 不存在。

工作区：`C:\chang_tian_\NexusCore`。隔离安装在 `.probe/`（已写入 `.gitignore`）。

## 已在本机的执行器

| 名字 | 入口 | 版本怎么知道 | 登录态文件 |
|---|---|---|---|
| cc-haha sidecar | `C:\Users\Administrator\.local\share\cc-haha-cli\claude-sidecar-x86_64-pc-windows-msvc.exe`（size=135822336） | 不跑 `--version`。旁边有 `rg.exe`（size=4266496）、`start-server.cmd` | `~\.claude\cc-haha\grok-oauth.json` 存在（size=1649，未读）；`providers.json` 存在（size=15245，未读）；`settings.json` 存在（size=1405，未读）；`official-accounts\index.json` 存在（size=935，未读） |
| cc-haha shim | `C:\Users\Administrator\.local\bin\cc-haha.cmd`（size=413）。同目录还有 `cc-haha-server.cmd`、`claude-haha.cmd` | 手册：`C:\chang_tian_\cc-haha改进\cc-haha CLI 使用手册.md` | 同上，共用 `~\.claude\cc-haha\` |
| codex | shim：`%APPDATA%\npm\codex.cmd`（size=341）、`codex.ps1`。原生 exe：`%APPDATA%\npm\node_modules\@openai\codex\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\bin\codex.exe`（size=389464880） | `@openai/codex/package.json` → `0.177.4`；平台包 version 字段 `0.177.4-win32-x64` | `~\.codex\auth.json` 存在（size=4143，未读）；`~\.codex\config.toml` 存在（size=3145，未读） |
| antigravity | `%LOCALAPPDATA%\agy\bin\agy.exe`（size=310732544）。目录里只有这一份文件 | **不能**从旁边文件读出版本。工单 / `docs/ROADMAP.md` 写 1.5.32，本轮未证实 | `~\.gemini\antigravity-cli` 目录存在（未列内容、未读 token）。任务书记录账号 403，本轮未复测 |
| hermes（旧 runtime，只读） | `C:\chang_tian_\Hermes改进\unpacked\runtime\hermes-agent-cn-runtime-win32-x64.exe`（size=39936）+ `entry.py`（size=2036）+ `_internal\hermes_cli` + `_internal\tui_gateway` | 没有当全局 CLI 安装。版本不跑 `--version` | 不探测旧 Hermes 用户目录。`entry.py` 在未设置 `HERMES_HOME` 时会指向 `C:\chang_tian_\Hermes改进\hermes-home`，探测必须自己设 |

官方 claude-code：**未安装**。`Get-Command claude` 无结果。`~\.claude\.credentials.json` 不存在。`cc-haha.cmd` 不是它。

Node：本轮 `node -v` 为 `v26.13.1`（任务书写的是 v24.15.0，以本次 shell 为准）。dsh 0.3 的 engines 要求 `^24.22.3 || >=26.13.1`，当前解释器满足 0.3 的下界；0.2 要求 `>=24.9.0`。mcode 要求 `>=22.19 <23 || >=24 <27`，当前也满足。都还没跑过对应 bin。

## 登录态（只写存在）

| 路径 | 状态 |
|---|---|
| `~\.claude\cc-haha\grok-oauth.json` | 存在，未读 |
| `~\.claude\cc-haha\providers.json` | 存在，未读 |
| `~\.codex\auth.json` | 存在，未读 |
| `~\.claude\.credentials.json` | 不存在 |
| `~\.minimax\auth.json` | 不存在 |
| `~\.minimax\config.yaml` | 存在（size=6473，未读） |
| `~\.dsh` | 不存在 |
| `~\.gemini\antigravity-cli` | 目录存在，未读 |

## 未安装的全局 CLI

| 名字 | 说明 |
|---|---|
| dsh | 全局没有。三个版本只在 `.probe/dsh-0.1.7-rc.2`、`.probe/dsh-0.2.2-rc.5`、`.probe/dsh-0.3.0-rc.3`，包名 `@deepseek-ai/dsh`，版本见目录名，bin `lib/bin.js` |
| mcode | 全局没有。`Get-Command mcode` 无结果。隔离副本 `.probe/mcode`，`@minimax-ai/code@0.8.8`，bin `cli.js` |
| hermes | 没有独立的全局 `hermes` 命令。只有上面的旧 unpacked runtime |

npm 全局 `node_modules` 顶层只有 `@openai`（codex）和 `pnpm`。没有 `@deepseek-ai`、`@minimax-ai`、`@anthropic-ai`。

## `.probe/` 安装（读 package.json，未跑 bin）

| 路径 | name | version |
|---|---|---|
| `.probe/dsh-0.1.7-rc.2` | `@deepseek-ai/dsh` | `0.1.7-rc.2` |
| `.probe/dsh-0.2.2-rc.5` | `@deepseek-ai/dsh` | `0.2.2-rc.5` |
| `.probe/dsh-0.3.0-rc.3` | `@deepseek-ai/dsh` | `0.3.0-rc.3` |
| `.probe/mcode` | `@minimax-ai/code` | `0.8.8` |

安装时 npm 提示若干依赖的 install script 未纳入 allowScripts（`node-pty`、`koffi`、`protobufjs`、`dsh-subprocess-local`、`better-sqlite3`、`@minimax-ai/code` 的 `verify-native-install.mjs`）。这些脚本**没有**被批准执行。原生模块可能不完整；本轮本来也不许跑 bin。

磁盘占用（`du -sh`）：dsh 0.1 约 506M，0.2 约 1.3G，0.3 约 739M，mcode 约 299M。
