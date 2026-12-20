# Harness headless 形状（M0 静态勘察）

> 日期：2026-12-17。本轮**零模型调用、未执行任何 harness 可执行文件**（含 `--version` / `--help`）。
> 证据等级：`【静态确认：路径】` = 读到的包文件 / 手册 / 已有规格；`【待真测】` = 还没跑过进程。
> 字段名逐字照抄。任务书 §5 里若干 flag 与源码不符，以本节为准。

版本选择（npm registry，2026-12-17）：`@deepseek-ai/dsh` 没有正式版，`dist-tags.latest = 0.3.0-rc.3`。本轮隔离安装：

| 目录 | 包 | 版本 | engines |
|---|---|---|---|
| `.probe/dsh-0.1.7-rc.2` | `@deepseek-ai/dsh` | `0.1.7-rc.2` | 无 `engines` |
| `.probe/dsh-0.2.2-rc.5` | `@deepseek-ai/dsh` | `0.2.2-rc.5` | `node >=24.9.0` |
| `.probe/dsh-0.3.0-rc.3` | `@deepseek-ai/dsh` | `0.3.0-rc.3` | `node ^24.22.3 \|\| >=26.13.1` |
| `.probe/mcode` | `@minimax-ai/code` | `0.8.8` | `node >=22.19 <23 \|\| >=24 <27` |

0.2 与 0.3 的 `dsh-headless/lib/startup.js` 字节相同（5949）。0.3 相对 0.2 的 headless 参数面无新增。

---

## dsh（`@deepseek-ai/dsh`）

### ① 可执行入口

- bin 名 `dsh`，入口 `lib/bin.js`（Node ESM，shebang `#!/usr/bin/env node`）。【静态确认：`.probe/dsh-0.1.7-rc.2/node_modules/@deepseek-ai/dsh/package.json`，0.2 / 0.3 同字段】
- Windows 上 npm 会再生成 `dsh.cmd` shim；本轮装在 `.probe/<ver>/node_modules/.bin/`，不是全局。【静态确认：package.json `bin`】
- launcher 只解析自己的旗，其余原样交给 profile。【静态确认：`.../dsh/lib/bin.js` 头注释】

launcher 旗：`--profile <name>`、`--from-default-profile <name>`、`--patch <path>`（可重复）、`--dump-config`、`--dump-default-config`、`--dump-config-schema`。`dsh <name>` 等价于 `dsh --profile <name>`。`desktop` 这个 profile 名被拒绝。【静态确认：`lib/bin.js`】

### ② headless argv

prompt **不是**必须只走 stdin。三种都合法：

- 位置参数：`dsh --profile headless "run the tests"`（多词用空格拼起来）
- 省略位置参数且 stdin 不是 TTY：从 stdin 读整段
- 单独一个 `-`：明确从 stdin 读。`-` 不能和别的任务词混用

【静态确认：`@deepseek-ai/dsh-headless/README.md` 与 `lib/startup.js`】

**没有** `--output-format`、`--model`、`--effort`、`--resume`、`--session`。任务书 §5.1 的这几个 flag 名与 0.1.7-rc.2 / 0.2.2-rc.5 / 0.3.0-rc.3 都不符。

headless 自己的旗：

| 版本 | 旗 |
|---|---|
| 0.1.7-rc.2 | `--json`、`--session-id <id>`、`-h/--help` |
| 0.2.2-rc.5 与 0.3.0-rc.3 | 上面三个，再加 `--permission-mode <preset>`、`--approval-policy <policy>`、`--add-dir <path>`（可重复） |

【静态确认：三份 `dsh-headless/lib/startup.js`】

`--profile` 属于 launcher，要写在 headless 旗前面，例如 `dsh --profile headless --json --session-id <id> ...`。README 也写 `dsh headless ...`（位置参数缩写）。【静态确认：`lib/bin.js`、`startup.js` help 文本】

### ③ 输出流

默认：最终回答一行到 stdout；推理增量到 stderr，前缀 `dsh: reasoning:`。失败时 stderr 为 `dsh: <code>: <message>` 或 `dsh: <message>`，退出码 1。【静态确认：`dsh-headless/README.md`】

`--json`：stdout 改为 NDJSON。事件 `type` 字面量：

| type | 字段 |
|---|---|
| `session` | `sessionId`，`cwd` |
| `status` | `phase` = `turn_start` \| `step_start` \| `step_end` \| `turn_end`；另有 `turn`、`step`（step 相位）、`reason`（仅 `turn_end`）。`phase:"step_end"` 且 usage 完整时带 `usage` |
| `thinking` | `text` |
| `text` | `text` |
| `tool_call` | `callId`，`tool`，`input` |
| `tool_result` | `callId`，`status`（`error` \| `completed`），`result`，可选 `error` |
| `final` | `sessionId`，`reason`，`text` |
| `error` | `message`（用法错误会先写一条再退出；runner 在 turn 外失败也会写） |

