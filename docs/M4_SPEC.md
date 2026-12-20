# M4 设计规格：跨 harness 成员 + 能力画像 + 派单 + 预算 + 并发写入隔离

> 版本：v1.0（2026-12-18 夜，主控设计）
> 依据：`docs/TASK_BOOK_v2.md` §1.3 / §16 / §17 / §18 / §19 / §21-M4、`docs/ROADMAP.md` M4、`docs/TEAM_RUNTIME_SPEC.md` v1.0、`docs/PRODUCT_DECISIONS.md` D-015/D-031/D-037/D-038。
> 契约规则：`packages/contracts` 只做**向后兼容追加**（API_VERSION 仍 `"1.0.0"`、ADAPTER_PROTOCOL_VERSION 仍 `1`），旧视图字段语义不变；新增字段必须带默认值或在新接口中返回。
> 用户已定产品取舍（D-038）：默认派单策略 **均衡**；并行写入隔离 **Git worktree 优先**（非 Git 自动隔离副本或写锁）；团队默认预算硬上限 **4 亿 token/团队（400,000,000）**、软提醒 80%（320,000,000）、未知用量（无观测样本组合）按 **10,000,000 token/次**保守预留；M4 跨 harness 真测授权 **codex + cc-haha**。

## 1. 范围与拆单

M4 后端模块新增：`apps/server/src/profiles/`（能力画像）、`apps/server/src/dispatch/`（派单）、`apps/server/src/budget/`（预算）、`apps/server/src/isolation/`（并发写入隔离），以及 `teams/`、`worker.ts`、`routes.ts`、`app.ts`、`db.ts` 的增量接线。前端新增 M4 面板与交互。

拆单（均为小单，全新小浣熊会话；每单主控独立复跑验收，基线逐步累加）：
1. `M4-BE-01a` 契约：`profile.ts` / `dispatch.ts` / `budget.ts` / `isolation.ts` + `errors.ts` / `events.ts` / `team.ts`（视图追加）+ contracts 测试。
2. `M4-BE-01b` DB：迁移 v4 六张新表 + `team_tasks`/`team_attempts` 追加列 + `Store` CRUD + 测试。
3. `M4-BE-02` 能力画像服务 + 默认种子/重置 + 观测统计聚合 + REST 端点 + 测试。
4. `M4-BE-03` 派单服务（约束筛选 → 策略加权排序 → 推荐/排除理由）+ 端点 + `TeamWorker` 自动派单/任务重派/交接上下文 + 测试。
5. `M4-BE-04` 预算服务（策略/原子预留/结算/释放/软硬上限/暂停团队/追加预算）+ 端点 + worker 集成 + 测试。
6. `M4-BE-05` 写入隔离服务（worktree 优先 / copy / write-lock / 合并 / 冲突记录 / 检查点回滚）+ worker 集成 + 端点 + 测试。
7. `M4-BE-06` 路由/WS 广播/文档/主控只读冒烟 + 全量回归。
8. `M4-FE-01` 前端 lib（api/ws/纯函数/格式化）+ 单测；`M4-FE-02` UI（画像与策略、派单解释、预算、隔离/产物、重派/交接）+ 样式/i18n；`M4-FE-03` 真实浏览器交互脚本 `interact-m4.mjs`。

## 2. 数据模型（迁移 v4）

> 精确列类型以 `M4-BE-01b` 工单为准，这里给字段语义与约束。

