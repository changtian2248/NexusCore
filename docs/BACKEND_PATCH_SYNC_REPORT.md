# 补丁槽同步 + 从零重放验证报告（NexusCore 第五路）

- 日期：2026-12-17
- 范围：`unpacked/installer/hermes-patch/`（同步）、`scratch/patch-replay/20261217-175714/`（重放）、本报告
- 只读（未改）：`unpacked/runtime/**`、`tests/**`、`unpacked/installer/hermes-ui/**`、`scratch/dsh-patch-verify/**`
- 解释器：`unpacked/runtime/python/python.exe`（无 pytest）

## 0. 结论摘要

1. 本单清单里的 **11 个 runtime 模块，补丁槽原先只有 5 个被覆盖**（4 个整文件复制但槽内副本是旧版、1 个仅被 splice 部分覆盖），**6 个完全没覆盖**（含新增模块 `dsh_harness.py`）。
2. 已把 **13 个模块按字节一致**同步进补丁槽（11 个清单内 + 槽内原有的 2 个陈旧整文件模块 `translate.py` / `web_routers/harnesses.py`），并把它们全部登记进 `apply_kernel_patch.py` 的 `install_new_modules()` mapping。
3. **从零重放**（原始包 `_internal` 副本 → 跑补丁器两遍）后，这 13 个模块与 `unpacked/runtime/_internal/` **13/13 字节一致（`cmp` 无差异）**；第二遍补丁 **2521 个文件 0 改动**。
4. **仍存在 8 个文件的缺口**（重放件 ≠ runtime），其中 `hermes_cli/teams/validation.py` 会**直接打断本会话的 Teams + DSH 链路**（见 §6），属高优先级；其余 7 个是补丁槽从未覆盖或 splice 漂移，**不在本单授权范围内，未修**。
5. 五套测试在 runtime 上复跑全绿：30 / 53 / 9 / 14 / 25（§7）。runtime 全程只读：补丁前后 `pristine vs runtime` 的 29 条差异清单逐字节相同。

## 1. 覆盖关系表（本单清单的 11 个模块）

「同步前机制」= 本单动手前补丁槽的覆盖方式；「同步后机制」= 现在的方式。判据均来自 `apply_kernel_patch.py` 全文 + `patch_team_cli.py` 全文 + 实测 marker 命中。

| runtime 模块 | 同步前机制 | 同步前是否与 runtime 一致 | 同步后机制 | 同步后槽 vs runtime | 重放件 vs runtime |
| --- | --- | --- | --- | --- | --- |
| `hermes_cli/dsh_harness.py`（新增） | **完全没覆盖**（槽里没这个文件，mapping 里也没有） | 不存在 | 整文件复制（新增 mapping） | 字节一致（25337 B） | **IDENTICAL** |
| `tui_gateway/server.py` | splice ×8（`patch_server_fast_mode` + `patch_harness_integration` 7 处）**只覆盖上一轮多 harness**；本会话 DSH 会话层（`_session_info.harness_session_id`、`_lazy_resume_info` 的 slot/profile/session_id）**没覆盖** | 否（splice 无法表达） | 整文件复制（新增 mapping；splice 保留，全部 marker 命中 → no-op） | 字节一致（859839 B） | **IDENTICAL** |
| `tui_gateway/methods_session.py` | splice ×1（`_HARNESS_CREATE`）**只覆盖 harness 白名单**；dsh 白名单 / `dsh_slot` / `dsh_profile` / resume 恢复 / list·info 的 harness 字段**没覆盖** | 否 | 整文件复制（新增 mapping；splice 保留 → no-op） | 字节一致（179854 B） | **IDENTICAL** |
| `tui_gateway/harness_runner.py` | 整文件复制（mapping 已有） | **否**（槽内旧版，无 dsh） | 整文件复制（重新同步） | 字节一致（35178 B） | **IDENTICAL** |
| `hermes_cli/harnesses.py` | 整文件复制（mapping 已有） | **否**（槽内旧版，无 minimax-code） | 整文件复制（重新同步） | 字节一致（76978 B） | **IDENTICAL** |
| `hermes_cli/coding_agents.py` | 整文件复制（mapping 已有） | **否**（旧版，无 cc-haha / dsh slots） | 整文件复制（重新同步） | 字节一致（12858 B） | **IDENTICAL** |
| `hermes_cli/web_routers/coding_agents.py` | 整文件复制（mapping 已有） | **否** | 整文件复制（重新同步） | 字节一致（10321 B） | **IDENTICAL** |
| `hermes_cli/teams/workers/cli_invoke.py` | 整文件复制，但**只在 `patch_team_cli.py` 的 `install_cli_invoke()`**，`apply_kernel_patch.py` 不写 | **否**（槽内旧版，dsh 分支不可用） | 整文件复制（重新同步 + **新增进 `apply_kernel_patch.py` mapping**；`patch_team_cli` 保留） | 字节一致（15113 B） | **IDENTICAL** |
| `hermes_cli/teams/workers/gateway.py` | `patch_team_cli.patch_gateway()` 的 6 处 splice（只覆盖上一轮 CLI 执行器）；本会话「把 `cliModel` / `cliProvider` / `harnessSlot` / `harnessProfile` / `effort` 传进 `cli_invoke.build()`」**没覆盖** | 否 | 整文件复制（新增 mapping；`patch_team_cli` 见到 MARK → no-op） | 字节一致（17366 B） | **IDENTICAL** |
| `hermes_cli/teams/cli.py` | **完全没覆盖**（两个补丁脚本都不碰它） | 否 | 整文件复制（新增 mapping） | 字节一致（16065 B） | **IDENTICAL** |
| `hermes_cli/web_routers/sessions.py` | **完全没覆盖**（槽里没这个文件） | 否 | 整文件复制（新增 mapping） | 字节一致（42752 B） | **IDENTICAL** |

