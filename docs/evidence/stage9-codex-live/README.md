# 阶段 9 Codex 产品正门真链路短会话证据（2026-12-22）

- 执行器：`/opt/hatch-image/bin/codex`（`0.164.0-alpha.9`）
- 登录态：`CODEX_HOME=/home/hatch/.codex-qingning`（现成登录，绝未读取或打印 `auth.json`）
- 模型：`gpt-6-luna`（青柠规矩 GPT6Luna）
- 代理：经产品正式 `proxy-credential/import` 通道注入，落盘前全量脱敏与泄露扫描 **0 命中**（`key_scan_hits: []`）
- 合计消耗：**587 settled output tokens**（`281 + 143 + 16 + 147`，另有 1 轮取消诚实记 `unknown`）

## 结论汇总

| 能力 | 结果 | 证据 |
|---|---|---|
| `streaming` | **已证（`verified`）** | `result.json` `codex_first`（12.3s，逐片 `item/agentMessage/delta`）；夹具 `docs/evidence/d18-fixtures/codex-0.164.0-alpha.9-conformance.ndjson`（139 行脱敏原始 JSON-RPC） |
| `resume` | **已证（`verified`）** | `result.json` `codex_resume`：真实关闭并重启 NexusCore 服务端后同原生 `thread_id`（`01a29bef-a6af-7d02-9ab6-c508f8c8d7da`）精准召回暗号 `CODEX_ECHO_8962` |
| `cancel` | **已证（流式，`verified`）** | `followup-mcp-cancel.json` `cancel_turn`（3.26s 干净取消，收据诚实记 `usage_source: "unknown"`；工具子进程树取消未单独验） |
| `usage` | **已证（`verified`）** | 4/4 成功轮次均严格满足 OpenAI 口径（`total = input + output`，`input_includes_cache=true`，`total_includes_cache=true`，`output_includes_reasoning=true`）：`44689+281=44970`、`36577+143=36720`、`14406+16=14422`、`56766+147=56913` |
| `tool_bridge` | **阻塞（宿主缺二进制）** | `nexuscore` MCP server 握手成功并达 `status: "ready"`（0 token 探针亦证 `initialize`/`tools/list` 正常）；但宿主包 `/opt/hatch-image/bin/codex` 缺同级二进制 `/opt/hatch-image/bin/codex-code-mode-host`，默认与 `-c features.code_mode_host=false` 均 fail closed 拒执行工具调用。`tool_bridge_audit: []`。解锁条件：换用含 `codex-code-mode-host` 的完整发行包后复跑。 |
| `tool_approval` | 未验 | 本批短会话未触发审批 RPC，维持 `implemented_unverified`。 |

## 诊断事件观察

`codex 0.164.0-alpha.9` 新增了 `account/updated`、`deprecationNotice`、`thread/goal/cleared` 与 `warning` 通知，已被 `RunDiagnostics.unknownEventItems()` 诚实捕获并转为一等 `adapter.unknown_event` 诊断事件（零吞没、零崩溃）。

## 文件清单

- `result.json`：首轮（streaming + 尝试 MCP）+ 重启后原生续接 + 短取消初跑（该轮 3.6s 即完答未命中 3.5s 取消点）
- `followup-mcp-cancel.json`：加 `-c features.code_mode_host=false` 对照验证 + 成功命中流式取消（3.26s）
- `conformance-codex-0.164.0-alpha.9.json`：供 `a19-conformance.test.ts` 机器对账的 `steps[]` 汇总文件
- `../d18-fixtures/codex-0.164.0-alpha.9-conformance.ndjson`：139 行脱敏原始 JSON-RPC 夹具
