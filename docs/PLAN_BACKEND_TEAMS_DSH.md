# 后端收尾方案 B：Teams 跨 harness + DSH 执行链 + 会话列表字段（hermes_cli/）

> 来源：只读子代理勘察（2026-12-17），未改任何文件。行号基于当前工作区文件，执行前请重新定位 anchor。
> 写入范围建议：`unpacked/runtime/_internal/hermes_cli/` + `tests/hermes_cli/`。
> 现有测试基线：`unpacked/runtime/python/python.exe tests/test_multi_harness.py` → 30 passed, 0 failed（不得回归）。

## 0. 已核实前提

- `grep -rn "cli_invoke" --include=*.py` 全仓仅 1 处：`hermes_cli/teams/workers/gateway.py:210`（`build()` 调用在 `:226`）→ 改 `build()` 签名安全。
- `validation.route()` **不保留 `cliModel`**：`cliModel or modelId or agent` 被折叠进 `modelId`（validation.py:220-227），只保留 `cliProvider` / `harnessSlot` / `harnessProfile`（:230-236）。
- `teams/validation.py` 已完成，不要动。

## A. 必须改

### A1 `teams/workers/gateway.py:226`（`MemberSession._cli_turn`）

```python
model = str(member.get("modelId") or "")
invocation = build(agent, composed, str(self.cwd), mode=mode,
    model="" if model == agent else model,      # legacy：modelId 会回退成 agent id
    provider=str(member.get("cliProvider") or ""), slot=str(member.get("harnessSlot") or ""),
    profile=str(member.get("harnessProfile") or ""), effort=str(member.get("effort") or ""))
```

风险：`modelId == agent` 时若照传会产生 `--model codex` / `--model dsh`。

### A2 `teams/workers/cli_invoke.py` dsh 三处

- `Invocation`（:58-67）加 `env: dict = field(default_factory=dict)`。
- `build()`（:155-203）在 shim 分支**之前**加 dsh 专用 return（永远 stdin、绝不追加 prompt）：

```python
if agent == "dsh":
    cmd = build_dsh_command(slot=slot, profile=profile, provider=provider, model=model, effort=effort,
        permission_mode="" if mode in _READONLY_MODES else "acceptEdits",
        approval_policy="on-request" if mode in _READONLY_MODES else "", overlay_dir=overlay_dir)
    return Invocation(agent=agent, path=executable, argv=cmd.argv, cwd=str(workspace), stdin=text,
        truncated=truncated, env=cmd.env,
        extra={"shim": False, "mode": mode, "stdout": "dsh-ndjson", "cleanup": cmd.cleanup})
```

- `_head` 的 dsh 分支（:142-151）删除 `options["node"]` / `options["overlay"]` / `options["permissionFlags"]` 读法（`build()` 从不设置），改为直接返回 `cmd.argv`（或让 dsh 走上面的早退、`_head` 不再需要 dsh 分支）。
- `run()`（:206-270）：`env.update(invocation.env)`（:221 后）；`if invocation.extra.get("stdout") == "dsh-ndjson": p = parse_dsh_ndjson(out)` → `body = p["text"]`、`p["error"]` 抛 `CliInvokeError`、返回值加 `"usage": p["usage"]`；`try/finally` 调 `invocation.extra.get("cleanup")`。

风险：dsh 的 `build()` 会写 overlay 临时文件 → 不再「纯函数」（:156 docstring 要改），调用方必须走 `run()`。

### A3 effort / model 的正确位置（`_head`，:90-152）—— 现仅 codex 有 effort

