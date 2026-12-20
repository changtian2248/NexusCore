# CT5 验收记录 · 产品化与可靠性（使命工作空间 / 统一记忆管理 / 通知中心 / 会话记忆控制）

> 日期：2026-12-20 · 依据：ROADMAP CT5、D-046 ①（通知仅软件内+决策中心）、D-044（AutoDream/自动提取默认开、不设额外限额、计入预算）、D-041（旧记忆逐项确认导入）、D-045（UI 包宿主）。本阶段含 `FINAL-BE-01`（CT5+CT6 契约）与 `CT5-BE-02`（CT5 后端）、`CT5-FE-01`（CT5 前端工作空间），以及作为 CT5/M5 衔接的 `M5-FE-02` 设置工作空间（详见 `docs/VERIFICATION_M5.md`）。

## 1. 交付范围

### 1.1 契约（FINAL-BE-01，含 CT6 契约一并落地）

- 新增 `packages/contracts/src/ct5.ts`（全部 `.strict()`）：
  - 通知：`NOTIFICATION_STATUSES`、`notificationStatusSchema`、`notificationViewSchema`、`notificationListQuerySchema`（`unread`/`mission_id`/`limit` 默认 50）、`notificationListResponseSchema`、`notificationReadResponseSchema`、`notificationReadAllResponseSchema`。
  - 会话记忆设置：`SESSION_MEMORY_MODES = ["default","read_only","disabled"]`、`sessionMemorySettingsSchema`、`patchSessionMemorySettingsBodySchema`（至少一项）、`sessionMemorySettingsResponseSchema`。
  - 记忆导出/导入/规则提案/授权：`memoryExportSchema`（`schema_version: 1`）、`memoryImportBodySchema`（≤500 条）、`memoryImportResponseSchema`、`respondMemoryRuleProposalBodySchema`、`memoryRuleProposalResponseSchema`、`memoryRuleProposalListResponseSchema`、`memoryScopeGrantsResponseSchema`。
  - 审查列表：`freshEyesListResponseSchema`、`reviewFindingsResponseSchema`。
- 新增 `packages/contracts/src/ct6.ts`（见 `VERIFICATION_CT6.md`）。
- `errors.ts`：`ERROR_AREAS` 追加 `NOTIFICATION`、`IMPROVEMENT`；错误码 `NOTIFICATION_NOT_FOUND`（404 → `NXC-NOTIFICATION-NOT_FOUND`）、`IMPROVEMENT_PROPOSAL_NOT_FOUND`（404 → `NXC-IMPROVEMENT-NOT_FOUND`）并补齐 HTTP 状态映射；`index.ts` 导出 `ct5.js`/`ct6.js`。
- 新增 `packages/contracts/test/final-phase-schema.test.ts`（19 条）。
- 主控复跑：`contracts test` **150 tests / 54 suites / pass 150 / fail 0**；`contracts build` exit 0；`server typecheck` exit 0（证据 `.dispatch/verify/FINAL-BE-01-MC-*.txt`）。

### 1.2 后端（CT5-BE-02）

- **通知中心**（D-046 ①：仅软件内通知，不接 SMTP/Webhook）：
  - 新增 `apps/server/src/notifications/service.ts`：`NotificationService`（`notify` 幂等键落库 status=sent/attempts=1/sent_at；重复幂等键返回同一条；`list` 支持 `unread`/`mission_id`/`limit`/`unread_count` 倒序；`get` 不存在 404 `NXC-NOTIFICATION-NOT_FOUND`；`markRead` 幂等；`markAllRead`；`countUnread`；损坏 payload 视为 `{}`）。
  - `app.ts` 使命事件钩子：`decision.requested`、`budget.exhausted`、`budget.increase_requested`、`mission.completed`、`review.completed` → 写通知（幂等键 `mission-event:<event.id>`，payload 仅摘要字段：decision_id/title/kind、reason、amount_tokens、review_run_id/findings_count 等，不含记忆正文/密钥；异常吞掉不影响主流程）。
