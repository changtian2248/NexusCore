# 逐家错误分类初稿（供契约 v2 / A9）

依据只有同目录 `2026-12-20/` 下的真实探针。没测到的格子写「待真实调用」，
不拿读码凑。当前代码把这些全挤进 `HARNESS_EXEC_FAILED`，根子就是这份表
从来没人测过。

先说三条横切结论，契约设计时比逐家细节更重要：

1. **未安装和工作目录不存在在 spawn 层同码。** 七家全是 `ENOENT`
   （Linux 上 close 码 -2）。适配器必须在 spawn 前自己 stat cwd 和可执行
   文件，否则这两类永远分不开，错误信息还会指错方向。
2. **退出码只有 mcode 分语义。** mcode 是 1 未知选项、2 用法、3 未登录、
   4 运行时；其余各家基本是「1 加一段文本」，agy 和 codex 的坏旗是 2，
   Hermes 的 argparse 错误是 2。分类不能指望退出码，得靠结构化字段优先、
   文本匹配兜底。
3. **有两家无凭据时不会快速失败，而是挂住。** agy 在 print 模式里照样弹
   OAuth 登录链接到 stderr 并等满 60 秒；Codex app-server 根本不查登录态，
   直接连 WebSocket 并重试。这两家必须在 spawn 前做登录态探测，或者盯住
   stderr 里的特征串提前杀进程，不然用户看到的就是一分钟的空白。

## 建议的分类枚举

`not_installed`、`bad_cwd`、`usage_error`（坏旗/坏枚举，属我们的 bug）、
`not_logged_in`、`auth_rejected`（401）、`rate_limited`、`quota_exhausted`、
`network`、`session_not_found`、`runtime_broken`（安装坏了，比如原生绑定缺失）、
`killed`、`timeout`、`protocol_error`、`unknown`。其中限流、额度、封禁、
模型撤销这几类零成本测不到，契约先留位置，A19 有额度后再填实测。

## 逐家

### Claude Code 2.1.353

结构化程度最高，错误几乎全在 stream-json 里，stderr 只剩用法警告。

| 类 | 判据 |
|---|---|
| 未登录 | `assistant` 事件带 `error:"authentication_failed"`，文本 `Not logged in · Please run /login`；终局 `result` 的 `subtype:"success"` 但 `is_error:true`、`terminal_reason:"api_error"`，退出码 1。注意 subtype 是 success，只看 subtype 会把失败当成功 |
| 401 | `system/api_retry` 事件 `error_status:401`、`error:"authentication_failed"`。它会对 401 重试满 10 次、退避涨到 36 秒，适配器应该在第一条 `api_retry` 且状态码不可重试时就杀进程 |
| 网络 | 同样的 `api_retry`，但 `error_status:null`、`error:"unknown"` |
| 会话不存在 | stderr `No conversation found with session ID: …`，stdout 一条 `result/error_during_execution`，退出码 1 |
| 用法 | 未知选项、坏 `--output-format`、坏 `--permission-mode` 都是 stderr 一行 commander 报错（附合法值列表）、stdout 空、退出码 1 |
| 坏 effort | 不是错误。stderr 一行 `Warning: Unknown --effort value 'auto' — ignoring it…`，然后用默认 effort 照跑。静默降级，UI 必须自己拦 |

`system/init` 里有 `apiKeySource:"none"`，这是个便宜的登录态信号，可惜要真
跑一轮才拿得到。限流/额度待真实调用。

### cc-haha v0.9.6（黑盒）

形状和 Claude Code 同族，但有三处不能共用解析假设：

| 类 | 判据 |
|---|---|
| 未登录 | 同 Claude：`assistant` 带 `error:"authentication_failed"`，`result` subtype success + `is_error:true`。但它没有 `terminal_reason` 字段 |
| 401 | `api_retry` + `error:"authentication_failed"`，同样重试 |
| 坏 effort | **硬错误**，和官方相反：stderr `error: option '--effort <level>' argument 'auto' is invalid. It must be one of: low, medium, high, xhigh, max, ultracode, or an integer`，退出码 1，stdout 空。适配器现在给两家同一份含 `auto` 的列表，等于 cc-haha 上选 auto 必挂 |
| 会话不存在 | 一条 `result/error_during_execution`，stderr 空（官方会往 stderr 写一句） |
| 入口错误 | sidecar 不带模式参数时退出码 2，`missing mode argument (expected "server", "cli" or "adapters")` |

