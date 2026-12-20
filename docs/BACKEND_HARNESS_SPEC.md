# 多 Harness 工作台后端改造规范（交付给 cc-haha / grok-4.7）

> 目标工作目录：`c:\chang_tian_\Hermes改进\unpacked\runtime\_internal\`
> 同步补丁目录：`c:\chang_tian_\Hermes改进\unpacked\installer\hermes-patch\`（如需同步维护补丁脚本/新模块）
> Python 解释器：`c:\chang_tian_\Hermes改进\unpacked\runtime\python\python.exe`

---

## 0. 硬性安全与范围约束（必读）

1. **只改工作区**：所有代码改动与测试只允许在 `c:\chang_tian_\Hermes改进\` 下进行。
2. **严禁改动本机运行态与外部配置**：绝不写入或删除 `%APPDATA%\cn.org.hermesagent.desktop.teams`、`%LOCALAPPDATA%\Hermes Agent CN Teams`、`~/.codex`、`~/.claude`、`C:\Users\Administrator\grok-proxy\mihomo.yaml`。对 `%APPDATA%\...` 中的 Teams 文件只能只读对照（差异已整理在 `c:\chang_tian_\Hermes改进\docs\teams_deployed_vs_unpacked.diff`）。
3. **只负责后端**：不要修改 `unpacked\installer\hermes-ui\` 下的前端 JS/CSS/HTML 文件（前端由协调者负责）。
4. **不要把任何 API key / OAuth token / secret 写入代码、日志或 HTTP 返回值**。
5. **保持向后兼容**：默认 `harness="hermes"` 时，原有 Hermes 模型会话、Teams、MCP、技能、记忆等行为必须 100% 不回归。

---

## 1. 任务一：补齐此前基线包遗漏的 Agent Teams 后端修复

参考文件：`c:\chang_tian_\Hermes改进\docs\teams_deployed_vs_unpacked.diff`

需要将 2026-12-13 修复版中缺失的改动干净合入 `unpacked\runtime\_internal\`：
1. `hermes_cli/teams/board.py`：合入 `_promote()` 依赖就绪唤醒 `_notify(ctx, row, "task_assignment")`、`_new()` 仅在无依赖时发唤醒、新增 `held_manual_claim()`、以及 `claim()` 对 `worker_pid` 和 `leaseKind == "manual"` 租约的安全领用逻辑。
2. `hermes_cli/teams/lifecycle.py`：合入 `_tick()` 中优先认领 `board.held_manual_claim(ctx, member)`、分离 `task_assignment` 与普通邮件并在 `autoRun` 下逐条 `try/except TeamError` 认领，避免空指派空转烧 token；**同时完整保留**现有的 `# --- Hermes-CN-Teams: CLI executor members ---`（`_progress`、`worker.event`、`model.set -> v.route`）。
3. `hermes_cli/teams/mailbox.py`：合入 `pending` 查询放行 `json_extract(m.data, '$.protocol.type')='task_assignment'`。
4. `hermes_cli/teams/storage.py`：合入 `SCHEMA_SQL` 懒加载（移入建库函数内，避免每次 CLI 启动都导入 `kanban_schema` 拖慢速度）。
5. `hermes_cli/web_server.py`：合入 `@app.websocket("/api/teams/events")` WebSocket 通道（带 `_ws_auth_ok` 和 `_ws_request_is_allowed` 校验），以及将 `app.include_router(_teams_router)` 放在 `mount_spa(app)` 之前（去掉中间重复挂载），**同时保留** `_coding_agents_routes.router`、`display.translation_backend` schema 与 `_find_custom_endpoint_entry`。
6. `toolsets.py`：合入 `team_plan` 在 `_CORE_TOOLS` 与 `"team"` toolset 中的说明对齐。
7. **注意 `hermes_cli/main.py`**：保留 `unpacked/runtime` 现有的 `desktop-data`、`powershell` 补全、以及 `--resume` 禁止恢复团队成员会话（`member_session_owner`）的保护逻辑，不要回退它。

---

## 2. 任务二：多 Harness 检测、动态模型目录与一键安装后端

建议新增/完善模块：`hermes_cli/harnesses.py`，并在 `hermes_cli/web_routers/coding_agents.py`（或新增 `hermes_cli/web_routers/harnesses.py` 并在 `web_server.py` 挂载）暴露路由，同时与 `hermes_cli/coding_agents.py` 协调复用检测逻辑。

