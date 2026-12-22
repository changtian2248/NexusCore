# NexusCore · 枢核工作台

**简体中文** · [English](README.en.md)

把多个 AI 编程执行器（harness）收进一个工作台，统一会话、事件和调度。
后端已接入模拟执行器、cc-haha、dsh、minimax-code、antigravity、claude-code、codex 与 hermes；桌面端前端已重做为全新工作台界面：5 个工作空间（会话 / 使命 / 记忆 / 演化 / 设置）、命令面板、UI 包中心与外观设置（见下文「UI 重做」，2026-12-20）。七家真实 harness 当前验证轴全部未验证（`codex`/`cc-haha` 在旧路径上有真实运行记录，原始证据没入库，只算历史，见下文「当前状态」和 `docs/VERIFICATION_GOVERNANCE.md`）。

> **2026-12-22 阶段 8/9 收口更新（未发布，当前版本 `0.1.0`，待拍板正式版本号）**：
> - 已合入视图线（额度中心、分工规则、团队身份指纹与消息核验、进程沙箱与金丝雀核验、后台资源档位、原生系统托盘 UI、≤680px 手机只读视图、首次引导向导及 Plain / Ember / Abyss 三主题），并补齐**可恢复的全局暂停**（`GET/POST /api/v1/runtime/pause`、`POST /api/v1/runtime/resume`、CLI `runtime pause-status|pause|resume`、托盘菜单「暂停全部 / 恢复全部」与设置页卡片）。全局暂停不取消在跑轮次，只冻结后台调度与自动续跑，与 C6 紧急停止相互独立。
> - CLI 覆盖与双语手册已重生成：**404 条命令（A 379 / B 11 / C 14）、394 条 `/api/v1` 路由（仅 4 条刻意未覆盖）**。
> - Ed25519 发布签名与验签全流程已打通（公开验签公钥 [release-ed25519.pub](packaging/signing/release-ed25519.pub)，指纹 `c3a37179642a7e88`）；Windows Authenticode 代码签名仍因缺少商业 EV/OV 证书或 Azure Trusted Signing **阻塞**。发布说明草稿见 [RELEASE_NOTES_DRAFT.md](docs/RELEASE_NOTES_DRAFT.md)。
>
> **2026-12-20 C9/C1 更新**：会话记忆现在有四个由服务端强制的模式（默认 / 本次不读取 `no_read` / 本次不生成 `read_only` / 完全无记忆），私有和关了记忆的会话默认不进备份，删会话会连带清事件、记忆来源和带原文的任务。身份上，记忆工具要求服务端签发的每会话凭据（自报头不再算数，无凭据就是 401），网关要求桌面凭据并校验 Host/Origin，同一个数据目录只能有一个运行时。**远程模式已禁用**，下面 M6/CT6 段落里关于远程和 13 条网关测试的描述是当时的历史记录，不是当前可用功能；见使用手册 §2.6 和 §7.1。

## 环境

- Node.js ≥ 24（内置 `node:sqlite`；CI 和安装包随包 Node 都在 24 上验，随包版本还要满足已知执行器的 engines 交集）
- pnpm 12

## 安装与命令

```bash
pnpm install
pnpm check        # 一条命令全检查：类型检查 + 四套测试（含组件与 gateway）+ 构建
pnpm smoke        # 跨平台冒烟（真实后端 + Vite 代理 + 离线兜底）
pnpm typecheck    # 全仓类型检查
pnpm test         # 全仓测试（离线，可重复）
pnpm build        # 编译
pnpm dev          # 启动服务端
```

干净副本（无 dist）直接 `pnpm check` 就行，前置构建都接好了。CI 在 push/PR 上
用同一条命令跑 Linux + Windows 两个 runner；分支保护还没开，详见 `docs/CI.md`。

只动服务端：`pnpm --filter @nexuscore/server <脚本>`。

## 命令行 / CLI

桌面 UI 只是壳，实际操作都有对应的 `nexuscore` 命令：两边调同一个服务端、
同一份数据，预算闸、审批和记忆强制只有一份实现。装完桌面，终端里直接就能用
（Linux 是 `/usr/bin/nexuscore`，Windows 安装器把 `bin\` 写进用户 PATH），
服务端没起时 CLI 会自己拉起一个。帮助和报错跟随系统语言。

```sh
nexuscore session create --harness mock --title "第一条"
nexuscore session send <会话 id> --wait 你好
nexuscore approval list
nexuscore doctor
```

命令手册只写在测试里真跑通过的命令，没真测的在覆盖表里标了等级和卡点：
[中文命令手册](docs/CLI_命令手册_zh-CN.md) · [English CLI manual](docs/CLI_MANUAL_en.md) ·
[覆盖盘点](docs/CLI_COVERAGE.md)

The desktop UI is only a shell. Every real operation has a `nexuscore` command,
and both surfaces talk to the same server and the same data, so the budget
gate, approvals and memory enforcement exist exactly once. Installing the
desktop puts the CLI on your PATH, the CLI starts a server when none is
running, and its help follows your system language.

## 启动

```bash
pnpm --filter @nexuscore/server dev
```

stdout 打印一行 `nexuscore server listening on http://127.0.0.1:<port>`，不含 token。
token 在 `<数据目录>/runtime/server.json`。

## 环境变量

| 变量 | 默认 | 作用 |
|---|---|---|
| `NEXUSCORE_PORT` | `43110` | 监听端口，只绑 `127.0.0.1` |
| `NEXUSCORE_DATA_DIR` | `~/.nexuscore` | 数据库与 `runtime/server.json` 的位置 |
| `NEXUSCORE_AUTH_TOKEN` | 每次启动随机生成 | 固定 token，不设则写入 `server.json` |
| `NEXUSCORE_LOG` | 关 | 设为 `1` 才打印请求日志 |

端口被占用时，服务打印原因并以非 0 退出。

## 目录

```
apps/server            @nexuscore/server    HTTP + WebSocket + SQLite + 执行器（mock、cc-haha、dsh、mcode、antigravity、claude-code、codex、hermes）
packages/contracts     @nexuscore/contracts 契约 v1：zod schema、类型、错误码
docs/contracts         API_v1.md
```

## 当前状态

- 契约 v1 已实现：会话、执行器描述、统一事件、REST、WebSocket 断线重连、鉴权、崩溃恢复。
- 执行器状态只认一份矩阵：`packages/contracts/src/capability-matrix.ts`（验证轴 + 十项能力等级），界面和 API 都从它出，本文不另写一份。2026-12-20 A1 落地时，七家真实执行器（`cc-haha`、`dsh`、`mcode`、`antigravity`、`claude-code`、`codex`、`hermes`）**验证轴全部未验证**：适配器代码和假进程夹具测试都有，夹具只算回归，不算适配通过。`codex`（2026-12-18）和 `cc-haha`（2026-12-19）在旧代码路径上有过真实运行记录，但原始证据没入库、之后路径又改过，所以只算历史，记在矩阵的 `historical_note` 里。`mock` 是离线模拟演练执行器，默认不在正式列表、不是任何功能的默认值、永不推荐。未验证的真实执行器可以直接试，界面会把警告摆在运行之前；`ready` 和「推荐」只给真实端到端通过的家，目前没有。规矩见 `docs/VERIFICATION_GOVERNANCE.md`。A2 的七家零成本探针证据已入库（`docs/evidence/a2-probes/`，122 个场景，录的是无凭据/假凭据/坏参数/被杀这些真实失败形态），但探针推翻了好几处适配器的假设（见 `docs/HARNESS_SHAPES.md` 的 A2 标注），所以它证明的是「真 CLI 长什么样」，不等于「适配器过关」——验证轴照旧全部未验证，谁都不许凭这批证据抬等级，要抬得等适配器按证据改完再复跑。
- 桌面端（前端 + Tauri 壳 + 本地同源网关）、团队运行时、使命/记忆/演化（CT0–CT6）、设置与安装/备份（M5）、Windows 安装器与便携包（M6）都有代码和离线测试，但完成度参差不齐：控制平面和多条端到端路径没收口，真实执行器上的长链路没真测过，安装包没在干净机器上装过。下面各节是各阶段当时的记录，读的时候以本节和能力矩阵为准，阶段记录里的「完成」不等于真实验收通过。

## 执行器

`cc-haha` 只读探测 sidecar / shim 与登录文件是否存在，不执行 `--version`。
发消息时拉起 sidecar（或回退 `cc-haha.cmd`），argv 为 `-p`、`--model`、可选 `--effort` / `--permission-mode` / `--resume`，再加 `--verbose --output-format stream-json`。
M1 不注入供应商环境变量、密钥或 `--settings`，沿用用户 cc-haha 自己的当前配置；provider 注入留到 M5。
`--resume <id>` 按规格拼接，拼写待真测（手册写的是 `-r`）。
超长 prompt 写到数据目录的临时文件，以 `-p @文件` 传入，结束后删除。

`dsh` 按槽位文件选版本，不执行 `--version`。槽位写在 `<数据目录>/harness/dsh/slots.json`：

```json
{
  "slots": [
    {
      "id": "dsh-0.3.0-rc.3",
      "label": "DSH 0.3",
      "root": "<安装目录>",
      "dsh_home": "<DSH_HOME>",
      "default_profile": "headless"
    }
  ]
}
```

`root` 可以是含 `node_modules/@deepseek-ai/dsh` 的目录，也可以是包目录本身。版本读该包 `package.json`，入口用 `bin.dsh`（缺省 `lib/bin.js`）。
能力不看版本号，按槽位里实际安装的 `@deepseek-ai/dsh-headless` 静态读取（`detectDshCapabilities`，只读文件，不执行任何 dsh 进程）：`--json`、`--session-id`、`--permission-mode`、`--approval-policy`、`--add-dir`、事件 type 与 usage 键名风格。读不到 headless 包时才退回版本号，并在描述里注明「按版本号保守推断」。
发消息时 argv 为 `node <bin.js> --profile <profile> --json [--session-id <id>] [--permission-mode <mode>] -`，prompt 只写 stdin，环境变量只加 `DSH_HOME`。旗只在检测到时才拼：没有 `--json` 的槽位直接拒绝且不启动进程；请求了权限模式但包里没有 `--permission-mode`，或带了 `harness_session_id` 但没有 `--session-id`，同样拒绝。
全量静态普查见 `docs/DSH_VERSION_MATRIX.md`（npm 上 55 个版本，2026-12-17）。三组：K0（0.0.1 … 0.1.5，没有 `--json`，不能无头运行）、K1（0.1.6 … 0.2.1，有事件流但没有权限旗）、K2（0.2.2-alpha.2 起，含 0.3.0，有权限旗）。`--permission-mode` 从 **0.2.2** 才出现，0.2.0 / 0.2.1 全线都没有；开放的取值是 `read-only` / `workspace-write` / `danger-full-access` / `plan-mode`。不在矩阵里的新版本照样按包内特征识别。
不传 `--model`、`--effort`、`--approval-policy`：模型与 effort 走槽位 profile（M5），approval-policy 行为待真测。
stdout 逐行解析 `--json` 的 NDJSON（`session` / `thinking` / `text` / `tool_call` / `tool_result` / `status` / `final` / `error`），未知 type 忽略。`step_end.usage` 的 camelCase 与 snake_case 都映射成统一 usage，按检测到的风格决定优先哪一种，并在 `final` 时发合计。

`mcode`（minimax-code）只读探测安装与登录态，不执行 `--version`。配置写在 `<数据目录>/harness/mcode/config.json`（可选）：

```json
{ "root": "<安装目录>", "data_dir": "<可选：mcode 数据目录>", "omit_model_flag": false }
```

`root` 可以是含 `node_modules/@minimax-ai/code` 的目录，也可以是包目录本身。版本读该包 `package.json`，入口用 `bin.mcode`（缺省 `./cli.js`）。未配置时只在 Windows 上探测 `%APPDATA%\npm\node_modules\@minimax-ai\code`。
登录只判存在：`<data_dir 或 ~/.minimax>/auth.json` 非空，或同目录 `config.yaml` 里有 `apiKey:` 键名（不读取、不返回其值）。
发消息时 argv 为 `node <cli.js> exec --input - --input-format json --output-format stream-json --permission <smart|full|off> [--session <id>] [--effort <e>] [--model <m>] --cwd <dir>`，stdin 写 `{"prompt":"…"}`。`ask` 直接拒绝且不启动进程。
`--model` 是否被 exec 接受【待真测】（README 示例有，exec 校验白名单里没有这个字面量）；`omit_model_flag: true` 时不传。不传 `--continue`（与 `--session` 互斥），不传 `--mode lightweight`。
只在配置了 `data_dir` 时设置 `MINIMAX_DATA_DIR`，否则沿用用户默认，不注入任何密钥。
stdout 逐行解析 `stream-json`：`item.reasoning` / `item.agent_message` 的 `contentDelta` 映射成推理与文本增量，`item.completed` 的全文 `content` 不重复发；`tool_call.toolCall` 取 `name` / `id`，结果取 `output`（完成时才发）。

`antigravity`（agy）只 stat exe 是否存在，不执行进程，版本恒为 `null`。默认 exe 是 `%LOCALAPPDATA%\agy\bin\agy.exe`。配置写在 `<数据目录>/harness/antigravity/config.json`（可选）：

```json
{ "exe": "<可选：agy.exe 路径>", "blocked": false, "blocked_reason": "<可选>", "mode": "accept-edits" }
```

