import {
  UNVERIFIED,
  type CapabilityClaim,
  type CapabilityClaims,
  type HarnessKind,
  type HarnessVerification,
} from "./harness.js";
import { DEFAULT_LOCALE, loc, resolveLocalized, type LocalizedText, type SupportedLocale } from "./i18n.js";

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

/** 解析成一门语言之后的形状，就是线上契约的形状。 */
export interface CapabilityMatrixEntry {
  kind: HarnessKind;
  verification: HarnessVerification;
  claims: CapabilityClaims;
}

/**
 * 声明本身的形状：等级和理由写在一起，理由是双版的。
 * reason 是声明的一部分而不是界面文案——拆去界面维护，迟早和等级分叉，
 * 所以它跟着矩阵走，出门时按请求的语言解析（见 i18n.ts）。
 */
interface DeclaredClaim {
  level: CapabilityClaim["level"];
  reason: LocalizedText | null;
}
interface MatrixDeclaration {
  kind: HarnessKind;
  verification: Omit<HarnessVerification, "historical_note"> & {
    historical_note: LocalizedText | null;
  };
  claims: Record<keyof CapabilityClaims, DeclaredClaim>;
}

const unverified = (historical_note: LocalizedText | null = null): MatrixDeclaration["verification"] => ({
  ...UNVERIFIED,
  historical_note,
});

const impl: DeclaredClaim = { level: "implemented_unverified", reason: null };
const limited = (reason: LocalizedText): DeclaredClaim => ({ level: "limited", reason });
const unsupported = (reason: LocalizedText | null = null): DeclaredClaim => ({
  level: "unsupported",
  reason,
});

/** 七家共同的缺口，避免逐家复制时写出互相矛盾的说法。 */
const NO_APPROVAL = limited(
  loc("只能事前定权限档位、不能逐动作审批（A7 已接预设映射和运行前拒绝，降级说明每轮可见）", "The permission mode can only be set in advance; there's no per-action approval (A7 wired up preset mapping and pre-run refusal, and the degradation note shows on every turn)"),
);
const NO_TOOL_BRIDGE = unsupported(loc("工具桥还没接这家，模板会明说调不了（形态与下一步见 tool-bridge/harness-channels.ts）", "The tool bridge isn't wired up for this executor yet, and the template says plainly that calls aren't possible (shape and next steps in tool-bridge/harness-channels.ts)"));
/**
 * C10 后接管是活状态，不是矩阵里的一句话：严格/兼容闸、逐家开关、canary
 * 记录都在服务端 memory/takeover.ts，界面读 /api/v1/memory/takeover。
 * 矩阵这里只记代码层面的天花板——canary 没过的家，活状态永远到不了完整接管。
 */
const takeoverImpl = (reason: LocalizedText): DeclaredClaim => ({
  level: "implemented_unverified",
  reason,
});

