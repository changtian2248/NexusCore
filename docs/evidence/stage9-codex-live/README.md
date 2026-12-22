# 阶段 9 Codex 产品正门真链路短会话证据（2026-12-22）

按版本分开记录实证，绝不混用：`0.164.0-alpha.9` 与 `0.179.0` 的 JSON-RPC 通知和字段存在差异，A19 能力格分别绑定各自版本与证据文件。

- 登录态：`CODEX_HOME=/home/hatch/.codex-qingning`（现成登录，绝未读取或打印 `auth.json`）
- 模型：`gpt-6-luna`（青柠规矩 GPT6Luna）
- 代理：经产品正式 `proxy-credential/import` 通道注入，落盘前全量脱敏与泄露扫描 **0 命中**（两版均 `key_scan_hits: []`）

## 批次一：Codex `0.164.0-alpha.9`（宿主缺 `codex-code-mode-host`）

- 执行器：`/opt/hatch-image/bin/codex`（`0.164.0-alpha.9`）
- 合计消耗：**587 settled output tokens**（`281 + 143 + 16 + 147`，另有 1 轮取消诚实记 `unknown`）

| 能力 | 结果 | 证据 |
|---|---|---|
| `streaming` | **已证（`verified`，0.164.0-alpha.9）** | `result.json` `codex_first`（12.3s，逐片 `item/agentMessage/delta`）；夹具 `docs/evidence/d18-fixtures/codex-0.164.0-alpha.9-conformance.ndjson`（139 行脱敏原始 JSON-RPC） |
| `resume` | **已证（`verified`，0.164.0-alpha.9）** | `result.json` `codex_resume`：真实关闭并重启 NexusCore 服务端后同原生 `thread_id`（`01a29bef-a6af-7d02-9ab6-c508f8c8d7da`）精准召回暗号 `CODEX_ECHO_8962` |
| `cancel` | **已证（流式，`verified`，0.164.0-alpha.9）** | `followup-mcp-cancel.json` `cancel_turn`（3.26s 干净取消，收据诚实记 `usage_source: "unknown"`；工具子进程树取消未单独验） |
| `usage` | **已证（`verified`，0.164.0-alpha.9）** | 4/4 成功轮次均严格满足 OpenAI 口径（`total = input + output`，`input_includes_cache=true`，`total_includes_cache=true`，`output_includes_reasoning=true`）：`44689+281=44970`、`36577+143=36720`、`14406+16=14422`、`56766+147=56913` |
| `tool_bridge` | **阻塞（0.164.0-alpha.9 宿主缺二进制）** | `nexuscore` MCP server 握手成功并达 `status: "ready"`；但宿主 `/opt/hatch-image/bin/codex` 缺同级二进制 `/opt/hatch-image/bin/codex-code-mode-host`，默认与 `-c features.code_mode_host=false` 均 fail closed 拒执行工具调用。`tool_bridge_audit: []`。 |
| `tool_approval` | 未验 | 未触发审批 RPC，维持 `implemented_unverified`。 |

## 批次二：Codex `0.179.0` 完整发行包（复跑 `tool_bridge`）

- 执行器：`<HOME>/workspace/nexuscore/tools/codex/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex`（`0.179.0`，同级含 `codex-code-mode-host`）
- 合计消耗：**83 settled output tokens**（1 轮短会话，`7.514s`）

| 能力 | 结果 | 证据 |
|---|---|---|
| `tool_bridge` | **已证（`verified`，0.179.0）** | `result-0.179.0.json` `codex_tool_bridge`：真模型经 `mcp_stdio` 调用 `nexuscore/nexus_status_session`（`mcpToolCall` 耗时 5ms、`tool_bridge_audit=[{"tool":"nexus_status.session","result":"ok","transport":"mcp_stdio"}]`、回复 `OK CODEX_MCP_9280`），夹具 `docs/evidence/d18-fixtures/codex-0.179.0-conformance.ndjson`（41 行脱敏原始 JSON-RPC） |
| `streaming` | **已证（`verified`，0.179.0）** | 同轮逐片返回 `item/agentMessage/delta`（`OK` / ` CODE` / `X` / `_M` / `CP` / `_` / `928` / `0`） |
| `usage` | **已证（`verified`，0.179.0）** | 同轮结算严格满足 OpenAI 口径：`45826+83=45909`（`cache_read_tokens=39909`，`reasoning_tokens=0`，`source="provider"`） |
| `resume` | **未在 0.179.0 复跑** | 仅 `0.164.0-alpha.9` 有实证；`staleCapabilities("codex", "0.179.0")` 诚实降回 `implemented_unverified` |
| `cancel` | **未在 0.179.0 复跑** | 仅 `0.164.0-alpha.9` 有实证；`staleCapabilities("codex", "0.179.0")` 诚实降回 `implemented_unverified` |
| `tool_approval` | 未验 | 未触发审批 RPC，维持 `implemented_unverified`。 |

## 协议差异与诊断事件（`0.179.0` 对比 `0.164.0-alpha.9`）

- **`0.179.0` 新增通知**：`skills/changed`（`0.164.0-alpha.9` 夹具中未出现），当前与 `account/updated` 一并被 `RunDiagnostics.unknownEventItems()` 诚实转为 `adapter.unknown_event`（零吞没、零崩溃）。
- **`0.164.0-alpha.9` 独有通知**：`warning`（缺 `codex-code-mode-host` 告警）、`deprecationNotice` 与 `thread/goal/cleared`（后两者出现在 `0.164.0-alpha.9` 的 `thread/resume` 轮次，`0.179.0` 本轮未跑 `thread/resume`）。
- **`0.179.0` 新增字段**：
  - `account/updated.params`: `+reason`（实见 `"workspaceRoutingReady"`）
  - `item/completed.params`: `+contentTokenCount`
  - `mcpServer/startupStatus/updated.params`: `+environmentId`、`+durationMs`
  - `thread`: `+attachedToThreadId`、`+daybreakProgramPropagationEnrolled`
  - `turn`: `+clientTurnId`
  - `item.userMessage`: `+startedAtMs`、`+completedAtMs`
  - `item.agentMessage`: `+moderation`、`+startedAtMs`、`+completedAtMs`
- 因通知集与负载字段有差异，A19 能力格按 `0.164.0-alpha.9` 与 `0.179.0` 分开登记；`staleCapabilities` 按能力取「任一匹配版本即有效、否则降回 `implemented_unverified`」，避免跨版本误继承。

## 文件清单

- `result.json`：`0.164.0-alpha.9` 首轮 + 重启后原生续接 + 短取消初跑
- `followup-mcp-cancel.json`：`0.164.0-alpha.9` 加 `-c features.code_mode_host=false` 对照验证 + 流式取消（3.26s）
- `conformance-codex-0.164.0-alpha.9.json`：供 `a19-conformance.test.ts` 机器对账的 `0.164.0-alpha.9` `steps[]` 汇总
- `../d18-fixtures/codex-0.164.0-alpha.9-conformance.ndjson`：`0.164.0-alpha.9` 139 行脱敏原始 JSON-RPC 夹具
- `result-0.179.0.json`：`0.179.0` 完整发行包 `tool_bridge` 正门单轮实证
- `conformance-codex-0.179.0.json`：供 `a19-conformance.test.ts` 机器对账的 `0.179.0` `steps[]` 与协议差异汇总
- `../d18-fixtures/codex-0.179.0-conformance.ndjson`：`0.179.0` 41 行脱敏原始 JSON-RPC 夹具