### 2.1 支持的主流 Harness 列表（5 个）

1. `hermes`：
   - label: `"Hermes"`
   - description: `"Hermes 原生智能体引擎（支持全量已配置供应商与内置工具体系）"`
   - 永远 `installed = True`, `ready = True`（是否有可用供应商另看或默认就绪），`supportsOneClickInstall = False`
2. `codex`：
   - label: `"Codex CLI"`
   - 可执行文件解析：优先 `shutil.which("codex.cmd") or shutil.which("codex")`、以及 `%APPDATA%\npm\codex.cmd`（避免 Windows `.ps1` ExecutionPolicy 问题）。
   - 登录态检查：复用/读取 `~/.codex/auth.json` / `OPENAI_API_KEY`。
   - 一键安装支持：`supportsOneClickInstall = True`，命令 `npm install -g @openai/codex`（需检测本机是否有 `npm.cmd`/`npm`）。
   - `supportsFastMode = True`, `supportsReasoningEffort = True`
3. `claude-code`：
   - label: `"Claude Code"`
   - 可执行文件解析：`shutil.which("claude.cmd") or shutil.which("claude")`、`~/.claude/local/bin/claude.exe`、`~/.local/bin/claude.exe`、`%APPDATA%\npm\claude.cmd`（**不要**把 `cc-haha` 误判为官方 `claude`）。
   - 登录态检查：读 `~/.claude/.credentials.json` 或 `ANTHROPIC_API_KEY`。
   - 一键安装支持：`supportsOneClickInstall = True`，命令 `npm install -g @anthropic-ai/claude-code`。
   - `supportsReasoningEffort = True`
4. `cc-haha`：
   - label: `"cc-haha"`
   - 可执行文件解析：`shutil.which("cc-haha.cmd") or shutil.which("cc-haha")`、`%USERPROFILE%\.local\bin\cc-haha.cmd`、`%USERPROFILE%\.local\share\cc-haha-cli\claude-sidecar-x86_64-pc-windows-msvc.exe`。
   - 登录态检查：读取 `~/.claude/cc-haha/providers.json`（是否有 `activeId` / 已配置 provider）及 `~/.claude/cc-haha/official-accounts/index.json` / `settings.json`。
   - `supportsOneClickInstall = False`（提供指引/状态说明）。
   - `supportsReasoningEffort = True`
5. `antigravity`：
   - label: `"Antigravity (agy)"`
   - 可执行文件解析：`shutil.which("agy.exe") or shutil.which("agy")`、`%LOCALAPPDATA%\agy\bin\agy.exe`、`~/.gemini/antigravity-cli/bin/agy`。
   - 登录态检查：复用 `coding_agents.py` 的本地 OAuth JWT + `app_storage.json` 解析（禁止跑会超时的 `agy login --status`）。
   - 一键安装支持：`supportsOneClickInstall = True`（先检测 `npm` 是否能安装 `@google/antigravity-cli` 或给出明确可执行的安装动作与实时日志）。
   - `supportsReasoningEffort = True`

### 2.2 HTTP 路由契约

1. `GET /api/harnesses?refresh=false`
   返回：
   ```json
   {
     "harnesses": [
       {
         "id": "codex",
         "label": "Codex CLI",
         "description": "...",
         "installed": true,
         "ready": true,
         "loginState": "logged_in",
         "loginDetail": "已登录",
         "version": "codex-cli 0.177.4",
         "path": "C:\\...\\codex.CMD",
         "configDir": "C:\\Users\\...\\.codex",
         "installCommand": "npm install -g @openai/codex",
         "loginCommand": "codex login",
         "loginHint": "...",
         "supportsOneClickInstall": true,
         "npmAvailable": true,
         "defaultModel": "gpt-6-luna",
         "supportsReasoningEffort": true,
         "supportsFastMode": true
       }
     ],
     "firstRunPending": true,
     "environment": { "nodeAvailable": true, "npmAvailable": true }
   }
   ```
   `firstRunPending` 从 `desktop-ui.sqlite` 的 `ui_kv`（键 `desktop.harnesses.onboarded`）读取，未设置时返回 `true`。

2. `POST /api/harnesses/onboarding/dismiss`
   将 `desktop-ui.sqlite` `ui_kv` 的 `desktop.harnesses.onboarded` 设为 `"1"`，返回 `{"ok": true}`。

