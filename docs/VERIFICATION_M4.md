# M4 验证记录（跨 harness 成员 + 能力画像派单 + 预算预留 + 并发写入隔离）

> 日期：2026-12-18 夜 — 2026-12-19 上午 · 主控（MCode 根会话）独立复核
> 状态：**M4 工程闭环 ✅ + 真实跨 harness 端到端真测 ✅**（D-038：`codex` + `cc-haha` 两个真实成员协同完成同一 Git 项目任务，画像/策略驱动派单、worktree 隔离自动合并、预算预留/结算与 usage 记账、独立 `node --test` 复核全部通过）。全部后端与前端实现由**小浣熊 ACP · MiniMax M4**完成、主控逐单审阅并独立复跑；真实测试驱动与复核由主控执行。
> 规格：`docs/M4_SPEC.md` v1.0；契约：`packages/contracts/src/{profile,dispatch,budget,isolation}.ts` + `docs/contracts/API_v1.md`「v1 追加：M4」；产品取舍：D-038。

## 1. 工单与交付总览（后端）

| 工单 | 内容 | 主控复跑后测试数 | 报告 |
|---|---|---|---|
| M4-BE-01a | 契约追加：`profile.ts`/`dispatch.ts`/`budget.ts`/`isolation.ts` 四模块 schema、`errors.ts` +4 area/10 错误码、`team.ts` 事件 18→27 与任务可选字段、`m4-schema.test.ts` +13 | contracts **28/28**（15→28；交付首跑因既有冻结断言 `TEAM_EVENT_TYPES.length === 18` 与新增 9 事件冲突有 1 条失败，由 01b 更新断言 18→27 后全绿） | `docs/reports/M4-BE-01a.md` |
| M4-BE-01b / 01b-R / 01b-R2 | `db.ts` 迁移 **v4**：新表 `capability_profiles`、`team_policies`、`team_budgets`、`team_member_budgets`、`budget_reservations`、`task_isolations`；`team_tasks` 加 `auto_dispatch`/`dispatch_json`，`team_attempts` 加 `isolation_id`/`reservation_id`；Row 接口与 Store CRUD（含 `sumBudgetReservations`、`deleteSession`）；`m4-store.test.ts`；修正既有冻结断言（迁移版本 `[1,2,3,4]`、预算汇总期望等） | server **406/406** ×2 | `docs/reports/M4-BE-01b.md`、`01b-R.md`、`01b-R2.md` |
| M4-BE-02 | `profiles/{seed,service}.ts`：ProfileService（ensureSeeds/ensureProfile/list/create/get/patch/reset/computeObservedForRow/aggregateObserved），种子 dsh/cc-haha/hermes/mcode + 中性默认；端点 GET/POST `/api/v1/profiles`、PATCH `/:id`、POST `/:id/reset`；`m4-profiles.test.ts` 8 条 | server **414/414** | `docs/reports/M4-BE-02.md` |
| M4-BE-03a | `dispatch/{engine,service}.ts`：weightsFor/scoreProfile/compareDispatchCandidates/estimateReserve；DispatchService.recommend/getPolicy/patchPolicy/recordForDecision（预算上下文）；端点 `POST /api/v1/dispatch/recommend`、`GET/PATCH /api/v1/teams/:id/policy`；`m4-dispatch.test.ts` 10 条 | server **424/424** | `docs/reports/M4-BE-03a.md` |
| M4-BE-03b | DispatchService.assignTask/reassignTask（reassign auto 不传 task_id 防自锁；blocked 去重忽略 decided_at）；`teams/service.ts` 任务视图/创建继承/更新 `auto_dispatch`；`worker.ts` 自动派单步骤与重试 prompt 说明；端点 `POST /api/v1/teams/:id/tasks/:tid/reassign`；`m4-dispatch-worker.test.ts` 6 条 | server **430/430** | `docs/reports/M4-BE-03b.md` |
| M4-BE-04 | `budget/service.ts`：BudgetService（getStatus/patch/listReservations/estimateForMember/reserveForAttempt/settleReservation/releaseReservation/recordMessageUsage/recoverAll + `usageTotalTokens`）；默认 4 亿/80%/1000 万；`hard_cap_tokens:null` 取消上限；事务内原子预留；worker 先预留再建 attempt、超限写 blocker + `team.budget(hard_limit)` + 暂停团队、失败/取消释放、终态结算；端点 GET/PATCH `/api/v1/teams/:id/budget`、GET `/budget/reservations`；`m4-budget.test.ts` 10 条 | server **440/440** | `docs/reports/M4-BE-04.md` |
| M4-BE-05 | `isolation/service.ts`：IsolationService（prepare/finalize/mergeIsolation/rollbackIsolation/listIsolations/recoverAll）；`auto` = 工作区是 git 根 → worktree，否则 copy；copy 超 20000 文件或 512MB 回退 write-lock；`writable_scope:[]` → shared；write-lock 互斥；checkpoint + merge/冲突/回滚；git 一律 `spawnSync` 参数数组不经 shell；worker `finalizeTurn` 异步化、冲突转 review；`app.ts` 恢复顺序 `runtime→install→worker→await isolation.recoverAll→budget.recoverAll`；端点 GET `.../isolations`、POST `.../merge`、`.../rollback`；`m4-isolation.test.ts` 9 条 | server **449/449** ×2 | `docs/reports/M4-BE-05.md` |
| M4-BE-05-R | **回归修复（主控浏览器回归发现）**：无 `workspace_path` 的 M3/UI 团队在 `prepare()` 回退 `shared`（不读策略、不跑 git、不切会话工作区；插入 `mode:"shared"`、`main_workspace:""` 记录并 emit `isolation.created`）；新增测试 10（prepare→finalize merged/discarded/已 merged 再 merge 409）与 11（worker 端到端 mock） | server **451/451** ×2 | `docs/reports/M4-BE-05-R.md` |
| M4-BE-06 | 文档追加：`docs/contracts/API_v1.md`「v1 追加：M4」节（兼容说明、10 错误码、14 端点、字段/默认值/语义、3 示例）、`README.md` M4 章节；未改代码 | contracts 28、server 449 保持 | `docs/reports/M4-BE-06.md` |
| M4-BE-07 | **真测修复**：`cc-haha.ts` 注入一次性 `--settings`（`providerEnvOwner:"grok-official"` + 环境变量，仅引用 `grok-oauth.json` 路径、**不含任何密钥值**；`grokProxyUrl` 取 options → `NEXUSCORE_CC_HAHA_GROK_PROXY_URL` → `CC_HAHA_GROK_OFFICIAL_PROXY_URL` → `http://127.0.0.1:7899`）；文件写 `<dataDir>/tmp/cc-haha-<uuid>.settings.json`，结束/取消/spawn 失败均删除；测试更新 1 条 + 新增 2 条 | server **453/453** ×2 | `docs/reports/M4-BE-07.md` |
| M4-BE-08 | **真测记账修复**：`cc-haha.ts` usage 归一化——显式 `total_tokens` 优先，否则对 `input/output/cache_read/cache_write` 非空且 ≥0 分量求和，全缺保持 `null`；测试更新夹具期望 23 + 新增 2 条 | server **455/455** ×2 | `docs/reports/M4-BE-08.md` |
| M4-BE-09 | **接线修复**：`defaultAdapters(dataDir)` 中 `new CcHahaAdapter()` 漏传 `dataDir` → 改为 `new CcHahaAdapter({ dataDir: dir })`（避免临时 settings 回落到 `~/.nexuscore`）；新增 1 条默认注册表 dataDir 断言测试 | server **456/456** ×2 | `docs/reports/M4-BE-09.md` |

