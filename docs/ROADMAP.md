# NexusCore 里程碑路线图（ROADMAP）

> 版本：v1.1（草案）· 2026-12-18（v1.1：追加 **CT0–CT6 持续思考模式专项**（G12，D-032）；实现通道改为**小浣熊 MiniMax M4**（D-031）；更新 M2.5 进度）
> v1.2 增补（2026-12-19 下午）：追加 **统一记忆引擎 NexusMemory 专项（G13，D-040，`docs/NEXUSMEMORY_SPEC.md`）**，扩展 CT3/CT4/CT5/M6；CT2/CT3 等进度见下。
> 依据：`docs/TASK_BOOK_v2.md` §12、§15–§22、`docs/PROJECT_CHARTER.md`、`docs/CT_DESIGN.md`（v0.1）
> 原则：每一步都能独立验证；安全、持久化、错误处理从第一阶段起设计，不等到打包时补做。
> 每个里程碑结束必须产出 `docs/VERIFICATION_M<N>.md`：测试命令、环境、实际结果、证据位置、未覆盖项、下一步；关键测试由主控在最终代码版本上亲自复跑。

> **A1 口径修正（2026-12-20）**：下面各阶段的「完成 / 工程闭环 / 全部完成」是当时的工程记录，不是当前验证结论。按 `docs/VERIFICATION_GOVERNANCE.md`，工程状态和验证轴分开记；七家真实执行器当前验证轴全部未验证，旧路径真实运行只算历史（原始证据没入库）。当前状态只认 `packages/contracts/src/capability-matrix.ts`，别引用本页的旧 ✅ 宣称任何真实链路已验证。

---

## 当前状态（2026-12-17 启动）

- 工作区 `C:\chang_tian_\NexusCore`：从旧项目搬来的图纸（`docs/` 语义规范与反面教材、`scripts/verify-env/` 参考脚本）与任务书；**M0-A 静态事实已完成并通过主控复核**（`docs/HARNESS_SHAPES.md`、`docs/ENV_INVENTORY.md`、`scripts/probes/run_probe.py`，见 `docs/VERIFICATION_M0.md`）；M0-B 真实探测等用户指定账号/模型；产品代码自 M1-BE-01 起。
- 已落地的协调资产：`PROJECT_CHARTER.md`、`ROADMAP.md`、`DELEGATION_PROTOCOL.md`、`PRODUCT_DECISIONS.md`、`TASK_BOOK_v2.md`、`scripts/dispatch_grok47.py`（后端派单器，`--dry-run` 自检通过）。
- 已确认决策（见 `PRODUCT_DECISIONS.md`）：D-015 TS 全栈 + Tauri 2 桌面壳；D-016 真测由用户主导/授权、场景要完整（如开发小游戏），开发期不花额度、用静态勘察 + mock 执行器；D-017 连续推进 + 阶段汇报。
- 本机事实（只读核验）：Node v26.13.1（内置 `node:sqlite` 可用）、pnpm 12.26.0、npm 11.20.0、Python 3.14.10、cargo/rustc 1.100.1、WebView2 159 已装、C 盘约 53.6G 可用；cc-haha 已装（sidecar `cli` 入口，grok OAuth 文件存在，本地代理 7899 在监听）；codex、agy（1.5.32）在 PATH；mcode / dsh / hermes 不在 PATH；3456 端口当前未监听。git 已装但全局 user.name/email 未配置。
- **额度政策（D-016 / D-037）**：开发期不花额度——先做静态勘察 + 探测脚本 + mock 执行器；真实 harness 端到端验收测试由用户主导/授权，测试场景用完整真实任务（如开发一个小游戏）。**用户 2026-12-18 傍晚已指定：验收真测统一使用其 ChatGPT Plus 账号（`codex` 执行器）；需要发起真实模型调用时主控先向用户确认/请用户在场（D-037）**；其它账号/模型不用于验收真测，除非用户另行指定。
- **进度（2026-12-17 晚）**：**M0-A ✅**（`VERIFICATION_M0.md`）；**M1 工程闭环 ✅**（`VERIFICATION_M1.md`：M1-BE-01 骨架+契约 v1、M1-BE-02 cc-haha 适配器、M1-FE-01 前端；主控复核 95 个单测 + 三套独立冒烟全过）；**M2 进行中**：M2-BE-01 dsh 适配器 ✅（`docs/reports/M2-BE-01.md`；server 54 测试）、M2-FE-01 能力驱动 UI + 详情面板 + 真实浏览器交互测试 ✅（`docs/reports/M2-FE-01.md`；renderer 66 测试、interact 59 项）；已接入适配器（6 条）：`mock`、`cc-haha`、`dsh`（M2-BE-01）、`mcode`（M2-BE-02）、`antigravity`（M2-BE-03/03b）、`claude-code`（M2-BE-04；server 106 测试全过）；`M2-BE-05` dsh 多版本兼容矩阵 ✅（全量 55 个 dsh 版本静态普查 → `docs/DSH_VERSION_MATRIX.md`；分组 K0 无头不可用 21 个 / K1 有事件流无权限旗 18 个 / K2 权限旗齐全 16 个（`--permission-mode` 实为 0.2.2-alpha.2 起）；适配器改为按槽位包内特征自动识别，semver 仅作兜底；server 121 测试全过）。`codex` 适配器 ✅（M2-BE-06，app-server JSON-RPC，140 测试）、`hermes` 适配器 ✅（M2-BE-07/07b/07c：首轮关机中断 → 续作修复 → 主控发现 30 分钟定时器泄漏 → 再修至服务端 162 测试全过、整套 6.6s 返回）。**M2 工程闭环 ✅**（`docs/VERIFICATION_M2.md`：8 条适配器全部接入；全仓 236 测试全过：contracts 8 + server 162 + renderer 66；真实 harness 端到端待用户授权真测）。**当前进入 M2.5**（安装中心 + 备份中心后端，按 `docs/BACKUP_SPEC.md`）。**M2.5-BE-01 安装中心后端 ✅**（拆三小单：01a 槽位/目录 174 测试 → 01b 任务引擎 189 测试 → 01c 路由/WS/集成 199 测试；`docs/reports/M2.5-BE-01c.md`；真实 npm 安装与真实 registry 仍待联网验证）。下一步 M2.5-BE-02 备份中心后端（拆 02a 归档与加密核心 / 02b 采集器与预设 / 02c 恢复与路由验收）。用户追加（2026-12-17 晚）：G10 备份中心 + G11 首次上手/辅助安装中心 → 新增 **M2.5**（后端：首次检测、一键安装任务、通用多版本槽位、按 harness 备份/恢复），界面在 M5 呈现（见 D-023～D-026）。待办：真实 harness 端到端（等用户授权真测）、dsh 槽位管理 UI 与版本选择器（M5）、dsh 槽位/Profile 浏览器级验证。

- **进度（2026-12-18 下午）**：**实现通道切换**（D-031）：全部后续实现任务（后端 + 前端 + 其它）改交**商汤小浣熊 ACP 运行时 · MiniMax M4**（`scripts/dispatch_raccoon.mjs`，`--dry-run` 通过，config 模型 `sn-minimax-m4-p`）；grok-4.7 / cc-haha 与 MCode `task` 子代理停用。**持续思考模式正式纳入 G12**（D-032/D-033，基线 `docs/CT_DESIGN.md` v0.1，可延期但必须做好，CT0–CT6 见下方专项）。**M2.5 进度**：安装中心后端 ✅（199 测试）；备份中心 02a 归档与加密核心 ✅、02b 预设与采集器 ✅（server 223 测试）；**02c 备份服务层**（`backup/service.ts` 约 23.7KB + 10 组测试）首跑 9/10，失败用例「dsh 插件设置恢复到槽位目录，预览给出重装清单」，已改派小浣熊修复（`M2.5-BE-02c-R`，全新会话，工单 `docs/workorders/M2.5-BE-02c-fix.md`），待主控独立复跑验收。下一步：02d 备份路由/WS/集成/文档/冒烟 → mcode/claude-code/codex 一键安装执行器 → M2.5 验收记录 → M3 团队运行时（含团队视图前端，交小浣熊）→ M4 → M5 → M6；CT0–CT6 按依赖插入。

- **进度（2026-12-18 傍晚）**：**M2.5 后端工程闭环 ✅**（`docs/VERIFICATION_M2.5.md`）：02c-R 修复验收 → 02d 备份路由/WS/测试/文档（242）→ 03a 通用槽位存储（248）→ 03b 引擎通用化（253）→ 03c1/03c2/03c3 mcode/claude-code/codex 适配器接入槽位（257/261/265）→ 03d 文档收尾；主控最终复核 contracts 8/8、server **265/265** 两遍、typecheck/build exit 0、`~/.nexuscore` 未创建。全部后续工单由小浣熊 MiniMax M4 完成（D-031），主控逐单独立复跑。**M2.5 未验证项**：真实 npm 联网安装与 registry、真实 harness 槽位启动（等用户授权真测，D-016）；界面在 M5。**M3 团队运行时启动**：主控设计规格 `docs/TEAM_RUNTIME_SPEC.md` v1.0 已写（实体/表/信箱落盘与隔离 repair/状态机/安全重试/恢复/端点/WS `team.event`/错误码/拆单 01–06 + FE）；下一单 M3-BE-01（契约 team.ts + 错误码 + db 团队表与 CRUD）。

