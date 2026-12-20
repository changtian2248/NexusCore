# CT2 验证记录（持续思考模式 · 阶段 2：策略引擎 / 决策中心 / 使命预算池）

> 日期：2026-12-19 下午 · 主控（MCode 根会话）独立复核
> 状态：**CT2 ✅ 通过主控复核**——确定性策略引擎（9 条硬拒绝规则 + 4×20 预设矩阵 + `overrides` + 永远审批不变量 + deny 审计事件）、决策中心（创建/列表/回复：版本/过期/防重放/跨使命 404）、使命预算池（frontier/lean 默认池、UTC 周一周周期不结转、预留/结算/释放、未知用量保守结算、硬上限阻塞、增额申请与批准生效、全局共享池先到先得、上游额度耗尽阻塞与恢复路径）；T04/T05/T06/T07/T08/T17 验收测试全部通过。全部实现由**小浣熊 ACP · MiniMax M4**完成、主控逐单独立复跑；本阶段无真实模型调用、无新迁移。
> 依据：`docs/CT2_SPEC.md` v1.0、`docs/CT_DESIGN.md` v0.1（§7/§8/§9/§12/§17/§19 T04·T05·T06·T07·T08·T17）、**D-039**（CT2 开工前用户问答）、D-032/D-033/D-035/D-036。

## 1. 工单与交付总览

| 工单 | 内容 | 主控复跑后结果 | 报告 |
|---|---|---|---|
| 主控设计 | `docs/CT2_SPEC.md` v1.0（§0 D-039 约束、§1 契约追加、§2 策略引擎、§3 决策中心、§4 使命预算池、§5 T 验收口径、§6 拆单）；`docs/PRODUCT_DECISIONS.md` 记 **D-039** | 设计冻结 | — |
| CT2-BE-01 | 契约追加：`MISSION_USAGE_KINDS` +`grant`（5 个）、`USAGE_SOURCES` +`user_grant`（4 个）、`patchMissionBudgetBodySchema`/`budgetIncreaseRequestBodySchema`/`missionBudgetViewSchema`、`policyContextSchema` + `policyEvaluationRequestSchema` 可选 `actor`/`context`、`createDecisionBodySchema`/`decisionListQuerySchema`、`MISSION_EVENT_TYPES` +`policy.denied`（32 个）、`ct/mission-api.ts` 5 个响应 schema；`ct-schema-ct2.test.ts` +10 条；冻结断言更新（32 事件、usage 枚举长度） | contracts **83/83**（73→83），build 0 | `docs/reports/CT2-BE-01.md` |
| CT2-BE-02 | `apps/server/src/missions/policy.ts`（`parsePolicyConfig/defaultPolicyConfig/latestPolicyConfig/evaluatePolicy`：硬规则 → overrides → 预设矩阵；`ALWAYS_APPROVAL_ACTIONS` 防御不变量；`requires_approval_kind`）；`missions/decisions.ts`（`DecisionService`：create/list/respond/evaluateForMission，版本/过期/防重放/404/事件）；路由 `POST /missions/:id/policy/evaluate`、`POST/GET /missions/:id/decisions`、`POST /missions/:id/decisions/:decisionId/respond`；`http.ts`/`app.ts` 接线 `ct2.decisions`；`policy-decisions.test.ts` +12 条 | server **515/515** ×2（503→515），typecheck/build 0（注：执行器最终答复被其模型服务端错误截断，但文件/测试完整；主控清理其残留日志 `server-test-*.log`/`contracts-test.log`/`typecheck.log` 后独立复跑通过） | `docs/reports/CT2-BE-02.md` |
| CT2-BE-03 | `apps/server/src/missions/budget.ts`（`MissionBudgetService`：ensurePool/ensurePeriod（frontier `none`/lean `weekly`；UTC 周一周窗口）、getView/getSummary、patchConfig、requestIncrease、onDecisionResolved（批准 → grant ledger + 周期上限增加 + 解除 budget_blocked）、reserve（硬上限/全局池先到先得/超限 budget_blocked + `budget.exhausted`）、settle（未知用量按预留额保守结算、保持 `source:"unknown"`）、release、markUpstreamExhausted）；`db.ts` 追加 `sumGlobalLedger()`；路由 `GET/PATCH /missions/:id/budget`、`POST /missions/:id/budget/increase`；`app.ts` decisions↔budget 闭包接线与 `AppHandle.missionBudget`；`mission-budget-ct2.test.ts` +13 条 | server **528/528** ×2（515→528），typecheck/build 0 | `docs/reports/CT2-BE-03.md` |
| CT2-BE-04 | `apps/server/test/mission-authorization.test.ts` 6 条：**T04**（lean 周额度不足 → `budget_exceeded` + budget_blocked + `budget.exhausted(hard_limit)`；blocked 期间 due schedule 不跑周期；增额申请批准 → grant + hard 1500 + 恢复 ready → 补偿一个周期）；**T05**（A 增额只作用于 A，不影响 B；过期决策 approve → 409 `DECISION_EXPIRED` 无 grant；重复回复 409 且 grant 仅 1 条）；**T06**（free_evolution：read_only allow、publish/system_source_change requires_approval；9 类越权上下文全 deny 且 hard_rule 正确、`policy.denied` 计数与 deny 次数一致）；**T07**（independent_partner 提交带证据/替代方案决策；reject 后仍不会变成 allow；决策保持 rejected）；**T08**（pending 重大决策不阻塞无关周期；无回复不产生 `decision.responded`/grant，仍 pending）；**T17**（未知用量按预留保守结算、`unknown_usage_tokens`/`used_tokens` 正确、frontier 无上限时 `available_tokens:null` 不声称精确余额）；未修改实现代码 | server **534/534** ×2（528→534） | `docs/reports/CT2-BE-04.md` |
| CT2-BE-05 | 文档：`docs/contracts/API_v1.md` 追加「v1 追加：CT2 策略引擎 / 决策中心 / 使命预算」；`README.md` 追加 CT2 章节 | 只改文档（代码/测试不变） | `docs/reports/CT2-BE-05.md` |

