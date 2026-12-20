# CT0 验证记录（持续思考模式 · 阶段 0：规格与技术验证）

> 日期：2026-12-19 中午 · 主控（MCode 根会话）独立复核
> 状态：**CT0 ✅ 通过主控复核**——Mission 数据模型、权限/预算边界（T06）、T01/T09 隔离机制已设计冻结（`docs/CT0_SPEC.md`）；契约 v1 向后兼容追加 11 个 CT 模块 + 8 错误分区 21 错误码（contracts **63/63**）；DB 迁移 **v5**（22 张 CT 表 + `sessions.mission_id`）与全部 Store CRUD（server **476/476** ×2）；Runtime 可独立启动/配置/恢复（`NEXUSCORE_HOST`、非回环安全闸、实际端口、`GET /api/v1/runtime`、独立子进程启停恢复测试 + 主控真实 `dist/main.js` 冒烟）；适配器能力矩阵如实标注（`docs/CT_ADAPTER_CAPABILITY_MATRIX.md`）。实现全部由**小浣熊 ACP · MiniMax M4**完成、主控逐单独立复跑；CT0 未新增任何真实模型调用。
> 依据：`docs/CT_DESIGN.md` v0.1（D-032/D-033）、`docs/ROADMAP.md` CT0、D-034/D-035/D-036、D-038。

## 1. 工单与交付总览