- `capability_profiles`：`id PK`、`combo_key UNIQUE`（由 harness/slot/profile/provider/model/effort 归一化拼接）、`harness_id`、`harness_slot`、`harness_profile`、`provider`、`model`、`effort`、`label`、`subjective_json`（用户主观画像：`ratings {quality,speed,cost} 1..5`、`strengths[]`、`weaknesses[]`、`best_for[]`、`notes`、`flagship`）、`observed_json`（实测聚合，见 §3）、`source`（`seed|user|observed`）、`user_overridden`（0/1）、`created_at`、`updated_at`。
- `team_policies`（`team_id PK`）：`strategy`（默认 `balanced`）、`weights_json`（可空，自定义权重）、`default_auto_dispatch`（0/1，默认 0：保持 M3 行为——未指派任务不自动执行）、`isolation_mode`（`auto|worktree|copy|write-lock|shared`，默认 `auto`）、`auto_merge`（0/1，默认 1）、`updated_at`。
- `team_budgets`（`team_id PK`）：`hard_cap_tokens`（INTEGER，默认 `400000000`；可设为 NULL 表示不设硬上限）、`soft_cap_tokens`（可空，默认按 hard_cap 80% 计算）、`unknown_reserve_tokens`（默认 `10000000`）、`created_at`、`updated_at`。
- `team_member_budgets`（`member_id PK`）：`team_id`、`hard_cap_tokens`（可空，成员级硬上限）、`updated_at`。
- `budget_reservations`：`id PK`、`team_id`、`member_id`、`task_id`（可空）、`attempt_id`（可空）、`turn_id`（可空）、`reserved_tokens`、`settled_tokens`（可空）、`status`（`reserved|settled|released`）、`created_at`、`updated_at`。
- `task_isolations`：`id PK`、`team_id`、`task_id`、`attempt_id`（可空）、`member_id`、`mode`（`worktree|copy|write-lock|shared`）、`main_workspace`、`isolated_workspace`（可空）、`branch`（可空）、`base_ref`（可空）、`commit_sha`（可空）、`base_manifest_json`（copy 模式基准 sha256 清单，可空）、`status`（`prepared|active|merged|conflict|discarded|failed`）、`conflict_files_json`、`merge_error`（可空）、`created_at`、`updated_at`。
- `team_tasks` 追加列：`auto_dispatch INTEGER NOT NULL DEFAULT 0`、`dispatch_json TEXT`（最近一次派单决策/阻塞摘要）。
- `team_attempts` 追加列：`isolation_id TEXT`、`reservation_id TEXT`（可空）。

## 3. 能力画像（`profile.ts` + `profiles/`）

- **调度最小单位（combo）**：`harness_id + harness_slot + harness_profile + provider + model + effort`（可空字段归一化为 `null`）；`combo_key` 用稳定可读拼串（如 `harness=codex|slot=|profile=|provider=|model=gpt-6-luna|effort=max`）并唯一。
- **主观画像**（用户可编辑、与实测分开存）：
  - `ratings`：`quality`（1–5，越高越好）、`speed`（1–5，越高越快）、`cost`（1–5，越高越省 token/费用）。
  - `strengths[]` / `weaknesses[]` / `best_for[]`（各 ≤20 条、每条 ≤120 字）、`notes`（≤4000 字）、`flagship`（boolean，默认 false；「保留旗舰额度」策略下优先避开）。
  - `label`（展示名，≤80 字）。
- **默认种子**（来自 TASK_BOOK §1.3，harness 级默认，model/effort 为空的通用项；按 harness 匹配回退）：
  - `dsh`：quality 4、speed 2、cost 3；strengths「插件能力极强，几乎一切可自定义」；weaknesses「使用前要折腾；换内核版本需重调；插件与内核版本耦合」；best_for「高度定制/插件化工作流」；label「DSH」。
  - `cc-haha`：quality 5、speed 3、cost 2；strengths「质量极高，各模型表现都很好」；weaknesses「token 消耗很大」；best_for「质量优先、不敏感成本的核心任务」；label「cc-haha」。
  - `hermes`：quality 4、speed 3、cost 3；strengths「均衡，质量较好，token 中等」；weaknesses「都不突出；缺完整团队功能接入口」；best_for「通用任务、求稳场景」；label「Hermes」。
  - `mcode`：quality 3、speed 4、cost 5；strengths「很少 token 产出较高质量」；weaknesses「各家模型表现一般」；best_for「量大、预算敏感、容错高的任务」；label「MiniMax Code」。
  - 其它 harness（mock / claude-code / codex / antigravity）：默认中性 `quality 3 / speed 3 / cost 3`，`notes` 标注「未内置主观画像，可编辑」，`source="default"`（或 seed 中性）。