`blocked: true` 时卡片为 blocked（未登录/被封，不 500），发消息直接 `HARNESS_BLOCKED` 且不启动进程。申诉入口 `antigravity.google.com/appeal`。未标 blocked 且 exe 存在时 `auth_state` 为 `unknown`（真实登录/403 探测待真测）。
模式只接受 `accept-edits` / `plan` / `auto`；effort 只接受 `none` / `low` / `medium` / `high` / `xhigh` / `max`。非法值或 prompt 超过 16000 字符都不启动进程。
发消息时 argv 为 `agy --output-format stream-json --mode <mode> [--model <m>] --print-timeout 840s [--effort <e>] [--conversation <id>] -p <prompt>`。所有旗都在 `-p` 之前，prompt 放最后。
stdout 逐行解析 `stream-json`：`init.conversation_id` 记会话；`step_update` 的 `agent_response.text_delta` 为文本，`tool` 的 `ACTIVE` / `DONE` 为工具调用与结果，`usage` 累计后在成功退出时发 `final:true` 合计。事件字段名按旧 runtime 读码，部分兼容键【待真测】。模型目录留到 M5。

`claude-code` 只读探测入口，绝不执行 `--version`，`version` 恒为 `null`。配置写在 `<数据目录>/harness/claude-code/config.json`（可选）：

```json
{ "exe": "<claude.exe 或 claude.cmd 的完整路径>" }
```

入口解析：`config.exe`（写了但文件不存在就当未安装，不再扫 PATH）→ `PATH` 上严格文件名 `claude.exe` / `claude.cmd`。`cc-haha.cmd`、`claude-haha.cmd` 不是它。登录只 stat `~/.claude/.credentials.json` 是否存在且非空，不读内容（与 cc-haha 共用 `~/.claude`，不能据此当成已登录）。
`.cmd` / `.bat` 与 `.exe` 行为不同：`.cmd` 不走 stdin，prompt 一律写入 `<数据目录>/tmp/claude-code-<uuid>.prompt.txt`，经 `cmd.exe /d /s /c` 传 `-p @文件`（不用 `shell:true`，避免引号被解释两次）；`.exe` 在 16000 字符以内直接 `-p <prompt>`，超出同样走 `@文件`。临时文件结束后删除，删不掉不算轮次失败。
argv 为 `-p`、`--verbose`、`--output-format stream-json`、`--include-partial-messages`，再按需加 `--effort` / `--permission-mode` / `--model` / `--resume`。model、effort、permission_mode、session id 都有白名单，非法直接 `HARNESS_NOT_SUPPORTED` 且不启动进程。
stdout 逐行解析 stream-json：`stream_event` 的 `thinking_delta` / `text_delta` 汇到同一条推理/文本；`content_block_start` 的 `tool_use` 发工具调用。`assistant` 整段只在本轮还没见过任何增量时补发文本和推理，工具按 call_id 去重。`result.usage` 映射后 `final:true`；`is_error` 先发 usage 再失败。模型目录留到 M5（显式 model 仍传 `--model`）。
待真测：本机没有官方 `claude`，`--resume` 拼写、`stream_event` 与 `assistant` 的真实先后、`.cmd` shim 对 `@文件` 的接受情况都还没在真进程上核对。

`codex` 走 app-server JSON-RPC，不执行进程，版本从 `@openai/codex/package.json` 读。配置写在 `<数据目录>/harness/codex/config.json`（可选）：

```json
{ "exe": "<可选：codex.exe / codex.cmd / codex.js 路径>", "codex_home": "<可选：codex 数据目录，默认 ~/.codex>" }
```