- **进度（2026-12-18 晚）**：**M3 团队运行时后端工程闭环 ✅**（`docs/VERIFICATION_M3.md`）：M3-BE-01a 契约/错误码（contracts 15）→ 01b 7 张表 + 34 CRUD（273）→ 02 任务板域逻辑（301）→ 03 信箱落盘/隔离/repair（313；小浣熊任务被用户新消息中断，主控亲自审阅+复跑验收）→ 04a TeamService 团队/成员/事件（325）→ 04b 任务方法（335）→ 04c 消息/收件箱/生命周期（348）→ 04d attempts/events 查询（354）→ 05 TeamWorker（366）→ 06 路由 20 端点 + `team.event` WS + `app/http` 接线 + 文档（**378**）。全部由小浣熊 MiniMax M4 实现、主控逐单独立复跑；主控最终复核 contracts 15/15、server **378/378** 两遍、typecheck/build exit 0；构建产物 `dist/main.js` 只读冒烟 PASS（建团队 → 广播 → worker 真实驱动成员轮次 → 2 条自动回复 → 暂停/恢复/归档；`~/.nexuscore` 未创建）。**M3-FE 前端团队视图进行中**（FE-01 lib 层已派单；FE-02 UI、FE-03 真实浏览器交互待做）。**真实验收**：按 D-037 待用户确认后用其 ChatGPT Plus 账号（`codex`）做真实 harness 成员端到端。

- **进度（2026-12-18 夜 · 真实测试完成 + M4 启动）**：用户指示「开始真实模型测试」→ 完成首次 codex（`gpt-6-luna`/`effort=max`，D-037）真实团队全链验收：3 成员 4 任务链（设计→实现 Todo Studio→独立验收→审阅）41 分钟全部一次成功、主控独立复核通过；并行只读代码审查团队发现 15 条缺陷（高 3/中 9/低 3）全部修复复验（M3-BE-10..14 + M3-FE-04..06；全仓 **516 条测试全过** + 两套浏览器回归 40/40、62/62）。详见 `docs/VERIFICATION_REAL_TEST_1.md`、`docs/CODE_REVIEW_2026-12-18.md`。**打包评估**：当前仅 M0–M3 完成、无 Tauri 壳/安装包；用户确认「**按路线图做完再打包**」，首版需交付 **Win10/11 + Ubuntu 系安装包**（M6 增补跨平台目标）。**M4 启动**：用户答复 D-038（默认派单=均衡；并行写入隔离=Git worktree 优先；默认团队预算硬上限 **4 亿 token**、未知用量 1000 万 token 预留；M4 跨 harness 真测授权 `codex` + `cc-haha`）；主控设计 `docs/M4_SPEC.md` v1.0，首单 `M4-BE-01a`（契约追加）已派发。
- **进度（2026-12-18 晚 · M3 完成）**：**M3 工程闭环 ✅**（`docs/VERIFICATION_M3.md`）：M3-FE-01（renderer 81/81）→ 02a（hooks/侧栏团队区/创建/成员面板，86/86）→ 02b（任务板/消息收件箱/事件面板）→ FE-03 浏览器脚本首次主控实跑 20 PASS 后因脚本两处文案/字段误写失败 → FE-03-R 修脚本 → 主控复跑 **interact-teams PASS 40/FAIL 0**；**既有 interact.mjs 回归 PASS 62/FAIL 0**；全仓 `pnpm -r test` **479 条全过**（contracts 15 + server 378 + renderer 86）；`~/.nexuscore` 始终未创建。**待用户确认**：按 D-037 用其 ChatGPT Plus 账号（`codex`）做 M3 真实模型端到端验收（lead=mock + 成员=codex 的真实团队任务/自动回复）。之后进入 **M4**（跨 harness 成员 + 能力画像派单 + 预算预留 + 并发写入隔离）。

- **进度（2026-12-19 上午 · M4 完成 + 真实跨 harness 真测通过）**：**M4 工程闭环 ✅**（`docs/VERIFICATION_M4.md`）：后端 M4-BE-01a（契约 28）→ 01b/R/R2（迁移 v4 + 6 表，406）→ 02（画像，414）→ 03a/03b（派单引擎/自动派单/重派，424/430）→ 04（预算预留结算，440）→ 05（worktree/copy/write-lock/shared 隔离 + 合并/回滚，449）→ 05-R（无 workspace 团队回退 shared 回归修复，451）→ 06（文档）；前端 M4-FE-01（renderer 129）→ 02a/02b（派单/画像/预算面板 + 任务卡扩展）→ FE-03R/fix（`interact-m4.mjs` 首跑 51/1 后修复，53/53）；全仓 `pnpm -r test` **613 条全过**（contracts 28 + server 456 + renderer 129），浏览器回归 `interact-teams` 40/40、`interact` 62/62、`interact-m4` 53/53；主控逐单独立复跑。**真实跨 harness 端到端（D-038：`codex` + `cc-haha`）✅**：4 次运行（含修复重试）后最终 `RESULT ok=true`（120.9s）——balanced 派 cc-haha 实施（0.80）、切 quality 后 T2 自动派 codex（0.86），两任务各 1 次成功、worktree 均自动合并、独立 `node --test` 6/6、预算 used 152,316 / reserved 0 / 2 条 settled；真测中发现并修复 cc-haha 临时 `--settings` 注入（BE-07）、usage total 归一化（BE-08）、默认注册表漏传 cc-haha `dataDir`（BE-09；曾致真测间接创建 `~/.nexuscore/tmp` 空目录；清理被系统回收站工具拒绝（workspace 外目标），按红线未绕过，空目录仍留待用户手动删除；修复后不再写入）。**未验证/限制**：真实并发写入未并行真测；`dsh`/`mcode`/`claude-code`/`hermes`/`antigravity` 未逐个真实 E2E（不宣称四主力全部支持）；cc-haha 真实调用依赖本机 Grok OAuth 与本地代理 7899；codex 真测需代理环境（直连 chatgpt.com 超时）。**下一步：CT0**（CT 专项规格与技术验证），随后 CT1/CT2 → M5 → CT3/CT4/CT5 → M6 → CT6。

- **进度（2026-12-19 中午 · CT0 完成）**：**CT0 工程闭环 ✅**（`docs/VERIFICATION_CT0.md`）：主控冻结 `docs/CT0_SPEC.md` v1.0（Mission 数据模型、T06 权限/预算边界、T09 Fresh-Eyes 隔离、Runtime 抽离、迁移 v5 表清单）与 `docs/CT_ADAPTER_CAPABILITY_MATRIX.md`（如实标注：仅 `codex`+`cc-haha` 真实验证，resume 全部未真实续聊验证，其余 5 家仅静态/夹具）。实现由小浣熊 MiniMax M4 完成、主控逐单复跑：CT0-BE-01a（契约核心 8 模块 + 8 分区 21 错误码 + 预设/策略矩阵，contracts 50）→ 01b/01b-R（mission-budget/memory/review + `sessionViewSchema` 可选 `mission_id` + 冻结断言更新，63）→ 02a（迁移 **v5** 22 张 CT 表 + `sessions.mission_id` + 核心 Store CRUD + 会话可见性过滤 `include_mission=1`，server 464）→ 02b（其余 12 组 CRUD，473）→ 03（`NEXUSCORE_HOST` + 非回环无显式 token 拒绝启动 + 实际端口 + `GET /api/v1/runtime` + `runtime/server.json` 7 字段 + 独立子进程启动/重启恢复测试，476）→ 04（`API_v1.md` CT0 节 + README CT0 章节）。主控终验：`pnpm -r test` **668 条全过**（contracts 63 + server 476 + renderer 129）、双端 typecheck/build exit 0；主控独立用真实 `dist/main.js` 冒烟：启动 → `runtime/server.json` 实际端口/7 字段 → `/api/v1/runtime` 200 + 无 token 401 → mock 会话消息成功 → 杀自有 PID → 同数据目录重启（新 pid、会话与 15 条事件仍在）PASS。未验证/留后：使命路由/引擎/调度器/记忆/审查/使命 UI（CT1–CT5）；T06/T09 仅设计冻结（CT2/CT3 实现与自动化）；远程 TLS/多设备/离线通知（CT5/CT6）；CT0 无真实模型调用；`~/.nexuscore` 空 `tmp/` 残留仍待用户手动删除（本阶段未再写入）。**下一步：CT1（使命生命周期：独立使命列表/契约 API/周期与持久调度/状态机/暂停恢复停止/重启恢复与错过定时补偿；T01/T02/T03/T15）**。