### 1.1 清单外、但槽内已陈旧的整文件模块（顺手同步，否则重打补丁会回退）

| 模块 | 同步前 | 同步后 |
| --- | --- | --- |
| `hermes_cli/translate.py` | mapping 已有整文件复制，但槽内 12490 B ≠ runtime 12849 B | 已同步，字节一致（12849 B），重放 **IDENTICAL** |
| `hermes_cli/web_routers/harnesses.py` | mapping 已有整文件复制，但槽内 3019 B ≠ runtime 4187 B | 已同步，字节一致（4187 B），重放 **IDENTICAL** |

## 2. 同步动作清单

补丁槽 `unpacked/installer/hermes-patch/` 现共 16 个非 `__pycache__` 文件（原先 10 个）。新增 6 个、覆盖 7 个：

- 新增进槽：`hermes_cli/dsh_harness.py`、`tui_gateway/server.py`、`tui_gateway/methods_session.py`、`hermes_cli/teams/workers/gateway.py`、`hermes_cli/teams/cli.py`、`hermes_cli/web_routers/sessions.py`
- 重新同步（槽内旧版 → runtime）：`tui_gateway/harness_runner.py`、`hermes_cli/harnesses.py`、`hermes_cli/coding_agents.py`、`hermes_cli/web_routers/coding_agents.py`、`hermes_cli/teams/workers/cli_invoke.py`、`hermes_cli/translate.py`、`hermes_cli/web_routers/harnesses.py`
- 全部用 `cp` 字节复制并 `cmp` 复核：**13/13 字节一致**（槽 vs `unpacked/runtime/_internal/`）。

## 3. 补丁器变更（只改了 `apply_kernel_patch.py`，`patch_team_cli.py` 一字未动）

| 变更 | 内容 | 理由 |
| --- | --- | --- |
| mapping 扩充 | `install_new_modules()` 由 6 项 → 13 项，新增 `dsh_harness.py`、`tui_gateway/server.py`、`tui_gateway/methods_session.py`、`hermes_cli/teams/workers/cli_invoke.py`、`hermes_cli/teams/workers/gateway.py`、`hermes_cli/teams/cli.py`、`hermes_cli/web_routers/sessions.py` | 这些 runtime 改动无法用现有 anchor 表达；整文件复制可判定、可重放 |
| 复制方式改为字节级 | 新增 `copy_if_changed(src, dest) -> bool`（`read_bytes` / `write_bytes` + 字节比较），`install_new_modules` 改用它；`write_if_changed` 仍留给 `install_skill` | runtime 源码是 CRLF，`read_text` + `write_text` 会把整份文件按 `os.linesep` 重写：LF 文件会被整体改成 CRLF，文件末尾的孤立 CR 会变成 CRLF → **重放件永远不可能与 runtime 字节一致，第二遍也不再是 no-op**。实测证据见 §6.3（`methods_prompt.py` 被整体改写） |
| 日志 | `module -> ...` 未变时追加 `  (unchanged)`，便于第二遍核对 | 幂等可观测 |