| 工单 | 内容 | 主控复跑后结果 | 报告 |
|---|---|---|---|
| 主控设计 | `docs/CT0_SPEC.md` v1.0（§2 预设与策略矩阵、§3 Mission/Agent/Cycle/Policy/Decision/Budget/Memory/Review/Events/Runtime 契约定义、§4 T06 权限与预算边界冻结、§5 T09 Fresh-Eyes 隔离冻结、§6 Runtime 抽离规格、§8 迁移 v5 22 表清单、§9 拆单）；`docs/CT_ADAPTER_CAPABILITY_MATRIX.md`（8 适配器如实标注） | 设计冻结 | — |
| CT0-BE-01a | 契约：`ct/presets.ts`（三维预设、20 动作类别、9 硬规则、风险映射、4×20 默认策略矩阵、`ALWAYS_APPROVAL_ACTIONS`）、`ct/cycle.ts`、`ct/mission.ts`、`ct/agent.ts`、`ct/policy.ts`（`policyConfigSchema.superRefine` 禁止永远审批类 override 为 allow、禁止只读类为 deny）、`ct/decision.ts`、`ct/mission-events.ts`（`MISSION_EVENT_TYPES` 30 个）、`ct/runtime.ts`；`errors.ts` +8 分区/21 错误码；`index.ts` 导出；`ct-schema-core.test.ts` +22 条 | contracts **50/50**（28→50），build 0 | `docs/reports/CT0-BE-01a.md` |
| CT0-BE-01b / 01b-R | 契约：`ct/mission-budget.ts`（resource_pools / budget_periods / mission_usage_ledger / summary）、`ct/memory.ts`（8 层/隐私/校验状态/来源）、`ct/review.ts`（`reviewIsolationSchema` 等 T09 结构）、`session.ts` 仅向 `sessionViewSchema` 追加可选 `mission_id`；`ct-schema-aux.test.ts` +13 条。**01b 首跑因既有冻结断言 `schemas.test.ts`「keeps every session field」未含 `mission_id` 失败 1 条** → `CT0-BE-01b-R` 授权该断言加入 `mission_id` | contracts **63/63**（50→63），build 0 | `docs/reports/CT0-BE-01b.md`、`01b-R.md` |
| CT0-BE-02a | `db.ts` 迁移 **v5**：22 张 CT 表（missions、mission_revisions、agents、agent_bindings、mission_cycles、schedules、trigger_events、policy_revisions、decisions、decision_responses、resource_pools、budget_periods、mission_usage_ledger、memory_entries、memory_sources、review_runs、review_findings、mission_events、mission_checkpoints、notification_outbox、artifacts、feedback_items）+ 9 唯一约束 + 索引 + `sessions.mission_id`；22 个 Row 接口 + `SessionRow.mission_id?`；核心 Store CRUD（missions/revisions/agents/bindings/cycles/schedules/triggers/policies/decisions/responses + sessions 过滤）；`runtime.ts`（`toView.mission_id`、`listAllSessions`、`createSession(input, internal?)`）；`routes.ts` `GET /api/v1/sessions?include_mission=1`；`ct-store-core.test.ts` +8 条。更新既有冻结断言：迁移版本（`team-store.test.ts`、`m4-store.test.ts`）与 `api.test.ts` 会话视图字段全集（因 `toView` 追加 `mission_id` 必需） | server **464/464** ×2（456→464） | `docs/reports/CT0-BE-02a.md` |
| CT0-BE-02b | 其余 12 组 Store CRUD：resource_pools、budget_periods、mission_usage_ledger（含 `sumMissionUsageLedger`）、memory_entries/memory_sources、review_runs/review_findings、mission_events（afterSeq 分页、head、dedupe 查询）、mission_checkpoints（latest）、notification_outbox（幂等键查询）、artifacts、feedback_items；`ct-store-aux.test.ts` +9 条 | server **473/473** ×2（464→473） | `docs/reports/CT0-BE-02b.md` |
| CT0-BE-03 | Runtime：`config.ts` 支持 `NEXUSCORE_HOST`（默认 `127.0.0.1`；非法格式抛错）+ 非回环且未显式 `NEXUSCORE_AUTH_TOKEN` 拒绝启动；`http.ts` 记录 `started_at`、listen 后回填实际端口、注册 `GET /api/v1/runtime`（Bearer）、`runtime/server.json` 写完整 7 字段（含实际端口，0600）；`runtime-standalone.test.ts` +3 条（独立子进程启动/API/无 token 401/mock 会话/终止/同 dataDir 重启恢复；非回环无 token 启动被拒；回环未给 token 随机生成可启动） | server **476/476** ×2（473→476），build 0 | `docs/reports/CT0-BE-03.md` |
| CT0-BE-04 | 文档：`docs/contracts/API_v1.md` 追加「v1 追加：CT 契约与 Runtime 信息（CT0）」（L639–760：兼容声明、11 个 ct 模块表、21 错误码表、会话 `mission_id`/`include_mission`、`GET /api/v1/runtime`、环境变量、`runtime/server.json`、后续）；`README.md` 追加 CT0 章节（22 表、端点、测试数字、已知/未验证） | 只改文档；contracts 63、server 476 保持 | `docs/reports/CT0-BE-04.md` |

## 2. 主控最终复核（2026-12-19，最终代码版本）

| 项 | 结果 | 证据（`.dispatch/verify/`） |
|---|---|---|
| `pnpm -r test`（全仓） | **668 条全过，fail 0**：contracts **63/63** + server **476/476** + renderer **129/129**（14 文件），exit 0 | `CT0-FINAL-all-tests.txt` |
| `pnpm --filter @nexuscore/server test` | **476 / 476，fail 0**，连续两遍 | `CT0-BE-03-test1.txt`、`CT0-BE-03-test2.txt` |
| `server typecheck` / `server build` | exit 0 / exit 0 | `CT0-FINAL-server-typecheck.txt`、`CT0-FINAL-server-build.txt` |
| `contracts test` / `contracts build` | 63/63，exit 0 | `CT0-BE-01bR-contracts.txt`、`CT0-BE-03-contracts.txt` |
| `renderer typecheck` / `renderer test` / `renderer build` | exit 0；14 文件 129/129；exit 0 | `CT0-FINAL-renderer-typecheck.txt`、`CT0-FINAL-all-tests.txt`、`CT0-FINAL-renderer-build.txt` |
| **主控独立 Runtime 冒烟**（真实构建产物 `apps/server/dist/main.js`，脚本 `.dispatch/verify/ct0-runtime-smoke.mjs`，临时数据目录） | **通过**：`runtime/server.json` 7 字段齐全且 `port>0`（实际端口）；`GET /api/v1/runtime` 200，`name:"nexuscore-runtime"`、pid/port 与文件一致、`ws_path:"/ws"`；无 token 401；创建 mock 会话 201、发消息 202、轮次 `idle`、15 条事件；按自有 PID 终止 → 同数据目录重启 → **新 pid**、`server.json` 更新、会话与事件历史仍在、`/api/v1/runtime` 200（`api_version:"1.0.0"`、`adapter_protocol_version:1`） | — |
| 受保护路径 | 本阶段所有测试/冒烟均用临时数据目录；`~/.nexuscore` 无新增写入（仅保留 M4 记录在案的空 `tmp/` 目录，未清理改动） | — |
| 清理 | 每单验收后清理 `.box-agent*`；仓库根无遗留临时文件；未新增依赖、未联网、未调用真实模型 | — |

