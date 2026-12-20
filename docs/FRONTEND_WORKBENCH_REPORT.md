# 前端「多 Harness 工作台」+ 设置页重做 — 交付报告

日期：2026-12-17 ｜ 范围：`unpacked/installer/hermes-ui/`（UI 槽）+ `scripts/frontend/`（可重放补丁）
｜ 后端 **零改动** ｜ 用户运行态 UI 槽 **未触碰** ｜ 旧槽 **未删除**

---

## 1. 基线确认（C1）

* `diff -rq unpacked/hermes-ui-99.0.8-backup unpacked/installer/hermes-ui` → **不一致**：
  当前槽多出 `assets/harness-workbench.css`（12602 B，2026-12-16 20:35，样式表已写好但**未被 index.html 引用**，属孤儿文件）。
* 按要求先存原始副本：**`scratch/frontend-base/hermes-ui-orig/`**（改动前完整快照，含该孤儿 CSS）。
* 后端契约字段名已核对（只读）：`docs/BACKEND_HARNESS_SPEC.md` §2.2/§4、`docs/BACKEND_DSH_TEAMS_SPEC.md` §1.2–1.3/§2，
  以及 `hermes_cli/web_routers/harnesses.py`、`dsh_harness.py`、`tui_gateway/harness_runner.py`、`web_routers/coding_agents.py`。

## 2. 改动文件与 marker 清单

改动文件 6 个（4 个既有文件被字符串补丁 + 1 个新建 + 1 个 CSS 追加）：

| 文件 | 补丁 | marker | 命中 |
| --- | --- | --- | --- |
| `index.html` | 挂载 CSS + 叠加层模块 | `__HERMES_HARNESS_WORKBENCH_HTML_V1__` | 1 |
| `assets/index-DraJ3QhY.js` | 暴露 `__HERMES_API__`（headers/getApiUrl） | `__HERMES_HARNESS_API_V1__` | 1 |
| `assets/app-CpcDdvN8.js` | `session.create` 带草稿 harness + 暴露 gateway + 失败回退 | `__HERMES_HARNESS_SESSION_CREATE_V1__` | 1 |
| `assets/app-CpcDdvN8.js` | 暴露当前激活会话 id | `__HERMES_HARNESS_ACTIVE_SESSION_V1__` | 1 |
| `assets/app-CpcDdvN8.js` | `model.options` 随 harness 动态变化（带回退） | `__HERMES_HARNESS_MODEL_OPTIONS_V1__` | 1 |
| `assets/index-BCftALuP.js` | Teams 执行器短名 / 列出全部 CLI 执行器 / 清空模型字段 / 挂载点 / `__hwTeamCliExtra` | `__HERMES_TEAM_CLI_SHORT_V1__`、`__HERMES_TEAM_CLI_OPTIONS_V1__`、`__HERMES_TEAM_CLI_DELTA_V1__`、`__HERMES_TEAM_CLI_MOUNT_V1__`、`__HERMES_TEAM_CLI_EXTRA_V1__` | 各 1 |
| `assets/harness-workbench.css` | 追加徽标 / 设置入口 / Teams 控件样式 | `__HERMES_HARNESS_WORKBENCH_EXTRA_V1__` | 1 |
| `assets/harness-workbench.js`（新建） | 叠加层模块 | `__HERMES_HARNESS_WORKBENCH_V1__` | 1 |

anchor 全文与作用见 `scripts/frontend/README.md`。

## 3. 需求逐条对应

1. **harness 按钮**：叠加层在模型选择器按钮后插入 `.hw-harness-btn`（首页新对话 + 会话页共用同一 composer）。
   草稿态可切换（`config.set harness/harness_slot/harness_profile`；无会话时写 `__HERMES_HARNESS_DRAFT__` 供 `session.create` 使用）；
   会话锁定后按钮 `data-locked="true"`、面板只读并提示「已锁定，不可中途切换」。
2. **模型列表随 harness 变化**：app chunk 的 `model.options` 在所选 harness ≠ hermes 时改走 `GET /api/harnesses/models?harness=&refresh=false`（dsh 再带 `&slot=`）；
   schema 不符/请求失败自动回退原生；弹出面板内另有同源模型下拉。
3. **DSH**：单一入口 + 槽位下拉（版本）/ Profile 下拉，显示各槽位安装状态；`POST /api/harnesses/install {harnessId:"dsh",version,slotId}` + `GET /api/harnesses/install/{jobId}` 1.5s 轮询、日志与失败提示。
4. **全会话同时显示**：会话列表**不做任何过滤**；按 `/api/sessions` 的 `harness`（回退 `model_config`）追加只读徽标，dsh 带槽位/Profile；`pointer-events:none`，**不提供切换已有会话 harness 的入口**。
5. **设置页**：保留原视觉变量体系（全部用 `--h-*`）；`/models` 左右分栏与 `/skills` 密度重做由既有 `harness-workbench.css` 生效（本次把它挂进 index.html）；
   新增 Harness 配置中心（master-detail）：`GET/PUT /api/harnesses/config`，**密钥类字段（key/token/secret/password/credential）一律不显示**，只显示「已配置/未配置」；`syncNative` 为显式勾选（默认关）。
