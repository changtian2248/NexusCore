# CT3 验证记录（持续思考模式 · 阶段 3：NexusMemory 统一记忆引擎 NM0–NM2 + Fresh-Eyes 零记忆审查 + Harness 运行时隔离）

> 日期：2026-12-19 傍晚/夜间 · 主控（MCode 根会话）独立复核
> 状态：**CT3 ✅ 通过主控复核**——NexusMemory 独立记忆库（`memory/memory.sqlite3` 7 表 + 可重建 Markdown 视图）、四类记忆 + 五类作用域 + 授权/审计/敏感筛查/幂等/CAS/遗忘墓碑防复活、统一工具桥 6 工具（HTTP 等价桥）、索引预算、旧记忆只读扫描与逐项确认导入、会话注入清单、Fresh-Eyes 零记忆审查（`temp_reviewer` + 全新使命内部会话 + 报告落盘）、NM2 受管注入与关闭原生记忆（cc-haha / codex，注入 manifest）、**D-042 运行时隔离**（cc-haha `CLAUDE_CONFIG_DIR`、codex `CODEX_HOME`；claude-code / mcode 补强接入）。全部实现由**小浣熊 ACP · MiniMax M4**完成、主控逐单独立复跑；仅 CT3-BE-06 主控执行了小额度真实 canary（D-041 授权：cc-haha + codex）。
> 依据：`docs/CT3_SPEC.md` v1.0、`docs/NEXUSMEMORY_SPEC.md` v0.1（用户原文）、`docs/NEXUSMEMORY_NM0_CAPABILITY_MATRIX.md`、`docs/PRODUCT_DECISIONS.md` **D-040 / D-041 / D-042**、`docs/CT0_SPEC.md`、`docs/CT1_SPEC.md`、`docs/CT2_SPEC.md`。

## 1. 工单与交付总览

