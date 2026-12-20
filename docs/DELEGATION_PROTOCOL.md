# NexusCore 分工与派单协议（DELEGATION_PROTOCOL）

> 版本：v1.1 · 2026-12-18（v1.0 · 2026-12-17）
> 适用：NexusCore 开发期协作
> 配套：`docs/PROJECT_CHARTER.md`、`docs/ROADMAP.md`、`docs/PRODUCT_DECISIONS.md`、`scripts/dispatch_raccoon.mjs`（现行派单器）、`scripts/dispatch_grok47.py`（历史派单器，2026-12-18 下午起停用）、`docs/RACCOON_ACP_GUIDE.md`

> **⚠ 2026-12-18 下午执行通道变更（D-031，用户指示，硬规则）**
> 自此之后**全部后续任务（后端 + 前端 + 其它实现类任务）统一交给「商汤小浣熊」ACP 运行时的 MiniMax M4 完成**（模型固定为小浣熊默认 `sn-minimax-m4-p`）：
> - 派单命令：`node scripts/dispatch_raccoon.mjs --task-id <id> --prompt-file docs/workorders/<id>.md --cwd <工作区> --timeout 3600000`（先 `--dry-run` 自检；派单器会检查小浣熊默认模型是 MiniMax M4）
> - 接入事实见 `docs/RACCOON_ACP_GUIDE.md`（ACP over stdio 换行 JSON-RPC；`BOX_AGENT_HOME` / `BOX_AGENT_CONFIG_DIR` 必设；不要发 `initialized` 通知；`session/request_permission` 默认放行首个 allow 选项；绝不读取/打印 `auth.json`）。
> - 日志：`logs/raccoon/<id>.log`；报告：`docs/reports/<id>.md`（派单器自动写）。小浣熊消耗的是用户在 xiaohuanxiong.com 的账号额度（用户已明确授权把后续任务交给它）。
> - 旧的 cc-haha / grok-4.7 通道（`scripts/dispatch_grok47.py`）与 MCode `task` 子代理不再用于代码/前端任务（历史工单报告保留存档）。**主控仍负责写工单、审阅、独立复跑验收。**
> - 小浣熊做前端是用户指定的最佳选择：之后前端工单同样走小浣熊 + MiniMax M4。

---

## 1. 角色与写入范围（互不重叠）

| 角色 | 执行通道 | 可写范围 | 绝不可写 |
|---|---|---|---|
| **主控（lead）** | 本 MCode 根会话 | `docs/PROJECT_CHARTER.md`、`docs/ROADMAP.md`、`docs/DELEGATION_PROTOCOL.md`、`docs/PRODUCT_DECISIONS.md`、`docs/CT_PLAN.md`、`docs/VERIFICATION_*.md`、`docs/workorders/**`、`scripts/dispatch_raccoon.mjs` 及协调工具、`.gitignore`、任务书/设计文档副本 | 产品源码（`apps/**`、`packages/**`） |
| **实现者（后端 + 前端，现行）** | **商汤小浣熊 ACP 运行时**（`box-agent-acp.exe`，stdio JSON-RPC）+ **MiniMax M4（`sn-minimax-m4-p`）**；经 `scripts/dispatch_raccoon.mjs` 派单 | 以每张工单「允许写入」清单为准（后端 `apps/server/**`、`packages/contracts/**`、`apps/desktop/src-tauri/**`、`docs/contracts/**`、`README.md` 等；前端 `apps/desktop/renderer/**`、`packages/ui/**`、`tests/frontend/**`；测试与夹具） | 工单未允许的任何目录；`docs/` 下的目标/决策/工单/验证文档；`docs/reports/`；受保护目录；`scripts/` |
| （历史）后端实现者 | cc-haha CLI + grok-4.7 / grok-official（2026-12-18 下午停用） | — | — |
| （历史）前端实现者 | MCode `task` 子代理（2026-12-18 下午停用） | — | — |

铁律：

