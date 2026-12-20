# UI 重做验收记录（2026-12-20）

> 对应需求：内置界面「太简陋/不好看」需彻底重做；同时补上 UI 包导入入口与缺失界面。
> 实现方式：由 cc-haha CLI 直接调用星盘（GPT）供应商模型 `gpt-6.3-astra` 完成（任务书 `.dispatch/cc-haha/UI_REDESIGN_BRIEF.md`，运行器 `.dispatch/cc-haha/run-cc-haha.mjs`，日志 `.dispatch/cc-haha/logs/ui-redesign-1.jsonl`；约 52.7 分钟 / 35 轮，exit 0）。主控负责独立复跑、修复遗留缺陷与收尾发布。

## 1. 交付内容

### 1.1 设计系统与 Shell

- 新增/重写样式：`apps/desktop/renderer/src/styles/{tokens.css,shell.css,panels.css,session.css,team.css}`，精简 `app.css`；重写 `host/host.css`、`host.html`、`features/ct5/ct5.css`、`features/m5/m5.css`。
- Shell 组件：`src/components/shell/{WorkspaceBar.tsx,CommandPalette.tsx,ShellDialog.tsx,SidebarFrame.tsx,WelcomeView.tsx}`。
  - 顶部 5 个工作空间标签（`data-ws="sessions|missions|memory|evolution|settings"`，`role="tablist"`，方向键/Home/End 切换）。
  - 命令面板 `Ctrl+K`（原生 `<dialog>` 模态，`Esc` 通过 `cancel` 事件关闭）、`?` 快捷键帮助、快捷键 `Ctrl/Cmd+1..5`。
  - 顶栏「UI 包」按钮（打开 UI 包中心）与通知铃铛。
- 侧栏：搜索筛选（会话标题/执行器/模型/状态与团队名/状态本地过滤）、会话置顶与取消置顶（`localStorage` 键 `nexuscore.pinnedSessions`）、折叠/展开、主题循环（跟随系统/浅色/深色）、执行器状态与连接状态保留。
- 会话/团队视图重做：`App.tsx`、`components/{Composer,Icons,NewSessionPanel,Picker,SessionHeader,Sidebar,Toasts}.tsx`、`components/sessionCopy.ts`、`components/team/teamCopy.ts`；会话记忆条保留 `data-testid="ct5-session-memory-strip"` 与 4 个操作/「记住…」/「打开记忆管理」。

### 1.2 工作空间

- **会话**：新对话界面、新建会话面板、消息时间线、团队视图（成员/任务/消息/事件/派单/画像/预算）。
- **使命**：`features/ct5/{MissionWorkspace.tsx,MissionReviews.tsx,WorkspaceUI.tsx,strings.ts}` 重做；决策中心（选项单选、批准/拒绝/暂缓）与独立审查 runs/findings 处置与沉淀保留。
- **记忆**：`features/ct5/MemoryWorkspace.tsx` 重做（条目/索引/自动提取与 AutoDream/权限/规则提案/旧记忆导入/接管状态）。
- **演化（新增）**：`features/evolution/{api.ts,EvolutionWorkspace.tsx,evolution.css,strings.ts,api.test.ts}`。
  - Agent 派生与继承：按使命列出 Agent 成员，查看当前绑定、派生成员（源/目标使命、行为倾向、记忆域 `mission|agent|none`、显式继承记忆条目或手填条目 ID、备注；新派生成员为 `suspended`）、启用 Agent（`suspended → active`）、换绑配置。
  - 改进提案：新建（层级 `skill|workflow|plugin|system`、标题、理由、提案 JSON 对象 ≤64KB）、状态/层级筛选、人工审批（批准/拒绝 + 备注）。
  - D-035 / D-046 约束在界面中明确提示：派生不复制权限与私有历史、不自动启用；审批仅记录不自动应用。
- **设置（7 标签）**：`features/m5/{SettingsWorkspace.tsx,Appearance.tsx,panels/AboutPanel.tsx,strings.ts}`。
  - 新增第 7 标签「界面与 UI 包」：外观（强调色、显示密度舒适/紧凑、减少动效、主题模式切换）、UI 包中心、快捷键帮助、系统信息；`src/main.tsx` 启动即应用外观偏好（`localStorage`）。

