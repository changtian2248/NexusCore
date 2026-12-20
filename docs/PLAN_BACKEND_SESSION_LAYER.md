# 后端收尾方案 A：DSH 会话层 + 执行器协调环境（tui_gateway/）

> 来源：只读子代理勘察（2026-12-17），未改任何文件。行号基于当前工作区文件，执行前请重新定位 anchor。
> 写入范围建议：`unpacked/runtime/_internal/tui_gateway/` + `tests/tui_gateway/`。
> 现有测试基线：`unpacked/runtime/python/python.exe tests/test_multi_harness.py` → 30 passed, 0 failed（不得回归）。

## 0. 已核实的关键机制

`method_ctx.py:41-53` 的 `install()` 用 `types.FunctionType(fn.__code__, vars(server), …)` 重建 handler →
**已安装 handler 的全局名只解析 `server.py` 命名空间**。因此：

- 任何新 helper **必须定义在 `server.py`**；`methods_session.py` 的模块级函数对 handler 不可见（handler 内嵌套函数可以，例：`methods_session.py:461 _find_live_unpersisted`）。
- 现有 `_lazy_resume_info` / `_deferred_session_record` / `_session_info` / `_init_session` 都在 `server.py`，可直接调用。

## A. `methods_session.py`（全部「必须」）

| # | anchor | 改成 | 风险 |
|---|---|---|---|
| A1 | `session.create` L76-78 `if harness not in ("hermes","codex","claude-code","cc-haha","antigravity")` | 元组加 `"dsh"`（`config.set` server.py:15258 与 `_deferred_session_record` server.py:11640-11646 **已含 dsh**，只有这里漏） | 极低；未知值仍 4002 |
| A2 | `_sessions[sid]` 字典 L114-116（`"harness"` / `"harness_locked"` / `"harness_session_id"` 之后） | 加 `"harness_slot": str(params.get("harness_slot") or "").strip(), "harness_profile": str(params.get("harness_profile") or "").strip()` | 必须在首次 `prompt.submit` 前存在，否则 `_ensure_session_db_row`(server.py:4287-4289) 不落库、`_drive_dsh`(harness_runner.py:574-575) 只能回退 cfg |
| A3 | 返回 info L168-169 | 加 `"harness_slot"` / `"harness_profile"` / `"harness_session_id": None`（建议取 `_sessions[sid][...]`，与 `_session_info` 同源） | 无 |
| A4 | `session.list` 两处返回：L236-251（title 精确查）、L274-289（窗口列表） | 每行 `**_harness_fields_from_model_config(s)`（title 分支用 `row` / `tip_row`）。**无需额外查询**：`compact_rows=True` 仍返回 `model_config`（`hermes_state.py:10841-10843` 仅排除 `system_prompt` / `system_prompt_hash` / `git_metadata_generation`；`_compact_session_cols` 见 `hermes_state_portability.py:34-44`） | 行数不变；旧客户端忽略新字段 |
| A5 | 3 处 `_deferred_session_record(...)`：L716（lazy）、L793（defer_history）、L894（cold） | 各加 `row=found` | 见 B4；不传则 profile 作用域读错库 |
| A6 | eager 路径 `_init_session(...)` L1039-1049 及其后 `if sid in _sessions:` 块 L1085-1096 | 传 `harness_fields=_harness_fields_from_model_config(found)`；并在 L1090 附近兜底 `_sessions[sid].update(...)` | 见 B5（当前 eager resume 必丢引擎） |
| A7 | 3 处 `_lazy_resume_info(...)`：L757-762、L827-834、L923-930 | 追加 `harness_slot=record.get("harness_slot") or ""`、`harness_profile=record.get("harness_profile") or ""`、`harness_session_id=record.get("harness_session_id")` | 需与 B1 同步改签名 |
| A8 | live 未落库复用分支 info L503-509 | 加 `harness_slot` / `harness_profile` / `harness_session_id`（取 `live.get(...)`） | 无 |

