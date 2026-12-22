/**
 * A19+D18 一致性套件的格子表：每个 verified 背后是哪一步真证据。
 *
 * 能力矩阵以前是手写单一事实源，reason 里写着证据路径，但没人
 * 机器对账——证据文件改名、步骤被删、版本升了三代，verified 还
 * 挂在那里。这张表把格子和证据钉死：套件（test/a19-conformance）
 * 验每格的证据文件真在、步骤真在、状态真是它声称的；矩阵里
 * 任何 verified 没格子，套件红；格子声称 verified 而证据步骤
 * 不是成功，套件红。矩阵仍是人写的判断，但判断从此被机器盯着。
 *
 * 对端类型如实标：real_model 是真付费模型，local_stub 是本地桩
 * （只验协议形状），recording 是 A2 原始录制回放。unknown 格子
 * 写解锁条件，不挡别的格子。
 *
 * 版本失效：verified 只对验过的执行器版本成立。本机版本对不上
 * 时 honest-state 把格子降回 implemented_unverified 并说明，
 * 等 canary 或套件真档重跑。升级执行器不该继承旧版本的信任。
 */

export type ConformancePeer = "real_model" | "local_stub" | "recording" | "real_binary_no_account";

export interface ConformanceCell {
  harness: string;
  capability: string;
  /** 验过的执行器版本（descriptor.version 里应含这个串）。 */
  executor_version: string;
  date: string;
  peer: ConformancePeer;
  evidence: string;
  /** 证据 JSON steps 里的步骤名；无 steps 的证据给空数组加 note。 */
  steps: string[];
  /** 步骤期望状态（默认 succeeded）。 */
  expect?: Record<string, string>;
  note?: string;
}

const S5 = "docs/evidence/stage5-claude/stage5-real.json";
const S6 = "docs/evidence/stage6-adapters/stage6-real.json";
const D18 = "docs/evidence/d18-fixtures/conformance-real-2026-12-21.json";
const HERMES_RECHECK = "docs/evidence/d18-fixtures/hermes-recheck-2026-12-21.json";
const CANCEL_RECHECK = "docs/evidence/d18-fixtures/cancel-recheck-2026-12-21.json";
const AGY_BRIDGE_OK = "docs/evidence/stage8-real-chain/agy-bridge-whitelist-result.json";
const CODEX_S9 = "docs/evidence/stage9-codex-live/conformance-codex-0.164.0-alpha.9.json";
const CODEX_S9_0179 = "docs/evidence/stage9-codex-live/conformance-codex-0.179.0.json";