### 1.3 UI 包中心（`features/packs/{UiPackCenter.tsx,UiPackCenter.css}`）

- 入口：顶栏「UI 包」按钮（打开 Shell 模态中的 `UiPackCenter`）与「设置 → 界面与 UI 包」。
- 功能（`data-testid="ui-pack-center"`）：
  - 选择 `.zip` 文件上传导入：`POST /api/v1/ui-packs/import`，`content-type: application/zip`，请求体为文件 `ArrayBuffer`；
  - 按本地目录绝对路径导入：`POST /api/v1/ui-packs/import`，JSON `{ source_path }`；
  - 导入成功后自动尝试激活（约 1.5 秒热切换），激活失败时提示可手动激活；
  - 列表：当前激活卡片（名称/版本/ID/来源/大小/generation/能力）、已安装包卡片、激活/重载/删除（`window.confirm` 二次确认，内置包不可删）、查看清单、刷新列表、恢复默认界面（激活 `nexus-default`）；
  - 打开宿主管理器：iframe 内 `postMessage({source:"nexus-pack",type:"nexus:open-manager"})`，顶层则跳转 `./host.html?manager=1`。
- 宿主管理器（`host/HostApp.tsx`）同步重做样式，保留原有导入/激活/重载/删除/恢复默认能力。

### 1.4 后端 ZIP 兼容（主控修复）