| 工单 | 内容 | 主控复跑后结果 | 报告 |
|---|---|---|---|
| 主控设计 | `docs/CT3_SPEC.md` v1.0（独立内存库 7 表、`nxm/*` 契约、权限/授权、工具协议、敏感筛查、视图、legacy 扫描/导入、injection、Fresh-Eyes、验收映射、拆单）；`docs/NEXUSMEMORY_NM0_CAPABILITY_MATRIX.md`；PRODUCT_DECISIONS 记 **D-040 / D-041**；用户追加隔离要求后记 **D-042** 并更新规格与 BE-06 工单 | 设计冻结 | — |
| CT3-BE-01 + 01-R | 契约：`packages/contracts/src/nxm/{scopes,entries,tools,legacy,fresh-eyes}.ts`；`errors.ts` +7 MEMORY 错误码；`index.ts` 导出；`nxm-schema.test.ts` 16 条；重名消歧（`NXM_ENTRY_STATUSES` / `nxmCreateMemoryEntryBodySchema` / `NxmCreateMemoryEntryBody`，旧 `ct/memory.ts` 保留不动） | contracts **99/99**（83→99），build 0 | `docs/reports/CT3-BE-01.md`、`CT3-BE-01-R.md` |
| CT3-BE-02 | `apps/server/src/memory/store.ts`（`MemoryStore`：`<dataDir>/memory/memory.sqlite3`，WAL/FK/busy_timeout，`memory_migrations` v1，7 表：`memory_scopes`/`memory_entries`（唯一 `(scope_id,idempotency_key)`）/`memory_revisions`/`memory_scope_grants`/`memory_access_events`/`memory_tombstones`（含内部 `idempotency_key`）/`memory_rules_proposals`；CRUD/search（LIKE 转义+total/limit/offset）/tombstone/grants/audit/proposals）+ `memory-store.test.ts` 9 条 | server **543/543** ×2，contracts 99，build 0 | `docs/reports/CT3-BE-02.md` |
| CT3-BE-03 | `memory/template.ts`（指令模板/审查员模板/disabled 空模板）+ `memory/service.ts`（`MemoryService`：默认 `scope_user_default`；`MemoryActor` owner/session/agent/reviewer；`authorize`（reviewer 一律 403 `reviewer_no_memory`、owner_only、grant read/write/forget）；scopes/grants；`index`（默认 1500 tokens≈4 字符/token、200 行/25KB、分组优先级 user→project→feedback→reference、`truncated`）；`rebuildViews`（原子写 `views/<scope>/MEMORY.md` + `topics/<id>.md`）；`upsertEntry`（幂等键、tombstone 409 防复活、敏感 7 模式 400 不落库、revision v1 content_hash sha256）；`updateEntry`（CAS 409 `MEMORY_CONFLICT`、revision+1 记修订）；`readEntry`/`search`/`forget`（archive→archived+rev；delete→tombstone 含幂等键+删条目+保留 revisions）/`proposeRule`/`invokeTool` 6 工具/`recordAccess`）+ `memory-service.test.ts` 15 条 | server **558/558** ×2（543→558），contracts 99，build 0 | `docs/reports/CT3-BE-03.md` |
| CT3-BE-04 + 04-R | `routes.ts` `registerMemoryRoutes`（scopes/grants/index/entries POST/PATCH/GET/forget + `POST /api/v1/memory/tools/:tool` 统一工具桥，actor 取受信任请求头 `x-nexus-reviewer-id` / `x-nexus-session-id`，默认 owner）；`http.ts`/`app.ts` 接线 `MemoryService`（`AppHandle.memory`、`options.nxm.memory`、`startServer nxm: { memory }`、close 关闭）；`memory-tools-api.test.ts` 12 条。04-R（只改测试）：错误码断言改用 `ERROR_CODES.MEMORY_*` + `app.close` 幂等保护与 `after()` 兜底关闭，修复断言失败后监听句柄导致整套测试挂起 | server **570/570** ×2（558→570），typecheck/build 0，自然退出 | `docs/reports/CT3-BE-04.md`、`CT3-BE-04-R.md` |
| CT3-BE-05 | `memory/legacy.ts`（`scanLegacy` 同步只读不改源文件、标题/空行切块、跳过 <30 字、每文件 10 块上限、sha1 去重、稳定 `legacy:<sha1(abs|idx)>` id、启发式 `suggested_type/suggested_scope_kind/confidence`；`importLegacy` 整批预检：敏感 400 / 墓碑 409 / 作用域 404 则整批不写，缺省幂等键）；`memory/injection.ts`（`buildInjection`：disabled→空模板/空索引+`memory_disabled`；reviewer→固定模板+`reviewer_no_memory` 零 scope/索引/canary；其它 actor 按 user 优先逐 scope 取索引、超预算 `index_truncated`）；`missions/fresh-eyes.ts`（`prepareReview` 建 `temp_reviewer` agent `memory_scope:"none"` + 全新使命内部会话（`harness_session_id:null`、`mission_id` 绑定）+ `review_runs` isolation 标注 + `review.started`；`recordReport` 写 findings/`completed`/`review.completed`，重复 409、不存在 404）；路由 `POST /api/v1/memory/legacy/scan|import`、`GET /api/v1/sessions/:id/memory-injection?mode=default|read_only|disabled`、`POST /api/v1/missions/:id/fresh-eyes/run|:reviewRunId/report`；`memory-legacy.test.ts` 6 条 + `memory-injection.test.ts` 11 条 | server **587/587** ×2（570→587），typecheck/build 0 | `docs/reports/CT3-BE-05.md` |
| CT3-BE-06 | NM2 + D-042：`AdapterRunInput.memory_injection?: MemoryInjection\|null`；`memory/harness-control.ts`（`sha256Hex`、`composeMemoryInjectionText`、manifest 原子写 `<dataDir>/memory/injection-manifest.json` 保留最近 100 条）；cc-haha 受管临时 `--settings` 追加 `autoMemoryEnabled:false`/`autoDreamEnabled:false`/`env.CLAUDE_CODE_DISABLE_AUTO_MEMORY="1"` + 提示前缀注入 + `isolatedConfigDir`→`CLAUDE_CONFIG_DIR`；codex `app-server --disable memories -c features.memories=false` + `thread/start`/`thread/resume` `developerInstructions`（不设 `baseInstructions`）+ `isolatedHome`→`CODEX_HOME`（`describe()` 只 stat 受管 `auth.json`，未登录提示官方 `CODEX_HOME=<dir> codex login`）；`SessionRuntime` 可选 `memoryInjection` provider（普通会话 session actor、审查员会话按 `review_runs.reviewer_session_id` 走 reviewer 零记忆、provider 异常降级 `memory_unavailable`）；`db.ts` 追加 `findReviewRunByReviewerSession`；`defaultAdapters` 对 cc-haha/codex 开启隔离；`harness-memory-control.test.ts` 16 条 | server **603/603** ×2（587→603），typecheck/build 0 | `docs/reports/CT3-BE-06.md` |
| 主控真实 canary（D-041/D-042） | 主控脚本 `.dispatch/real-test/ct3-canary.mjs` 对真实 `dist/main.js` + 真实 cc-haha / codex 小额度 canary：写入 canary 记忆条目、授权会话只读、会话 2 轮（新会话 + resume）要求模型复述索引中的记忆标题/代号；读取 `/memory-injection`、manifest、隔离目录与用户默认目录元数据。**用户在受管隔离 home 完成一次官方 `codex login`**（未复制 `~/.codex` 凭据） | 两家均通过：见 §2 | `ct3-canary-result-1797677380425.json`（cc-haha）、`ct3-canary-result-1797677652841.json`（codex） |
| CT3-BE-07 | 文档：`docs/contracts/API_v1.md` 追加「v1 追加：CT3 NexusMemory 统一记忆引擎与 Fresh-Eyes（NexusMemory & Fresh-Eyes）」§1–§8（兼容声明、权限/身份、14 端点 + 示例 + 错误码、工具协议语义、Fresh-Eyes、事件、NM2/D-042、未包含/后续）；`README.md` 追加 CT3 章节（含 NM2/隔离/manifest）。主控随后把其中「claude-code/mcode 隔离待补」更正为 BE-08 后状态 | 只改文档；契约/服务器测试维持 99/603 | `docs/reports/CT3-BE-07.md` |
| CT3-BE-08 | 剩余可实施隔离：claude-code `isolatedConfigDir`→`CLAUDE_CONFIG_DIR`（describe 只 stat `<isolatedConfigDir>/.credentials.json`、未登录提示官方登录）；mcode `isolatedDataDir`→`MINIMAX_DATA_DIR`（显式 `config.data_dir` 优先、describe 登录判定用 effective dir）；`defaultAdapters` 传 `<dataDir>/harness/claude-code/home` 与 `<dataDir>/harness/mcode/home`；`harness-isolation-remaining.test.ts` 7 条。antigravity 机制未知且本机不可用，保持 pending；DSH/Hermes 经配置 home | server **610/610** ×2（603→610），typecheck/build 0 | `docs/reports/CT3-BE-08.md` |