- **实测统计 `observed`**（程序聚合，用户不可直接改）：`sample_count`、`success_count`、`failure_count`、`avg_tokens`、`p90_tokens`、`avg_duration_ms`、`avg_tool_calls`、`retries`、`last_used_at`、`versions[]`、`updated_at`。数据来源：该团队/历史团队中同 combo 的已完成 `team_attempts`（成功/失败均计样本；`usage_json.total_tokens`、`started_at→ended_at`、失败重试次数）。样本不足时字段可为 `null` 并标 `sample_count=0`；不伪造。实现可即时查询聚合（`GET /profiles` 时计算）并缓存写入 `observed_json`。
- **REST 端点**（全部走现有 `/api/` Bearer）：
  - `GET /api/v1/profiles?harness_id=&include_observed=1` → `{ profiles: CapabilityProfile[] }`（含 seed + 历史观测到的 combo；无记录时按需提供默认种子视图，不写库直到被修改/被派单使用）。
  - `POST /api/v1/profiles`：显式创建/更新一个 combo 的主观画像（body：combo 字段 + `subjective` 必填），返回 `{ profile }`。
  - `PATCH /api/v1/profiles/:id`：修改 `label`/`ratings`（部分字段）/`strengths`/`weaknesses`/`best_for`/`notes`/`flagship`；置 `source="user"`、`user_overridden=1`。body `patchProfileBodySchema` `.strict().refine(非空)`。
  - `POST /api/v1/profiles/:id/reset`：恢复默认种子/中性默认（清空 user overridden 主观字段，保留 `observed`）；返回 `{ profile }`。
  - 错误：未知 id → 404 `NXC-PROFILE-NOT_FOUND`；非法字段 → 400 `NXC-VALIDATION-INVALID_REQUEST`。

## 4. 派单层（`dispatch.ts` + `dispatch/` + worker 集成）

- **策略**：`DISPATCH_STRATEGIES = ["balanced","quality","budget","reserve_flagship","manual"]`。
  - 默认权重（可由 `team_policies.weights_json` 覆盖）：`balanced {quality:0.4, cost:0.3, speed:0.3}`；`quality {quality:0.7, cost:0.1, speed:0.2}`；`budget {quality:0.2, cost:0.6, speed:0.2}`；`reserve_flagship` 同 `balanced` 但旗舰组合_score −0.5；`manual` 不自动推荐（只有用户明确指定才可派）。
- **约束筛选（不可行才排除，理由写入 `blockers`）**：成员属于该团队；成员状态必须是 `idle`（`suspended/stopped/failed/unavailable` → 排除；`running` → 当前不可用）；对应 harness 描述符 `availability === "ready"`（未安装/未登录/不可用 → 排除）；预算可用（预计预留后不超过团队/成员硬上限，否则 `blocked: budget`；预算服务未启用时不计）；`manual` 策略下未锁定成员无候选；任务已有 `assignee_member_id`（用户锁定）时该成员为唯一候选、不参与自动替换。
  - 说明：工具/上下文/模型目录等约束因 M5 模型目录尚未接入，M4 暂按 `null/未建模` 记录并在 `reasons` 中注明（如实降级，不虚构）。
- **评分**：`score = wq*(quality/5) + wc*(cost/5) + ws*(speed/5)`；`task_kind`（可选，来自请求或任务标题关键词）若命中该成员 profile 的 `best_for[]` 任一条（大小写不敏感子串/包含）→ `+0.1` 并写理由；`reserve_flagship` 且 `flagship === true` → `−0.5` 并写理由。排序：可行在前 → score 降序 → 预留 token 升序（null 最后）→ member id 升序。
- **预计用量**：`observed.sample_count > 0 && avg_tokens != null` → `reserved_tokens = ceil(avg_tokens * 1.5)`（至少 1）；否则 `reserved_tokens = unknown_reserve_tokens`（默认 10,000,000）且 `unknown_usage=true`。
- **REST 端点**：
  - `POST /api/v1/dispatch/recommend`：body `dispatchRecommendBodySchema { team_id, task_id?, strategy?, task_kind?, exclude_member_ids?, include_unavailable? }` → 200 `{ decision: DispatchDecision }`（纯计算，不落库、不分配；`decision` 含 `strategy`、`recommended_member_id`、按序 `candidates[]`（含 `feasible/score/reasons/blockers/estimated`）、`excluded[]`、`budget` 摘要、`locked_member_id`、`decided_at`）。
  - `PATCH /api/v1/teams/:id/policy`：body `patchTeamPolicyBodySchema { strategy?, weights?, default_auto_dispatch?, isolation_mode?, auto_merge? }` → `{ policy }`（团队不存在 404；权重和为 0 或含负 → 400）。
  - `GET /api/v1/teams/:id/policy` → `{ policy }`。