- **进度（2026-12-19 下午 · CT1 完成）**：**CT1 工程闭环 ✅**（`docs/VERIFICATION_CT1.md`）：主控冻结 `docs/CT1_SPEC.md` v1.0（状态机、调度/租约/去重/错过补偿、占位周期执行器、恢复规则、9 端点、T01/T02/T03/T15 口径）。小浣熊 MiniMax M4 实现、主控逐单复跑：CT1-BE-01（契约：`wakePolicy.interval_seconds`、`cycle.cancelled` 共 31 事件、`ct/mission-api.ts` 7 schema、WS `mission.event`；contracts 73）→ 02a（`missions/service.ts` MissionService 生命周期/契约/事件/`beginCycle/checkpointCycle/completeCycle`、9 个使命路由、`mission.event` WS 广播、app 接线；server 488）→ 02b（`missions/worker.ts` MissionWorker：到期调度+去重键 `schedule:<id>:<scheduled_for>`、租约/`coalesced`/`cycle_in_progress`/`lease_expired`、占位周期 planned 检查点 + interval/agent_decides(3600)/manual_only 下次唤醒与 clamp、单条 active wake schedule、`recover()` 幂等；`listDueSchedules`；server 499）→ 02c（`mission-acceptance.test.ts` 4 条：T01 内部会话不进普通列表+使命独立恢复；T02 重复 tick 只一个主控周期+trigger 去重+client_request_id 幂等；T03 模拟崩溃→重启恢复 interruption/recovery 事件+错过 3 周期只补一次+不重跑已完成周期；T15 stop→archived 后 tick/wake 不新增、409、记录保留；server 503）→ 03（`API_v1.md` CT1 节 + README CT1 章节）。主控终验：`pnpm -r test` **705 条全过**（contracts 73 + server 503 + renderer 129）、双端 typecheck/build exit 0；主控独立真实 `dist/main.js` 冒烟：创建 201 draft（lead agent）→ start 200 ready → 默认 250ms worker 自动周期 1 完成（sleeping、active wake schedule interval 3600、next_wake_at 回填）→ events 6 条齐全 → stop 200 archived → 重启（新 pid）使命/最新周期/事件保留 PASS。未验证/留后：周期为确定性占位（不调用模型/不建任务/不读写记忆）；事件/监控/审批/预算刷新触发源与 waiting_approval/budget_blocked 进入条件留 CT2/CT4；时区仅存储；单进程内存定时器+SQLite 租约（多实例不做）；`recovery.completed` data 实现为 `interrupted_cycle_ids`（API 文档按实现）；`~/.nexuscore` 空 `tmp/` 仍待用户手动删除。**下一步：CT2（资源与授权：策略引擎/决策中心/预算池/自我改进档位；T04/T05/T06/T07/T08/T17）——开工前按 D-033 向用户确认 CT §20-4 预算细则与 §20-5 极限探索上限**。

- **进度（2026-12-19 下午 · NexusMemory 统一记忆引擎规范补入 + CT2 开工）**：用户提供《NexusCore · 统一记忆引擎（NexusMemory）技术补充规范》v0.1（已原文落盘 `docs/NEXUSMEMORY_SPEC.md`，用户指示「赶紧补上」）→ 已记 **D-040** 并修订本路线图（G13 专项、CT3 扩充为 NexusMemory 核心+Fresh-Eyes、CT4/CT5/M6 纳入 NM3–NM5、CT0 记忆模型标注为暂定将被其取代）。**CT2 已开工**：用户答复 CT2 前问卷记为 **D-039**（周预算每周一重置不结转；共享额度池全局先到先得；极限探索不设人为上限、上游账号额度用尽报错阻断等用户处理；未知用量保守预留标未知）；冻结 `docs/CT2_SPEC.md`；CT2-BE-01（契约追加）已派发执行，后续 02 策略引擎+决策中心 / 03 使命预算池 / 04 验收测试 / 05 文档。

- **进度（2026-12-19 傍晚 · CT2 完成）**：**CT2 工程闭环 ✅**（`docs/VERIFICATION_CT2.md`）：主控冻结 `docs/CT2_SPEC.md` v1.0。小浣熊 MiniMax M4 实现、主控逐单复跑：CT2-BE-01（契约：usage `grant`/`user_grant`、policy context/actor、decision create/query、budget patch/increase/view、事件 +`policy.denied`=32、5 响应 schema；contracts 83）→ 02（`missions/policy.ts` 策略引擎：9 硬规则→overrides→4×20 矩阵 + 永远审批不变量；`missions/decisions.ts` 决策中心：创建/列表/回复、版本/过期/防重放；`POST policy/evaluate`/decisions 路由与 `ct2.decisions` 接线；server 515）→ 03（`missions/budget.ts` 使命预算：frontier/lean 池、UTC 周一周周期、预留/结算/释放、未知用量保守结算、硬上限阻塞、`budget/increase` 与批准生效 grant、全局共享池 `sumGlobalLedger` 先到先得、`markUpstreamExhausted`；`GET/PATCH budget`、`POST budget/increase`；server 528）→ 04（`mission-authorization.test.ts` 6 条：T04 精益周额度不足→budget_blocked→申请批准→补偿周期；T05 增额只作用本使命/过期不可重放/重复回复 409 无二次 grant；T06 free_evolution 下 9 硬规则全 deny + `policy.denied` 计数；T07 independent_partner 提证据/替代方案但拒绝后仍不执行；T08 待决策不阻塞无关周期、无回复≠批准；T17 未知用量保守结算、frontier 无上限 available null；server 534）→ 05（`API_v1.md` CT2 节 + README CT2 章节；实际 7 个新端点）。主控终验：`pnpm -r test` **746 条全过**（contracts 83 + server 534 + renderer 129）、双端 typecheck/build exit 0；主控真实 `dist/main.js` 冒烟：预算 PATCH(hard 1000/soft 800/weekly)→越权 `system_source_self_approve` deny + `policy.denied`→publish requires_approval(release)→决策拒绝→增额申请 500 批准→hard 1500/soft 1200/granted 500→重复批准 409→事件 8 条齐全 PASS。未验证/留后：真实模型执行时自动预留/结算与任务级审批（CT4）；`waiting_approval` 自动进入；通知/审批 UI 与邮件（CT5）；daily/monthly 周期暂按 none、仅 tokens 计量强制；全局池配额分配 UI；记忆/审查（CT3/NexusMemory）；`mission.resumed` data 统一 `{mission_id, reason}`、`sumGlobalLedger` 含已结算 reserve、决策对 archived/completed 均 409 等偏差已记入验证文档；`~/.nexuscore` 空 `tmp/` 仍待用户手动删除。**下一步：CT3（NexusMemory NM0–NM2 + Fresh-Eyes 审查；开工前按规范 §16 向用户确认少量取舍）**。

- **进度（2026-12-19 晚 · CT3 完成）**：**CT3 工程闭环 ✅**（`docs/VERIFICATION_CT3.md`）：主控冻结 `docs/CT3_SPEC.md` v1.0 与 `docs/NEXUSMEMORY_NM0_CAPABILITY_MATRIX.md`，记 D-040/D-041；随后用户追加「调用其他 harness 要做好隔离」要求 → 记 **D-042** 并并入 CT3-BE-06/08。小浣熊 MiniMax M4 实现、主控逐单复跑：CT3-BE-01/01-R（`nxm/*` 5 模块 + 7 MEMORY 码，contracts **99**）→ 02（`memory/store.ts` 独立 `memory/memory.sqlite3` 7 表，server **543**）→ 03（`memory/service.ts` + `template.ts`，**558**）→ 04/04-R（记忆路由 + `/memory/tools/:tool` 工具桥 + app 接线；修复测试错误码与失败句柄挂起，**570**）→ 05（`memory/legacy.ts` 只读扫描/整批确认导入、`memory/injection.ts` 注入清单、`missions/fresh-eyes.ts` 零记忆审查 + 5 路由，**587**）→ 06（NM2 + D-042：`AdapterRunInput.memory_injection`、`memory/harness-control.ts` manifest、cc-haha 临时 settings 禁 autoMemory/autoDream + 前缀注入 + `CLAUDE_CONFIG_DIR`、codex `--disable memories -c features.memories=false` + `developerInstructions` + `CODEX_HOME`、runtime provider/reviewer/降级接线，**603**）→ 07（`API_v1.md` CT3 节 + README CT3 章节）→ 08（claude-code `CLAUDE_CONFIG_DIR` / mcode `MINIMAX_DATA_DIR` 隔离补强接入与测试，**610**）。**主控真实小额度 canary（D-041/D-042）✅**：cc-haha（turn1 7.1s / resume 6.1s，297 tokens，隔离 home 4 文件无 memory/）与 codex（用户一次官方登录在受管 CODEX_HOME；turn1 21.3s / resume 7.1s，316 tokens，隔离 home 114 文件，用户 `~/.codex/sessions` mtime 未变）均原样复述注入索引中的 canary 记忆标题/代号；manifest 记录两家的禁用开关/隔离目录/哈希且 `global_config_touched:false`。主控终验：`pnpm -r test` **838 条全过**（contracts 99 + server 610 + renderer 129）、server typecheck/build exit 0、真实 `dist/main.js` 记忆冒烟 **21 PASS/0 FAIL**（写入/幂等/索引/搜索/修订 CAS/敏感拒绝/视图/遗忘墓碑防复活/注入路由/重启持久化）；`~/.nexuscore` 无新写入（空 `tmp/` 仍留待用户手动删除）。**未验证/留后**：MCP/CLI 进程桥未接入（模型还不能直接调 `nexus_memory.*`，T01/T02 模型工具读写未真测）；预植原生记忆回归与 AutoDream/自动提取长程未测（T03 部分）；自动提取/AutoDream/预算（CT4/NM3）；管理 UI（CT5/NM5）；claude-code/mcode 隔离未真实登录实测；DSH/Hermes 经配置 home；antigravity 隔离 pending；此前真测留在用户默认目录的旧会话不自动删除（D-042 ⑤）。**下一步：CT4（含 NM3 自动提取/AutoDream/预算、NM4 团队/使命/身份整合、Lead 动态规划/真实执行/任务级审批/自动预留结算；开工前按 D-033/D-041/规范 §16 确认 AutoDream 默认与限额等）**。