export const CONFORMANCE_CELLS: ConformanceCell[] = [
  // Claude Code 2.1.353
  { harness: "claude-code", capability: "streaming", executor_version: "2.1.353", date: "2026-12-21", peer: "real_model", evidence: S5, steps: ["claude_first_read_write", "claude_long_prompt"] },
  { harness: "claude-code", capability: "resume", executor_version: "2.1.353", date: "2026-12-21", peer: "real_model", evidence: S5, steps: ["claude_resume", "restart_claude_resume"] },
  { harness: "claude-code", capability: "cancel", executor_version: "2.1.353", date: "2026-12-21", peer: "real_model", evidence: CANCEL_RECHECK, steps: ["claude-code_cancel"], expect: { "claude-code_cancel": "cancelled" }, note: "2026-12-21 改用 realSpawn + killTreeAndWait（有界等待+二次回收+Linux 后代清理）后复跑：sleep_alive_before_cancel=true、sleep_process_alive=false（12675ms）" },
  { harness: "claude-code", capability: "tool_approval", executor_version: "2.1.353", date: "2026-12-20", peer: "real_model", evidence: "docs/evidence/a7-approvals/claude-code-real-call.json", steps: [], note: "工作区外写进收件箱、拒绝真不写、批准一次真写且同类再问、只读负例" },
  { harness: "claude-code", capability: "tool_bridge", executor_version: "2.1.353", date: "2026-12-20", peer: "real_model", evidence: "docs/evidence/a8-tool-bridge/claude-code-real-call.json", steps: [], note: "真模型经 MCP 桥写记忆" },
  // cc-haha v0.9.6（黑盒）
  { harness: "cc-haha", capability: "streaming", executor_version: "0.9.6", date: "2026-12-21", peer: "real_model", evidence: S5, steps: ["cchaha_task_turn_in_isolation"] },
  { harness: "cc-haha", capability: "resume", executor_version: "0.9.6", date: "2026-12-21", peer: "real_model", evidence: S5, steps: ["cchaha_wake_resume_in_main_workspace", "restart_cchaha_resume"] },
  { harness: "cc-haha", capability: "cancel", executor_version: "0.9.6", date: "2026-12-21", peer: "real_model", evidence: CANCEL_RECHECK, steps: ["cc-haha_cancel"], expect: { "cc-haha_cancel": "cancelled" }, note: "纯黑盒复跑去 # 运算符（sleep 60.23725）：sleep_alive_before_cancel=true、sleep_process_alive=false（12512ms）" },
  { harness: "cc-haha", capability: "tool_bridge", executor_version: "0.9.6", date: "2026-12-21", peer: "real_model", evidence: "docs/evidence/b45-team/cc-haha-b45-real.json", steps: [], note: "团队五跳和记忆写入；第二供应商那步是本地桩，不算这格" },
  // DSH 0.2.2-rc.5
  { harness: "dsh", capability: "streaming", executor_version: "0.2.2-rc.5", date: "2026-12-21", peer: "real_model", evidence: S6, steps: ["dsh_first", "dsh_long_answer"] },
  { harness: "dsh", capability: "resume", executor_version: "0.2.2-rc.5", date: "2026-12-21", peer: "real_model", evidence: S6, steps: ["dsh_resume", "restart_dsh"] },
  { harness: "dsh", capability: "cancel", executor_version: "0.2.2-rc.5", date: "2026-12-21", peer: "real_model", evidence: S6, steps: ["dsh_cancel"], expect: { dsh_cancel: "cancelled" } },
  { harness: "dsh", capability: "tool_bridge", executor_version: "0.2.2-rc.5", date: "2026-12-21", peer: "real_model", evidence: S6, steps: ["dsh_first"], note: "insert 的 MCP 客户端调通状态工具（bridge_audit）" },
  { harness: "dsh", capability: "usage", executor_version: "0.2.2-rc.5", date: "2026-12-21", peer: "real_model", evidence: S6, steps: ["dsh_first"], note: "逐步 usage 对账，total 不跨 step 重复" },
  // mcode 0.8.9。D18 在隔离沙箱下以 permission_mode=full 启动真实 sleep 60 并真取消（夹具第 106 行证实），补建 cancel 格。
  { harness: "mcode", capability: "streaming", executor_version: "0.8.9", date: "2026-12-21", peer: "real_model", evidence: S6, steps: ["mcode_first"] },
  { harness: "mcode", capability: "resume", executor_version: "0.8.9", date: "2026-12-21", peer: "real_model", evidence: S6, steps: ["mcode_resume", "restart_mcode"] },
  { harness: "mcode", capability: "cancel", executor_version: "0.8.9", date: "2026-12-21", peer: "real_model", evidence: D18, steps: ["mcode_cancel"], expect: { mcode_cancel: "cancelled" }, note: "隔离沙箱 permission_mode=full 下真跑起 sleep 60（mcode-0.8.9-conformance.ndjson:106）后 12.5s 真取消且无残留进程" },
  { harness: "mcode", capability: "tool_bridge", executor_version: "0.8.9", date: "2026-12-21", peer: "real_model", evidence: S6, steps: ["mcode_first"] },
  { harness: "mcode", capability: "usage", executor_version: "0.8.9", date: "2026-12-21", peer: "real_model", evidence: S6, steps: ["mcode_first"] },
  // Hermes 1.0.6（pyproject.toml；v1.0.8 CLI）：修复 ~/.local/bin/hermes shim 覆盖 HERMES_HOME 后重跑全绿并建带版本格。
  { harness: "hermes", capability: "streaming", executor_version: "1.0.6", date: "2026-12-21", peer: "real_model", evidence: HERMES_RECHECK, steps: ["hermes_first"], note: "已修 resolveHermesShim 与 findHermesInstallHome 展开 $HOME 并绕开覆盖 HERMES_HOME 的壳脚本；实跑读写 input/output.txt 成功（849 out）" },
  { harness: "hermes", capability: "resume", executor_version: "1.0.6", date: "2026-12-21", peer: "real_model", evidence: HERMES_RECHECK, steps: ["hermes_resume", "restart_hermes"], note: "同 native_session_id 续接及服务端重启后均原样召回暗号" },
  { harness: "hermes", capability: "usage", executor_version: "1.0.6", date: "2026-12-21", peer: "real_model", evidence: HERMES_RECHECK, steps: ["hermes_first", "hermes_resume", "restart_hermes"], note: "OpenAI 口径（input_includes_cache=true，total=in+out），三轮零失配" },
  // Antigravity（agy 1.6.1）：认证代理凭据通道解卡 + 会话级 --settings 精确白名单打通只读与写入 MCP 工具桥。
  { harness: "antigravity", capability: "streaming", executor_version: "1.6.1", date: "2026-12-21", peer: "real_model", evidence: D18, steps: ["antigravity_first"], note: "已确认输出格式为 stream-json；实录夹具 docs/evidence/d18-fixtures/antigravity-1.6.1-conformance.ndjson" },
  { harness: "antigravity", capability: "resume", executor_version: "1.6.1", date: "2026-12-21", peer: "real_model", evidence: D18, steps: ["antigravity_resume", "restart_antigravity"], note: "同 conversation_id 续接与服务端重启后均原样召回暗号" },
  { harness: "antigravity", capability: "cancel", executor_version: "1.6.1", date: "2026-12-21", peer: "real_model", evidence: D18, steps: ["antigravity_cancel"], expect: { antigravity_cancel: "cancelled" }, note: "纯文本流式长回答 3.6s 真取消；工具子进程树取消未单独验证" },
  { harness: "antigravity", capability: "tool_bridge", executor_version: "1.6.1", date: "2026-12-21", peer: "real_model", evidence: AGY_BRIDGE_OK, steps: [], note: "经会话级 --settings permissions.allow 精确放行 mcp(nexuscore/<tool>)（不改用户 settings.json，不用通配），实跑只读 nexus_status.session 与写入 nexus_memory.upsert（agy-bridge-write-result.json）均 tool_bridge_audit=ok" },
  // Codex 0.164.0-alpha.9（gpt-6-luna）：产品正门 5 轮短会话实证；tool_bridge 因宿主缺 codex-code-mode-host fail closed 阻塞。
  // 因 0.179.0 协议新增 skills/changed 通知及多项字段，能力格按版本分开记，不混用。
  { harness: "codex", capability: "streaming", executor_version: "0.164.0-alpha.9", date: "2026-12-22", peer: "real_model", evidence: CODEX_S9, steps: ["codex_first"], note: "逐片 item/agentMessage/delta；实录夹具 docs/evidence/d18-fixtures/codex-0.164.0-alpha.9-conformance.ndjson" },
  { harness: "codex", capability: "resume", executor_version: "0.164.0-alpha.9", date: "2026-12-22", peer: "real_model", evidence: CODEX_S9, steps: ["codex_resume"], note: "真实关闭并重启服务端后同 thread_id 精准召回暗号" },
  { harness: "codex", capability: "cancel", executor_version: "0.164.0-alpha.9", date: "2026-12-22", peer: "real_model", evidence: CODEX_S9, steps: ["codex_cancel"], expect: { codex_cancel: "cancelled" }, note: "流式长回答 3.26s 干净取消（收据诚实记 usage_source=unknown）；工具子进程树取消未单独验" },
  { harness: "codex", capability: "usage", executor_version: "0.164.0-alpha.9", date: "2026-12-22", peer: "real_model", evidence: CODEX_S9, steps: ["codex_first", "codex_resume", "codex_usage_followup"], note: "4/4 成功轮次证实 OpenAI 口径：input_includes_cache=true、total_includes_cache=true、output_includes_reasoning=true" },
  // Codex 0.179.0（gpt-6-luna）：完整发行包（同级含 codex-code-mode-host）单轮复跑 tool_bridge，同时实证 streaming 与 usage；resume/cancel 未在 0.179.0 复跑。
  { harness: "codex", capability: "tool_bridge", executor_version: "0.179.0", date: "2026-12-22", peer: "real_model", evidence: CODEX_S9_0179, steps: ["codex_tool_bridge"], note: "完整包含同级 codex-code-mode-host；真模型经 mcp_stdio 调通 nexus_status.session（tool_bridge_audit=ok，mcpToolCall 5ms，回复 OK CODEX_MCP_9280）；夹具 docs/evidence/d18-fixtures/codex-0.179.0-conformance.ndjson" },
  { harness: "codex", capability: "streaming", executor_version: "0.179.0", date: "2026-12-22", peer: "real_model", evidence: CODEX_S9_0179, steps: ["codex_tool_bridge"], note: "逐片 item/agentMessage/delta；实录夹具 docs/evidence/d18-fixtures/codex-0.179.0-conformance.ndjson（协议新增 skills/changed 与多项字段）" },
  { harness: "codex", capability: "usage", executor_version: "0.179.0", date: "2026-12-22", peer: "real_model", evidence: CODEX_S9_0179, steps: ["codex_tool_bridge"], note: "单轮结算证实 OpenAI 口径（45826+83=45909，cache_read=39909，reasoning=0，source=provider）" },
];

