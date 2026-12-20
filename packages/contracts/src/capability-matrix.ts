import {
  UNVERIFIED,
  type CapabilityClaim,
  type CapabilityClaims,
  type HarnessKind,
  type HarnessVerification,
} from "./harness.js";

/**
 * 能力矩阵 —— 单一事实源（A1）。
 *
 * 执行器验证到哪一步、每项能力是什么等级，只许写在这里。服务端注册表按这份
 * 矩阵覆盖适配器自报的状态，UI 只显示 API 给的两条轴，README 和使用手册引用
 * 本文件，不再各写各的「已真实验证」。改等级的规矩见
 * `docs/VERIFICATION_GOVERNANCE.md`，核心就一句：没有入库的原始证据，
 * 就没有 `probe_passed` / `e2e_verified` / `verified`。
 *
 * 2026-12-20 A1 落地时的口径：七家真实执行器验证轴全部 `unverified`。
 * codex 和 cc-haha 在旧代码路径上有过真实运行记录，但原始证据（命令、环境、
 * 退出码、脱敏事件样本）当时放在被 `.gitignore` 挡住的 `.dispatch/` 里，没有
 * 入库，而且之后适配器又改过隔离目录等路径（D-042）。历史记在
 * `historical_note` 里，不抬等级；A2 探针和 A19 真实端到端拿回入库证据后，
 * 再按治理规矩逐家抬。
 */

export interface CapabilityMatrixEntry {
  kind: HarnessKind;
  verification: HarnessVerification;
  claims: CapabilityClaims;
}

const unverified = (historical_note: string | null = null): HarnessVerification => ({
  ...UNVERIFIED,
  historical_note,
});

const impl: CapabilityClaim = { level: "implemented_unverified", reason: null };
const limited = (reason: string): CapabilityClaim => ({ level: "limited", reason });
const unsupported = (reason: string | null = null): CapabilityClaim => ({
  level: "unsupported",
  reason,
});

/** 七家共同的缺口，避免逐家复制时写出互相矛盾的说法。 */
const NO_APPROVAL = limited(
  "只能事前定权限档位、不能逐动作审批（A7 已接预设映射和运行前拒绝，降级说明每轮可见）",
);
const NO_TOOL_BRIDGE = unsupported("工具桥还没接这家，模板会明说调不了（形态与下一步见 tool-bridge/harness-channels.ts）");
/**
 * C10 后接管是活状态，不是矩阵里的一句话：严格/兼容闸、逐家开关、canary
 * 记录都在服务端 memory/takeover.ts，界面读 /api/v1/memory/takeover。
 * 矩阵这里只记代码层面的天花板——canary 没过的家，活状态永远到不了完整接管。
 */
const takeoverImpl = (reason: string): CapabilityClaim => ({
  level: "implemented_unverified",
  reason,
});

