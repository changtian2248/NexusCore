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
      loc("历史：2026-12-18 旧路径（codex 0.177.4）跑过团队任务链，证据未入库。2026-12-22 按版本分批正门实证（gpt-6-luna，docs/evidence/stage9-codex-live/）：0.164.0-alpha.9 验过 streaming/resume/cancel/usage（宿主缺 codex-code-mode-host 阻塞 tool_bridge）；0.179.0 完整发行包复跑验过 tool_bridge/streaming/usage（resume/cancel 未在 0.179.0 复跑）。整家验证轴暂不抬", "History: on 2026-12-18 the old path (codex 0.177.4) ran a team chain without committed evidence. On 2026-12-22, version-separated front-door runs on gpt-6-luna (docs/evidence/stage9-codex-live/) verified streaming/resume/cancel/usage on 0.164.0-alpha.9 (tool_bridge blocked by missing codex-code-mode-host) and tool_bridge/streaming/usage on the full 0.179.0 package (resume/cancel not yet rerun on 0.179.0). The whole-executor axis stays unverified"),
    ),
    claims: {
      streaming: { level: "verified", reason: loc("2026-12-22 正门真跑分别在 0.164.0-alpha.9 与 0.179.0 验证 item/agentMessage/delta 逐片流式返回（按版本分格登记），证据 docs/evidence/stage9-codex-live/conformance-codex-0.164.0-alpha.9.json 与 conformance-codex-0.179.0.json", "2026-12-22 front-door runs separately verified piece-by-piece item/agentMessage/delta streaming on 0.164.0-alpha.9 and 0.179.0 (version-separated cells); evidence in docs/evidence/stage9-codex-live/conformance-codex-0.164.0-alpha.9.json and conformance-codex-0.179.0.json") },
      resume: { level: "verified", reason: loc("2026-12-22 仅在 codex 0.164.0-alpha.9 验证：真实关闭并重启服务端后，同原生 thread_id（01a29bef-a6af-7d02-9ab6-c508f8c8d7da）精准召回暗号（0.179.0 未复跑，运行时按版本降级），证据 docs/evidence/stage9-codex-live/conformance-codex-0.164.0-alpha.9.json", "2026-12-22 verified on codex 0.164.0-alpha.9 only: after closing and restarting the server, resumed the same native thread_id and recalled the canary verbatim (not yet rerun on 0.179.0; downgraded by version check); evidence in docs/evidence/stage9-codex-live/conformance-codex-0.164.0-alpha.9.json") },
      cancel: { level: "verified", reason: loc("2026-12-22 仅在 codex 0.164.0-alpha.9 验证：流式输出 3.26s 干净取消（收据诚实记 usage_source=unknown；工具子进程树取消未单独验；0.179.0 未复跑，运行时按版本降级），证据 docs/evidence/stage9-codex-live/conformance-codex-0.164.0-alpha.9.json", "2026-12-22 verified on codex 0.164.0-alpha.9 only: streaming turn cancelled cleanly in 3.26s (receipt honestly recorded as usage_source=unknown; tool subprocess-tree cancel not separately verified; not yet rerun on 0.179.0; downgraded by version check); evidence in docs/evidence/stage9-codex-live/conformance-codex-0.164.0-alpha.9.json") },
      models: { level: "limited", reason: loc("官方目录没登录也能现拉（model/list，0.179.0 实测 12 个），手填仍能用。本次真跑模型为 gpt-6-luna", "The official catalog fetches without sign-in (model/list; 12 models on 0.179.0), and hand-entry still works. Live turns ran on gpt-6-luna") },
      slots: impl,
      profiles: unsupported(),
      // A7：审批 RPC 真接回收件箱（预设决定 approvalPolicy，决定真回原生进程）。本批未触发审批 RPC，所以不标 verified。
      tool_approval: { level: "implemented_unverified", reason: loc("app-server 审批 RPC 已接通收件箱，协议级测试覆盖批/拒/超时；真模型触发审批 RPC 尚未实测（等账号/场景复跑）", "The app-server approval RPC reaches the inbox, and protocol-level tests cover approve, reject, and timeout; a live model-triggered approval RPC has not been run yet") },
      tool_bridge: { level: "verified", reason: loc("2026-12-22 codex 0.179.0 完整发行包（含同级 codex-code-mode-host）正门真跑通 nexus_status.session（mcpToolCall 5ms、tool_bridge_audit=ok、回复 OK CODEX_MCP_9280），证据 docs/evidence/stage9-codex-live/conformance-codex-0.179.0.json；宿主 0.164.0-alpha.9 缺该二进制仍 fail closed（按版本降级）", "2026-12-22 full codex 0.179.0 release (with sibling codex-code-mode-host) verified nexus_status.session through the front door (mcpToolCall 5ms, tool_bridge_audit=ok, reply OK CODEX_MCP_9280); evidence in docs/evidence/stage9-codex-live/conformance-codex-0.179.0.json. Host binary 0.164.0-alpha.9 still lacks codex-code-mode-host and fails closed (downgraded by version check)") },
      memory_takeover: takeoverImpl(loc("开关齐了（含默认开着的 external_agent_memory_import），工具桥已在 0.179.0 完整包验证（宿主 0.164.0-alpha.9 缺 codex-code-mode-host 仍阻塞），但记忆接管 canary 未过；活状态见接管 API", "The switches are all there (including external_agent_memory_import, which defaults on); the tool bridge is verified on the full 0.179.0 package (still blocked on host 0.164.0-alpha.9 lacking codex-code-mode-host), while the memory takeover canary has not passed yet; live status is in the takeover API")),
      usage: { level: "verified", reason: loc("2026-12-22 分别在 0.164.0-alpha.9（四轮）与 0.179.0（单轮 45826+83=45909）真实结算证实 OpenAI 口径（total=input+output，input 含 cache_read，output 含 reasoning），证据 docs/evidence/stage9-codex-live/conformance-codex-0.164.0-alpha.9.json 与 conformance-codex-0.179.0.json", "2026-12-22 settled real turns separately on 0.164.0-alpha.9 (4 turns) and 0.179.0 (1 turn, 45826+83=45909) confirmed OpenAI semantics (total=input+output, input includes cache_read, output includes reasoning); evidence in docs/evidence/stage9-codex-live/conformance-codex-0.164.0-alpha.9.json and conformance-codex-0.179.0.json") },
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
      cancel: { level: "verified", reason: loc("2026-12-21 纯黑盒去 # 运算符复跑：sleep 60.23725 在取消前存活（before=true），12.5s 真取消后已退出（sleep_process_alive=false），证据 docs/evidence/d18-fixtures/cancel-recheck-2026-12-21.json", "Black-box rerun without the # operator on 2026-12-21: sleep 60.23725 was alive before cancel (before=true) and gone after 12.5s cancel (sleep_process_alive=false); evidence in docs/evidence/d18-fixtures/cancel-recheck-2026-12-21.json") },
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
      streaming: { level: "verified", reason: loc("2026-12-21 自定义供应商真跑：读+写、MCP、截断补发、取消、重启恢复，证据 docs/evidence/stage6-adapters/。DeepSeek 官方路由没真 Key，整家轴不动", "A custom provider ran for real on 2026-12-21: read plus write, MCP, truncation recovery, cancel, and restart recovery; evidence in docs/evidence/stage6-adapters/. The DeepSeek official route has no real key, so the whole-executor axis stays") },
      resume: { level: "verified", reason: loc("暗号续接和服务端重启后恢复都真跑过，证据 docs/evidence/stage6-adapters/", "Passphrase resume and recovery after a server restart both ran for real; evidence in docs/evidence/stage6-adapters/") },
      cancel: { level: "verified", reason: loc("真取消了长任务，证据 docs/evidence/stage6-adapters/", "A long task was really cancelled; evidence in docs/evidence/stage6-adapters/") },
      models: { level: "limited", reason: loc("每轮 Cordis patch 传供应商、模型和 effort，自定义供应商真跑通；DeepSeek 官方目录还没拉", "A per-turn Cordis patch carries provider, model, and effort, and a custom provider ran for real; the DeepSeek official catalog is not pulled yet") },
      slots: limited(loc("槽位能登记和选版本，但一键安装装出的包能不能跑没真测过（A2/A11）", "Slots can be registered and versions picked, but whether a package from one-click install actually runs hasn't been tested for real (A2/A11)")),
      profiles: limited(loc("profile 字段存在，受管配置的预览/写入/回滚未实现（A4）", "The profile field exists; preview, write, and rollback for managed configuration aren't implemented (A4)")),
      tool_approval: limited(loc("只能事前定权限档位、不能逐动作审批：>=0.2.2 槽位有权限旗+审批策略+附加目录（沙箱硬扛），旧槽位只读被拒绝、工作区预设没沙箱会明说", "The permission mode can only be set in advance, with no per-action approval: slots >=0.2.2 have permission flags, an approval policy, and extra directories (the sandbox holds the line), while older slots get read-only refused and a workspace preset without a sandbox says so")),
      tool_bridge: { level: "verified", reason: loc("真模型经 insert 的 MCP 客户端调通状态工具，证据 docs/evidence/stage6-adapters/", "A real model called the status tool through the inserted MCP client; evidence in docs/evidence/stage6-adapters/") },
      memory_takeover: { level: "implemented_unverified", reason: loc("默认 profile 没记忆插件，注入走前缀，MCP 工具已真通；完整接管等 canary", "The default profile has no memory plugin, injection uses a prefix, and MCP tools ran for real; full takeover waits on the canary") },
      usage: { level: "verified", reason: loc("逐步 usage 真样本对账，total 不再跨 step 重复计数，证据 docs/evidence/stage6-adapters/", "Per-step usage reconciled against real samples, and totals no longer double-count across steps; evidence in docs/evidence/stage6-adapters/") },
    },
  },
  mcode: {
    kind: "real",
    verification: unverified(),
    claims: {
      streaming: { level: "verified", reason: loc("2026-12-21 官方 API Key 真跑：读+写、MCP、续接、重启恢复，证据 docs/evidence/stage6-adapters/。真账号登录没跑，整家轴不动", "The official API key chain ran for real on 2026-12-21: read plus write, MCP, resume, and restart recovery; evidence in docs/evidence/stage6-adapters/. No real account sign-in, so the whole-executor axis stays") },
      resume: { level: "verified", reason: loc("--session 暗号续接和重启恢复真跑过，证据 docs/evidence/stage6-adapters/", "--session passphrase resume and restart recovery ran for real; evidence in docs/evidence/stage6-adapters/") },
      cancel: { level: "verified", reason: loc("2026-12-21 D18 隔离沙箱 permission_mode=full 下真跑起 sleep 60（夹具 mcode-0.8.9-conformance.ndjson:106）后 12.5s 真取消且无残留进程，证据 docs/evidence/d18-fixtures/conformance-real-2026-12-21.json", "In D18 on 2026-12-21, with permission_mode=full in an isolated sandbox, sleep 60 genuinely started (fixture mcode-0.8.9-conformance.ndjson:106), cancelled cleanly in 12.5s, and left no lingering process; evidence in docs/evidence/d18-fixtures/conformance-real-2026-12-21.json") },
      models: { level: "limited", reason: loc("MiniMax 端点走官方 minimax_api，别的走 custom_provider 真形状；自定义供应商还要 MiniMax 登录或官方 Key 打底", "MiniMax endpoints use the official minimax_api and others use the real custom_provider shape; a custom provider still needs a MiniMax sign-in or official key first") },
      slots: impl,
      profiles: unsupported(),
      tool_approval: NO_APPROVAL,
      tool_bridge: { level: "verified", reason: loc("真模型经数据目录 mcp.json 调通状态工具，证据 docs/evidence/stage6-adapters/", "A real model called the status tool through the data-directory mcp.json; evidence in docs/evidence/stage6-adapters/") },
      memory_takeover: { level: "implemented_unverified", reason: loc("原生记忆四键每轮关上（它自己播种的配置里就有），注入和 MCP 都通；完整接管等 canary", "All four native-memory switches turn off every turn, and injection plus MCP work; full takeover waits on the canary") },
      usage: { level: "verified", reason: loc("真 usage 样本和收据对账过，证据 docs/evidence/stage6-adapters/", "Real usage samples reconciled with receipts; evidence in docs/evidence/stage6-adapters/") },
    },
  },
  antigravity: {
    kind: "real",
    verification: unverified(),
    claims: {
      streaming: { level: "verified", reason: loc("2026-12-21 认证代理凭据通道解卡后真跑确认输出为 stream-json（含 thinking_tokens），实录夹具 docs/evidence/d18-fixtures/antigravity-1.6.1-conformance.ndjson 与 conformance-real-2026-12-21.json", "Unblocked via the authenticated proxy credential channel on 2026-12-21: real runs confirmed stream-json output (including thinking_tokens); recorded fixtures in docs/evidence/d18-fixtures/antigravity-1.6.1-conformance.ndjson and conformance-real-2026-12-21.json") },
      resume: { level: "verified", reason: loc("2026-12-21 D21-04 与 D18 真跑验证同 conversation_id 续接及服务端重启后准确召回暗号，证据 docs/evidence/d18-fixtures/conformance-real-2026-12-21.json", "D21-04 and D18 real runs on 2026-12-21 verified resume with stable conversation_id and passphrase recall after restart; evidence in docs/evidence/d18-fixtures/conformance-real-2026-12-21.json") },
      cancel: { level: "verified", reason: loc("2026-12-21 D18 真跑取消流式长回答（3.6s cancelled）；工具子进程树取消尚未单独验证，证据 docs/evidence/d18-fixtures/conformance-real-2026-12-21.json", "D18 real run on 2026-12-21 cancelled a streaming long response in 3.6s; child tool subprocess-tree cancel has not yet been separately verified; evidence in docs/evidence/d18-fixtures/conformance-real-2026-12-21.json") },
      models: limited(loc("已有登录态下 agy models 实测返回 22 个模型（2026-12-21），也支持手填模型 ID（未接免登录目录）", "With an existing login, agy models returned 22 models on 2026-12-21; hand-entered model IDs also work (no unauthenticated catalog)")),
      slots: unsupported(),
      profiles: unsupported(),
      tool_approval: NO_APPROVAL,
      tool_bridge: { level: "verified", reason: loc("2026-12-21 经会话级 --settings permissions.allow 精确放行 mcp(nexuscore/<tool>)（不改用户 settings.json，不用通配），agy 1.6.1 真跑通只读 nexus_status.session 与写入 nexus_memory.upsert（tool_bridge_audit=ok），证据 docs/evidence/stage8-real-chain/agy-bridge-whitelist-result.json 与 agy-bridge-write-result.json", "On 2026-12-21 session-scoped --settings permissions.allow rules (mcp(nexuscore/<tool>), no wildcards, user settings.json untouched) verified both read-only nexus_status.session and write nexus_memory.upsert on agy 1.6.1 (tool_bridge_audit=ok); evidence in docs/evidence/stage8-real-chain/agy-bridge-whitelist-result.json and agy-bridge-write-result.json") },
      memory_takeover: { level: "limited", reason: loc("受管 HOME 已落地（Linux 实测），/learn 被堵；自动回忆没开关，原生记忆仍可能冲突", "A managed HOME landed (measured on Linux) and /learn is blocked; automatic recall has no switch, so native memory may still conflict") },
      usage: limited(loc("已拿到真实 provider usage 与 reasoning_tokens；第 2/3 轮原始 total=input+output 不含 cache_read_tokens，契约层已新增 total_includes_cache=false 与 normalizedUsageTotals 统一可比总量", "Real provider usage and reasoning_tokens are captured; raw turns 2/3 report total=input+output excluding cache_read_tokens, normalized via total_includes_cache=false and normalizedUsageTotals in contracts")),
    },
  },
  "claude-code": {
    kind: "real",
    verification: unverified(),
    claims: {
      streaming: { level: "verified", reason: loc("2026-12-21 完整骨架真跑：读+写文件、续接、长 prompt、取消、重启恢复，证据 docs/evidence/stage5-claude/。官方账号登录没跑，所以整家验证轴不动", "The full skeleton ran for real on 2026-12-21: read plus write, resume, long prompt, cancel, and restart recovery; evidence in docs/evidence/stage5-claude/. Official account sign-in hasn't run, so the whole-executor axis doesn't move") },
      resume: { level: "verified", reason: loc("2026-12-21 暗号续接和服务端重启后恢复都真跑过，原生 ID 不变，证据 docs/evidence/stage5-claude/", "Passphrase resume and recovery after a server restart both ran for real on 2026-12-21, with the native id stable; evidence in docs/evidence/stage5-claude/") },
      cancel: { level: "verified", reason: loc("2026-12-21 改用 realSpawn + killTreeAndWait（有界等待+二次回收+Linux 后代清理）后复跑：sleep 60.48228 在取消前存活（before=true），12.7s 取消返回瞬间已退出（sleep_process_alive=false），证据 docs/evidence/d18-fixtures/cancel-recheck-2026-12-21.json", "Rerun on 2026-12-21 with realSpawn and killTreeAndWait (bounded wait, secondary reap, Linux descendant cleanup): sleep 60.48228 was alive before cancel (before=true) and exited immediately on cancel (sleep_process_alive=false, 12.7s); evidence in docs/evidence/d18-fixtures/cancel-recheck-2026-12-21.json") },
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
      streaming: { level: "verified", reason: loc("2026-12-21 修复 ~/.local/bin/hermes shim 覆盖 HERMES_HOME 后对 Hermes 1.0.6（v1.0.8 CLI）真跑通过：读写 input/output.txt、流式输出全过，证据 docs/evidence/d18-fixtures/hermes-recheck-2026-12-21.json", "After fixing the ~/.local/bin/hermes shim clobbering HERMES_HOME, Hermes 1.0.6 (v1.0.8 CLI) passed real streaming + read/write on 2026-12-21; evidence in docs/evidence/d18-fixtures/hermes-recheck-2026-12-21.json") },
      resume: { level: "verified", reason: loc("2026-12-21 Hermes 1.0.6（v1.0.8 CLI）同 native_session_id 续接及重启恢复真跑通过，证据 docs/evidence/d18-fixtures/hermes-recheck-2026-12-21.json", "Hermes 1.0.6 (v1.0.8 CLI) verified resume with stable native_session_id and restart recovery on 2026-12-21; evidence in docs/evidence/d18-fixtures/hermes-recheck-2026-12-21.json") },
      cancel: { level: "limited", reason: loc("取消真停了客户端这一轮，但每目录常驻 gateway 守护进程还在（空闲退出），没证明守护进程里的任务立刻停", "Cancel really stopped the client turn, but the per-directory gateway daemon stays up until idle exit, so immediate daemon-side stopping is not proven") },
      models: { level: "limited", reason: loc("命名供应商加 key_env 真跑通，密钥不进 argv；Anthropic 协议要它自己装好 anthropic 包", "Named providers plus key_env ran for real and the key never enters argv; the Anthropic protocol needs its anthropic package") },
      slots: unsupported(),
      profiles: unsupported(),
      tool_approval: unsupported(loc("没有权限模式也没有审批通道：只读和逐动作问在运行前被拒绝，工作区预设能跑但没有强制（真解决归 A14）", "Neither permission modes nor an approval channel: read-only and per-action asking get refused before the run, and the workspace preset runs without enforcement (a real fix belongs to A14)")),
      tool_bridge: { level: "unsupported", reason: loc("故意不接：常驻 gateway 会缓存旧环境，静态 MCP 加每轮 env 有跨轮串桥风险", "Deliberately unconnected: the resident gateway caches a stale environment, so static MCP plus per-turn env could cross turn identities") },
      memory_takeover: { level: "limited", reason: loc("config 开关真关，chat 裁掉 session_search；工具桥因守护进程不接", "Config switches really turn memory off and chat trims session_search; the tool bridge stays out because of the daemon") },
      usage: { level: "verified", reason: loc("2026-12-21 Hermes 1.0.6（v1.0.8 CLI）三轮真样本对账零失配（OpenAI 口径 input_includes_cache=true，total=in+out），证据 docs/evidence/d18-fixtures/hermes-recheck-2026-12-21.json", "Three real Hermes 1.0.6 (v1.0.8 CLI) turns reconciled cleanly on 2026-12-21 (OpenAI convention input_includes_cache=true, total=in+out); evidence in docs/evidence/d18-fixtures/hermes-recheck-2026-12-21.json") },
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
  const declaration = Object.hasOwn(MATRIX, harnessId) ? MATRIX[harnessId]! : UNKNOWN_DECLARATION;
  return resolveEntry(declaration, locale);
}