const MATRIX: Readonly<Record<string, MatrixDeclaration>> = {
  mock: {
    kind: "simulated",
    verification: unverified(loc("模拟执行器不参与验证；夹具和 mock 跑通只算回归，不算适配通过", "The simulated executor doesn't take part in verification; fixtures and mock runs count as regression only, not as an adapter passing")),
    claims: {
      streaming: limited(loc("本地模拟事件流，不调用任何真实模型", "A locally simulated event stream; no real model gets called")),
      resume: limited(loc("模拟会话 id，没有真实续接语义", "Simulated session ids, with no real resume semantics")),
      cancel: limited(loc("只能取消本地定时器", "It can only cancel a local timer")),
      models: limited(loc("写死的两个假模型", "Two hard-coded fake models")),
      slots: unsupported(),
      profiles: unsupported(),
      tool_approval: unsupported(),
      tool_bridge: unsupported(),
      memory_takeover: unsupported(),
      usage: limited(loc("按文本长度编的数字，来源标 simulated，不是官方用量", "Numbers made up from text length, sourced as simulated — not provider-reported usage")),
    },
  },
  codex: {
    kind: "real",
    verification: unverified(
      loc("历史：2026-12-18 旧路径（用户 ~/.codex 登录态、codex 0.177.4）跑过真实团队任务链，记录见 docs/VERIFICATION_REAL_TEST_1.md；原始证据未入库，且 D-042 后改走受管 CODEX_HOME，当前代码路径未真测", "History: on 2026-12-18 the old path (the user's ~/.codex login, codex 0.177.4) ran a real team task chain, recorded in docs/VERIFICATION_REAL_TEST_1.md. The raw evidence never entered the repository, and after D-042 the code goes through a managed CODEX_HOME, so the current path hasn't been run for real"),
    ),
    claims: {
      streaming: impl,
      resume: limited(loc("thread/resume 已实现，真实续聊没测过", "thread/resume is implemented; a real resumed conversation hasn't been tested")),
      cancel: impl,
      models: limited(loc("能手填模型 ID（标未验证）；官方目录要真账号登录后才拿得到，真登录还没跑（A5）", "Model IDs can be entered by hand (marked unverified); the official catalog needs a real account login first, and that login hasn't run yet (A5)")),
      slots: impl,
      profiles: unsupported(),
      // A7：审批 RPC 真接回收件箱（预设决定 approvalPolicy，决定真回原生
      // 进程）。没有 OpenAI 账号，真模型链路没跑过，所以不标 verified。
      tool_approval: { level: "implemented_unverified", reason: loc("app-server 审批 RPC 已接通收件箱，协议级测试覆盖批/拒/超时；真模型链路等账号", "The app-server approval RPC reaches the inbox, and protocol-level tests cover approve, reject, and timeout; the real-model chain waits on an account") },
      tool_bridge: NO_TOOL_BRIDGE,
      memory_takeover: takeoverImpl(loc("开关齐了（含默认开着的 external_agent_memory_import），工具桥没接、canary 要真凭据；活状态见接管 API", "The switches are all there (including external_agent_memory_import, which defaults on), but the tool bridge isn't connected and the canary needs real credentials; live status is in the takeover API")),
      usage: impl,
    },
  },
  "cc-haha": {
    kind: "real",
    verification: unverified(
      loc("历史：2026-12-19 旧路径（本机 Grok OAuth + 本地代理）完成过真实实施任务，原始证据未入库。当前受管目录路径 2026-12-20/21 已真测（团队、记忆、续接根因、供应商切换，证据 docs/evidence/b45-team/ 与 stage5-claude/）；整家验证轴不动，因为真账号登录和 Grok 通道没账号跑", "History: on 2026-12-19 the old path (local Grok OAuth plus a local proxy) completed a real implementation task; the raw evidence never entered the repository. The current managed-directory path ran for real on 2026-12-20/21 (team, memory, the resume root cause, provider switching; evidence in docs/evidence/b45-team/ and stage5-claude/). The whole-executor axis doesn't move, because real account sign-in and the Grok channel have no account to run with"),
    ),
    claims: {
      streaming: { level: "verified", reason: loc("2026-12-21 真流式接通并对官方二进制真跑：增量逐片、按块拆的 assistant 不重复，证据 docs/evidence/stage5-claude/", "Real streaming landed and ran against the official binary on 2026-12-21: deltas arrive piece by piece and the per-block assistant frames don't repeat; evidence in docs/evidence/stage5-claude/") },
      resume: { level: "verified", reason: loc("2026-12-21 根因修复后真跑：隔离目录里开的会话切回主工作区、服务端重启后都按 transcript 路径续上，原生 ID 全程不变。以前团队里阿乙总续不上就是这个，证据 docs/evidence/stage5-claude/", "Ran for real after the root-cause fix on 2026-12-21: a session opened in an isolation directory resumed from the main workspace and after a server restart, by transcript path, with the native id stable throughout. This was why a team member kept failing to resume; evidence in docs/evidence/stage5-claude/") },
      cancel: impl,
      models: limited(loc("供应商目录可拉可手填，cc-haha 已有供应商可预览导入；没绑供应商就沿用它自己激活的那个。写死的 grok 默认已拆（A13）", "Provider catalogs can be fetched or hand-entered, and cc-haha's existing providers can be previewed and imported; without a bound provider it keeps its own active one. The hard-coded Grok default is gone (A13)")),
      slots: unsupported(),
      profiles: unsupported(),
      tool_approval: NO_APPROVAL,
      // A8：官方二进制黑盒验过 MCP 握手与工具清单（docs/evidence/a8-tool-bridge/），
      // 真实模型调用后来真跑了（见下面 verified 的 reason）。
      tool_bridge: { level: "verified", reason: loc("真实模型经 MCP 桥跑过团队五跳和记忆写入（2026-12-20/21），证据 docs/evidence/b45-team/ 与 stage5-claude/", "A real model ran the five-hop team chain and memory writes through the MCP bridge (2026-12-20/21); evidence in docs/evidence/b45-team/ and stage5-claude/") },
      memory_takeover: takeoverImpl(loc("三开关+注入+MCP 都通，完整接管要等本机模型 canary 过 T03；活状态见接管 API", "The three switches, injection, and MCP all work; full takeover waits for the local model canary to pass T03. Live status is in the takeover API")),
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
      models: unsupported(loc("CLI 没有 --model/--effort，模型在槽位 profile 里，patch 写法待真实调用验证（A2/A5）", "The CLI has no --model or --effort; the model lives in the slot profile, and the patch shape still needs a real call to verify it (A2/A5)")),
      slots: limited(loc("槽位能登记和选版本，但一键安装装出的包能不能跑没真测过（A2/A11）", "Slots can be registered and versions picked, but whether a package from one-click install actually runs hasn't been tested for real (A2/A11)")),
      profiles: limited(loc("profile 字段存在，受管配置的预览/写入/回滚未实现（A4）", "The profile field exists; preview, write, and rollback for managed configuration aren't implemented (A4)")),
      tool_approval: limited(loc("只能事前定权限档位、不能逐动作审批：>=0.2.2 槽位有权限旗+审批策略+附加目录（沙箱硬扛），旧槽位只读被拒绝、工作区预设没沙箱会明说", "The permission mode can only be set in advance, with no per-action approval: slots >=0.2.2 have permission flags, an approval policy, and extra directories (the sandbox holds the line), while older slots get read-only refused and a workspace preset without a sandbox says so")),
      tool_bridge: NO_TOOL_BRIDGE,
      memory_takeover: limited(loc("默认 profile 本来没记忆插件（逐槽验过），注入走前缀，工具要写逐槽插件；活状态见接管 API", "The default profile never had a memory plugin (checked slot by slot); injection goes through a prefix, and tools would need a per-slot plugin. Live status is in the takeover API")),
      usage: impl,
    },
  },
  mcode: {
    kind: "real",
    verification: unverified(),
    claims: {
      streaming: impl,
      resume: limited(loc("--session 续接参数待真测", "The --session resume flag still needs a real run")),
      cancel: impl,
      models: limited(loc("供应商目录真拉过（MiniMax 11 个，2026-12-20），也能手填；--model 在真实 mcode 上跑通待真实调用（A5）", "The provider catalog was really fetched (11 MiniMax models, 2026-12-20) and models can also be entered by hand; --model working on a real mcode still waits on a real call (A5)")),
      slots: impl,
      profiles: unsupported(),
      tool_approval: NO_APPROVAL,
      tool_bridge: NO_TOOL_BRIDGE,
      memory_takeover: limited(loc("原生记忆没有已验的关闭开关（S3 pending），只能注入+隔离，状态封顶原生记忆冲突", "Native memory has no verified off switch (S3 pending), so injection plus isolation is all there is, and the status caps at native memory conflict")),
      usage: limited(loc("usage 键名照静态勘察映射，真实样本没见过", "Usage keys are mapped from static inspection; no real sample has been seen")),
    },
  },
  antigravity: {
    kind: "real",
    verification: unverified(),
    claims: {
      streaming: limited(loc("输出格式到底是 text 还是 stream-json，旧文档自己冲突（A2 重点核）", "Whether the output format is text or stream-json, the old documents contradict themselves (a key A2 check)")),
      resume: impl,
      cancel: impl,
      models: limited(loc("能手填模型 ID（标未验证）；agy models 目录要真账号登录，真登录还没跑（A5）", "Model IDs can be entered by hand (marked unverified); the agy models catalog needs a real account login, and that login hasn't run yet (A5)")),
      slots: unsupported(),
      profiles: unsupported(),
      tool_approval: NO_APPROVAL,
      tool_bridge: NO_TOOL_BRIDGE,
      memory_takeover: limited(loc("没隔离、自动回忆没开关，只能堵 /learn 和注入；严格模式下不启动", "No isolation and no switch for automatic recall, so blocking /learn plus injection is all there is; it won't start in strict mode")),
      usage: limited(loc("夹具里累加的 usage，真实样本没见过", "Usage accumulated in fixtures; no real sample has been seen")),
    },
  },
  "claude-code": {
    kind: "real",
    verification: unverified(),
    claims: {
      streaming: { level: "verified", reason: loc("2026-12-21 完整骨架真跑：读+写文件、续接、长 prompt、取消、重启恢复，证据 docs/evidence/stage5-claude/。官方账号登录没跑，所以整家验证轴不动", "The full skeleton ran for real on 2026-12-21: read plus write, resume, long prompt, cancel, and restart recovery; evidence in docs/evidence/stage5-claude/. Official account sign-in hasn't run, so the whole-executor axis doesn't move") },
      resume: { level: "verified", reason: loc("2026-12-21 暗号续接和服务端重启后恢复都真跑过，原生 ID 不变，证据 docs/evidence/stage5-claude/", "Passphrase resume and recovery after a server restart both ran for real on 2026-12-21, with the native id stable; evidence in docs/evidence/stage5-claude/") },
      cancel: { level: "verified", reason: loc("2026-12-21 真取消了一个 sleep 60 的长任务，证据 docs/evidence/stage5-claude/", "A real sleep 60 task was cancelled on 2026-12-21; evidence in docs/evidence/stage5-claude/") },
      models: limited(loc("API Key 供应商可拉 /models，订阅和手填都标未验证；官方订阅没有目录接口（A5）", "API-key providers can fetch /models, while subscription and hand-entered models stay marked unverified; the official subscription has no catalog endpoint (A5)")),
      slots: impl,
      profiles: unsupported(),
      // A7 真链路：工作区外写进收件箱、拒绝真不写、批准一次真写且同类
      // 再问、只读预设写工具根本不在手里。证据 docs/evidence/a7-approvals/。
      tool_approval: { level: "verified", reason: loc("2026-12-20 真实模型审批回流+只读负例通过，证据 docs/evidence/a7-approvals/", "On 2026-12-20 a real model's approval round-trip and the read-only negative case passed; evidence in docs/evidence/a7-approvals/") },
      // A8 真链路：Claude Code 2.1.353 + MiniMax-M3.1-Flash 真实模型经
      // MCP 桥调了状态与记忆写入，审计和条目独立复核过。证据在
      // docs/evidence/a8-tool-bridge/claude-code-real-call.json。
      // 整家验证轴不动——续聊、取消、审批都还没真测。
      tool_bridge: { level: "verified", reason: loc("2026-12-20 真实模型经 MCP 桥写入记忆，证据 docs/evidence/a8-tool-bridge/", "On 2026-12-20 a real model wrote memory through the MCP bridge; evidence in docs/evidence/a8-tool-bridge/") },
      memory_takeover: takeoverImpl(loc("C10 补齐三开关+注入+MCP，完整接管要等本机模型 canary 过 T03；活状态见接管 API", "C10 completed the three switches, injection, and MCP; full takeover waits for the local model canary to pass T03. Live status is in the takeover API")),
      usage: impl,
    },
  },
  hermes: {
    kind: "real",
    verification: unverified(),
    claims: {
      streaming: limited(loc("gateway 通道才有事件流，chat 通道没有；headless 入口形态本身没证实过（A2）", "Only the gateway channel has an event stream — chat doesn't — and the headless entry shape itself hasn't been confirmed (A2)")),
      resume: limited(loc("session.resume 在上游源码里存在，chat 通道不支持，真实续聊没测过", "session.resume exists in the upstream source, the chat channel doesn't support it, and a real resumed conversation hasn't been tested")),
      cancel: impl,
      models: limited(loc("能手填模型 ID 传 --model（标未验证）；Hermes 自己配置的供应商目录还读不到（A5）", "A hand-entered model ID can go through --model (marked unverified); the provider catalog Hermes configured itself still can't be read (A5)")),
      slots: unsupported(),
      profiles: unsupported(),
      tool_approval: unsupported(loc("没有权限模式也没有审批通道：只读和逐动作问在运行前被拒绝，工作区预设能跑但没有强制（真解决归 A14）", "Neither permission modes nor an approval channel: read-only and per-action asking get refused before the run, and the workspace preset runs without enforcement (a real fix belongs to A14)")),
      tool_bridge: NO_TOOL_BRIDGE,
      memory_takeover: limited(loc("config 开关真关（可回滚），gateway 裁不掉 session_search，工具桥没接；活状态见接管 API", "The config switch really turns it off (with rollback), but the gateway can't trim session_search and the tool bridge isn't connected; live status is in the takeover API")),
      usage: limited(loc("gateway 夹具映射，chat 通道没有结构化用量", "Mapped from gateway fixtures; the chat channel has no structured usage")),
    },
  },
};