## B. `server.py`

- **B1 必须** `_lazy_resume_info`（L11578-11604）：签名加 `harness_slot: str = ""`, `harness_profile: str = ""`, `harness_session_id: str | None = None`；info dict 同步写出。
- **B2 必须** `_session_info`（L8293-8296）：加 `"harness_session_id": str((session or {}).get("harness_session_id") or "")`。
- **B3 必须** 新增 `_harness_fields_from_model_config(row) -> dict`（放在 `_deferred_session_record` 上方）：

  ```python
  raw = (row or {}).get("model_config"); blob = json.loads(raw) if isinstance(raw, str) else raw
  blob = blob if isinstance(blob, dict) else {}
  h = str(blob.get("harness") or "hermes")
  return {"harness": h, "harness_locked": bool(blob.get("harness_locked")) or h != "hermes",
          "harness_session_id": blob.get("harness_session_id") or None,
          "harness_slot": str(blob.get("harness_slot") or ""), "harness_profile": str(blob.get("harness_profile") or "")}
  ```

  风险：`model_config` 可能是脏 JSON → 整体 try/except 返回 hermes 默认（保持现状 fail-open）。

- **B4 必须** `_deferred_session_record`（L11607-11652）：加 `row: dict | None = None`；**优先用 `row`**，为空时才按 `profile_home` 打开库（`profile_home` → `SessionDB(db_path=Path(profile_home)/"state.db")` 并 `close()`；否则 `_get_db()`），删掉「无条件 `_get_db()`」L11636。现行实现 profile 作用域 resume 会读启动库 → 静默回落 `hermes`（只 `logger.debug`）。
- **B5 必须** `_init_session`（L9959-10005）：记录字典**完全没有 harness 键** → `eager_build:true` 的 resume 后 `_session_info` 报 `hermes`。加参数 `harness_fields: dict | None = None` 并 `**(harness_fields or {})` 合并进 L9973 的字典。
- **B6 必须** `_fallback_session_info`（L11955-11981，agent 为 None 分支）：**一个 harness 字段都没有** → `_live_session_payload`(L12108) → `_reuse_live_payload`(methods_session L641-663) 的 live 快速路径 resume 会丢引擎、前端解锁引擎选择器。补齐 5 个字段（取 `session`）。

## C. `harness_runner.py`

- **C1 必须** `_drive_codex` L209：`CodexAppServerClient(codex_bin=binary, extra_args=…, env=_coordination_env(session))`。
  **已核实支持**：`agent/transports/codex_app_server.py:71-92` 有 `env: Optional[dict[str,str]]`，在 `hermes_subprocess_env(inherit_credentials=True)` 之上 `spawn_env.update(env)`。无需替代方案。
- **C2 必须** `_drive_claude` Popen（L416-423）与 `_drive_antigravity` Popen（L487-494）：加 `env=spawn_env`，`spawn_env = {**os.environ, **_coordination_env(session)}`。
  **坑**：`_drive_claude` L387 已有名为 `env` 的局部变量（cc-haha `write_settings_file` 用），**必须换名**，否则会拿 provider env 去 spawn。
- **C3 必须** `_drive_dsh` L580 + `finally` L650-654：只 `overlay_path.unlink()`，`mkdtemp()` 目录每轮泄漏；且 `build_dsh_argv` / `Popen` 在 `try` 之前抛错时目录泄漏、`finally` 里 `proc` 未绑定。改为保存 `overlay_dir`，把 argv 构造与 Popen 纳入 `try/finally`，`shutil.rmtree(overlay_dir, ignore_errors=True)`（Windows 下子进程可能仍占用文件 → 必须 `ignore_errors=True`），`proc` 用 `locals()` 保护。
- **C4 可选** `_coordination_env` L552-565：`source=="team"` 返回 `{}` 保持不变；建议把 `HERMES_HOME` 覆盖对 codex / claude 的副作用记一行注释。

