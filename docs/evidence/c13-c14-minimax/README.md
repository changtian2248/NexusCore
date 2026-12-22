# C13 / C14 真模型端到端验收（MiniMax-M3.1-Flash · `api.minimaxi.com`）

日期：2026-12-21。

## 链路与费用
- 端点：`https://api.minimaxi.com/anthropic`（国内端点，未使用任何国际端点）
- 模型：`MiniMax-M3.1-Flash`
- 驱动执行器：`claude-code` 2.1.353，经 `extract_instance_id` / `dream_instance_id` 绑定正式实例 + 认证代理凭据通道 + `MINIMAX_API_KEY` 文件导入（明文不进 HTTP、SQLite、WAL、argv、日志或本目录证据）。
- 实测抓到并修复的产品接缝 bug：`RuntimeMemoryModelRunner` 在绑定实例前调 `createSession()` 未传 `allowNotConfigured: true`，导致依赖实例供应商 Key 的后台记忆任务报错 `"执行器未配置或未登录"`。修复后 4 次真实调用全部经产品正门成功结算。
- **真实花费（来自 `usage_receipts`，全部 `usage_source: "provider"`，`entry: "background_memory"`）**：
  - 调用次数：4（3 次自动提取 + 1 次 AutoDream）
  - Input：`47,001` tokens
  - Cache read：`442` tokens
  - Output：`4,875` tokens（上限 500,000，占 0.975%）
  - Total：`52,318` tokens
- **零泄露核验**：`main_db` / `main_wal` / `memory_db` / `memory_wal` / `argv` 全为 `false`。

## 逐项验收结论

| 验收项 | 结果 | 证据（见 `result.json`） |
|---|---|---|
| C14 未配置模型拒绝（不跑 mock） | **通过** | `409 NXC-MEMORY-CONFLICT: 整理模型还没配置，AutoDream 不运行` |
| C13 预算清零零调用 | **通过** | `zero_budget_blocked: true`，`zero_budget_model_spawns: 0` |
| C13 不账外 | **通过** | 4/4 调用均有 `usage_receipts`（`entry: "background_memory"`, `usage_source: "provider"`） |
| C13 完成即清原文（最小化） | **通过** | `first_job_payload_has_raw_fact: false`，`first_job_payload_redacted: true` |
| C13 不重复（同事实再说一遍） | **通过** | 首次提取 2 条，重复表达后仍为 2 条（`entries_after_duplicate_fact: 2`） |
| C13 删了不复活（真模型改写） | **部分/暴露真缺口** | 硬删后 `orbit_entries_after_forget: 0`；再次提到同一事实时，MiniMax 改写了标题与正文措辞，绕过基于 `content_hash`/`fact_key`/`body_key` 的精确墓碑（`tombstoned: 0`，**1 条改写副本复活**）。因任务书禁止墓碑留被删正文，后续需补不存明文的语义/n-gram 指纹（如 keyed simhash/minhash）拦改写复活。 |
| C14 AutoDream 收权 | **通过** | 4/4 内部 `claude` 子进程均为 `--permission-mode plan` + `--disallowedTools Write,Edit,MultiEdit,NotebookEdit,Bash` |
| C14 AutoDream 合并/过时归档/回滚 | **通过** | 合并 2 条重复测试目录规则、归档临时端口 19999 条目、`created_count: 3`、`archived_count: 3`、`rollback_status: 200` |
| C14 AutoDream 证据收集 | **部分** | `entries_considered: 5` 已传入并被模型消费；本轮种子脚本只回溯了 `updated_at` 未回溯 `verified_at`，故 `stale_entry_ids` 为 `[]`（但模型仍凭正文日期 `2026-01-10` 主动归档了过时条目）。 |
| C14 租约心跳与过期回收 | **通过（离线故障注入）** | 见 `d10-fault-injection.test.ts`（错 owner 拒续、对 owner 延寿、死进程过期回收）。 |

原始脱敏结果见 [`result.json`](result.json)。