- **任务字段（向后兼容）**：`createTeamTaskBodySchema` 追加 `auto_dispatch: z.boolean().optional()`（默认 false）；`patchTeamTaskBodySchema` 允许 `auto_dispatch`；`teamTaskSchema` 追加 `auto_dispatch: boolean`、`dispatch: DispatchRecord | null`（`{ strategy, decided_at, member_id, score?, reason_summary, blockers?: [...] }`）。旧任务读 view 时返回默认值 `false` / `null`。
- **Worker 集成**：
  - `startTask` 仍只启动 `status=ready && assignee_member_id === member.id` 的任务（成员锁定语义不变）。
  - 每个 tick 在任务启动循环前新增「自动派单」步骤：对每个 `active` 团队，找 `ready && assignee_member_id === null && auto_dispatch === 1` 的任务，调用派单决策（当前团队策略；成员可含所有状态但只 idle 可行；用预算预留估算）；有可行推荐且该成员 idle → 事务写 `assignee_member_id = member_id`、`dispatch_json`（含 strategy/score/reasons/decided_at），发 `task.updated` + `dispatch.assigned` 事件；无可行候选 → 写 `dispatch_json`（blockers），仅当阻塞摘要变化时发 `dispatch.blocked` 事件（避免每 tick 刷屏）。
  - 任务锁：已有 `assignee_member_id` 的任务不自动重派。
- **重派/交接**：`POST /api/v1/teams/:id/tasks/:tid/reassign`：body `reassignTeamTaskBodySchema { member_id?: string | null, auto?: boolean, strategy?: DispatchStrategy }`（member_id 与 auto=true 二选一必填）；仅允许任务状态 `ready/blocked/failed/review/cancelled` 且不属于 running attempt（否则 409 `NXC-DISPATCH-INVALID_STATE`）；`member_id` 必须为同团队成员（404 `NXC-TEAM-MEMBER_NOT_FOUND`）；写入 `assignee_member_id`/`auto_dispatch`/`dispatch_json`，发 `task.updated` 与 `dispatch.reassigned` 事件。若从 `failed`/`review` 重派，保持状态由调用方/服务按现有规则（`failed` 重派可置 `ready` 当依赖满足；`review` 置 `ready`；`blocked` 保持 `blocked` 直至依赖满足；`cancelled` 不可重派 → 409）。
  - 交接上下文：`startTask` 的任务提示词在 `attemptNo > 1` 或存在历史 attempt 时追加「上次尝试（成员名/状态/错误或结果摘要 ≤500 字）」，说明这是新的独立会话（不假装共享原生上下文）。

## 5. 预算（`budget.ts` + `budget/` + worker 集成）

- **默认值**：`DEFAULT_TEAM_HARD_CAP_TOKENS = 400_000_000`、`DEFAULT_UNKNOWN_RESERVE_TOKENS = 10_000_000`、`DEFAULT_SOFT_RATIO = 0.8`。
- **状态计算**（`GET /api/v1/teams/:id/budget` → `{ budget: TeamBudgetStatus }`）：
  - `used_tokens` = 该团队所有 `budget_reservations` 中 `settled_tokens` 之和（`status=settled`）+ 消息驱动轮次已计入的 usage（如实现，可记入 settled 记录 `task_id=null, attempt_id=null, turn_id=...`）。
  - `reserved_tokens` = 该团队 `status=reserved` 的 `reserved_tokens` 之和。
  - `available_tokens` = `hard_cap_tokens === null ? null : max(0, hard_cap_tokens - used_tokens - reserved_tokens)`；`soft_cap_tokens ?? floor(hard_cap_tokens * 0.8)`；`soft_limit_reached = used+reserved >= soft_cap`；`hard_limit_reached = hard_cap !== null && used+reserved >= hard_cap`。
  - 成员维度：`members[] = { member_id, hard_cap_tokens, used_tokens, reserved_tokens }`。