### 1.1 前端工单（M4 团队工作区扩展）

| 工单 | 内容 | 主控复跑后结果 | 报告 |
|---|---|---|---|
| M4-FE-01 | `lib/api.ts` 追加 14 个 M4 方法（含解析器）；新增 `lib/m4Logic.ts`（sortProfiles/formatTokenCount/budgetRatios/budgetTone/pickLatestIsolation/summarizeDecisionExclusions）；新增 `m4Api.test.ts` 20 条 + `m4Logic.test.ts` 6 条 | renderer **129/129**（14 文件；基线 103 + 26） | `docs/reports/M4-FE-01.md` |
| M4-FE-02a | 新增 `components/team/TeamDispatchPanel.tsx`、`TeamProfilesPanel.tsx`；`TeamWorkspace.tsx` 追加 `dispatch`/`profiles` 标签（原 4 标签与 testid 不变）；i18n `team.m4.*`、`.m4-*` 样式 | renderer **129/129** | `docs/reports/M4-FE-02a.md` |
| M4-FE-02b | 新增 `TeamBudgetPanel.tsx`；`TeamTasksPanel.tsx` 扩展（自动派单创建勾选、徽标/派单/blockers/产物、重派、隔离懒加载/刷新/合并/回滚）；`TeamWorkspace.tsx` 追加 `budget` 标签；测试/i18n/样式 | renderer **129/129** | `docs/reports/M4-FE-02b.md` |
| M4-FE-03R / R-fix | 新增独立浏览器脚本 `apps/desktop/renderer/scripts/interact-m4.mjs`（CDP 驱动无头浏览器 + 真实后端 + Vite + mock 预设数据 + 临时 git 工作区，零新依赖，不 import 其它脚本）。主控首跑 **PASS 51 / FAIL 1**：自动派单任务被派给乙而非脚本硬期望的甲（甲正 running 被规则 `member_unavailable` 排除——产品行为正确）→ `M4-FE-03R-fix` 增加前置等待（「待派单任务」成功且甲回到 idle）与失败快照诊断 → 主控复跑 **PASS 53 / FAIL 0** | 浏览器交互 **53/53**；exit 0 | `docs/reports/M4-FE-03R.md`、`M4-FE-03R-fix.md` |