3. `POST /api/harnesses/install`
   请求体：`{"harnessId": "codex" | "claude-code" | "antigravity"}`
   - 严格白名单校验，不允许前端传任意命令。
   - 若已安装直接返回已有状态；否则启动后台线程执行对应安装命令（`CREATE_NO_WINDOW`，`stdin=DEVNULL`），返回 `{"jobId": "...", "harnessId": "...", "status": "running"}`。
   - `GET /api/harnesses/install/{job_id}` 返回 `{"jobId": "...", "harnessId": "...", "status": "running"|"succeeded"|"failed", "logs": [...], "error": "...", "harness": {...最新检测结果...}}`。

4. `GET /api/harnesses/models?harness=<id>&refresh=false`
   **关键要求：返回结构必须与 `model.options` 完全兼容，且模型全部真实可用！**
   返回 JSON：
   ```json
   {
     "harness": "codex",
     "model": "gpt-6-luna",
     "provider": "codex",
     "providers": [
       {
         "slug": "codex",
         "name": "Codex CLI",
         "authenticated": true,
         "auth_type": "cli",
         "models": ["gpt-6.3-astra", "gpt-6.2-sol", ...],
         "model_labels": {"gpt-6.3-astra": "GPT-6.3-Astra", ...},
         "capabilities": {
           "gpt-6.3-astra": {"fast": true, "reasoning": true, "context_window": 258400}
         }
       }
     ]
   }
   ```
   各 Harness 真实模型数据源：
   - `hermes`：直接复用 `build_models_payload(...)`（与 `/api/model/options` 一致）。
   - `codex`：
     - 读取 `~/.codex/models_cache.json` 中的 `models`（解析 `slug`、`display_name`、`context_window` 等）+ `~/.codex/config.toml` 当前 `model` 作为默认模型；
     - 当 `refresh=true` 或缓存为空时可辅以 `codex_models.get_codex_model_ids()`，去重保序。
   - `antigravity`：
     - 实际执行 `[agy_exe, "models"]`（`CREATE_NO_WINDOW`，`stdin=DEVNULL`，超时 15s，结果内存缓存 300s + 磁盘缓存到 `HERMES_HOME/cache/agy_models.json`；`refresh=true` 强制重新执行）。
     - 逐行解析 `slug\tDisplay Name`（例如 `gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)`），按模型族分组为清晰的 `providers`（或统一 `antigravity` 分组 + 真实 label），默认选 `gemini-4-hydrogen-high` 或第一个可用模型。
   - `cc-haha`：
     - 读取 `~/.claude/cc-haha/providers.json`（`activeId`、`providers`、`officialProviderModels`）、`~/.claude/cc-haha/settings.json`（`ANTHROPIC_MODEL`）与 `~/.claude/cc-haha/official-accounts/index.json`。
     - 为当前激活的官方/自定义供应商以及已配置供应商分别生成 `providers` 条目（例如 `slug = "cc-haha:" + provider_id`，`name = provider_name + (" (当前)" if active else "")`），列出其中真实可用的模型（`main`/`haiku`/`sonnet`/`opus`/`fable` 去重，以及 `grok-official` 的 `grok-4.7`/`grok-4.7-build-fast`、`openai-official` 等真实模型）。
     - `defaultModel` 取当前激活供应商的 `ANTHROPIC_MODEL` 或 `main` 模型。
   - `claude-code`：
     - 读取 `~/.claude/settings.json` 与标准可用 Claude 模型列表（`claude-sonnet-4-6`, `claude-opus-4-6`, `claude-haiku-4-5`, `sonnet`, `opus`, `haiku` 等，外加用户配置中的自定义 `ANTHROPIC_MODEL`）。

---

## 3. 任务三：主会话 Harness 锁定、执行引擎与 `state.db` 同步

### 3.1 会话创建、锁定与持久化
- **`tui_gateway/methods_session.py` (`session.create`)**：
  - 接收可选参数 `harness`（默认 `"hermes"`；校验必须在 `{"hermes", "codex", "claude-code", "cc-haha", "antigravity"}`）。
  - 在 `_sessions[sid]` 记录 `session["harness"] = harness`、`session["harness_locked"] = False`、`session["harness_session_id"] = None`。
  - 返回的 `info` 中包含 `"harness": harness`、`"harness_locked": False`。
  - **关键**：当 `harness != "hermes"` 时，`_start_agent_build(sid, session)` 跳过构建 Hermes API `AIAgent`（避免用户未配置 Hermes API Key 时草稿会话初始化报错），直接将 `ready.set()`！
