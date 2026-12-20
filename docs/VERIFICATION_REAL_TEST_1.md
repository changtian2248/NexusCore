# 真实模型端到端验收记录（2026-12-18，D-037，codex + GPT6Luna）

## 1. 环境与范围

- 账号：用户 ChatGPT Plus（`codex` 登录态在 `~/.codex`；适配器只 stat `auth.json` 存在且非空，不读内容）。执行器：`codex`（`@openai/codex@0.177.4` 全局 npm 包，`codex app-server` JSON-RPC；用户 `~/.codex/config.toml` 默认 `model="gpt-6-luna"`、`model_reasoning_effort="max"` 未改动）。
- 模型/档位：两支团队全部使用 `model: "gpt-6-luna"`、`effort: "max"`。
- 权限：工作流团队 `workspace-write`（共享工作目录）；代码审查团队 `read-only`（工作目录=仓库根，只读）。
- 隔离：全部运行在 `.dispatch/real-test/` 临时数据目录 + 随机端口；`~/.nexuscore` 未创建；未改写受保护路径/配置（codex 进程自身按正常使用写它自己的 `~/.codex` 会话记录）。
- 真实消耗（codex `thread/tokenUsage/updated` 的 `last` 累计到 attempt usage）：
  - 工作流团队 4 轮：**331,515 tokens**（input 328,392 / output 3,123 / cache_read 322,669 / reasoning 2,267）。
  - 代码审查团队 2 轮：**392,215 tokens**（input 364,106 / output 28,109 / cache_read 345,452 / reasoning 23,004）。
  - 合计约 723,730 tokens（均用户 ChatGPT Plus 额度）。

## 2. 运行前经真实探测发现并修复的阻塞缺陷（M3-BE-07/08/09）

主控先用真实 codex 做最小探测（原始 JSON-RPC + 适配器），发现并修复以下问题（主控逐单独立复跑验收）：

| 工单 | 问题 | 修复 | 独立验收 |
|---|---|---|---|
| M3-BE-07 | ① 主循环把 channel 单次 30s 等待超时当成轮次结束 `break`，随后 `exitCode(null) !== 0` 误报「退出码 null」（真实 codex 因传输回退静默 >100s 必触发）；② `turn/start` 传旧字段 `model_reasoning_effort`（v2 schema 字段是 `effort`，被忽略）；③ 权限默认导致 `sandbox: readOnly` + `on-request`，适配器又一律拒绝审批，无法写文件/跑命令 | 静默超时后若子进程存活继续等待；仅真正 `exited` 判退出失败；改传 `effort`；权限映射 `read-only / workspace-write / danger-full-access`（默认 `workspace-write` + `approvalPolicy:"never"`，`thread/start` 与 `thread/resume` 都带）；新增测试钩子 `rpcTimeoutMs` | contracts 15；server **381/381** 两遍；typecheck/build 0 |
| M3-BE-08 | `TeamWorker` 在依赖任务 `succeeded` 后**从未调用 `computeUnblocked()`**，依赖任务永远 `blocked`，任务链卡死（规格 §2 明确要求自动解锁） | `moveTask(succeeded)` 后调用 `unblockDependents`（`computeUnblocked` → blocked→ready + `task.status` 事件）；补 3 条测试（解锁链/失败不解锁/recover 路径） | contracts 15；server **384/384** 两遍；typecheck/build 0 |
| M3-BE-09 | 真实 codex 对同一 `agentMessage` 同时推送 delta 与 `item/completed` 全文，适配器两者都产出 → 文本在会话事件/`result_text` 中整段重复（探测中 `pong` 出现两次） | 按 `itemId` 记录已流式 item，`item/completed` 命中则跳过（文本与 reasoning 对称去重）；补测试 | contracts 15；server **388/388** 两遍；typecheck/build 0 |

修复后主控再次适配器真实探测：`pong` 轮次 117.5s 完成（跨过 30s 静默窗口），`harness.session`/文本/usage 正常，无审批告警。

## 3. Todo Studio 真实团队工作流测试（主测试）