## D. 交接文档没写的坑

1. `_fallback_session_info`（B6）与 `_init_session`（B5）两条 resume 分支同样丢 harness，文档只提了 `_deferred_session_record` / live 未落库分支。
2. 文档称 `_deferred_session_record` 不恢复 harness —— **实际已恢复且已含 `dsh`**（L11631-11652）；真正缺陷是**库作用域**（只用 `_get_db()`）与重复查询。
3. profile 作用域正确取库方式：调用方已持有 `db` / `found`（methods_session L419-425 / L430），优先传 `row`；兜底用 `profile_home` 开专用句柄并关闭，**不要**用 `_get_db()`，也**不要**用 `_profile_db(params)`（handler 内无 params 语义）。
4. `config.set` L15265-15270 用 `_get_db()` 判定 `locked`，profile 会话可能误锁；L15273-15278 切引擎时清了 `model_override` 但**没清 `harness_slot` / `harness_profile`**；L15281-15287 未校验 slot / profile 合法性。
5. `unpacked/installer/hermes-patch/tui_gateway/harness_runner.py` 与 runtime 版本**不同**（旧版无 dsh），runtime 改完须同步补丁槽，否则重打补丁会回退。
6. `hermes_cli/dsh_harness.py` 在 runtime 中存在（`resolve_dsh_entry:443` / `build_dsh_argv:451` / `build_overlay:465` / `load_slot_env:482`），`_drive_dsh` 的导入链可用。

## E. 最小离线验证（不改产品代码）

新建 `tests/tui_gateway/test_dsh_session_layer.py`（`sys.path.insert(0, ROOT/"unpacked"/"runtime"/"_internal")`，同 `tests/test_multi_harness.py:16-18`），`monkeypatch` 全部打在 `tui_gateway.server` 模块属性上（handler 的 globals 就是它）：

- `S._get_db = lambda: SessionDB(db_path=tmp/"state.db")`；`S._profile_home = lambda p: (tmp/"p1") if p=="p1" else None`；`S._schedule_agent_build = lambda sid: None`；`S._schedule_session_cap_enforcement = lambda: None`；`S._resolve_model = lambda: "m"`；`S._load_show_reasoning` / `S._load_tool_progress_mode` 置常量。
- **创建**：`S._methods["session.create"]("r1", {"harness":"dsh","harness_slot":"slot-a","harness_profile":"headless"})` → 断言 `result["result"]["info"]["harness"]=="dsh"` 且 slot / profile 落到 `S._sessions[sid]`。
- **落库 + resume**：`S._ensure_session_db_row(S._sessions[sid])` → `S._methods["session.resume"]("r2", {"session_id": key})` → 断言 info 的 harness / slot / profile / harness_session_id 全恢复；再跑一次 `{"session_id": key, "profile": "p1"}`（p1 库内建同 id 行、**启动库内故意不建**）证明不再读错库；再跑 `eager_build=True` 覆盖 B5。
- **列表**：`S._methods["session.list"]("r3", {})` → 每行含 harness 字段；`{"title": …}` 分支同样断言。
- **锁定 4009**：resume 成功后 `S._methods["config.set"]("r4", {"session_id": sid, "key":"harness", "value":"hermes"})` → 期望 `error.code == 4009`（`harness_locked` 为真）；对照：新建未发消息会话切换应成功。
- 运行：`unpacked/runtime/python/python.exe -m pytest tests/tui_gateway/test_dsh_session_layer.py -q`（或与 `tests/test_multi_harness.py` 同风格的独立脚本）。

## F. 证据缺口

本方案仅静态阅读，未执行任何测试；`apply_kernel_patch.py` 的覆盖行为未核实（D-5 只基于两文件 `diff -q` 不同）。行号基于当前工作区文件，若文件已被改动需重新定位 anchor。