- `apply_kernel_patch.py` sha256：`b1f40092…`（前）→ `e8c7b1f5…`（后），全文仍是纯 LF，`py_compile` OK。
- `patch_team_cli.py` sha256：`e717f4b4…` → `e717f4b4…`（**未改动**）。
- 原有 splice 一个没删、anchor 一个没改：实测 `server.py` 8 个 marker、`methods_session.py` 的 `params.get("harness")` 在 runtime 里全部命中，所以整文件复制之后它们统一打印 `already patched`（见 §4 第一遍日志）。**风险点**：`server.py` / `methods_session.py` 现在是「整文件覆盖 + splice 兜底」，若将来内核升级导致 marker 不在，splice 会在已复制文件上再插一次；届时必须同时更新槽内副本。

## 4. 幂等证据（实跑两遍）

重放目录 `scratch/patch-replay/20261217-175714/`：从 `scratch/dsh-patch-verify/_internal`（79 MB，只读源）`cp -a` 出副本，在副本上跑补丁器。

**第一遍**（`run1_apply_kernel_patch.log` / `run1_patch_team_cli.log`，均 exit=0）关键行：

```
[kernel-patch] module -> hermes_cli\dsh_harness.py
[kernel-patch] backup -> …_hermes_patch_backup\tui_gateway\server.py
[kernel-patch] module -> tui_gateway\server.py
[kernel-patch] server.py already patched (fast mode)
[kernel-patch] server.py agent build already patched
[kernel-patch] server.py persist already patched
[kernel-patch] server.py rewrite already patched
[kernel-patch] server.py session.info already patched
[kernel-patch] server.py interrupt already patched
[kernel-patch] server.py config.set already patched
[kernel-patch] server.py fast already patched
[kernel-patch] methods_session.py already patched
[kernel-patch] methods_prompt.py patched
[patch-team-cli] gateway.py already patched
```

**第二遍**（`run2_*.log`，均 exit=0）：

```
[kernel-patch] module -> hermes_cli\coding_agents.py  (unchanged)
…（13 个 module 全部标 unchanged）…
[kernel-patch] web_server.py already patched
[kernel-patch] config_defaults.py already patched
[kernel-patch] codex_models.py already patched (codex catalog)
[kernel-patch] server.py already patched (fast mode)
[kernel-patch] methods_prompt.py already patched
[patch-team-cli] validation.py already patched
[patch-team-cli] gateway.py already patched
[patch-team-cli] done
```

**内容级判据（比日志更硬）**：两遍之后各做一次全树 sha256 快照（`hash_after_run1.txt` / `hash_after_run2.txt`，2521 个非 `.pyc` 文件）：

```
=== RUN1 vs RUN2 content diff ===
0 CHANGED FILES (all 2521 files identical)
```

即：**第二遍 0 改动**，无二次插入、无回退。

## 5. 重放 diff 证据

`diff -rq` 重放件 `_internal` vs `unpacked/runtime/_internal`（排除 `__pycache__` / `*.pyc`）→ `replay_vs_runtime_diff.txt`，**共 8 条**，**没有 `Only in` 条目**（重放件没有多出任何文件）。本单同步的 13 个模块逐个 `cmp`：

```
IDENTICAL   hermes_cli/coding_agents.py
IDENTICAL   hermes_cli/harnesses.py
IDENTICAL   hermes_cli/translate.py
IDENTICAL   hermes_cli/dsh_harness.py
IDENTICAL   hermes_cli/teams/workers/cli_invoke.py
IDENTICAL   hermes_cli/teams/workers/gateway.py
IDENTICAL   hermes_cli/teams/cli.py
IDENTICAL   hermes_cli/web_routers/coding_agents.py
IDENTICAL   hermes_cli/web_routers/harnesses.py
IDENTICAL   hermes_cli/web_routers/sessions.py
IDENTICAL   tui_gateway/harness_runner.py
IDENTICAL   tui_gateway/server.py
IDENTICAL   tui_gateway/methods_session.py
```

重放件上 `py_compile` 全部被补丁触及的 28 个 `.py`：**28/28 OK**。