- codex（:96-108）保持 `-m <model>` + `-c model_reasoning_effort=<effort>`（已正确）。
- claude-code（:109-119）：尾部加 `+ (["--effort", effort] if effort and effort != "inherit" else [])`（对齐 `harness_runner.claude_command:761-763`）。
- cc-haha（:120-130）：同上 `--effort`；且 `.exe` sidecar 必须插子命令 `if exe.lower().endswith(".exe"): head[1:1] = ["cli"]`（对齐 harness_runner.py:379-381）；`--settings` 沿用 `options.get("settings")`。
- antigravity（:131-141）：把 `--model` / `--effort` 移到 **`-p` 之前**（现 `-p` 后紧跟 `--model`，若 agy 的 `-p` 取值会吞掉它）：
  `[exe, "--output-format", "text", "--mode", mode, "--model", model, "--print-timeout", f"{int(TIMEOUT_S)}s", "--effort", effort.lower() if effort.lower() in _AGY_EFFORTS else …, "-p"]`
  （`_AGY_EFFORTS` 见 harness_runner.py:467；`--print-timeout` 现传 `"840"`、harness 用 `"840s"` :774）。
- `build()` 增 `settings: str = ""`、`overlay_dir: str = ""` 两个 kwarg。

### A4 cc-haha 临时 `--settings`（cli_invoke.py 末尾只增）

```python
@contextlib.contextmanager
def isolated_settings(agent: str, provider: str):
    if agent != "cc-haha" or not provider: yield ""; return
    from hermes_cli.harnesses import cc_haha_provider_env, write_settings_file
    pid = provider.split(":", 1)[1] if provider.startswith("cc-haha:") else provider
    path = write_settings_file(cc_haha_provider_env(pid), Path(tempfile.gettempdir()), provider_id=pid)
    try: yield str(path)
    finally: path.unlink(missing_ok=True)
```

已核实签名：`cc_haha_provider_env(provider_id: str, home: Optional[Path] = None) -> dict[str, str]`（harnesses.py:1284；未知 provider 抛 `ValueError`；返回值含 `ANTHROPIC_API_KEY` 等**明文密钥**）；`write_settings_file(env, directory, *, provider_id="") -> Path`，**调用方负责删**（harnesses.py:1361-1379，范例 harness_runner.py:450-451）。gateway 侧：`with isolated_settings(agent, provider) as s: build(..., settings=s)`。

### A5 `teams/cli.py:266 prepare_payload`

该文件**未** `import os`（:1-15 只有 argparse / base64 / binascii / json / re / sys / time / pathlib），必须补 `import os`；在 :276-278 的 `updates` 合并**之后**：

```python
if args.team_action == "team.create" and not data.get("parentSessionId"):
    parent = os.environ.get("HERMES_TEAM_PARENT_SESSION_ID", "").strip()[:256]
    if parent: data["parentSessionId"] = parent
```

只限 `team.create`：`state.create` 用它做嵌套校验与「同一父会话只能一个活动团队」（state.py:30-46），而 `Context.load` 在 `actor == "lead"` 时要求 `team["parentSessionId"] == data["parentSessionId"]` 否则 403（state.py:117-122）；CLI 的 `dispatch` 默认 `actor="human"`（service.py:112），`__worker`（cli.py:226）不走 `prepare_payload`，不会把父会话泄给成员。

### A6 `coding_agents.py`

- `AGENT_SPECS`（:107 后）加 cc-haha：`_AgentSpec("cc-haha", "cc-haha", "…", binaries=("cc-haha",), skill_name="cc-haha", install_command="npm install -g cc-haha", login_command="cc-haha", config_dir="~/.claude/cc-haha", extra_paths=("%USERPROFILE%/.local/bin/cc-haha.cmd", "%USERPROFILE%/.local/share/cc-haha-cli/claude-sidecar-x86_64-pc-windows-msvc.exe"))`；
  `_LOGIN_CHECKERS`（:247-251）**不加** → `loginState` 留 `"unknown"`，避免 `build()` :168 误抛「尚未登录」。
- dsh **不要**用 `_AgentSpec`（binPath 是 `lib/bin.js`，`_run_version` 跑 `[bin.js, "--version"]` 必失败、且无 slots）；在 `detect_coding_agents`（:286-299）里 `agents.append(_dsh_card())`，新函数：