【静态确认：0.2 `dsh-headless/lib/json-stream-Dc3g2Bl1.js`；0.1 的 `json-stream-BA-F3lfb.js` 与 0.3 的同名文件 `type:` 集合一致】

`usage` 对象键是 camelCase，**不是** snake_case：`inputTokens`、`outputTokens`、可选 `totalTokens`、`cacheReadTokens`、`cacheWriteTokens`、`reasoningTokens`。源码里 `input_tokens` 出现次数为 0。任务书里的 `inputTokens → input_tokens` 是旧适配器映射，不是 dsh 自己的输出。【静态确认：`json-stream-Dc3g2Bl1.js`】

`text` / `thinking` 在 step 提交时才发，不是逐 token。除 `final` 外字符串封顶 8 KiB，带 `truncated`。turn 内失败仍以 `final` 结束、不一定有 `error`；退出码 1 和 `turn_end.reason` 才是失败信号。【静态确认：README】

真实样例字节【待真测】。

### ④ 会话 id

- 不传时新建 `session-<uuid>`，写在首条 `session.sessionId` 和 `final.sessionId`。
- 续接：`--session-id <id>`（不是 `--resume` / `--session`）。未知 id、cwd 不一致、子代理/fork、preset 对不上、进程内已有同 id Agent，都在跑任务前失败。
- id 按原样使用，空格也算。

【静态确认：README + `startup.js` + json-stream 的 `agent.id`】

### ⑤ 模型 / effort / 权限

- **没有** CLI `--model` / `--effort`。模型来自组合树里的 `agentDefaultModel`。【静态确认：0.2 README「--model idx 未出现」；实现注释写 runner 读 `agentDefaultModel`】
- 临时覆盖走 launcher 的 `--patch <path>`，或改 `$DSH_HOME/profiles/<name>/cordis.patch.yml`。overlay 是 YAML 补丁列表，不是单独的 provider JSON。认证恢复示例是把 `credentials` / `authorization` / `deepseek-account` 的 `disabled` 设为 `false`。【静态确认：0.2 `dsh-headless/README.md`】
- 具体 model / effort 该写在哪条 patch id 上【待真测】（本轮只确认没有对应 CLI flag）。
- 权限分界：
  - **0.1.7-rc.2 没有** `--permission-mode` / `--approval-policy` / `--add-dir`。
  - **0.2.2-rc.5 起有**（0.3.0-rc.3 相同）。没有「运行时 semver 判断」；是 headless 包的 option 注册差异。
- `--approval-policy` 取值来自 `APPROVAL_POLICIES = ["ask", "never"]`。【静态确认：`@deepseek-ai/dsh-user-approval/lib/index.js`】
- `--permission-mode` 是预设名字符串，源码里出现的名字包括 `read-only`、`workspace-write`、`danger-full-access`、`plan-mode`。空字符串会被拒。预设是否都已注册【待真测】。【静态确认：`startup.js` 非空校验；`dsh-permission-presets` 字面量】
- `--add-dir` 只在 `workspace-write` 下追加绝对路径，可重复。【静态确认：`startup.js` help 文本】

### ⑥ 无凭据

headless 默认**不**挂保存的登录态，只走环境变量；空的导出变量会盖住 `.env`。要恢复存储凭据必须打上面的 `--patch`。未登录时的具体 stderr / 退出码【待真测】。【静态确认：0.2 README overlay 段】

### ⑦ 已安装与版本

- 已安装：能解析到 `lib/bin.js` 且相邻 `package.json` 的 `name` 为 `@deepseek-ai/dsh`。
- 版本：读该 `package.json` 的 `version`。包内 `getDshRuntimeVersion()` 也是读 `dsh-app-boot/package.json`，**不要**执行 `dsh --version`（launcher 有 `-V, --version`，会跑进程）。【静态确认：`dsh-app-boot/lib/index.js`】
- 数据目录：`$DSH_HOME`（未设置时的默认路径本轮未追到用户目录，探测脚本必须显式设置）。profile 在 `$DSH_HOME/profiles/<name>/`。【静态确认：README】
- `slots.json` 不是这三个 npm 包里的文件名。全包检索 `slots.json` 在 `@deepseek-ai/dsh` 入口与 headless README 均未作为存储格式出现。旧项目「多版本槽位」是 Hermes 侧自己的目录布局，不是 dsh CLI 的协议。【静态确认：本轮对 0.1 入口与 headless 文档的检索；与任务书 §5.1 的「实测 HTTP slots」不是同一层】

---

## cc-haha

不安装、不执行。本机 sidecar 已存在，见 `ENV_INVENTORY.md`。

### ① 入口