- **预留（`reserve`）**：在 SQLite `store.transaction` 内完成「读用量/预留 → 校验硬上限 → 计算 reserve 额 → 插入 `budget_reservations(status=reserved)`」；若超团队或成员硬上限 → 拒绝并返回原因（`NXC-BUDGET-EXCEEDED` 语义，由调用方决定）；达到软上限（未硬超）仍允许但发 `team.budget` 事件 `reason="soft_limit"`（同团队同状态只发一次/或每次跨越时发）。预留额算法：`estimateReserve(member)` 同 §4 派单估算（优先用画像观测 avg*1.5，否则 `unknown_reserve_tokens`）。
- **结算/释放**：attempt 终态时：有 `usage_json.total_tokens`（取最后一次 usage 的 `total_tokens`，与现有 attempt.usage 口径一致）→ `settled_tokens = total_tokens`；无 usage → `settled_tokens = reserved_tokens`（保守，未知不按零成本）并可在 attempt 错误处标注；`status=settled`。若任务在轮次未启动前被取消/暂停 → `status=released`（不计入 used）。成功后按实际可能低于/高于预留均接受（总账以 settled 为准，不再二次阻塞已完成任务）。
- **硬上限触发**：worker 启动任务前 `reserve` 失败（`budget_exceeded`）→ 不启动任务（任务保持 `ready`，dispatch_json 记 blocker，emit `dispatch.blocked` `blocker="budget"`），并尝试用 `service.pauseTeam` 暂停团队（若团队 active）：发 `team.budget` 事件 `{ reason:"hard_limit", ... }`；用户追加预算（PATCH）后 `POST /resume` 继续。若现有语义 `pauseTeam` 会取消运行中 attempt，按既有语义执行（说明与限制写入文档）。
- **REST 端点**：
  - `GET /api/v1/teams/:id/budget` → `{ budget }`。
  - `PATCH /api/v1/teams/:id/budget`：body `patchTeamBudgetBodySchema { hard_cap_tokens?: number|null, soft_cap_tokens?: number|null, unknown_reserve_tokens?: number, member_caps?: Record<member_id, number|null> }`（数值为正整数；`hard_cap_tokens:null` 表示取消硬上限；不可低于已用+已预留？允许设置但立即体现 `hard_limit_reached`，下次派单被拦）；更新后发 `team.budget` `reason="updated"`；返回 `{ budget }`。
  - `GET /api/v1/teams/:id/budget/reservations?status=reserved|settled|released&limit=`（可选，便于审计/前端）→ `{ reservations }`。
- **Worker 集成**：`startTask` 在 `postMessage` 前：`budget.reserve({teamId, memberId, taskId, attemptId, estimate})`；成功后 `updateTeamAttempt(reservation_id)`；`finalizeTurn`（任务 attempts 与 message 轮次）结算/释放；`requeueTask`/失败重试每次新 attempt 新建预留、旧预留已结算/释放；`recover()` 时把残留 `reserved` 记录（对应 attempt 终态）结算/释放（避免重启后预留泄漏）。

## 6. 并发写入隔离（`isolation.ts` + `isolation/` + worker 集成）

- **策略**（`team_policies.isolation_mode` 默认 `auto`）：
  - `auto`：主工作区（取团队内非空且最常用 `workspace_path`；优先 lead 的会话 workspace_path）是 Git 仓库（`git -C main rev-parse --show-toplevel` 成功且等于/包含 main）→ `worktree`；否 → `copy`。
  - `worktree`：`git -C main worktree add -b nexuscore/<team短id>/<task短id>-a<attemptNo> <dataDir>/teams/<teamId>/isolations/<taskId短>-a<attemptNo> HEAD`；记录 branch/base_ref/isolated_workspace。非 Git 且策略显式 `worktree` → 失败（`isolation.failed`，任务不启动，dispatch blocker）。
  - `copy`：递归复制主工作区到隔离目录（排除 `.git`；记录 `base_manifest_json`：每个复制文件相对路径 → sha256；排除不存在的文件）；若复制体积超过 512MB 或文件数 >20000 → 回退 `write-lock` 并发 `isolation.updated` 警告（策略 `auto` 下）；显式 `copy` 则失败报告。
  - `write-lock`：使用主工作区直接运行；运行前需获取团队级写锁（DB `team_policies`/内存？用 `team_tasks`? 用 Store 简易表？可在 `task_isolations` 中 `status='active', mode='write-lock'` 作为锁记录：同一团队存在活动 write-lock isolation 时新写任务排队不启动（worker 跳过）直到释放；进程崩溃恢复时把 status=active 的 write-lock 置 discarded）。只读任务（`writable_scope === []` 显式空数组，或 requirements readonly）可走 `shared` 不建隔离/不取锁。
  - `shared`：不隔离，直接用主工作区（只读任务；写入任务仅当显式策略允许，需在文档标注风险）。