- 驱动：`.dispatch/real-test/team-real.mjs`（临时产物，不入库）；`createApp(env, undefined, { teams: { worker: { noOutputTimeoutMs: 1_200_000, maxAttemptMs: 5_400_000, backoffBaseMs: 5000, intervalMs: 500 } } })`（当时先注入大超时完成验证，之后按实测另单 M3-BE-14 调大默认值）。
- 团队：`GPT6Luna 真测团队`（team id `3993af63-123e-4b80-a222-605c384d0658`）：lead `架构师` + member `开发工程师` + member `测试工程师`，三个成员会话 `workspace_path` 指向同一共享工作目录。
- 任务链（`depends_on` 串联 T1→T2→T3→T4）与结果：

| 任务 | 负责人 | 状态 | 尝试 | 耗时（起→止） | 该轮 usage total | 产出 |
|---|---|---|---|---|---:|---|
| T1 需求与架构设计 | 架构师 | succeeded | 1 | 10:06:54 → 10:13:43（约 409s） | 41,280 | `docs/DESIGN.md`（16,027 B） |
| T2 实现 Todo Studio 完整软件 | 开发工程师 | succeeded | 1 | 10:13:43 → 10:29:20（约 937s） | 101,144 | 实现文件 + 21 条单测 |
| T3 独立验收测试 | 测试工程师 | succeeded | 1 | 10:29:20 → 10:36:25（约 425s） | 72,826 | `test/acceptance.test.js`（11 条）+ `docs/TEST_REPORT.md`（QA_PASS，未发现缺陷） |
| T4 审阅与最终交付 | 架构师（**thread/resume 复用 T1 会话**） | succeeded | 1 | 10:36:25 → 10:47:54（约 689s） | 116,265 | 修复 4 项风险 + `docs/FINAL_REVIEW.md` |

- 关键事件计数：`team.created` 1、`member.created` 3、`task.created` 4、`attempt.created` 4、`task.status` 11（含 3 次 `blocked→ready` 自动解锁 + 4 次 `ready→running` + 4 次 `running→succeeded`）、`attempt.status` 8、`member.status` 8。4 个 attempt 全部一次成功，无重试/超时。
- 总耗时：**2469.9s（约 41 分 10 秒）**。
- 交付物（12 个文件，位于 `.dispatch/real-test/run-1797588406170/app/`）：`package.json`(166 B)、`server.js`(4,730 B)、`index.html`(6,017 B)、`styles.css`(13,248 B)、`README.md`(1,944 B)、`src/app.js`(16,816 B)、`src/todoStore.js`(8,226 B)、`test/todoStore.test.js`(8,767 B)、`test/acceptance.test.js`(12,913 B)、`docs/DESIGN.md`(16,027 B)、`docs/TEST_REPORT.md`(2,220 B)、`docs/FINAL_REVIEW.md`(6,974 B)。
- **主控独立复核（不采信执行器自述）**：
  - `node --test`（工作目录内）：exit 0，`tests 32 / pass 32 / fail 0`；
  - `node --check` 全部 JS：5/5 通过；
  - 静态服务器黑盒（独立端口 45231 启动 `node server.js`）：`/` 200 `text/html`、`/styles.css` 200 `text/css`、`/src/app.js` 200 `text/javascript`、`/src/todoStore.js` 200 `text/javascript`、`/package.json` 200 `application/json`；
  - 暂停态发私信（不起模型轮次）：`POST /messages` 201，1 条 delivery `pending`，信箱文件 `00000001-2be9f994-….json` 存在且 `body` 正确；
  - 归档：`team.status="archived"`，3 名成员全部 `stopped`。
- 结论：真实模型团队工作流（建团队→依赖任务链→自动解锁调度→各自真实执行→独立验收→审阅修复→信箱/归档）全链通过；产出软件可运行、可复核。

## 4. 并行只读代码审查团队

- 团队：`NexusCore 代码审查团队`（`review-1797588620511`）：后端/安全审查员 + 前端/交互审查员，2 个任务（`R1`/`R2`）各 1 次尝试成功，耗时 825.6s；审查期间仓库源码/文档零修改，主控核对无新增/改动文件。
- 结果：共 15 条缺陷（高 3 / 中 9 / 低 3），主控逐条对照源码确认全部属实；明细与定位见 `docs/CODE_REVIEW_2026-12-18.md`。
- 修复单：M3-BE-10（worker 并发/暂停）、M3-BE-11（备份恢复安全与预校验）、M3-BE-12（runtime 并发轮次 + 团队创建并发锁/失败清理）、M3-BE-13（codex POSIX 进程组终止）、M3-FE-04（WS 心跳超时重连 + 团队列表刷新竞态 + REST 超时）、M3-FE-05（团队事件分页回补 + 收件箱请求竞态）、M3-FE-06（Composer 草稿 + 尝试加载重试）。
- 另由主控真实运行数据发现的运维参数问题：M3-BE-14（worker 默认 `noOutputTimeoutMs` 120s→600s、`maxAttemptMs` 1800s→3600s；真实轮次实测最大静默 229.8s、127.1s，默认 120s 会误杀）。