## 3. CT0 验收对照（ROADMAP CT0 行）

| 验收条件 | 结果 |
|---|---|
| 能力矩阵如实标注（原生会话恢复 / 隔离 / 用量统计的真实能力） | `docs/CT_ADAPTER_CAPABILITY_MATRIX.md`：仅 `codex` 与 `cc-haha` 真实验证（受限）；resume 在所有适配器均未经真实续聊验证；dsh/mcode/antigravity/claude-code/hermes 本机未安装/未配置/被封，仅静态 + 夹具；原生盲审级隔离无人具备，T09 必须标注降级 |
| 契约与测试（v1 向后兼容追加） | 11 个 `ct/*` 模块 + 8 错误分区 21 错误码 + `sessionViewSchema` 可选 `mission_id`；contracts 63/63；`API_VERSION="1.0.0"` / `ADAPTER_PROTOCOL_VERSION=1` 未变；未改 `WsServerMessage` |
| 无越界改动 | 仅 `packages/contracts/src/ct/**`、`errors.ts`、`index.ts`、`session.ts`（可选字段）、`db.ts`（v5+CRUD）、`runtime.ts`/`routes.ts`（`mission_id`/`include_mission`）、`config.ts`/`http.ts`（Runtime）、对应测试、`API_v1.md`/`README.md`；未改适配器、前端、既有契约语义 |
| T01/T06/T09 设计冻结 | T01：`sessions.mission_id`（HTTP body 不可设）、普通列表默认排除、`include_mission=1` 才含、`getSession` 可取（CT1 实现使命级鉴权路由）；T06：`CT0_SPEC.md` §4 唯一判定入口 + 9 条硬拒绝规则 + 预设矩阵 + 4 类永远审批动作 + 预算硬边界；T09：`CT0_SPEC.md` §5 全新临时审查者/不注入历史记忆/强制新会话不 resume/`reviewIsolationSchema` 降级标注/报告先落盘/默认只读 |
| Runtime 可脱离桌面进程独立启动与恢复 | `CT0-BE-03` 独立子进程测试（启动 → 会话/事件 → 杀进程 → 同数据目录重启恢复）+ 主控 `dist/main.js` 冒烟通过；`NEXUSCORE_HOST` / 安全闸 / `GET /api/v1/runtime` / `runtime/server.json` 实际端口 |
| 已确认产品决策落档 | D-034（部署 A+c）、D-035（四层改进由预设档位控制、默认保守；系统源码改动任何预设均需审批）、D-036（自然语言 + 关键操作按钮）已在 `PRODUCT_DECISIONS.md` 并在 `CT0_SPEC.md`/契约预设中体现 |

## 4. 关键设计冻结摘要（详见 `docs/CT0_SPEC.md`）