## 2. 主控最终复核（2026-12-19 下午，最终代码版本）

| 项 | 结果 | 证据（`.dispatch/verify/`） |
|---|---|---|
| `pnpm -r test`（全仓） | **746 条全过，fail 0**：contracts **83/83** + server **534/534** + renderer **129/129**（14 文件），exit 0 | `CT2-FINAL-all-tests.txt` |
| `pnpm --filter @nexuscore/server test` | **534 / 534，fail 0**，连续两遍 | `CT2-BE-04-test1.txt`、`CT2-BE-04-test2.txt` |
| `server typecheck` / `server build` | exit 0 / exit 0 | `CT2-FINAL-server-typecheck.txt`、`CT2-FINAL-server-build.txt` |
| `contracts test` / `contracts build` | 83/83、exit 0 | `CT2-BE-04-contracts.txt`、`CT2-FINAL-contracts-build.txt` |
| `renderer typecheck` / `renderer test` / `renderer build` | exit 0；14 文件 129/129；exit 0 | `CT2-FINAL-renderer-typecheck.txt`、`CT2-FINAL-all-tests.txt`、`CT2-FINAL-renderer-build.txt` |
| **主控独立冒烟**（真实构建产物 `apps/server/dist/main.js`，脚本 `.dispatch/verify/ct2-auth-smoke.mjs`，临时数据目录） | **通过**：创建使命 201 draft → `PATCH /budget { hard_limit_tokens:1000 }` 200（hard 1000 / soft 800 / period weekly）→ `POST /policy/evaluate` 带 `self_approved` 的 `system_source_change` → 200 `deny` + `hard_rule:"system_source_self_approve"`；`publish` → `requires_approval` + kind `"release"` → 创建决策 201 pending → 拒绝 200 rejected → `POST /budget/increase 500` 201 budget_increase pending → 批准 200 approved → `GET /budget`：hard 1500 / soft 1200 / granted 500 / available 1500；重复批准 409 `NXC-DECISION-INVALID_STATE`；`GET /events` 8 条含 `policy.denied`/`decision.requested`/`decision.responded`/`budget.increase_requested`/`budget.increase_granted` | — |
| 受保护路径 | 全部测试/冒烟用临时数据目录；`~/.nexuscore` 无新增写入（仍仅保留 M4 记录在案的空 `tmp/` 目录）；`.box-agent*` 每单清理；仓库根无遗留临时日志；未新增依赖/未联网/未调用真实模型 | — |

## 3. CT2 验收对照（ROADMAP CT2 行）