- **进度（2026-12-19 晚 · 可替换 UI 包系统完成 + CT4 进行中）**：用户追加要求「UI 做成可替换式、可导入 UI 包替换加载、能改变整个显示框架/路径、可加启动动画、实时动态加载，并给出制作文档」→ 记 **D-045**，主控冻结 `docs/UI_PACK_SPEC.md`（UI Pack SDK/Protocol v1 制作指南）。用户同时指示实现通道切回 **MiniMax Code 内 `task` 子代理**（**D-043**），并按 D-044（AutoDream 默认开不设额外限额；自动提取默认开、按价值触发并入预算）开工 CT4。**UI 包系统 ✅**：UIP-BE-01（`contracts/ui-pack.ts` + `UI_PACK` 分区 3 码，contracts 131）→ 02（`apps/server/src/ui-packs/{zip,service,sdk-source}.ts`：纯 `node:zlib` ZIP 解析/stored+deflate/zip-slip/符号链接/可执行后缀/限额校验、目录导入与 `source_path` 热重载、generation 递增、免鉴权只读资源服务（CORS/no-store/nosniff）与官方 `nexus-ui.js` SDK、管理路由；server 689）→ 03（renderer `host.html` + `src/host/{HostApp,bridge,events,host.css}`：极薄加载器、沙箱 iframe（外部包无 allow-same-origin）、postMessage Bridge（RPC 白名单/拒绝 `/api/v1/ui-packs`、60s 超时、2MiB/8MiB 限制、包级 storage、事件订阅转发、宿主能力）、看门狗恢复条、1.5s 轮询热切换/重载、`?manager=1`/`Ctrl+Shift+U`/`Esc` 包管理器（ZIP/目录导入、激活/重载/删除/恢复默认）；renderer 156，`dist/host.html`+`dist/index.html`）→ 04（`examples/ui-packs/hello-pack/` 示例包：启动动画/自有 hash 路由/动态 import/storage/REST/事件；`ui-pack-example.test.ts` 4 条；`API_v1.md` UI Pack 节 + README 章节；server 693 两遍全绿、renderer 156、contracts 131）。**主控真实浏览器端到端冒烟 ✅ 19 PASS/0 FAIL**（无头 Edge + Vite dev + 真实后端）：Host 加载内置包 → API 导入/激活 hello-pack 后 1.5s 内热切换 → 沙箱内 SDK 握手/启动动画/home 渲染/包级 storage/自有路由经 Bridge 调 `/api/v1/sessions`/动态 `import()`/`openManager()` → `reload` 热重载 gen2 → 切回内置包重新渲染；证据 `.dispatch/verify/ui-pack-browser-smoke-out.txt`。**CT4 进行中**：已验收 CT4-BE-01（lead-plan/agent binding/review disposition/nxm experience/automation 契约，contracts 131）→ 02（记忆库 v2：jobs/dreams/settings + experience 列，server 619）→ 03（`memory/provisioning.ts` + `missions/agents.ts` 身份绑定/换绑/使命团队/作用域供给 + agent 路由，630）→ 04（NM3 `memory/{model-runner,automation}.ts`：价值触发提取、AutoDream 阈值/CAS 合并归档/回滚/预算/暂停跳过/取消/恢复、automation 路由与 mock 标记，651）→ 05（审查发现 disposition + 沉淀 mission 记忆，657）；证据均在 `.dispatch/verify/CT4-BE-0*-MC-*.txt`。待做：CT4-BE-06（真实周期执行器 executor/worker/app 接线，工单已写）、07（CT4 验收 T11/T12/T13/T16/T17/T18）、08（文档）；随后写 `VERIFICATION_CT4.md`。`~/.nexuscore` 未新增写入；UI pack 全程使用临时 dataDir。

- **进度（2026-12-19 夜 · CT4 完成）**：**CT4 工程闭环 ✅**（`docs/VERIFICATION_CT4.md`）：CT4-BE-06（`missions/executor.ts` 真实周期执行器：Lead 提示词含 `NEXUSCORE_LEAD_PLAN_V1` 与 `leadCyclePlanSchema`、预算 reserve 200000→provider/未知保守结算、memory_updates/decisions/budget_increase_request/团队任务应用、目标评估策略表、失败/`upstream_quota`/`budget_exceeded` 路径、checkpoint 幂等与阶段间暂停复查；`missions/service.ts` +`syncWakeSchedule`/`failCycle`/`completeMission`；`missions/worker.ts` 注入异步 `cycleExecutor`，缺省/stub 回退 CT1；`adapters/mock.ts` +LEAD 标记；`mission-executor.test.ts` 16 条；server 709）→ 07（`mission-ct4-acceptance.test.ts` 6 条：T11 跨 harness 持久成员 + 审查会话独立；T12 换绑保留身份与授权记忆；T13 策略分支；T16 并发/重放幂等；T17 上游耗尽 + 未知用量保守预算；T18 5 周期长跑无泄漏；server 715）→ 08（`API_v1.md` CT4 节 + README CT4 章节）。主控终验：全仓 `pnpm -r test` **1002 条全过**（contracts 131 + server 715 + renderer 156）、server/renderer typecheck/build exit 0、`dist/host.html` 与 `dist/index.html` 均在；**主控真实 `dist/main.js` CT4 冒烟 17 PASS/0 FAIL**（mock lead 标记驱动真实 executor 完成首周期、事件/预算、Agent 换绑、记忆写入/索引、AutoDream 手跑报告、重启保留）；**UI 包真实浏览器冒烟 19 PASS/0 FAIL**（见上一条）。**未验证/留后**：CT4 未做真实模型周期 E2E（脚本化/mock；真实多周期模型执行需用户在场并授权，lead 默认 harness mock，真实使用需配置 `options.ct4.lead` 或 `NEXUSCORE_CT_LEAD_HARNESS`）；MCP/CLI 进程桥未接入；自动提取为确定性启发式，普通会话提取不扣使命预算；跨使命迁移审批未做；通知/审批 UI 与记忆管理 UI 留 CT5；`~/.nexuscore` 空 `tmp/` 仍留待用户手动删除。**下一步：CT5（含 NM5 记忆管理 UI/设置/导入导出/接管状态、会话记住/忘记/无记忆按钮、通知与审批 UI、使命工作空间/决策中心、MCP/CLI 桥评估与跨使命迁移审批；开工前按 CT §20 确认通知审批渠道/超时/复议、长期团队继承范围等）→ M5 → M6（Tauri 2 + Win/Ubuntu 安装包）→ CT6**。

- **进度（2026-12-20 上午 · CT5/M5/M6/CT6 全部完成 + 开源发布）**：**收尾阶段全部工程闭环 ✅**：**CT5**（`docs/VERIFICATION_CT5.md`：FINAL-BE-01 契约 ct5/ct6 + 错误码（contracts 150）→ CT5-BE-02 通知中心（仅软件内，D-046 ①）、会话记忆设置（记忆库 v3）、记忆导出导入/规则提案/授权列表、Fresh-Eyes 列表路由（server 736，主控连跑两遍全绿；4 处既有迁移版本断言随 v3 更新为 `[1,2,3]`）→ CT5-FE-01 使命工作空间/统一记忆管理/通知面板/会话记忆条（renderer 182））；**M5**（`docs/VERIFICATION_M5.md`：M5-FE-02 设置工作空间 6 标签、首次向导、Ctrl/Cmd+1..4 快捷键、本地性能自测（renderer 216，17 文件）；主控独立复跑 typecheck/test/build 全过）；**M6**（`docs/VERIFICATION_M6.md`：Tauri 2.11.1 离线壳 + 本地同源网关（13 条测试含远程模式）、Windows 未签名 NSIS 安装器 + 便携 zip（`scripts/package/build-windows.ps1` 实跑产出）、静默安装/启动/卸载/数据保留实测通过；Linux `.deb`/AppImage 交付脚本+CI（本机无虚拟化/WSL/Docker 未本地产出，D-046 ④）；中文手册/许可清单/打包文档）；**CT6**（`docs/VERIFICATION_CT6.md`：Agent 派生与显式继承、改进提案（仅人工审批不自动应用，D-035）、使命洞察，主库迁移 v6（server 751；3 个既有 store 版本断言最小更新）；远程部署网关远程模式 + Tauri `remote.json` + systemd/Caddy/Nginx 样例 + install/upgrade/uninstall 脚本 + `docs/REMOTE_DEPLOY.md`）；**主控终验**：全仓 `pnpm -r test` **1117 条全过**（contracts 150 + server 751 + renderer 216）、`pnpm -r typecheck` 与 server/renderer build exit 0；真实浏览器端到端冒烟 `ct5-browser-smoke.mjs` **49 PASS/0 FAIL**（工作空间条/使命契约/决策批准/通知中心/记忆管理/设置 6 标签/会话记忆条/通知跳转）；M5 性能实测 **10 PASS/0 FAIL**（本地 REST P95 1.5–2.4ms；UI 操作 P95 16.5–63.8ms，全部 <150ms，无头 Edge 开发机口径）；**UI 包云端制作文档**：`docs/UI_PACK_CLOUD_AGENT_HANDBOOK.md` + 云端制作包 `dist-docs/UI_PACK_cloud_agent_bundle_v1.0.zip`（含 `UI_PACK_SPEC.md`、任务提示词模板、`hello-pack/` 示例）。**未验证/留后**：真实模型多周期 CT4/CT5 E2E 未跑（mock/脚本）；MCP/CLI 工具桥未接入；通知仅软件内；Linux 包未本机产出/CI 未实跑；systemd/反代/远程脚本未在真实远程服务器执行；未签名/无自动更新；M5 搜索/会话归档/项目模板/可复用团队模板未实现；`~/.nexuscore` 空 `tmp/` 仍待用户手动删除。**开源发布**：`changtian2248/NexusCore`（公开仓库，许可证 **GPL-3.0**，见 `LICENSE`）。