/**
 * 矩阵里没有的执行器（测试注入的假适配器、以后新增还没登记的家）按最保守口径：
 * 真实种类、未验证、能力全不支持。想让新执行器显示能力，先来矩阵登记。
 */
const UNKNOWN_DECLARATION: MatrixDeclaration = {
  kind: "real",
  verification: unverified(),
  claims: {
    streaming: unsupported(loc("未在能力矩阵登记", "Not registered in the capability matrix")),
    resume: unsupported(loc("未在能力矩阵登记", "Not registered in the capability matrix")),
    cancel: unsupported(loc("未在能力矩阵登记", "Not registered in the capability matrix")),
    models: unsupported(loc("未在能力矩阵登记", "Not registered in the capability matrix")),
    slots: unsupported(loc("未在能力矩阵登记", "Not registered in the capability matrix")),
    profiles: unsupported(loc("未在能力矩阵登记", "Not registered in the capability matrix")),
    tool_approval: unsupported(loc("未在能力矩阵登记", "Not registered in the capability matrix")),
    tool_bridge: unsupported(loc("未在能力矩阵登记", "Not registered in the capability matrix")),
    memory_takeover: unsupported(loc("未在能力矩阵登记", "Not registered in the capability matrix")),
    usage: unsupported(loc("未在能力矩阵登记", "Not registered in the capability matrix")),
  },
};