- **`tui_gateway/server.py` (`config.set`)**：
  - 支持 `key == "harness"`：
    - 若 `session` 已被锁定（`harness_locked=True` 或 `len(history) > 0` 或 `running=True` 或已写入 `state.db`），返回 RPC 错误 `4009`（`"当前会话已锁定运行引擎，不可中途切换，请新建对话"`）。
    - 若仍为未发送消息的草稿会话，更新 `session["harness"] = value`，并同步清理/重置 `model_override`（若前端紧接着设置了模型则按新模型为准），返回 `{"key": "harness", "value": value, "locked": False}`。
  - 当 `key == "model"` 且 `session["harness"] != "hermes"` 时：
    - 允许任意合法属于该 Harness 的 `model`（不走 Hermes 的 `AIAgent.switch_model` 网络请求校验），直接更新 `session["model_override"] = {"model": model_id, "provider": explicit_provider or harness}`，同时返回 `{"key": "model", "value": model_id, "scope": "session", "deferred": False}`。
  - 当 `key == "fast"` 且 `session["harness"] == "codex"` 时：
    - 放行 `service_tier = "priority"`（`create_service_tier_override`），并同步更新 `GET /api/fast-mode?session_id=` 对 `harness == "codex"` 返回 `available: true`。
- **`tui_gateway/server.py` (`_ensure_session_db_row`)**：
  - 把 `harness`、`harness_locked`、`harness_session_id`、`harness_provider` 持久化进 `state.db` `sessions.model_config` JSON 中！
  - `session.resume`（`methods_session.py`）恢复会话时，从 `found["model_config"]` 读取 `harness` 与 `harness_session_id` 还原到 `_sessions[sid]`，置 `harness_locked = True`，并在响应 `info` 中返回 `harness` 与 `harness_locked: True`；同时在 `GET /api/sessions` / `GET /api/sessions/{sid}` 的序列化里也能读出（前端可直接从 `session.model_config` 或新增顶层/扩展字段读出）。

### 3.2 四种外部 Harness 主会话执行器（`agent/harness_runtime.py` 或 `tui_gateway/harness_runner.py`）

当 `prompt.submit` -> `_run_prompt_submit` 执行回合时，若 `session["harness"] != "hermes"`：
1. 立即锁定 `session["harness_locked"] = True`，确保 `_ensure_session_db_row(session)` 落库 `state.db`。
2. **发送前向流式事件**（完全复用 Hermes 网关现有 WebSocket 事件契约，使前端气泡、推理折叠块、工具卡片、中断、底栏统计无缝工作）：
   - `_emit("message.start", sid)`
   - `_emit("thinking.delta", sid, {"text": ...})` / `_emit("reasoning.available", sid, ...)`（如支持思考流）
   - `_emit("message.delta", sid, {"text": delta})`（同步写入 `_append_inflight_delta`）
   - `_emit("tool.start", sid, {"tool": ..., "call_id": ..., "arguments": ...})` / `_emit("tool.complete", sid, {"tool": ..., "call_id": ..., ...})`
   - `_emit("message.complete", sid, payload)`（含 `text`, `reasoning`, `usage`, `status`, `rendered`）
   - 若失败：`_emit("error", sid, {"message": ...})`
3. **落库 `state.db`**（使用 `SessionDB`）：
   - `append_message(session_key, role="user", content=prompt, ...)`
   - `append_message(session_key, role="assistant", content=final_text, reasoning=reasoning_text or None, tool_calls=..., token_count=...)`
   - `queue_token_counts(...)`（如 CLI 返回了 input/output/cache_read token 用量）
   - 更新 `model_config` 中的 `harness_session_id`（供下一轮 `--resume` / `--conversation` / `thread/resume` 使用！）。
4. **中断支持（`session.interrupt`）**：
   - 将正在运行的子进程 / `CodexAppServerClient` 句柄挂在 `session["_active_harness_cancel"]` 回调上；`_interrupt_session_turn` 时立即调用该回调（`turn/interrupt` 或终止子进程树），将状态置为 `interrupted`。