---

## 里程碑总表

| 阶段 | 主题 | 主要产出 | 验收门槛（摘要） |
|---|---|---|---|
| **M0** | 事实阶段 | `docs/HARNESS_SHAPES.md`、`docs/ENV_INVENTORY.md`、`docs/LICENSE_BOUNDARIES.md`、探测脚本与证据 | 四个主力的真实入口、参数、输出与失败形态有证据；未验证项明确列出；付费测试事先授权 |
| **M1** | 骨架 + 单 harness 单会话 | 仓骨架、本地服务（HTTP+WS）、SQLite、统一事件模型、适配器接口、首个适配器（cc-haha）、前端壳与流式会话页 | 真实启动、流式响应、持久化、续接、取消、错误处理；受保护目录快照前后不变 |
| **M2** | 统一事件模型 + 多 harness 同屏 | 其余主力适配器、事件归一化与 usage 归一化、引擎锁定、会话同屏、故障隔离、断线游标补齐 | 多 harness 会话同屏且各自模型/状态正确；单执行器故障不影响其它 |
| **M2.5** | 安装中心与备份中心（后端，用户追加） | 首次上手只读检测、一键安装任务（官方/npm 源 + 用户确认）、通用多版本槽位、按 harness 备份/恢复（默认不含密钥、含密钥加密、恢复预览 + 预备份、导出导入） | 后端服务与测试通过；界面在 M5 接入 |
| **M3** | 团队运行时 | 任务板 DAG、成员、信箱（点对点+广播+游标+隔离修复）、生命周期、父子会话约束、WS 团队事件、团队 UI、崩溃恢复与安全重试 | 两个以上持久成员多轮通信；点对点与广播真实投递；暂停恢复、崩溃重启、安全重试可验证 |
| **M4** | 跨 harness 成员 + 画像派单 | 成员多 harness、能力画像（可编辑+实测分离）、派单解释、预算预留、并发写入隔离、产物与集成、检查点回滚 | 两个不同 harness 真实成员协同完成同一项目任务；画像与预算影响派单；并发写入不互相覆盖；四个主力逐个过 E2E |
| **M5** | 设置、槽位、额度与体验 | 各 harness 配置页、模型/effort/权限选择器、DSH 多版本槽位 UI、额度/预算面板、搜索/快捷键/通知/主题/归档、性能测量 | 各自配置可用、槽位隔离正确、不可用项有明确原因、本地操作 P95 < 150ms 有测量记录 |
| **M6** | 打包与交付 | 自带源码安装器、可复现构建脚本、依赖与许可清单、中文手册、测试报告、已知限制 | 验证安装、启动、更新/卸载、数据保留；新机器可复现构建 |

---

## M0 · 事实阶段（静态优先；真测由用户主导 / 授权）

> 依据 D-016：开发期不花额度。M0 拆两块——**A. 静态事实**（立即做，不消耗额度）与 **B. 真实探测**（等用户指定账号/模型或用户亲测，场景要完整）。

**目标**：把"猜测"换成"证据"；静态能拿到的先拿全，拿不到的标【待真测】并配好探测脚本，不阻塞 M1 骨架开发。

### M0-A · 静态事实（不消耗模型额度）
1. 逐个静态核对七个执行器的 headless 形状（四个主力优先）：
   - 可执行入口（bin 名、真实入口文件、`.cmd` 还是 `.exe`）；
   - headless 调用 argv（一字不差；prompt 走 stdin / argv / `@文件`）；
   - 输出流格式与**全部事件类型 + 字段名**；
   - 会话 id 从哪拿、续接怎么传回；
   - 模型 / effort / 权限 / 审批参数；
   - 无凭据或未登录时的失败形态；
   - 怎么判断"已安装"和"版本"（**不执行 `--version`**，读 `package.json` / 文件元数据）。
2. 隔离勘察（产物只进工作区 `.probe/`，不装全局运行时、不执行 `--version`）：
   - **dsh**：npm 安装 `@deepseek-ai/dsh` 到 `.probe/`，读 `package.json` / 源码 / 文档，核对 `lib/bin.js`、多版本槽位、stdin prompt、临时 overlay 注入、权限参数版本门控、NDJSON 事件表；
   - **minimax-code**：npm 安装 `@minimax-ai/code` 到 `.probe/`，静态确认 `mcode exec --input - --input-format json --output-format stream-json` 参数与事件字段（旧规范里的字段是反推猜测，必须重新核对）；
   - **cc-haha**：以任务书 §5.2、本机 `cc-haha CLI 使用手册.md`、前项目跑通的调用脚本为准，静态核对 sidecar `cli` 入口与 stream-json 事件类型（不复制来源不明代码）；
   - **Hermes**：只读查看旧工作区 `unpacked/runtime` 与相关文档，确定候选 headless 入口；
   - **codex / claude-code / antigravity**：读已安装包 / 文档（本机有 codex、agy 1.5.32）与任务书 §5.3–5.5。
3. 产出：
   - `docs/HARNESS_SHAPES.md`：七家逐项填写，每条结论标【静态确认】或【待真测】；
   - `scripts/probes/`：可重复执行的探测脚本（注入隔离临时数据目录；用户授权后跑一次即可收集真实形状）；
   - `docs/ENV_INVENTORY.md`（安装位置、登录状态只记存在与否）、`docs/LICENSE_BOUNDARIES.md`（合法接入边界、被封/未登录的官方处理路径）；
   - `scripts/verify/` 受保护路径快照守卫。

### M0-B · 真实探测（用户主导 / 用户指定账号与模型后授权；不阻塞 M1）
- 用户查看各账号剩余额度后指定用哪些账号/模型测试，或用户亲自跑 `scripts/probes/`；
- 测试任务是完整真实的（例如让执行器实际开发一个小游戏并交付），不以"只回复 OK"式 ping 作为验收依据；
- 真实调用的脱敏证据（事件样本、会话 id、失败形态）回填 `docs/HARNESS_SHAPES.md`，实际消耗记范围与量级，不记凭据。

验收（对应 §21 M0）：
- 四个主力 harness 的真实入口、参数、输出与失败形态有证据（静态确认项 + 用户授权后的真测项）；未验证项明确列出；
- 真实付费测试均事先获得用户授权并记录范围与消耗；
- 原生订阅/接口许可边界有记录。

---

## M1 · 骨架 + 单 harness 单会话跑通

**目标**：一条真实链路从 UI 到执行器再到 SQLite 完整跑通。先选 **cc-haha**（本机已装、已登录、本机调用形态在前项目验证过）。开发期按 D-016 用 **mock 执行器 + 真实 cc-haha 适配器代码** 做自动化验证；真正调用模型的端到端验证等用户指定账号/模型或亲自执行时补上并记录证据。

后端（grok-4.7）：
- 仓骨架与依赖锁文件；本地服务仅监听 127.0.0.1 + 会话令牌；HTTP API + WebSocket；错误码命名空间（如 `NXC-<域>-<码>`，域含 AUTH / ENGINE / SESSION / TEAM / BUDGET / PROTO / VALIDATION）；结构化日志（脱敏、可导出）。
- SQLite schema 与迁移机制；会话表（含 `harness / harness_locked / harness_session_id / harness_slot / harness_profile` 等字段）；事件日志带单调序号。
- 版本化适配器接口：`detect / spawn / 事件归一化 / resume / cancel / 权限 / 模型目录 / 配置（只读）`；能力矩阵数据结构；适配器隔离（不兼容即隔离该适配器，其它继续可用）。
- 统一事件模型 v1（turn / item 流：文本增量、推理、工具调用、工具结果、usage、状态、错误、会话 id）；真实脱敏事件样本做契约测试。
- cc-haha 适配器：sidecar `cli` 子命令、临时 `--settings` 注入 provider、`-p` 传 prompt（长 prompt 走 `@临时文件`）、stream-json 解析、会话续接、取消（进程树可靠终止）、错误映射。
- 临时凭据文件权限收紧、用完即删、清理失败记非敏感告警。