function resolveEntry(entry: MatrixDeclaration, locale: SupportedLocale): CapabilityMatrixEntry {
  const claims = Object.fromEntries(
    Object.entries(entry.claims).map(([key, claim]) => [
      key,
      { level: claim.level, reason: resolveLocalized(claim.reason, locale) },
    ]),
  ) as CapabilityClaims;
  return {
    kind: entry.kind,
    verification: {
      ...entry.verification,
      historical_note: resolveLocalized(entry.verification.historical_note, locale),
    },
    claims,
  };
}

/**
 * 中文默认视图。测试和只关心等级的调用方照旧读它；
 * 要把 reason 给用户看的路径必须走 `capabilityMatrixEntry(id, locale)`，
 * 不然英文界面里会直接露出中文理由。
 */
export const CAPABILITY_MATRIX: Readonly<Record<string, CapabilityMatrixEntry>> = Object.fromEntries(
  Object.entries(MATRIX).map(([id, entry]) => [id, resolveEntry(entry, DEFAULT_LOCALE)]),
);

export const UNKNOWN_HARNESS_ENTRY: CapabilityMatrixEntry = resolveEntry(UNKNOWN_DECLARATION, DEFAULT_LOCALE);

export function capabilityMatrixEntry(
  harnessId: string,
  locale: SupportedLocale = DEFAULT_LOCALE,
): CapabilityMatrixEntry {
  return resolveEntry(MATRIX[harnessId] ?? UNKNOWN_DECLARATION, locale);
}
