# NexusCore Backend Spec: MiniMax Code（mcode）Harness 适配

Target workspace: `c:\chang_tian_\Hermes改进\unpacked\runtime\_internal\`
Sync target: `c:\chang_tian_\Hermes改进\unpacked\installer\hermes-patch\`（含 `apply_kernel_patch.py`）
Tests: `c:\chang_tian_\Hermes改进\tests\test_multi_harness.py`
Python: `c:\chang_tian_\Hermes改进\unpacked\runtime\python\python.exe`

> **CRITICAL RULE**：本轮为**只读调研**。禁止写入/删除 `~/.minimax`、`~/.mavis`、已安装的 MiniMax Code 目录；
> 禁止启动 MiniMax Code 图形界面；禁止安装任何包；禁止打印任何 token / key / secret。
> 所有路径解析必须走可注入 helper（`minimax_home` / `MINIMAX_DATA_DIR` / monkeypatch），单元测试只写临时目录。
> 调研产物只写入 `docs/BACKEND_MINIMAX_CODE_SPEC.md` 与 `scratch/minimax-inspect/`。

---

## 0. 结论摘要（先读这一段）

| 问题 | 结论 |
| --- | --- |
| 能不能被程序驱动？ | **能，但只能通过独立的 CLI 包 `@minimax-ai/code`（可执行名 `mcode`）**。Headless 入口是 `mcode exec`，支持 `--output-format stream-json`（NDJSON 事件流）、`--input -`（stdin）、`--session <id>` 续聊、`--model`、`--effort`、`--permission`、`--timeout`、`--max-steps`、`--output-schema`、`-o`。 |
| 本机有没有这个 CLI？ | **没有**。PATH 无 `mcode`/`mcode.cmd`；`~/.minimax-code` 不存在；npm 全局只有 `codex`/`pnpm`。 |
| 桌面版（Electron）能不能驱动？ | **不能**。`app.asar` 根 `package.json` 无 `bin`；主进程 bundle 里**没有** `--print` / `--output-format` / `stream-json` 任何字符串；桌面内的 `app-server` 只服务于 **SSH 远端**（`mcode app-server proxy` + WebSocket + `--auth-mode remote-oauth`），不是本机可用的本地 API。 |
| 因此 harness 分两档 | ① 解析到 `mcode` 可执行 → 完整主会话执行器；② 只有桌面版 → **只能"检测 + 状态展示 + 打开应用"**，禁止被选为主会话执行器（`ready=false`、`canExecute=false`）。 |
| 备选协议 | `mcode acp`（stdio 上的 Agent Client Protocol server）与 `mcode app-server proxy`（纯字节桥）。**二期可选**，本规范默认走 `mcode exec`。 |

---

## 1. 证据（只读调研；未安装、未启动任何程序）

### 1.1 本机桌面版（不可驱动）

| 证据 | 路径 | 关键片段 |
| --- | --- | --- |
| 桌面版无 CLI bin | `%LOCALAPPDATA%\Programs\MiniMax Code\resources\app.asar` → 根 `package.json`（已解包到 `scratch/minimax-inspect/asar/package.json`） | `"name": "@mmx-agent/electron"`, `"version": "3.1.26"`, `"main": "dist/main/bundle/index.cjs"`，**无 `bin` 字段** |
| 无 headless 参数 | `scratch/minimax-inspect/asar/dist/main/**`（含 `bundle/index.cjs`，11.7 MB） | `grep -rI -- "--output-format"` → 0 命中；`grep -rIn "stream-json"` → 0 命中；`headless` 仅 3 处且为浏览器相关（`const headless = Reflect.get(raw, "headless")` / `"--headless"`） |
| asar 内无 agent CLI 入口 | `scratch/minimax-inspect/asar_listing.json`（28575 条） | 根级无 `bin/`、`cli.js`；仅有 `node_modules/@minimax/mcode-sandbox-runtime/dist/cli.js`（沙箱运行时，非 agent CLI） |
| app-server 仅用于 SSH 远端 | `scratch/minimax-inspect/asar/dist/main/modules/ssh-runtime/ssh-command.js` | `exports.SSH_DEDICATED_SERVER_LAUNCHER_RELATIVE_PATH = '.minimax/packages/app-server-daemon/bin/mcode'`；远端执行 `exec ${launcher} app-server proxy`；安装阶段 `app-server daemon bootstrap --auth-mode remote-oauth` |
| 协议包定位 | `node_modules/@minimax/mcode-app-server-protocol/package.json` | `"description": "Fixed V1 wire contract for the MCode SSH app-server."` |
| 远端 CLI 候选路径（说明官方 CLI 布局） | 同 `ssh-command.js` L549 | `"$mcode_server_bin" "$HOME/.minimax-code/bin/mcode" "$(command -v mcode)" "$HOME/.local/bin/mcode" "$HOME/.mcode/bin/mcode" "$HOME/.minimax/bin/mcode" /usr/local/bin/mcode` |
| 官方安装脚本地址 | 同 `ssh-command.js` L22 | `exports.MCODE_PUBLIC_INSTALLER_URL = 'https://filecdn.minimax.chat/public/install.sh'` |

### 1.2 官方 CLI 包（可驱动，来源：npm registry + 官方文档）

| 事实 | 来源 | 关键片段 |
| --- | --- | --- |
| 包名 / 版本 / bin | `https://registry.npmjs.org/@minimax-ai/code/latest` | `"name":"@minimax-ai/code"`, `"version":"0.8.8"`, `"bin":{"mcode":"cli.js","mcode-tools":"mcode-tools.js"}`, `"description":"Minimax Code — terminal coding agent"`, `"engines":{"node":">=22.19 <23 \|\| >=24 <27"}`, `"scripts":{"postinstall":"node ./verify-native-install.mjs"}`, `optionalDependencies: better-sqlite3`，`unpackedSize: 259542287` |
| 内部包（不可公开安装） | `cli-install-target.js` L52-55 | `const internal = target.packageName === '@minimax/code'`；internal → `https://npmmirror.xaminim.com/`，否则 `@minimax-ai/code` + `https://registry.npmjs.org/` |
| npm 安装命令 | npm README（`https://www.npmjs.com/package/@minimax-ai/code`） | `npm install -g @minimax-ai/code --allow-scripts=@minimax-ai/code,better-sqlite3 --registry=https://registry.npmjs.org/` |
| Windows 官方安装器 | `https://platform.minimax.io/docs/m-plan/minimax-code` | `irm https://filecdn.minimax.chat/public/install.ps1 \| iex`（PowerShell 管道；单元格内 `\|` 为 Markdown 转义，转义后即管道符） |
| Node 版本要求 | `https://agent.minimaxi.com/docs/cli/quick-start` | "Node.js 22.19.0 or later in the 22.x line; Node.js 24, 25, or 26" |
| 本机 bundled Node | `unpacked/runtime/node/node.exe --version` | `v24.24.0`（满足要求） |

> 说明：以上网络证据来自官方文档站 `agent.minimaxi.com/docs/cli/*` 与 npm registry；本机**未下载、未安装**该包，
> 因此 CLI 的**实际 `--help` 输出未在本机验证**（见 §7 风险 R1）。

### 1.3 本机 `~/.minimax`（只读；只列文件名与键名）

| 事实 | 路径 | 关键片段（**不含任何密钥值**） |
| --- | --- | --- |
| 数据根 | `~/.minimax`（`~/.mavis` 为指向它的联接） | 含 `config.yaml` / `sessions/` / `skills/` / `agents/` / `plugins/` / `auth/` / `run/` / `bin/` / `v2/` / `integrations/` / `computer-use/` |
| 登录态文件 | `~/.minimax/auth/prod/cn/mcode-public/` | `auth-state.json`（269 B）、`auth.json`（606 B）、`auth.lock`（0 B）；另有 `~/.minimax/auth/auth.lock`（0 B） |
| `auth-state.json` 键名（非凭证） | 同上 | `['audience','buildEnv','clientId','expiresAtMs','generation','region','schemaVersion','scopes','status','storeKind']` |
| `auth.json` 键名（**含凭证，禁止读值**） | 同上 | 顶层 `['records','schemaVersion']`；`records` 的键形如 `<clientId>\0<32 字节 base64url 标识>`（**本规范不记录该字面量**） |
| `config.yaml` 顶层键 | `~/.minimax/config.yaml` | `['askUser','dataContribution','defaultModel','defaultModelContextWindow','defaultModelThinking','defaultModelVariant','logLevel','memory','permissionMode','provider','skipParentDeathGuard','skipWindowsHardSafetyChecks']` |
| 非敏感值样例 | 同上 | `defaultModel = minimax/MiniMax-M3.1-Flash`；`permissionMode = bypassPermissions`；`defaultModelThinking.effort = max`；`defaultModelVariant = thinking`；`defaultModelContextWindow = 512000`；`askUser.goalPolicy = auto`；`askUser.planPolicy = auto`；`logLevel = info` |
| **敏感键（禁止返回/日志）** | 同上 | `provider.minimax.options.apiKey`（**值未读取、未打印**）；`provider.minimax.options.baseURL` 为内网/网关地址（`https://agent.minimax.cn/mavis/api/v1/llm/v1`），可返回但需按"非密钥"处理 |
| 模型目录（本地可读） | 同上 | `provider.minimax.models` = `MiniMax-M3` / `MiniMax-M3.1-Flash` / `MiniMax-M4` / `DeepSeek-Flash`；`provider.minimax.model_order = [MiniMax-M4, DeepSeek-Flash, MiniMax-M3.1-Flash, MiniMax-M3]`；`provider.minimax.whitelist = [MiniMax-M4, MiniMax-M3, MiniMax-M3.1-Flash]`；每个模型含 `name` / `reasoning` / `tool_call` / `attachment` / `limit.context` / `limit.output` / `contextWindowOptions` / `thinking.effortOptions`（`default,low,medium,high,xhigh,max`）/ `variants`（`thinking` / `none-thinking`） |
| CLI 不在本机 | `command -v mcode` / `ls ~/.minimax-code` / npm 全局 | 无 `mcode`、无 `~/.minimax-code`、全局仅 `codex`/`pnpm` |

---

## 2. Harness 定义与检测

### 2.1 基本信息

- `id`: `"minimax-code"`
- `label`: `"MiniMax Code"`
- `description`: `"MiniMax Code 终端智能体（mcode CLI · headless 执行 / 复用 ~/.minimax 数据目录与登录态）"`
- `HARNESS_IDS` 扩展为：
  `("hermes", "codex", "claude-code", "cc-haha", "antigravity", "dsh", "minimax-code")`
  （白名单需同步：`hermes_cli/harnesses.py`（`HARNESS_IDS` 常量，L25）、`hermes_cli/web_routers/harnesses.py`、`hermes_cli/web_routers/coding_agents.py`、
  `tui_gateway/methods_session.py`（`session.create` 的**内联元组**白名单，L77：`("hermes", "codex", "claude-code", "cc-haha", "antigravity", "dsh")`）、
  `tui_gateway/server.py`（`config.set` 的 `key == "harness"` 分支，L15351）、`hermes_cli/teams/validation.py`（`CLI_AGENTS`，L55）。
  **注意**：`installer/hermes-patch/apply_kernel_patch.py` 里**没有** `_HARNESS_IDS`（实测 0 命中），不要去那里改白名单 —— 真正的同步点见 §6.1。）
- 能力位：`supportsReasoningEffort = True`（`--effort`）、`supportsFastMode = False`、
  `supportsOneClickInstall = True`（仅白名单 npm 命令，见 §3.4）、`supportsStreamJson = True`、`supportsResume = True`。

### 2.2 可执行文件解析顺序（Windows 优先 `.cmd`，避免 `.ps1` ExecutionPolicy）

新增 `resolve_minimax_executable(minimax_home=None)`，按顺序取第一个存在的：

1. `shutil.which("mcode.cmd") or shutil.which("mcode")`
2. `%APPDATA%\npm\mcode.cmd`（npm 全局 shim）
3. `<minimax_home>/../.minimax-code/bin/mcode.cmd`、`<minimax_home>/../.minimax-code/bin/mcode`（官方安装器默认布局，**Windows 实际文件名未验证**，见 R2）
4. `<minimax_home>/bin/mcode.cmd`、`<minimax_home>/bin/mcode`（远端候选路径里的 `~/.minimax/bin/mcode`）
5. 兜底：`%LOCALAPPDATA%\Programs\MiniMax Code\MiniMax Code.exe` **仅用于"桌面版已安装"标记**，**绝不**作为执行器。

> **禁止**把桌面版 `MiniMax Code.exe` 传给执行器（会拉起 GUI）。执行器必须解析到 `mcode`/`mcode.cmd`。

### 2.3 版本获取

- 命令：`[exe, "--version"]`，`CREATE_NO_WINDOW`、`stdin=DEVNULL`、`timeout=10s`。
- 文档只承诺"输出 CLI 版本"，**输出格式未验证** → 解析必须防御式：取 stdout 第一行非空文本，整行作为 `version`（例如 `"mcode 0.8.8"` 或 `"0.8.8"`），不要用严格正则；
  失败时 `version = None`，**不得**因此把 `installed` 置为 false。
- 桌面版版本（仅展示）：读 `resources/app.asar` 根 `package.json` 太重，改为读
  `%LOCALAPPDATA%\Programs\MiniMax Code\resources\app-update.yml` 或直接 `None`；可选：从 `app.asar` 头部 16 字节 + JSON header 解析 `package.json`（只读，勿整包解包）。**建议先不做**，`desktopVersion` 允许为 `None`。

### 2.4 登录态判断（**只读文件名与键名；绝不读 `auth.json` 的值**）

`read_minimax_login(minimax_home)`：

1. 定位 `<minimax_home>/auth/prod/<region>/mcode-public/auth-state.json`（本机为 `auth/prod/cn/mcode-public/`；`<region>` 取 `cn` / `global` / `en`，两者都试）。
2. **只读取非凭证字段**：`status`、`expiresAtMs`、`region`、`buildEnv`、`storeKind`、`schemaVersion`。
   - `status` 视为已登录的判定：非空且不在 `{"logged_out","expired","none","unauthenticated"}` 之类（**实际取值集合未验证**，实现时先落日志样本再固化白名单）；
   - `expiresAtMs` 存在且 `< now_ms` → `loginState = "expired"`。
3. `auth.json` **只允许 `os.path.exists` + 文件大小 > 0** 判断"存在凭证记录"，**禁止 `json.load` 后遍历 `records`**。
4. 未登录但配置了 API Key Provider 时仍可执行：`mcode provider list --json` 中存在 `api-key` 类 provider，
   或 `config.yaml` 中**存在** `provider.<slug>.options.apiKey` 这个**键**（只做键存在性判断，**禁止读取 / 返回其值**）→ `loginState = "api_key"`，`ready = True`。
   - **禁止**把 `minimaxModelSource` 当判据：该键**实测不在本机 `~/.minimax/config.yaml`**（`grep -c minimaxModelSource ~/.minimax/config.yaml` → 0）；
     实测顶层键只有 `askUser / dataContribution / defaultModel / defaultModelContextWindow / defaultModelThinking / defaultModelVariant / logLevel / memory / permissionMode / provider / skipParentDeathGuard / skipWindowsHardSafetyChecks`。
5. 返回 `{"loginState": "logged_in"|"expired"|"api_key"|"logged_out"|"unknown", "loginDetail": "...", "region": "cn", "buildEnv": "prod"}`。
6. **不要**调用 `mcode login --status` 之类会联网/开浏览器的命令做探测。

### 2.5 `GET /api/harnesses` 中的条目字段

```json
{
  "id": "minimax-code",
  "label": "MiniMax Code",
  "description": "MiniMax Code 终端智能体（mcode CLI · headless 执行 / 复用 ~/.minimax 数据目录与登录态）",
  "installed": false,
  "ready": false,
  "canExecute": false,
  "desktopInstalled": true,
  "desktopPath": "C:\\Users\\...\\AppData\\Local\\Programs\\MiniMax Code\\MiniMax Code.exe",
  "loginState": "logged_in",
  "loginDetail": "已登录（cn / prod）",
  "version": null,
  "path": null,
  "configDir": "C:\\Users\\...\\.minimax",
  "dataDir": "C:\\Users\\...\\.minimax",
  "installCommand": "npm install -g @minimax-ai/code --allow-scripts=@minimax-ai/code,better-sqlite3 --registry=https://registry.npmjs.org/",
  "installHint": "或 PowerShell: irm https://filecdn.minimax.chat/public/install.ps1 | iex（需手动执行）",
  "loginCommand": "mcode login --region cn",
  "loginHint": "Headless 无法完成浏览器登录；请在终端执行 mcode login --region cn|global",
  "supportsOneClickInstall": true,
  "npmAvailable": true,
  "nodeAvailable": true,
  "defaultModel": "minimax/MiniMax-M3.1-Flash",
  "defaultModelVariant": "thinking",
  "permissionMode": "bypassPermissions",
  "supportsReasoningEffort": true,
  "supportsFastMode": false,
  "capabilities": { "exec": true, "streamJson": true, "acp": false, "appServer": false, "resume": true }
}
```

规则：

- `installed = bool(exe)`；`desktopInstalled` 独立字段，**不**影响 `installed`。
- `ready = installed and loginState in {"logged_in", "api_key"}`。
- `canExecute = ready`（**唯一**决定"能否作为主会话执行器"的字段）。
- `firstRunPending` / `environment` 沿用现有实现，不改。
- `capabilities.acp` / `capabilities.appServer` **恒为 false**：`mcode acp` 与 `mcode app-server proxy` 属**二期可选，本期不做**（见 §0、§9）；本期范围以 §9「实现范围（本期）」为准。

### 2.6 只有桌面版时的降级（必须实现）

当 `installed == false` 且 `desktopInstalled == true`：

- harness 卡片显示"仅桌面版（未安装 mcode CLI）"；`canExecute = false`。
- 前端**禁用**"以该 harness 运行"；后端 `session.create` 若收到 `harness == "minimax-code"` 且 `canExecute == false`，
  返回 RPC 错误 **`4033`**：`"MiniMax Code CLI（mcode）未安装，无法作为主会话执行器；请先安装或改用其他 harness"`。
- **错误码选择依据（已核实未被占用）**：`4010` **已被占用**，不得复用 —— `tui_gateway/methods_session.py` L3913（steer：`"agent does not support steer"`）与 L3957（active-turn redirect：`"agent does not support active-turn redirect"`）都在用，另有 `gateway/platforms/qqbot/adapter.py`、`gateway/platforms/yuanbao.py` 的平台侧同号常量。本规范改用 **`4033`**。
  核实方式：`grep -rhoE "\b40[0-9]{2}\b" unpacked/runtime/_internal/tui_gateway/ --include=*.py | sort -u` → 已用集合为 `4000–4032、4040、4044、4061–4064、4066–4071、4090–4094、4096`；整个 `_internal` 另加 `4088 / 4099`；`tests/` 仅 `4002 / 4009`；`installer/hermes-patch/` 仅 `4002 / 4006 / 4009`；`grep -rn "\b4033\b" unpacked/ tests/ docs/` 仅命中内置 Python site-packages（markdown RECORD、pythonwin scintilla 常量、setuptools 测试注释），**无任何 RPC 错误码使用 4033**。
- 提供"打开应用"动作（**由前端/宿主用 `start` 打开 `desktopPath`**，后端不代为启动 GUI）。
- 模型下拉仍可展示 `config.yaml` 里的模型（只读），但标注"仅供查看"。

---

## 3. HTTP 路由契约

### 3.1 `GET /api/harnesses?refresh=false`

在现有 5+1 个 harness 基础上追加 §2.5 的 `minimax-code` 条目；`refresh=true` 时强制重跑 `mcode --version`
与 `mcode provider list --json`（清 300s 内存缓存）。

### 3.2 `GET /api/harnesses/models?harness=minimax-code&refresh=false`

返回结构必须与 `model.options` 完全兼容（与既有 spec 一致）：

```json
{
  "harness": "minimax-code",
  "model": "minimax/MiniMax-M3.1-Flash",
  "provider": "minimax",
  "providers": [
    {
      "slug": "minimax",
      "name": "MiniMax",
      "authenticated": true,
      "auth_type": "cli",
      "models": ["MiniMax-M4", "DeepSeek-Flash", "MiniMax-M3.1-Flash", "MiniMax-M3"],
      "model_labels": { "MiniMax-M4": "MiniMax-M4" },
      "capabilities": {
        "MiniMax-M3.1-Flash": { "reasoning": true, "tool_call": true, "attachment": true, "context_window": 512000, "output_limit": 128000, "effort_options": ["default","low","medium","high","xhigh","max"], "variants": ["thinking","none-thinking"] }
      }
    }
  ]
}
```

数据源（**按优先级**，前一级失败/为空才降级，且必须保证非空）：

1. **官方机器可读入口**：`[exe, "provider", "list", "--json"]`
   （`CREATE_NO_WINDOW`、`stdin=DEVNULL`、`timeout=15s`、内存缓存 300s + 磁盘缓存
   `HERMES_HOME/cache/minimax_code_models.json`；`refresh=true` 强制重跑）。
   **必须**对返回 JSON 做密钥清洗：丢弃任何键名匹配
   `(?i)(api[_-]?key|token|secret|password|authorization|cookie|credential)` 的字段；
   文档声明 `provider list` 只显示托管登录或脱敏 Key，但**仍需防御式剥离**。
   **输出 JSON 的字段形状未在本机验证**（R1）→ 解析必须容错，失败即降级到 2。
2. **本地 `config.yaml`**（本机已验证可读）：
   - `provider.<slug>.models` 的键 = 模型 ID；`name` → `model_labels`；
   - `provider.<slug>.model_order` 决定 `models` 顺序（缺失则按字母序），`whitelist` 用于标注可用性；
   - `capabilities`：`reasoning` / `tool_call` / `attachment` / `temperature`、`limit.context` → `context_window`、
     `limit.output` → `output_limit`、`contextWindowOptions`（如 `[512000, 1000000]`）、
     `thinking.effortOptions` + `thinking.defaultEffort`、`variants` 的键；
   - **严禁**返回 `provider.<slug>.options`（含 `apiKey`）。
3. **兜底**：若 1、2 都不可用，返回 `providers: []` + `error: "minimax_code_models_unavailable"`，
   **不要**编造模型名。

`model` 默认值：`<config.yaml>.defaultModel`（形如 `provider/model`），若 `defaultModelVariant` 非空则
在 UI 层展示为 `provider/model#variant`（**`#variant` 属于模型标识，不是思考强度**）。

### 3.3 `GET /api/harnesses/config?harness=minimax-code` / `PUT /api/harnesses/config`

**GET**（只返回非敏感键；路径必须可注入 `minimax_home`）：

```json
{
  "harness": "minimax-code",
  "configDir": "C:\\Users\\...\\.minimax",
  "native": {
    "logLevel": "info",
    "defaultModel": "minimax/MiniMax-M3.1-Flash",
    "defaultModelVariant": "thinking",
    "permissionMode": "bypassPermissions",
    "defaultModelThinking": { "effort": "max" },
    "defaultModelContextWindow": 512000,
    "askUser": { "goalPolicy": "auto", "planPolicy": "auto" },
    "offline": false,
    "memory": { "enabled": false },
    "dataContribution": { "enabled": true }
  },
  "providers": [
    { "slug": "minimax", "name": "MiniMax", "models": ["MiniMax-M4", "..."], "hasApiKey": true }
  ],
  "hermes": { "model": "", "permission": "smart", "effort": "", "timeout": "", "maxSteps": 0, "promptMode": "tui" }
}
```

- `hasApiKey` 只给布尔；**永不**返回 `options.apiKey` 的值。
- 只返回 `config.yaml` **实有**的白名单键；未出现的键（如 `offline`）返回 `null` 而不是编造默认值。`minimaxModelSource` **实测不存在**，既不返回、也不作为判据或默认值。
- `hermes` 段来自 Hermes 自身 `config.yaml` 的 `harnesses["minimax-code"]`。

**PUT** 请求体：`{"harness": "minimax-code", "config": {...}, "syncNative": false}`

- 白名单（严格类型校验，超出即 `400`）：
  `model`(str)、`permission`(∈`smart|full|off`)、`effort`(∈`"" | default|low|medium|high|xhigh|max`)、
  `timeout`(str, `^\d+(ms|s|m|h)$`)、`maxSteps`(int 0..500)、`promptMode`(∈`tui|coding|work`)、
  `variant`(str)、`contextWindow`(int)、`offline`(bool)。（`minimaxModelSource` 实测不存在于 `config.yaml`，**移出白名单**，不接受写入。）
- `syncNative=false`（默认）：只写 Hermes `config.yaml` 的 `harnesses["minimax-code"]`，**绝不碰 `~/.minimax`**。
- `syncNative=true`：写 `<minimax_home>/config.yaml`，只允许改这些**根键**：
  `defaultModel`、`defaultModelVariant`、`permissionMode`、`defaultModelThinking.effort`、
  `defaultModelContextWindow`、`askUser.goalPolicy` / `askUser.planPolicy`、`offline`、`logLevel`。（**不含** `minimaxModelSource`：该键实测不存在，写入等于向共享的 `~/.minimax/config.yaml` 注入未知键。）
  - **必须**：`yaml.safe_load` 读全量 → 只改白名单键 → 保留所有未知键与 `provider.*`（**尤其 `provider.*.options.apiKey` 原样保留**）
    → 先写 `config.yaml.bak` → 写临时文件 `config.yaml.tmp` → `os.replace` 原子替换
    → 写完重新 `yaml.safe_load` 校验，失败立即用 `.bak` 回滚。
  - **禁止**用 `yaml.dump` 重排整个文件以外的方式破坏注释/格式；如需保留注释，必须用 ruamel（未预装则**不做**注释保留，直接整文件重写并保留 `.bak`）。
  - **风险提示**：`~/.minimax` 是桌面版与 CLI **共享**的数据目录，写坏会让桌面版启动失败 → 该能力默认关闭，且必须在 UI 上给出明确确认。
- `permissionMode`（native，桌面/TUI 语义：`default|auto|bypassPermissions|off`）与
  `exec --permission`（headless 语义：`smart|full|off`）**不是同一套取值**，映射见 §4.2。

### 3.4 安装 / 引导

- `POST /api/harnesses/install` 接受 `{"harnessId": "minimax-code"}`；**严格白名单**，只允许执行：
  `npm install -g @minimax-ai/code --allow-scripts=@minimax-ai/code,better-sqlite3 --registry=https://registry.npmjs.org/`
  （`CREATE_NO_WINDOW`、`stdin=DEVNULL`、后台线程 + `jobId` + `GET /api/harnesses/install/{job_id}`，与现有实现一致）。
- **禁止**在后端执行 `irm https://filecdn.minimax.chat/public/install.ps1 | iex`（远程脚本直接执行）；
  该命令只作为 `installHint` 文案展示，由用户手动执行。
- `--allow-scripts` 需要较新的 npm；若本机 npm 不支持该参数，安装任务应**失败并给出可读日志**，
  不要静默改成不带参数的安装（会因 `better-sqlite3` 原生模块缺失而运行时报错）。
- `POST /api/harnesses/onboarding/dismiss` 沿用现有实现，不改。

---

## 4. 主会话执行器：`tui_gateway/harness_runner.py::_drive_minimax_code`

### 4.1 接入点

- `run_external_turn` 中新增 `harness == "minimax-code"` 分支（与 `codex` / `cc-haha` / `antigravity` / `dsh` 并列）。
- `session.create`（`methods_session.py`）白名单加入 `"minimax-code"`；非 `hermes` 时同样跳过 `AIAgent` 构建、直接 `ready.set()`。
- `config.set`（`server.py`）：`key == "harness"` 支持 `"minimax-code"`（草稿可切，锁定后 `4009`）；
  `key == "model"` 时允许该 harness 的任意模型（不走 Hermes `switch_model` 校验），
  写入 `session["model_override"] = {"model": model_id, "provider": explicit_provider or "minimax-code"}`。
- **额外**：`key == "harness_prompt_mode"`（`tui|coding|work`）与 `key == "harness_effort"`，
  锁定后同样 `4009`（原因：续跑时 `prompt-mode` 必须与建会话时一致，见 §4.4）。

### 4.2 argv 构造（`build_minimax_code_argv(...)`）

```python
argv = [exe, "exec"]
argv += ["--input", "-", "--input-format", "json"]      # prompt 走 stdin，绕开 Windows 32k 命令行上限
argv += ["--cwd", session_cwd]
argv += ["--output-format", "stream-json"]
argv += ["--permission", permission]                    # smart | full | off（见下表）
if model:        argv += ["--model", model]             # "provider/model" 或 "provider/model#variant"
if effort:       argv += ["--effort", effort]           # 必须是该模型支持的档位
if prompt_mode:  argv += ["--prompt-mode", prompt_mode] # tui | coding | work，默认 tui
if harness_session_id: argv += ["--session", harness_session_id]   # 与 --continue 互斥，只用 --session
if timeout:      argv += ["--timeout", timeout]         # "840s" / "30s" / "2m" / "1h"
if max_steps:    argv += ["--max-steps", str(max_steps)]
argv += ["-o", tmp_last_message_path]                   # 成功后原子写入最终消息，作为兜底权威文本
```

- **prompt 一律走 stdin**：`json.dumps({"prompt": prompt})`（UTF-8）写入后**立即关闭 stdin**。
  文档明确 `--input -` 不能与位置参数 prompt 同时使用；`--input-format json` 接受 JSON 字符串或 `{"prompt": "..."}` 对象。
- **不要**使用 `--continue`（依赖 `--cwd` 最近会话，跨工作区不可控）；续聊只用 `--session <id>`。
- **不要**在 headless 传 `--permission ask`（文档：Headless 会直接拒绝）。映射表：

| UI / Hermes `permissionMode` | `exec --permission` |
| --- | --- |
| `default` / `ask` / 未设置 | `smart`（并在 UI 提示"headless 不支持逐条确认"） |
| `auto` | `smart` |
| `bypassPermissions` / `full` | `full` |
| `off` | `off` |

- `--effort` 与 `#variant` 不可混用：文档明确 `--model provider/model#high` **不是**思考强度，必须用 `--effort high`。
  `effort` 取值必须来自该模型的 `thinking.effortOptions`（本机 `MiniMax-M3.1-Flash` 为
  `default,low,medium,high,xhigh,max`）；不支持思考强度的模型**不要**传 `--effort`（会在任务开始前非零退出）。
- 子进程环境（**非密钥**）：
  - `MINIMAX_DATA_DIR=<minimax_home>`（仅当用户显式配置了独立数据目录时；默认继承，让 CLI 用 `~/.minimax`）；
  - `MCODE_DISABLE_TELEMETRY=1`、`DO_NOT_TRACK=1`（关闭使用事件/指标/自动故障上报）；
    需要"离线静默"时再加 `MCODE_OFFLINE=1`（会关闭后台模型目录刷新与自动更新检查）；
  - 协调变量（仅当 `session.get("source") != "team"`，与 DSH 一致）：`HERMES_HOME`、`HERMES_TEAM_PARENT_SESSION_ID`。
  - **禁止**把任何 provider API key 写进 env / 命令行 / 日志。
- Windows：`creationflags=CREATE_NO_WINDOW`；`cwd=session_cwd`；`stdout=PIPE`、`stderr=PIPE`（**分开**，
  文档：任务结果写 stdout、诊断写 stderr）；读取用 `encoding="utf-8", errors="replace"`；
  用 `--input -` 时 `stdin=PIPE`，写完即 close；**不要** `shell=True`。

### 4.3 事件映射（NDJSON，**防御式**）

每个事件都带 `schemaVersion` / `sequence` / `timestampMs` / `runId` / `sessionId` / `turnId`。
**按 `sequence` 排序处理，并对未知事件保留兼容空间**（官方明确要求）。

| 事件 | 处理 |
| --- | --- |
| `exec.started` | `_emit("message.start", sid)`；记录 `runId` |
| `session.started` / `session.resumed` | `_remember_session(session, ev.get("sessionId"))` → 落 `harness_session_id` |
| `turn.started` | 仅状态（可发 `status`/无操作） |
| `item.started` | 若该 item 判定为工具 → `_emit("tool.start", {"tool": name, "call_id": id, "arguments": ...})`；否则忽略 |
| `item.updated` | 文本增量 → `_emit("message.delta", {"text": delta})` 并同步 `_append_inflight_delta`；推理增量 → `_emit("thinking.delta", {"text": ...})` |
| `item.completed` | 工具 → `_emit("tool.complete", {...})`；消息 → 不再补发（最终文本以 `exec.completed` / `-o` 文件为准） |
| `turn.completed` | 记录 turn 成功 |
| `turn.failed` | 记录失败原因（`error` 字段，若有） |
| `exec.completed` | **权威终态**：取 `output`（最终回答）、`status`、`usage`、`model`、`durationMs` → `_emit("message.complete", payload)` |
| 未知事件 | 忽略 + debug 日志（**不得**抛异常、不得中断流） |

- **最终文本兜底**：若 `exec.completed.output` 为空，则读取 `-o <tmp_last_message_path>`（文档：仅在任务成功且 Runtime 关闭后**原子写入**）；
  仍为空则用已累积的 `message.delta` 文本。
- **token 用量**：`usage.totalTokens` / `inputTokens` / `outputTokens` → `queue_token_counts(...)`
  （`cache_read_input_tokens` 文档未提供 → 置 `None`，不要臆造）。
- **状态**：`status ∈ {succeeded, failed, timeout, cancelled, limit_exceeded}`；失败时 `_emit("error", {"message": ...})`。
- **退出码**（必须与 `status` 一起判断）：
  `0` 成功 / `2` 参数或输入错误 / `3` 配置错误 / `4` Runtime 或任务失败 / `6` 超时 /
  `7` 超过步数等运行限制 / `70` 内部错误 / `130` 被取消 / `141` broken pipe。
- **⚠️ 关键未知**：`item.*` 事件的**内部字段名（item 类型、文本/推理/工具字段）官方文档未给出**。
  实现前**必须**先跑一次真实探针并把样本存到 `scratch/minimax-inspect/stream-json-sample.ndjson`，
  再据实固化字段名；解析器必须容忍缺字段（`ev.get(...)`），不得假设固定结构（R3）。

### 4.4 会话续聊

- `harness_session_id` 来源：stream-json 事件里的 `sessionId`（`session.started` / `session.resumed`），
  或 `--output-format json` 的 `ExecResult.sessionId`。
- 续聊：`--session <harness_session_id>`（**不能**与 `--continue` 同时用）。
- **prompt-mode 一致性**：文档明确——使用 `--session` / `--continue` 续跑时，所选 `--prompt-mode`
  必须与会话保存的模式一致；非默认模式的会话必须再次显式传 `--prompt-mode`；旧会话缺模式信息时按新会话运行。
  → 必须把 `prompt_mode` 落库（见 §4.6），续跑时原样回传。
- **待处理交互**：若 Session 中存在待处理问卷或权限请求，headless **不会等待**，
  直接返回需要 TUI 或 ACP 的运行时错误 → 映射为可读错误（"该会话有待处理的人工确认，请在 MiniMax Code TUI 中处理后再续聊"），
  **不要**自动改用 `--permission full` 绕过。
- 续跑时**不要**再传 `--effort`（文档：不指定时沿用会话原有强度；覆盖值不写回会话）。

### 4.5 超时、中断、清理

- 双重超时：CLI 侧 `--timeout <duration>`（支持 `ms/s/m/h`）+ Python 侧 `subprocess` 兜底超时（建议 CLI 超时 + 30s）。
- `--max-steps <count>` 限制 Assistant 步数（与 DSH/agy 的 `print-timeout` 类比）。
- **中断（`session.interrupt`）**：把取消回调挂到 `session["_active_harness_cancel"]`。
  文档只说明 `SIGINT` / `SIGTERM` / `SIGHUP` 会取消当前运行；**Windows 信号语义未验证** →
  优先 `proc.terminate()`，1~2s 未退出再 `taskkill /PID <pid> /T /F`（`CREATE_NO_WINDOW`），
  状态置 `interrupted`，并在 `finally:` 中删除 `-o` 临时文件、关闭管道。
- 每次运行结束（成功/失败/异常）都必须：`finally:` 删除临时 `-o` 文件；stdout/stderr 线程 join；
  `session["_active_harness_cancel"] = None`。

### 4.6 `state.db` 持久化

在 `sessions.model_config` JSON 中新增/写入（与既有 harness 字段并列）：

| 键 | 含义 |
| --- | --- |
| `harness` | `"minimax-code"` |
| `harness_locked` | 首轮发送后 `True` |
| `harness_session_id` | mcode `sessionId`（下一轮 `--session`） |
| `harness_provider` | 实际 provider slug（如 `minimax`） |
| `harness_prompt_mode` | `tui` / `coding` / `work`（续跑必须一致） |
| `harness_model` | 本轮 `--model`（含 `#variant`） |
| `harness_effort` | 本轮 `--effort`（仅记录，续跑不再传） |

- 落库时机与既有实现一致：`_ensure_session_db_row` / `_rewrite_session_model_config`。
- 消息落库：`append_message(role="user", content=prompt)`、`append_message(role="assistant", content=final_text, reasoning=..., tool_calls=..., token_count=...)`、`queue_token_counts(...)`。
- `session.resume` 必须从 `model_config` 还原上述全部键，`harness_locked = True`，
  并在 `info` / `GET /api/sessions` / `GET /api/sessions/{sid}` 中可读（前端直接用）。

---

## 5. Teams 集成（跨 harness）

- `hermes_cli/teams/validation.py`：
  - `CLI_AGENTS = ("antigravity", "cc-haha", "claude-code", "codex", "dsh", "minimax-code")`
  - `cli_target(provider, model)` / `route(raw, check)` 接受 `cli:minimax-code`；
    允许携带 `cliModel` / `cliProvider` / `harnessPromptMode` / `effort`（有界字符串校验）。
- `hermes_cli/teams/workers/cli_invoke.py`：
  - `build(...)` 新增 `minimax-code` 分支，复用 `build_minimax_code_argv`（`harnesses.py` 暴露），
    prompt 同样走 `--input -` + `--input-format json`；
  - 解析：优先 `--output-format stream-json`（逐行 NDJSON，取 `exec.completed` 的 `output` + `usage`）；
    若流解析失败则退化为 `--output-format json` 单条 `ExecResult`；
  - 退出码非 0 时把 `status` / 退出码写进错误信息（不要只回 stderr 文本）。
- `hermes_cli/teams/workers/gateway.py`：把成员的 `cliModel` / `cliProvider` / `effort` / `harnessPromptMode`
  传给 `cli_invoke.build(...)`（与 DSH 收尾项一致）。
- `hermes_cli/coding_agents.py` + `web_routers/coding_agents.py`：
  把 `minimax-code` 列入 `/api/coding-agents`（保留 `id` / `label` / `installed` / `loginState` / `loginDetail` /
  `version` / `path` / `configDir` / `installCommand` / `loginHint`，并带 `canExecute` / `desktopInstalled`）。
- Teams worker 使用独立数据目录时，用 `MINIMAX_DATA_DIR` 隔离（文档：远程主机/共享机器/CI runner 应使用独立数据目录，
  避免共享 Session、日志与 Provider 配置）；**默认不改用户的 `~/.minimax`**。

---

## 6. hermes-patch 同步与测试点

### 6.1 同步

- **同步机制（实测）**：`apply_kernel_patch.py` 里**不存在** `_HARNESS_IDS`（`grep -n "_HARNESS_IDS" unpacked/installer/hermes-patch/apply_kernel_patch.py` → 0 命中），
  补丁器**不做白名单 anchor 替换**，而是「**按模块整文件复制** + 少量 `_splice()` 定点插入」：
  - ① **整文件复制**：`install_new_modules()`（L52-68）的 `mapping` 字典逐项 `backup()` + `write_if_changed()`，把 `installer/hermes-patch/<模块>` 整份覆盖到 `runtime/_internal/<模块>`；
    当前清单 = `hermes_cli/coding_agents.py`、`hermes_cli/translate.py`、`hermes_cli/web_routers/coding_agents.py`、`hermes_cli/harnesses.py`、`hermes_cli/web_routers/harnesses.py`、`tui_gateway/harness_runner.py`。
    → `HARNESS_IDS`（含 `minimax-code`）属于 `hermes_cli/harnesses.py`，**随整文件复制同步**，补丁器里没有它的 anchor；
    若新增 `hermes_cli/minimax_code_harness.py`，**必须**在 `mapping` 里加一行，否则不会被打进 runtime。
  - ② **定点插入**：未被整文件复制的文件走 `_splice(path, runtime, anchor, replacement, marker, label)`（L771-780：anchor 缺失即 `SystemExit`、marker 已存在即跳过）。
    `patch_harness_integration()`（L783-800）覆盖 `tui_gateway/server.py`（agent build / persist / rewrite / session.info / interrupt / `config.set` / fast）与 `tui_gateway/methods_session.py`（`session.create` 白名单）、`tui_gateway/methods_prompt.py`（`run_external_turn` 分支）；
    另有 `patch_web_server()` / `patch_config_defaults()` / `patch_cli_delegation()` / `patch_codex_catalog()` / `patch_server_fast_mode()` / `patch_custom_endpoint_lookup()`，由 `main()`（L803-822）按序调用。
  - ③ 因此本期同步点 = **更新 `hermes-patch/` 下对应模块整文件**（`harnesses.py` / `web_routers/harnesses.py` / `web_routers/coding_agents.py` / `tui_gateway/harness_runner.py` 等）；
    对 `hermes-patch/` 里**尚未存在**的模块（如 `teams/validation.py`、`teams/workers/cli_invoke.py`），必须先确定同步方式（加入 `mapping` 整文件复制，或新增 `_splice` 条目），不能默认它们会被自动带上。
- 补丁脚本必须可重复执行（整文件复制走 `write_if_changed` 内容相同即跳过；定点插入用唯一 anchor + marker），不得重复插入。

### 6.2 测试点（`tests/test_multi_harness.py`，全部离线/临时目录）

1. `minimax-code` 出现在 `HARNESS_IDS` 与 `/api/harnesses`；本机状态下 `installed == False`、`desktopInstalled == True`、`canExecute == False`。
2. `session.create(harness="minimax-code")` 在 `canExecute == False` 时返回 `4033`（**不是** 4010，见 §2.6）；可执行时正常建会话且不构建 `AIAgent`。
3. `resolve_minimax_executable` 解析顺序（临时目录伪造 `mcode.cmd` / `~/.minimax-code/bin/mcode`），且**绝不**返回桌面版 exe。
4. `read_minimax_login`：伪造 `auth/prod/cn/mcode-public/auth-state.json`（`status` / `expiresAtMs` 过期与未过期两种），
   断言**不读取** `auth.json` 的 `records`（可用 monkeypatch 让 `json.load` 对该文件抛错来证明）。
5. `/api/harnesses/models?harness=minimax-code`：`provider list --json` 成功 / 失败 / 含密钥字段三种情形
   （断言返回体不含任何 key/token 字样，且失败时降级到 `config.yaml` 目录）。
6. `read_config` / `write_config`：临时 `minimax_home`，验证
   ① 只返回白名单非敏感键；② `syncNative=True` 写入后 `provider.minimax.options.apiKey` 原样保留；
   ③ 未知键与其它段落不丢；④ 写坏时回滚 `.bak`。
7. `build_minimax_code_argv`：模型/effort/prompt-mode/session/timeout/max-steps 组合；
   `--permission` 映射表；**不出现** `--continue` 与 `--permission ask`；prompt 走 stdin JSON。
8. `_drive_minimax_code` NDJSON 解析（用假事件流）：
   `exec.started` → `message.start`；`session.started` → `harness_session_id`；
   `item.updated` → `message.delta` / `thinking.delta`；`item.started|completed` → `tool.start|complete`；
   `exec.completed` → `message.complete`（`output` + `usage`）；未知事件不抛异常；
   `-o` 兜底路径；退出码 `6`/`7` → 错误事件。
9. `state.db`：`harness` / `harness_locked` / `harness_session_id` / `harness_prompt_mode` 落库与 `session.resume` 还原；
   草稿可 `config.set harness`，首轮后 `4009`（含 `harness_prompt_mode` / `harness_effort`）。
10. Teams：`validation.route("cli:minimax-code")`、`cli_invoke.build` argv、`coding_agents` 输出含 `minimax-code`。
11. `py_compile` 全部通过；`python tests\test_multi_harness.py` 100% 通过。

---

## 7. 风险与未知项（每条带证据）

| # | 风险 / 未知 | 证据（路径 + 片段，不含密钥） | 处置 |
| --- | --- | --- | --- |
| R1 | **CLI 的真实参数/输出未在本机验证**（本机未安装 `mcode`，本轮禁止安装）。文档明确"安装版本可能随 Runtime 能力演进增加参数，以本机 `mcode --help` 为准"。 | `https://agent.minimaxi.com/docs/cli/reference`："实际参数以本机命令帮助为准：`mcode --help`"；本机 `command -v mcode` 无结果、`~/.minimax-code` 不存在 | 实现第一步先在**用户机器**上采集 `mcode --help` / `mcode exec --help` / `mcode provider list --json` / 一次 `stream-json` 样本到 `scratch/minimax-inspect/`，再固化解析；所有解析保持防御式。 |
| R2 | **Windows 上 `mcode` 的实际文件名/布局未验证**（`mcode.cmd`? `mcode.exe`? 官方安装器落点?）。远端候选路径是 POSIX 形态。 | `scratch/minimax-inspect/asar/dist/main/modules/ssh-runtime/ssh-command.js` L549：`"$HOME/.minimax-code/bin/mcode" ... /usr/local/bin/mcode`；`cli-install-target.js` 的 `launcherRelativePath` 正则 `^[.A-Za-z0-9_-]+(?:\/[.A-Za-z0-9_-]+)+$`（仅 POSIX 分隔符） | 解析函数按 §2.2 多候选探测 + `shutil.which`；探测不到就 `installed=false`，绝不猜测执行。 |
| R3 | **`stream-json` 的 `item.*` 字段形状未公开**，无法在文档层面写死映射。 | `https://agent.minimaxi.com/docs/cli/automation`：只列出事件名 `exec.started/exec.completed/session.started/session.resumed/turn.started/turn.completed/turn.failed/item.started/item.updated/item.completed`，并要求"保留对未知事件的兼容空间" | 探针采样后固化；解析器容忍缺字段；最终文本以 `exec.completed.output` / `-o` 文件为准。 |
| R4 | **`mcode provider list --json` 的 JSON 形状未验证**，可能含脱敏 Key 字段。 | 文档："使用 `mcode provider list` 查看状态时，CLI 只显示托管登录或脱敏 Key 信息" | 强制密钥清洗（键名正则）+ 单测覆盖；失败降级到 `config.yaml` 模型目录。 |
| R5 | **`--effort` 取值与 `config.yaml` 的 `defaultModelThinking.effort` 是否同名同义未验证**；不支持的档位会在任务开始前非零退出。 | 文档："档位必须是所选模型支持的值……会在任务开始前以非零退出码报错"；`~/.minimax/config.yaml` 中 `MiniMax-M3.1-Flash.thinking.effortOptions = [default, low, medium, high, xhigh, max]` | 只在模型 `effortOptions` 含该值时传 `--effort`；否则不传并在 UI 置灰。 |
| R6 | **`~/.minimax` 与桌面版共享**，写坏 `config.yaml` 会让桌面版启动失败；且该文件**含 API Key**。 | `~/.minimax/config.yaml` 存在 `provider.minimax.options.apiKey`（键名已确认，值未读取）；CLI 默认数据根 `~/.minimax`（`MINIMAX_DATA_DIR` / `MAVIS_DATA_DIR` 可覆盖） | `syncNative` 默认 `false`；写入必须 `.bak` + 临时文件 + `os.replace` + 回读校验 + 失败回滚；日志/HTTP 永不输出 `options`。 |
| R7 | **桌面版不可驱动**（无 headless/CLI 入口），其 `app-server` 只面向 SSH 远端且需 `--auth-mode remote-oauth`。 | `scratch/minimax-inspect/asar/package.json`（无 `bin`）；`dist/main` 全量 grep `--output-format` / `stream-json` = 0 命中；`ssh-command.js`：`exec ${launcher} app-server proxy` + `app-server daemon bootstrap --auth-mode remote-oauth`；`@minimax/mcode-app-server-protocol` 描述 "…for the MCode SSH app-server" | 桌面版只做检测/状态/打开应用；`canExecute=false` 时后端 `4033` 拦截（4010 已被 steer / active-turn redirect 占用）。 |
| R8 | **登录态字段取值集合未验证**（只看了键名）。 | `~/.minimax/auth/prod/cn/mcode-public/auth-state.json` 键：`audience, buildEnv, clientId, expiresAtMs, generation, region, schemaVersion, scopes, status, storeKind`；`auth.json` 键：`records, schemaVersion`（**值未读取**） | 先落样本日志再固化 `status` 白名单；`auth.json` 只做存在性判断。 |
| R9 | **headless 无法完成登录**（`mcode login` 走浏览器），且 headless 遇待处理问卷/权限请求会直接失败。 | 文档："`--permission ask` 需要交互式宿主，Headless 会直接拒绝"；"如果 Session 中存在待处理的问卷或权限请求，Headless 不会等待，而是返回需要 TUI 或 ACP 的运行时错误" | 只提供 `loginCommand` + `loginHint`；遇该错误给出可读提示，**不**自动提权绕过。 |
| R10 | **安装体积大且有原生依赖**：`unpackedSize ≈ 259 MB`，`postinstall: node ./verify-native-install.mjs`，可选依赖 `better-sqlite3`；`--allow-scripts` 需要较新 npm。 | `https://registry.npmjs.org/@minimax-ai/code/latest`：`"unpackedSize":259542287`, `"scripts":{"postinstall":"node ./verify-native-install.mjs"}`, `"optionalDependencies":{"better-sqlite3":"12.11.1"}`, `"engines":{"node":">=22.19 <23 \|\| >=24 <27"}` | 安装任务必须实时日志 + 失败可读；不静默降级参数；本机 bundled Node `v24.24.0` 满足 engines（已实测）。 |
| R11 | **桌面版与 CLI 版本号不同源**（桌面 `@mmx-agent/electron` 3.1.26 vs CLI `@minimax-ai/code` 0.8.8），不可互相推断兼容性。 | `scratch/minimax-inspect/asar/package.json` `"version": "3.1.26"`；npm `"version":"0.8.8"` | 检测结果里 `version` 只表示 CLI 版本；桌面版本单独字段且允许为 `None`。 |
| R12 | **遥测/自动更新**：CLI 默认可能上报使用事件与自动更新检查。 | npm README："TUI usage events are off by default… `MCODE_DISABLE_TELEMETRY=1` / `DO_NOT_TRACK=1`"；文档 §7 离线静默模式 | 执行器固定注入 `MCODE_DISABLE_TELEMETRY=1` + `DO_NOT_TRACK=1`（可选 `MCODE_OFFLINE=1`），并在 spec/代码注释里写明。 |

---

## 8. 建议实施顺序

1. **探针阶段（必须先做，且需要用户机器上已装 `mcode`）**：采集 `mcode --version`、`mcode --help`、`mcode exec --help`、
   `mcode provider list --json`、一次 `--output-format stream-json` 样本 → 存入 `scratch/minimax-inspect/`，
   据实回填 §3.2 / §4.3 的字段名（消除 R1/R3/R4）。
2. `hermes_cli/minimax_code_harness.py`（解析/登录/模型/配置）+ `harnesses.py` 接入 + 路由。
3. `tui_gateway`：`session.create` / `config.set` / `session.resume` / `_drive_minimax_code` / `state.db`。
4. Teams：`validation.py` / `cli_invoke.py` / `gateway.py` / `coding_agents.py`。
5. `hermes-patch` 同步 + `apply_kernel_patch.py` 幂等更新。
6. `tests/test_multi_harness.py` 全量用例（§6.2）→ `py_compile` + 100% 通过。
7. 前端（**不在本规范范围**）：harness 卡片按 `canExecute` 决定是否可选；仅桌面版时显示"打开应用"与安装指引。

---

## 9. 实现范围（本期）—— 给下一棒实现者的契约

> 本节优先级最高：与 §2–§6 的"完整 harness 设计"冲突时，**以本节为准**。
> §4（主会话执行器 `_drive_minimax_code`）与 §5（Teams 集成）保留为**二期设计参考，本期不实现**。

### 9.1 本期只做：检测 + 状态 + 一键安装

- 可驱动入口（**二期才接**）：npm 包 `@minimax-ai/code`（bin `mcode`），headless 调用形如
  `mcode exec --input - --input-format json --output-format stream-json`，NDJSON 事件前缀 `exec.*` / `session.*` / `turn.*` / `item.*`。
- **本机未安装该 CLI**（PATH 无 `mcode` / `mcode.cmd`、`~/.minimax-code` 不存在）；**桌面版（Electron）不可驱动**
  （asar 根 `package.json` 无 `bin`；`dist/main` 全量 grep `--output-format` / `stream-json` = 0 命中）。
- 本期交付物只有三块：
  1. **检测**：`resolve_minimax_executable()`（§2.2 多候选 + `shutil.which`，**绝不**返回桌面版 exe）、`mcode --version`（§2.3，失败**不**把 `installed` 置 false）。
  2. **状态**：`GET /api/harnesses` 追加 `minimax-code` 条目（§2.5 字段）、`read_minimax_login()`（§2.4，只读文件名与非凭证键名）。
  3. **一键安装**：`POST /api/harnesses/install`（§3.4，严格白名单 npm 命令 + `jobId` + 进度查询）。

### 9.2 本期必须拒绝"选为主会话执行器 / 切换到该 harness"

- `session.create(harness="minimax-code")`、`config.set(key="harness", value="minimax-code")` 以及任何"以该 harness 运行 / 切换到该 harness"的入口，
  本期**一律明确拒绝**，返回 RPC 错误 **`4033`**（选码依据见 §2.6：`4010` 已被 steer / active-turn redirect 占用，`4033` 已核实空闲）。
- 错误文案必须是**可读中文原因**，区分两种情形：
  - 未安装：`"MiniMax Code CLI（mcode）未安装，本期不支持将其作为主会话执行器；请先安装或改用其他 harness"`
  - 已安装但本期不支持：`"MiniMax Code 本期仅支持检测 / 状态 / 一键安装，暂不支持作为主会话执行器；请改用其他 harness"`
- **不得静默回落 hermes**：拒绝时**不创建会话、不写 `harness` 字段、不启动任何 turn**，直接返回错误。
- 本期字段取值：`ready = false`、`canExecute = false`（**恒为 false**，即使 `installed == true`）；
  `capabilities.exec / streamJson / acp / appServer / resume` 本期**一律 false**，避免前端误判可执行。

### 9.3 卡片字段（本期契约）

| 字段 | 本期取值 / 说明 |
| --- | --- |
| `id` | `"minimax-code"` |
| `label` | `"MiniMax Code"` |
| `installed` | `bool(exe)`：是否解析到 `mcode` / `mcode.cmd`（桌面版 exe **不算**） |
| `version` | `mcode --version` 首行非空文本；失败为 `null`（**不**因此把 `installed` 置 false） |
| `path` | 解析到的可执行文件绝对路径；未安装为 `null` |
| `configDir` | 数据目录（默认 `~/.minimax`，本期**只读**） |
| `loginState` | `logged_in` / `expired` / `api_key` / `logged_out` / `unknown`（§2.4；**不得**用 `minimaxModelSource` 做判据） |
| `installCommand` | `npm install -g @minimax-ai/code --allow-scripts=@minimax-ai/code,better-sqlite3 --registry=https://registry.npmjs.org/` |
| `installHint` | `或 PowerShell: irm https://filecdn.minimax.chat/public/install.ps1 \| iex（需手动执行，后端不代跑远程脚本）` |

**harness id 选 `"minimax-code"` 的理由**：
① 与现有 `HARNESS_IDS` 命名风格一致（`claude-code` / `cc-haha` 同为「厂商-产品」小写连字符）；
② 与 npm 包名 `@minimax-ai/code`、可执行名 `mcode`、桌面版 `MiniMax Code` 一一对应，日志与 UI 可读；
③ 只含小写字母与连字符，可直接进 URL query（`?harness=minimax-code`）、Teams 的 `cli:minimax-code` 前缀与 `state.db` 的 `model_config.harness`，无需转义；
④ 与既有 id 不冲突（实测 `HARNESS_IDS` 现为 `("hermes", "codex", "claude-code", "cc-haha", "antigravity", "dsh")`）。

### 9.4 硬性约束（照抄，不得放宽）

- 检测与测试**绝不能写** `~/.minimax`（及联接 `~/.mavis`），**只能只读或注入临时路径**：
  所有路径解析必须走可注入 helper（`minimax_home` 参数 / `MINIMAX_DATA_DIR` / monkeypatch），单元测试只写 `tempfile` 临时目录。
- 任何 **API key / token / secret 不得进代码、日志、HTTP 返回值、报告**：
  `provider.*.options` 整段禁止返回；`auth.json` 只允许 `os.path.exists` + 文件大小判断，禁止 `json.load` 后遍历 `records`；
  对 `mcode provider list --json` 的返回必须做键名清洗（正则 `(?i)(api[_-]?key|token|secret|password|authorization|cookie|credential)`）。
- 本期**不实现** `syncNative` 写回（§3.3 的 `syncNative=true` 分支属二期）；`~/.minimax` 是桌面版与 CLI 共享目录，本期零写入。