- 优先：`%USERPROFILE%\.local\share\cc-haha-cli\claude-sidecar-x86_64-pc-windows-msvc.exe`，argv 必须插入子命令 `cli`，并带 `--app-root <同一目录>`。【静态确认：`C:\chang_tian_\Hermes改进\scripts\run_grok47_backend.py` 第 58–66 行；本机该 exe 存在，size=135822336】
- 否则：`cmd.exe /c cc-haha`。shim 在 `%USERPROFILE%\.local\bin\cc-haha.cmd`（size=413）。`.cmd` 走 stdin 不可靠。【静态确认：任务书 §5.2 / §8.4，读码】

### ② headless argv

已跑通过的形态（prompt 在 argv，不走 stdin；该脚本 `stdin=DEVNULL`）：

```text
<sidecar.exe> cli --app-root <cc-haha-cli 目录>
  -p <prompt>
  --model <name>
  --effort <low|medium|high|max|auto>
  --settings <临时 json>
  --permission-mode <mode>
  --verbose
  --output-format stream-json
```

【静态确认：`run_grok47_backend.py` 第 70–84 行；手册第 6 节有同名旗】

手册第 6 节还有：`-c`、`-r [id]`、`--fork-session`、`--purge`、`--dangerously-skip-permissions`、`--allowedTools`、`--tools`、`--max-turns`、`--max-budget-usd`、`--append-system-prompt`、`--debug-file`。`--output-format json` 在手册里与 `-p` 搭配；`stream-json` 手册表只写了 `json`，`stream-json` 以已跑通脚本为准。【静态确认：手册第 6 节】

`--settings` 文件是 JSON，可含 `model`、`providerEnvOwner`、`env`。密钥只放这个文件，用完删除。【静态确认：`run_grok47_backend.py` settings 对象；任务书 §5.2】

非 exe 的 `.cmd`：prompt 用 `-p @临时文件`，不要靠 stdin。【静态确认：任务书 §5.2，读码，未在本轮复跑】

### ③ 输出流

`stream-json` 时 stdout 一行一个 JSON。已观察过的类型：

- `system` 且 `subtype:"init"`：`session_id`，`tools`
- `assistant`：`message.content[]`，块 `type` 为 `tool_use`（`name`、`input`）或 `text`（`text`）
- `result`：`result`，`is_error`，`duration_ms`，`num_turns`

【静态确认：`run_grok47_backend.py` 第 111–130 行，这是旧项目一次真实运行的解析代码，不是本轮新跑】

规格里还写了 `stream_event`（`thinking_delta` / `text_delta` / `tool_use`）和 `user` 工具结果，以及 `result.usage` 的 `input_tokens`、`output_tokens`、`cache_read_input_tokens`。那些字段本轮没有新的样本。【待真测】【来源：`docs/BACKEND_HARNESS_SPEC.md` §3.2，读码】

非 JSON 的 stdout 行在那个脚本里当 `[raw]` 打掉。

### ④ 会话 id

- 从 `system/init` 的 `session_id` 拿。【静态确认：`run_grok47_backend.py`】
- 续接：手册 `-c`（当前目录上一次）、`-r [id]`、`--fork-session`。规格写追加 `--resume <id>`。【`--resume` 这个拼写：手册第 6 节表没有，规格有；待真测】

### ⑤ 模型 / effort / 权限

- `--model`、`--effort`（`low` / `medium` / `high` / `max` / `auto`）。【静态确认：手册第 6 节】
- `--permission-mode`：`default`、`acceptEdits`、`plan`、`dontAsk`、`bypassPermissions`。【静态确认：手册第 3 节表】
- 供应商切换不靠改用户的 `providers.json`；用临时 `--settings`。【静态确认：规格 §3.2】

### ⑥ 无凭据

手册场景 1：`API Error: Unable to connect` 或 `Not logged in`。精确退出码与 stream-json 形状【待真测】。

### ⑦ 已安装与版本

- 已安装：sidecar exe 或 `cc-haha.cmd` 文件存在。
- 版本：读文件 size/mtime，**禁止**跑 `--version`。本机计划任务 `cc-haha Token Collector` 会写 `~/.claude/cc-haha/external-token-usage.json`；`--version` 会不会写用户目录未验证，一律当成会写。【静态确认：任务书 §5.2】

---

## hermes

只读 `C:\chang_tian_\Hermes改进\unpacked\runtime`。不要求跑起来。旧项目里它是宿主，不是外部 CLI。

### ① 入口

- `hermes-agent-cn-runtime-win32-x64.exe`（size=39936，是 shim 不是完整解释器）
- 旁边 `entry.py`：把 `sys.argv[0]` 改成 `hermes`，再 `from hermes_cli.main import main`。Windows 上把 `sys.executable` 指到同目录 `python/python.exe`。
- 特殊 argv：`--teams-profile-maintenance` 会转去跑旁边的 `profiles.py`。
- 未设置 `HERMES_HOME` 时，`entry.py` 把它设成 `runtime` 的上两级下的 `hermes-home`（对这条 unpacked 路径就是 `C:\chang_tian_\Hermes改进\hermes-home`）。探测时必须自己设 `HERMES_HOME`，不能靠这个默认值。【静态确认：`entry.py`】