前端（MCode 子代理）：
- React + Vite + TS 工程；桌面客户端式布局骨架（侧栏：项目/会话；主区：会话流；后续扩展右栏）。
- 新建会话：选 harness（草稿可选）、模型、effort、权限；首轮后锁定并给明确提示。
- 流式渲染（增量合并、虚拟化列表）、工具调用卡片、错误友好展示（给出原因/影响/下一步）、断线重连带游标补齐。
- 中文文案集中管理。

验收（对应 §21 M1）：
- 至少一个合法可用的执行器完成真实启动、流式响应、持久化、续接、取消、错误处理；
- 写库与重启后 resume 验证；取消后无遗留后台进程；
- 测试后受保护目录快照不变；
- 负向：未安装/未登录/协议错误的错误分类正确。

---

## M2 · 统一事件模型 + 多 harness 会话同屏

后端：
- 其余主力适配器：dsh（多版本槽位、stdin prompt、临时 overlay 目录整体清理、版本门控的权限参数）、Hermes、minimax-code；按 M0 证据实现，未验证处标注。
- codex / claude-code / antigravity 适配器（按可验证程度推进；antigravity 必须优雅显示未登录/被封，绝不 500）。
- 会话列表投影不剥上层字段；全 harness 会话同屏（不做 harness 过滤）；引擎锁定规则（草稿可换、首轮后锁定并明确报错）；usage 归一化（区分首次/缓存、增量与累计、`unknown`）。

前端：
- 同屏会话列表（所有 harness 混排，带 harness 徽标、模型、运行状态）；
- 按 harness 能力动态显示模型/effort/权限/专属设置，未支持能力明说原因；
- 断线重连、事件去重渲染、单适配器故障隔离呈现。

验收（§21 M2）：多 harness 会话同屏、各自正确显示模型与运行状态；引擎锁定、断线重连、usage 归一化、单执行器故障隔离通过测试。

---

## M2.5 · 安装中心与备份中心（后端服务；用户 2026-12-17 追加）

> 在 M2 适配器接齐后、M3 之前落地后端服务与契约（前端界面在 M5 集中呈现）；目标是让「普通用户首次上手」和「按 harness 备份 / 迁移」都不依赖命令行。

后端：
- **首次上手检测**：只读扫描本机各执行器并返回清单（已安装 / 版本 / 可用性 / 是否可一键安装 / 需手动 / 被限制）；不执行 `--version`、不读取凭据值、不安装任何东西。
- **通用多版本槽位**：把 dsh 的槽位思路推广为通用模型 `<data_dir>/harness/<harness>/slots.json`（`{ id, version, root, data_dir?, label?, source, installed_at, ... }`，兼容现有 dsh 格式）；同一 harness 可装多个版本/槽位，会话创建时选 `harness_slot` / `harness_profile`；提供槽位列表、只读健康检查、体积统计、删除 / 重建。
- **一键安装任务**：只走官方 / npm 等受支持来源（dsh、mcode、claude-code、codex 可 npm 安装到 NexusCore 管理的槽位目录；hermes、cc-haha、antigravity 按官方渠道能自动则自动，否则给出明确手动步骤与官方链接，不绕过授权）；**安装前必须由用户确认**（来源、包名、版本、预计磁盘）；异步任务 + 进度（WS 事件）+ 取消 + 失败分类（网络 / 磁盘 / 校验 / 权限）；安装脚本默认不放行未知 postinstall；不全局安装、不写用户真实配置目录。
- **备份中心（详见 `docs/BACKUP_SPEC.md`）**：范围 = 全量（所有 harness + NexusCore 自身设置）或勾选一个/多个 harness（可细化槽位/Profile）。三种内置预设 + 自定义 + 用户自定义预设：**轻量（仅设置，不含技能/密钥；dsh 例外含插件清单+设置）**、**标准（+ 技能 + 记忆，记忆仅 harness 具备时）**、**完整（全部含密钥，强制密码加密）**；所有预设带独立「包含会话记录」开关（默认关，显示预计占用，可全选/勾选，流式压缩）。dsh 插件按槽位记录 `name@version` + 插件设置，恢复时联网重装再回填。归档 `<data_dir>/backups/<id>.nxcbackup`（最小外层头 + manifest + sha256 清单 + payload）；含密钥强制 AEAD + 内存硬 KDF 整包加密（口令不落盘/不写日志/不可找回，口令错或篡改拒绝）；不含密钥的备份字段级剔除并在清单标注 skipped。
- **恢复 / 导入**：恢复分两步——先预览（内容、版本、覆盖项、将写入路径、差异），确认后执行；恢复前自动生成当前状态预备份；外部真实配置写回需明确授权并保留 `.bak`；支持导入外部归档；失败可回退到预备份。
- 测试：只用临时目录 + 假安装源/假执行器，不真实下载大包、不执行真实 harness；覆盖首次检测、安装任务状态机/取消/失败分类、多版本槽位并存、备份不含/含密钥（加密可解、口令错拒绝）、恢复预览与预备份、导出导入。

验收：首次检测只读无副作用；一键安装经用户确认后在隔离槽位完成并出现在可选列表；同一 harness 两个版本并存且可分别用于会话；单 harness 备份→删除→恢复后会话与配置一致；含密钥包必须口令才能恢复；测试不触碰用户真实目录。

---

## M3 · 团队运行时

后端：
- `teams/`：board（DAG 禁止环、依赖未满足不执行、状态机 `pending/blocked/ready/running/paused/review/succeeded/failed/cancelled`）、lifecycle、mailbox（点对点 + 广播 = 一个 feed item + 每收件人独立投递行；`seq` 游标、`delivered_at`、校验失败隔离 + `repair()`；message id、去重、确认、至少一次投递 + 接收端幂等）、storage（事务写入、事件日志 + 序号）、validation、workers。
- 成员实体（`idle/running/waiting_approval/waiting_message/suspended/unavailable/failed/stopped`）与执行尝试实体（`queued/starting/running/interrupted/succeeded/failed/cancelled/unknown`）分离；成员配置带 harness / 供应商 / 槽位 / profile / 模型 / effort。
- 父会话约束：一个父会话同时只有一个活动团队；`parentSessionId` 不匹配 403（注意新错误码命名空间）。
- 团队事件 WS 推送；持久化恢复：重启核对真实子进程与原生会话状态，无法确定标 `unknown` 进核对流程；区分崩溃/断电/网络/退出/无响应/审批等待/额度耗尽；有上限退避重试 + 每次重试新执行尝试；取消用平台可靠进程树终止；无输出超时、最大执行时限、审批等待策略。
- 成员消息注入遵循"可安全接收的边界"，不假装所有 CLI 支持运行中 steer。

前端：
- 团队视图：lead、成员、任务板（依赖关系、状态、负责人、可写范围、验收标准、产物）、成员间通信、执行状态、工具调用、产物、用量信息；可单独给成员发消息、暂停、取消、重新派单、调整后续任务执行器。

验收（§21 M3）：至少两个持久成员可多轮通信，点对点与广播均真实投递；任务依赖、权限、消息去重、暂停恢复、崩溃重启及安全重试可验证。

---

## M4 · 跨 harness 成员 + 能力画像 + 派单（产品灵魂）

后端：
- 团队 worker 驱动多 harness 成员；跨 harness 成员在同一项目中协作。
- 能力画像数据模型：初始来自任务书 §1.3，可编辑/覆盖/恢复默认；实测采样与主观评价分开存（样本数、时间、版本、可信度）；记录 token（普通输入/缓存读写/输出/推理，能区分时）、耗时、工具调用、失败重试、验收、返工、费用口径；缺失标 `unknown`。
- 派单层：确定性约束筛选（安装/登录/工具/权限/模型/可用性/上下文/额度/依赖）→ 按任务类型在质量/成本/速度排序 → 说明推荐与排除理由；用户锁定优先；策略可编辑（质量优先、均衡、预算优先、保留旗舰额度、手动指定）。
- 预算：原子预留、软/硬上限、暂停新工作并交用户决定；共享订阅池统一计算。
- 并发写入隔离：优先 Git 分支 + worktree；非 Git 用隔离副本或写入锁 + 快照；不强行 `git init` / 覆盖用户仓库；只读成员不可强制只读时标注；成员提交 diff / commit / 测试 / 风险说明；集成顺序合并 + 跑测试；冲突记录文件与双方修改；检查点与回滚仅 NexusCore 记录过的改动；不 `reset --hard`、不 force push。
- 评估：小规模任务集 + 可复现评测记录（经用户批准的预算内）；画像更新可预览、手动采纳或回滚。

前端：
- 派单解释 UI、画像编辑与恢复默认、预算面板、产物对比、任务产物引用、成员调整/重新派单/执行器切换（显式交接）。

验收（§21 M4）：至少两个不同 harness 的真实成员完成同一项目中的协同任务；能力画像和预算影响派单；并发写入不互相覆盖；**四个主力执行器逐个通过核心端到端验证后才可宣称全部支持**。

---

## M5 · 设置页、槽位、额度与体验

