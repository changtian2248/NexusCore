# M1 验证记录（骨架 + 单 harness 单会话跑通）

> 日期：2026-12-17 · 主控（MCode 根会话）独立复核
> 状态：**M1 工程闭环 ✅ 通过主控复核**；「真实 cc-haha 端到端」按 D-016 待用户指定账号/模型或亲自测试（不阻塞进入 M2）。

---

## 1. 工单与交付

| 工单 | 执行通道 | 交付 | 复核结论 | 报告 |
|---|---|---|---|---|
| M1-BE-01 | cc-haha CLI / grok-4.7 | 仓骨架、契约 v1（zod + 文档）、服务端核心（Fastify + ws + `node:sqlite`）、mock 执行器、测试 | ✅ 通过（见复核摘要） | `docs/reports/M1-BE-01.md` |
| M1-BE-02 | cc-haha CLI / grok-4.7 | cc-haha 真实适配器（只读探测 + argv 驱动 + stream-json 归一化 + 取消/脱敏 + 夹具测试） | ✅ 通过（静态+夹具；真实调用未验证） | `docs/reports/M1-BE-02.md` |
| M1-FE-01 | MiniMax Code `task` 子代理（worker） | React 19 + Vite 8 + TS 前端工作台（会话列表 / 聊天流 / 新建会话 / 代理注入 token） | ✅ 通过 | `docs/reports/M1-FE-01.md` |

契约 v1 自 M1-BE-01 复核通过起冻结（D-019）：`API_VERSION = 1.0.0`、`ADAPTER_PROTOCOL_VERSION = 1`；文档 `docs/contracts/API_v1.md`，类型 `packages/contracts`。

## 2. 主控独立复核（全部亲自执行，不采信子代理报告）

### 2.1 全仓命令

| 命令 | 结果 |
|---|---|
| `pnpm -r typecheck` | exit 0 |
| `pnpm -r test` | contracts 8/8、server 36/36、renderer 51/51 → **95 通过，0 失败**，exit 0 |
| `pnpm --filter @nexuscore/server build` | exit 0 |
| `pnpm --filter @nexuscore/renderer build` | exit 0（JS gzip ≈105.7kB、CSS gzip ≈8.5kB） |

### 2.2 服务端冒烟（mock，主控脚本 `.dispatch/verify/m1-smoke.mjs`）

- 临时数据目录 + 端口 43196；**24/24 PASS**，exit 0。
- 覆盖：401（缺/错 token）、404 未知路由、400 非法 body、`/harnesses` 列表、建草稿 201、PATCH 改模型、发消息 202、事件序列（`session.updated / user.message / turn.started / harness.session / item.reasoning.delta / item.text.delta / item.tool_call / item.tool_result / usage / turn.completed succeeded`）、首轮后 `harness_locked` + `harness_session_id=mock-*` + `last_seq` 对齐、锁定后换 harness → 409 `NXC-SESSION-HARNESS_LOCKED`、运行中发消息 → 409 `NXC-SESSION-BUSY`、`[slow]` 取消 → 202 + `turn.completed cancelled` + 无运行中再取消 → 409 `NXC-SESSION-NOT_RUNNING`、WS 实时 seq 严格递增、带旧游标重连补齐无缺口、REST `/events` 与 `head_seq` 一致、会话列表 16 字段完整。

### 2.3 cc-haha 适配器只读冒烟

- 临时数据目录 + 端口 43195：`GET /api/v1/harnesses` →
  - `mock`：installed=true，auth=configured，availability=ready，version=1.0.0，models=mock-fast,mock-think
  - `cc-haha`：installed=true，auth=configured，availability=ready，version=null（按规范不执行 `--version`），models=grok-4.7
- 无 token → 401；`~/.nexuscore` 未创建；进程已终止。

### 2.4 前端整合冒烟（主控脚本 `.dispatch/verify/m1-full-smoke.mjs`）

- 后端端口 43194（非默认）+ Vite dev 5173 + 临时数据目录；**11/11 PASS**，exit 0：
  - 代理返回 `#root` HTML；`/src/main.tsx` 与 HTML 不含 token 值（浏览器拿不到 token）
  - 无鉴权头经代理 `/api/v1/health` → 200；`/api/v1/harnesses` → `mock:ready, cc-haha:ready`
  - 经代理 WS 收到 `ready`；经代理建 mock 会话 201 → 发消息 202 → WS 实时收到完整事件流（15 条，succeeded）
  - REST `/events` 与 WS 流一致；HTTP 响应不含 token；进程全部终止；`~/.nexuscore` 未创建

### 2.5 范围与安全核对

- 子代理写入范围全部在允许目录内；`packages/contracts` 未被二次改动；锁文件仅因 `pnpm install` 更新。
- 前端 `src/**` 无 token 读取、无硬编码后端端口、无 `dangerouslySetInnerHTML`/`innerHTML`/`eval`；`localStorage` 仅存主题。
- 服务端日志默认关闭（`NEXUSCORE_LOG=1` 才开），不打印 query（WS token 在 query）与 body。
- 全程零真实模型调用、零账号额度消耗；未触碰任务书 §13 受保护路径。

## 3. 证据等级

| 项目 | 等级 |
|---|---|
| mock 端到端链路（REST + WS + 持久化 + 恢复 + 取消） | 真实验证通过（离线） |
| 契约 v1 类型与校验 | 真实验证通过 |
| cc-haha 适配器代码（探测 / argv / 解析 / 取消 / 脱敏） | 静态确认 + 假进程夹具自动化测试通过 |
| cc-haha 真实模型调用 | **未验证**（D-016：等用户指定账号/模型或亲测；测试任务要完整，如开发小游戏） |
| 前端 UI（构建 / 单测 / 无头 Edge 渲染 DOM / 代理与 WS 联通） | 真实验证通过（子代理 44+11 项 + 主控 11 项） |
| 前端交互点击类（重命名、下拉键盘、IME、主题切换等） | 仅静态 DOM + 纯函数单测 + 逻辑走查，未做自动化点击 |

## 4. 未覆盖 / 已知限制

- `--resume <id>`（cc-haha 续接拼写）、`stream_event` / `usage` 细节、`thinking` 字段名待真测。
- 前端冒烟的无头 Edge 渲染由子代理执行，主控复核了脚本产物与主链路，但未重跑其 55 项浏览器脚本。
- 前端交互点击自动化、截图未做（排入后续迭代，不阻塞 M2）。
- 进程继任：续接只在适配器层实现，真实续接行为未真测。

## 5. 下一步（M2）

- 后端适配器：dsh（多版本槽位 + `--json` + `--session-id` + 权限版本门控）→ minimax-code（`mcode exec` stream-json）→ hermes → codex / claude-code / antigravity；每个都配夹具测试与只读探测冒烟。
- 前端 M2：harness 能力面板、按能力动态显示（已是通用路径）、补真实浏览器交互点击验证。
- 真实验证等用户：用户查看各账号剩余额度后指定账号/模型，或亲自测试。