`_internal` 里有 `hermes_cli/`、`tui_gateway/`、`cli.py`。

### ② headless 候选

**没有**已经证实的「一条命令进 headless NDJSON」入口。【待真测】

源码里和「非交互」直接相关的旗（`hermes_cli/_parser.py`）：

- `-q` / `--query`
- `--query-file`
- `-z` / `--oneshot`
- `-r` / `--resume`
- `-c` / `--continue`
- `-m` / `--model`
- `--provider`
- `--reasoning`
- `--yolo`
- `--safe-mode`
- `--ignore-user-config`
- `--tui` / `--cli`
- `--pass-session-id`
- `--max-turns`
- `--source`

`main.py` 注释写明：管道上的 `hermes … chat -q` 是给 kanban / cron 用的 headless 形态，因为非 TTY 不能开 Ink TUI。【静态确认：`hermes_cli/main.py` 约第 13207 字附近的注释】这只说明**意图**，本轮没跑。

另一条候选是进程内 `tui_gateway`：JSON-RPC，stdio（`tui_gateway.entry`）或 WebSocket（`tui_gateway.ws`）。【静态确认：`tui_gateway/transport.py` 模块文档】方法面很大（会话、prompt、工具），不是一个干净的「外部 exec」。新项目要把它当外部执行器时，这条协议【待真测】能不能在不写用户目录的前提下单独拉起来。

### ③ 输出

`chat -q` 的 stdout 格式【待真测】。gateway 是 JSON-RPC 帧，不是 NDJSON 事件流。【静态确认：transport.py 文档】

### ④ 会话 id

parser 有 `-r/--resume`、`-c/--continue`、`--pass-session-id`。id 从哪一行输出里取【待真测】。

### ⑤ 模型 / effort / 权限

`--model`、`--provider`、`--reasoning`。没有在 parser 里看到 `--effort` 这个词。`--yolo` 像是放开确认，`--safe-mode` 相反；和 dsh/cc-haha 的 permission-mode 不是同一套名字。【静态确认：`_parser.py` 旗列表】语义【待真测】。

### ⑥ 无凭据

【待真测】。`entry.py` 会改 `HERMES_HOME` 默认值，失败形态探测必须把 home 指到隔离目录。

### ⑦ 已安装与版本

- 旧 runtime：`entry.py` 与 `hermes-agent-cn-runtime-win32-x64.exe` 都在。这不是「已安装的 hermes CLI」，全局 `hermes` 命令本轮未当安装项。
- 不要跑 `--version`。`_parser.py` 有 `-V/--version`。

---

## minimax-code（`@minimax-ai/code@0.8.8`）

### ① 入口

- bin：`mcode` → `./cli.js`，`mcode-tools` → `./mcode-tools.js`。【静态确认：`.probe/mcode/node_modules/@minimax-ai/code/package.json`】
- Windows shim 会是 `mcode.cmd`。全局未安装（见清单）。
- `engines.node`：`>=22.19 <23 || >=24 <27`。

### ② headless argv

`mcode exec` 的旗（从 `chunks/run-exec-command-XEEZOWHA.js` 的 `--` 字面量与校验函数抄出）：

`--advisor`、`--config`、`--continue`、`--cwd`、`--diagnostics-dir`、`--effort`、`--file`、`--input`、`--input-format`、`--max-steps`、`--mode`、`--output-format`、`--output-last-message`、`--output-schema`、`--permission`、`--prompt-mode`、`--session`、`--timeout`

校验白名单：

| 旗 | 允许值 | 默认 |
|---|---|---|
| `--input-format` | `text` \| `json` | `text` |
| `--output-format` | `text` \| `json` \| `stream-json` | `text` |
| `--permission` | `ask` \| `smart` \| `full` \| `off` | `smart` |
| `--mode` | `standard` \| `lightweight` | `standard` |
| `--prompt-mode` | `tui` \| `coding` \| `work` | `tui` |

【静态确认：`run-exec-command-XEEZOWHA.js` 里 `$("--input-format", ...)` 那段】

