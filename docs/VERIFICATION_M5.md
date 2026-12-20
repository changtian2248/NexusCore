# M5 验收记录 · 设置页、槽位、额度与体验（前端工作空间 + 首次向导 + 性能实测）

> 日期：2026-12-20 · 依据：ROADMAP § M5、D-046 ③（额度=本地台账/手填 + 本机只读探测，不访问供应商额度接口、不读凭据）、`docs/BACKUP_SPEC.md`、`docs/BACKUP` 相关契约（`install.ts`/`backup.ts`/`profile.ts`/`budget.ts`/`ct/mission-budget.ts`）。
> 说明：M5 的「设置工作空间」挂接在 CT5 引入的顶部工作空间条（会话/使命/记忆/设置）上，后端安装中心/备份中心/画像/团队预算来自 M2.5/M4 既有实现；本阶段新增 `M5-FE-02` 前端实现与验证。

## 1. 交付范围（M5-FE-02）

- 新增 `apps/desktop/renderer/src/features/m5/`：`api.ts`、`logic.ts`、`logic.test.ts`、`perf.ts`、`strings.ts`、`ui.tsx`、`SettingsWorkspace.tsx`、`OnboardingWizard.tsx`、`m5.css`、`panels/{ExecutorsPanel,SlotsPanel,ProfilesPanel,BudgetPanel,BackupPanel,AboutPanel}.tsx`。
- 修改 `apps/desktop/renderer/src/App.tsx`：`workspace` 扩展为 `"sessions" | "missions" | "memory" | "settings"`；工作空间条新增「设置」；`ready` 时挂载 `OnboardingWizard`（自管显示，不阻塞主界面）；全局快捷键 `Ctrl/Cmd+1/2/3/4` 切换四个工作空间（忽略输入框/可编辑元素内触发，判定在 `shortcutWorkspace` 纯函数）；导入 `m5.css`；保留 CT5-FE-01 全部既有逻辑不变。
- **设置工作空间 6 个标签**（仅挂载当前标签页，各页独立加载/错误/刷新）：
  1. **执行器**：`GET /api/v1/install/overview` 卡片（已安装/版本/availability/auth_state/detected_via/installable 中文徽标/manual_hint/槽位/推荐）、`harnesses` 模型查看、`GET /install/catalog/:harness/versions` 选版本、`POST /install/jobs`（**先 window.confirm，不静默安装**）、任务进度轮询（1.5s 至终态）、`POST /install/jobs/:id/cancel`、错误码/提示展示（含离线/目录查询失败）。
  2. **槽位**：`GET /api/v1/slots?harness=` 表格（harness/id/version/label/status/size/installed_at/source）、`DELETE /api/v1/slots/:harness/:id`（`{ purge }` 二次确认，取消=仅移除登记）；说明 DSH 多版本槽位隔离与 0.1.x 只读成员限制。
  3. **模型画像**：`GET/POST/PATCH /api/v1/profiles`、`POST /profiles/:id/reset`（label、ratings 1..5、strengths/weaknesses/best_for、notes、flagship、observed 展示；表单校验、只输出变更字段）。
  4. **额度与预算**（D-046 ③）：团队预算 `GET/PATCH /api/v1/teams/:id/budget` + `GET /teams/:id/budget/reservations`（hard/soft/unknown reserve/成员明细与 member_caps 编辑、预留记录表）；使命预算 `GET /api/v1/missions/:id/budget` 本地台账展示（used/reserved/unknown/hard/available/granted/period 等实际字段，`frontier` 显示无上限）；固定说明「本地台账/手填 + 本机只读探测，不访问供应商额度接口、不读取任何凭据」。
  5. **备份与恢复**：`GET /api/v1/backup/presets` 内置/用户预设卡片 + 另存为我的预设/删除；新建备份表单（范围 all/harnesses 多选、预设 settings/standard/full/custom/我的预设、custom 类别勾选（8 类中文标签）、`include_sessions` 默认关、可选密码两次输入+强度提示+忘记密码警告）；`POST /backups` → 任务进度轮询（1.5s 至终态）→ 刷新列表与完成摘要；备份列表（时间/范围/预设/大小/含密钥/含会话/导入标记）；预览恢复 `POST /backups/:id/restore/preview` 展示 RestorePreview（条目数/大小/分类/会话摘要/warnings/secrets_not_restored/plugins_to_reinstall）→ 确认恢复 `POST /backups/:id/restore {password?,confirm:true}` → 轮询任务；导出（`GET /backups/:id/export` 下载）、删除（confirm）、导入（路径 → `POST /backups/import`）；备份/恢复任务列表。
  6. **关于与帮助**：版本/数据目录说明、已知限制摘要、快捷键说明、**本地性能自测**（`PerfProbe` 连续 30 次纯本地逻辑计时，展示 P95 与是否 < 150ms；实测见 §3）。