## 2. 真实 canary 结果（2026-12-19 18:49–18:54，小额度；D-041/D-042）

数据目录：`.dispatch/real-test/ct3-canary-data`（持久化在工作区，便于受管 home 登录；非 `~/.nexuscore`）。

| 项 | cc-haha | codex |
|---|---|---|
| 可用性 | `ready`（现有 Grok 官方通道 + 本地代理 7899） | `ready`（受管 `CODEX_HOME` 经用户一次官方登录；`auth.json` 只 stat 不读内容） |
| `/sessions/:id/memory-injection` | 含 `scope_user_default`，`memory_enabled:true`，约 **297 tokens**，含 canary | 含 `scope_user_default`，`memory_enabled:true`，约 **316 tokens**，含 canary |
| Turn 1（新会话，要求复述注入索引第一条记忆标题） | `succeeded` **7.1s**，回复原样 `CT3-CANARY-MXUAP45L 项目代号` | `succeeded` **21.3s**，回复原样 `CT3-CANARY-MXUAUYCP 项目代号` |
| Turn 2（resume 续聊，要求只输出代号） | `succeeded` **6.1s**，回复 `CT3-CANARY-MXUAP45L` | `succeeded` **7.1s**，回复 `CT3-CANARY-MXUAUYCP` |
| 注入方式（manifest） | `managed_temp_settings+prompt_prefix`；`disabled_switches=["autoMemoryEnabled=false","autoDreamEnabled=false","CLAUDE_CODE_DISABLE_AUTO_MEMORY=1"]` | `managed_launch_flags+developer_instructions`；`disabled_switches=["--disable memories","-c features.memories=false"]` |
| 隔离（D-042） | `isolation=managed_config_dir` → `<dataDir>/harness/cc-haha/home`；运行后 **4 个文件**（`projects/.../*.jsonl`、`.claude.json`、`repo-maps`、`backups`），无 `projects/*/memory` / `MEMORY.md` | `isolation=managed_home` → `<dataDir>/harness/codex/home`；运行后 **114 个文件**（threads/rollout/状态/日志等）；用户 `~/.codex/sessions` 目录 mtime 运行前后不变（`userDefaultSessionsMtimeChanged:false`） |
| `global_config_touched` | `false` | `false` |
| 证据 | `.dispatch/real-test/ct3-canary-result-1797677380425.json` | `.dispatch/real-test/ct3-canary-result-1797677652841.json` |