- **会话记忆设置**（记忆库迁移 **v3**）：
  - `memory/store.ts`：`MIGRATIONS` 追加 v3 `session_memory_settings(session_id PK, mode, extract_enabled, updated_at)`；`SessionMemorySettingsRow`、`getSessionMemorySettings`、`upsertSessionMemorySettings`、`updateMemoryRuleProposalStatus`。
  - `memory/service.ts`：`getSessionMemorySettings`（缺省 `default`/`extract_enabled:true`/epoch）、`patchSessionMemorySettings`（合并+upsert+parse）。
  - `app.ts` 运行时 provider：普通/使命会话按设置联动——`disabled` → `memory_enabled:false`（`degradation_labels` 含 `memory_disabled`）；`read_only` → `read_only:true`（含 `read_only` 标签）；`default` → 原行为；`NexusMemory ` 内部会话与 reviewer 优先逻辑保持不变。
  - `GET /api/v1/sessions/:id/memory-injection` 未显式传 `mode` 时默认读取会话设置（`?mode=` 仍可覆盖，既有行为不变）。
  - `memory/automation.ts`：`enqueueExtractForTurn` 在 session 存在检查后追加 `extract_enabled === false → return null`（默认 true 不影响既有测试）。
- **记忆导出/导入、规则提案处置、授权列表**：
  - `exportScope`（owner read 权限；导出全部 active/archived 条目，`schema_version:1`）；`importEntries`（目标 scope 必须存在、owner write 权限；逐条覆写 `scope_id`、保留 `idempotency_key` 等；敏感内容/墓碑冲突计入 `skipped` 不中断整批；其余异常上抛）。
  - `listRuleProposals`（owner read）；`respondRuleProposal`（仅 owner；不存在 404 `NXC-MEMORY-NOT_FOUND`；非 pending 409 `NXC-MEMORY-CONFLICT`；approve/reject 更新状态）；`listGrants`（owner read）。
- **Fresh-Eyes 列表**：`missions/fresh-eyes.ts` 追加 `listRuns` / `listFindings`（run 不存在或跨使命 → 404 `NXC-REVIEW-NOT_FOUND`）。
- **路由**（全部走既有 `/api/**` Bearer 钩子，无 token 401）：
  - 通知：`GET /api/v1/notifications`、`POST /api/v1/notifications/:id/read`、`POST /api/v1/notifications/read-all`。
  - 会话记忆设置：`GET/PATCH /api/v1/sessions/:id/memory-settings`。
  - 记忆：`GET /api/v1/memory/scopes/:scopeId/export`、`POST /api/v1/memory/import`、`GET /api/v1/memory/scopes/:scopeId/rule-proposals`、`POST /api/v1/memory/rule-proposals/:proposalId/respond`、`GET /api/v1/memory/scopes/:scopeId/grants`。
  - 审查：`GET /api/v1/missions/:id/fresh-eyes`、`GET /api/v1/missions/:id/fresh-eyes/:reviewRunId/findings`。
  - `http.ts`/`app.ts` 透传 `ct5.notifications`；`AppHandle` 增 `notifications`。
- 新增测试 4 文件 21 条：`notifications.test.ts`（6）、`session-memory-settings.test.ts`（6）、`memory-export-import.test.ts`（5）、`ct5-routes.test.ts`（4）。
- **主控验收**（`.dispatch/verify/CT5-BE-02-MC-*.txt`）：
  - `contracts test`：tests 150 / suites 54 / pass 150 / fail 0
  - `server typecheck`：exit 0
  - `server test` 第 1 遍：**tests 736 / suites 165 / pass 736 / fail 0**；第 2 遍：**736 / 736 / fail 0**（自然退出；新增 21 条与基线 715 条全过）
  - `server build`：exit 0
  - 说明：因记忆库新增迁移 v3，既有 4 处迁移版本断言由主控最小更新为 `[1, 2, 3]`（`apps/server/test/memory-store.test.ts:154/176`、`apps/server/test/memory-migration-v2.test.ts:164/249`，并同步两处测试标题）；属预期迁移版本演进，无其它既有断言改动。

### 1.3 前端（CT5-FE-01）