## 5. 修复验收汇总（主控逐单独立复跑）

- M3-BE-10（worker 并发/暂停）：contracts 15；server **391/391** 两遍；typecheck/build 0。
- M3-BE-11（备份恢复安全/预校验）：contracts 15；server **393/393** 两遍；typecheck/build 0。
- M3-BE-12（runtime 并发轮次 + 团队创建并发/清理）：contracts 15；server **396/396** 两遍；typecheck/build 0。
- M3-BE-13（codex POSIX 进程组终止）：contracts 15；server **398/398** 两遍；typecheck/build 0。
- M3-BE-14（worker 默认超时 600s/3600s）：contracts 15；server **398/398** 两遍；typecheck/build 0。
- M3-FE-04（WS 心跳看门狗 + 团队列表刷新竞态 + REST 超时）：renderer typecheck/build 0；renderer test **96/96**（11 文件）。
- M3-FE-05（团队事件循环分页合并 + 收件箱请求代次）：renderer typecheck/build 0；renderer test **103/103**（12 文件）。
- M3-FE-06（Composer 草稿条件清空 + 尝试失败可重试）：renderer typecheck/build 0；renderer test **103/103**（12 文件）。
- **全仓聚合回归**：`pnpm -r test` exit 0 → **516 条全过**（contracts 15 + server 398 + renderer 103），fail 0；`server typecheck` / `renderer typecheck` / `server build` / `renderer build` 均 exit 0。
- **真实浏览器交互回归**：`interact-teams.mjs` **PASS 40 / FAIL 0**（exit 0）；`interact.mjs`（会话工作台）**PASS 62 / FAIL 0**（exit 0）；两套脚本均通过清理守卫（`~/.nexuscore` 未创建、临时目录/5173/后端/CDP 端口释放）。

## 6. 未验证与已知限制

- **传输回退耗时**：当前网络下 codex 0.177.4 每次新起 app-server 会先尝试 WebSocket 约 5 次超时（约 15s/次），随后 `warning: Falling back from WebSockets to HTTPS`，约 **114s 无输出**后才开始模型响应；团队每轮新建进程，故每轮都付一次（本次 4 轮合计约 8 分钟）。属 codex 内部传输行为，未修改用户 `~/.codex/config.toml` 未绕过。
- **长静默**：真实 max effort 单轮中适配器事件最大间隔实测 229.8s（T2）/127.1s（T4），依赖 M3-BE-14 调大默认超时；若未来更长静默可经 `createApp(..., { teams: { worker: { noOutputTimeoutMs, maxAttemptMs } } })` 覆盖（尚无 UI/环境变量入口）。
- **消息驱动自动回复**：真实工作流测试只走了任务链 + 暂停态发信验证信箱落盘；真实模型上的「私信/广播 → 成员轮次 → 自动回复」未做真测（由 mock 测试与代码审查覆盖）。
- **取消/中断真进程**：真实运行未触发取消；适配器 `cancel`（`turn/interrupt` + Windows `taskkill /PID /T /F` / POSIX 进程组）本轮仅由单元测试（注入 spawn/kill 钩子）验证。
- **模型/档位目录**：codex 适配器 `capabilities.efforts` 仍为静态 `["low","medium","high"]`，`models: false`；本次通过 API 显式传 `model:"gpt-6-luna"`、`effort:"max"` 成功，M5 模型目录待接入。
- **其它真实 harness**：`claude-code` / `dsh` / `mcode` / `antigravity` / `cc-haha` / `hermes` 仍未做真实模型测试（按 D-037 统一用 ChatGPT Plus/codex 验收）。
- **备份测试偶发超时**：M3-BE-13 首遍 `server test` 曾出现 2 条 `backup-service` 用例「任务超时: running」（8s 等待），随后两遍及主控复跑均全绿；疑为环境瞬时负载，未定位，留作观察项。