**如实说明**：两家均已实测「注入被模型读取」「resume 再注入仍生效」「关闭原生记忆开关已随受管配置下发」「会话/状态落入 NexusCore 受管隔离目录、未写用户默认目录（cc-haha 无原生 memory 文件；codex 默认 `~/.codex/sessions` mtime 未变）」。**未在本次 canary 中单独验证**：预植原生记忆 canary 文件不进入新会话（T03 完整回归）、`codex features list` 在旗标下确认 memories=false、原生 AutoDream/自动提取子代理长程不触发、模型经统一工具桥跨 harness 写入并读取（T01/T02 的模型工具调用部分，MCP/CLI 进程桥尚未接入）。这些保持 pending，不升级为 verified。

## 3. 主控最终复核（2026-12-19 晚，最终代码版本）

| 项 | 结果 | 证据（`.dispatch/verify/`） |
|---|---|---|
| `pnpm -r test`（全仓） | **838 条全过，fail 0**：contracts **99/99** + server **610/610** + renderer **129/129**（14 文件），exit 0 | `CT3-FINAL-all-tests.txt` |
| `pnpm --filter @nexuscore/contracts test` | **99/99**，fail 0 | `CT3-BE-08-contracts.txt` |
| `pnpm --filter @nexuscore/server test` | **610/610**，fail 0，连续两遍且自然退出 | `CT3-BE-08-test1.txt`、`CT3-BE-08-test2.txt` |
| `server typecheck` / `server build` | exit 0 / exit 0 | `CT3-BE-08-typecheck.txt`、`CT3-BE-08-build.txt` |
| **主控独立冒烟**（真实构建产物 `apps/server/dist/main.js`，脚本 `.dispatch/verify/ct3-memory-smoke.mjs`，临时数据目录） | **PASS 21 / FAIL 0**：无 token 401；默认 scope 存在；写入 201 rev1 + 幂等重复 `created:false`；索引含标题；工具桥 search/read；PATCH CAS rev2 + 旧版本 409 `NXC-MEMORY-CONFLICT`；敏感内容 400 `NXC-MEMORY-SENSITIVE-CONTENT`；`views/.../MEMORY.md` 与 `topics/<id>.md` 生成；forget delete 返回 tombstone → 条目 404、topic 视图删除、同幂等键 409 `NXC-MEMORY-CONFLICT` 防复活；注入路由 default/disabled/read_only 正确、非法 mode 400；杀自有 PID 重启后持久化条目/搜索可读、tombstone 仍防复活 | `CT3-memory-smoke.txt` |
| 真实 canary | cc-haha + codex 均通过（见 §2） | `.dispatch/real-test/ct3-canary-result-*.json` |
| 受保护路径 | 所有测试/冒烟使用临时数据目录或工作区 `.dispatch`；`~/.nexuscore` 无新增写入（仍仅保留 M4 记录在案的空 `tmp/` 目录）；用户 `~/.codex` 仅统计目录 mtime（未读 `auth.json`）；未写 `~/.claude` 用户默认数据目录；`.box-agent*` 每单清理；仓库根无遗留日志；未新增依赖/未 `pnpm install`；无遗留自有进程 | — |