- **Worker 集成**：`startTask` 在预算预留之后、`postMessage` 之前调用 `isolation.prepare({team, task, member, attemptNo})` 得到工作区路径与 isolation id；若 isolation 需要独立目录且 runtime 支持 `patchSession`（`SessionRuntime` 有），把成员会话 `workspace_path` 临时切到隔离目录（记录原值于 isolation 行/内存）再 `postMessage`；attempt 记录 `isolation_id`。终态收尾（finalizeTurn/recover）：
  - `worktree` 成功：在隔离 worktree 执行 `git add -A && git commit -m "nexuscore: <task title> (attempt N)"`（无改动则 commit_sha 留 null）→ 若 policy.auto_merge 且任务成功：`git -C main merge --no-ff <branch>`；冲突 → `git -C main merge --abort`，`status=conflict`，记录 `conflict_files`（`git diff --name-only --diff-filter=U`），任务转 `review`，发 `isolation.conflict`；成功 → `status=merged`，记录 merge commit（`commit_sha` 保持成员提交 sha；可另存 merge_sha 于 merge_json? 需要列可放 `merge_error` 不用；简化：status=merged，`merge_error=null`；不新增列）。失败/取消：`status=discarded`（保留 worktree 供排查，不自动删除；恢复主工作区会话路径）。
  - `copy` 成功：按 `base_manifest_json` 与当前隔离目录对比找出变更文件（新增/修改）与删除文件；若主工作区对应文件 sha256 与 base 不同（他人已改）→ 记冲突文件，`status=conflict`，任务转 `review`；无冲突 → 逐文件复制回主工作区（新增/修改）并删除被删文件，`status=merged`；失败/取消 → `discarded`。
  - `write-lock` 成功/失败：释放锁记录（`status=merged` 或 `discarded`），不改文件；`shared`：直接 `merged` 记录。
  - 所有模式：恢复成员会话 `workspace_path` 回主工作区（try/finally）。
  - 任务成功但隔离合并冲突 → task 转 `review`（attempt 仍 `succeeded`，result 保留；`dispatch_json` 或事件说明冲突）；`recover()` 对 active 隔离记录按 attempt 终态处理（未知/仍 running → 收尾为 discarded/review 等，保守不自动合并）。
- **检查点与回滚**：`merge` 成功前对被改动的每个主工作区文件保存原内容到 `<dataDir>/teams/<teamId>/isolations/<isolationId>/checkpoint/` + 清单（`checkpoint_json` 可写文件不入库：`<isolation dir>/checkpoint.json` 含 `{files:[{rel, existed, sha256_before}], created_at}`）；`POST /api/v1/teams/:id/tasks/:tid/rollback` body `{ isolation_id? }`（默认最近 merged）：仅回滚 NexusCore 记录且主工作区当前文件 hash 仍等于合并后 hash（否则冲突 409 `NXC-ISOLATION-CONFLICT`，不覆盖用户后续修改）；恢复原内容/删除新增文件；`status` 可保持 merged 不动（记录事件 `isolation.rolled_back`）；不 `reset --hard`、不 force push、不删用户未提交改动。
- **REST 端点**：
  - `GET /api/v1/teams/:id/tasks/:tid/isolations` → `{ isolations }`。
  - `POST /api/v1/teams/:id/tasks/:tid/merge`：body `{ isolation_id?: string }`（手动合并 pending/conflict 可重试；对 conflict 状态：若用户已手动解决主工作区冲突，允许 `forceMarkMerged`? 简化：手动 merge 仅对 `status=prepared/active` 之外？定义为对未自动合并（auto_merge=false 或 copy 自动关闭）的隔离执行合并；已 merged 409；冲突返回 409 `NXC-ISOLATION-CONFLICT` 带 `conflict_files`）。返回 `{ isolation, task }`。
  - `POST /api/v1/teams/:id/tasks/:tid/rollback`：body `{ isolation_id?: string }` → `{ isolation, rolled_back_files }`。
  - 事件：`isolation.created`、`isolation.updated`、`isolation.merged`、`isolation.conflict`、`isolation.rolled_back`。
