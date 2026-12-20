# 代码审查记录（2026-12-18，真实模型团队 · 只读）

## 1. 背景与方式

- 依据 D-037，真实测试统一使用用户 ChatGPT Plus 账号（`codex` 执行器，`@openai/codex 0.177.4`），模型 `gpt-6-luna`、`effort=max`。
- 主控在启动「Todo Studio 工作流测试团队」的同时，另起一个 **NexusCore 代码审查团队**（独立临时数据目录 + 随机端口，与测试团队并行）：
  - 团队：`NexusCore 代码审查团队`（`review-1797588620511`），lead=`后端审查员`，member=`前端审查员`；
  - 权限：`permission_mode="read-only"`（codex sandbox read-only，审批策略 never），会话 `workspace_path = C:\chang_tian_\NexusCore`（仓库根）；
  - 任务：`R1 后端与安全只读代码审查`、`R2 前端与交互只读代码审查`（分别指派，均 `writable_scope: []`，要求只在最终回复正文输出缺陷清单、不修改/创建/删除任何文件、不运行会写文件的命令）。
- 运行结果：2 个任务各 1 次尝试全部 `succeeded`，耗时 825.6s，总用量 392,215 tokens（input 364,106 / output 28,109 / cache_read 345,452 / reasoning 23,004）；团队随后 `archived`。
- 主控核对：审查期间仓库源码/文档无新增或改动文件（仅 `.dispatch/real-test/` 下自身产物），`~/.nexuscore` 未创建。
- 审查原文：`.dispatch/real-test/review-1797588620511/review-result.md`（本地临时产物，未纳入版本管理）。

## 2. 审查发现（15 条，主控逐条对照源码确认为真实缺陷）

### 高（3）

| # | 发现 | 定位 | 修复单 |
|---|---|---|---|
| H1 | 同一会话并发 `POST /messages` 可同时通过忙碌检查（`await requireReady` 之前检查），启动两个轮次；`live` 只保留后者，前者 turn 永久 `running`，且两 agent 并发操作同一工作区 | `apps/server/src/runtime.ts:220,287,325` | M3-BE-12 |
| H2 | 备份恢复可借归档内 `slots.json` 把文件写到数据目录之外：恢复写入 `payload/harness/dsh/settings/slots.json` 后，`applyDshPlugin` 在 `slotsBefore` 找不到时回退读取刚恢复的 `slots.json`，按 `dsh_home` 写文件且无 containment 校验 | `apps/server/src/backup/service.ts:464,477,514` | M3-BE-11 |
| H3 | `worker.startTask` 在 `await runtime.postMessage()` 返回后无条件把 attempt/成员写回 `running`；等待期间 pause/archive/取消会被覆盖，轮次实际继续执行 | `apps/server/src/teams/worker.ts:629,678,696` | M3-BE-10 |

### 中（9）

| # | 发现 | 定位 | 修复单 |
|---|---|---|---|
| M1 | 暂停消息驱动成员不取消其轮次；恢复后成员回 `idle`，轮次不收尾（自动回复等丢失）；`deliverInbox` 也有同款 await 竞态 | `worker.ts:361,583,605`、`service.ts:1078,1161` | M3-BE-10 |
| M2 | 备份恢复逐条应用无预校验/回滚：坏 `sessions.ndjson` 行导致 job 失败时，之前的设置文件/DB 行已写入，形成部分恢复 | `backup/service.ts:462,541`、`db.ts:693` | M3-BE-11 |
| M3 | POSIX 取消只杀 codex 主进程（`child.kill`），不杀派生命令子进程（win32 有 `taskkill /T`） | `codex.ts:309,329` | M3-BE-13 |
| M4 | 并发对同一父会话 `createTeam` 可绕过唯一性检查（检查后有 awaits，索引非唯一） | `service.ts:322,342`、`db.ts:249` | M3-BE-12 |
| M5 | WebSocket 半开不会因心跳超时重连：只发 ping，无 pong 截止时间，`useNexus` 未传 `onPong` | `useNexus.ts:242,264`、`ws.ts:168,246` | M3-FE-04 |
| M6 | 团队事件回补只取最早一页（`after_seq=0, limit=300` 忽略 `has_more`）；>300 条时游标越过缺口永久丢事件；`refresh` 单页也追不平 | `useTeamWorkspace.ts:64,70,73` | M3-FE-05 |
| M7 | 发送期间输入框仍可编辑，成功回调无条件 `setValue("")` 会清掉新输入草稿 | `Composer.tsx:62,68,70,167` | M3-FE-06 |
| M8 | 团队列表刷新响应直接替换列表，可能覆盖请求期间到达的实时事件（新团队消失/状态回退） | `useTeams.ts:48,52,72` | M3-FE-04 |
| M9 | 收件箱切换成员/状态后旧请求迟到响应写入当前面板，且旧请求结束会关掉新请求 loading | `TeamMessagesPanel.tsx:127,136,286,304` | M3-FE-05 |

（合计：高 3 / 中 9 / 低 3 = 15 条，与原审查 R1（高 3、中 4、低 1）+ R2（中 5、低 2）一致。）

### 低（3）

| # | 发现 | 定位 | 修复单 |
|---|---|---|---|
| L1 | 创建团队/成员失败时已创建的会话不清理（孤儿会话） | `service.ts:346,350,398,444` | M3-BE-12 |
| L2 | REST 请求无超时（`fetch` / `response.text()` 挂起使操作永不结束） | `api.ts:140,154,162` | M3-FE-04 |
| L3 | 尝试记录加载失败被缓存为 `failed`，同面板内无法再次点击重试 | `TeamTasksPanel.tsx:151,161` | M3-FE-06 |

## 3. 审查已核对未见明显问题的模块

- `/api/` Bearer 鉴权与 WS 握手 token/`after_seq` 校验；HTTP 日志不记录 query/Authorization/body。
- mailbox 路径段与 `file_rel` 校验（拒绝斜杠/反斜杠/`..`）。
- 团队事件分页 schema（limit 1..1000）与 `seq > cursor` 升序查询。
- 归档条目路径校验（拒绝绝对路径/盘符/反斜杠/`..`）与条目大小/SHA-256 校验（H2 来自信任归档内 `slots.json` 元数据，而非 tar 路径校验缺失）。
- 会话事件去重与快照水位保护；Markdown 渲染为 React 节点（无原始 HTML 注入），外链仅 HTTP/HTTPS 且带 `noopener noreferrer`。

## 4. 修复与回归

- 修复工单：`docs/workorders/M3-BE-10.md`、`M3-BE-11.md`、`M3-BE-12.md`、`M3-BE-13.md`、`M3-FE-04.md`、`M3-FE-05.md`、`M3-FE-06.md`；各单报告见 `docs/reports/<task-id>.md`，主控逐单独立复跑验收。
- 另由主控真实运行发现的运维参数问题 `M3-BE-14`（worker 默认无输出超时 120s/最大 1800s 对真实 codex max effort 长静默不足，实测出现 229.8s/127.1s 静默）一并修复为默认 600s/3600s。
- 最终聚合验证结果见 `docs/VERIFICATION_REAL_TEST_1.md`。