6. **Teams**：执行器下拉列出全部 CLI 执行器（codex / claude-code / cc-haha / antigravity / dsh / 预留 minimax-code），数据来自 `/api/coding-agents`，后端未返回的补为「未安装/不可选」；
   CLI 成员可選模型 / 供应商 / DSH 槽位 / Profile，写入 `cliModel` / `cliProvider` / `harnessSlot` / `harnessProfile`。
7. **首次引导**：`/api/harnesses` 的 `firstRunPending` → 引导模态框（状态 + 一键安装 + 登录/申诉指引）→「知道了」调 `POST /api/harnesses/onboarding/dismiss`。
8. **异常态**：未安装 / 未登录 / 登录过期 / **账号被封禁（403·TOS）** 分别有明确状态、安装命令、登录命令与申诉指引；接口失败只在面板内提示，**不白屏、不卡死**（所有回调 try/catch，轮询失败不抛）。

## 4. 验证方式与结果

环境：`unpacked/runtime/python/python.exe`，`node v26.13.1`。

1. **anchor 唯一性**：从原始基线副本重放（`HERMES_UI_DIR=scratch/frontend-base/replay-test`），
   11 个 anchor 全部打印「命中 1 次」，无中止。
2. **node --check**（真实 UI 槽，4 个改动 chunk 全部通过）：
   ```
   OK   app-CpcDdvN8.js
   OK   index-DraJ3QhY.js
   OK   index-BCftALuP.js
   OK   harness-workbench.js
   ```
3. **幂等**：真实槽第二次执行 → `改动文件数: 0  写入次数: 0`；重放副本第二次执行同样 0 改动。
4. **可重放一致性**：`diff -rq unpacked/installer/hermes-ui scratch/frontend-base/replay-test` → **无差异**（脚本从基线产出的结果与真实槽逐字节一致）。
5. **改动范围**：`diff -rq scratch/frontend-base/hermes-ui-orig unpacked/installer/hermes-ui` → 仅 6 个预期文件。
6. **禁令检查**：新增/改动代码中 `ResizeObserver|MutationObserver` 出现次数与基线一致（app 0 / teams 1 / entry 2，均为既有代码）；
   叠加层内仅文件头注释提及（0 处实际使用）。

## 5. 需要后端在线才能验证的点（本次**未**验证）

* `/api/harnesses`（含 `firstRunPending`、`slots`、`loginState`）与 `/api/harnesses/models` 的真实返回；
* `model.options` 覆盖后是否能通过 app 内 zod schema（`Ql`）——不通过会自动回退，表现为「模型列表未随 harness 变化」；
* `/api/harnesses/config` GET/PUT 字段白名单与 `syncNative` 行为；
* DSH 安装任务（`POST /api/harnesses/install` + 轮询）端到端；
* 会话锁定：`config.set harness` 在草稿态成功、首轮后返回 `4009`；
* Teams 成员 `cliModel/cliProvider/harnessSlot/harnessProfile` 是否被后端 `teams/validation.py` + `workers/gateway.py` 接收（handover §3.2 列为待收尾）；
* `/api/coding-agents` 是否已含 `cc-haha` / `dsh`（未含时前端补齐但标为未安装）。

**未做冒烟**：未用 bundled runtime 起隔离后端（`HERMES_HOME` 临时目录）做运行时冒烟；本轮全部为静态验证，
没有任何「已在线跑通」的结论。

## 6. 已知限制 / 风险

1. 叠加层用 DOM 启发式定位模型选择器（`button[aria-haspopup="dialog"]` + 文本以「模型」开头 + 含 `<small>`）。上游 UI 改版后需同步 `findModelButton()`。
2. 会话锁定态依赖 `__HERMES_ACTIVE_SESSION_ID__`（activate 回调）与 `/api/sessions/{id}` 的 `harness_locked` / `message_count`；
   若「新建对话」未清空激活会话 id，按钮可能显示上一会话的锁定态（只影响显示，不影响草稿创建参数）。
3. 徽标是 React 之外的追加节点，宿主重排可能丢失，下一轮 tick（≤700ms）自愈。
4. `session.create` 只带 `harness`（slot/profile 走 `config.set`）；后端若拒绝（例如此前白名单无 `dsh`），补丁会自动回退为原始创建，
   错误写入 `globalThis.__HERMES_HARNESS_DRAFT_ERROR__`（前端未弹窗，仅记录）——需后端 A 包收尾后再验。
5. 模型选择器覆盖只在所选 harness ≠ hermes 时生效；hermes 会话行为 100% 走原路径。
6. 设置页的「布局重做」= 挂载既有 CSS（作用于现有 CSS Module 类名 `_providerPresetLayout_*` / `_page_1fpz2_*`），
   未改写 settings/models/skills 的 React 结构；Harness 配置以模态框形式提供，入口注入到设置页导航（找不到导航时退化为右下角悬浮按钮）。
7. 未改品牌名（NexusCore 改名属 D 包）。