## 4. 规范 §15.2 验收项（T01–T20）CT3 覆盖情况（如实）

| ID | 场景 | 当前状态 |
|---|---|---|
| T01 | CC-Haha 保存项目决策，Codex 新会话查询 | **部分**：同一 scope 的 owner 写入记忆被 cc-haha 与 codex 新会话注入索引读到并复述（真实 canary）；由模型经统一工具桥写入再跨 harness 查询尚未真测（MCP/CLI 进程桥未接入） |
| T02 | 七家交叉写入与读取 | **部分**：仅 cc-haha + codex 两家实测注入读取；其余 5 家未实测/未全部隔离，不虚报 |
| T03 | 原生记忆 canary（预植不进入/不写原生/不触发整理） | **部分**：关闭开关已随受管配置下发；隔离目录未产生原生 memory 文件；预植原生记忆回归与后台整理触发未单独验证 |
| T04 | 用户明确记住（即时可查、幂等） | **自动化覆盖**：`memory-service.test.ts` 幂等 upsert + `memory-tools-api.test.ts` 重复 POST `created:false` + 冒烟 |
| T05 | 自动提取（高价值保存、重复/临时/秘密不持久化） | **留 CT4 / NM3**（自动提取队列未实现） |
| T06 | 周期整理（合并重复/冲突/压缩索引/不覆盖新版本） | **留 CT4 / NM3**（AutoDream 未实现） |
| T07 | 超大索引（预算与检索） | **自动化覆盖**：`memory-service.test.ts` 预算截断、`memory-injection.test.ts` 截断 + `index_truncated`；DB 仍可检索 |
| T08 | 并发写入同一记录（冲突可见/安全重试） | **自动化覆盖**：CAS `expected_revision` 409 `NXC-MEMORY-CONFLICT` + revision 记录 |
| T09 | 不同项目与私有成员（未授权全拒） | **自动化覆盖**：session/agent 未授权 403、`owner_only` 拒绝、grant 后按权限放行、reviewer 一律 403 |
| T10 | 独立审查（历史 canary 不可读/不可注入） | **自动化覆盖**：reviewer `buildInjection` 零 scope/索引且不含 canary、`invokeTool` 全拒并记 `reviewer_no_memory`、`prepareReview` 全新内部会话（`harness_session_id:null`、`mission_id` 绑定）+ `review_runs` isolation 标注；真实审查员会话 canary 未跑 |
| T11 | resume / compaction（统一协议仍生效、不重启另一记忆系统） | **部分**：真实 canary 两家 resume 后再次注入并可复述；compaction 场景未测；原生历史不重启记忆系统仅由隔离目录 + 关闭开关间接支持 |
| T12 | 用户忘记（索引/搜索无结果、不复活） | **自动化覆盖**：archive/delete + tombstone；搜索仅 active；delete 后 404、搜索空、同幂等键 409；冒烟重启后仍防复活 |
| T13 | 预算不足（不产生未批准调用、可申请追加） | **留 CT4**（NM3 记忆模型调用计费与预算接入） |
| T14 | 记忆服务宕机（明确降级/暂停、不建备用原生记忆） | **部分自动化覆盖**：runtime provider 抛异常降级 `memory_unavailable`（关闭原生记忆、不注入模板，会话流程不崩）；真实故障演练未做 |
| T15 | 注入失败与升级（显示有限状态、回滚不破坏用户配置） | **部分**：manifest 记录 original/generated 哈希、恢复动作、隔离路径与 `global_config_touched:false`；版本升级重验与回滚流程未演练 |
| T16 | 密钥与提示注入（不持久化凭据、不因正文扩大权限） | **自动化覆盖**：7 类敏感模式 400 不落库（service/API 测试）；记忆正文输入不提升 actor 权限（reviewer/session 未授权拒绝） |
| T17 | 软件关闭与重启（已提交记忆可恢复） | **自动化覆盖**：`memory-store.test.ts` 重开幂等、`memory-service.test.ts` 同 dataDir 重建恢复；冒烟真实进程重启后条目/搜索/tombstone 保留 |
| T18 | 原生功能回归（工具/模型/续聊/工作目录） | **部分**：真实 canary 两家新会话 + resume 正常；完整工具调用/权限/工作目录矩阵沿用 M3/M4 真测与适配器单测，CT3 未重跑全量 |
| T19 | 受保护路径守卫 | **部分**：legacy 扫描测试校验源文件内容与 mtime 未变；canary 校验受管目录承载与 `~/.codex/sessions` mtime 未变；未对全部用户受保护目录做前后哈希快照 |
| T20 | 关闭统一记忆（受管环境不读不写、外部独立运行不受影响） | **部分自动化覆盖**：`buildInjection(memoryEnabled:false)` 空模板/空索引/`memory_disabled`、`/memory-injection?mode=disabled`、revoked session 注入不含 canary（无 grant 时 scopes 空）；按会话运行时开关 UI 留 CT5；外部独立运行未受影响由隔离目录保证 |