- 位置参数 prompt 与 `--input` 不能同时用。
- `--input -` 表示从 stdin 读。
- `--session` 与 `--continue` 互斥。`--mode lightweight` 不能带 `--session` / `--continue`。
- `--permission ask` 直接抛错：需要交互宿主，exec 只能用 `smart` / `full` / `off`。
- 没有 `--resume` 这个 exec 旗（其它 chunk 里有 `--resume` 字样，不属于这条 exec 校验）。续接是 `--session <id>` 或 `--continue`。
- README 还写了 `-m/--model`、`--no-ptc`、`mcode exec review`。【静态确认：`README.zh-CN.md` Headless 与 CI 段】`--model` 在 exec 文件的 flag 扫描里没有以 `--model` 形式出现在上面的集合中；README 与 `session:` 附近的 `e.model` 都表明执行期认 model。旗到底是 `--model` 还是只写在 config 里【待真测】（README 示例是 `mcode exec --model ... --effort ...`）。

stdin JSON（`--input-format json`）：合法 JSON 字符串，或对象 `{ "prompt": "<string>" }`。其它形状直接报 `--input-format json accepts a JSON string or an object with string prompt.`【静态确认：同文件 `function vr`】

### ③ 输出流

`--output-format stream-json`：一行一个 JSON。公共字段：

`schemaVersion`（字面量 `1`）、`sequence`、`timestampMs`、`runId`、`sessionId`、`turnId`，再加 `type`。

`type` 字面量：

- `exec.started`
- `exec.completed`（带 `result`）
- `session.started` 或 `session.resumed`（由是否 resume 决定，不是两个都发）
- `turn.started`
- `turn.completed` / `turn.failed`（字面量存在；哪条在成功路径上【待真测】）
- `item.started` / `item.updated` / `item.completed`
- `model.replaced`（仅当发生模型替换）
- `exec.result` 是 **json 格式**的结果对象类型，字段包括 `runId`、`sessionId`、`turnId`、`status`、`durationMs`，可选 `output`、`error`、`usage`、`usageSource`、`usageIncomplete`、`usageTotalIncludesCacheRead`、`requestedModel`、`model`、`modelReplacement`、`advisor`

【静态确认：同文件 `event()` / `complete()` / `function mt`】

`item` 形状：

- `type:"reasoning"`，增量 `contentDelta`，完成时 `content`
- `type:"agent_message"`，同样 `contentDelta` / `content`
- `type:"tool_call"`，内嵌 `toolCall`

id 形如 `<messageId>:reasoning`、`:message`、`:tool:<n>`。【静态确认：`function Tr` / `At`】

`usage` 在 `exec.result` 里是对象，值必须是有限数字；键名在这份校验里没有写死成 `inputTokens` 或 `input_tokens`（`Yt()` 只检查值类型）。README：`usageTotalIncludesCacheRead: true` 表示 `usage.totalTokens` 含 input、output、cache read、cache write，reasoning 算在 output 里。【静态确认：README.zh-CN.md】精确键名【待真测】。

`status`：`succeeded` \| `failed` \| `timeout` \| `cancelled` \| `limit_exceeded`。`awaiting-user-continuation` 会被改写成 `failed`，`error.code = INTERACTION_NOT_AVAILABLE`。

### ④ 会话 id

从事件的 `sessionId`（和 `exec.result.sessionId`）拿。下一轮传 `--session <id>`，或 `--continue`（不带 id，互斥）。【静态确认：校验函数 + `event()` 字段】

### ⑤ 模型 / effort / 权限

- `--effort`：非空字符串，只对这一次 Run 生效，不写回 session。非法强度应非零退出，不静默降级。【静态确认：README + `Mt()`】
- `--model`：README 示例 `provider/model`。`#xhigh` 后缀不会当 effort，会被当成模型身份的一部分。【静态确认：README】
- `--permission`：见上表。没有 `--permission-mode` 这个名字。
- `--advisor provider/model` 才会开顾问；exec 不继承默认顾问。

### ⑥ 无凭据 / 数据目录

- 数据目录环境变量：**`MINIMAX_DATA_DIR`**，其次 `MAVIS_DATA_DIR`。解析函数：`process.env.MINIMAX_DATA_DIR?.trim() || process.env.MAVIS_DATA_DIR?.trim()`。【静态确认：`chunks/chunk-4P2DW7MH.js` 的 `ug()`】任务书猜的变量名成立。
- 另有 CLI 覆盖 `data-dir`（`so("data-dir")`）和 `DATA_DIR`。探测必须设 `MINIMAX_DATA_DIR`，避免落到用户目录。
- 登录文件：`<authHome>/auth.json`（`kind:"file"` 的存储类）。【静态确认：`chunks/chunk-OY5JG7UK.js`，只看到路径拼接，未读内容】
- 本机 `~/.minimax/auth.json` **不存在**；`~/.minimax/config.yaml` 存在（size=6473，内容未读）。无登录时 exec 的退出形态【待真测】。
- TUI 之外的 `mcode-tools` 没有共享登录态时，broker 调用会因需要认证失败。这是 tools 子命令，不是 `mcode exec`。【静态确认：README】

### ⑦ 已安装与版本

