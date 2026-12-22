# D18 真实对端录制夹具说明

录制日期：2026-12-21 · NexusCore 基线：`6804225` · 脱敏方式：API Key → `<REDACTED_KEY>`、代理密码 → `<REDACTED_PROXY_PASS>`、临时数据目录 → `<DATA_DIR>`、真实用户主目录 → `<HOME>`（落盘前全量扫描确认零命中）。

| 文件 | 执行器与版本 | 行数 | 来源与说明 |
|---|---|---:|---|
| [`conformance-real-2026-12-21.json`](conformance-real-2026-12-21.json) | 6 家汇总 | — | `scripts/conformance/real.mjs --run --budget-output-tokens 40000` 完整输出（MiniMax 9,479 out / `agy` 232 out，`fuse_tripped: false`，`key_scan_hits: []`） |
| [`claude-code-2.1.353-conformance.ndjson`](claude-code-2.1.353-conformance.ndjson) | `claude-code` 2.1.353 | 120 | 含 `system/thinking_tokens` 真实未知事件样本；2026-12-21 复跑（`cancel-recheck-2026-12-21.json`）证实取消瞬间 `sleep_process_alive=false` |
| [`cc-haha-0.9.6-conformance.ndjson`](cc-haha-0.9.6-conformance.ndjson) | `cc-haha` v0.9.6（黑盒 sidecar） | 120 | 读+写+MCP 状态工具+续接；2026-12-21 去 `#` 复跑（`cancel-recheck-2026-12-21.json`）证实真取消无残留 |
| [`dsh-0.2.2-rc.5-conformance.ndjson`](dsh-0.2.2-rc.5-conformance.ndjson) | `dsh` 0.2.2-rc.5 | 49 | 读+写+MCP+续接+真取消+重启恢复 |
| [`mcode-0.8.9-conformance.ndjson`](mcode-0.8.9-conformance.ndjson) | `mcode` 0.8.9 | 120 | 第 106 行证实 `permission_mode=full` 下真启动 `sleep 60` 后被真取消且无残留进程 |
| [`hermes-1.0.6-conformance.ndjson`](hermes-1.0.6-conformance.ndjson) | `hermes` 1.0.6（`pyproject.toml` / v1.0.8 CLI） | 19 | 修复 `~/.local/bin/hermes` shim 覆盖 `HERMES_HOME` 后复跑全绿（`hermes-recheck-2026-12-21.json`） |
| [`hermes-recheck-2026-12-21.json`](hermes-recheck-2026-12-21.json) | `hermes` 1.0.6 | — | 复跑汇总（879 out，`first`/`resume`/`restart` 全过，`key_scan_hits: []`） |
| [`cancel-recheck-2026-12-21.json`](cancel-recheck-2026-12-21.json) | `claude-code` + `cc-haha` | — | 取消专项复跑（2,557 out，两者均 `before=true, sleep_process_alive=false`，`key_scan_hits: []`） |
| [`antigravity-1.6.1-conformance.ndjson`](antigravity-1.6.1-conformance.ndjson) | `antigravity` 1.6.1 | 19 | 确认 `stream-json`、`thinking_tokens`、第 2/3 轮 `total=in+out`（不含 `cache_read`）与重启续接 |
| [`antigravity-1.6.1-stream-json.ndjson`](antigravity-1.6.1-stream-json.ndjson) | `antigravity` 1.6.1 | 22 | `1931557` 实录夹具（含工具 `ERROR`、`denied_actions`、`reasoning_tokens`） |

注：Codex 按约定跳过（额度留给 Ember），无 D18 真跑夹具。