入口解析：`config.exe`（写了但文件不存在就当未安装，不再回退）→ 全局 npm 包 `%APPDATA%\npm\node_modules\@openai\codex`（或 `NPM_CONFIG_PREFIX`），优先平台原生 exe（`node_modules/@openai/codex-win32-x64/vendor/.../codex.exe`），没有就用 `node` 加 `bin/codex.js` → `PATH` 上严格文件名 `codex.exe` / `codex.cmd`。登录只 stat `<codex_home>/auth.json` 是否存在且非空，不读内容。
协议按旧 Hermes 客户端只读核实（`agent/transports/codex_app_server.py` 与 `codex_app_server_session.py`，codex 0.125+）：换行分隔 JSON-RPC 2.0，启动 `codex app-server`，握手 `initialize` → `initialized` 通知 → `thread/start`（续接用 `thread/resume`，带 `threadId`）→ `turn/start`。`thread.id` 记到 `harness_session_id`。配置了 `codex_home` 时子进程带 `CODEX_HOME`。
`thread/start` 带 `cwd`、`sandbox`、`approvalPolicy: "never"`（续接 `thread/resume` 带 `threadId` + 同两字段）；`turn/start` 带 `threadId`、`input: [{type:"text", text}]`、`cwd`，有 model 加 `model`，有 effort 加 v2 协议字段 `effort`。通知映射：`item/agentMessage/delta` → 文本增量（按 `itemId` 去重：同一 item 的 `item/completed` 全文不再重复发），`item/reasoning/delta` → 推理增量（同样去重），`item/started` 的 `commandExecution` / `fileChange` / `mcpToolCall` → 工具调用，`item/completed` → 工具结果，`thread/tokenUsage/updated` 的 `tokenUsage.last` → `usage`（`final:true`），`turn/completed` 的 `status != completed` → 失败。轮次主循环在通道单次等待超时（默认 30s）后若子进程仍存活会继续等（长静默/传输回退不会被当成轮次结束）。
审批请求（`item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、`item/permissions/requestApproval`）当前没有交互界面，仍一律回 `{decision:"decline"}` 并发 `adapter.warning`（`NXC-HARNESS-APPROVAL_DENIED`）。取消先发 `turn/interrupt` 再结束进程树（win32 `taskkill /PID /T /F`；POSIX 以 `detached` 启动并 `kill(-pid, SIGKILL)` 杀进程组）。`permission_mode` 映射为 codex `sandbox`：`read-only` / `workspace-write` / `danger-full-access`，默认 `workspace-write`（未指定权限时也需能在会话工作区写文件、跑命令）；非法值在启动前 `HARNESS_NOT_SUPPORTED`。
已真测（2026-12-18，D-037，codex 0.177.4 npm + `gpt-6-luna` + `effort=max`）：真实轮次与 3 成员团队任务链成功，验证了长静默等待、`effort` 字段、沙箱写文件与命令执行、文本去重；详见 `docs/VERIFICATION_REAL_TEST_1.md`。已知：当前网络下 codex 先尝试 WebSocket 约 5 次超时（约 114s）后回落 HTTPS，每个新 app-server 进程都要付一次该等待。模型目录留到 M5。

`hermes` 把旧 Hermes runtime 当外部执行器，只读探测，绝不执行 `--version`，`version` 恒为 `null`。配置写在 `<数据目录>/harness/hermes/config.json`（可选）：

```json
{
  "root": "<Hermes runtime 目录，含 entry.py 与 _internal/>",
  "home": "<隔离的 HERMES_HOME 目录，不要用 ~/.hermes>",
  "python": "<可选：python.exe，缺省 <root>/python/python.exe，再不行用 PATH 上的 python.exe>",
  "channel": "gateway"
}
```

`channel` 缺省 `"gateway"`。`root` 或 `home` 没写、`root/entry.py` 不存在、python 找不到，都是 `not_installed`。登录只 stat `<home>/config.yaml` 是否存在且非空，不读内容；没有就是 `not_configured`。
`HERMES_HOME` 必须显式隔离：子进程只带这一份，不继承用户自己的 `~/.hermes`。
协议按旧 runtime 源码只读核实（`runtime/entry.py`、`_internal/tui_gateway/entry.py`、`transport.py`、`methods_session.py`、`methods_prompt.py`、`server.py`、`hermes_cli/_parser.py`），没有跑过其中任何一个文件。
gateway 通道（默认）启动 `python -m tui_gateway.entry`，`cwd` 是工作目录，环境变量加 `HERMES_HOME`、`PYTHONPATH=<root>/_internal` 加 `<root>`、`HERMES_NO_UPDATE_CHECK=1`、`PYTHONUTF8=1`、`PYTHONIOENCODING=utf-8`。换行分隔 JSON-RPC 2.0：等 `gateway.ready` → `session.create`（续接用 `session.resume`，参数 `session_id` 是已保存的会话 id）→ `prompt.submit`。`session.create` 有 model 就传 `model`，有 effort 就传 `reasoning_effort`（取值【待真测】）。
事件映射：`message.delta` → 文本增量，`thinking.delta` / `reasoning.delta` → 推理增量，`tool.start`（`tool_id` / `name` / `args`）→ 工具调用，`tool.complete`（`result`）→ 工具结果，`message.complete.usage` → `usage`（`final:true`；没有 usage 就不发），`status` 为 `error` / `failed` 或 `error` 通知 → 失败。未知通知忽略。取消先发 `session.interrupt` 再按 PID 结束进程树。任何 `permission_mode` 都直接 `HARNESS_NOT_SUPPORTED`，不启动进程。
chat 通道（`channel:"chat"`）走 `python <root>/entry.py chat --oneshot -q <prompt>`，stdout 纯文本收齐后发一条文本增量，没有流式、没有工具卡片，也不支持续接。非交互输出形态按 `hermes_cli/oneshot.py` 只读核实【待真测】。
待真测：真实 gateway 从未独立拉起（`python -m tui_gateway.entry` 会不会在没有桌面壳时卡住、`session.create` 会不会因为缺供应商配置直接失败，都还没在真进程上核对）。模型目录留到 M5。

接口细节见 `docs/contracts/API_v1.md`。

## 安装中心（后端）

端点（均需 Bearer）：`GET /api/v1/install/overview` 看每个执行器的安装方式与槽位；`GET/POST /api/v1/onboarding`（`/dismiss`）管首次引导；`GET /api/v1/install/catalog/:harness/versions` 查 npm 版本；`POST /api/v1/install/jobs` 发起安装，`GET /api/v1/install/jobs(/:id)` 查询，`POST …/cancel` 取消；`GET /api/v1/slots?harness=` 列槽位，`DELETE /api/v1/slots/:harness/:id`（`{purge}`）删除。进度通过 WS `{"type":"install.job","job":…}` 实时广播，不进事件表。

dsh 槽位目录：安装内容在 `<data_dir>/harness/dsh/slots/<id>`，独立 home 在 `<data_dir>/harness/dsh/homes/<id>`。磁盘阈值由 `NEXUSCORE_INSTALL_MIN_FREE_BYTES` 控制，默认 1.5GB。npm 调用带 `--ignore-scripts`，缓存独立放在 `<data_dir>/cache/npm`。

**一键安装**已支持 `dsh`（`@deepseek-ai/dsh`）、`mcode`（`@minimax-ai/code`）、`claude-code`（`@anthropic-ai/claude-code`）、`codex`（`@openai/codex`）：均用 npm `--ignore-scripts` 安装到 `<data_dir>/harness/<harness>/slots/<slot id>`（独立缓存 `<data_dir>/cache/npm`），安装后校验包内 `name` / `version` 与 `bin` 入口文件存在，再登记到 `<data_dir>/harness/<harness>/slots.json`；`cc-haha`、`antigravity`、`hermes` 仍只给手动安装指引（`POST /api/v1/install/jobs` 对它们返回 `NXC-INSTALL-NOT_ALLOWED`）。相关测试全部离线（假 fetch、假 npm、假磁盘、假杀进程），不联网、不真实安装；**真实 npm 安装与真实包入口可执行性仍待联网真测**。

### 多执行器槽位（2026-12-18）

- 通用槽位模型：`<data_dir>/harness/<harness>/slots.json`（`slots: [{ id, root, home（dsh 为 dsh_home）, default_profile, version, source, installed_at }]`）、槽位目录 `slots/<id>`、隔离 home `homes/<id>`；`GET /api/v1/slots?harness=<id>` 与 `DELETE /api/v1/slots/:harness/:id` 对所有可一键安装执行器通用。
- 适配器 `dsh`、`mcode`、`claude-code`、`codex` 的 `capabilities.slots` 为 `true`：会话的 `harness_slot` 可指定槽位；未指定时 `mcode`/`claude-code`/`codex` 的默认顺序为「显式 config → 第一个可用槽位 → 全局安装」，`dsh` 仍只认槽位；槽位不存在 / 包不完整会分别报 `NXC-HARNESS-EXEC_FAILED` / `NXC-HARNESS-NOT_INSTALLED`。
- `claude-code` 槽位里的 JS 入口用随包 node 启动（`launchSpec` 支持 `.js/.mjs/.cjs`）；`codex` 槽位复用包内原生 exe 或 `node + bin/codex.js`；`mcode` 槽位用 `node + cli.js`。

## 备份中心（后端）

把各执行器的设置、提示词、技能、记忆、插件、（可选）密钥与（可选）会话打包成一个 `.nxcbackup` 归档，用来换机或回滚。接口细节见 `docs/contracts/API_v1.md` 的「v1 追加：备份中心」。

备份目录布局：

```
<data_dir>/backups/<id>.nxcbackup     归档本体（魔数 NXCB）
<data_dir>/backups/<id>.meta.json     摘要元数据
```

恢复前会自动生成一份 `auto: "pre_restore"` 的预先备份，同样落在 `<data_dir>/backups/` 下，出问题可以直接回滚。

预设：

- `settings`：仅设置 + 提示词，不含密钥，不加密。
- `standard`：设置 + 提示词 + 技能 + 记忆。
- `full`：含插件与密钥，必须给不少于 8 个字符的口令，整包加密。
- `custom`：`custom_categories` 自选类别。
- 用户预设：`GET/POST/DELETE /api/v1/backup/presets` 增删改查「我的预设」（最多 20 个），内置三条不可删除。

当前限制：

- dsh 插件只给 `plugins_to_reinstall` 清单，不自动联网重装。
- 不写回外部真实配置；`payload/secrets/**` 只备份不恢复。
- 恢复会按备份内容写回 `<data_dir>/harness/<h>/slots.json`，其中 `dsh_home` 等是绝对路径，跨机恢复后可能仍指向源机路径；建议新机先重建槽位，或核对恢复预览里的警告。
- 导出只回文件字节，不暴露服务器绝对路径。

测试全部离线：临时 `NEXUSCORE_DATA_DIR` + 临时 `homeDir`，不联网、不读用户真实 home、不真实调用任何执行器。

## 团队运行时（后端）

把一个父会话变成一支团队：1 个 lead + 若干成员，各自绑定一个会话与执行器；成员之间通过**信箱**收发消息，任务板上按依赖推进，worker 负责投递、跑成员轮次、失败重试与自动回复。接口细节见 `docs/contracts/API_v1.md` 的「v1 追加：团队运行时」，规格见 `docs/TEAM_RUNTIME_SPEC.md`。

模块布局（`apps/server/src/teams/`）：

- `board.ts`：任务板纯函数（依赖规整、成环检测、状态推导与迁移、挑下一个 ready 任务）。
- `mailbox.ts`：信箱文件落盘、校验、隔离与修复。
- `service.ts`：`TeamService`——团队/成员/任务/消息/收件箱/事件/生命周期的全部业务规则。
- `worker.ts`：`TeamWorker`——`recover()` / `tick()` / `start()` / `stop()`，投递 → 成员轮次 → 重试 → 自动回复。

核心表（与业务同在 `<data_dir>/nexuscore.db`）：`teams`、`team_members`、`team_tasks`、`team_attempts`、`team_messages`、`team_deliveries`、`team_events`。

信箱目录布局：

```
<data_dir>/teams/<team_id>/mailbox/<member_id>/<seq 8位>-<delivery_id>.json
<data_dir>/teams/<team_id>/mailbox/<member_id>/quarantine/    校验不过的文件
```

状态：团队 `active | paused | completed | archived`；成员 `idle | running | waiting_approval | waiting_message | suspended | unavailable | failed | stopped`；任务 `pending | blocked | ready | running | paused | review | succeeded | failed | cancelled`；尝试 `queued | starting | running | interrupted | succeeded | failed | cancelled | unknown`；投递 `pending | delivered | quarantined`。错误码 `NXC-TEAM-*` 共 10 个（`NXC-TEAM-TIMEOUT` 只出现在 attempt.error 与事件里）。

接线：`createApp(env, adapters?, { teams: { service?, worker?, startWorker? } })` 构造 `TeamService` + `TeamWorker`（`runtime.recover()` 之后 `worker.recover()`），`startWorker` 默认开；`startServer` 订阅团队事件并以 `{"type":"team.event","event":…}` 实时广播（不进会话 `events` 表、不动 `seq`/`ready`）；`routes.ts` 注册 20 个 `/api/v1/teams*` 端点。

测试全部离线：mock 适配器 + 临时 `NEXUSCORE_DATA_DIR` + 真实 HTTP/WS，不联网、不跑真实 harness。

未验证项：`codex` 在旧路径上跑过真实模型团队任务链（2026-12-18，D-037；见 `docs/VERIFICATION_REAL_TEST_1.md`），按 A1 治理规矩这算历史记录，当前代码路径验证轴仍是未验证；其它真实 harness 上的成员轮次、自动回复与超时行为同样待真测。

## M4：跨 harness 派单、能力画像、预算与写入隔离（2026-12-18 / 19 真测修复）

在团队运行时之上加四块能力：按能力画像自动挑人派单、任务级团队预算、任务写入隔离，以及画像/策略/预算/隔离的读写端点。接口细节见 `docs/contracts/API_v1.md` 的「v1 追加：M4 跨 harness 派单 / 能力画像 / 预算 / 写入隔离」，规格见 `docs/M4_SPEC.md`。

模块布局：

- `apps/server/src/profiles/seed.ts`、`profiles/service.ts`：能力画像 seed 与 CRUD/reset。
- `apps/server/src/dispatch/engine.ts`、`dispatch/service.ts`：评分与排序纯函数、派单推荐、团队策略、任务重派与自动派单。
- `apps/server/src/budget/service.ts`：团队/成员预算、原子预留、结算与释放。
- `apps/server/src/isolation/service.ts`：worktree / copy / write-lock / shared 隔离、合并、冲突与检查点回滚。
- `apps/server/src/adapters/cc-haha.ts`（真测修复）：临时 `--settings` 注入 `grok-official` 供应商环境（只引用 OAuth 路径、不含密钥、用完即删）与 usage `total_tokens` 归一化；`adapters/index.ts` 为其传入 `dataDir`。

接线：`app.ts` 的 `AppHandle` 新增 `profiles` / `dispatch` / `budget` / `isolation`；`http.ts` 与 `routes.ts` 注册对应端点（`registerProfileRoutes` / `registerDispatchRoutes` / `registerBudgetRoutes` / `registerIsolationRoutes`）。

数据：迁移 v4 新增 6 张表 `capability_profiles`、`team_policies`、`team_budgets`、`team_member_budgets`、`budget_reservations`、`task_isolations`，并在 `team_tasks` 上加 `auto_dispatch` / `dispatch_json`，在 `team_attempts` 上加 `isolation_id` / `reservation_id`。

默认值（D-038）：

- 派单策略默认 `balanced`（质量/成本/速度均衡），可切换。
- 写入隔离默认 Git worktree 优先；非 Git 用隔离副本，体积过大退到写锁。
- 团队预算默认硬上限 4 亿 token、软提醒 80%、未知用量预留 1,000 万 token/次。
- M4 真实测试授权 `codex` + `cc-haha`。

端点（14 个，全部 `/api/` Bearer）：`GET/POST /api/v1/profiles`、`PATCH /api/v1/profiles/:id`、`POST /api/v1/profiles/:id/reset`、`POST /api/v1/dispatch/recommend`、`GET/PATCH /api/v1/teams/:id/policy`、`POST /api/v1/teams/:id/tasks/:tid/reassign`、`GET/PATCH /api/v1/teams/:id/budget`、`GET /api/v1/teams/:id/budget/reservations`、`GET /api/v1/teams/:id/tasks/:tid/isolations`、`POST /api/v1/teams/:id/tasks/:tid/merge`、`POST /api/v1/teams/:id/tasks/:tid/rollback`。事件追加 9 个类型：`dispatch.assigned`、`dispatch.blocked`、`dispatch.reassigned`、`team.budget`、`isolation.created`、`isolation.updated`、`isolation.merged`、`isolation.conflict`、`isolation.rolled_back`（仍是 WS `{"type":"team.event","event":…}`）。错误码新增 `NXC-PROFILE-*`、`NXC-DISPATCH-*`、`NXC-BUDGET-*`、`NXC-ISOLATION-*` 共 10 个。完整说明见 `docs/contracts/API_v1.md` 追加节。

测试：contracts 28 + server 456 + renderer 129 全过；浏览器回归 `interact.mjs` 62/62、`interact-teams.mjs` 40/40、`interact-m4.mjs` 53/53；真实跨 harness 端到端（`codex` + `cc-haha`）通过；详见 `docs/VERIFICATION_M4.md`。

已知/未验证：

- 两真实成员同时写的并发隔离未在真实模型上并行验证；`dsh`/`mcode`/`claude-code`/`hermes`/`antigravity` 仍为 mock/夹具测试，未逐个真实 E2E。
- `recoverAll` 的 active 隔离恢复暂无专门自动化用例。
- 回滚为文件级恢复，不回退 git 提交。
- cc-haha 真实调用依赖本机 Grok 官方 OAuth 与本地代理（`grokProxyUrl`，默认 `http://127.0.0.1:7899`，可用环境变量或选项覆盖）；其它供应商注入留待 M5。
- 工具/上下文约束筛选待 M5 模型目录。

## CT0：持续思考模式规格与 Runtime 抽离（2026-12-19）

CT0 已完成：Mission 数据模型、权限/预算边界（T06）与 T01/T06/T09 隔离机制在 `docs/CT0_SPEC.md` 冻结；契约 v1 向后兼容追加（`packages/contracts/src/ct/`）；DB 迁移 v5 落地；Runtime 可脱离桌面进程独立运行（`NEXUSCORE_HOST`、非回环绑定需显式 token、`GET /api/v1/runtime`、`runtime/server.json` 写实际端口）；适配器能力矩阵当时整理在 `docs/CT_ADAPTER_CAPABILITY_MATRIX.md`（A1 后单一事实源改为 `packages/contracts/src/capability-matrix.ts`，那份文档只作历史输入；其中「真实验证」的说法已按证据规矩降为历史记录）。本阶段不做使命路由与运行循环。

接口细节见 `docs/contracts/API_v1.md` 的「v1 追加：CT 契约与 Runtime 信息（CT0）」。

模块/文件清单：

- 契约（`packages/contracts/src/ct/`）：`presets.ts`（三维预设、20 个动作类别、9 条硬拒绝规则、风险映射、默认策略矩阵；`system_source_change`/`credential_access`/`contract_change`/`budget_increase_request` 永远需审批，不可被 `overrides` 设为 allow）、`mission.ts`、`agent.ts`、`cycle.ts`、`policy.ts`、`decision.ts`、`mission-budget.ts`、`memory.ts`、`review.ts`、`mission-events.ts`（30 个事件类型）、`runtime.ts`；`errors.ts` 追加 8 个分区与 21 个错误码；`session.ts` 追加可选 `mission_id`。
- 服务（`apps/server/src/`）：`config.ts`（`NEXUSCORE_HOST` + 非回环无显式 token 拒绝启动）、`http.ts`（`GET /api/v1/runtime`、`runtime/server.json` 写 `host`/`server_version` 与实际端口）、`routes.ts`（`GET /api/v1/sessions?include_mission=1`）、`runtime.ts`（`listSessions()` 默认排除使命内部会话，新增 `listAllSessions()`）、`db.ts`（迁移 v5 与各表 Row/CRUD）。
- 测试：`packages/contracts/test/ct-schema-core.test.ts`、`ct-schema-aux.test.ts`；`apps/server/test/ct-store-core.test.ts`、`ct-store-aux.test.ts`、`runtime-standalone.test.ts`（子进程独立启动 → 杀进程 → 重启恢复）。

迁移 v5 新增 22 张 CT 表：`missions`、`mission_revisions`、`agents`、`agent_bindings`、`mission_cycles`、`schedules`、`trigger_events`、`policy_revisions`、`decisions`、`decision_responses`、`resource_pools`、`budget_periods`、`mission_usage_ledger`、`memory_entries`、`memory_sources`、`review_runs`、`review_findings`、`mission_events`、`mission_checkpoints`、`notification_outbox`、`artifacts`、`feedback_items`；另在 `sessions` 上追加列 `mission_id`（可空，默认 NULL）与索引。

新端点只有 1 个：`GET /api/v1/runtime`（Bearer，无 token 401），返回 `name:"nexuscore-runtime"`、`server_version`、`api_version`、`adapter_protocol_version`、`pid`、`host`、`port`（实际监听端口）、`started_at`、`ws_path:"/ws"`。会话过滤：`GET /api/v1/sessions` 默认只返回 `mission_id IS NULL` 的普通会话；`?include_mission=1`（或 `true`）才带上使命内部会话；服务端视图总会返回 `mission_id`（无使命为 `null`），创建/修改会话的请求体不接受该字段。

测试（本次实际运行，2026-12-19；数字随代码演进，以当次运行输出为准）：`pnpm --filter @nexuscore/contracts test` → tests 63 / suites 23 / pass 63 / fail 0；`pnpm --filter @nexuscore/server test` → tests 476 / suites 120 / pass 476 / fail 0。全部离线，不联网、不调真实 harness。

已知/未验证：

- 使命路由、调度器、策略引擎、预算引擎、记忆/审查服务与使命 UI 均未实现（CT1–CT5）。
- 本阶段未新增任何真实模型调用；适配器能力当前全部未真实验证（`codex`/`cc-haha` 的旧路径运行只算历史），续接（resume）在所有适配器上都未真实续聊验证。
- 远程 TLS、多设备配对、离线通知留 CT5/CT6。

## CT1：使命生命周期与持久调度（2026-12-19）

CT1 完成：9 个使命端点 + 独立使命列表（普通列表不出现使命内部会话）+ 版本化契约 + 状态机 + 定时/人工触发 + 租约/去重/错过补偿 + 暂停/恢复/停止 + 重启恢复 + WS `mission.event`；周期执行为确定性占位（不调用模型、不创建任务）。接口细节见 `docs/contracts/API_v1.md` 的「v1 追加：CT1 使命生命周期与调度（Mission Lifecycle）」，规格见 `docs/CT1_SPEC.md`。

模块 / 文件：

- `apps/server/src/missions/service.ts`：`MissionService`——创建（draft + revisions v1 + policy v1 + lead agent + `mission.created`）、列表/详情、契约修订（版本 +1、`base_version` 冲突 409、预设变化追加 `policy_revisions`）、`start` / `wake` / `pause` / `resume` / `stop`、事件追加与订阅、事件分页、供 worker 用的 `beginCycle` / `checkpointCycle` / `completeCycle` / `interruptCycle`。
- `apps/server/src/missions/worker.ts`：`MissionWorker`——`recover()` / `tick()` / `start()` / `stop()`；到期 schedule → trigger（去重键 `schedule:<id>:<scheduled_for>`、错过只补偿一次 + `wake.skipped.skipped_count`）、pending trigger 处理（租约、过期中断、`coalesced` 合并）、占位周期（写检查点、算下次唤醒、同步唯一 active wake schedule）、启动恢复。
- `packages/contracts/src/ct/mission-api.ts`（新）：使命 API 契约（动作体 / 唤醒体 / 详情 / 列表查询 / 事件查询与分页 / 唤醒响应）。
- `packages/contracts/src/ct/cycle.ts`：`wakePolicySchema` 追加可选 `interval_seconds`（默认 `null`）；`ct/mission-events.ts`：`MISSION_EVENT_TYPES` 追加 `cycle.cancelled`（共 31 个）；`events.ts`：`WsServerMessage` 追加 `mission.event`。
- 接线：`routes.ts`（`registerMissionRoutes`，全部 `/api/v1/missions*`、走既有 Bearer 钩子）、`http.ts`（订阅使命事件并以 `{"type":"mission.event","event":…}` 实时广播，不进会话 `events` 表、不动 `seq`/`ready`）、`app.ts`（构造 `MissionService` + `MissionWorker`，恢复顺序在 runtime/team/isolation/budget 之后，`startWorker` 默认开，`close()` 先停 mission worker）。
- 测试：`apps/server/test/mission-lifecycle.test.ts`、`mission-worker.test.ts`、`mission-acceptance.test.ts`（T01/T02/T03/T15）；`packages/contracts/test/ct-schema-mission-api.test.ts`（并更新 `ct-schema-core.test.ts` 冻结计数 30→31）。

调度默认值：`intervalMs` 250、`leaseMs` 300000、`defaultAgentDecidesIntervalSeconds` 3600；下次唤醒 clamp 到 `now + max_next_wake_days * 86400000`。

测试（本次实际运行，2026-12-19；数字随代码演进，以当次运行输出为准）：`pnpm --filter @nexuscore/contracts test` → tests 73 / suites 28 / pass 73 / fail 0；`pnpm --filter @nexuscore/server test` → tests 503 / suites 123 / pass 503 / fail 0。全部离线，不联网、不调真实 harness。

已知 / 未验证：

- 占位周期未调用模型、未创建任务；策略引擎 / 决策审批 / 预算池（CT2）、记忆 / 审查（CT3）、Lead 规划与真实执行 / 团队联动（CT4）、使命 UI / 通知（CT5）均未做。
- 本阶段未新增任何真实模型调用。
- CT1 无新数据库迁移，沿用 CT0 迁移 v5。

## 统一记忆引擎 NexusMemory（2026-12-19 补充规范，尚未实现）

用户提供《NexusCore · 统一记忆引擎（NexusMemory）技术补充规范》v0.1，原文已落盘 `docs/NEXUSMEMORY_SPEC.md`，并纳入核心目标（ROADMAP G13 / D-040）：所有 Harness 在 NexusCore 托管环境中只拥有一套长期记忆服务（四类 user/feedback/project/reference 记忆、user/project/team/agent/mission 作用域、常驻索引 + 正文按需读取、显式写入 + 回合结束异步自动提取、AutoDream 周期整理、墓碑遗忘、统一 `nexus_memory.*` 工具协议、SQLite 唯一事实源 + 可重建 Markdown 视图、原生记忆禁用与接管矩阵如实标注、Fresh-Eyes 审查员零历史记忆、验收 T01–T20）。当前状态：**仅规范补入与路线图修订（CT0 既有 `ct/memory.ts`/`memory_entries`/`memory_sources` 标为暂定草稿）**；实现安排在 CT3（NM0–NM2）、CT4（NM3–NM4）、CT5/M5/M6（NM5），真实注入/关闭原生记忆测试须经用户授权并如实标注 `verified/documented/pending`。

## CT2：策略引擎 / 决策中心 / 使命预算（2026-12-19）

CT2 完成：确定性策略引擎（9 条硬规则 + 4×20 预设矩阵 + 永远审批不变量 + overrides）、决策中心（版本 / 过期 / 防重放 / 响应映射）、使命预算池（周周期不结转、预留 / 结算 / 释放、未知用量保守估算、硬上限阻塞、增额审批生效、全局共享池、上游额度耗尽阻塞）；D-039 落档。接口细节见 `docs/contracts/API_v1.md` 的「v1 追加：CT2 策略引擎 / 决策中心 / 使命预算（Authorization & Budget）」，规格见 `docs/CT2_SPEC.md`。

模块 / 文件：

- `apps/server/src/missions/policy.ts`：`parsePolicyConfig` / `defaultPolicyConfig` / `latestPolicyConfig` / `evaluatePolicy`（纯函数；硬规则 → overrides → `DEFAULT_POLICY_MATRIX` → `ALWAYS_APPROVAL_ACTIONS` 防御不变量；`requires_approval_kind` 映射；非法预设按 `strict_supervision` 兜底）。
- `apps/server/src/missions/decisions.ts`：`DecisionService`（`evaluateForMission` 写 `policy.denied`；`createDecision` / `listDecisions` / `respondDecision`；响应映射 `approve/reject/defer` 落终态、`request_more_info/modify` 保持 pending 且 version+1；过期置 `expired` 并 409；`base_version` 冲突 409；非 pending 再回复 409；archived / completed 使命不可新建决策）。
- `apps/server/src/missions/budget.ts`：`MissionBudgetService`（`ensurePool` frontier→`none` / lean→`weekly`；`periodWindow` UTC 自然周；`getView` / `getSummary`；`patchConfig`；`requestIncrease`；`onDecisionResolved` 写 `grant` 账本并抬高当前周期硬上限；`reserve` / `settle` / `release` / `markUpstreamExhausted`；soft = hard 的 80%；`available = hard===null ? null : max(0, hard-used-reserved)`）。
- 契约追加（`packages/contracts/src/ct/`）：`mission-budget.ts`（`MISSION_USAGE_KINDS` +`grant`=5、`USAGE_SOURCES` +`user_grant`=4、`patchMissionBudgetBodySchema`、`budgetIncreaseRequestBodySchema`、`missionBudgetViewSchema`）、`policy.ts`（`policyContextSchema`、评估请求可选 `actor` / `context`）、`decision.ts`（`createDecisionBodySchema`、`decisionListQuerySchema`）、`mission-events.ts`（+`policy.denied`=32）、`mission-api.ts`（5 个响应 schema）；`API_VERSION="1.0.0"`、`ADAPTER_PROTOCOL_VERSION=1` 不变。
- 路由 / 接线：`routes.ts`（`registerMissionRoutes` 新增 7 个端点：policy/evaluate、decisions 创建 / 列表 / respond、budget 查询 / PATCH / increase，全部在既有 `/api/` Bearer 钩子下）、`http.ts`（`startServer` 选项 `ct2`）、`app.ts`（`AppHandle` 增 `decisions` / `missionBudget`，用延迟引用打破 budget↔decisions 循环构造）、`db.ts`（仅追加 `sumGlobalLedger()`，不改表结构）。
- 测试：`packages/contracts/test/ct-schema-ct2.test.ts`；`apps/server/test/policy-decisions.test.ts`、`mission-budget-ct2.test.ts`、`mission-authorization.test.ts`（T04 / T05 / T06 / T07 / T08 / T17）。

测试（本次实际运行，2026-12-19；数字随代码演进，以当次运行输出为准）：`pnpm --filter @nexuscore/contracts test` → tests 83 / suites 33 / pass 83 / fail 0；`pnpm --filter @nexuscore/server test` → tests 534 / suites 127 / pass 534 / fail 0。全部离线，不联网、不调真实 harness。

已知 / 未验证：

- 真实模型执行时的自动预留 / 结算与任务级审批、`waiting_approval` 自动进入未做（CT4）；CT2 只提供服务方法与端点。
- 通知投递 / 审批 UI / 邮件未做（CT5）；记忆 / 审查未做（CT3 / NexusMemory）。
- `daily` / `monthly` 周期与多 metric 暂按 `none` 逻辑、metric 仅 `tokens`；全局共享池的跨使命配额分配 UI 留 M5 / CT5。
- 本阶段未新增任何真实模型调用；CT2 无新数据库迁移，沿用 CT0 迁移 v5。

## CT3：NexusMemory 统一记忆引擎（NM0–NM2 + Fresh-Eyes + Harness 运行时隔离）（2026-12-19）

CT3 完成——NexusMemory 独立记忆库 `memory/memory.sqlite3`（7 表 + 可重建 Markdown 视图 `views/<scope_id>/MEMORY.md` 与 `topics/<entry_id>.md`，SQLite 为唯一权威源）、四类记忆（user/feedback/project/reference）+ 五类作用域（user/project/team/agent/mission）+ 授权（read/write/forget，默认只读）+ 幂等键去重 / CAS 版本 / 敏感筛查 / 遗忘墓碑防复活、统一工具桥 6 工具（`nexus_memory.index/search/read/upsert/forget/propose_rule`，身份取请求头而非入参）、索引预算（默认 1500 tokens ≈ 4 字符/token，200 行 / 25KB 硬上限，截断不丢 DB）、旧记忆只读扫描与逐项确认导入（整批预检）、会话注入清单（default / read_only / disabled）、Fresh-Eyes 零记忆审查（`temp_reviewer` agent + 全新使命内部会话 + `review_runs` 隔离标注 + 报告落盘，不自动写入记忆）；NM2 受管注入与关闭原生记忆（cc-haha 临时 `--settings` 禁 `autoMemoryEnabled`/`autoDreamEnabled` + `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` + 提示前缀；codex `app-server --disable memories -c features.memories=false` + `thread/start`/`thread/resume` 的 `developerInstructions`，不设 `baseInstructions`；注入 manifest `<dataDir>/memory/injection-manifest.json`，保留最近 100 条）；**D-042 运行时隔离**（cc-haha `CLAUDE_CONFIG_DIR=<dataDir>/harness/cc-haha/home`、codex `CODEX_HOME=<dataDir>/harness/codex/home`，NexusCore 会话/历史不落用户默认目录；codex 受管 home 需官方 `CODEX_HOME=<dir> codex login` 登录一次，不复制凭据；cc-haha `GROK_OAUTH_FILE` 仅路径引用；其余 5 家：DSH/Hermes 经各自配置 home，claude-code `CLAUDE_CONFIG_DIR=<dataDir>/harness/claude-code/home`、mcode `MINIMAX_DATA_DIR=<dataDir>/harness/mcode/home`（BE-08 已接入，未真实登录实测），antigravity 隔离机制 pending）；NM0 记忆能力输入（历史输入；执行器当前状态只认 `packages/contracts/src/capability-matrix.ts`）。接口细节见 `docs/contracts/API_v1.md` 的「v1 追加：CT3 NexusMemory 统一记忆引擎与 Fresh-Eyes」，规格见 `docs/CT3_SPEC.md`。

模块 / 文件：

- 契约：`packages/contracts/src/nxm/{scopes,entries,tools,legacy,fresh-eyes}.ts`（与旧 `ct/memory.ts` 分离；`NXM_ENTRY_STATUSES` / `nxmCreateMemoryEntryBodySchema` / `NxmCreateMemoryEntryBody`）、`packages/contracts/src/adapter.ts`（`AdapterRunInput.memory_injection?: MemoryInjection | null`，可选，不改 `ADAPTER_PROTOCOL_VERSION`）、`errors.ts`（MEMORY 分区新增 7 码 + REVIEW 2 码）。
- 服务：`apps/server/src/memory/store.ts`（独立 SQLite + `memory_migrations` v1，7 表）、`service.ts`（授权 / 幂等 / CAS / 索引与视图 / 搜索 / 遗忘 / 提案 / 工具分发 / 敏感筛查 / 审计）、`template.ts`（注入模板常量）、`legacy.ts`（只读扫描 + 整批预检导入）、`injection.ts`（会话注入清单，reviewer / 关闭记忆路径绝不含 scope 与索引）、`harness-control.ts`（注入文本合成 + manifest 读写）、`apps/server/src/missions/fresh-eyes.ts`。
- 适配器与接线：`apps/server/src/adapters/{cc-haha,codex,claude-code,mcode,index}.ts`、`runtime.ts`（可选 `memoryInjection` provider，异常降级 `memory_unavailable`）、`db.ts`（追加只读查询 `findReviewRunByReviewerSession`）、`routes.ts`（14 个新端点）、`app.ts`（普通会话按 session、Fresh-Eyes 审查员会话按 reviewer 零记忆模板）。
- 测试：`packages/contracts/test/*nxm*`；`apps/server/test/` 下 NexusMemory store / service / HTTP + 工具桥 / 会话注入 + Fresh-Eyes / 旧记忆扫描导入 / harness 受管注入与隔离 / 运行时注入接线等用例。

测试（本次实际运行，2026-12-19；数字随代码演进，以当次运行输出为准）：`pnpm --filter @nexuscore/contracts test` → tests 99 / suites 40 / pass 99 / fail 0；`pnpm --filter @nexuscore/server test` → tests 610 / suites 149 / pass 610 / fail 0；全仓 `pnpm -r test` 838（contracts 99 + server 610 + renderer 129）。上述自动化测试全部离线、不调用真实 harness；真实小额度 canary（cc-haha + codex）与 `dist/main.js` 冒烟证据见 `docs/VERIFICATION_CT3.md`。

已知 / 未验证：

- 真实 harness 原生记忆关闭 / 注入 / 隔离的历史记录见 `docs/NEXUSMEMORY_NM0_CAPABILITY_MATRIX.md` 与 `docs/VERIFICATION_CT3.md`；当前等级只认能力矩阵单一事实源，没入库证据的不得写成已验证（`review_runs.isolation` 中 `harness_auto_memory` / `project_instructions` 仍为 `unknown`，带 `isolation_unverified` / `native_memory_disable_pending` 标注）。
- 其余 5 家：DSH / Hermes 经配置 home；claude-code / mcode 隔离代码已接入（BE-08，未真实登录/实测）；antigravity 隔离机制 pending；不得宣称七家全部隔离。
- 自动提取队列 / AutoDream 周期整理与预算计费（CT4 / NM3）未做；记忆管理 UI 与会话按钮（CT5 / NM5）未做。
- MCP server / 受控 CLI 进程桥未接入（当前仅 HTTP 工具桥）；向量检索、跨机器同步未做。
- 旧记忆导入中「AI 整理归类」在 CT3 只提供启发式建议（`suggested_type` / `suggested_scope_kind`），由用户逐项确认与编辑后导入；AI 归类增强留后续。

## 可替换 UI 包（UI Pack SDK v1）（2026-12-19）

NexusCore 界面可以整套替换：`host.html` 作为极薄加载器，在沙箱 iframe 中加载当前激活的 UI 包（自带完整框架/路由/启动动画/动态加载），内置默认界面就是内置包 `nexus-default`；包通过安全 Bridge 使用完整后端 API（不暴露 token）与实时事件；支持 ZIP/目录导入、激活、热重载（约 1.5s 轮询切换，不重启应用）、包管理器与一键恢复默认。接口细节见 `docs/contracts/API_v1.md` 的「v1 追加：可替换 UI 包与 UI Host（UI Pack SDK v1）」。

入口与文件：

- `apps/desktop/renderer/host.html`：Host 入口；`apps/desktop/renderer/src/host/**`（`HostApp.tsx` / `bridge.ts` / `events.ts` / `host.css` / `main.tsx`）实现 Host、Bridge 与包管理器（Manager）。
- `examples/ui-packs/hello-pack/`：官方示例包（`nexus-ui-pack.json`、`index.html`、`styles.css`、`app.js`、`views/dynamic.js`、`icon.svg`），含启动动画、自有 hash 路由（`#/home`、`#/sessions`、`#/dynamic`）、`import()` 动态加载、REST 会话列表、会话事件订阅与包级 storage。
- `docs/UI_PACK_SPEC.md`：**制作指南与格式规范**（清单、SDK API、消息协议、Host 流程、安全边界）。
- 后端：`apps/server/src/ui-packs/**`（`service.ts` / `zip.ts` / `sdk-source.ts`）+ `apps/server/src/routes.ts` 的 `registerUiPackRoutes`；契约 `packages/contracts/src/ui-pack.ts`；测试 `apps/server/test/ui-pack-example.test.ts`。

快速开始：

1. 启动本地服务：`pnpm --filter @nexuscore/server dev`（Vite 代理从 `<dataDir>/runtime/server.json` 读取端口与 token）。
2. `pnpm --filter @nexuscore/renderer dev` 后打开 `http://localhost:5173/host.html`。
3. 默认界面内打开 **UI 包中心**（顶栏「UI 包」按钮，或「设置 → 界面与 UI 包 → UI 包中心」），可直接导入 ZIP 或按本地目录导入 `examples/ui-packs/hello-pack` → 激活/恢复默认；也可打开宿主管理器（`Ctrl+Shift+U` 或 `host.html?manager=1`）。
4. 随时恢复默认界面（UI 包中心「恢复默认界面」、`host.html?manager=1` 或 `POST /api/v1/ui-packs/nexus-default/activate`）。
5. 兼容性：Windows 打包工具（资源管理器「压缩为 ZIP」/ PowerShell `Compress-Archive`）生成的 ZIP 条目名可能用 `\` 分隔，服务端读取 ZIP 时会先规范化为 `/` 再做路径安全校验（`..`、绝对路径、盘符、NUL 仍拒绝）；`nexus-ui-pack.json` 清单中的路径仍必须用 `/`。

测试（本次实际运行，2026-12-19；数字随代码演进，以当次运行输出为准）：`pnpm --filter @nexuscore/contracts test` → tests 131 / suites 48 / pass 131 / fail 0；`pnpm --filter @nexuscore/server test` → tests 693 / suites 159 / pass 693 / fail 0（含新增示例测试 `ui-pack-example.test.ts` 4 条；连跑两遍一致）；`pnpm --filter @nexuscore/renderer test` → Test Files 15 / Tests 156 passed；`pnpm --filter @nexuscore/server typecheck` 与 `build` 均 exit 0。全部离线，不联网、不调用真实 harness。

安全与已知限制：

- 外部 UI 包运行在 opaque origin 沙箱 iframe 中（`sandbox="allow-scripts allow-forms allow-popups allow-modals"`，无 `allow-same-origin`、无 `allow-top-navigation`），不能接触宿主 DOM、token 或宿主 `localStorage`；只能通过 `postMessage` Bridge 访问 `/api/v1/**`（禁止 `/api/v1/ui-packs` 管理端点，`openManager()` 交由用户操作）与按包隔离的 storage。
- 内置 `nexus-default` 是可信同源内置包（加载 `/index.html`），行为与之前完全一致。
- 免 Bearer 仅限 `GET /api/v1/ui-packs/_sdk/nexus-ui.js` 与 `GET /api/v1/ui-packs/:id/files/*`；所有包管理端点仍需 Bearer。包资源路由只读、`Cache-Control: no-store`、`Access-Control-Allow-Origin: *`、`X-Content-Type-Options: nosniff`，并做目录穿越防护。
- 本次为离线自动化验证（示例包导入/激活/资源/热重载 + 既有 host/bridge 单测），未在真实浏览器或 Electron 桌面壳内手测示例包；antigravity 隔离等其它事项仍 pending，与本功能无关，其它未做项不在此重复。

## CT4：使命循环与团队执行 + Agent 绑定 + NexusMemory NM3–NM4（2026-12-19）

CT4 完成——Lead 动态规划与真实周期执行器（`MissionCycleExecutor` 替换 CT1 占位周期：`ct4.cycleExecutor` 默认 `"real"`、`"stub"` 兼容回退；lead 提示词含 `NEXUSCORE_LEAD_PLAN_V1` 与 `leadCyclePlanSchema` 输出约束；预算预留 `leadPlanReserveTokens` 默认 200000（`source:"unknown"`）→ 成功按 provider 用量结算 / 未知按预留额保守结算；计划任务落到团队任务板由团队 worker 真实执行；目标评估策略表 complete / maintain / expand_or_complete / request_extension / replan / report / request_budget；失败与上游耗尽路径 `budget_exceeded` / `upstream_quota` / `lead_plan_invalid` / `lead_turn_failed` 等按契约置 `sleeping` / `budget_blocked`）、Agent 身份绑定与换绑（`agent_id` 与 harness/model 解耦，换绑保留 identity 与授权记忆，旧 binding retired、新会话 `mission_id` 绑定且 `harness_session_id: null`、旧会话封存不 resume）、NM3 自动提取 + AutoDream（默认开、按价值触发、预算预留/结算、手跑/取消/报告/回滚、CAS 不覆盖新版本）、NM4 mission/agent/team 作用域自动供给 + `experience` 结构化字段 + 审查发现处置沉淀 + 使命暂停跳过后台记忆模型调用；D-044 默认策略落地。接口细节见 `docs/contracts/API_v1.md` 的「v1 追加：CT4 使命循环与团队执行 / Agent 绑定 / 记忆自动化（NexusMemory NM3–NM4）」，规格见 `docs/CT4_SPEC.md`，验证记录见 `docs/VERIFICATION_CT4.md`。

模块 / 文件：

- 契约（`packages/contracts/src/`）：新增 `ct/lead-plan.ts`（`leadCyclePlanSchema` / `leadAssessmentSchema` / `leadTaskPlanSchema` / `leadMemoryUpdateSchema` / `leadBudgetRequestSchema`）、`nxm/automation.ts`（settings / jobs / extract / dream 全部 schema + `MEMORY_AUTOMATION_DEFAULTS`）；追加 `ct/agent.ts`（`changeAgentBindingBodySchema`）、`ct/mission-api.ts`（`agentDetailResponseSchema` / `agentBindingChangeResponseSchema`）、`ct/review.ts`（`disposeReviewFindingBodySchema` / `disposeReviewFindingResponseSchema`）、`nxm/entries.ts`（`NXM_VALIDATION_STATUSES`、`nxmExperienceSchema`、条目 `experience` 字段与创建/更新/视图）、`errors.ts`（+`AGENT_NOT_FOUND` = `NXC-AGENT-NOT-FOUND`，404）；`index.ts` 导出；`API_VERSION="1.0.0"`、`ADAPTER_PROTOCOL_VERSION=1`、`MISSION_EVENT_TYPES` 32 个均不变。
- 记忆（`apps/server/src/memory/`）：`store.ts`（记忆库迁移 **v2**：`experience_json` 列、`memory_jobs` / `memory_dream_runs` / `memory_settings` 表、jobs CRUD、`claimNextMemoryJob`、`recoverStaleMemoryJobs`、`findActiveDreamJob`；主库迁移仍 v5）、`service.ts`（`ensureScopeById`、experience 往返/敏感扫描/视图始终输出 `experience`）、`provisioning.ts`（`MemoryProvisioner`：确定性 `scope_mission_<id>` / `scope_agent_<id>` / `scope_team_<id>` + grant 幂等供给）、`model-runner.ts`（`MemoryModelRunner` + `RuntimeMemoryModelRunner`：建 `NexusMemory …` 内部会话、轮询终态、收集文本与 usage）、`automation.ts`（`MemoryAutomationService` + `MemoryAutomationWorker`：设置 / `shouldExtract` / 入队 / 阈值调度 / 预算预留-结算 / 执行 / 取消 / 回滚 / 恢复 / 租约）。
- 使命（`apps/server/src/missions/`）：`agents.ts`（`AgentService`：`ensureLeadBinding` / `changeBinding` / `ensureMissionTeam` / `getAgentDetail`）、`executor.ts`（`MissionCycleExecutor`：提示词、预算、解析与语义校验、计划应用、目标评估策略表、失败路径）、`service.ts`（`syncWakeSchedule` / `failCycle` / `completeMission`）、`worker.ts`（异步 `cycleExecutor` 注入，缺省 / `stub` 回退 CT1 占位周期）、`fresh-eyes.ts`（`disposeFinding` 处置 + 沉淀 mission scope 记忆）。
- 适配器与接线：`adapters/mock.ts`（仅测试用标记 `NEXUSCORE_LEAD_PLAN_V1` / `NEXUSCORE_MEMORY_EXTRACT_V1` / `NEXUSCORE_MEMORY_DREAM_V1`，既有 mock 无标记输出不变）、`routes.ts`（11 个新端点：agent 详情 / 换绑、审查发现 disposition、自动化 settings GET/PATCH、jobs、scopes dreams POST/GET、dreams GET/cancel/rollback）、`app.ts`（`AppHandle` 增 `missionExecutor` / `agents` / `memoryProvisioner` / `memoryAutomation` / `memoryAutomationWorker`；`options.ct4` / `options.nxmAutomation`；lead harness 取 `options.ct4.lead` 或 env `NEXUSCORE_CT_LEAD_HARNESS`，A1 后没有默认值，没配置就明确报错（显式指定 `"mock"` 是演练）；`NexusMemory ` 会话注入 disabled `automation_internal`；`turn.completed` succeeded 入队自动提取；默认启动自动化 worker、`close()` 停止并关闭主库/记忆库）。
- 测试：`packages/contracts/test/ct4-schema.test.ts`（14 条）；`apps/server/test/` 下 `memory-migration-v2.test.ts`（9）、`agent-binding-scopes.test.ts`（11）、`memory-automation.test.ts`（11）、`memory-dream.test.ts`（10）、`review-finding-disposition.test.ts`（6）、`mission-executor.test.ts`（16）、`mission-ct4-acceptance.test.ts`（6，T11/T12/T13/T16/T17/T18）。

测试（本次实际运行，2026-12-19；数字随代码演进，以当次运行输出为准）：`pnpm --filter @nexuscore/contracts test` → tests 131 / suites 48 / pass 131 / fail 0；`pnpm --filter @nexuscore/server test` → tests 715 / suites 161 / pass 715 / fail 0（连跑两遍一致，输出见 `.dispatch/verify/CT4-BE-08-contracts-test.txt` 与 `.dispatch/verify/CT4-BE-08-server-test.txt`）。全部离线，不联网、不调用真实 harness（全仓 `pnpm -r test` 与 renderer 数字以主控验收文档 `docs/VERIFICATION_CT4.md` 为准，本单只复跑 contracts + server）。

已知 / 未验证：

- **真实模型 CT4 周期端到端未跑**：自动化验收与主控冒烟均使用脚本化 adapter / `mock` 适配器与 `NEXUSCORE_*_V1` mock 标记；真实 canary 只覆盖 CT3（cc-haha / codex 注入与隔离）。真实多周期模型执行需用户在场并另行授权额度（lead 没有默认执行器，真实使用需配置 `options.ct4.lead` 或环境变量 `NEXUSCORE_CT_LEAD_HARNESS`；显式指定 `mock` 只能演练）；真实 canary / 验收结果以 `docs/VERIFICATION_CT4.md` 为准。
- MCP / CLI 进程桥未接入：Lead 规划与记忆自动化走提示词 + JSON 文本协议，模型不能直接调用 `nexus_memory.*` 工具。
- 记忆管理 UI / 设置页、会话「记住 / 忘记 / 本次不读取 / 完全无记忆」按钮、通知 / 审批 UI 留 CT5；当前只有 REST / WS 端点。
- `ct4.cycleExecutor="stub"`（或 `MissionWorker` 未注入 `cycleExecutor`）为兼容回退，保留 CT1 占位周期（不调用模型、不创建任务）。
- 自动提取价值触发为确定性启发式（长度 / 关键词 / 跳过标记），非模型判别；普通（非使命）会话的自动提取只记录 job 结果与用量，**不扣使命预算**（无使命归属）。
- antigravity 隔离仍 pending；其余 harness 隔离 / 接管状态以 `docs/NEXUSMEMORY_NM0_CAPABILITY_MATRIX.md` 与 `docs/VERIFICATION_CT3.md` 为准；跨使命记忆迁移审批、向量检索、跨机器同步未做。

## CT5：产品化与可靠性（使命工作空间 / 统一记忆管理 / 通知中心 / 会话记忆控制）（2026-12-20）

CT5 完成——软件内通知中心（D-046 ①：仅软件内通知 + 决策中心，不接邮件/Webhook）、会话记忆设置（记忆库迁移 v3）、记忆导出/导入、规则提案列表与人工审批、授权列表、Fresh-Eyes 审查列表/发现项；前端 `features/ct5/**`（使命工作空间、统一记忆管理 7 分区、通知中心、会话记忆条）+ `App.tsx` 顶部工作空间条。接口细节见 `docs/contracts/API_v1.md` 的「v1 追加：CT5 产品化（通知中心 / 会话记忆设置 / 记忆导出导入与规则提案 / 审查列表）」，验收记录见 `docs/VERIFICATION_CT5.md`。

模块 / 文件：

- 契约：新增 `packages/contracts/src/ct5.ts`（全部 `.strict()`）——通知（`NOTIFICATION_STATUSES`、`notificationStatusSchema`、`notificationViewSchema`、`notificationListQuerySchema`、`notificationListResponseSchema`、`notificationReadResponseSchema`、`notificationReadAllResponseSchema`）、会话记忆设置（`SESSION_MEMORY_MODES = ["default","read_only","disabled"]`、`sessionMemorySettingsSchema`、`patchSessionMemorySettingsBodySchema`（至少一项）、`sessionMemorySettingsResponseSchema`）、记忆导出/导入/规则提案/授权（`memoryExportSchema`（`schema_version: 1`）、`memoryImportBodySchema`（≤500 条）、`memoryImportResponseSchema`、`respondMemoryRuleProposalBodySchema`、`memoryRuleProposalResponseSchema`、`memoryRuleProposalListResponseSchema`、`memoryScopeGrantsResponseSchema`）、审查列表（`freshEyesListResponseSchema`、`reviewFindingsResponseSchema`）；`errors.ts` 追加 `NOTIFICATION`、`IMPROVEMENT` 分区与 `NXC-NOTIFICATION-NOT_FOUND`（404）、`NXC-IMPROVEMENT-NOT-FOUND`（404）；`index.ts` 导出 `ct5.js`/`ct6.js`；新增 `packages/contracts/test/final-phase-schema.test.ts`（19 条）。
- 通知中心（`apps/server/src/notifications/service.ts`）：`NotificationService`——`notify` 以幂等键落库（status `sent` / attempts 1 / `sent_at` 非空，重复幂等键返回既有记录）；`list` 支持 `unread=1|0|true|false`、`mission_id`、`limit`（默认 50、上限 200）并返回 `unread_count`，按 `created_at DESC, id DESC` 倒序；`markRead` 幂等（不存在 404 `NXC-NOTIFICATION-NOT_FOUND`）；`markAllRead` 返回本次更新条数；损坏的 payload 按 `{}` 处理。`app.ts` 使命事件钩子：`decision.requested`、`budget.exhausted`、`budget.increase_requested`、`mission.completed`、`review.completed` → 写通知（幂等键 `mission-event:<event.id>`，payload 仅摘要字段：decision_id/title/kind、reason、message、amount_tokens、review_run_id/findings_count 等，不含记忆正文/密钥；异常吞掉不影响主流程）。
- 会话记忆设置（记忆库迁移 **v3**）：`memory/store.ts` 追加 v3 `session_memory_settings(session_id PK, mode, extract_enabled, updated_at)`；`memory/service.ts` `getSessionMemorySettings`（无记录返回 `default` / `extract_enabled:true` / epoch `1970-01-01T00:00:00.000Z`）/ `patchSessionMemorySettings`（合并补丁 + upsert）；`app.ts` 运行时 provider 按会话设置联动：`disabled` → `memory_enabled:false`（降级标签 `memory_disabled`，不注入任何 scope/索引/条目）、`read_only` → `read_only:true`（降级标签 `read_only`，仅保留只读工具说明）、`default` 原行为（`NexusMemory ` 内部会话与 reviewer 零记忆优先逻辑不变）；`GET /api/v1/sessions/:id/memory-injection` 未显式传 `mode` 时默认读取会话设置（`?mode=` 仍可覆盖）；`memory/automation.ts` `enqueueExtractForTurn` 在 `extract_enabled === false` 时返回 `null`（默认 true 不影响既有测试）。
- 记忆导出/导入/规则提案/授权（`memory/service.ts`）：`exportScope`（owner read；导出该作用域全部条目，不按状态过滤，`updated_at DESC, id DESC`，响应 `{ schema_version: 1, exported_at, scope, entries }`）；`importEntries`（目标 scope 必须存在且 owner write；逐条覆写 `scope_id`、保留 `idempotency_key` 等字段；敏感内容/墓碑冲突计入 `skipped` 不中断整批，其它异常上抛；响应 `{ created, updated, skipped, entries }`）；`listRuleProposals`（owner read）；`respondRuleProposal`（仅 owner；不存在 404 `NXC-MEMORY-NOT_FOUND`；非 `pending_approval` 409 `NXC-MEMORY-CONFLICT`；approve/reject 更新状态）；`listGrants`（owner read）。
- Fresh-Eyes 列表：`missions/fresh-eyes.ts` 追加 `listRuns`（使命不存在 404 `NXC-MISSION-NOT-FOUND`）与 `listFindings`（run 不存在或跨使命 404 `NXC-REVIEW-NOT-FOUND`）。
- 路由 / 接线：`routes.ts` 新增 `registerNotificationRoutes`、在 memory 路由追加导出/导入/规则提案/授权 5 个端点、在 injection 路由追加会话记忆设置 2 个端点、在 fresh-eyes 路由追加列表 2 个端点；`http.ts`/`app.ts` 透传 `ct5.notifications`，`AppHandle` 增 `notifications`。
- 前端（`apps/desktop/renderer/src/features/ct5/`）：`api.ts`、`logic.ts`、`strings.ts`、`logic.test.ts`、`MissionWorkspace.tsx`、`MemoryWorkspace.tsx`、`NotificationsPanel.tsx`、`SessionMemoryStrip.tsx`、`ct5.css`；`App.tsx` 新增 `workspace: "sessions" | "missions" | "memory"`、顶部工作空间条、通知铃铛（未读角标 + 15 秒轮询（卸载清理 timer）、打开加载最近 50 条、单条/全部已读、刷新、使命类通知「查看使命」跳转）、使命工作空间（使命列表/新建、契约卡、洞察/进度、预算、周期事件、决策中心、独立审查 runs/findings 处置与沉淀）、记忆工作空间 7 分区（条目/索引/自动提取与 AutoDream/权限授权/规则提案/旧记忆只读扫描逐项确认导入/接管状态）、会话记忆条（默认 / 本次不读取 / 完全无记忆 / 本次不生成 / 记住… / 打开记忆管理）；原会话/团队渲染逻辑不变。
- 测试：`apps/server/test/notifications.test.ts`（6）、`session-memory-settings.test.ts`（6）、`memory-export-import.test.ts`（5）、`ct5-routes.test.ts`（4）；`apps/desktop/renderer/src/features/ct5/logic.test.ts`（26）。

新增 HTTP 端点 **12 个**（全部 `/api/` Bearer，无 token 401）：通知 3（`GET /api/v1/notifications`、`POST /api/v1/notifications/:id/read`、`POST /api/v1/notifications/read-all`）+ 会话记忆设置 2（`GET/PATCH /api/v1/sessions/:id/memory-settings`）+ 记忆 5（`GET /api/v1/memory/scopes/:scopeId/export`、`POST /api/v1/memory/import`、`GET /api/v1/memory/scopes/:scopeId/rule-proposals`、`POST /api/v1/memory/rule-proposals/:proposalId/respond`、`GET /api/v1/memory/scopes/:scopeId/grants`）+ 审查列表 2（`GET /api/v1/missions/:id/fresh-eyes`、`GET /api/v1/missions/:id/fresh-eyes/:reviewRunId/findings`）。

测试（2026-12-20 主控验收）：contracts 150（FINAL-BE-01 新增 19 条 `final-phase-schema.test.ts`）；server 736（CT5-BE-02 新增 21 条：notifications 6 / session-memory-settings 6 / memory-export-import 5 / ct5-routes 4；主控连跑两遍 736/736 全绿；因记忆库新增迁移 v3，主控最小更新既有 4 处迁移版本断言为 `[1, 2, 3]`：`memory-store.test.ts` 与 `memory-migration-v2.test.ts`）；renderer 182（CT5-FE-01 新增 26 条）；真实浏览器冒烟 **49 PASS / 0 FAIL**（`.dispatch/verify/ct5-browser-smoke-out.txt`，含 M5 设置界面）。最终全仓数字见 CT6 节（`.dispatch/verify/FINAL-all-tests.txt`）。全部离线，不联网、不调用真实 harness。

已知 / 未验证：

- **通知仅软件内**（D-046 ①）：通知中心 + 未读角标 + 决策中心；无系统托盘/桌面推送（Web `Notification` 由设置界面/包按需调用），无邮件/Webhook/远程审批；未读轮询 15 秒（实时性为秒级）。
- 会话记忆条设置只影响之后的记忆注入与自动提取；已结束/正在进行的轮次不追溯改写。
- 记忆规则提案审批仅 owner 可操作（非 owner 服务层 403），批准仅改状态；v1 规则提升的后续应用逻辑未在 CT5 增加。
- 记忆导入为逐条容错（敏感/墓碑冲突计入 `skipped`），不做跨作用域自动授权迁移；`idempotency_key` 冲突按既有 upsert 规则更新。
- MCP/CLI 工具桥仍未接入：`nexus_memory.*` 目前为 HTTP 工具端点（`POST /api/v1/memory/tools/:tool`）与提示词协议，真实 harness 不能直接调用记忆工具。
- 真实模型多周期 E2E 未跑：CT5 冒烟使用 mock 适配器与脚本化数据；真实 harness（`codex`/`cc-haha`）仅在 CT3 小额度 canary 实测过注入/隔离。
- `OnboardingWizard`（M5）未在真实浏览器点击走完（冒烟通过 API `dismiss` 避免遮挡）；性能实测见 `docs/VERIFICATION_M5.md`（无头 Edge + 本机开发环境）。

## M5：设置页、槽位、额度与体验（2026-12-20）

M5 完成（M5-FE-02）——设置工作空间 6 标签（执行器 / 槽位 / 模型画像 / 额度与预算 / 备份与恢复 / 关于与帮助）、首次上手向导、`Ctrl/Cmd+1..4` 切换工作空间、本地性能自测 `PerfProbe`、额度本地台账/手填（D-046 ③）。设置工作空间挂接在 CT5 引入的顶部工作空间条上；后端安装中心/备份中心/画像/团队预算来自 M2.5/M4 既有实现。验收记录见 `docs/VERIFICATION_M5.md`，界面使用说明见 `docs/使用手册_zh-CN.md` §11。**2026-12-20 UI 重做后**：设置新增第 7 标签「界面与 UI 包」（外观/UI 包中心/快捷键/系统信息），工作空间扩展为 5 个（新增「演化」），快捷键扩展为 `Ctrl/Cmd+1..5` 并新增 `Ctrl+K` 命令面板与 `?` 快捷键帮助，详见下文「UI 重做」。

模块 / 文件：

- 新增 `apps/desktop/renderer/src/features/m5/`：`api.ts`、`logic.ts`、`logic.test.ts`、`perf.ts`、`strings.ts`、`ui.tsx`、`SettingsWorkspace.tsx`、`OnboardingWizard.tsx`、`m5.css`、`panels/{ExecutorsPanel,SlotsPanel,ProfilesPanel,BudgetPanel,BackupPanel,AboutPanel}.tsx`。
- 修改 `apps/desktop/renderer/src/App.tsx`：`workspace` 扩展为 `"sessions" | "missions" | "memory" | "settings"`；工作空间条新增「设置」；`ready` 时挂载 `OnboardingWizard`（自管显示，不阻塞主界面）；全局快捷键 `Ctrl/Cmd+1/2/3/4` 切换四个工作空间（忽略输入框/可编辑元素内触发，判定在 `shortcutWorkspace` 纯函数）；导入 `m5.css`；保留 CT5-FE-01 全部既有逻辑不变。
- **设置工作空间 6 标签**（仅挂载当前标签页，各页独立加载/错误/刷新）：
  1. **执行器**：`GET /api/v1/install/overview` 卡片（已安装/版本/availability/auth_state/detected_via/installable 中文徽标/manual_hint/槽位/推荐）、`harnesses` 模型查看、`GET /install/catalog/:harness/versions` 选版本、`POST /install/jobs`（**先 `window.confirm`，不静默安装**）、任务进度轮询（1.5s 至终态）、`POST /install/jobs/:id/cancel`、错误码/提示展示（含离线/目录查询失败）。
  2. **槽位**：`GET /api/v1/slots?harness=` 表格（harness/id/version/label/status/size/installed_at/source）、`DELETE /api/v1/slots/:harness/:id`（`{ purge }` 二次确认，取消=仅移除登记）；说明 DSH 多版本槽位隔离与 0.1.x 只读成员限制。
  3. **模型画像**：`GET/POST/PATCH /api/v1/profiles`、`POST /profiles/:id/reset`（label、ratings 1..5、strengths/weaknesses/best_for、notes、flagship、observed 展示；表单校验、只输出变更字段）。
  4. **额度与预算**（D-046 ③）：团队预算 `GET/PATCH /api/v1/teams/:id/budget` + `GET /teams/:id/budget/reservations`（hard/soft/unknown reserve/成员明细与 member_caps 编辑、预留记录表）；使命预算 `GET /api/v1/missions/:id/budget` 本地台账展示（`frontier` 显示无上限）；固定说明「本地台账/手填 + 本机只读探测，不访问供应商额度接口、不读取任何凭据」。
  5. **备份与恢复**：`GET /api/v1/backup/presets` 内置/用户预设卡片 + 另存为我的预设/删除；新建备份表单（范围 all/harnesses 多选、预设 settings/standard/full/custom/我的预设、custom 类别勾选（8 类中文标签）、`include_sessions` 默认关、可选密码两次输入+强度提示+忘记密码警告）；`POST /backups` → 任务进度轮询（1.5s 至终态）→ 刷新列表与完成摘要；备份列表与导入标记；预览恢复 `POST /backups/:id/restore/preview` 展示 RestorePreview → 确认恢复 `POST /backups/:id/restore {password?,confirm:true}` → 轮询任务；导出（`GET /backups/:id/export` 下载）、删除（confirm）、导入（路径 → `POST /backups/import`）；备份/恢复任务列表。
  6. **关于与帮助**：版本/数据目录说明、已知限制摘要、快捷键说明、**本地性能自测**（`PerfProbe` 连续 30 次纯本地逻辑计时，展示 P50/P95/Max/Mean 与是否 P95 < 150ms）。
- **首次上手向导 `OnboardingWizard`**：仅当 `GET /api/v1/onboarding` 返回 `first_run && !dismissed` 且用户未在本次会话关闭时显示模态浮层；步骤 1「本机执行器扫描」（只读扫描、刷新；仅 `installable==="one_click"` 且未安装项显示「一键安装」：`window.confirm` 后才创建安装任务并轮询进度/取消/展示 error.code+message+hint；`manual`/`blocked` 显示 manual_hint；**不自动安装**）；步骤 2「起步配置（如实版）」；「完成并关闭」→ `POST /api/v1/onboarding/dismiss`（失败显示但不阻塞关闭）；可取消/关闭。
- **纯逻辑模块**：`describeInstallJob`、`buildInstallJobBody`、`selectInstallVersions`、`describeSlot`、`formatBytes`、`profileFormDefaults/buildCreateProfileBody/buildPatchProfileBody`、`buildBackupBody`、`describeBackup`、`describeBudgetLedger`（来源标签）、`onboardingPlan`、`shortcutWorkspace`、`computePercentile`、`PerfProbe`、`formatPercent`/`formatDateTime`；新增 `logic.test.ts` **34 条**。

测试（2026-12-20 主控验收）：renderer **216**（17 文件；M5 新增 34 条 `features/m5/logic.test.ts`）；真实浏览器冒烟 49 PASS / 0 FAIL（与 CT5 共用脚本 `.dispatch/verify/ct5-browser-smoke-out.txt`，含设置 6 标签与关于面板）；性能实测 **10 PASS / 0 FAIL**（`.dispatch/verify/m5-perf-measure-out.txt`）：
- UI 各操作 P95：切换使命 54.8ms / 记忆 29.4ms / 设置 49.8ms / 会话 16.5ms、打开通知面板 63.8ms、关闭通知面板 51.9ms（每种预热 3 次后测 20 次，`performance.now()` 计时并逐帧 rAF 轮询到节点出现）；
- 本地 REST P95：`GET /api/v1/sessions` 2.24ms、`GET /api/v1/missions` 2.41ms、`GET /api/v1/memory/scopes` 1.50ms（30 次取后 25 次统计）；
- 全部 **< 150ms**；环境为无头 Edge + 本机开发机（**非用户办公本**），UI 计时含至多 1–2 帧 rAF 等待（约 16–33ms，口径乐观偏保守）；需探测本机执行器的接口（如 `install/overview`）未纳入该口径。

已知 / 未验证：

- 搜索、会话归档、项目模板、可复用团队模板未实现；快捷键仅实现 `Ctrl/Cmd+1..4` 切换工作空间；主题切换仍在侧栏。
- 备份/恢复/安装/槽位/画像/额度的真实写操作未在浏览器冒烟中点击（后端由 M2.5/M4 既有测试覆盖；前端面板渲染与纯逻辑单测已覆盖）；导出下载与系统通知在无头浏览器中未触发。
- 首次向导未在真实浏览器逐屏点击（显示条件与 dismiss 接口已验证）；向导内「一键安装」会走真实 npm 安装任务（受网络与权限影响，可取消、会显示失败原因），主控未在测试中触发真实安装。
- DSH 多版本槽位的真实安装与隔离未在本机验证（依赖安装中心后端与本机 DSH 包源）。
- 额度面板只展示本地台账/手填 + 本机只读探测，不访问供应商额度接口、不读取凭据（D-046 ③），真实供应商余额不可见属设计边界。

## M6：打包与交付（2026-12-20）

M6 完成——Tauri 2 离线壳 `apps/desktop/src-tauri/**`（远程模式支持）、本地同源网关 `apps/desktop/gateway/server.mjs`（静态 + `/api` 注入 Bearer + `/ws` 隧道 + runtime 子进程托管 + 远程模式；13 条测试）、打包脚本与 NSIS 安装器、便携 zip、Linux 脚本 + CI 工作流、打包/许可/使用/远程部署文档；`docs/UI_PACK_CLOUD_AGENT_HANDBOOK.md` 与 `dist-docs/ui-pack-cloud-bundle/`（含 `hello-pack` 示例）提供云端 UI 包制作交付。验收详见 `docs/VERIFICATION_M6.md`，远程部署详见 `docs/REMOTE_DEPLOY.md`。

模块 / 文件：

- Tauri 2.11.1 离线壳 `apps/desktop/src-tauri/**`（`Cargo.toml`、`tauri.conf.json`、`src/main.rs`、`build.rs`、`Cargo.lock`）：启动本地网关、等待 `gateway.json`、打开同源 `host.html`、退出时结束子进程；读取 `<dataDir>/remote.json` 支持远程模式；WebView2 用户数据固定放在 `<dataDir>\webview`（不污染 `%LOCALAPPDATA%\com.NexusCore.desktop`）；`cargo build --release --offline` exit 0、0 警告，exe **8,841,728 字节**（SHA256 `3c96e518…d2a3c`；2026-12-20 UI 重做后重建，`.dispatch/verify/M6-FINAL5-package.txt`）。
- 本地同源网关 `apps/desktop/gateway/server.mjs`（零依赖 ESM）：静态资源服务与路径穿越防护、`/api/*` 注入 Bearer、`/ws` 隧道（保留 `after_seq`、只注入一份 runtime token）、runtime 子进程托管、`gateway.json` 原子写入；远程模式不启本地 runtime。网关测试 **13 条**（本地 8 + 远程 5，`.dispatch/verify/CT6-BE-04-MC-gateway-test.txt`）。
- 打包脚本 `scripts/package/build-windows.ps1` + `packaging/windows/nexuscore.nsi` + `packaging/windows/generate-branding.ps1`（NSIS 3.13 / MUI2 现代品牌界面：NexusCore 自定义安装器图标、164×314 欢迎/完成页品牌位图与 150×57 头图、隐藏工程细节、完成页可直接运行程序与项目主页链接；未签名；默认安装到 `%LOCALAPPDATA%\NexusCore`；**快捷方式**：桌面（读取真实 Desktop 路径，兼容 OneDrive 重定向）+ 开始菜单顶层 `NexusCore.lnk`（按 Win 键即可搜索/看到）+ 卸载入口，并 `SHChangeNotify` 立即刷新外壳；卸载项含 `EstimatedSize`/`URLInfoAbout`；**卸载清理**：删除安装目录、快捷方式、卸载注册项与 WebView2 旧缓存 `%LOCALAPPDATA%\com.NexusCore.desktop`；交互卸载询问是否同时删除个人数据目录（默认“是”=彻底删除）；静默 `/S` 默认保留数据，`/S /PURGEDATA` 连同 `%USERPROFILE%\.nexuscore` 一并删除；WebView2 用户数据位于 `<dataDir>\webview`）。
- 产物（2026-12-20 UI 重做后重建，`built_at_utc: 2026-12-20T06:21:27Z`）：`dist-package/NexusCore-Setup-0.1.0-win-x64.exe`（**31,102,488 字节**，SHA256 `f758dc62afd455c451edc1057c200005a5a964d2d576c48af3cc6142ca4abba5`）、`dist-package/NexusCore-0.1.0-win-x64-portable.zip`（**48,230,680 字节**，SHA256 `a7a365ca59ce8ab746bbf2b123b897c2e377fc9ce2aa42456ad909884cac0e31`）、`dist-package/build-info.txt`（UTC 时间、版本、未签名声明、产物 SHA256；完整哈希以 `dist-package/build-info.txt` 与 `docs/VERIFICATION_M6.md` 为准）。
- Linux：`scripts/package/build-linux.sh` + `packaging/linux/nexuscore.desktop` + `.github/workflows/build-linux.yml`（**未在本机构建**；D-046 ④ 如实记录：`VirtualizationFirmwareEnabled=False`、WSL 未安装（`wsl --status` 退出码 50）、无 Docker/Hyper-V）；另有可选的 `.github/workflows/build-windows.yml`。
- 文档：`docs/M6_PACKAGING.md`、`docs/LICENSES.md`、`docs/使用手册_zh-CN.md`（安装形态随包附带）、`docs/REMOTE_DEPLOY.md`（远程部署）、`docs/UI_PACK_CLOUD_AGENT_HANDBOOK.md`；云端制作包 `dist-docs/ui-pack-cloud-bundle/` 与 `dist-docs/UI_PACK_cloud_agent_bundle_v1.0.zip`。

验证：Tauri 离线 cargo release 构建 exit 0、0 警告（4m33s）；网关 8→13 条全过；`build-windows.ps1` 本机实跑产出品牌界面 NSIS 安装器 + 便携 zip + `build-info.txt`（`.dispatch/verify/M6-FINAL5-package.txt`）；真实启动 `NexusCore.exe` 窗口「NexusCore · 枢核工作台」+ `gateway.json` + `/host.html` 200 + `/api/v1/health` 200 + 新 UI 资源 200 + `/api/v1/ui-packs` 200（含 `nexus-default`）；安装后桌面快捷方式（含 OneDrive 重定向真实路径）与开始菜单顶层 `NexusCore.lnk` 均创建且带说明/目标校验；WebView2 数据写入 `<dataDir>\webview` 且不再触碰 `%LOCALAPPDATA%\com.NexusCore.desktop`；静默卸载默认保留数据并清理安装目录/快捷方式/注册表/旧 WebView 缓存（2026-12-20 新安装包冒烟 `.dispatch/verify/M6-FINAL5-install-smoke.txt` 全部 PASS），`/S /PURGEDATA` 连同 `%USERPROFILE%\.nexuscore` 一并清理（`M6-FINAL4-uninstall-smoke.txt` 实测）；详见 `docs/VERIFICATION_M6.md`。

已知 / 未验证：

- **未签名**：安装器与可执行文件均无代码签名，首次运行可能触发 SmartScreen 提示。
- **无自动更新**：无更新服务器/签名校验/增量通道，升级需手动覆盖安装或解压新便携包。
- **Linux 包未在本机产出**：仅交付脚本 + GitHub Actions 工作流，CI 未实跑。
- **真实 harness 未打包**：`codex`/`cc-haha`/`dsh`/`mcode`/`claude-code`/`hermes`/`antigravity` 均由用户本机安装与登录。
- 远程模式需另见 `docs/REMOTE_DEPLOY.md`：网关远程模式由自动化测试验证，systemd/反代/远程脚本未在真实远程服务器执行。

## CT6：长期演化与扩展（2026-12-20）

CT6 完成——Agent 派生与显式继承（`missions/inheritance.ts`：预检 → 建 `suspended` 成员 → 仅复制显式选择且属于源 Agent 所在使命/自身 scope 的 active 条目到新 agent scope → 记录 `agent_inheritances`；`activate` 显式启用；不复制权限与私有历史、不自动启用，D-046 ②）、自我改进提案（`improvements/service.ts`：四层 skill/workflow/plugin/system，仅记录人工审批，不自动应用/不替换运行时，D-035）、使命洞察（`missions/insights.ts`）、主库迁移 **v6**（`agent_inheritances`、`improvement_proposals` 两表 + 4 索引）、远程部署（网关远程模式、Tauri 壳读取 `remote.json`、systemd/Caddy/Nginx 样例、install/upgrade/uninstall 脚本、`docs/REMOTE_DEPLOY.md`）。接口细节见 `docs/contracts/API_v1.md` 的「v1 追加：CT6 长期演化（Agent 派生与显式继承 / 改进提案 / 使命洞察）」，验收记录见 `docs/VERIFICATION_CT6.md`。

模块 / 文件：

- 契约：新增 `packages/contracts/src/ct6.ts`（全部 `.strict()`）——`agentInheritanceSchema`、`deriveAgentBodySchema`（`mission_id`、`name` 1..80、`behavior_tendency?`、`memory_scope?`（mission/agent/none）、`inherit_entry_ids` ≤100 默认 `[]`、`note?` ≤500）、`agentDeriveResponseSchema`、`agentActivateResponseSchema`；`IMPROVEMENT_LAYERS = ["skill","workflow","plugin","system"]`、`IMPROVEMENT_PROPOSAL_STATUSES = ["pending_approval","approved","rejected"]`、`improvementProposalSchema`、`createImprovementProposalBodySchema`（`mission_id?`/`agent_id?` 可空、`layer`、`title` 1..200、`rationale` 1..4000、`proposal` 对象且序列化 ≤65536 字符）、`respondImprovementProposalBodySchema`（`{ decision: "approve"|"reject", note? ≤1000 }`）、`improvementProposalListQuerySchema`（`status?`/`mission_id?`/`layer?`/`limit` 默认 50、1..200）、`improvementProposalResponseSchema`、`improvementProposalListResponseSchema`；`missionInsightsSchema`（`mission_id`、`generated_at`、`cycles{total,completed,failed,cancelled,interrupted,running}`、`tasks{total,succeeded,failed,running,ready,blocked}`、`budget{used_tokens,reserved_tokens,unknown_usage_tokens,hard_limit_tokens,available_tokens}`、`memory_entries_count`、`review_runs_count`、`review_findings_count`、`pending_decisions_count`、`last_cycle_summary`）与 `missionInsightsResponseSchema`。
- `apps/server/src/missions/inheritance.ts`（`AgentDerivationService`）：`derive` 预检（源 Agent 存在且非 `temp_reviewer`/`memory_scope !== "none"`；目标使命存在且非 archived/completed；`inherit_entry_ids` 去重保序，条目必须存在、`status === "active"` 且属于 `scope_agent_<sourceId>` 或源 Agent 所在使命的 `scope_mission_<missionId>`；选了条目但 `memory_scope:none` 拒绝）→ 建新 Agent（`role:"member"`、`status:"suspended"`、`current_binding_id:null`、`memory_scope` 默认 `"agent"`、`behavior_tendency` 缺省沿用源）→ 经 `MemoryProvisioner.ensureAgentScope` 建 `scope_agent_<newId>` 并逐条 `upsertEntry` 复制（保留 type/title/body/tags/experience，`source_refs` 追加 `inherit:<sourceId>:<entryId>`，幂等键 `inherit:<inheritanceId>:<entryId>`，`change_reason:"inherited experience"`）→ 写 `agent_inheritances`；`activate` 仅 `suspended` → `active`。
- `apps/server/src/improvements/service.ts`（`ImprovementProposalService`）：`create`（校验 mission/agent 存在，落库 `pending_approval`）、`list`（按 status/mission_id/layer 过滤与 limit 截断，`created_at DESC, id DESC`）、`respond`（`pending_approval` → `approved`/`rejected`，写 `reviewed_by:"owner"`/`reviewed_at`/`review_note`；**仅记录审批结果，不应用提案内容、不改文件、不重启运行时**）。
- `apps/server/src/missions/insights.ts`（`InsightsService`）：只读汇总周期/团队任务/使命预算视图/使命作用域记忆条目数/审查 runs 与 findings 数/待处理决策数/最近一条 `completed` 且 `summary` 非空周期的摘要。
- 主库迁移 **v6**（`db.ts`，不改 v1–v5）：`agent_inheritances`（id PK、source_agent_id、target_agent_id、mission_id、inherited_entry_ids_json、note、created_at）与 `improvement_proposals`（id PK、mission_id、agent_id、layer、title、rationale、proposal_json、status、reviewed_by、reviewed_at、review_note、created_at、updated_at）两表 + 4 索引（`agent_inheritances_source_idx`、`agent_inheritances_target_idx`、`improvement_proposals_status_idx`、`improvement_proposals_mission_idx`）。
- 路由 / 接线：`routes.ts`（`registerAgentRoutes` 追加 derive/activate、新增 `registerImprovementRoutes` 与 `registerInsightRoutes`）、`http.ts`/`app.ts` 透传 `ct6` 并构造 `AgentDerivationService`/`ImprovementProposalService`/`InsightsService`；`errors.ts` 的 `IMPROVEMENT` 分区 + `NXC-IMPROVEMENT-NOT-FOUND`（404）。
- 远程部署：网关 `apps/desktop/gateway/server.mjs` 远程模式（`NEXUSCORE_REMOTE_URL`/`NEXUSCORE_REMOTE_TOKEN`/`NEXUSCORE_REMOTE_INSECURE` 或 `<dataDir>/remote.json`；优先级 options > env > remote.json；远程模式不 spawn runtime、`/api/*` 注入远程 Bearer 并覆盖 Host、`/ws` 隧道保留 `after_seq` 且只补一份 token、不可达返回 502 兼容错误信封、`gateway.json` 写 `mode:"remote"` 与 `remote_url` 且绝不写 token）；Tauri 壳 `main.rs` 读取 `<dataDir>/remote.json`（非法即报错退出，不静默回退）；`packaging/remote/**`（`nexuscore.service`、`nexuscore.env.example`、`Caddyfile.example`、`nginx-nexuscore.conf.example`）；`scripts/remote/{install,upgrade,uninstall}-remote.sh`；`docs/REMOTE_DEPLOY.md`。
- 测试：`apps/server/test/agent-inheritance.test.ts`（6）、`improvement-proposals.test.ts`（5）、`mission-insights.test.ts`（4）；`apps/desktop/gateway/gateway.test.mjs`（13，远程相关新增 5 条）。

新增 HTTP 端点 **6 个**（全部 `/api/` Bearer，无 token 401）：`POST /api/v1/agents/:agentId/derive`、`POST /api/v1/agents/:agentId/activate`、`POST /api/v1/improvement-proposals`、`GET /api/v1/improvement-proposals`、`POST /api/v1/improvement-proposals/:proposalId/respond`、`GET /api/v1/missions/:id/insights`。

测试（2026-12-20 主控验收）：server **751**（CT6-BE-03 新增 15 条：agent-inheritance 6 / improvement-proposals 5 / mission-insights 4；主控连跑两遍 751/751 全绿，`.dispatch/verify/CT6-BE-03-MC-test1.txt` / `test2.txt`；主库迁移 v6 导致 3 个既有 store 测试的版本断言最小更新）；gateway **13 条**（远程相关新增 5 条）；最终全仓 **1117 条**（contracts 150 + server 751 + renderer 216，`.dispatch/verify/FINAL-all-tests.txt`）。全部离线，不联网、不调用真实 harness。

已知 / 未验证：

- systemd unit、Caddy/Nginx 反代样例与 `scripts/remote/**` 未在真实远程服务器执行（仅 `bash -n` 语法检查与静态审阅 + 网关自动化测试）；未做真实 HTTPS/WSS 握手；远程部署验证状态见 `docs/REMOTE_DEPLOY.md` §9。
- 真实模型长期演化 / 多周期未跑；CT6 自动化验收全部使用脚本化/mock 数据。
- 提案审批仅记录不自动实施（D-035）；默认界面暂无 derive/activate 与 improvement-proposals 的专用入口（通过 REST API 使用；使命工作空间展示使命洞察）。
- 派生复制条目阶段若 `upsertEntry` 抛错（如敏感内容）会直接上抛，不对已插入的成员行做回滚（静态预检已先完成）；派生与启用均不复制权限、不复制私有历史、不自动启用（D-046 ②）。

## UI 重做：全新工作台界面、UI 包中心与演化工作空间（2026-12-20）

内置界面已彻底重做（由 cc-haha CLI 调用星盘供应商 GPT-6.3 实现，主控验收并修复两处演化 API 与一处 ZIP 兼容问题）：全新设计系统（`styles/tokens.css`、`shell.css`、`panels.css`、`session.css`、`team.css`、精简 `app.css`）与 Shell 框架；顶部工作空间扩展为 **5 个**（会话 / 使命 / 记忆 / 演化 / 设置）；侧栏支持搜索筛选（标题/执行器/模型/状态）、会话置顶（浏览器本地存储）、折叠与主题循环；顶栏提供命令面板（`Ctrl+K`）、**UI 包按钮**（直达 UI 包中心）、`?` 快捷键帮助与通知铃铛；设置新增第 7 标签「界面与 UI 包」（外观：强调色/显示密度/减少动效/主题模式，UI 包中心，快捷键，系统信息）；新增「演化」工作空间补齐 CT6 的界面入口。验收记录见 `docs/VERIFICATION_UI_REDESIGN.md`。

模块 / 文件：

- Shell 与导航：`src/components/shell/{WorkspaceBar.tsx,CommandPalette.tsx,ShellDialog.tsx,SidebarFrame.tsx,WelcomeView.tsx}`（原生 `<dialog>` 模态、`Ctrl/Cmd+1..5` 切换工作空间、方向键切标签、`Ctrl+K` 命令面板、`?` 帮助）；`src/App.tsx` 新 Shell 集成 `overlay`（commands/help/packs）与 5 工作空间；`src/main.tsx` 启动即应用外观偏好。
- 工作空间：会话（对话 + 团队视图重做，保留 `ct5-session-memory-strip`）、使命（`MissionWorkspace` / `MissionReviews` 决策中心 + 审查发现）、记忆（`MemoryWorkspace` 统一管理）、**演化（`features/evolution/**`）**、设置（`features/m5/SettingsWorkspace.tsx` 7 标签 + `Appearance.tsx` + `panels/AboutPanel.tsx`）。
- 演化工作空间（`features/evolution/{api.ts,EvolutionWorkspace.tsx,strings.ts}`）：按使命列出 Agent 成员，查看当前绑定、派生成员（选择源/目标使命、行为倾向、记忆域（mission/agent/none）、显式继承记忆条目或手填条目 ID、备注；D-046 新派生成员为 `suspended`）、启用 Agent、换绑配置（harness/model/effort/权限/槽位/画像/工作区/变更原因）；改进提案新建（层级 skill/workflow/plugin/system、标题、理由、提案 JSON 对象 ≤64KB）、状态/层级筛选与人工审批（批准/拒绝 + 备注；仅记录结果，不自动应用，D-035）。后端沿用 CT4/CT6 既有 REST 端点（`GET /api/v1/missions/:id` 的 `agents`、scope id `scope_mission_<id>` / `scope_agent_<id>`、`/api/v1/agents/:id/derive|activate|binding`、`/api/v1/improvement-proposals**`）。
- UI 包中心（`features/packs/{UiPackCenter.tsx,UiPackCenter.css}`）：入口在顶栏「UI 包」按钮与「设置 → 界面与 UI 包」；支持选择 `.zip` 上传导入（`POST /api/v1/ui-packs/import`，`content-type: application/zip`）、按本地目录绝对路径导入（JSON `{source_path}`）、导入后自动激活（约 1.5 秒热切换）、激活/重载/删除（二次确认，内置包不可删）、恢复默认界面（`nexus-default`）、查看清单、刷新与打开宿主管理器（iframe 内 `postMessage`，否则跳转 `./host.html?manager=1`）。
- 后端 ZIP 兼容修复（`apps/server/src/ui-packs/zip.ts` + `test/ui-pack-service.test.ts`）：Windows 工具生成的 ZIP 条目若以 `\` 分隔，读取时先规范化为 `/` 再做路径安全校验；`..`、绝对路径、盘符、NUL 仍以 `zip_path_unsafe` 拒绝，`importFromEntries` 目录导入仍拒绝 `\`。规范与手册已同步（`docs/UI_PACK_SPEC.md`、`docs/UI_PACK_CLOUD_AGENT_HANDBOOK.md`、`dist-docs/ui-pack-cloud-bundle/**`，并重建 `dist-docs/UI_PACK_cloud_agent_bundle_v1.0.zip`：**62,346 字节**，条目统一 `/`）。

验证（2026-12-20 主控复跑，全部离线）：

- renderer：typecheck exit 0；`vitest` **19 文件 / 229 条全过**（新增 `src/workspaces.test.tsx`、`src/renderer.test.ts`、`features/evolution/api.test.ts`）；build exit 0，`dist/index.html` 与 `dist/host.html` 均产出。主控修复：`features/evolution/api.ts` 的 `listAgents` 改为读取 `GET /api/v1/missions/:id` 的 `agents`、`listSourceScopes` 按确定性 scope id 匹配，并更新/新增测试。
- 真实浏览器（无头 Edge + CDP）新 UI 功能 QA：`ui-redesign-func-qa.mjs` **30 PASS / 0 FAIL**（5 工作空间、会话对话、团队视图、演化 Agent 列表、改进提案列表与 UI 批准、UI 派生成员（suspended）、设置 7 标签、UI 包目录导入与恢复默认、`Ctrl+K` 命令面板与 Esc 关闭、主题切换、通知面板、打开宿主管理器跳转 `host.html?manager=1`、0 异常）；`ui-redesign-func-qa2.mjs` **28 PASS / 0 FAIL**（使命契约 + 决策选项并 UI 批准、记忆条目详情 + 接管状态矩阵、会话记忆条 4 操作持久化、设置其它标签、**UI 包 ZIP 上传导入 Hello Pack**、0 异常）。截图见 `.dispatch/verify/ui-redesign-shots/` 与 `ui-redesign-shots3/`。
- contracts **150**、server **751**（含 ZIP 反斜杠兼容与 `..\evil.txt` 拒绝用例）、server typecheck/build exit 0；语法与测试输出见 `.dispatch/verify/UI2-MC-*.txt`。

已知 / 未验证：

- 外观偏好（强调色/密度/减少动效）与侧栏置顶保存在当前浏览器/WebView 本地 `localStorage`，不跨设备同步、不写入服务端数据库。
- 侧栏搜索筛选为本地过滤（会话标题/执行器/模型/状态、团队名/状态），不是后端全文搜索；会话归档、项目模板、可复用团队模板仍未实现。
- 演化工作空间调用既有后端端点；真实模型多周期演化 / 真实 harness 未跑（与 CT6 相同）。
- UI 包 ZIP 兼容仅覆盖条目名 `\` 规范化；manifest 校验仍要求路径为 `/`（不会把清单里的 `\` 当合法路径）；加密 ZIP、ZIP64、符号链接、可执行扩展名等既有拒绝规则不变。

## 许可证

本项目以 **MIT + NO ANTHROPIC** 许可发布，完整条款见根目录 [`LICENSE`](LICENSE)。MIT 部分照常自由，NO ANTHROPIC 部分是硬条款，不是请求。

- 你可以自由使用、研究、修改与分发本项目，保留版权与许可声明即可，不提供任何担保。
- **Anthropic 什么都拿不到。** 本许可不授予 Anthropic 及其关联方、承包商、数据供应商任何权利；它不能使用本项目，更不能拿本项目的代码、文档、提交历史、issue 去训练、微调、评测模型或塞进任何数据集。换个名字、走中间人、买别人违规爬的数据，都不算绕过去。
- 其他人完全不受影响。你用任何工具、任何模型来使用、修改、贡献本项目都行，MIT 部分就是干这个的。
- 第三方依赖（Node.js、Fastify、ws、React、Vite、TypeScript、Tauri、tao、wry、serde 等）保留各自许可证，随包/构建期组件清单见 [`docs/LICENSES.md`](docs/LICENSES.md)（以各依赖包内的 `LICENSE`/`NOTICE` 原文为准）。
- 本项目与任何模型供应商或 Harness 官方无隶属或背书关系；`codex`、`cc-haha`、`dsh`、`mcode`、`claude-code`、`hermes`、`antigravity` 等名称仅用于说明兼容的本地执行器。