## 6. 仍存在的缺口（重放件 ≠ runtime，共 8 个文件）

### 6.1 高优先级 —— 会打断本会话 Teams + DSH 链路

| 文件 | 机制 | 差异（重放件 → runtime） |
| --- | --- | --- |
| `hermes_cli/teams/validation.py` | `patch_team_cli.patch_validation()` splice（**已漂移**） | runtime：`CLI_AGENTS = ("antigravity","cc-haha","claude-code","codex","dsh")`，`cli_target()` 允许成员为该 CLI 选真实 model，`route()` 写入 `cliModel` / `cliProvider` / `harnessSlot` / `harnessProfile`。重放件（补丁器常量）：`CLI_AGENTS = ("antigravity","claude-code","codex")`，`route()` 只写 `modelId = agent`，**无 4 个新字段**。→ 装包重打补丁后，Teams 成员**选不了 dsh / cc-haha**，且 `cliModel` 等字段丢失，`gateway → cli_invoke.build()` 的新参数拿不到值。**未修（不在本单模块清单内）** |

### 6.2 补丁槽从未覆盖的 runtime 改动（任何补丁脚本都不写这些文件）

| 文件 | 差异规模 | 差异性质（重放件 → runtime） |
| --- | --- | --- |
| `hermes_cli/teams/board.py` | 82 行 | 新增 `held_manual_claim()`；依赖就绪时给 owner 发 `task_assignment`；阻塞卡（`dependencies` 非空）不再提前通知 |
| `hermes_cli/teams/mailbox.py` | 3 行 | pending 查询纳入 `json_extract(m.data,'$.protocol.type')='task_assignment'` |
| `hermes_cli/teams/storage.py` | 9 行 | `kanban_schema.SCHEMA_SQL` 由顶层导入改为惰性导入，失败抛 `TeamError("kanban_upgrade_required", …, 409)` |
| `toolsets.py` | 12 行 | `team_plan` 工具条目位置与 description 改写（"Agent Teams coordination for the lead session…"） |

> 这 4 个都是 **Teams 侧功能**（与 §6.1 同一批上游改动），装包重打补丁后会整体回退。**未修（不在本单模块清单内）**。

### 6.3 splice 漂移（补丁器有覆盖，但产物与 runtime 不一致）

| 文件 | 差异 | 说明 |
| --- | --- | --- |
| `hermes_cli/teams/lifecycle.py` | 运行时逻辑差异 | runtime 多了「采纳人工 claim 的租约」与「按 `task_assignment` 协议消息领取自己那张卡（`parallel_limit` → wait、过期消息 `mark_read`）」；`patch_team_cli.patch_lifecycle()` 只补 `worker.event` / `model.set` |
| `hermes_cli/web_server.py` | 挂载位置 + 缺 ws | runtime 有 `@app.websocket("/api/teams/events")`（`teams_events_ws`，`_ws_auth_ok` / `_ws_request_is_allowed` 校验后 `EventWatch.poll`）且 teams router 挂在 SPA catch-all **之前**；重放件只有原始包自带的挂载（3945 行），**没有该 websocket**。两个补丁脚本都不写它 |
| `tui_gateway/methods_prompt.py` | 3 行注释 + **整文件换行符** | ① 补丁器 `_HARNESS_PROMPT` 比 runtime 少 3 行注释（"External harness: no AIAgent is coming…"）；② `_splice()` 用 `read_text` / `write_text`，原始包该文件是 **LF（1956 行）**，被整体改写成 **CRLF（1967 行）**，runtime 仍是 LF → `diff` 整文件不同。**这是本次把整文件复制改成字节级的直接动因**（同一坑对任何 LF 原文件都成立） |

### 6.4 备份 / 打包语义风险（非功能缺口，但影响回滚）

- `backup()` 只在目标文件**已存在**时备份。新模块（`dsh_harness.py`、`harnesses.py`、`coding_agents.py`、`translate.py`、两个 `web_routers/*`、`harness_runner.py`、`cli_invoke.py`、SKILL.md）在第一遍时不存在 → 无备份；**第二遍**才把**已打补丁的内容**写进 `_hermes_patch_backup`（重放件里该目录共 25 个文件）。→ 用 `_hermes_patch_backup` 回滚**不会删除新模块**，也拿不到它们的原始态（原始态就是「不存在」）。
- `cli_invoke.py` 的备份由 `patch_team_cli` 在 `apply_kernel_patch` 复制之后创建 → 备份内容是补丁态。
- 补丁槽里残留 4 个陈旧 `__pycache__/*.pyc`（`apply_kernel_patch`、`hermes_cli/harnesses`、`web_routers/harnesses`、`tui_gateway/harness_runner`）。源文件大小已变，CPython 会按 size/mtime 失效重建，**未清理**（不在交付物内，留给主控决定）。

