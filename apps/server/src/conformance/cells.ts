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

export const CONFORMANCE_CELLS: ConformanceCell[] = [
  // Claude Code 2.1.353
  { harness: "claude-code", capability: "streaming", executor_version: "2.1.353", date: "2026-12-21", peer: "real_model", evidence: S5, steps: ["claude_first_read_write", "claude_long_prompt"] },
  { harness: "claude-code", capability: "resume", executor_version: "2.1.353", date: "2026-12-21", peer: "real_model", evidence: S5, steps: ["claude_resume", "restart_claude_resume"] },
  { harness: "claude-code", capability: "cancel", executor_version: "2.1.353", date: "2026-12-21", peer: "real_model", evidence: S5, steps: ["claude_cancel_long"], expect: { claude_cancel_long: "cancelled" }, note: "备注：D18 复跑 claude-code_cancel 时取消瞬间检测到 sleep_process_alive=true（随后已退出），Linux 下 Bash 子进程组回收待专项排查" },
  { harness: "claude-code", capability: "tool_approval", executor_version: "2.1.353", date: "2026-12-20", peer: "real_model", evidence: "docs/evidence/a7-approvals/claude-code-real-call.json", steps: [], note: "工作区外写进收件箱、拒绝真不写、批准一次真写且同类再问、只读负例" },
  { harness: "claude-code", capability: "tool_bridge", executor_version: "2.1.353", date: "2026-12-20", peer: "real_model", evidence: "docs/evidence/a8-tool-bridge/claude-code-real-call.json", steps: [], note: "真模型经 MCP 桥写记忆" },
  // cc-haha v0.9.6（黑盒）
  { harness: "cc-haha", capability: "streaming", executor_version: "0.9.6", date: "2026-12-21", peer: "real_model", evidence: S5, steps: ["cchaha_task_turn_in_isolation"] },
  { harness: "cc-haha", capability: "resume", executor_version: "0.9.6", date: "2026-12-21", peer: "real_model", evidence: S5, steps: ["cchaha_wake_resume_in_main_workspace", "restart_cchaha_resume"] },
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
  // Hermes（S6 历史未记版本号；D18 实测本机 ~/.hermes-qingning 1.0.6 报 Unknown provider 回归，见 CONFORMANCE_UNKNOWNS）
  { harness: "hermes", capability: "streaming", executor_version: "", date: "2026-12-21", peer: "real_model", evidence: S6, steps: ["hermes_first"], note: "S6 旧安装未记版本号；D18 实测 Hermes 1.0.6 对自定义供应商名报 Unknown provider 失败，待适配后重跑补记版本" },
  { harness: "hermes", capability: "resume", executor_version: "", date: "2026-12-21", peer: "real_model", evidence: S6, steps: ["hermes_resume", "restart_hermes"] },
  { harness: "hermes", capability: "usage", executor_version: "", date: "2026-12-21", peer: "real_model", evidence: S6, steps: ["hermes_first"] },
  // Antigravity（agy 1.6.1）：认证代理凭据通道解卡后，D18 真跑通过流式、续接、重启恢复、流式取消并录制脱敏 NDJSON 夹具。
  { harness: "antigravity", capability: "streaming", executor_version: "1.6.1", date: "2026-12-21", peer: "real_model", evidence: D18, steps: ["antigravity_first"], note: "已确认输出格式为 stream-json；实录夹具 docs/evidence/d18-fixtures/antigravity-1.6.1-conformance.ndjson" },
  { harness: "antigravity", capability: "resume", executor_version: "1.6.1", date: "2026-12-21", peer: "real_model", evidence: D18, steps: ["antigravity_resume", "restart_antigravity"], note: "同 conversation_id 续接与服务端重启后均原样召回暗号" },
  { harness: "antigravity", capability: "cancel", executor_version: "1.6.1", date: "2026-12-21", peer: "real_model", evidence: D18, steps: ["antigravity_cancel"], expect: { antigravity_cancel: "cancelled" }, note: "纯文本流式长回答 3.6s 真取消；工具子进程树取消未单独验证" },
];

/** 没跑成的格子：unknown + 解锁条件。它们不挡语义冻结，但谁也不许把它们说成通的。 */
export const CONFORMANCE_UNKNOWNS: { harness: string; capability: string; unlock: string; evidence?: string }[] = [
  { harness: "codex", capability: "streaming", unlock: "补验线用青柠本人登录的 Codex 跑真链路（读+写/续接/取消/重启），额度留给 Ember 完成后再建格", evidence: S6 },
  { harness: "codex", capability: "resume", unlock: "同上；A2 录制里只有 rpc-thread-resume-unknown 的失败形状" },
  { harness: "codex", capability: "cancel", unlock: "补验线 Codex 真链路同批跑" },
  { harness: "codex", capability: "tool_approval", unlock: "真模型触发审批 RPC；协议级测试已覆盖批/拒/超时" },
  { harness: "antigravity", capability: "tool_bridge", unlock: "agy 1.6.1 无头 print 模式（plan/auto + readOnlyHint）仍拒执行 mcp(nexuscore/*)；需确认官方无头 MCP 授权白名单并在 tool_bridge_audit 见到 ok 记录", evidence: "docs/evidence/stage8-real-chain/agy-bridge-result.json" },
  { harness: "antigravity", capability: "usage", unlock: "D21-04 与 D18 实测第 2/3 轮 total=input+output（不含 cache_read_tokens），需统一跨家缓存口径后再抬 verified", evidence: D18 },
  { harness: "claude-code", capability: "cancel", unlock: "D18 复跑取消瞬间 sleep_process_alive=true（随后退出），需确认 Linux 下 Bash 工具子进程组清理机制", evidence: D18 },
  { harness: "hermes", capability: "cancel", unlock: "证明常驻 gateway 守护进程里的任务立刻停，或接守护进程的取消通道", evidence: S6 },
  { harness: "hermes", capability: "streaming", unlock: "D18 实测 Hermes 1.0.6（v1.0.8 CLI）报 Unknown provider 'nexuscore-...' 失败；需对齐 Hermes 1.0.6 自定义供应商配置格式并重跑建带版本格", evidence: D18 },
  { harness: "dsh", capability: "models", unlock: "DeepSeek 官方 Key 跑官方路由和目录" },
  { harness: "claude-code", capability: "models", unlock: "官方账号登录（订阅没有目录接口，登录链路本身要验）" },
  { harness: "cc-haha", capability: "cancel", unlock: "D18 带 # 注释被 cc-haha 安全策略拒执行（shell operators）；重跑去掉注释运算符或预授权后真取消正在运行的 sleep 60", evidence: D18 },
  { harness: "cc-haha", capability: "real_providers_json", unlock: "缺少真实 cc-haha providers.json 与账号，当前仅以黑盒 sidecar + MiniMax 验证" },
];

export function cellsFor(harness: string): ConformanceCell[] {
  return CONFORMANCE_CELLS.filter((c) => c.harness === harness);
}

/**
 * 版本失效判定。installed 为空/未知时不降（探测不到版本不等于
 * 版本变了）；格子没记版本时不降但套件会点名。真对不上才降。
 */
export function staleCapabilities(harness: string, installedVersion: string | null | undefined): Map<string, ConformanceCell> {
  const stale = new Map<string, ConformanceCell>();
  if (!installedVersion) return stale;
  for (const cell of cellsFor(harness)) {
    if (cell.executor_version === "") continue;
    if (!installedVersion.includes(cell.executor_version)) stale.set(cell.capability, cell);
  }
  return stale;
}