- 各 harness 各自配置：默认只读探测外部真实配置；NexusCore 自有 Profile 与覆盖配置可编辑；真实外部配置变更需明确授权、预览、备份。
- 「模型 / 供应商 / 技能」布局重做；模型选择器 + harness 选择器；权限与专属设置按实际能力显示。
- DSH 单一入口 + 多版本隔离槽位 UI（0.1.x / 0.2.x / 0.3.x / 0.4.x 等各自 `DSH_HOME` 与插件目录；创建对话时下拉选择版本槽位与 Profile；0.1.x 上只读成员不受限必须标注）；「版本 + 插件集」可备份/重建。
- **首次上手向导（G11，接入 M2.5 后端）**：首次打开自动只读扫描并展示本机执行器清单（已安装 / 未安装 / 可一键安装 / 需手动），一键安装按钮（确认后走安装任务，显示进度、取消与失败原因）、推荐起步配置；不静默安装。
- **执行器安装中心 UI（G11）**：每个执行器管理多个版本槽位（安装指定版本、查看占用、健康检查、删除 / 重建、日志摘要）；版本选择器按槽位能力动态展示。
- **备份中心 UI（G10，接入 M2.5 后端，详见 `docs/BACKUP_SPEC.md`）**：新建备份向导——选范围（全量 / 勾选一个或多个 harness，可细化槽位）→ 选预设卡片（轻量 / 标准 / 完整 / 我的预设 / 自定义，每张卡片显示包含项、是否需密码、预计大小）→ 可选「包含会话记录」（默认关，显示预计占用，可勾选部分会话）→ 含密钥时设密码（两次输入、强度提示、忘密码警告）→ 执行（进度、可取消）→ 完成页（大小/耗时/清单/导出）。自定义编辑器 +「另存为我的预设」。备份列表：时间、范围、预设、大小、是否含密钥/会话；操作：恢复（预览→确认→自动预备份）、导出、导入、删除。
- 额度/预算面板（官方 / 手填 / 推算 / 未知；重置时间、共享池、余额与按量费用；不抓私有接口）。
- 体验：搜索、快捷键、通知、主题、会话归档、项目模板、可复用团队模板；避免三四十插件的沉重系统。
- 性能测量：以用户 Windows 办公本为验收环境，普通本地操作 P95 < 150ms（不含真实网络/CLI 调用），报告实测值。

验收（§21 M5）：各自配置、模型与权限选择、DSH 版本槽位隔离、额度面板、用户交互及实际性能验收通过；不可用项有明确原因。

---

## M6 · 打包与交付

- 自带源码的干净安装器（方案在 Q-001 确认）；**跨平台首版目标（用户 2026-12-18 夜指定）：Windows 10/11 安装包（NSIS/MSI）+ Linux Ubuntu 系安装包（.deb/AppImage）**；可复现构建脚本；依赖与许可清单；版本与更新机制。
- 中文使用手册（安装、首启、配置各 harness、建团队、故障排查、已知限制）。
- 测试报告汇总与已知限制；验证安装、启动、更新/卸载、数据保留行为。
- 交付前负向场景全覆盖：未安装/未登录/403、协议错误、额度不足、并发冲突、工具审批拒绝、进程被杀、网络断开、数据迁移失败、应用重启。模拟测试只用于故障注入，不替代真实适配测试。

验收（§21 M6）：源码、依赖清单、可复现构建脚本、干净安装器、中文手册、测试报告及已知限制完整；安装/启动/更新/卸载与数据保留验证通过。

---

## CT 专项 · 持续思考模式（用户 2026-12-18 追加，G12；**可延期但必须做好**）

> 需求与架构基线：`docs/CT_DESIGN.md` v0.1（【已确认】不偏离、【设计建议】可优化须记理由、【待确认】问用户或取保守默认，见 D-033）。
> 定位：**核心功能**，不替代 M3/M4 的主线（先保证基础执行器与团队运行时可靠）；依赖自研团队运行时（M3）、适配器能力矩阵（M2）与预算（M4）。每阶段独立验收，验证记录写入 `docs/VERIFICATION_CT<N>.md`。**普通会话列表不出现使命内部会话**；控制平面不依赖模型自觉；**未经授权不得消耗真实用户订阅/额度**。

| 阶段 | 交付 | 主要验收条件 |
|---|---|---|
| **CT0** 规格与技术验证 | Mission 数据模型、权限与预算边界、适配器能力矩阵（原生会话恢复 / 隔离 / 用量统计的真实能力）；契约 v1 **向后兼容追加**（missions/cycles/schedules/memory/decisions/budget 类型与错误码）；**Runtime 抽离为可独立部署的无界面后台服务**（D-034：桌面端 + 本地后台服务 + 远程服务器/NAS 首发都支持）；已确认产品决策落档：部署 D-034、自我改进边界 D-035（四层都实现、档位由用户起初设置决定、默认保守）、交流语义 D-036（自然语言自动识别 + 关键操作按钮确认） | 能力矩阵如实标注；契约与测试；无越界改动；T01/T06/T09 所需隔离与拒绝机制设计冻结；Runtime 可脱离桌面进程独立启动与恢复 |
| **CT1** 使命生命周期 | 独立使命列表、使命契约、运行周期（Cycle/Task）、持久调度（定时/事件/人工/监控 + 冷却/退避/去重/租约）、状态机（DRAFT/READY/RUNNING/SLEEPING/WAITING_APPROVAL/BUDGET_BLOCKED/RECOVERING/PAUSED/COMPLETED/ARCHIVED）、暂停/恢复/停止、重启恢复、错过定时补偿 | T01 普通列表不出现使命内部会话；T02 到期正确触发、重复触发只产生一个有效主控周期；T03 崩溃/重启/错过定时从检查点恢复不重复已完成副作用；T15 停止后不再新增未获准调用/唤醒 |
| **CT2** 资源与授权 | 三维预设（决策权限：严格监督/协作托管/自主运营/自由演化；行为倾向：忠实执行者/独立合伙人/批判型专家/探索型创造者；资源策略：极限探索 Frontier/精益演进 Lean）、策略引擎（程序强制拒绝越权/超预算）、预算池、额外预算申请与审批、决策中心（暂停/改目标/撤销权限不依赖模型理解）、异步决策审批流 | T04 精益模式周额度不足停止超预算派发并记录原因/提交申请或推迟；T05 批准只对使命/额度/周期生效、过期批准不可重放；T06 高自主下越权仍被控制平面拒绝；T07 独立合伙人可提交证据与替代方案但不得执行明确禁止动作；T08 等待重大决策时无关获准任务可继续、无回复不视为批准 |
| **CT3** 长期记忆与独立审查（**含 NexusMemory NM0–NM2，D-040**） | **NexusMemory 统一记忆引擎**（`docs/NEXUSMEMORY_SPEC.md`）：NM0 七家注入与原生记忆禁用能力矩阵（`verified/documented/pending` 如实标注）、NM1 统一记忆服务（独立 `memory/memory.sqlite3` 权威数据 + 可重建 Markdown 视图 `views/<scope_id>/MEMORY.md`；四类记忆 user/feedback/project/reference；作用域 user/project/team/agent/mission 稳定 UUID；索引常驻受 Token 预算收紧 + 正文按需读取；显式 upsert 与去重；CAS/revision/幂等/权限/审计/敏感信息过滤/tombstone 遗忘；统一工具协议 `nexus_memory.index/search/read/upsert/forget/propose_rule` 走 MCP/受控本地桥；本地假执行器 E2E；失败不回退原生记忆）、NM2 先接入 cc-haha + codex 并如实记录其它家接管状态（原生记忆 canary 隔离、注入 manifest/回滚/受控 Profile；无法证明关闭则标「不完全接管」）、**Fresh-Eyes Review**（全新无历史临时子代理盲审、**零历史记忆**、不可调用记忆工具、报告先落盘、隔离限制如实降级标注，无法保证隔离不得标独立审查员）、外部研究与反馈处理（反馈作为数据、防提示注入） | CT03 关键项（规范 T01–T20 中相关项）：T01/T02 跨 Harness 读写同一授权记忆（已接入家）；T04 显式记住幂等；T07 超大索引守预算；T08 并发写不静默覆盖；T09 未授权读写搜导出全拒；T10 盲审零历史 canary（含原 T09 盲审隔离）；T12 遗忘不复活；T14 反馈恶意指令不越权；T16 不存密钥/不因正文扩权；T17 重启恢复；T19 受保护路径守卫；T20 关闭统一记忆后受管环境不读不写；原有 CT 验收（T10/T14/T19/T20 审查/反馈/研究留痕、凭据不泄露与跨使命隔离）继续有效 |
| **CT4** 使命循环与跨 Harness 团队 | 主 Agent 动态规划（非固定流水线）、持久成员跨 harness 协作、目标评估（提前达标/进度落后不同策略）、任务交付与验收、执行器无关的身份（`agent_id`，换模型/Harness 保留身份与授权记忆）、并发预算与外部副作用幂等 | T11 跨 harness 持久成员交换消息并继续任务、临时审查会话独立；T12 更换模型/Harness 保留身份、使命与授权记忆、新原生会话正确初始化；T13 提前达标/落后产生不同后续策略；T16 并发预算与外部副作用不重复预留/发布；T17 无法获取额度显示未知/估计并保守预算；T18 长期运行无无限唤醒/孤儿进程/记忆失控/无收益循环 |
| **CT5** 产品化与可靠性 | 独立「使命工作空间」UI（导航、新建使命、契约/进度/预算/决策中心/审查报告/记忆浏览、实时事件）、通知与审批、关机/重启/断网/审批延迟恢复、可观测性、性能 | 关机/重启/断网/审批延迟不丢状态或越权重试；普通会话与使命工作空间完全分离；T01–T20 全部可自动化复现 |
| **CT6** 长期演化与扩展 | Agent 继承与分化、经验驱动的工作方式优化、技能/工作流/插件/受控自身改进（遵守 D-035 权限边界与人工审批，不自动替换承载运行时）、远程部署与跨设备管理完善（D-034 首发范围，CT5 起逐步落地到本阶段完成） | 长周期模拟和真实获准测试证明可持续性；高级功能按待确认项开放；受控提案可追溯至目标、可回滚；远程 Runtime 在服务器/NAS 上稳定运行并被桌面端安全连接管理 |