- 问题：PowerShell `Compress-Archive` / Windows 资源管理器生成的 ZIP 条目名可能使用 `\` 分隔（如 `views\dynamic.js`），服务端 `zip.ts` 原先以 `zip_path_unsafe` 拒绝，导致 Windows 用户打包的合法 UI 包无法通过界面上传。
- 修复：`apps/server/src/ui-packs/zip.ts` 读取中央目录条目名后先 `.replace(/\\/g, "/")` 再调用 `assertSafeEntryName`；`..`、绝对路径/盘符、NUL、空段等仍拒绝。目录导入（`importFromEntries`）与 `nexus-ui-pack.json` 清单路径校验仍要求 `/`。
- 测试：`apps/server/test/ui-pack-service.test.ts` 新增「Windows 反斜杠 ZIP 可导入且 `resolveFile("views/dynamic.js")` 成功」与「`..\evil.txt` 仍以 `zip_path_unsafe` 拒绝」用例；原有 `importFromEntries` 对 `a\b.txt` 拒绝保持不变。
- 文档同步：`docs/UI_PACK_SPEC.md`、`docs/UI_PACK_CLOUD_AGENT_HANDBOOK.md`、`dist-docs/ui-pack-cloud-bundle/**`（含 `TASK_PROMPT_TEMPLATE.md`）；重建 `dist-docs/UI_PACK_cloud_agent_bundle_v1.0.zip`（条目统一 `/`，60,719 → **62,346 字节**，SHA256 `ae316fd31bcb65cb7107fad3d2428d9e2c5a3b8b0adf806a47353e778cd0cedf`）。

## 2. 主控修复记录

1. `features/evolution/api.ts`：
   - `listAgents` 原调用不存在的 `GET /missions/:id/agents`，改为 `GET /api/v1/missions/:id` 并从响应取 `agents`；
   - `listSourceScopes` 原按 owner 匹配 scope，因 owner 恒为 `"owner"` 无法定位，改为按确定性 scope id（`scope_mission_<mission_id>` / `scope_agent_<agent_id>`）匹配。
   - `features/evolution/api.test.ts` 相应更新并新增测试（renderer 229 条）。
2. `apps/server/src/ui-packs/zip.ts`：Windows 反斜杠 ZIP 条目规范化（见 §1.4）。
3. 主题切换为 `system → light → dark` 循环（点击一次从 system 到 light 属预期行为，非缺陷）；命令面板 `Esc` 由原生 `<dialog>` 的 `cancel` 事件关闭，已在真实浏览器用 CDP 键盘事件验证。

## 3. 验证（2026-12-20，主控独立复跑，全部离线）

| 项目 | 结果 | 证据 |
| --- | --- | --- |
| contracts 测试 | 150 通过 | `pnpm --filter @nexuscore/contracts test`（见 `docs/VERIFICATION_CT6.md` 基线） |
| server typecheck / build | exit 0 / exit 0 | `.dispatch/verify/UI2-MC-server-typecheck.txt`、`UI2-MC-server-build.txt` |
| server 测试 | **751 pass / 0 fail**（168 suites） | `.dispatch/verify/UI2-MC-server-test.txt`（含 ZIP 反斜杠新增用例） |
| renderer typecheck / build | exit 0 / exit 0（`dist/index.html` + `dist/host.html`） | `.dispatch/verify/UI2-MC-*`（主控复跑） |
| renderer 测试 | **19 文件 / 229 条全过** | 主控复跑（`workspaces.test.tsx`、`renderer.test.ts`、`evolution/api.test.ts` 等） |
| 新 UI 真实浏览器功能 QA #1 | **30 PASS / 0 FAIL**，0 控制台错误 / 0 异常 | `.dispatch/verify/ui-redesign-func-out.txt`（脚本 `ui-redesign-func-qa.mjs`） |
| 新 UI 真实浏览器功能 QA #2 | **28 PASS / 0 FAIL**，0 控制台错误 / 0 异常 | `.dispatch/verify/ui-redesign-func2-out.txt`（脚本 `ui-redesign-func-qa2.mjs`，含 ZIP 上传导入 Hello Pack） |
| 浏览器截图 QA | 14 项通过 / 0 失败 | `.dispatch/verify/ui-redesign-shots.mjs`，截图 `ui-redesign-shots/`、`ui-redesign-shots3/` |

QA #1 覆盖（`ui-redesign-func-qa.mjs`）：应用就绪 5 工作空间标签、会话对话发送与回复、团队视图、演化工作空间（使命 Agent 列表、改进提案列表与界面批准、派生成员为 `suspended`）、设置 7 标签、UI 包目录导入与恢复默认、`Ctrl+K` 原生 dialog 打开与 Esc 关闭、主题切换两次到 dark、通知面板、打开宿主管理器跳转 `host.html?manager=1`、无异常。

QA #2 覆盖（`ui-redesign-func-qa2.mjs`，真实浏览器无头 Edge + CDP + 真实后端 + Vite dev）：使命契约与决策选项选择、界面「批准」并持久化为 `approved`、记忆工作空间条目列表/详情正文/接管状态矩阵、会话记忆条「本次不读取/完全无记忆/本次不生成/默认」4 项持久化、设置模型画像/额度与预算/备份与恢复/关于与帮助标签渲染、`<input type=file>` 注入 `hello-pack-ui-test.zip` 后点击导入按钮 → 列表出现「Hello Pack」并自动激活热切换、无控制台错误与未捕获异常。

## 4. 已知 / 未验证

- 外观偏好（强调色/显示密度/减少动效）与侧栏置顶保存在当前浏览器/WebView 的 `localStorage`，不跨设备同步、不写入服务端数据库。
- 侧栏搜索筛选为本地过滤，不是后端全文搜索；会话归档、项目模板、可复用团队模板未实现。
- 演化工作空间使用既有 CT4/CT6 REST 端点；真实模型多周期演化 / 真实 harness 未跑（与 CT6 相同）；改进提案审批仅记录结果，不自动应用（D-035）。
- UI 包 ZIP 兼容只针对条目名 `\` 规范化；清单（`nexus-ui-pack.json`）内路径仍必须是 `/`；加密 ZIP、ZIP64、符号链接、非 store/deflate 压缩、可执行扩展名、大小/条目数限制等既有拒绝规则不变。
- 真实桌面壳（Tauri WebView2）内的鼠标手测未逐项进行：自动化浏览器 QA 使用同源 `host.html`/`index.html` + Vite dev + 本地后端；安装包冒烟见 `docs/VERIFICATION_M6.md`。