## 2. 主控最终复核（2026-12-19 上午，最终代码版本）

| 项 | 结果 | 证据（`.dispatch/verify/`） |
|---|---|---|
| `pnpm -r test`（全仓一次汇总） | **613 条全过，fail 0**：contracts **28/28** + server **456/456** + renderer **129/129**（14 文件），exit 0 | `M4-FINAL-all-tests.txt`（BE-09 后复跑） |
| `pnpm --filter @nexuscore/server test` | **456 / 456，fail 0**，连续两遍 | `M4-BE-09-test1.txt`、`M4-BE-09-test2.txt` |
| `pnpm --filter @nexuscore/server typecheck` / `build` | exit 0 | `M4-BE-09-typecheck.txt`、`M4-FINAL-server-build.txt` |
| `contracts test` | **28 / 28** | `M4-BE-09-contracts.txt` |
| `pnpm --filter @nexuscore/renderer typecheck` / `test` / `build` | exit 0；**14 文件 / 129 条全过**；构建成功 | `M4-FINAL-renderer-typecheck.txt`、`M4-FINAL-all-tests.txt`、`M4-FINAL-renderer-build.txt` |
| 浏览器回归 `interact-teams.mjs` | **PASS 40 / FAIL 0**（exit 0；BE-05-R 修复后） | `M4-regress-teams.txt` |
| 浏览器回归 `interact.mjs` | **PASS 62 / FAIL 0**（exit 0） | `M4-regress-base.txt` |
| 浏览器回归 `interact-m4.mjs` | 首跑 **PASS 51 / FAIL 1** → FE-03R-fix → 复跑 **PASS 53 / FAIL 0**（exit 0） | `M4-regress-m4-run1.txt`、`M4-regress-m4-run2.txt` |
| 真实端到端测试（D-038） | **`RESULT ok=true exit=0`，120.9s**（最终运行 `m4-run-1797644659124`） | 见 §3 |
| 受保护路径 | 其它受保护路径（`~/.codex`、`~/.claude` 等）未被写入或改动。`~/.nexuscore` 曾因 BE-09 缺陷于 09:25:31 被真测间接创建（只有空的 `tmp/`，无文件）；修复后不再写入。主控尝试用系统回收站删除该工作区外目标被拒绝，按安全红线**未绕过**（未改用其它删除方式）：**该空目录仍存在**，建议用户手动删除 | 见 §4 缺陷 5、§7 |
| 清理 | 每单验收后清理 `.box-agent*`；真实运行无泄漏的 `*.settings.json`；无遗留子进程；`~/.claude` / `~/.codex` 未改动 | — |