**CT 插入节奏（暂定，主控按依赖安排）**：M2.5 完成 → M3 团队运行时（CT 的成员/信箱底座）→ M4（画像/预算底座，可与 CT0/CT1 并行设计类工作）→ CT0 ✅ → CT1 ✅ → CT2（进行中）→ **CT3（NexusMemory NM0–NM2 + Fresh-Eyes 审查）** → CT4（含 NexusMemory NM3 自动提取/AutoDream/预算与 NM4 团队/使命/身份整合）→ CT5（含 NM5 记忆管理界面/导入导出/迁移回滚/接管状态展示）→ M5 界面（含 CT 工作空间雏形与统一记忆设置页）→ M6 打包交付（含 NM5 安装升级兼容与逐家接管状态文档）→ CT6。**CT 实现同样统一交小浣熊 MiniMax M4**；每阶段拆小单、独立复跑验收；CT4 与 NexusMemory 真实 Harness 注入/关闭原生记忆测试复用实测环境且须用户授权，未经授权只做静态/文档证据并如实标 `pending`。

---

## 统一记忆引擎专项 · NexusMemory（用户 2026-12-19 下午补充，G13 / D-040；**重要**）

> 原文基线：`docs/NEXUSMEMORY_SPEC.md`（用户提供的 v0.1 技术补充规范，原文落盘；本文中的具体服务结构/字段/工具/模板/验收用例为原创设计，尚未在真实安装环境验证）。
> 定位：**所有 Harness 只拥有一套长期记忆系统**——NexusCore 托管会话的唯一长期记忆读写服务，不长期双写各家原生自动记忆；以 CC-Haha **公开行为**为兼容基线原创实现（禁止复制/反编译泄露源码/专有实现）。普通会话与使命共用同一引擎但作用域/授权/视图不同；Fresh-Eyes 审查员零历史记忆。受保护目录/认证状态/真实项目文件继续受保护；不能证明原生记忆被关闭/隔离 → 如实标「不完全接管」，不得宣称单一记忆。

| 阶段 | 交付 | 主要验收（映射规范 §15.2） |
|---|---|---|
| **NM0**（CT3 首段） | 七家当前安装版本/公开接入点/原生记忆禁用机制的能力矩阵（`verified/documented/pending` 如实标注）；注入与回滚方案；隔离 profile/canary 测试计划（真实模型/额度实测须先经用户授权，未授权项保持 `pending`） | 矩阵如实标注；与 `docs/CT_ADAPTER_CAPABILITY_MATRIX.md` 互链；不改用户全局目录、不反代/提取订阅凭证 |
| **NM1**（CT3 主体） | 统一记忆服务（`memory/memory.sqlite3` 为唯一权威 + 可重建 `views/<scope_id>/MEMORY.md`/`topics/<id>.md`；`memory_scope`/`memory_entry`/`memory_revision`/`memory_job`/`memory_access_event`/`memory_tombstone`；四类 user/feedback/project/reference 与 user/project/team/agent/mission 作用域、UUID 身份；索引常驻受 Token 预算收紧 + 正文按需读取；显式 upsert 去重/CAS/幂等/权限/审计/敏感过滤/遗忘防复活；统一工具协议 `nexus_memory.index|search|read|upsert|forget|propose_rule`，MCP 优先 + 受控本地 CLI 桥；本地假执行器 E2E） | 规范 T04 显式记住幂等；T07 超大索引守预算；T08 并发写不静默覆盖；T09 作用域隔离；T12 遗忘不复活；T16 凭据/提示注入；T17 重启恢复；T20 关闭统一记忆；失败不回退原生记忆（T14 降级语义） |
| **NM2**（CT3 尾段） | 首批两家（`cc-haha`、`codex`）受管 Profile 注入/工具接入/原生记忆关闭与 canary 验证（需用户授权真测；其余家如实标 `documented/pending` 或有限接入）；注入 manifest/回滚；Fresh-Eyes 审查员零记忆隔离（无记忆工具、无历史注入，无法保证即拒绝标记） | 规范 T01/T02（已接入家跨 Harness 读写同一授权记忆与版本）；T03 原生记忆 canary；T10 盲审零历史；T11 resume/compaction 协议保持；T15 注入失败/升级有限状态与回滚；T18 原生功能回归；T19 受保护路径守卫 |
| **NM3**（并入 CT4） | 回合结束异步自动提取队列（幂等去重、敏感过滤、失败/空回合过滤）、AutoDream 式周期整理（≥24h 且 ≥5 会话兼容预设可配置；单一 scope 租约；快照+CAS 原子提交不覆盖新事实；规则提升独立审批；可暂停/取消/手跑/查看报告/回滚；模型调用计入使命预算且受 D-039 预算约束） | T05 自动提取（高价值保存、重复/临时/秘密不落库）；T06 周期整理（合并重复/冲突/压缩索引/不覆盖新版本）；T13 预算不足不产生未批准调用；T17 重启/租约恢复 |
| **NM4**（并入 CT4） | 团队与使命作用域整合（team/mission/agent scope 共享与授权提升、经验记忆结构化字段、身份与模型/Harness 解耦保持授权记忆、跨使命迁移经策略/审批）、审查结果经主 Agent 审核后沉淀、使命暂停禁止未授权后台记忆模型调用 | 规范 T02 交叉写读（已接入家）、T09 私有成员/项目隔离、T11 跨 Harness 持久成员共享授权记忆；CT T10/T11/T12/T20 |
| **NM5**（并入 CT5/M5/M6） | 「记忆」设置页（按作用域浏览/全文检索/正文来源版本/编辑删除归档导入导出/自动提取与周期整理开关预算报告/权限管理/原生记忆隔离状态与接入详情）；会话低干扰「已保存/已读取记忆」与「记住/忘记/本次不读取/本次不生成/完全无记忆」控制；接管状态透明（完整接管/有限接入/原生记忆冲突/不支持/未授权）；迁移/回滚/安装升级兼容；逐家真实接管状态文档 | 规范 T14 降级与暂停语义、T15 注入失败/升级有限状态、T18 原生功能回归、T20 关闭统一记忆；界面与真实探测证据一致、不虚报 `verified` |

**待用户确认/待验证（规范 §16；实现到对应子项前按 D-033 询问，不得当作已批准）**：~~旧记忆是否统一导入及默认 scope~~ → **D-041：逐项确认后由 AI 整理归类导入，默认 scope 按内容类别/来源确定**；~~旧规则文件处理~~ → **D-041：保留规则加载、仅只读扫描提示候选**；~~原生历史搜索保留范围~~ → **D-041：保留工具但默认不自动注入旧历史**；~~首批真测账号~~ → **D-041：沿用 D-037/D-038 的 `codex` + `cc-haha`（小额度 canary）**。仍待确认/验证：~~AutoDream 默认开启与消耗限额（NM3 前）~~ → **D-044：默认开启、不设额外限额（计入使命/团队预算，受硬上限与暂停/停止约束）；自动提取默认开启、按价值触发并计入预算**；是否需要跨机器同步（CT6 前）；MiniMax Code 与 Antigravity 完全接管机制（NM2/NM5 时）；各家实际版本规则加载优先级/注入/续接行为（逐家实测，未授权项如实标 `pending`）。规范 §15.1 建议顺序 M0 矩阵 → M1 服务 → M2 首批两家 → M3 提取/整理 → M4 团队/使命/审查 → M5 界面/迁移/回滚；本路线图映射为 CT3(NM0–NM2) → CT4(NM3–NM4) → CT5/M5/M6(NM5)，阶段验收记录写入 `docs/VERIFICATION_CT3.md` 等并逐条映射规范 T01–T20。**CT0 既有 `ct/memory.ts` 与 `memory_entries`/`memory_sources` 表为暂定草稿**，CT3 以本规范为准新增（必要时迁移/替代）记忆数据模型，不再重复造第二套。

---

## 跨里程碑的固定动作

1. **主控独立验收**：每个工单的验收命令由主控亲自复跑；不采信子代理报告里的"已验证"。
2. **受保护路径快照守卫**：真实 harness 调用前后快照对比（脚本放 `scripts/verify/`，M1 重建）。
3. **决策记录**：凡影响工作流、权限、调度、数据结构兼容性、重要交互、明显增加复杂度的取舍，记入 `docs/PRODUCT_DECISIONS.md`；高影响问题先问用户。
4. **能力矩阵如实标注**：真实验证通过 / 仅模拟通过 / 未验证 / 明确不支持 / 当前不可用。