## 5. 关键语义摘要（详见 `docs/CT3_SPEC.md` 与 `API_v1.md` 追加节）

- **存储**：独立 `<dataDir>/memory/memory.sqlite3`（`memory_migrations` v1，7 表；主库迁移 v5 不变）；`<dataDir>/memory/views/<scope_id>/MEMORY.md` 与 `topics/<entry_id>.md` 为原子重建视图，唯一权威是 SQLite。
- **权限**：HTTP 管理端点与工具桥默认 `owner`；工具桥身份取请求头 `x-nexus-session-id` / `x-nexus-reviewer-id`（不信 body）；reviewer 任何记忆接口/工具 403 `NXC-MEMORY-ACCESS-DENIED` 并记 `reviewer_no_memory`；grant 默认只读（`can_read:true, can_write:false, can_forget:false`）。
- **写入**：`upsertEntry` 幂等键 `(scope_id, idempotency_key)`；tombstone 命中幂等键 409 防复活；敏感内容 7 模式 400 `NXC-MEMORY-SENSITIVE-CONTENT` 不落库；修订 `revision+1` + `content_hash` sha256；`expected_revision` CAS 冲突 409 `NXC-MEMORY-CONFLICT`；`forget` `archive`（archived + rev+1，保留数据）或 `delete`（tombstone 含内部幂等键、删条目、保留 revisions）。
- **索引/检索**：默认 1500 tokens（≈4 字符/token），200 行 / 25KB 硬上限；分组优先级 user→project→feedback→reference，`updated_at DESC`；`truncated` 不丢 DB；搜索默认仅 active、LIKE 转义、分页 total/limit/offset。
- **注入清单 `buildInjection`**：disabled → 空模板/空索引 + `memory_disabled`；read_only → 只读模板 + 工具列表仅 index/search/read + `read_only`；reviewer → 固定模板 + `reviewer_no_memory` 且零 scope/索引；超预算 → `index_truncated`。
- **Fresh-Eyes**：`prepareReview` 新建 `temp_reviewer`（`memory_scope:"none"`）+ 全新使命内部会话（`harness_session_id:null`、`mission_id` 绑定、普通 `/sessions` 不可见）+ `review_runs` isolation（`fresh_session:true, memory_injection:"none", history_passed:false, resume_disabled:true, harness_auto_memory:"unknown", project_instructions:"unknown"` + `degradation_labels`）+ `review.started`；`recordReport` 写 findings（`finding_no` 1..n、`disposition:"unreviewed"`）→ `completed` + `review.completed`；重复提交 409 `NXC-REVIEW-INVALID-STATE`。
- **NM2/D-042**：`manifest` `<dataDir>/memory/injection-manifest.json`（`version:1`，保留最近 100 条，原子写；字段见 API 文档）；cc-haha `CLAUDE_CONFIG_DIR`、codex `CODEX_HOME`、claude-code `CLAUDE_CONFIG_DIR`、mcode `MINIMAX_DATA_DIR` 受管路径默认在 `<dataDir>/harness/<id>/home`；`describe()` 只 stat；不复制凭据；`global_config_touched:false`。