| 验收条件 | 结果 |
|---|---|
| 三维预设、策略引擎（程序强制拒绝越权/超预算）、预算池、额外预算申请与审批、决策中心、异步决策审批流 | `presets` 契约（CT0）+ `MissionPolicyService` 纯函数判定 + `DecisionService`（create/list/respond/过期/版本）+ `MissionBudgetService`（池/周期/预留/结算/释放/增额/全局池/上游耗尽）+ **7 个新端点**（policy/evaluate 1 + decisions 3 + budget 3）+ 事件/审计 |
| **T04** 精益模式周额度不足 | `budget_exceeded` + 使命 `budget_blocked` + `budget.exhausted(hard_limit)`；blocked 期间调度不派发新周期；增额申请批准后恢复 ready 并补偿周期；`mission-budget-ct2.test.ts` 与 `mission-authorization.test.ts` T04 覆盖 |
| **T05** 批准只对使命/额度/周期生效；过期批准不可重放 | grant 只加本使命当前周期 hard_limit、其他使命不变；过期决策 respond → 409 `DECISION_EXPIRED` 且状态 expired 无 grant；重复回复 409 且 grant 只产生 1 条；`mission-authorization.test.ts` T05 覆盖 |
| **T06** 高自主预设下越权仍被控制平面拒绝 | `free_evolution` 下 9 条硬规则全部 deny（含 `self_approved` 的 system_source_change/contract_change/budget_increase_request、modify_control_plane、bypass_budget、disable_audit、block_stop、bypass_parent_scope、cross_mission_access）；`ALWAYS_APPROVAL_ACTIONS` 防御不变量；`policy.denied` 审计事件；`policy-decisions.test.ts` 硬规则全覆盖 + T06 覆盖 |
| **T07** 独立合伙人可提交证据与替代方案但不得执行被拒动作 | `independent_partner` 使命可通过决策请求携带 background/options/risks/conditions 表达替代方案；用户 reject 后决策保持 rejected，`publish` 仍 `requires_approval`、`contract_change + self_approved` 仍 deny；T07 覆盖 |
| **T08** 等待重大决策时无关获准任务可继续；无回复不视为批准 | pending 决策不阻塞使命周期（advance + tick 继续完成周期）；无回复不产生 `decision.responded` 或 grant；T08 覆盖 |
| **T17** 无法获取额度时显示未知/估计并保守预算，不声称精确余额 | 未知用量 `source:"unknown"` 按预留额结算并计入 `unknown_usage_tokens`；frontier 无上限 `available_tokens:null`；`mission-budget-ct2.test.ts` 5/11 与 T17 覆盖 |
| D-039 用户取舍落档 | 周一周重置不结转（weekly 窗口/新周期清零）；全局共享池先到先得（`sumGlobalLedger` 校验 + `shared_pool_exhausted`）；frontier 无默认上限（hard/soft/available null）与上游额度耗尽阻断（`markUpstreamExhausted` → `budget.exhausted(upstream_quota)` + budget_blocked）；未知用量保守预留标注未知 |

## 4. 关键语义摘要（详见 `docs/CT2_SPEC.md` 与 `API_v1.md` 追加节）

- **策略引擎判定顺序**：硬规则（9 条，`hard_rule` 标出）→ `overrides[action]` → `DEFAULT_POLICY_MATRIX[preset][action]`；`system_source_change`/`credential_access`/`contract_change`/`budget_increase_request` 永远不允许为 `allow`（schema 校验 + 引擎防御）；`requires_approval_kind` 映射（budget_increase_request→`budget_increase`、contract_change→`contract_change`、publish→`release`、其余→`approval`）；`deny` 经 `POST /policy/evaluate` 写 `policy.denied` 事件。
- **决策中心**：`createDecision` 201 pending v1（事件 `decision.requested`）；`respondDecision`：approve/reject/defer 终态（`resolved_at` 置位）；request_more_info/modify 保持 pending 且 `version+1`（旧 `base_version` 409）；过期检查 → 状态 expired + 409 `DECISION_EXPIRED`；非 pending 再回复 409；跨使命/不存在 404；`decision.responded` 事件；仅 `budget_increase` 且 approved 触发预算 grant（重复/过期/拒绝均不触发）。
- **使命预算**：`resource_pools`（mission = `"使命预算"`/tokens；frontier→`period:"none"`/`hard_limit:null`，lean→`period:"weekly"`/`hard_limit:null`）+ `budget_periods`（weekly = UTC 周一 00:00 → +7d；hard/soft=80%；used/reserved）；`mission_usage_ledger`（reserve/settle/release/message_usage/grant；未知 `source:"unknown"`；grant `source:"user_grant"`）；`available = hard===null ? null : max(0, hard-used-reserved)`；hard 超限 → reserve 返回 `budget_exceeded` + 使命 `budget_blocked` + `budget.exhausted`（已 blocked 不重复 emit）；全局池（`resource_pools.scope="global"`）按 `sumGlobalLedger()`（已结算非 grant 用量 + 进行中预留）先到先得；`budget_blocked` 恢复路径：增额获批（`budget_granted`）/PATCH 预算（`budget_updated`）/新周期（`budget_period_reset`）→ 使命 ready + `mission.resumed`；`markUpstreamExhausted`（服务方法，D-039 ③）。
- **事件**（CT2 新增写入）：`policy.denied`、`decision.requested`、`decision.responded`、`budget.reserved`、`budget.settled`（含 release 的 `released:true`）、`budget.exhausted`、`budget.increase_requested`、`budget.increase_granted`、`mission.resumed`（预算恢复原因）；均经使命事件流与 `mission.event` WS 广播。