- 已安装：`cli.js` 旁边的 `package.json` `name==@minimax-ai/code`。
- 版本：读 `version`，禁止跑 `mcode --version`。
- 全局 CLI：未安装。

---

## codex

本机全局 npm：`@openai/codex@0.177.4`。本轮未执行。

### ① 入口

- 用户可见：`%APPDATA%\npm\codex.cmd`（size=341）和 `codex.ps1`。探测要用 `.cmd`，避开 PowerShell ExecutionPolicy。【来源：`docs/BACKEND_HARNESS_SPEC.md` §2.1，读码建议】
- 包入口：`node_modules/@openai/codex/bin/codex.js`，再按平台 spawn 原生 exe。
- 本机 exe：`...\@openai\codex\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\bin\codex.exe`（size=389464880）。平台包 version 字段是 `0.177.4-win32-x64`。【静态确认：该 `package.json` 与文件存在】

### ②–⑤ 协议

沿用规格，**本轮未在 exe 里复核**（原生二进制，不跑 `--help`）：

- 优先 app-server JSON-RPC：`initialize` → `thread/start` 或 `thread/resume` → `turn/start`。模型、cwd、effort、`service_tier` 在 turn 参数里，不在一条 NDJSON CLI 上。【来源：`BACKEND_HARNESS_SPEC.md` §3.2；置信度：读码】
- CLI 形态（任务书 §5.3）：`-m <model>`，`-c model_reasoning_effort=<effort>`。【来源：任务书，读码，未在本轮打开的 js 里重见】
- 会话 id：`thread_id`，续接 `thread/resume`。【来源：规格】
- 客户端可以 `env=` 盖在继承环境之上。【来源：任务书 §5.3】

### ⑥ 无凭据

登录判据文件 `~/.codex/auth.json` 存在（size=4143，未读）。未登录失败形态【待真测】。

### ⑦ 版本

读 `@openai/codex/package.json` 的 `version`（本机 `0.177.4`）。不要跑 `codex --version`。

---

## claude-code

本机**没有**官方 `claude` 可执行文件（`Get-Command claude` 无结果；`~/.claude/.credentials.json` 不存在）。不要把 `cc-haha.cmd` 当成它。

形状只引用任务书 §5.4 与规格 §3.2，置信度：读码，未真测：

- `-p`、`--model`、`--effort`、`--output-format`、`--permission-mode`、`--resume <session_id>`、`--include-partial-messages`
- 事件与 cc-haha 同一套 stream-json（`system/init`、`stream_event`、`user`、`result`）
- `.cmd` 与 `.exe` 行为不同；`.cmd` 不要靠 stdin
- 安装判定：`claude.cmd` / `claude.exe`，路径不要和 cc-haha 混淆
- 版本：读安装目录的 `package.json`，禁止 `--version`

官方包名规格写的是 `npm install -g @anthropic-ai/claude-code`。本轮没有装。

---

## antigravity（agy）

### ① 入口

本机 exe：`%LOCALAPPDATA%\agy\bin\agy.exe`（size=310732544）。旁边没有第二份文件，也没有可直接读的 `package.json`。版本号 **1.5.32 只出现在工单与 `docs/ROADMAP.md`**，本轮**不能**从文件元数据证实，标【待真测】（禁止跑 `agy --version`）。

### ②–⑤

沿用规格 / 任务书 §5.5，置信度：读码，本轮未在二进制里复核：

```text
agy -p <prompt> --output-format stream-json --mode accept-edits
    --model <m> --print-timeout <N>s [--effort <e>] [--conversation <id>]
```

- `--model` / `--effort` 必须在 `-p` 前面。`--print-timeout` 带 `s`。
- 事件：`init.conversation_id`；`step_update` 的 `step_type` 为 `agent_response`（`text_delta`）或 `tool`（`ACTIVE` / `DONE`）；`usage`。
- 续接：`--conversation <id>`。
- effort 允许值规格写了 `none|low|medium|high|xhigh|max`。

### ⑥ 无凭据 / 封禁

任务书：用户账号已被 403（TOS），桌面版和 CLI 都不可用。卡片要显示未登录/被封，不能 500。本轮未发任何请求，这个 403 不是本轮测的。

登录态相关目录 `~/.gemini/antigravity-cli` 存在（目录 size 元数据 4096，未列内容、未读 token）。

### ⑦ 已安装

`agy.exe` 文件存在即视为安装。版本不要靠 `--version`。

---

## 四家主力待真测项