## 3. 真实端到端测试记录（D-038：`codex` + `cc-haha`）

驱动：`.dispatch/real-test/m4-real.mjs`（主控编写；临时数据目录 + 临时 git 仓库；`createApp` 内置 worker；codex `gpt-6-luna`/`effort=max`/`workspace-write` 为架构师 lead，cc-haha `grok-4.7`/`effort=max`/`bypassPermissions` 为开发工程师 member）。共 4 次运行（含诊断修复）：

| 运行目录（`.dispatch/real-test/`） | 结果 | 说明 |
|---|---|---|
| `m4-run-1797642984391` | ❌ 16.6s | T1 正确派给 cc-haha（balanced 0.80），但 cc-haha 立即失败：`NXC-HARNESS-EXEC_FAILED: There's an issue with the selected model (grok-4.7)…`（本机激活供应商 `openai-official` 下不认该模型）→ 派 `M4-BE-07` |
| `m4-run-1797643530541` | ❌ 481.6s | `M4-BE-07` 后：**T1 cc-haha 首跑成功**（约 30s，写 `mathlib.mjs`/`mathlib.test.mjs`，worktree 合并）；T2 按 quality 派给 codex，两次尝试均 `workspace routing discovery timed out`（216s/次）。诊断：本机直连 `chatgpt.com` 25s 超时、本地代理 `127.0.0.1:7899` 1.3s 返回 200 → 环境网络问题，非代码缺陷；另发现 T1 结算按预留 10,000,000（cc-haha 无 `total_tokens`）→ 派 `M4-BE-08` |
| `m4-run-1797644150610` | ✅ 145.0s（带代理环境） | 全断言 true；确认 codex 经代理正常；预算 `used=10,029,969`（T1 保守预留 + T2 实际 29,969）→ 修 BE-08 后复验 |
| **`m4-run-1797644659124`** | **✅ 120.9s（最终）** | 见下；BE-07/08 已生效 |

最终运行细节（`m4-run-1797644659124`）：

- 团队 `f3440a84-…`（`M4 真实测试队`）：架构师 `codex/gpt-6-luna/max/workspace-write`；开发工程师 `cc-haha/grok-4.7/max/bypassPermissions`；两成员会话 `workspace_path` 指向临时 git 仓库。
- 画像：codex `{quality:5,speed:3,cost:2}` flagship；cc-haha `{quality:4,speed:4,cost:4}`。
- **T1「实现基础计算模块」**（`auto_dispatch=true`、无负责人）：balanced 推荐 **cc-haha**（得分 0.80，附带 `best_for` 命中等理由）；1 次尝试成功（40.0s）；usage（归一化后）total **125,147**；隔离 `worktree` 分支 `nexuscore/f3440a84/e07253d5-a1-e5cab0be` 提交 `02c81dca` 并自动合并。
- T1 进入 running 后驱动把团队策略切到 `quality`；**T2「独立审查并补充测试」**（`depends_on:[T1]`）解锁后由 quality 推荐 **codex**（得分 0.86）；1 次尝试成功（72.1s）；usage total **27,169**；隔离 `worktree` 分支 `nexuscore/f3440a84/84f51200-a1-17577918` 提交 `b6fa368f` 并自动合并。
- 预算：`hard_cap_tokens=400,000,000`；`used_tokens=152,316`（= 125,147 + 27,169）；`reserved_tokens=0`；`available_tokens=399,847,684`；2 条预留记录均 `settled`（各按未知用量预留 10,000,000 后按实际结算）。
- 主控独立复核：在合并后的工作区运行 `node --test mathlib.test.mjs` → exit 0，**tests 6 / pass 6 / fail 0**；`git log --graph` 显示两次 `nexuscore: merge …` 合并提交与两次任务提交；文件 `mathlib.mjs(473B)`、`mathlib.test.mjs(1130B)`、`README.md(570B)`；团队已 archive。
- 7 项主控断言：`t1StrategyBalanced`、`t1AssignedToCcHaha`、`t2StrategyQuality`、`t2AssignedToCodex`、`bothWorktreeMerged`、`budgetSettled`、`nodeTestPassed` **全部 true**。
- 环境说明（如实）：本次驱动进程显式设置 `HTTPS_PROXY/HTTP_PROXY/ALL_PROXY=http://127.0.0.1:7899` 与 `NO_PROXY=127.0.0.1,localhost`（因当前网络直连 `chatgpt.com` 超时）；未修改任何全局配置；cc-haha 经 `M4-BE-07` 的临时 `--settings` 走本机已配置的 Grok 官方 OAuth + 本地代理 7899。
- 产物：`.dispatch/real-test/m4-run-1797644659124/{run.log,result.json,events.json,attempts.json,isolations.json,budget.json,detail.json}` 与 `app/`。