- **现行全部实现任务（后端、前端、脚本外的产品代码）走小浣熊 + MiniMax M4**；不要再用 grok-4.7 或 MCode `task` 子代理派代码任务。
- 共享契约（`packages/contracts`：API / WS 事件 / 错误码的 zod schema 与 TS 类型）由实现者产出，主控审阅冻结版本；只做向后兼容追加。
- 技术栈已定（D-015）：TS 全栈 + Tauri 2 壳。目录落位：`apps/server`（后端）、`packages/contracts`（共享契约）、`apps/desktop/renderer`（前端）、`apps/desktop/src-tauri`（桌面宿主）。开发期前端跑 Vite dev（5173），后端仅监听 127.0.0.1；Tauri 壳 M5/M6 接入。
- 技术实现取舍由主控决定并写入决策记录；**向用户只问产品功能/体验取舍**，不把技术选型抛给用户。
- 小浣熊权限：派单器默认自动放行它弹出的 `session/request_permission`（含 allow 的选项）；**工单必须把写入范围、禁止目录、禁止真实联网/真实 harness 调用写死**，作为主要约束。

---

## 2. 一次派单的标准流程

1. **主控写工单**：`docs/workorders/<task-id>.md`，自包含（见 §3 / §4 模板）。任务号规则：`M<里程碑>-BE-<序号>`（后端）、`M<里程碑>-FE-<序号>`（前端）。
2. **派单（现行：小浣熊 ACP / MiniMax M4，后端与前端同一通道）**：
   - 先干跑自检（不启动小浣熊、不消耗额度，同时校验默认模型是 MiniMax M4）：  
     `node scripts/dispatch_raccoon.mjs --task-id <id> --prompt-file docs/workorders/<id>.md --dry-run`
   - 正式执行：  
     `node scripts/dispatch_raccoon.mjs --task-id <id> --prompt-file docs/workorders/<id>.md --cwd C:\chang_tian_\NexusCore --timeout 3600000`
   - 产出：`docs/reports/<id>.md`（工具调用摘要 + 模型最终答复）+ `logs/raccoon/<id>.log`（完整协议日志，git 忽略）。默认超时 3600s，可用 `--timeout` 调整。
   - 同一时间只派一个写代码的工单（避免并发写冲突）；需要并行时必须是互不重叠的目录且明确在工单中写清。
   - （历史）`scripts/dispatch_grok47.py` 停用；历史做法（`--resume` 续接 cc-haha 会话）不再作为默认流程。小浣熊当前派单器每次新开会话（ACP `session/new`）。
3. **前端派单**：同样走小浣熊 + MiniMax M4（D-031），工单写入 `docs/workorders/<id>.md` 后用同一命令派发；工单内写清只允许写 `apps/desktop/renderer/**` 等前端范围。
4. **主控独立验收**：**不信子代理报告里的"已验证"**。主控亲自复跑工单中的验收命令、检查改动 diff、确认没有越界写入；涉及真实 harness 调用时前后做受保护路径快照。
   - **额度红线（D-016）**：主控与任何子代理都**不得**擅自做真实模型调用或消耗订阅/token 额度。真实 harness 测试由用户亲自执行，或用户查看账号剩余额度并指定账号/模型后授权；测试场景用完整真实任务（如开发一个小游戏）。开发期自动化验证用 mock 执行器与故障注入。
   - 严格区分证据等级：`真实验证通过` / `仅模拟通过` / `静态确认` / `未验证`，写进报告时不许混用。
5. **失败处理**：同一问题/同一字段连续失败两次就停，换方案或向用户说明后再继续，不硬试。
6. **归档**：验收通过后主控在报告顶部补一行 `主控验收：通过（命令…，时间…）`，并更新 `docs/PRODUCT_DECISIONS.md`（如有决策）与 `docs/VERIFICATION_M<N>.md`。

---

## 3. 后端工单（grok-4.7）模板