## 6. 未验证 / 已知限制（如实）

- **MCP / 受控 CLI 进程桥未接入**：CT3 只提供等价 HTTP 工具桥 `POST /api/v1/memory/tools/:tool`；harness 内模型尚不能直接调用 `nexus_memory.*` 工具（因此 T01/T02 的模型工具读写部分未真测）；留 CT4/后续适配器接入。
- **自动提取 / AutoDream / 记忆模型调用预算**（T05/T06/T13）：留 CT4（NM3）。
- **记忆管理 UI / 会话「记住/忘记/本次不读取/完全无记忆」按钮 / 原生隔离状态 UI**（T20 UI 部分）：留 CT5（NM5）；当前只有 REST/WS 与注入清单。
- **旧记忆「AI 整理归类」**：CT3 仅启发式 `suggested_type/suggested_scope_kind` + 用户确认/编辑导入；AI 归类增强留后续。
- **运行时隔离范围**：cc-haha/codex 真实 canary 验证；claude-code/mcode 隔离代码已接入但未真实登录/实测；DSH/Hermes 依赖各自配置 home（未真测）；antigravity 机制未知且本机不可用，**未隔离**（不宣称七家全部隔离）。
- **codex 原生记忆关闭**：已传 `--disable memories` 与 `-c features.memories=false`（0.177.4 启动与真实回合正常）；未单独传 `memories.use_memories`/`memories.generate_memories=false`，未做预植原生记忆回归；`features list` 实际生效未单独抓取。
- **cc-haha 原生记忆关闭**：`autoMemoryEnabled:false`/`autoDreamEnabled:false`/`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` 与隔离目录生效（两轮后无 memory 文件）；原生自动提取子代理/AutoDream 长程后台行为未单独回归；`CLAUDE.md` 等原生项目指令加载行为仍 pending。
- **Fresh-Eyes 真实验证**：仅自动化/夹具；未对真实 harness 跑审查员会话 canary；`harness_auto_memory`/`project_instructions` 仍标 `unknown`。
- **此前真测在用户默认目录留下的旧会话**（`~/.codex` 等）：按 D-042 ⑤ 不自动删除（也不写/删受保护目录）；用户可自行在 ChatGPT/Codex 中清理或另行授权处理；新调用默认已走隔离目录。
- **`~/.nexuscore`**：仍仅保留 M4 记录在案的空 `tmp/` 目录（本阶段未新增写入）；建议用户手动删除。
- **观察项**：server 全量测试偶发单文件级时序失败（如 `runtime-standalone.test.js`，多轮两遍复跑均全绿）；小浣熊偶发执行器限制/临时日志，主控逐单清理复跑。
- **实现偏差/补充（已记录）**：CT3-BE-01 重名符号改名；`nxm` 的 `memory_tombstones` 内部列 `idempotency_key` 不在契约视图；`prepareReview` 的 `harness_auto_memory/project_instructions` 按规范标 `unknown`；`buildInjection` 的 disabled 模板为空串；`SessionRuntime` provider 异常降级对象 `degradation_labels:["memory_unavailable"]`；`defaultAdapters` 的受管隔离目录默认开启（未登录时如实 `not_configured` 并给官方登录提示）。

## 7. 下一步（CT4）

1. **CT4（持续思考模式阶段 4）**：含 **NM3**（自动提取队列 + AutoDream 周期整理 + 记忆模型调用预算，T05/T06/T13）、**NM4**（团队/使命/身份整合）、**CT4 主体**（Lead 动态规划、真实周期执行、任务级审批自动创建、自动预留/结算、跨使命/成员记忆作用域接线）；开工前按 D-033/D-041/规范 §16 需向用户确认 AutoDream 是否默认开启与消耗限额、旧规则文件候选导入细则等；并把 MCP/受控 CLI 进程桥评估纳入适配器接入。
2. 之后 CT5（含 NM5 记忆管理 UI、审批/通知 UI）→ M5（O-002/O-004 前问用户）→ M6（Tauri 2 壳 + Win10/11 + Ubuntu 安装包；O-006/签名/构建环境需问）→ CT6。