## 4. 集成中发现并修复的缺陷

| # | 缺陷 | 发现 | 修复 | 复验 |
|---|---|---|---|---|
| 1 | 隔离层回归：无 `workspace_path` 的 M3/UI 团队任务停在 `ready` 不启动 | `interact-teams.mjs` 实跑 FAIL 1（任务超时未成功） | `M4-BE-05-R`：`prepare()` 无主工作区时回退 shared（M3 兼容），新增测试 10/11 | server 451/451；`interact-teams` 40/40 |
| 2 | `interact-m4.mjs` 时序假设错误：甲正 running 时新建自动派单任务被规则派给乙，脚本硬期望甲 | 主控首跑 51 PASS / 1 FAIL | `M4-FE-03R-fix`：前置等待「待派单任务成功且甲 idle」（20s）+ 自动派单失败快照诊断 | 主控复跑 53/53 |
| 3 | cc-haha 真测无法选中 `grok-4.7`（激活供应商非 grok-official） | 真测 #1 | `M4-BE-07`：临时 `--settings` 注入 `providerEnvOwner:"grok-official"` 环境（无密钥、用完即删），测试更新/新增 3 条 | 真测 T1 成功（3 次） |
| 4 | cc-haha usage 无 `total_tokens` → 预算按 1000 万预留保守结算，高估约 80 倍 | 真测 #2/#3 | `M4-BE-08`：显式 total 优先、否则分量求和；测试更新/新增 | 真测 `used=152,316` |
| 5 | `defaultAdapters(dataDir)` 漏传 `CcHahaAdapter` 的 `dataDir` → 真测时临时 settings 落到 `~/.nexuscore/tmp`（09:25:31 被创建，仅空 `tmp/`） | 主控收尾检查 `~/.nexuscore` 存在 | `M4-BE-09`：传 `dataDir: dir` + 注册表断言测试 | server 456/456；主控清理尝试被回收站工具拒绝（`workspace` 外目标），按红线未绕过，空目录保留并如实记录；修复后不再写入 |

环境/网络类（非代码缺陷）：真测 #2 的 codex `workspace routing discovery timed out` 由直连 `chatgpt.com` 超时导致，带本地代理环境即可通过（见 §3 环境说明）。

## 5. 交付面（M4）