| harness | 待真测 |
|---|---|
| dsh 0.1.7-rc.2 / 0.2.2-rc.5 / 0.3.0-rc.3 | 隔离 `DSH_HOME` 下真跑 `--profile headless --json`；确认 NDJSON 字节与退出码；无凭据 stderr；`--permission-mode` 预设名是否都被接受；model/effort 的 patch 写法；0.1 只读是否真的没有权限闸 |
| cc-haha | 用 sidecar（不要 `--version`）对临时 `--settings` 打一条最短 stream-json；核对 `stream_event` / `usage` / `--resume` 拼写；确认进程不写 `~/.claude` |
| hermes | `chat -q` 或 `--oneshot` 在隔离 `HERMES_HOME` 下是否真是 headless；stdout 是纯文本还是 JSON；会话 id 怎么打印；gateway stdio 能否当外部执行器 |
| minimax-code 0.8.8 | 隔离 `MINIMAX_DATA_DIR` 下 `mcode exec --input - --input-format json --output-format stream-json`；`usage` 键名；无 `auth.json` 时的退出形态；`--model` 旗是否在 exec 路径生效 |

---

## A2 真实探针标注（2026-12-20）

上面是 M0 的静态勘察，零模型调用、没执行过任何 harness。这一节把关键结论
逐条对上真实进程：七家全部隔离安装后跑了 122 个零成本场景（无凭据、假
凭据、本机 mock 的 401、坏参数、坏目录、未安装、被杀、超时、stdout 提前
关闭），证据在 `docs/evidence/a2-probes/`，逐家错误分类在同目录的
`ERROR_TAXONOMY.md`。标注分三档：**证实**、**推翻**、**待真实调用**（零成本
拿不到的，不拿读码凑）。版本和 M0 略有出入的地方标了出来：mcode 是 0.8.9
（M0 读的 0.8.8），dsh 多了 0.3.0-rc.4，agy 是 1.6.1（工单上那个 1.5.32
至今没人证实过），Codex 0.179.0，Claude Code 2.1.353，Hermes v1.0.8，
cc-haha v0.9.6。

### 任务书点名要核的四件事

| 问题 | 结论 |
|---|---|
| mcode 的 `--model` 是否被 exec 接受 | **证实接受。** 它是 exec 帮助里的正式选项（`--model <provider/model>`，只对这次 Run 生效），传了走到未登录那一步，不报未知选项。UI 默认传它不踩雷，`omit_model_flag` 那个逃生门可以退役了 |
| Claude Code 的 `-p @文件` 展不展开 | **不展开。** `@不存在的文件` 和 `@真文件` 的输出一模一样，都直接走到认证，没有任何文件错误，说明 `@…` 被当普通 prompt 文本发出去。适配器长 prompt 和 .cmd 路径靠 @文件传 prompt，模型收到的是一个路径字符串，这是真 bug，得改走 stdin 或别的路 |
| `--effort auto` 是不是官方取值 | **推翻，两家都不是。** 官方合法值是 `low/medium/high/xhigh/max`，传 auto 只在 stderr 警告一句然后静默用默认值；cc-haha 是 `low/medium/high/xhigh/max/ultracode` 或整数，传 auto 直接硬错误退出。适配器给两家同一份含 auto 的列表，等于一边静默降级、一边必挂 |
| agy 的输出格式是 text 还是 stream-json | **都真。** 帮助写明 `--output-format` 有 `text, json, stream-json`，两份旧文档各对一半。但事件形状和旧规格对不上：无登录终局是 `{"event":"result","result":{…}}` 包一层，不是规格写的 `init.conversation_id` 那套，解析器得按证据重核 |
| Hermes 的 headless 入口 | **搞清了，而且比猜的好。** `chat --oneshot -q` 拼接成立，`chat -q` 在非 TTY 下也是一问一答；更关键的是有 `--format stream-json`，发 NDJSON 的 `system/init` 和带 `session_id`/`tokens`/`error` 的 `result`。适配器 chat 通道自认「无流式、无工具卡片」是没用上这条，gateway JSON-RPC 那条重路可能根本不需要 |

### 逐家标注

**dsh。** 证实：没有 `--model`/`--effort`/`--resume`（带 `--json` 时未知
选项回一条 NDJSON error）；权限旗 0.2.2 起才有，0.1.7 报未知选项；
`--approval-policy` 是 ask/never；无凭据是结构化的 `MISSING_CREDENTIAL`，
事件序 session → turn_start → step_start → step_end → turn_end → final；
stdin 的 `-`、空 prompt 报错、未知 session 报错都和 README 一致。推翻一处：
权限预设全集是 `read-only, workspace-write, danger-full-access`，源码里
见过的 `plan-mode` 没注册。补一处版本差异：0.1.7 的 `final` 只有 `text`，
错误码得去 `turn_end.reason` 拿，0.2.2 起 final 才带 `sessionId` 和
`reason`。待真实调用：usage 的 camelCase 键名、tool 事件、model/effort 的
patch 写法、真 401（本机到 api.deepseek.com 不通，假 key 只测到
`TRANSPORT`）。0.3.0-rc.4 要 node `^24.22.3`，本机 24.22.1 报 EBADENGINE
但能跑。