## 7. 测试复跑（runtime 只读）

| 测试 | 结果 |
| --- | --- |
| `tests/test_multi_harness.py` | **30 passed, 0 failed** |
| `tests/tui_gateway/test_dsh_session_layer.py` | **53 passed, 0 failed** |
| `tests/hermes_cli/test_teams_dsh.py` | **9 passed, 0 failed** |
| `tests/hermes_cli/test_minimax_code.py` | **14 passed, 0 failed** |
| `tests/tui_gateway/test_minimax_code_guard.py` | **25 passed, 0 failed** |

runtime 未被本单改动：补丁前后各跑一次 `pristine vs runtime` 的 `diff -rq`，29 条差异清单**逐字节相同**（`baseline_diff_runtime_vs_pristine.txt` / `…_AFTER.txt`）。

## 8. 未验证 / 仍存风险（不粉饰）

1. **没有在真实安装运行态上验证**：只做了工作区副本重放，未起服务、未做装包冒烟、未跑端到端 Teams/DSH 链路。
2. **补丁脚本的调用顺序未核实**：仓库里**找不到**任何调用 `apply_kernel_patch.py` / `patch_team_cli.py` 的 `.ps1` / `.sh` / `.py`（只有文档提到）。我按「先 `apply_kernel_patch` 后 `patch_team_cli`」重放。顺序无关性对本单复制的文件成立（整文件复制是最后写入者，产物恒为 runtime 副本；反序时 `patch_team_cli` 的 `gateway.py` 会先 splice，再被整文件覆盖）。**但对 §6 的缺口文件不成立**，真实安装顺序仍需确认。
3. **§6 的 8 个缺口一个都没修**（本单授权范围只含清单内模块）：装包 + 重打补丁会把 `validation.py` 的 dsh/cc-haha 白名单与 `cliModel` 等字段、Teams 看板/协议领取、`toolsets.py` 的 `team_plan` 描述、`web_server.py` 的 `/api/teams/events` 全部回退。
4. **`methods_prompt.py` 的换行符改写未修**：补丁器 splice 仍用文本读写，任何 LF 原文件被 splice 后都会整体变 CRLF；本单只把整文件复制改成字节级。
5. **未验证「内核升级」场景**：槽内 13 个整文件副本是 0.21.0-teams.2 的快照，若内核换版本，这些文件会被整份覆盖（splice 的 anchor 兜底只在 marker 缺失时才生效，届时可能二次插入或 `anchor not found` 直接 `SystemExit`）。
6. **已知坑（未动，属第六路）**：`backup()` 用 `path.relative_to(runtime / "_internal")`，对 runtime 根下的文件（如 `profiles.py`）会抛 `ValueError`。本单所有文件都在 `_internal` 下，重放未触发。

## 9. 证据文件（`scratch/patch-replay/20261217-175714/`）

| 文件 | 内容 |
| --- | --- |
| `baseline_diff_runtime_vs_pristine.txt` / `…_AFTER.txt` | 动手前后 `pristine vs runtime` 的 29 条差异（相同 → runtime 未被改） |
| `run1_apply_kernel_patch.log` / `run1_patch_team_cli.log` | 第一遍补丁日志 |
| `run2_apply_kernel_patch.log` / `run2_patch_team_cli.log` | 第二遍补丁日志（13 个 module 标 `unchanged`，splice 全 `already patched`） |
| `hash_after_run1.txt` / `hash_after_run2.txt` | 两遍后的全树 sha256 快照（2521 文件，0 差异） |
| `replay_vs_runtime_diff.txt` | 重放件 vs runtime 的 8 条差异 |
| `apply_kernel_patch.py.orig` / `patch_team_cli.py.orig` / `patcher_sha_before.txt` / `patcher_sha_after.txt` | 补丁器改动前副本与 sha256 |
| `_internal/`、`_hermes_patch_backup/` | 重放件本体与补丁器自动备份（25 个文件） |