版本命令回的是 `999.0.0-local (Claude Code)`，拿它当版本判据没意义，继续读
文件元数据是对的。

### Codex 0.179.0（app-server JSON-RPC）

这家最需要 spawn 前探测。`initialize`、`thread/start`、`turn/start` 在完全
无凭据时全部成功，线程和 rollout 文件都真建了，然后它去连 Responses
WebSocket，失败后发 `error` 通知并标 `willRetry:true`。也就是说「握手成功」
什么都不证明。

| 类 | 判据 |
|---|---|
| 未登录 | 只能靠 spawn 前查：`codex login status` 无凭据时 stderr `Not logged in`、退出码 1；`codex exec` 会说 `Error: Not logged in. Run codex login or set CODEX_API_KEY.`。注意变量是 `CODEX_API_KEY`，不是 `OPENAI_API_KEY`，后者实测不改变行为 |
| 网络 | `error` 通知 `codexErrorInfo.responseStreamDisconnected.httpStatusCode:null`，`additionalDetails` 里有 DNS 原文，`willRetry:true`，消息是 `Reconnecting... 2/5` |
| RPC 坏请求 | JSON-RPC `error.code:-32600`。未知方法的消息里附了全部合法方法名，这份证据本身就是方法表 |
| 会话不存在 | `-32600`，`no rollout found for thread id …` |
| 坏 JSON 输入 | 只往 stderr 打一行 `Failed to deserialize JSONRPCMessage`，进程继续活着、stdout 不回任何东西。等响应的一方会一直等到超时 |
| 安装/配置坏 | `CODEX_HOME` 不存在时直接 `Error: CODEX_HOME points to …, but that path does not exist`，退出码 1，stdout 空。适配器那句 mkdir 是必需的 |
| 用法 | 坏旗退出码 2（clap） |
| stdout 被关 | stderr `Failed to write to stdout: Broken pipe`，但进程不退出，得靠我们杀 |

401 在 app-server 路径上没测到：`OPENAI_BASE_URL` 不被它吃，WebSocket 还是
往官方端点走。等 A19 用真凭据或 `CODEX_API_KEY` 加配置里的 provider 再测。

### dsh（0.1.7-rc.2 / 0.2.2-rc.5 / 0.3.0-rc.4）

错误码是七家里面最干净的，`--json` 时终局事件带机器可读的 code。

| 类 | 判据 |
|---|---|
| 无凭据 | `final.reason.error.code:"MISSING_CREDENTIAL"`，stderr 同步一行 `dsh: MISSING_CREDENTIAL: …`，退出码 1。事件序是 session → turn_start → step_start → step_end → turn_end(error) → final |
| 网络/传输 | `code:"TRANSPORT"`。假 key 时它先去拉模型列表、失败后回退到内置目录并在 stderr 说明，然后才是传输失败 |
| 用法 | 带 `--json` 时未知选项是一条 NDJSON `{"type":"error","message":"unknown option '--model'"}`；不带 `--json` 就退回 commander 的 stderr。空 prompt、未知 session、未知权限预设都是 NDJSON error 加 stderr 一行，退出码 1 |
| 权限预设 | 坏值报错会列全集：`read-only, workspace-write, danger-full-access`。静态普查里那个 `plan-mode` 不在里面 |

版本差异：0.1.7 没有 `--permission-mode`（未知选项），且它的 `final` 只有
`text`，没有 `sessionId` 和 `reason`——错误码要去 `turn_end.reason` 里拿。
0.2.2 和 0.3.0 形状一致。401 待真实调用（本机到 api.deepseek.com 不通，
假 key 只测到 TRANSPORT）。

### mcode 0.8.9