/** 没跑成的格子：unknown + 解锁条件。它们不挡语义冻结，但谁也不许把它们说成通的。 */
export const CONFORMANCE_UNKNOWNS: { harness: string; capability: string; unlock: string; evidence?: string }[] = [
  { harness: "codex", capability: "tool_bridge@0.164.0-alpha.9", unlock: "仅宿主 /opt/hatch-image/bin/codex（0.164.0-alpha.9）缺同级二进制 codex-code-mode-host 仍 fail closed；0.179.0 完整发行包已验证通过，不在 0.164 混记", evidence: CODEX_S9 },
  { harness: "codex", capability: "resume@0.179.0", unlock: "resume 仅在 0.164.0-alpha.9 实证过；0.179.0 协议有差异，待用 0.179.0 补跑重启后 thread/resume 召回暗号", evidence: CODEX_S9_0179 },
  { harness: "codex", capability: "cancel@0.179.0", unlock: "cancel 仅在 0.164.0-alpha.9 实证过；0.179.0 协议有差异，待用 0.179.0 补跑流式/工具子进程取消", evidence: CODEX_S9_0179 },
  { harness: "codex", capability: "tool_approval", unlock: "真模型触发审批 RPC；协议级测试已覆盖批/拒/超时" },
  { harness: "antigravity", capability: "usage", unlock: "契约层已新增 total_includes_cache=false 与 normalizedUsageTotals 统一可比总量；待补全 Codex 样本后统一评估升 verified", evidence: D18 },
  { harness: "hermes", capability: "cancel", unlock: "证明常驻 gateway 守护进程里的任务立刻停，或接守护进程的取消通道", evidence: S6 },
  { harness: "dsh", capability: "models", unlock: "DeepSeek 官方 Key 跑官方路由和目录" },
  { harness: "claude-code", capability: "models", unlock: "官方账号登录（订阅没有目录接口，登录链路本身要验）" },
  { harness: "cc-haha", capability: "real_providers_json", unlock: "缺少真实 cc-haha providers.json 与账号，当前仅以黑盒 sidecar + MiniMax 验证" },
];