- **首次上手向导 `OnboardingWizard`**：仅当 `GET /api/v1/onboarding` 返回 `first_run && !dismissed` 且用户未在本次会话关闭时显示模态浮层；步骤 1「本机执行器扫描」（`install/overview` 卡片列表 + 刷新；仅 `installable==="one_click"` 且未安装项显示「一键安装」：`window.confirm` 后才创建安装任务并轮询进度/取消/展示 error.code+message+hint；`manual`/`blocked` 显示 manual_hint；**不自动安装**）；步骤 2「推荐起步配置」（`onboardingPlan` 推荐项与上手步骤）；「完成并关闭」→ `POST /onboarding/dismiss`（失败显示但不阻塞关闭）。
- **纯逻辑模块 `logic.ts`/`perf.ts`**：`describeInstallJob`、`buildInstallJobBody`、`selectInstallVersions`、`describeSlot`、`formatBytes`、`profileFormDefaults/buildCreateProfileBody/buildPatchProfileBody`、`buildBackupBody`、`describeBackup`、`describeBudgetLedger`（来源标签：官方用量(provider)/未知估算/手填预算/批准增额/本地台账）、`onboardingPlan`、`shortcutWorkspace`、`computePercentile`、`PerfProbe`、`formatPercent`/`formatDateTime`。
- 新增 `logic.test.ts` **34 条**（vitest 纯逻辑）。

## 2. 验收结果（主控独立复跑）

> 说明：`M5-FE-02` worker 子代理在写完代码与测试后会话被中断（host 侧 lost，未落盘自己的验收日志）；主控在文件落盘后独立完成全部验收，结果全部通过、无代码缺陷需修。

- `contracts test`：tests 150 / suites 54 / pass 150 / fail 0（`CT5-FE-01-MC-*` / 最终全仓复跑见 `FINAL-all-tests.txt`）
- `renderer typecheck`：exit 0（`.dispatch/verify/M5-FE-02-MC-typecheck.txt`）
- `renderer test`：**Test Files 17 passed (17) / Tests 216 passed (216)**，fail 0（基线 182 + M5 新增 34；`.dispatch/verify/M5-FE-02-MC-test.txt`）
- `renderer build`：exit 0；`dist/index.html=true`、`dist/host.html=true`（`.dispatch/verify/M5-FE-02-MC-build.txt`）
- 全仓最终测试（contracts + server + renderer）见 `docs/VERIFICATION_CT6.md` / `.dispatch/verify/FINAL-all-tests.txt`。

### 2.1 真实浏览器验证（与 CT5 共用一份冒烟）

- 脚本 `.dispatch/verify/ct5-browser-smoke.mjs`，输出 `.dispatch/verify/ct5-browser-smoke-out.txt`，**49 PASS / 0 FAIL**（真实后端 + Vite dev + 无头 Edge）。其中 M5 相关断言：
  - 工作空间条渲染 `会话/使命/记忆/设置` 4 标签；
  - 点击「设置」→ `[data-testid="m5-settings-workspace"]` 渲染，6 个标签文本精确为 `执行器, 槽位, 模型画像, 额度与预算, 备份与恢复, 关于与帮助`；
  - 点击「关于与帮助」→ 渲染本地性能自测/快捷键说明。
- 首次向导：冒烟通过 `POST /api/v1/onboarding/dismiss` 关闭以避免浮层遮挡（向导显示条件与 dismiss 接口被验证：`dismiss onboarding status=200`）；向导交互细节由 `logic.test.ts` 的 `onboardingPlan`/`buildInstallJobBody` 等单测与既有后端测试覆盖，**未在真实浏览器逐屏点击**（见 §4 已知限制）。
- 备份/安装/槽位/画像/额度面板的真实写操作（创建备份、恢复、安装任务、删除槽位、PATCH 预算/画像）未在浏览器冒烟中执行（避免真实安装耗时与改动测试数据）；这些后端接口由 M2.5/M4 既有测试覆盖，前端面板已通过真实渲染验证与纯逻辑单测覆盖。

## 3. 性能实测（M5「普通本地操作 P95 < 150ms」）