export const CAPABILITY_MATRIX: Readonly<Record<string, CapabilityMatrixEntry>> = {
  mock: {
    kind: "simulated",
    verification: unverified("模拟执行器不参与验证；夹具和 mock 跑通只算回归，不算适配通过"),
    claims: {
      streaming: limited("本地模拟事件流，不调用任何真实模型"),
      resume: limited("模拟会话 id，没有真实续接语义"),
      cancel: limited("只能取消本地定时器"),
      models: limited("写死的两个假模型"),
      slots: unsupported(),
      profiles: unsupported(),
      tool_approval: unsupported(),
      tool_bridge: unsupported(),
      memory_takeover: unsupported(),
      usage: limited("按文本长度编的数字，来源标 simulated，不是官方用量"),
    },
  },
  codex: {
    kind: "real",
    verification: unverified(
      "历史：2026-12-18 旧路径（用户 ~/.codex 登录态、codex 0.177.4）跑过真实团队任务链，记录见 docs/VERIFICATION_REAL_TEST_1.md；原始证据未入库，且 D-042 后改走受管 CODEX_HOME，当前代码路径未真测",
    ),
    claims: {
      streaming: impl,
      resume: limited("thread/resume 已实现，真实续聊没测过"),
      cancel: impl,
      models: limited("能手填模型 ID（标未验证）；官方目录要真账号登录后才拿得到，真登录还没跑（A5）"),
      slots: impl,
      profiles: unsupported(),
      // A7：审批 RPC 真接回收件箱（预设决定 approvalPolicy，决定真回原生
      // 进程）。没有 OpenAI 账号，真模型链路没跑过，所以不标 verified。
      tool_approval: { level: "implemented_unverified", reason: "app-server 审批 RPC 已接通收件箱，协议级测试覆盖批/拒/超时；真模型链路等账号" },
      tool_bridge: NO_TOOL_BRIDGE,
      memory_takeover: takeoverImpl("开关齐了（含默认开着的 external_agent_memory_import），工具桥没接、canary 要真凭据；活状态见接管 API"),
      usage: impl,
    },
  },
  "cc-haha": {
    kind: "real",
    verification: unverified(
      "历史：2026-12-19 旧路径（本机 Grok OAuth + 本地代理）完成过真实实施任务，记录见 docs/VERIFICATION_M4.md；原始证据未入库，且 D-042 后改走受管配置目录，当前代码路径未真测",
    ),
    claims: {
      streaming: impl,
      resume: limited("--resume 拼写待真测，手册写的是 -r"),
      cancel: impl,
      models: limited("供应商目录可拉可手填；包内清单只有一个 grok-4.7，自定义供应商上别用它（A5）"),
      slots: unsupported(),
      profiles: unsupported(),
      tool_approval: NO_APPROVAL,
      // A8：官方二进制黑盒验过 MCP 握手与工具清单（docs/evidence/a8-tool-bridge/），
      // 真实模型调用还没单独跑，所以不标 verified。
      tool_bridge: { level: "implemented_unverified", reason: "MCP 握手与清单黑盒验过，真实模型调用未单独验证" },
      memory_takeover: takeoverImpl("三开关+注入+MCP 都通，完整接管要等本机模型 canary 过 T03；活状态见接管 API"),
      usage: impl,
    },
  },
  dsh: {
    kind: "real",
    verification: unverified(),
    claims: {
      streaming: impl,
      resume: impl,
      cancel: impl,
      models: unsupported("CLI 没有 --model/--effort，模型在槽位 profile 里，patch 写法待真实调用验证（A2/A5）"),
      slots: limited("槽位能登记和选版本，但一键安装装出的包能不能跑没真测过（A2/A11）"),
      profiles: limited("profile 字段存在，受管配置的预览/写入/回滚未实现（A4）"),
      tool_approval: limited("只能事前定权限档位、不能逐动作审批：>=0.2.2 槽位有权限旗+审批策略+附加目录（沙箱硬扛），旧槽位只读被拒绝、工作区预设没沙箱会明说"),
      tool_bridge: NO_TOOL_BRIDGE,
      memory_takeover: limited("默认 profile 本来没记忆插件（逐槽验过），注入走前缀，工具要写逐槽插件；活状态见接管 API"),
      usage: impl,
    },
  },
  mcode: {
    kind: "real",
    verification: unverified(),
    claims: {
      streaming: impl,
      resume: limited("--session 续接参数待真测"),
      cancel: impl,
      models: limited("供应商目录真拉过（MiniMax 11 个，2026-12-20），也能手填；--model 在真实 mcode 上跑通待真实调用（A5）"),
      slots: impl,
      profiles: unsupported(),
      tool_approval: NO_APPROVAL,
      tool_bridge: NO_TOOL_BRIDGE,
      memory_takeover: limited("原生记忆没有已验的关闭开关（S3 pending），只能注入+隔离，状态封顶原生记忆冲突"),
      usage: limited("usage 键名照静态勘察映射，真实样本没见过"),
    },
  },
  antigravity: {
    kind: "real",
    verification: unverified(),
    claims: {
      streaming: limited("输出格式到底是 text 还是 stream-json，旧文档自己冲突（A2 重点核）"),
      resume: impl,
      cancel: impl,
      models: limited("能手填模型 ID（标未验证）；agy models 目录要真账号登录，真登录还没跑（A5）"),
      slots: unsupported(),
      profiles: unsupported(),
      tool_approval: NO_APPROVAL,
      tool_bridge: NO_TOOL_BRIDGE,
      memory_takeover: limited("没隔离、自动回忆没开关，只能堵 /learn 和注入；严格模式下不启动"),
      usage: limited("夹具里累加的 usage，真实样本没见过"),
    },
  },
  "claude-code": {
    kind: "real",
    verification: unverified(),
    claims: {
      streaming: impl,
      resume: impl,
      cancel: impl,
      models: limited("API Key 供应商可拉 /models，订阅和手填都标未验证；官方订阅没有目录接口（A5）"),
      slots: impl,
      profiles: unsupported(),
      // A7 真链路：工作区外写进收件箱、拒绝真不写、批准一次真写且同类
      // 再问、只读预设写工具根本不在手里。证据 docs/evidence/a7-approvals/。
      tool_approval: { level: "verified", reason: "2026-12-20 真实模型审批回流+只读负例通过，证据 docs/evidence/a7-approvals/" },
      // A8 真链路：Claude Code 2.1.353 + MiniMax-M3.1-Flash 真实模型经
      // MCP 桥调了状态与记忆写入，审计和条目独立复核过。证据在
      // docs/evidence/a8-tool-bridge/claude-code-real-call.json。
      // 整家验证轴不动——续聊、取消、审批都还没真测。
      tool_bridge: { level: "verified", reason: "2026-12-20 真实模型经 MCP 桥写入记忆，证据 docs/evidence/a8-tool-bridge/" },
      memory_takeover: takeoverImpl("C10 补齐三开关+注入+MCP，完整接管要等本机模型 canary 过 T03；活状态见接管 API"),
      usage: impl,
    },
  },
  hermes: {
    kind: "real",
    verification: unverified(),
    claims: {
      streaming: limited("gateway 通道才有事件流，chat 通道没有；headless 入口形态本身没证实过（A2）"),
      resume: limited("session.resume 在上游源码里存在，chat 通道不支持，真实续聊没测过"),
      cancel: impl,
      models: limited("能手填模型 ID 传 --model（标未验证）；Hermes 自己配置的供应商目录还读不到（A5）"),
      slots: unsupported(),
      profiles: unsupported(),
      tool_approval: unsupported("没有权限模式也没有审批通道：只读和逐动作问在运行前被拒绝，工作区预设能跑但没有强制（真解决归 A14）"),
      tool_bridge: NO_TOOL_BRIDGE,
      memory_takeover: limited("config 开关真关（可回滚），gateway 裁不掉 session_search，工具桥没接；活状态见接管 API"),
      usage: limited("gateway 夹具映射，chat 通道没有结构化用量"),
    },
  },
};

/**
 * 矩阵里没有的执行器（测试注入的假适配器、以后新增还没登记的家）按最保守口径：
 * 真实种类、未验证、能力全不支持。想让新执行器显示能力，先来矩阵登记。
 */
export const UNKNOWN_HARNESS_ENTRY: CapabilityMatrixEntry = {
  kind: "real",
  verification: unverified(),
  claims: {
    streaming: unsupported("未在能力矩阵登记"),
    resume: unsupported("未在能力矩阵登记"),
    cancel: unsupported("未在能力矩阵登记"),
    models: unsupported("未在能力矩阵登记"),
    slots: unsupported("未在能力矩阵登记"),
    profiles: unsupported("未在能力矩阵登记"),
    tool_approval: unsupported("未在能力矩阵登记"),
    tool_bridge: unsupported("未在能力矩阵登记"),
    memory_takeover: unsupported("未在能力矩阵登记"),
    usage: unsupported("未在能力矩阵登记"),
  },
};

export function capabilityMatrixEntry(harnessId: string): CapabilityMatrixEntry {
  return CAPABILITY_MATRIX[harnessId] ?? UNKNOWN_HARNESS_ENTRY;
}