- **安全边界**：git 命令用 `spawnSync("git", args, { cwd, windowsHide: true, timeout })` 不经 shell；路径均在 `<dataDir>/teams/<teamId>/isolations/` 下并做相对路径校验；不执行用户未授权的 git push/远端操作；非 Git 副本不强行 `git init`。

## 7. 事件与错误码（契约追加）

- `ERROR_AREAS` 追加 `"PROFILE" | "DISPATCH" | "BUDGET" | "ISOLATION"`。
- 新错误码：`PROFILE_NOT_FOUND`(404)、`PROFILE_INVALID`(400)、`DISPATCH_NO_CANDIDATE`(409)、`DISPATCH_INVALID_STATE`(409)、`BUDGET_EXCEEDED`(409)、`BUDGET_INVALID`(400)、`ISOLATION_UNAVAILABLE`(409)、`ISOLATION_CONFLICT`(409)、`ISOLATION_INVALID_STATE`(409)、`ISOLATION_FAILED`(502)。
- `TEAM_EVENT_TYPES` 追加：`task.assigned`（或 `dispatch.assigned`）、`dispatch.assigned`、`dispatch.blocked`、`dispatch.reassigned`、`team.budget`、`isolation.created`、`isolation.updated`、`isolation.merged`、`isolation.conflict`、`isolation.rolled_back`。（`task.updated` 已存在，用于 `auto_dispatch`/`assignee` 变更时也可发。）

## 8. 前端（M4-FE）

- 团队工作区新增/扩展：成员/任务视图显示画像摘要与策略；任务创建可勾选「自动派单」，显示派单理由/阻塞原因；「派单推荐」预览列表（候选分数、理由、排除原因、预计预留 token）；预算条（已用/预留/软上限/硬上限，可编辑上限与未知预留，超额提示）；隔离状态徽标（worktree/copy/write-lock、conflict 时列出冲突文件与合并/回滚按钮）；产物列表与说明；重派/交接（选择成员或自动重派，显示交接摘要）；策略设置（均衡/质量优先/预算优先/保留旗舰/手动，隔离策略）。
- 非功能：沿用现有 API client/WS/Toast/i18n/样式体系；新增 `.m4-*`/复用 `.team-*` 样式；真实浏览器脚本 `scripts/interact-m4.mjs` 覆盖主要路径。

## 9. 验收与真测

- 自动化：每单 `pnpm --filter @nexuscore/contracts test`、`server typecheck/test ×2/build`（FE：renderer typecheck/test/build）；最后全仓 `pnpm -r test`、两套浏览器回归（interact.mjs / interact-teams.mjs）+ 新增 interact-m4.mjs 全部通过。
- M4 端到端真实测试（D-038：`codex` + `cc-haha`）：主控在临时数据目录创建含 **codex 成员 + cc-haha 成员** 的团队，任务设置 `auto_dispatch=1`，验证：派单按策略选出成员并记录理由；预算预留/结算与 usage 统计；并发写入隔离（Git 仓库演示 worktree 不互相覆盖并合并）；至少两个真实 harness 成员完成同一项目协同任务。真测前向用户确认（D-037）；不主动花额度做探测。若 cc-haha 真测受阻（未登录/403/额度/协议不符），按 TASK_BOOK 如实标阻塞，不得冒充通过；其余 harness 仍以夹具/mock 覆盖并标注未真测。
- 负向场景（mock/夹具）：无候选、预算超限、并发预留、workspace 非 Git 回退、worktree 冲突、copy 冲突、锁占用、非法路径/注入（git 参数不经 shell）、恢复/重启后预留与隔离清理。

## 10. 明确降级/未纳入 M4 的部分

- 工具/上下文/模型目录等约束筛选依赖 M5 模型目录，M4 先不建模（如实记录）。
- 调度**自动重新分配**（运行中主动切换成员）不做，仅提供用户/lead 手动重派（显式交接）；自动派单只对未指派且 `auto_dispatch=1` 的任务生效。
- 成员休眠（空闲释放进程）与原生 resume 的按需拉起沿用现有“每轮启动进程”行为（codex 已真测 resume；其它 harness resume 未真测）。
- 费用（金额）口径不做，M4 预算单位仅 token + 预留 token（费用/额度窗口留 M5）。
- 评测任务集（§19 可复现 benchmark）与画像自动采纳/回滚 UI 留后续（M4 只提供观测统计与手工编辑/重置）。