```python
def _dsh_card():
    from hermes_cli.dsh_harness import list_slots
    L = list_slots(); a = next((s for s in L["slots"] if s["id"] == L["activeSlotId"]), None) or (L["slots"][0] if L["slots"] else {})
    return {"id": "dsh", "label": "DeepSeek Harness (dsh)", "description": "…",
      "installed": bool(a.get("installed")),
      "loginState": "logged_in" if a.get("hasCredentials") else "not_logged_in", "loginDetail": "",
      "version": str(a.get("version") or ""), "path": str(a.get("binPath") or ""),
      "nodePath": str(a.get("nodePath") or ""), "configDir": str(a.get("dshHome") or ""),
      "installCommand": "npm install -g @deepseek-ai/dsh", "loginCommand": "dsh",
      "installHint": "在设置页 DSH 槽位中安装", "loginHint": "在 DSH_HOME/.env 配置 DEEPSEEK_API_KEY",
      "skillName": "dsh", "slots": L["slots"], "activeSlotId": L["activeSlotId"],
      "profiles": a.get("profiles") or []}
```

风险：`_cache` 20s TTL（:109 / :292-296）→ 改完须 `force=True`；`list_slots()` 走 `get_hermes_home()`，测试须注入 `hermes=`。

### A7 会话列表投影 `web_routers/sessions.py`

- 新增模块级 `_project_harness(row)`（放在 `_resolve_session_id` 后，:56 附近）：`cfg = json.loads(raw) if isinstance(raw, str) and raw.strip() else (raw if isinstance(raw, dict) else {})`；写 `row["harness"] = str(cfg.get("harness") or "hermes")`、`harness_locked = bool(...)`、`harness_slot` / `harness_profile = str(... or "")`。
- `get_sessions`：在 `for s in sessions:`（:183-192）内调用 —— **必须在 :193-194 的 `_strip_session_list_rows` 之前**（web_server.py:6693-6700 会 pop `model_config`）。可行依据：compact 行**含** `model_config`（`_SESSION_COMPACT_EXCLUDED` 只排 system_prompt / system_prompt_hash / git_metadata_generation，hermes_state.py:10841-10843）。
- `get_session_detail`（:604-622）：`session = db.get_session(sid)` 之后调用一次。
- 无需改过滤：`get_sessions` 与 `list_sessions_rich` 均无 harness 过滤（已核实）→ **不要**新增 `harness=` 参数。

## B. `dsh_harness.py` 新增共享 builder（只增不改；不动 harness_runner.py）

```python
@dataclass(frozen=True)
class DshCommand:
    argv: list[str]; env: dict[str, str]; overlay_path: str; slot: dict
    def cleanup(self) -> None: ...      # unlink overlay + rmdir 临时目录(ignore_errors)

def build_dsh_command(*, slot_id="", profile="", provider="", model="", effort="", session_id="",
                      permission_mode="", approval_policy="", hermes: Optional[Path] = None,
                      overlay_dir: Optional[Path] = None) -> DshCommand: ...
def parse_dsh_ndjson(stdout: str) -> dict:   # {"text","reasoning","usage","tool_calls","session_id","error"}
```

内部即 `_drive_dsh`（harness_runner.py:568-655）逻辑的等价搬移：`resolve_dsh_entry(slot_id, hermes)` → `build_overlay(provider, model, effort, Path(slot["dshHome"]))` 写入 `overlay_dir or mkdtemp()` → `build_dsh_argv(slot, profile=…, overlay=…, session_id=…, permission_mode=…, approval_policy=…)`（版本门控已在 dsh_harness.py:456 的 `supportsPermissionFlags`，`>=0.2.0`）→ `env = load_slot_env(dsh_home)`。`parse_dsh_ndjson` 复用 :624-648 事件表（session / thinking / text / tool_call / tool_result / status.step_end.usage / final / error，usage 映射 inputTokens→input_tokens 等）。未来 `_drive_dsh` 只需 `cmd = build_dsh_command(...)` + `finally: cmd.cleanup()`（顺带修 mkdtemp 泄漏）。

风险：0.1.x 无权限 flag → readonly 成员在 0.1.x 上**不受限**（现状已如此，须在 UI 标注）。

## C. 可选 / 建议