- **契约**：`packages/contracts/src/{profile,dispatch,budget,isolation}.ts`（`profileComboKey`、`DEFAULT_DISPATCH_WEIGHTS`、`DEFAULT_TEAM_HARD_CAP_TOKENS=400_000_000`、`DEFAULT_UNKNOWN_RESERVE_TOKENS=10_000_000`、`DEFAULT_SOFT_RATIO=0.8`、`taskIsolationSchema` 等）；`TEAM_EVENT_TYPES` 18→27（新增 `dispatch.assigned`、`dispatch.blocked`、`dispatch.reassigned`、`team.budget`、`isolation.created`、`isolation.updated`、`isolation.merged`、`isolation.conflict`、`isolation.rolled_back`）；错误码新增 `NXC-PROFILE-*`/`NXC-DISPATCH-*`/`NXC-BUDGET-*`/`NXC-ISOLATION-*` 共 10 个；API/ADAPTER 版本号未变（仅向后兼容追加）。
- **数据**：迁移 **v4**：6 张新表 + `team_tasks.auto_dispatch/dispatch_json` + `team_attempts.isolation_id/reservation_id`。
- **后端服务**：`apps/server/src/profiles/{seed,service}.ts`、`dispatch/{engine,service}.ts`、`budget/service.ts`、`isolation/service.ts`；worker 自动派单/预算/隔离集成；`app.ts`（AppHandle 增 `profiles`/`dispatch`/`budget`/`isolation`，恢复顺序 `runtime→install→worker→isolation.recoverAll→budget.recoverAll`）；适配器 `cc-haha.ts`（grok-official 临时 settings、usage total 归一化）、`adapters/index.ts`（cc-haha dataDir）。
- **REST 端点（14 个，全部 `/api/` Bearer）**：`GET/POST /api/v1/profiles`、`PATCH /api/v1/profiles/:id`、`POST /api/v1/profiles/:id/reset`、`POST /api/v1/dispatch/recommend`、`GET/PATCH /api/v1/teams/:id/policy`、`POST /api/v1/teams/:id/tasks/:tid/reassign`、`GET/PATCH /api/v1/teams/:id/budget`、`GET /api/v1/teams/:id/budget/reservations`、`GET /api/v1/teams/:id/tasks/:tid/isolations`、`POST /api/v1/teams/:id/tasks/:tid/merge`、`POST /api/v1/teams/:id/tasks/:tid/rollback`。
- **前端**：`lib/api.ts`（14 方法）、`lib/m4Logic.ts`、`components/team/{TeamDispatchPanel,TeamProfilesPanel,TeamBudgetPanel,TeamTasksPanel,TeamWorkspace}.tsx`、`i18n/zh-CN.ts`、`styles/app.css`；测试 `lib/{m4Api,m4Logic}.test.ts`；浏览器脚本 `scripts/interact-m4.mjs`。
- **文档**：`docs/contracts/API_v1.md`「v1 追加：M4」（L502+）、`README.md` M4 章节、`docs/M4_SPEC.md`。

## 6. 负向场景与安全核对（均有自动化测试）

- 派单：无候选 / `manual` 无指定 / `excluded` / `member_unavailable` / `harness_not_ready` / `task_locked` / 预算不足 → 可行候选为空或排除项带 blocker；reassign 仅 ready/blocked/failed/review、member 与 auto 异或 400；跨团队 404；已中止状态 409。
- 预算：超硬上限不启动、任务保持 ready、写 blocker、`team.budget` 事件并暂停团队；`hard_cap_tokens:null` 取消上限；并发预留事务原子；取消/失败释放不计入已用；无 usage 按预留额保守结算；消息轮次按 usage 记账（按 turn_id 幂等）；`recoverAll` 清理残留 reserved。
- 隔离：worktree 准备/合并/冲突（冲突不半合并、任务转 review）/检查点回滚（合并后被改动时拒绝并返回冲突文件、相对路径越界拒绝）；非 Git 自动 copy + 冲突检测；copy 超限回退 write-lock；write-lock 互斥（第二任务静默等待）；只读 `writable_scope:[]` → shared；显式 worktree 非 Git 报错且不留记录；`recoverAll` 保守不自动合并未知结果；git 只经 `spawnSync` 参数数组、不经 shell、不使用 push/reset --hard/clean。
- 端点：全部走 `/api/` Bearer（无 token → 401）；ghost 团队/任务/隔离记录 404/409。
- 凭据/路径：cc-haha 临时 settings 只写普通字符串与 `grok-oauth.json` 路径，**不读取、不打印任何凭据值**，文件用完即删（含取消/同步 spawn 失败）；不修改 `~/.claude/cc-haha/providers.json` 与 `settings.json`；`~/.codex` 仅只读存在性判断。