退出码分语义，但 stream-json 在失败时一条事件都不发，全部信息在 stderr
一行 `mcode exec failed: …`。解析器要是只盯 stdout，失败时就什么都看不到。

| 退出码 | 类 | 实测 |
|---|---|---|
| 1 | 未知选项 | commander 报错加整份 exec 帮助 |
| 2 | 用法 | 坏 `--output-format`、`--permission ask`、坏 stdin JSON，各一行且带合法值 |
| 3 | 未登录 | `Sign in to MiniMax to use Agent features. Run mcode login, then retry.` |
| 4 | 运行时坏了 | `--ignore-scripts` 安装缺 better-sqlite3 原生绑定，stderr 是 1.9KB 的 bindings 查找清单 |

几个顺序问题：`--model`、`--session`（未知会话）、`--effort`（坏值）都先撞
未登录，说明校验在认证之后。这三类的真实形态得等有登录态再测。`--model`
本身确认是 exec 的正式选项（帮助里有，传了也不报未知选项）。

### Antigravity agy 1.6.1

认证在一切校验之前，所以无登录时坏格式、坏 effort、旗放 `-p` 后面，全都
长一个样：stderr 弹 OAuth 链接并等。

| 类 | 判据 |
|---|---|
| 未登录 | stderr `Authentication required. Please visit the URL to log in:` 加链接，`Waiting for authentication (timeout 60s)...`。等满 60 秒后 stdout 给一条结构化 `{"event":"result","result":{"status":"ERROR","error":"authentication failed or timed out",…}}`，退出码 1。适配器应该一看到那句 stderr 就杀进程并报未登录，别等那一分钟 |
| 未登录（快） | `agy models` 立刻退出码 1：`Please sign in to view available models.` 这是便宜的登录态探针 |
| 用法 | 未知旗退出码 2，stderr 是整份 Go flag 帮助。帮助也走 stderr，退出码 0 |

`GEMINI_API_KEY` / `GOOGLE_API_KEY` 实测不被吃，照样弹 OAuth。输出格式
帮助里写明 `text, json, stream-json` 三种都真，适配器用的 stream-json 没错，
但事件形状（`event`/`result` 包一层）要按这份证据重核，旧规格写的是
`init.conversation_id` 那套。封禁 403、限流待真实账号。

### Hermes v1.0.8

| 类 | 判据 |
|---|---|
| 未连接供应商 | 文本模式退出码 1，stdout 里 `Hermes is not connected to any AI provider yet. …`；`--format stream-json` 时是结构化的：`system/init` 然后 `result` 带 `exit_code:1`、`error` 原文、`tokens` 和 `session_id` |
| 401 | stream-json 的 `result.error:"HTTP 401: …"`，`text` 里还有一句人话解释。`--provider custom --base-url --api-key` 这条路是通的 |
| 用法 | argparse 退出码 2，stderr 带 usage。顶层 `-q` 不存在（退出码 2），`-z` 存在但无供应商时退出码也是 2，和用法错误撞码，得看文本 |
| 安装坏了 | 全新 `HERMES_HOME` 下官方安装直接 `ModuleNotFoundError: No module named 'ruamel'`，因为依赖绑在安装时的 home 里。想给 Hermes 做隔离 home，不能只改环境变量 |

`hermes status` 无凭据时退出码 0，`Providers: none connected`，可以当
登录态探针。`doctor` 90 秒没跑完，不适合放进健康检查。

## 被杀和超时

七家被 SIGKILL 后都是信号退出、无终局事件，stdout 停在半截。契约里「没看到
终局事件就退出」必须单独成类，不能当成功也不能当未知错误吞掉。stdout
提前关闭时 Claude 和 mcode 安静退出码 0，Codex 打一行 Broken pipe 后继续
活着。超时策略上要注意 dsh 和 mcode 的冷启动：全新数据目录下 dsh 首字节能
到几十秒（机器忙的时候 59 秒，闲的时候 3 秒），mcode 未登录也要 6 到 20 秒
才说话。健康检查的超时按秒设会误判。