各 Harness 具体执行方案：
1. **`codex`（优先走内置 `codex_app_server`）**：
   - 检查并复用 `agent/transports/codex_app_server.py` (`CodexAppServerClient`) 与 `agent/transports/codex_app_server_session.py` / `agent/codex_runtime.py`。
   - **Windows 关键细节**：`shutil.which("codex.cmd") or shutil.which("codex")` 返回的是 `.CMD` 路径，务必传给 `CodexAppServerClient(codex_bin=...)` 并确认在 `CREATE_NO_WINDOW` 下可正常 `initialize` -> `thread/start`（若已有 `harness_session_id` 则 `thread/resume`）-> `turn/start`（传入 `model`、`cwd`、`effort`、`service_tier="priority"` 当 fast 开启时）！
   - 若服务端发来 approval 请求（`approval` server request），能按需要桥接到默认工作区读写或 Hermes approval；实时消费 `notifications` 映射到 `message.delta` / `thinking.delta` / `tool.start` / `tool.complete` / token usage；保存 `thread_id` 到 `harness_session_id`。
2. **`cc-haha` / `claude-code`**：
   - 构造命令：
     `[exe, "-p", prompt, "--verbose", "--output-format", "stream-json", "--include-partial-messages", "--permission-mode", "acceptEdits"]`
     - 若模型选中了特定 `cc-haha` 供应商（`provider` 形如 `cc-haha:<provider_id>`），通过临时 `--settings` JSON 文件注入该供应商所需的干净环境变量（例如切到 `grok-official` 时关闭 `CC_HAHA_OPENAI_OAUTH_PROVIDER` 并写入 `buildGrokOfficialRuntimeEnv` 等价字段；切到普通中转站写入 `ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY` / `ANTHROPIC_MODEL` 等，**绝对不改动用户的全局 `~/.claude/cc-haha/providers.json` 与 `settings.json`**！），并在进程结束后删除临时文件。
     - 若 `session["harness_session_id"]` 已存在，追加 `--resume <harness_session_id>`。
     - 若设置了 `reasoning_effort`（非 inherit），追加 `--effort <effort>`。
     - 必须 `stdin=subprocess.DEVNULL`（防止触发 3 秒等待 stdin 警告），`cwd=session_cwd`，`creationflags=CREATE_NO_WINDOW`。
   - 实时逐行读取 stdout NDJSON：
     - `system/init` -> 记录 `session_id`
     - `stream_event.event`:
       - `content_block_delta.delta.type == "thinking_delta"` -> 发送 `thinking.delta`
       - `content_block_delta.delta.type == "text_delta"` -> 发送 `message.delta`
       - `content_block_start.content_block.type == "tool_use"` -> 发送 `tool.start`
     - `user` 工具结果事件 -> 发送 `tool.complete`
     - `result` -> 读取 `result` 文本与 `usage`（`input_tokens`、`output_tokens`、`cache_read_input_tokens`）与错误状态。
3. **`antigravity` (`agy`)**：
   - 构造命令：
     `[agy_exe, "-p", prompt, "--output-format", "stream-json", "--mode", "accept-edits", "--model", model_id, "--print-timeout", "840s"]`
     - 若设置了 `reasoning_effort`（非 inherit 且属于 `none|low|medium|high|xhigh|max`），追加 `--effort <effort>`。
     - 若 `session["harness_session_id"]` 已存在，追加 `--conversation <harness_session_id>`。
     - `stdin=subprocess.DEVNULL`，`cwd=session_cwd`，`creationflags=CREATE_NO_WINDOW`。
   - 实时逐行读取 stdout NDJSON：
     - `event == "init"` -> 记录 `conversation_id`
     - `event == "step_update"`：
       - `step_type == "agent_response"` 且含 `text_delta` -> 发送 `message.delta`
       - `step_type == "tool"` -> `ACTIVE` 时发送 `tool.start`，`DONE` 时发送 `tool.complete`
       - `usage` -> 累计 token 用量。

---

## 4. 任务四：各 Harness 工具独立配置读写 API（支撑设置页重做）

新增路由（可放在 `hermes_cli/web_routers/harnesses.py` 或 `coding_agents.py`）：