- 新增 `apps/desktop/renderer/src/features/ct5/`：`api.ts`、`logic.ts`、`strings.ts`、`logic.test.ts`、`MissionWorkspace.tsx`、`MemoryWorkspace.tsx`、`NotificationsPanel.tsx`、`SessionMemoryStrip.tsx`、`ct5.css`；修改 `App.tsx`（仅新增 `workspace: "sessions" | "missions" | "memory"`、顶部工作空间条、通知铃铛、使命/记忆工作空间挂载、会话视图上方 `SessionMemoryStrip`；原会话/团队渲染逻辑不变）。
- **使命工作空间**：左列使命列表+新建使命表单（预设枚举中文标签）；右列并行加载 `GET /missions/:id`、事件、预算、决策、Fresh-Eyes、洞察（互不阻塞）；头部按状态显示启动/唤醒/暂停/恢复/停止并归档（confirm）；契约卡、洞察/进度卡、预算卡（frontier 显示无上限、来源标签）、最近事件、决策中心（批准/拒绝/暂缓，拒绝可填 conditions，仅 `pending` 可操作）、独立审查 runs/findings 处置与沉淀记忆。
- **统一记忆管理工作空间**：作用域选择/新建/导出下载（Blob + `a[download]`，附只读文本框与复制降级）/导入（`parseImportJson` 只保留可写字段、scope_id 覆写、保留 idempotency_key、≤500 条）；7 个分区：条目（搜索/详情/新建/编辑带 `expected_revision`/归档/删除/刷新）、索引、自动提取 / AutoDream（设置开关、手跑整理、取消、回滚、dream runs、jobs；含 D-044 默认开/无限额/计入预算说明）、权限授权（列表/新增）、规则提案（批准/拒绝）、旧记忆只读扫描逐项确认导入（D-041 文案，不自动导入/不改源文件）、Harness 接管状态矩阵（如实标注）。
- **通知中心**：铃铛未读角标 + 15 秒轮询（卸载清理 timer）；打开加载最近 50 条；单条标记已读、全部已读、刷新；使命类通知「查看使命」跳转使命工作空间；payload 摘要展示。
- **会话记忆条**：显示当前会话记忆模式；「默认」「本次不读取」（read_only）、「完全无记忆」（disabled）、「本次不生成」（切 `extract_enabled`）、「记住…」小表单（写入 `scope_user_default`）、「打开记忆管理」；切换会话重新加载设置（代次保护防陈旧写回）。
- 新增 `logic.test.ts` 26 条（`buildMissionBody`、`describeBudget`、`buildEntryCreateBody/PatchBody`、`buildGrantBody`、`export/import` 解析、`legacyCandidateToImportItem`、中文展示映射、格式化、通知摘要、`parseImportJson` 边界等）。
- **主控验收**（`.dispatch/verify/CT5-FE-01-MC-*.txt`）：
  - `renderer typecheck` exit 0
  - `renderer test`：**Test Files 16 passed (16) / Tests 182 passed (182)**（基线 156 + 新增 26），fail 0
  - `renderer build` exit 0；`dist/index.html` 与 `dist/host.html` 均存在

### 1.4 主控真实浏览器端到端冒烟（CT5 + M5 设置界面）

- 脚本：`.dispatch/verify/ct5-browser-smoke.mjs`；输出：`.dispatch/verify/ct5-browser-smoke-out.txt`。
- 环境：真实后端 `apps/server/dist/main.js`（临时 dataDir、随机端口）+ Vite dev（5173）+ 无头 Edge（CDP），无 mock 后端。
- 结果：**49 PASS / 0 FAIL**（`SUMMARY pass=49 fail=0`），覆盖：
  1. 种子数据（mock 会话、使命、pending 决策、`scope_user_default` 记忆条目）与 `POST /onboarding/dismiss`；
  2. 工作空间条渲染 4 个标签 `会话/使命/记忆/设置`；
  3. 使命工作空间：列表显示种子使命 → 点击进入详情，契约/洞察与进度/预算与额度/周期与事件/决策中心/独立审查（Fresh-Eyes）全部渲染；
  4. 决策中心：点击「批准」→ 后端 `GET /missions/:id/decisions` 该决策 `status=approved`；待审批按钮消失；
  5. 通知：铃铛未读徽标 `1` → 打开面板显示「待你决策」+ 摘要含决策标题 + 使命关联 → 全部已读 → 后端 `unread_count=0` 且徽标消失 → 关闭面板；
  6. 记忆工作空间：标题/导出导入/条目列表/各标签（自动提取、规则提案、旧记忆扫描导入、接管状态）渲染；种子条目出现在 `scope_user_default` 列表；接管状态矩阵渲染；
  7. 设置工作空间（M5）：6 个标签（执行器/槽位/模型画像/额度与预算/备份与恢复/关于与帮助）；关于与帮助面板（性能自测/快捷键说明）渲染；
  8. 会话记忆条：选中种子会话 → 条带出现 → 本次不读取 → 后端 `memory-settings.mode=read_only`；完全无记忆 → `disabled`；本次不生成 → `extract_enabled=false`；再次点击恢复 `true`；点「默认」→ `mode=default`；
  9. 通知跳转：再次打开通知面板点击「查看使命」→ 切回使命工作空间。