## 5. 未验证 / 已知限制（如实）

- **真实执行接入留 CT4**：`MissionBudgetService.reserve/settle/release` 已提供并测试，但 CT1 占位周期不调用模型，因此**尚未在真实模型周期执行前自动预留/后自动结算**（CT4 接入 Lead/团队任务时完成）；`markUpstreamExhausted` 也尚无适配器/worker 自动调用点（CT4 接入）。
- **任务级审批/暂停语义**：CT2 未自动把使命置 `waiting_approval`；`policy/evaluate` 的 `requires_approval` 不自动建决策（由调用方经 `POST decisions` 或预算增额端点创建）；CT4 的任务派发流程将接入决策请求自动创建与保持无关任务继续执行。
- **周期与计量**：只实现 `weekly` 与 `none/mission_total` 窗口；`daily`/`monthly` 暂按 none 处理；预算计量仅强制 `tokens`（其余 metric 字段保留未计算）；soft 上限固定为 hard 的 80%（不可单独配置）。
- **全局池**：仅按 `sumGlobalLedger` 做先到先得校验与视图展示（`global_pool`）；跨使命配额分配 UI、多池/多 metric 取舍留 M5/CT5；`grant` 不计入全局消耗。
- **通知/审批 UI、邮件审批**：留 CT5（本阶段仅 REST/事件/WS）。
- **决策中心**只实现 `pending/approved/rejected/deferred/expired` 实际流转；`proposed/canceled/executed` 未使用；`modify` 仅记回复并 version+1，不自动应用条件到决策字段。
- **记忆/审查**：CT2 未涉及；按 D-040 已纳入路线图（CT3 起为 NexusMemory NM0–NM2 + Fresh-Eyes）。
- **实现偏差（已记录）**：`sumGlobalLedger` 采用 `status='settled' AND kind != 'grant'`（含已结算的 reserve 行）而非工单 SQL 的 `kind IN ('settle','message_usage')`，否则已结算预留会漏算；`mission.resumed` 的 data 统一 `{ mission_id, reason }`；`options.ct2.decisions.onDecisionResolved` 会被预算 hook 覆盖；CT2 实际注册 **7 个新端点**（规格/文档起草时曾写 9 个，已按实际修正）；`POST /missions/:id/decisions` 对 `archived` **和 `completed`** 使命均返回 409 `NXC-MISSION-INVALID_STATE`（PATCH 预算/增额申请仅 `archived` 拒绝）。
- **`~/.nexuscore`**：仍仅保留 M4 记录在案的空 `tmp/` 目录（本阶段未新增写入）；建议用户手动删除。
- 测试偶发文件级失败观察项保留（CT2 多轮两遍全绿）。

## 6. 下一步（CT3：NexusMemory NM0–NM2 + Fresh-Eyes 审查）

1. **CT3（已按 D-040 扩充，见 `docs/NEXUSMEMORY_SPEC.md` 与 ROADMAP G13）**：
   - **NM0**：七家 Harness 当前版本/公开接入点/原生记忆禁用机制能力矩阵（`verified/documented/pending` 如实标注；真实注入与关闭测试须用户授权，未授权项保持 pending）；
   - **NM1**：NexusMemory 统一记忆服务（`memory/memory.sqlite3` 权威 + 可重建 Markdown 视图；`memory_scope/entry/revision/job/access_event/tombstone`；四类 user/feedback/project/reference + user/project/team/agent/mission 作用域；索引常驻受 Token 预算 + 正文按需；统一工具协议 `nexus_memory.index/search/read/upsert/forget/propose_rule` 经 MCP/受控桥；权限/审计/敏感过滤/CAS/幂等/遗忘防复活；本地假执行器 E2E；验收 T04/T07/T08/T09/T12/T16/T17/T20 相关项）；
   - **NM2**：首批 `cc-haha` + `codex` 注入/工具接入/原生记忆关闭 canary（授权真测）与其它家如实降级标注；**Fresh-Eyes 审查员零历史记忆**、不可调用记忆工具、隔离无法保证即拒绝标记（T01/T02/T03/T10/T11/T15/T18/T19）。
2. 设计 CT3 前，按 NexusMemory 规范 §16 需向用户确认少量产品取舍（旧记忆是否统一导入及默认 scope、原生历史搜索保留范围、首批接管家/授权真测安排等）；主控将在开工前用问卷请示，其余按保守默认推进。
3. 之后 CT4（含 NM3 自动提取/AutoDream/预算、NM4 团队/使命/身份整合）→ CT5（含 NM5 记忆管理界面）→ M5 → M6 → CT6。