- **三维预设**：决策权限 `strict_supervision / collaborative_delegation / autonomous_operation / free_evolution`；行为倾向 `faithful_executor / independent_partner / critical_expert / creative_explorer`；资源策略 `frontier / lean`。
- **20 动作类别 / 4 风险级 / 9 硬拒绝规则**；永远需审批且不可被 `overrides` 放宽为 allow：`system_source_change`、`credential_access`、`contract_change`、`budget_increase_request`。
- **数据模型（契约 v1 + 迁移 v5）**：missions / mission_revisions / agents / agent_bindings / mission_cycles / schedules / trigger_events / policy_revisions / decisions / decision_responses / resource_pools / budget_periods / mission_usage_ledger / memory_entries / memory_sources / review_runs / review_findings / mission_events（30 类型）/ mission_checkpoints / notification_outbox / artifacts / feedback_items；`sessions.mission_id`。
- **Runtime**：`GET /api/v1/runtime`；`NEXUSCORE_HOST` 新增；非回环无显式 token 拒绝启动；`runtime/server.json` 记录实际端口、host、server_version；恢复顺序沿用 M3/M4（runtime→install→worker→isolation→budget）。

## 5. 未验证 / 已知限制（如实）

- **仅完成 CT0（规格 + 契约 + 数据表 + Runtime 独立化）**：使命 HTTP 路由（`/api/v1/missions…`）、使命生命周期状态机、调度器/持久唤醒、策略引擎、预算池引擎、记忆检索/写入服务、审查服务、使命工作空间 UI 均**未实现**（CT1–CT5）。
- **T06/T09 仅冻结设计与契约结构**，对应的程序化拒绝/审批执行与盲审隔离端到端自动化测试分别留到 CT2 与 CT3；当前没有可运行的策略引擎或审查流程。
- **适配器能力**：仅 `codex` + `cc-haha` 有真实运行证据；其它 5 家仅静态/夹具；**所有适配器 resume 均未经真实续聊验证**；cc-haha 依赖本机 Grok OAuth + 本地代理 7899；codex 在当前网络需代理环境；原生自动记忆/项目指令加载对 T09 的影响未实测（CT3 必须实测并在 `reviewIsolationSchema` 标注 `degraded/unknown/present`）。
- **Runtime**：独立进程启动/重启恢复已验证；远程部署所需的 TLS/反向代理、多设备/多用户认证、离线通知、进程守护/开机自启**未实现**（CT5/CT6）；`runtime/server.json` 含 token，仅本地 0600 文件、不得进日志/响应。
- **`~/.nexuscore`**：M4 阶段记录在案的空 `tmp/` 目录仍存在（本阶段未再写入）；建议用户手动删除。
- 测试偶发单文件级失败观察项仍保留（CT0 多轮两遍复跑均全绿）；`team-store.test.ts`/`m4-store.test.ts`/`api.test.ts`/`schemas.test.ts` 的冻结断言因契约/迁移追加做了授权的最小更新。

## 6. 下一步（CT1 使命生命周期）

1. **CT1**：使命 HTTP 路由与独立使命列表（普通列表不出现使命内部会话，T01）、版本化使命契约、Mission/Agent/Cycle/Schedule/Trigger 服务、持久调度（定时/人工/事件/恢复 + 租约 + 去重）、状态机（DRAFT→READY→RUNNING→SLEEPING/PAUSED/WAITING_APPROVAL/BUDGET_BLOCKED/RECOVERING/COMPLETED/ARCHIVED）、暂停/恢复/停止、重启恢复与错过定时补偿（T02/T03/T15）；WS `mission.event`。
2. 之后 CT2（资源与授权/策略引擎/预算池/决策中心）→ M5 → CT3/CT4/CT5 → M6 → CT6。
3. CT2/CT3/CT5/CT6 前需向用户询问 `CT_DESIGN.md` §20 对应待确认项（预算周期细则、极限探索上限、独立审查频率与盲审深度、通知/审批渠道等）；M5/M6 前的 O-002/O-004/O-006 按路线图届时再问。