- 修复记录（均为冒烟脚本自身时序/选择器问题，非产品缺陷）：通知铃铛按钮文本含未读数导致精确匹配失败；会话记忆条 PATCH 期间按钮短暂 disabled 导致连点未生效（改为等待按钮 enabled）；记忆工作空间多处标签文本不在首屏（改为按标签分段断言）。冒烟脚本最终无失败。

## 2. 已知限制 / 未验证项（如实记录）

- **通知仅软件内**（D-046 ①）：实现为通知中心 + 未读角标 + 决策中心；**无**系统托盘/桌面推送（Web `Notification` 由设置界面/包按需调用）、无邮件/Webhook/远程审批。通知中心前端 15 秒轮询未读（实时性为秒级）。
- **会话记忆条**设置只影响之后的内存注入与自动提取；已结束/正在进行的轮次不追溯改写；`read_only` 语义为「本次不读取（也不写入）」由后端 provider 与提取开关联动保证。
- **记忆规则提案审批**仅 owner 可操作（非 owner 服务层 403）；UI 只有管理入口；批准仅改状态（v1 规则提升的后续应用逻辑未在 CT5 增加）。
- **记忆导入**为逐条容错（敏感/墓碑冲突计入 `skipped`），不做跨作用域自动授权迁移；导入条目的 `idempotency_key` 冲突按既有 upsert 规则更新。
- **MCP/CLI 工具桥**仍未接入：`nexus_memory.*` 目前为 HTTP 工具端点（`POST /api/v1/memory/tools/:tool`）与提示词协议；真实 harness 不能直接调用记忆工具（与 CT4 记录一致）。
- **真实模型多周期 E2E 未跑**：CT5 冒烟使用 mock 适配器与脚本化数据；真实 harness（`codex` / `cc-haha`）仅在 CT3 小额度 canary 实测过注入/隔离。
- `OnboardingWizard`（M5）未在真实浏览器点击走完（冒烟通过 API `dismiss` 避免遮挡），其逻辑由 `logic.test.ts` 覆盖、其余面板渲染已在真实浏览器验证。
- 性能实测见 `docs/VERIFICATION_M5.md`（P95 数据）；在无头 Edge + 本机开发环境测得，Windows 办公本真实体验可能不同。
- `~/.nexuscore` 遗留空 `tmp/` 目录仍待用户手动删除（本轮所有测试/冒烟/打包均使用临时/工作区目录，未新增写入）。

## 3. 证据文件索引（`.dispatch/verify/`）

- `FINAL-BE-01-MC-contracts-test.txt`、`FINAL-BE-01-MC-contracts-build.txt`、`FINAL-BE-01-MC-server-typecheck.txt`
- `CT5-BE-02-MC-contracts.txt`、`CT5-BE-02-MC-typecheck.txt`、`CT5-BE-02-MC-test1.txt`、`CT5-BE-02-MC-test2.txt`、`CT5-BE-02-MC-build.txt`
- `CT5-FE-01-MC-typecheck.txt`、`CT5-FE-01-MC-test.txt`、`CT5-FE-01-MC-build.txt`
- `ct5-browser-smoke.mjs`、`ct5-browser-smoke-out.txt`
- `docs/VERIFICATION_M5.md`（设置界面、性能实测、浏览器冒烟同一份脚本）