## 7. 未验证 / 已知限制（如实）

- **实时并发写入未在真实模型上并行测试**：本次真实测试两任务以 `depends_on` 顺序执行（T1→T2）；两个真实成员同时写同一仓库的 worktree/copy 冲突与 write-lock 互斥仅由自动化测试（mock）覆盖。
- **未宣称「四个主力执行器全部支持」**：真实端到端仅 `codex` + `cc-haha`（D-038 授权范围）；`dsh`/`mcode`/`claude-code`/`hermes`/`antigravity` 仍只有 mock/夹具测试。ROADMAP M4 验收中「四个主力逐个 E2E」仍未满足，需后续在用户授权下逐个真测。
- **cc-haha 真测环境依赖**：依赖本机 Grok 官方 OAuth（`grok-oauth.json`）与本地代理 7899（`grokProxyUrl` 可用 options 或环境变量覆盖）；`--resume` 续聊拼写在真实续聊中尚未验证（本次均为新会话，未触发 resume）；临时 settings 形态固定为 grok-official（其它供应商/Profile 注入留待 M5 的配置页与模型目录）。
- **codex 网络环境**：当前网络直连 `chatgpt.com` 会超时（WS 重试 ~114s 后回落也可能使 workspace routing discovery 超时）；本次真测以进程级本地代理环境变量规避，产品层尚未内置代理设置/引导（M5 体验项）。
- **`recoverAll` 的 active 隔离恢复**没有专门自动化用例（依赖共享 `finalize()` 路径验证）。
- **回滚为文件级检查点**：不回退 git 提交/合并提交（设计如此）；worktree 分支保留不删除。
- **预算消息轮次**真实模型的 usage 记账仅本次任务型 attempt 验证；消息驱动轮次的 usage 记账由单测覆盖。
- **测试偶发单文件级失败**（历史见过 `backup-service` 8s 超时、`ws.test.js`、`hermes.test.js` 文件级失败）仍属观察项；本项目多轮两遍复跑均为全绿。
- **真实测试额度消耗**：D-038 授权下共 4 次真测运行（2 次失败重试 + 2 次成功）：T1 约 12.5 万 token/次（cc-haha），T2 约 2.7 万 token/次（codex），另加 1 次 cc-haha 最小形态探测（约 3 万 input token）。
- **`~/.nexuscore` 空目录残留**：M4-BE-09 修复前的真测期间（09:25:31–09:46），cc-haha 适配器因漏传 `dataDir` 的兜底路径创建了 `C:\Users\Administrator\.nexuscore\tmp`（`tmp/` 内无任何文件；临时 settings 文件本身在每次运行结束时已删除）。主控清理该目录时被系统回收站工具以「目标在 workspace 外」拒绝，按安全红线未绕过（未改用其它删除方式）。M4-BE-09 修复并复跑后适配器不再写入该路径（注册表测试断言 `dataDirOf() === <dataDir>`）；该空目录留待用户手动删除。

## 8. 下一步

1. **M4 已完成**（后端 + 前端 + 浏览器交互测试 53/53 + 真实跨 harness 端到端真测）。按路线图进入 **CT0**（CT 专项规格与技术验证：Mission 数据模型/权限与预算边界/适配器能力矩阵/契约追加/Runtime 独立后台服务，见 `docs/CT_DESIGN.md` v0.1 与 ROADMAP CT 表）。
2. 之后按 ROADMAP CT 插入节奏：CT1/CT2 → M5 → CT3/CT4/CT5 → M6（Win10/11 + Ubuntu 系安装包；Linux 构建需 WSL/Ubuntu 或 Linux 构建机）→ CT6。
3. 进入相应阶段前需向用户确认：CT2/CT3/CT5/CT6 对应的 CT §20 待确认项（O-010 等）；M5 前 O-002（额度窗口口径）/O-004（真实 harness 配置只读探测范围）；M6 前 O-006（安装器/自动更新）与代码签名策略。