- `web_routers/coding_agents.py:53`：`for a in agents: a.setdefault("slots", [])`（防御性统一形状）。
- gateway `_cli_turn`（:236-238）用 `result.get("usage")` 填 `tokensIn` / `tokensOut`（现固定 0）。
- `search_sessions`（sessions.py:312-351）结果同样投影 harness。

## D. 交接文档没写的坑

1. `route()` 丢 `cliModel` 且 `modelId` 可能等于 agent id（A1）。
2. cc-haha `.exe` sidecar 需 `cli` 子命令（A3）。
3. cc-haha `.cmd` 走 stdin 不可靠：`_drive_claude` 对非 .exe 用 `-p @临时文件`（harness_runner.py:406-415），而 cli_invoke shim 分支（:183-194）只发 stdin → 建议 cc-haha shim 也改 `@file`（需 `prompt_file` kwarg + cleanup）。
4. antigravity `-p` 位置与 `--print-timeout` 缺 `s`（A3）。
5. dsh 不能用 `_AgentSpec`（`_run_version` 对 bin.js 无意义）。
6. `cc_haha_provider_env` 返回明文密钥；`Invocation.describe()`（:69-72）会打印 argv 前 6 项 → 密钥只能进 settings 文件，绝不进 argv / 事件。
7. `prepare_payload` 注入若不限定 `team.create`，会让 lead actor 403（A5）。
8. `run()` 现无 finally → overlay / settings 泄漏。

## E. 最小离线验证

`unpacked/runtime/python/python.exe -m pytest tests/hermes_cli/test_teams_dsh.py`；全部 `tmp_path` + monkeypatch，不碰真实家目录。

1. **argv × 5**：`monkeypatch.setattr(cli_invoke, "_card", lambda a: {"id": a, "installed": True, "path": str(tmp/"x.exe"), "loginState": "logged_in"})`，`cwd=tmp_path`；断言 codex `-m` / `-c`、claude `--model` / `--effort`、cc-haha `cli` + `--settings`、antigravity `--model` 在 `-p` 前、dsh `argv[-2:] == ["--json", "-"]` 且 `stdin` 非 None 且 argv 内无 prompt 文本；shim（`.cmd`）与 `.exe` 各跑一次。
2. **dsh 版本门控**：造 `tmp/tools/dsh/slots.json` + `slots/v0.3/runtime/node_modules/@deepseek-ai/dsh/lib/bin.js` 与 `package.json`（version 0.3.0-rc.3）→ `build(..., slot="v0.3", overlay_dir=tmp)` 有 `--permission-mode`；version 改 0.1.7 → 无。
3. **NDJSON**：`parse_dsh_ndjson` 喂固定串（含 final / status.step_end.usage / error）断言 text / usage / error；`run()` 用假 `subprocess.Popen` 验证 stdin 被写、`cleanup` 被调。
4. **coding_agents**：`monkeypatch.setattr(dsh_harness, "_tools_root", lambda h=None: tmp)`；`detect_coding_agents(force=True)` → ids 含 `cc-haha` / `dsh`，dsh 卡有 `slots`；`cli_invoke._card("dsh")` 不再抛。
5. **prepare_payload**：`monkeypatch.setenv("HERMES_TEAM_PARENT_SESSION_ID", "sess-1")` + `Namespace(file=None, payload="{}", payload64=None, team_id=None, team_action="team.create")` → `["parentSessionId"] == "sess-1"`；未设 env / `team.show` → 不注入。
6. **/api/sessions**：单测 `_project_harness({"model_config": json.dumps({...})})`；再用假 db（`list_sessions_rich` / `session_count` / `close`）monkeypatch `sessions._open_session_db_for_profile` 与 `_maybe_auto_archive_for_profile`，调 `get_sessions(full=False)`（`late()` 实时读 `web_server`，故同时 patch `web_server._strip_session_list_rows`）→ 断言 `harness*` 存在、`model_config` 已消失、无任何 harness 过滤。

## F. 证据缺口

未运行任何测试（本轮只读）；antigravity `-p` 是否取值、`--print-timeout` 是否需 `s` 无法在本机验证（账号已封），按 `harness_runner` 的既有用法对齐；`_drive_dsh` 与新 builder 的等价性为读码推断。