1. `GET /api/harnesses/config?harness=<id>`（不传 `harness` 则返回全部 5 个 harness 的配置汇总）：
   - **`hermes`**：返回当前 `config.yaml` 中主模型/供应商、推理强度、`service_tier`、`display.translate_thinking`、`display.translation_backend`、`display.translation_model` 等非密钥配置。
   - **`codex`**：读取 `~/.codex/config.toml`（使用标准库 `tomllib`，只读取非敏感键：`model`、`model_reasoning_effort`、`service_tier`、`approval_policy`、`windows.sandbox`）+ `config.yaml` 中 `harnesses.codex`（如 `permissionMode`、`appendArgs`、`enabled`）。
   - **`cc-haha`**：读取 `~/.claude/cc-haha/providers.json`（只返回每个 provider 的 `id`、`name`、`baseUrl`、`models`、`isOfficial`、`isActive`，**严禁返回 `apiKey` / token**）+ `official-accounts/index.json` 的账号 label + `config.yaml` 中 `harnesses["cc-haha"]`（`providerId`、`model`、`permissionMode`、`effort`、`purge`）。
   - **`claude-code`**：读取 `~/.claude/settings.json` 中的非密钥配置（`model`、`effortLevel`、`defaultMode`、`language`）+ `config.yaml` 中 `harnesses["claude-code"]`（`model`、`permissionMode`、`effort`）。
   - **`antigravity`**：读取 `~/.gemini/antigravity-cli/settings.json`（若存在）+ `config.yaml` 中 `harnesses.antigravity`（`model`、`mode`：`accept-edits`/`plan`/`auto`、`effort`、`printTimeout`）。

2. `PUT /api/harnesses/config`
   请求体：`{"harness": "<id>", "config": {...}, "syncNative": false}`
   - 对白名单字段做严格校验与类型检查，写入 Hermes `config.yaml` 的 `harnesses.<id>`（`hermes` 写入对应根键）。
   - 当 `syncNative=true` 时，安全更新对应原生工具配置文件（先创建 `.bak` 备份；写 `~/.codex/config.toml` 时保留原有的 `[marketplaces.*]`、`[plugins.*]`、`[mcp_servers.*]` 段落不被破坏；写 `cc-haha` 的 `providers.json` 时只更新 `activeId` / `officialProviderModels` 中白名单字段而不碰密钥；写 `~/.claude/settings.json` / `~/.gemini/antigravity-cli/settings.json` 时保留未知键）。
   - 为便于自动化测试，配置读写函数需支持路径参数覆盖（例如 `codex_home` / `claude_home` / `hermes_home` 注入），单元测试只写临时目录，绝不修改本机真实 `~/.codex` 或 `~/.claude`！

---

## 5. 验收要求（grok-4.7 交付前自测清单）

请使用 `c:\chang_tian_\Hermes改进\unpacked\runtime\python\python.exe` 运行测试并保证全部通过（**不要修改或重启本机运行态**）：
1. 所有新增/修改的 `.py` 文件 `py_compile` 全部通过。
2. 编写针对性的单元测试/集成测试（放在 `c:\chang_tian_\Hermes改进\tests\test_multi_harness.py`）：
   - Teams 合并后的 `held_manual_claim` / `task_assignment` / `/api/teams/events` 校验。
   - `/api/harnesses` 检测结果校验（至少检出本机 `hermes` / `codex` / `cc-haha` / `antigravity`，`claude-code` 正确识别为未安装且不与 `cc-haha` 混淆）。
   - `/api/harnesses/models?harness=...` 对 5 个 harness 全部返回合法且非空的真实模型列表（`hermes`/`codex`/`cc-haha`/`antigravity`/`claude-code`）。
   - `/api/harnesses/config` GET/PUT 读写测试（使用临时目录 mock `~/.codex` / `~/.claude` / `HERMES_HOME`，验证不破坏原有 section 且不泄露密钥）。
   - 会话 Harness 锁定校验：草稿状态可 `config.set harness`；首轮发送锁定后再次 `config.set harness` 必须被拒（4009）。
   - `codex`（通过 `codex_app_server` mock 或轻量真测）、`cc-haha`（流式 JSON 解析 + 临时 `--settings` 隔离 + `--resume` 续聊参数构造）、`antigravity`（`stream-json` 解析 + `--conversation` 参数构造）端到端或干跑/真实轻量调用验证，确保 `state.db` 正确落库对话与 `model_config["harness"]` / `harness_session_id`。
3. 同步更新 `c:\chang_tian_\Hermes改进\unpacked\installer\hermes-patch\`，确保从零安装时补丁也能完整落地（或明确说明新增文件与 patch 更新）。