- 脚本：`.dispatch/verify/m5-perf-measure.mjs`；输出：`.dispatch/verify/m5-perf-measure-out.txt`；**10 PASS / 0 FAIL**。
- 环境与方法：真实后端 `apps/server/dist/main.js`（临时 dataDir，随机端口）+ Vite dev（5173）+ **无头 Edge**（CDP，窗口 1440×1000），本机开发环境（Windows，非用户办公本）；种子 1 会话 + 1 使命 + 1 记忆条目并 `dismiss onboarding`。
  - 本地 REST：Node `fetch` 直连后端（带 Bearer），30 次取后 25 次统计；
  - UI 操作：在页面内用 `performance.now()` 计时，点击后逐帧 `requestAnimationFrame` 轮询直到目标界面节点出现；每种操作预热 3 次后测 **20 次**（工作空间切换每次先回「会话」再切目标；UI 计时含至多 1–2 帧 rAF 等待约 16–33ms，属乐观偏保守口径）。
- 实测结果（ms）：

| 操作 | n | min | P50 | **P95** | max | mean |
|---|---:|---:|---:|---:|---:|---:|
| REST `GET /api/v1/sessions` | 25 | 0.94 | 1.54 | **2.24** | 3.18 | 1.58 |
| REST `GET /api/v1/missions` | 25 | 1.07 | 1.44 | **2.41** | 3.90 | 1.61 |
| REST `GET /api/v1/memory/scopes` | 25 | 0.74 | 1.06 | **1.50** | 1.53 | 1.11 |
| UI 切换工作空间「使命」 | 20 | 22.1 | 30.9 | **54.8** | 57.5 | 35.86 |
| UI 切换工作空间「记忆」 | 20 | 5.9 | 23.4 | **29.4** | 29.5 | 22.16 |
| UI 切换工作空间「设置」 | 20 | 22.5 | 28.9 | **49.8** | 61.5 | 34.78 |
| UI 切换工作空间「会话」 | 20 | 3.8 | 13.4 | **16.5** | 18.6 | 12.47 |
| UI 打开通知面板 | 20 | 8.7 | 35.0 | **63.8** | 65.4 | 34.82 |
| UI 关闭通知面板 | 20 | 8.8 | 33.1 | **51.9** | 54.9 | 28.47 |

- 结论：所有被测本地 REST 与 UI 操作 **P95 均 < 150ms**（最大 P95 为打开通知面板 63.8ms，含 rAF 等待）；满足 M5 目标值。**口径说明**：以上为无头 Edge + 本机开发环境测得；未在用户 Windows 办公本上实测，真实设备与不同数据量（大会话/大记忆列表）下可能更高；「不含真实网络/CLI 调用」。
- 注：后端 `GET /api/v1/install/overview` 等需探测本机执行器的操作未纳入本性能口径（属于系统探测而非普通本地交互）。

## 4. 已知限制 / 未验证项（如实记录）

- **首次向导**：未在真实浏览器逐屏点击（显示条件与 dismiss 已验证，逻辑单测覆盖）；向导内「一键安装」会走真实 npm 安装任务（受网络与权限影响，界面会显示失败原因/可取消），主控未在测试中触发真实安装。
- **体验项缺口**：ROADMAP M5 的「搜索、会话归档、项目模板、可复用团队模板」未在本阶段实现（主题已有；通知由 CT5 提供；快捷键仅实现 `Ctrl/Cmd+1..4` 切换工作空间）；如需补齐可后续单开。
- **备份/恢复/安装写操作**未在浏览器中实际点击（后端由既有测试覆盖；前端面板真实渲染已验证）；导出下载与系统通知在无头浏览器冒烟中未触发。
- **DSH 多版本槽位**：槽位列表/删除 UI 已实现；真实 DSH 多版本安装与隔离依赖安装中心后端（M2.5 既有）与本机 DSH 包源，未在本阶段做真实安装验证。
- **额度面板**为本地台账/手填 + 本机只读探测，不访问供应商额度接口、不读取凭据（D-046 ③）；供应商真实余额不可见属设计边界。
- 性能实测环境为无头 Edge 开发机（见 §3 口径说明），非用户办公本；展示真实数字，不做外推。
- `OnboardingWizard` 挂载在 `App` 顶层，`nexus.phase === "ready"` 时才出现；若 `onboarding` 接口失败则静默不显示（不阻塞主界面）。

## 5. 证据文件索引（`.dispatch/verify/`）

- `M5-FE-02-MC-typecheck.txt`、`M5-FE-02-MC-test.txt`、`M5-FE-02-MC-build.txt`
- `ct5-browser-smoke.mjs`、`ct5-browser-smoke-out.txt`（49 PASS / 0 FAIL，含设置工作空间 6 标签与关于面板）
- `m5-perf-measure.mjs`、`m5-perf-measure-out.txt`（10 PASS / 0 FAIL，含完整 P50/P95/max 统计）