```md
# 工单 <task-id>：<一句话标题>

你是 NexusCore 的后端实现者（cc-haha CLI / grok-4.7）。只做后端，不写任何前端代码。

## 0. 工作区与硬约束
- 工作区根：C:\chang_tian_\NexusCore
- 只允许写入：<目录/文件清单>（不要写 docs/reports/<task-id>.md：主控派单器会自动生成报告；也不要在仓库根留 verify.txt 之类临时文件）
- 只允许读取：工作区内 + 下列指定路径；禁止读取任何凭据值（只可判断文件/键是否存在）
- 禁止写入：%APPDATA%\cn.org.hermesagent.desktop.teams、%LOCALAPPDATA%\Hermes Agent CN Teams、~/.codex、~/.claude、~/.dsh、~/.minimax、~/.mavis、C:\Users\Administrator\grok-proxy\mihomo.yaml
- 不执行外部 CLI 的 --version 探测；密钥不进 argv/日志/报告/测试；临时文件清理用 ignore_errors 且不掩盖主错误
- 进程管理红线：**只能按自己启动的 PID 或监听端口的 PID 精确终止**（如 taskkill /PID <pid> /T /F）；**禁止按镜像名批量杀进程**（如 `taskkill /IM node.exe`、`Stop-Process -Name node`），以免误伤用户其它程序
- 不复制来源不明的代码；不绕过任何授权/地区/封禁

## 1. 必读（读完后立即动手，最多 N 次文件读取）
- <文档/文件路径>（已核实的 anchor：...）

## 2. 任务
<编号列表：要交付的功能、行为、边界条件>

## 3. 契约（必须遵守/产出）
<API / WS 事件 / 数据结构 / 错误码；如无则写"无变化">

## 4. 验收（必须实际运行并把输出贴进报告）
- <命令 1>
- <命令 2>

## 5. 报告格式（中文）
- 完成/未完成项
- 改动文件清单
- 契约变化（如有）
- 实际运行的验收命令与输出摘要
- 已知风险与未验证项
```

要点（来自旧项目教训，§14）：

- 工单必须**自包含**；把已核实的路径/anchor 直接写进工单；写死"读完指定文档就动手，最多 N 次读取"，否则子代理会把上下文花在读代码上。
- 写入范围用目录级条目，前端/后端互不重叠。
- 大任务拆小：一次工单一个可独立验收的闭环。
- 派单器在 cc-haha 结束时可能收到后台任务的迟到 `result` 通知；派单器已按"`num_turns` 最大、其次正文最长"选取主答复，后端不要自己写 `docs/reports/`。
- 契约 v1 已冻结（D-019）：后端工单默认不得改 `packages/contracts`；确需新增字段时只增不改，并同步 `docs/contracts/API_v1.md` 与版本说明。

---

## 4. 前端工单（MCode 子代理）模板

用 `task` 工具（`agent_name: worker`）派发，内容自包含：

- 角色：NexusCore 前端实现者（React + Vite + TypeScript），只写前端目录。
- 必读：`docs/contracts/` 中对应的契约版本 + 指定文件清单（限读取次数）。
- 任务：组件/页面/交互的明确清单与状态（空态、加载、错误、断线）。
- 允许写入：`apps/desktop/renderer/**`（或具体子目录）。
- 验收：`pnpm --filter <前端包> typecheck` / `build` / 测试命令，必须实际运行。
- 报告：改动文件、验收输出摘要、未解决项。
- 风格：中文界面文案集中管理；信息密集但层次清晰；不引入重型 UI 框架堆叠。

---

## 5. 凭据与隐私（派单器已落实的部分）

- `scripts/dispatch_grok47.py` 通过临时 `--settings` JSON 注入 grok 官方供应商环境变量：`providerEnvOwner: grok-official`、`CC_HAHA_GROK_OAUTH_PROVIDER=1`、`GROK_OAUTH_FILE` 指向 `~/.claude/cc-haha/grok-oauth.json`（只引用路径，脚本本身不读取、不打印其内容）、本地代理 `http://127.0.0.1:7899`；临时文件用后即删。
- 派单器只打印事件的摘要（init / tool 名称与截断入参 / 文本首行 / result），完整流写入 `logs/backend/<id>.log`（本地、git 忽略、不随报告分发）。
- 日志与报告中如出现疑似凭据，主控在对外汇报前一概不复述。

---

## 6. 完成定义（DoD）

一个工单只有在以下全部满足时才算完成：

1. 工单列出的验收命令**实际运行**且输出贴入报告；
2. 改动文件清单、契约变化、已知风险/未验证项写清；
3. 主控核对无越界写入（`git status` / diff 或文件快照）；
4. 主控亲自复跑关键验收命令通过；
5. 报告中文、无密钥；重大取舍已记入决策记录。
