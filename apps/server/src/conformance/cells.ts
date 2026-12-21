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

export const CONFORMANCE_CELLS: ConformanceCell[] = [
  // Claude Code 2.1.353
  { harness: "claude-code", capability: "streaming", executor_version: "2.1.353", date: "2026-12-21", peer: "real_model", evidence: S5, steps: ["claude_first_read_write", "claude_long_prompt"] },
  { harness: "claude-code", capability: "resume", executor_version: "2.1.353", date: "2026-12-21", peer: "real_model", evidence: S5, steps: ["claude_resume", "restart_claude_resume"] },
  { harness: "claude-code", capability: "cancel", executor_version: "2.1.353", date: "2026-12-21", peer: "real_model", evidence: S5, steps: ["claude_cancel_long"], expect: { claude_cancel_long: "cancelled" } },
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
  // mcode 0.8.9。取消那步状态 succeeded 是因为 sleep 被权限确认
  // 拦下没跑起来——格子表故意不给 cancel 建格，矩阵只能 limited。
  { harness: "mcode", capability: "streaming", executor_version: "0.8.9", date: "2026-12-21", peer: "real_model", evidence: S6, steps: ["mcode_first"] },
  { harness: "mcode", capability: "resume", executor_version: "0.8.9", date: "2026-12-21", peer: "real_model", evidence: S6, steps: ["mcode_resume", "restart_mcode"] },
  { harness: "mcode", capability: "tool_bridge", executor_version: "0.8.9", date: "2026-12-21", peer: "real_model", evidence: S6, steps: ["mcode_first"] },
  { harness: "mcode", capability: "usage", executor_version: "0.8.9", date: "2026-12-21", peer: "real_model", evidence: S6, steps: ["mcode_first"] },
  // Hermes（官方安装，版本串以证据 method 为准）
  { harness: "hermes", capability: "streaming", executor_version: "", date: "2026-12-21", peer: "real_model", evidence: S6, steps: ["hermes_first"], note: "证据没记 Hermes 版本号，版本失效对它不生效——真档重跑时补记" },
  { harness: "hermes", capability: "resume", executor_version: "", date: "2026-12-21", peer: "real_model", evidence: S6, steps: ["hermes_resume", "restart_hermes"] },
  { harness: "hermes", capability: "usage", executor_version: "", date: "2026-12-21", peer: "real_model", evidence: S6, steps: ["hermes_first"] },
];

/** 没跑成的格子：unknown + 解锁条件。它们不挡语义冻结，但谁也不许把它们说成通的。 */
export const CONFORMANCE_UNKNOWNS: { harness: string; capability: string; unlock: string; evidence?: string }[] = [
  { harness: "codex", capability: "streaming", unlock: "补验线用青柠本人登录的 Codex 跑真链路（读+写/续接/取消/重启），证据入库后建格", evidence: S6 },
  { harness: "codex", capability: "resume", unlock: "同上；A2 录制里只有 rpc-thread-resume-unknown 的失败形状" },
  { harness: "codex", capability: "cancel", unlock: "补验线 Codex 真链路同批跑" },
  { harness: "codex", capability: "tool_approval", unlock: "真模型触发审批 RPC；协议级测试已覆盖批/拒/超时" },
  { harness: "antigravity", capability: "streaming", unlock: "Google 账号登录后先核输出格式（text 还是 stream-json，旧文档冲突），再跑骨架", evidence: S6 },
  { harness: "antigravity", capability: "resume", unlock: "补验线 Codex 真链路同批跑" },
  { harness: "antigravity", capability: "cancel", unlock: "补验线 Codex 真链路同批跑" },
  { harness: "mcode", capability: "cancel", unlock: "真档重跑时给 sleep 预先放行权限，取消真在跑的任务", evidence: S6 },
  { harness: "hermes", capability: "cancel", unlock: "证明常驻 gateway 守护进程里的任务立刻停，或接守护进程的取消通道", evidence: S6 },
  { harness: "dsh", capability: "models", unlock: "DeepSeek 官方 Key 跑官方路由和目录" },
  { harness: "claude-code", capability: "models", unlock: "官方账号登录（订阅没有目录接口，登录链路本身要验）" },
  { harness: "cc-haha", capability: "cancel", unlock: "真档补长任务取消；黑盒观察取消后 sidecar 状态" },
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
