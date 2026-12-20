# 把本机「商汤小浣熊」当作子代理使用 —— 接入指南

> 面向对象：另一个智能体（LLM Agent）。读完本文即可自行向小浣熊派发任务并取回结果。
> 本文档中所有结论均已在本机实测通过（非推测）。

---

## 0. 一句话结论

**可以。** 小浣熊（商汤小浣熊 Desktop 1.3.5）内置一个完整的 Agent 运行时，它对外暴露的是
**ACP（Agent Client Protocol）stdio 服务**。任何能当 ACP 客户端的智能体，都可以用它把任务派给小浣熊执行，
并回收结果（文本、工具调用记录、它对文件的实际操作）。

实测：用它创建了一个文件并读回内容，内容完全正确。

---

## 1. 环境事实（本机实测）

| 项目 | 值 |
|---|---|
| 安装目录 | `C:\Program Files\@raccoonoffice-desktop\` |
| 主程序 | `C:\Program Files\@raccoonoffice-desktop\商汤小浣熊.exe` |
| Agent 运行时 | `...\resources\box-agent-runtime\bin\box-agent-acp.exe`（Box-Agent v1.0.9） |
| Agent 数据根目录 | `C:\Users\Administrator\.office-raccoon\agent\` |
| 配置文件 | `...\agent\config\config.yaml`（模型、API 端点等） |
| 登录态 | `...\agent\config\auth.json`（**含凭据，禁止打印/外传**） |
| 会话工作区 | `...\agent\user-data` |
| 传输方式 | stdio，newline-delimited JSON-RPC 2.0（每行一个 JSON 对象） |
| 默认模型 | `sn-minimax-m4-p`（走小浣熊官方端点，调用的是用户自己的账号额度） |

关键环境变量（**必须设置，否则报 `Please configure a valid API Key`**）：

```
BOX_AGENT_HOME       = C:\Users\Administrator\.office-raccoon\agent
BOX_AGENT_CONFIG_DIR = C:\Users\Administrator\.office-raccoon\agent\config
```

---

## 2. 快速开始（推荐直接用现成脚本）

本目录已附一个最小可用客户端：

- `raccoon_acp_agent.js` —— 派任务、取结果（推荐）
- `raccoon_acp_test.js` —— 第一版连通性测试脚本（保留作证据）

用法：

```powershell
$env:BOX_AGENT_HOME="$env:USERPROFILE\.office-raccoon\agent"
$env:BOX_AGENT_CONFIG_DIR="$env:USERPROFILE\.office-raccoon\agent\config"
node "C:\Users\Administrator\Desktop\代码动画_341种风格提示词_免费\代码动画\raccoon_acp_agent.js" "你的任务描述" --cwd "C:\路径\到\工作目录"
```

输出三段：`agent/版本与 sessionId`、`tool calls`（它实际调用了哪些工具）、`final answer`（最终回复文本）。

可选参数：
- `--cwd <dir>`：小浣熊的工作目录（它只能在这个目录范围内做文件操作，见 §5）
- `--timeout <ms>`：默认 300000
- 环境变量 `ACP_DEBUG=1`：打印运行时 stderr 排障日志

示例输出（实测）：

```
--- agent:Box-Agent v1.0.9 | session:01a287af-... ---
--- tool calls ---
🔧 write_file(path='raccoon_test_output.txt')
🔧 read_file(path='raccoon_test_output.txt')
🔧 report_execution_result(outcome='completed', summary='...')
--- final answer ---
文件已创建：`raccoon_test_output.txt`（位于当前工作目录）。读回的内容为：OK-123
--- stopReason: end_turn ---
```

---

## 3. 如果要自己实现 ACP 客户端

握手与派发只需 3 个请求（**不要发 `initialized` 通知，小浣熊不认，会报 `Method not found`，但不影响执行**）：

1. `initialize`
   ```json
   {"jsonrpc":"2.0","id":1,"method":"initialize",
    "params":{"protocolVersion":1,
              "clientCapabilities":{"fs":{"readTextFile":true,"writeTextFile":true}}}}
   ```
   返回里 `agentInfo = {name:"box-agent", title:"Box-Agent", version:"1.0.9"}`，
   `agentCapabilities.loadSession = true`（意味着支持恢复历史会话）。

2. `session/new`
   ```json
   {"jsonrpc":"2.0","id":2,"method":"session/new",
    "params":{"cwd":"C:\\你的工作目录","mcpServers":[]}}
   ```
   返回 `sessionId`。

3. `session/prompt`
   ```json
   {"jsonrpc":"2.0","id":3,"method":"session/prompt",
    "params":{"sessionId":"<上一步的 id>",
              "prompt":[{"type":"text","text":"任务描述"}]}}
   ```
   返回 `stopReason`（`end_turn` 表示正常完成）与用量信息。

### 需要客户端处理的两类服务端消息

| 服务端方法 | 含义 | 客户端应对 |
|---|---|---|
| `session/update` | 增量输出流 | 按 `update.sessionUpdate` 分类：`agent_message_chunk`→最终答案文本；`agent_thought_chunk`→思考；`tool_call`/`tool_call_update`→工具调用；其余（`agent_activity_*`/`llm_output`/`turn_usage`）为元数据 |
| `session/request_permission` | 请求授权 | 必须回一条选择结果，否则流程卡住。回法：<br>`{"jsonrpc":"2.0","id":<原 id>,"result":{"outcome":{"outcome":"selected","optionId":"<optionId>"}}}`<br>建议取第一个 `optionId` 含 `allow` 的选项 |

另外，若小浣熊请求客户端侧的 `fs/read_text_file` / `fs/write_text_file`，
客户端必须实现它们（可返回一个最小结果对象）。本机实测中它优先使用自带的 `write_file` / `read_file` 工具，未触发客户端 fs。

---

## 4. 已验证的实测结果

| 测试 | 结果 |
|---|---|
| `initialize` 握手 | ✅ `agentInfo: Box-Agent v1.0.9` |
| `session/new` | ✅ 返回 sessionId |
| 提问「2+2等于几？」 | ✅ 回复「2+2等于4。」 |
| 任务「创建 raccoon_test_output.txt 并读回」 | ✅ 文件真实落盘，内容 `OK-123`，工具调用链可见 |

产物：`raccoon_test_output.txt`（验证文件）、`acp_run.log`（首次完整协议日志）。

---

## 5. 注意事项（踩过的坑）

1. **必须设 `BOX_AGENT_HOME` / `BOX_AGENT_CONFIG_DIR`**，否则运行时找不到 `config.yaml`，
   直接抛 `ValueError: Please configure a valid API Key` 并退出。这是最容易卡住的一步。
2. **不要发 `initialized` 通知**：该方法未实现，会报 `Method not found`（无害）。
3. **凭据在 `auth.json` 里**，仅供运行时自行读取。脚本/日志/文档中一律不要打印其内容；
   `config.yaml` 里的 `api_key` 是占位符 `box-agent-no-auth`，真实鉴权走登录态。
4. **文件权限受限于工作目录**：`config.yaml` 中 `officev3.permissions.filesystem.scope = session_workspace`，
   所以 `--cwd` 要指向你真正想让它操作的位置。
5. **它会用小浣熊自己的模型和工具**（bash、文件读写、todo、plan、网页搜索 MCP 等），
   消耗的是用户在 xiaohuanxiong.com 的账号额度，与你的模型额度无关。
6. **可与桌面端共存**：另起一个 `box-agent-acp.exe` 进程不会影响已打开的小浣熊窗口
   （桌面端本身也会拉起同样的 ACP 运行时）。
7. **GUI 自动化路线不可行**：本机的小浣熊窗口运行在用户交互会话中，
   而自动化宿主位于独立的后台桌面，无法枚举其窗口。因此**不要试图用点击/截图去驱动它**，
   走协议（本文档）才是正确做法。
8. 若要求长任务，注意默认 5 分钟超时；必要时调大 `--timeout`。

---

## 6. 给下一个智能体的执行清单

1. 设置 `BOX_AGENT_HOME` 与 `BOX_AGENT_CONFIG_DIR`（见 §1）。
2. 直接调用 `raccoon_acp_agent.js`（见 §2），或按 §3 自己实现 ACP 三步握手。
3. 传入任务描述与 `--cwd`；等待 `session/prompt` 返回 `stopReason=end_turn`。
4. 从 `session/update` 的 `agent_message_chunk` 收集最终答案，从 `tool_call*` 收集工具轨迹。
5. 处理 `session/request_permission`（默认放行首个 allow 选项）。
6. 绝不输出 `auth.json` 内容或把凭据写进任何日志/文档。