**cc-haha。** 证实：sidecar 要 `cli --app-root <目录>`，不带模式参数退出码
2；`--resume` 拼写是真的（`-r, --resume [value]`，未知会话回
`error_during_execution`）；stream-json 的 init/assistant/result 形状和旧
脚本的解析一致；无凭据是 `error:"authentication_failed"` 加 `Not logged
in`。推翻：effort 没有 auto（见上），手册那份列表过期了。版本命令回
`999.0.0-local`，所以「禁止跑 --version、读文件元数据」不只是安全考虑，
那命令本身就不给真版本。待真实调用：stream_event、usage 字段、工具调用。
这一家全程只黑盒调用官方 Releases 二进制，没克隆没读源码。

**Hermes。** 证实：`chat -q` 和 `chat --oneshot -q` 都是 headless，`-z`
存在，`--model/--provider/--reasoning/--yolo/--safe-mode/--resume/
--pass-session-id` 都在 chat 旗表里，会话 id 在退出时打印（stream-json 里
直接是字段）。推翻两处：顶层没有 `-q`（退出码 2），M0 把 parser 的旗混在
一层了；还有更要紧的，官方安装的依赖绑在安装时的 `HERMES_HOME` 里，换个
全新 home 直接 `ModuleNotFoundError`，所以「隔离 home」对这家不能只改环境
变量。`--provider custom --base-url --api-key` 实测通，mock 401 回结构化
`result.error:"HTTP 401: …"`。待真实调用：stream-json 的工具/增量事件、
gateway stdio 还值不值得做。

**mcode。** 证实：exec 旗表和白名单基本全对，`--permission ask` 在 exec
里直接抛、坏 stdin JSON 的报错原文、续接是 `--session`/`--continue`、
`MINIMAX_DATA_DIR` 生效。补上 M0 没测到的：退出码分语义（1 未知选项、2
用法、3 未登录、4 运行时），失败时 stream-json 一条事件都不发、只有 stderr
一行。安装探针有个硬结论：`--ignore-scripts` 装出的包跑不了 exec，
better-sqlite3 原生绑定缺失，A11 的隔离安装不能图安全关脚本。待真实调用：
usage 键名、未知会话和坏 effort 的真实形态（都先撞未登录）、
`model.replaced`。

**Codex。** 证实：app-server JSON-RPC 的 initialize → thread/start →
turn/start 按适配器的字段能走通，`thread.id`、`turn.id`、`item/started`
这些形状都在证据里，未知方法的报错附了全部合法方法名。推翻或者说补上
最要紧的一条：无凭据时握手和建线程全部成功，它根本不查登录态，直接连
WebSocket 重试，所以「握手成功」不能当健康信号，得靠 `codex login status`
前置探测；凭据变量是 `CODEX_API_KEY` 不是 `OPENAI_API_KEY`。`CODEX_HOME`
必须预先存在。待真实调用：401、工具事件、审批请求、usage。

**Claude Code。** 证实：`-p`/`--model`/`--effort`/`--output-format`/
`--permission-mode`/`--resume`/`--include-partial-messages` 全在，
stream-json 是 init → status → assistant → result，init 里有工具表、
`apiKeySource` 和版本号。推翻：`@文件` 不展开、effort 没有 auto（见上）；
权限模式官方列的是 `acceptEdits, auto, bypassPermissions, manual,
dontAsk, plan`，适配器的 `default` 实测能当别名用，但它缺 `auto` 和
`manual`。401 和网络错误靠 `api_retry` 的 `error_status` 分，而且 401 也
会重试满 10 次。待真实调用：工具调用、partial messages、限流和额度。

**Antigravity。** 证实：旗表基本全对（`--mode accept-edits|auto|plan`、
`--effort none|low|medium|high|xhigh|max`、`--print-timeout` 带 s、
`--conversation`），还有 M0 没记的 `--input-format stream-json`、
`--json-schema`、`--settings` 和 `acp` 子命令。推翻：无登录时它不会快速
失败，print 模式照样弹 OAuth 链接等满 60 秒，认证还在一切参数校验之前，
所以坏参数在没登录时测不出来；`GEMINI_API_KEY` 这类 env 凭据它不吃。
`agy models` 无登录立刻退出，是便宜的探针。待真实账号：事件流全貌、封禁
403、旗在 `-p` 后到底吞不吞（无登录时看不出来）。

### 阻塞和解锁条件

没有一家装不上。剩下的阻塞全在「需要真凭据」这一层：成功轮次、工具调用、
续接、usage 键名、限流/额度/封禁，都等 A19 的额度拍板。agy 还多一层，
它只认 Google 账号 OAuth，没有 API key 路径，要测就得青柠自己登录一次
（他的账号之前还被 403 过）。本机到 OpenAI、DeepSeek、Anthropic 的直连
也多半不通，真测时可能要走青柠的 API 平台地址。