export function cellsFor(harness: string): ConformanceCell[] {
  return CONFORMANCE_CELLS.filter((c) => c.harness === harness);
}

/**
 * 版本失效判定。installed 为空/未知时不降（探测不到版本不等于
 * 版本变了）；格子没记版本时不降但套件会点名。同一能力若按版本
 * 拆了多格，只要任一格匹配本机版本就不降；全部不匹配才降。
 */
export function staleCapabilities(harness: string, installedVersion: string | null | undefined): Map<string, ConformanceCell> {
  const stale = new Map<string, ConformanceCell>();
  if (!installedVersion) return stale;
  const byCapability = new Map<string, ConformanceCell[]>();
  for (const cell of cellsFor(harness)) {
    if (cell.executor_version === "") continue;
    const list = byCapability.get(cell.capability) ?? [];
    list.push(cell);
    byCapability.set(cell.capability, list);
  }
  const matchesVersion = (installed: string, verified: string): boolean => {
    const escaped = verified.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[\\s/v])${escaped}(?=$|[\\s+])`).test(installed);
  };
  for (const [capability, cells] of byCapability) {
    if (!cells.some((c) => matchesVersion(installedVersion, c.executor_version))) {
      stale.set(capability, cells[cells.length - 1]!);
    }
  }
  return stale;
}
