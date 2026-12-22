/**
 * C10：七家记忆接管的控制面（S3 §10/§11/§13/§15，任务书 C10）。
 *
 * 以前这里什么都没有：注入只被两家消费，五家原生记忆平行双写，严格/兼容
 * 模式全仓 grep 零命中，界面上的接管表是写死的静态文案。这个模块把四件事
 * 变成真机制：
 *
 * 1. **声明**：每家适配器启动时真带什么开关、记忆从哪进、隔离到什么程度，
 *    一份事实源，界面和闸都读它。开关拼写以 2026-12-20 官方二进制探针为准
 *    （docs/evidence/c10-takeover/），文档写的不算数。
 * 2. **五态推导**：状态 = 声明 + 本机核验记录（带版本）+ 安装/登录事实。
 *    没跑过模型 canary 的家到不了 `full`；版本变了旧记录自动失效。
 * 3. **启动闸**：严格模式下没证明的家阻止启动并说清差什么；兼容模式
 *    放行但会话里醒目标注「不符合唯一记忆保证」，不许悄悄双写。
 * 4. **规则可见**：各家会加载哪些 AGENTS.md/CLAUDE.md/GEMINI.md，
 *    探不到优先级就明说没实测，不假定所有工具同序。
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse } from "node:path";
import {
  DEFAULT_MEMORY_TAKEOVER_SETTINGS,
  loc,
  type LocalizedText,
  memoryTakeoverSettingsSchema,
  type HarnessDescriptor,
  type MemoryRuleFile,
  type MemoryRulesResponse,
  type MemoryTakeoverCheck,
  type MemoryTakeoverMode,
  type MemoryTakeoverSettings,
  type MemoryTakeoverSettingsPatch,
  type MemoryTakeoverState,
  type MemoryTakeoverStatus,
  type MemoryVerificationRecord,
} from "@nexuscore/contracts";
import { toolChannelOf } from "../tool-bridge/harness-channels.js";
import { atomicWriteText } from "./harness-control.js";
import { localized } from "../locale.js";

const SETTINGS_KEY = "memory.takeover.settings";

/** 模型 canary 才能证明的检查。零成本检查再全绿也顶替不了它们。 */
export const CANARY_CHECK_IDS = [
  "canary_injection_received",
  "canary_native_not_read",
  "canary_native_not_written",
  "resume_protocol",
] as const;

export interface TakeoverDeclaration {
  harness: string;
  disabledSwitches: string[];
  injection: string;
  isolation: string;
  /** 不用模型就能断言的检查（代码行为 + 二进制探针）。canary 检查不在这。 */
  staticChecks: MemoryTakeoverCheck[];
  /** 这家离 full 还差什么的结构性原因（canary 没跑这种动态原因另算）。 */
  structuralNextSteps: string[];
  /** 需要用户本人做什么（登录等）；没阻塞就空。 */
  userAction: string | null;
  /** 规则文件候选（相对受管 home / 工作区），S3-17。 */
  ruleFiles: { managed: string[]; workspace: string[]; global: string[]; priorityNote: string };
  /** 原生记忆在受管 home 里的落点（canary 预植和扫描用）；不知道就空并说明。 */
  nativeMemoryPaths: string[];
  nativeMemoryNote: string;
}

/** 声明里 label/detail 是双版，动态检查里已经是字符串；同一个助手两种都收。 */
const check = <T extends string | LocalizedText>(
  id: string,
  label: T,
  status: MemoryTakeoverCheck["status"],
  detail: T,
  required = true,
): { id: string; label: T; status: MemoryTakeoverCheck["status"]; detail: T; required_for_full: boolean } =>
  ({ id, label, status, detail, required_for_full: required });

/** 声明的存储形态：文案是双版的，`declarationOf` 按请求语言解析成 TakeoverDeclaration。 */
type LocalizedTakeoverDeclaration = Omit<
  TakeoverDeclaration,
  "disabledSwitches" | "injection" | "isolation" | "staticChecks" | "structuralNextSteps" | "userAction" | "ruleFiles" | "nativeMemoryNote"
> & {
  disabledSwitches: (string | LocalizedText)[];
  injection: LocalizedText;
  isolation: LocalizedText;
  staticChecks: ReturnType<typeof check<LocalizedText>>[];
  structuralNextSteps: LocalizedText[];
  userAction: LocalizedText | null;
  ruleFiles: { managed: string[]; workspace: string[]; global: string[]; priorityNote: LocalizedText };
  nativeMemoryNote: LocalizedText;
};

export const TAKEOVER_DECLARATIONS: readonly LocalizedTakeoverDeclaration[] = [
  {
    harness: "claude-code",
    disabledSwitches: [
      "--settings {autoMemoryEnabled:false, autoDreamEnabled:false}",
      "CLAUDE_CODE_DISABLE_AUTO_MEMORY=1",
    ],
    injection: loc("首轮 --append-system-prompt-file，增量走用户消息前缀（A8）", "--append-system-prompt-file on the first turn, increments through the user-message prefix (A8)"),
    isolation: loc("受管 CLAUDE_CONFIG_DIR（实例 home 优先），不碰 ~/.claude", "Managed CLAUDE_CONFIG_DIR (instance home first); ~/.claude isn't touched"),
    staticChecks: [
      check("native_switches", loc("原生记忆关闭开关", "Native memory off switches"), "passed",
        loc("受管启动必带临时 --settings（autoMemoryEnabled/autoDreamEnabled=false）+ 环境变量 CLAUDE_CODE_DISABLE_AUTO_MEMORY=1。--settings 是 2.1.353 --help 里的正式旗；开关名与 cc-haha 同族，实际效果由模型 canary 证明，不靠名字猜。C10 之前这家一个开关都没带，隔离目录里 AutoMemory 从零长平行记忆。", "Managed launches always carry temporary --settings (autoMemoryEnabled/autoDreamEnabled=false) plus CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 in the environment. --settings is an official flag in the 2.1.353 --help; the switch names come from the same family as cc-haha, and the model canary proves the real effect rather than guessing from names. Before C10 this executor carried no switches at all, and AutoMemory grew a parallel memory from scratch inside the isolated directory.")),
      check("isolation", loc("受管隔离", "Managed isolation"), "passed", loc("CLAUDE_CONFIG_DIR 指向受管/实例目录，用户 ~/.claude 不读不写。", "CLAUDE_CONFIG_DIR points at the managed or instance directory; your ~/.claude isn't read or written.")),
      check("injection_channel", loc("统一记忆注入", "Unified memory injection"), "passed", loc("系统提示文件 + 增量前缀，真会话验过（stage2-seam）。", "A system-prompt file plus an incremental prefix, verified in a real session (stage2-seam).")),
      check("tool_channel", loc("记忆工具通道", "Memory tool channel"), "passed", loc("MCP 桥已接通，真实模型调过 upsert/search（a8 证据）。", "The MCP bridge is connected, and a real model has called upsert/search (a8 evidence).")),
      check("compaction_subagents", loc("compaction / 原生子代理私有记忆", "Compaction / native subagent private memory"), "unverified",
        loc("没法在短回合里真触发 compaction，原生子代理的私有自动记忆也没单独验。列在这里就是不许假装 full 含这条。", "A short turn can't really trigger compaction, and native subagents' private automatic memory hasn't been checked separately. It's listed here precisely so full can't pretend to include it."), false),
    ],
    structuralNextSteps: [],
    userAction: null,
    ruleFiles: {
      managed: ["CLAUDE.md"],
      workspace: ["CLAUDE.md", "AGENTS.md", ".claude/CLAUDE.md"],
      global: [".claude/CLAUDE.md"],
      priorityNote: loc("受管 CLAUDE_CONFIG_DIR 顶替了用户全局目录，所以 ~/.claude/CLAUDE.md 在受管会话里不会加载；工作区 CLAUDE.md 会。AGENTS.md 是否被当前版本认没实测，列出来是提醒不是承诺。", "The managed CLAUDE_CONFIG_DIR replaces your global directory, so ~/.claude/CLAUDE.md doesn't load in managed sessions; the workspace CLAUDE.md does. Whether the current version recognizes AGENTS.md hasn't been measured — listing it is a reminder, not a promise."),
    },
    nativeMemoryPaths: ["projects/{cwd-slug}/memory/MEMORY.md", "memory/MEMORY.md"],
    nativeMemoryNote: loc("AutoMemory 落在 CLAUDE_CONFIG_DIR/projects/<工作区 slug>/memory/。", "AutoMemory lands in CLAUDE_CONFIG_DIR/projects/<workspace slug>/memory/."),
  },
  {
    harness: "cc-haha",
    disabledSwitches: [
      "settings.json autoMemoryEnabled=false",
      "settings.json autoDreamEnabled=false",
      "CLAUDE_CODE_DISABLE_AUTO_MEMORY=1",
    ],
    injection: loc("每轮用户消息前缀（缓存代价见 C12，compaction 后还在）", "A user-message prefix every turn (cache cost in C12; still there after compaction)"),
    isolation: loc("受管 CLAUDE_CONFIG_DIR + 一次性 settings 文件", "Managed CLAUDE_CONFIG_DIR plus a one-shot settings file"),
    staticChecks: [
      check("native_switches", loc("原生记忆关闭开关", "Native memory off switches"), "passed",
        loc("三开关 CT3 就齐了，C10 把 manifest 和核验补上。只黑盒官方二进制和公开文档，没碰源码。", "The three switches were complete in CT3; C10 adds the manifest and the verification. Only the official binary as a black box and public docs — source wasn't touched.")),
      check("isolation", loc("受管隔离", "Managed isolation"), "passed", loc("受管配置目录，settings 每轮一次性生成、轮末删除。", "A managed configuration directory; settings generate once per turn and get deleted when the turn ends.")),
      check("injection_channel", loc("统一记忆注入", "Unified memory injection"), "passed", loc("前缀注入；init 握手零成本验过，模型真回合看 canary。", "Prefix injection; the init handshake is verified at zero cost, and real model turns wait on the canary.")),
      check("tool_channel", loc("记忆工具通道", "Memory tool channel"), "passed", loc("MCP 桥已接通（黑盒 init 事件，7 个工具齐）。", "The MCP bridge is connected (black-box init event, all 7 tools present).")),
      check("native_background", loc("原生提取子代理 / AutoDream 长程触发", "Native extraction subagent / long-run AutoDream triggers"), "unverified",
        loc("短 canary 证明不了「跑几小时也不会自己整理」。要长程回归，没跑之前这条就挂着。", "A short canary can't prove “it won't start organizing itself after running for hours”. That takes a long-run regression, and until it runs this stays open."), false),
    ],
    structuralNextSteps: [],
    userAction: null,
    ruleFiles: {
      managed: ["CLAUDE.md"],
      workspace: ["CLAUDE.md", "AGENTS.md"],
      global: [".claude/CLAUDE.md"],
      priorityNote: loc("同族机制推断 + 公开文档，没逐版本实测优先级。受管目录顶替全局目录这点和 Claude Code 一样。", "Same-family mechanism inference plus public docs; priority hasn't been measured version by version. The managed directory replacing the global one works the same as Claude Code."),
    },
    nativeMemoryPaths: ["projects/{cwd-slug}/memory/MEMORY.md", "memory/MEMORY.md"],
    nativeMemoryNote: loc("与 Claude Code 同族落点（黑盒观察，非源码）。", "The same landing spot as Claude Code (black-box observation, not source)."),
  },
  {
    harness: "codex",
    disabledSwitches: [
      "--disable memories",
      "-c features.memories=false",
      "-c memories.use_memories=false",
      "-c memories.generate_memories=false",
      "--disable external_agent_memory_import",
    ],
    injection: loc("app-server thread 的 developerInstructions", "developerInstructions on the app-server thread"),
    isolation: loc("受管 CODEX_HOME（实例 home 优先），不改 ~/.codex/config.toml", "Managed CODEX_HOME (instance home first); ~/.codex/config.toml isn't changed"),
    staticChecks: [
      check("native_switches", loc("原生记忆关闭开关", "Native memory off switches"), "passed",
        loc("0.179.0 实测：memories 默认就是 false，但 external_agent_memory_import 默认 true——以前只关前者，外部记忆导入这条路一直开着，C10 一并关。memories.use_memories/generate_memories 的拼写拿真二进制验过（未知键会直接报错，这两个不报）。", "Measured on 0.179.0: memories defaults to false, but external_agent_memory_import defaults to true. Only the former used to get switched off, so the external memory import path stayed open the whole time; C10 closes both. The spelling of memories.use_memories/generate_memories was checked against the real binary (unknown keys error outright, and these two don't).")),
      check("isolation", loc("受管隔离", "Managed isolation"), "passed", loc("CODEX_HOME 受管，开关全在临时启动参数里。", "CODEX_HOME is managed, and every switch lives in temporary launch arguments.")),
      check("injection_channel", loc("统一记忆注入", "Unified memory injection"), "passed", loc("developerInstructions；compaction/子代理后还灵不灵没测，见下。", "developerInstructions; whether it still works after compaction and subagents hasn't been tested, see below.")),
      check("tool_channel", loc("记忆工具通道", "Memory tool channel"), "unverified",
        loc("工具桥走启动参数 -c mcp_servers，握手真验过；真模型调用等账号。", "The tool bridge runs through the -c mcp_servers launch flag and its handshake was verified; a real model call waits on an account.")),
      check("compaction_subagents", loc("compaction / 原生子代理", "Compaction / native subagents"), "unverified",
        loc("developerInstructions 在 compaction 和子代理派生后是否保留，要真登录长会话才测得了。", "Whether developerInstructions survives compaction and subagent spawning takes a real signed-in long session to test."), false),
    ],
    structuralNextSteps: [loc("把 MCP 桥接进受管 CODEX_HOME（轮次级 config 隔离先定），再跑模型 canary", "Wire the MCP bridge into the managed CODEX_HOME (deciding turn-level config isolation first), then run the model canary")],
    userAction: loc("模型 canary 要真凭据：要么在受管 CODEX_HOME 里用 ChatGPT 账号官方登录一次（codex login），要么给 Codex 实例配一个 OpenAI 兼容 API Key。云端探针环境两者都没有，所以这家没跑过真回合。", "The model canary needs real credentials: either one official sign-in with a ChatGPT account inside the managed CODEX_HOME (codex login), or an OpenAI-compatible API key on the Codex instance. The cloud probe environment has neither, so this executor hasn't run a real turn."),
    ruleFiles: {
      managed: ["AGENTS.md"],
      workspace: ["AGENTS.md"],
      global: [".codex/AGENTS.md"],
      priorityNote: loc("CODEX_HOME/AGENTS.md 是全局层，工作区往上找 AGENTS.md 是公开机制；具体合并顺序没逐版本实测。", "CODEX_HOME/AGENTS.md is the global layer, and walking up from the workspace for AGENTS.md is a public mechanism; the exact merge order hasn't been measured version by version."),
    },
    nativeMemoryPaths: ["memories/MEMORY.md", "memories/memory_summary.md"],
    nativeMemoryNote: loc("原生记忆在 CODEX_HOME/memories/（公开文档）；canary 预植按这个落点。", "Native memory lives in CODEX_HOME/memories/ (public docs); the canary plants there."),
  },
  {
    harness: "hermes",
    disabledSwitches: [
      "config.yaml memory.memory_enabled=false",
      "config.yaml memory.user_profile_enabled=false",
      "config.yaml memory.nudge_interval=0",
      loc("chat 通道 --toolsets 不含 memory/session_search", "The chat channel's --toolsets excludes memory/session_search"),
    ],
    injection: loc("用户消息前缀（gateway 与 chat 两通道都是）", "A user-message prefix (both the gateway and chat channels)"),
    isolation: loc("配置里指定的 HERMES_HOME；config.yaml 由我们叠加记忆开关，原文件备份可回滚", "The HERMES_HOME named in configuration; we overlay memory switches into config.yaml, with the original backed up for rollback"),
    staticChecks: [
      check("native_switches", loc("原生记忆关闭开关", "Native memory off switches"), "passed",
        loc("启动前把 memory.memory_enabled/user_profile_enabled=false、nudge_interval=0 叠进 HERMES_HOME/config.yaml（键名来自官方 cli-config.yaml.example，层级核过），原文件进 manifest 备份。以前这家完全没人管，MEMORY.md/USER.md 照常双写。", "Before launch, memory.memory_enabled/user_profile_enabled=false and nudge_interval=0 get overlaid into HERMES_HOME/config.yaml (key names from the official cli-config.yaml.example, nesting checked), and the original goes into the manifest backup. Nobody managed this executor before, so MEMORY.md/USER.md double-wrote as usual.")),
      check("session_search", loc("session search 绕授权入口", "Session search bypassing authorization"), "failed",
        loc("chat 通道能用 --toolsets 把 memory/session_search 排除掉；gateway 通道没有等价的每轮工具裁剪入口（platform_toolsets 是整表替换，列全了怕漏新工具集、列不全就是砍功能），所以 gateway 下模型仍可能搜旧会话。这条不解决，这家就到不了 full。", "The chat channel can exclude memory/session_search through --toolsets; the gateway channel has no equivalent per-turn tool trimming entry point (platform_toolsets replaces the whole table — list everything and you risk missing new toolsets, list too little and you cut features), so under the gateway the model may still search old sessions. Until this is solved, this executor can't reach full.")),
      check("isolation", loc("受管隔离", "Managed isolation"), "passed", loc("HERMES_HOME 是配置指定的隔离目录；我们只动 config.yaml 的 memory 段。", "HERMES_HOME is the isolated directory named in configuration; we touch only the memory section of config.yaml.")),
      check("injection_channel", loc("统一记忆注入", "Unified memory injection"), "passed", loc("前缀注入，两通道共用同一份文本。", "Prefix injection, with both channels sharing the same text.")),
      check("tool_channel", loc("记忆工具通道", "Memory tool channel"), "unverified",
        loc("mcp_servers 本身能调，但常驻 gateway 会缓存旧环境，工具桥故意不接，免得跨轮串身份。", "config.yaml supports mcp_servers (checked against the official example), but how turn-level capabilities get in and whether the gateway takes them haven't been tested. The probe environment's Hermes venv is missing ruamel and won't start, which is part of why it didn't get tested.")),
    ],
    structuralNextSteps: [
      loc("gateway 通道的工具裁剪入口（或证明 platform_toolsets 整表替换不砍功能）", "A tool-trimming entry point for the gateway channel (or proof that replacing the whole platform_toolsets table cuts no features)"),
      loc("mcp_servers 接轮次桥 + 修好探针环境后跑 canary", "mcp_servers wired to the turn bridge, plus a canary once the probe environment is fixed"),
    ],
    userAction: loc("Hermes 不用账号登录，但要一个模型供应商 Key 写进 HERMES_HOME/config.yaml（或实例凭据），而且云端那份安装的 venv 是坏的（缺 ruamel），真测得先重装。", "Hermes needs no account sign-in, but it does need a model provider key in HERMES_HOME/config.yaml (or instance credentials), and the cloud install's venv is broken (missing ruamel), so a real test starts with reinstalling."),
    ruleFiles: {
      managed: ["SOUL.md", "AGENTS.md"],
      workspace: ["AGENTS.md"],
      global: [],
      priorityNote: loc("SOUL.md/AGENTS.md 的加载顺序没实测（探针环境起不来）。MEMORY.md/USER.md 是原生记忆不是规则，开关关掉后不该再进上下文——canary 就是验这个的。", "The loading order of SOUL.md/AGENTS.md hasn't been measured (the probe environment won't start). MEMORY.md/USER.md are native memory, not rules, and once the switches are off they shouldn't enter the context again — that's what the canary checks."),
    },
    nativeMemoryPaths: ["memories/MEMORY.md", "memories/USER.md", "MEMORY.md", "USER.md"],
    nativeMemoryNote: loc("原生记忆在 HERMES_HOME/memories/（旧版可能在根下），canary 两处都预植。", "Native memory lives in HERMES_HOME/memories/ (older versions may keep it at the root); the canary plants in both places."),
  },
  {
    harness: "dsh",
    disabledSwitches: [loc("默认 headless profile 本来就没有记忆插件（逐槽 --dump-config 验过）", "The default headless profile has no memory plugin to begin with (verified per slot with --dump-config)"), loc("启动时扫 profile 插件，发现记忆类插件就警告", "Profile plugins get scanned at launch, and anything memory-like draws a warning")],
    injection: loc("用户消息前缀（stdin）", "A user-message prefix (stdin)"),
    isolation: loc("逐槽 DSH_HOME", "A DSH_HOME per slot"),
    staticChecks: [
      check("native_switches", loc("原生记忆", "Native memory"), "passed",
        loc("0.1.7-rc.2 / 0.2.2-rc.5 / 0.3.0-rc.4 三个槽位的 headless --dump-config 都没有记忆插件（只有 agent-instructions 加载规则）。所以这家不是「关掉」，是「本来就没有、别让插件带进来」：启动时扫 profile 的依赖和 patch，名字像记忆插件的当场警告。启发式扫描认不出改名的插件，这点写明。", "The headless --dump-config for all three slots — 0.1.7-rc.2, 0.2.2-rc.5, and 0.3.0-rc.4 — shows no memory plugin (only agent-instructions loading rules). So this executor isn't about switching something off; there isn't anything, and the job is keeping plugins from bringing one in. Profile dependencies and patches get scanned at launch, and names that look like memory plugins draw a warning on the spot. A heuristic scan can't recognize a renamed plugin, and that's stated plainly.")),
      check("isolation", loc("受管隔离", "Managed isolation"), "passed", loc("每槽自己的 DSH_HOME，profile 互不串。", "Each slot has its own DSH_HOME; profiles don't cross.")),
      check("injection_channel", loc("统一记忆注入", "Unified memory injection"), "passed", loc("前缀注入。逐槽 NexusMemory 插件是正道（C10/A12+），前缀是插件落地前的诚实形态。", "Prefix injection. A NexusMemory plugin per slot is the right road (C10/A12+); the prefix is the honest form until the plugin lands.")),
      check("tool_channel", loc("记忆工具通道", "Memory tool channel"), "passed",
        loc("每轮 patch 插入官方 MCP 客户端，真模型已调通（stage6）。", "The per-turn patch inserts the official MCP client, and a real model called it (stage6).")),
    ],
    structuralNextSteps: [loc("逐槽 NexusMemory 插件（工具 + 原生指令位），然后逐槽跑 canary", "A NexusMemory plugin per slot (tools plus a native instruction slot), then a canary per slot")],
    userAction: loc("DSH 默认模型是 DeepSeek 官方（deepseek-flash），真回合要 DeepSeek API Key 或官方账号登录；云端没有。给 Key 或告诉我用哪个供应商实例，我就能跑 canary。", "DSH's default model is DeepSeek's own (deepseek-flash), and a real turn needs a DeepSeek API key or an official account sign-in; the cloud has neither. Provide a key or name a provider instance and the canary can run."),
    ruleFiles: {
      managed: ["AGENTS.md"],
      workspace: ["AGENTS.md"],
      global: [],
      priorityNote: loc("agent-instructions 插件在三个槽位都在，说明 AGENTS.md 会加载；用户层与工作区层的顺序没逐槽实测。", "The agent-instructions plugin is present in all three slots, so AGENTS.md will load; the order between the user and workspace layers hasn't been measured per slot."),
    },
    nativeMemoryPaths: [],
    nativeMemoryNote: loc("默认 profile 没有原生记忆落点，canary 的预植项对这家不适用——验的是插件扫描和注入到达。", "The default profile has no native memory landing spot, so the canary's planting doesn't apply here — what's checked is the plugin scan and injection arrival."),
  },
  {
    harness: "mcode",
    disabledSwitches: ["memory.enabled=false","memory.v2_enabled=false","memory.v2.writeEnabled=false","memory.v2.recallEnabled=false"],
    injection: loc("exec --append-system-prompt-file（0.8.9 --help 里的正式旗）", "exec --append-system-prompt-file (an official flag in the 0.8.9 --help)"),
    isolation: loc("受管 MINIMAX_DATA_DIR", "Managed MINIMAX_DATA_DIR"),
    staticChecks: [
      check("native_switches", loc("原生记忆关闭开关", "Native memory off switches"), "passed",
        loc("第六阶段推翻旧结论：mcode 自己播种的 config.yaml 就有 memory 四键，受管轮次每轮关上。实际效果仍由 canary 证明。", "Stage 6 overturned the earlier conclusion: mcode's own seeded config.yaml includes the four memory keys, and managed turns switch them off each turn. Real effectiveness still awaits the canary.")),
      check("isolation", loc("受管隔离", "Managed isolation"), "passed", loc("MINIMAX_DATA_DIR 受管，登录态和会话不写 ~/.minimax。记忆四键每轮关上。", "MINIMAX_DATA_DIR is managed, so sign-in state and sessions don't write to ~/.minimax. All four memory keys are switched off each turn.")),
      check("injection_channel", loc("统一记忆注入", "Unified memory injection"), "passed", loc("append-system-prompt-file 真接了，模板里明说不要写原生记忆——那是君子协定，不是机制保证。", "append-system-prompt-file really is wired up, and the template says plainly not to write native memory — that's a gentleman's agreement, not a mechanism guarantee.")),
      check("tool_channel", loc("记忆工具通道", "Memory tool channel"), "passed", loc("数据目录 mcp.json 已接工具桥，真模型调通（stage6）。", "The data-directory mcp.json carries the tool bridge, and a real model called it (stage6).")),
    ],
    structuralNextSteps: [
      loc("跑模型 canary 证明四键真挡住原生读写", "Run the model canary to prove the four switches really block native reads and writes"),
    ],
    userAction: loc("mcode 要 MiniMax 账号官方登录（mcode login）或 provider API Key。跑模型 canary 才能验证四个记忆开关实际拦住原生读写。", "mcode needs an official MiniMax account sign-in (mcode login) or a provider API key. Running the model canary is needed to verify that the four memory switches really block native reads and writes."),
    ruleFiles: {
      managed: ["AGENTS.md"],
      workspace: ["AGENTS.md"],
      global: [".minimax/AGENTS.md"],
      priorityNote: loc("项目规则是公开机制，优先级没实测。原生记忆上下文的构成官方没公开。", "Project rules are a public mechanism; priority hasn't been measured. What makes up the native memory context isn't public."),
    },
    nativeMemoryPaths: ["memory/MEMORY.md", "MEMORY.md"],
    nativeMemoryNote: loc("落点是猜测性的候选（官方没公开），canary 扫描覆盖整个受管目录的文本文件，不只看这两处。", "The landing spots are speculative candidates (not publicly documented), so the canary scan covers text files across the whole managed directory, not just these two places."),
  },
  {
    harness: "antigravity",
    disabledSwitches: [loc("--disable-slash-commands（print 模式下 /learn 不展开）", "--disable-slash-commands (/learn doesn't expand in print mode)")],
    injection: loc("用户消息前缀（受 16000 字符提示上限约束，超了当场报错不截断）", "A user-message prefix (bounded by the 16000-character prompt limit; over it, an error on the spot rather than truncation)"),
    isolation: loc("受管 HOME（Linux 实测；Windows USERPROFILE 未真机验）", "Managed HOME (measured on Linux; Windows USERPROFILE not checked on real hardware)"),
    staticChecks: [
      check("native_switches", loc("原生记忆关闭开关", "Native memory off switches"), "blocked",
        loc("1.6.1 旗表里能用的是 --disable-slash-commands：print 模式下 /learn 这类知识固化命令不展开，这条真带上了。但它只堵显式固化，自动回忆、规则和插件的隔离没有任何已验开关。S3 对这家也是 pending。", "What the 1.6.1 flag table offers is --disable-slash-commands: knowledge-solidifying commands like /learn don't expand in print mode, and that really is carried. But it blocks only explicit solidification; automatic recall, rules, and plugin isolation have no verified switch at all. S3 marks this executor pending too.")),
      check("isolation", loc("受管隔离", "Managed isolation"), "passed",
        loc("受管 HOME 在 Linux 实测成立，agy 把配置写进实例目录；Windows USERPROFILE 没真机验过。", "Managed HOME was verified on Linux (agy writes config inside the instance directory); Windows USERPROFILE has not been tested on real hardware.")),
      check("injection_channel", loc("统一记忆注入", "Unified memory injection"), "passed", loc("前缀注入；提示上限装不下注入+正文时明确报错，不悄悄截掉记忆。", "Prefix injection; when the prompt limit can't hold the injection plus the body, it errors plainly instead of quietly truncating memory.")),
      check("tool_channel", loc("记忆工具通道", "Memory tool channel"), "unverified", loc("mcp_config.json 落点实测了，没 Google 账号验不了真调用。", "The mcp_config.json path was verified on disk; without a Google account real tool calls remain unverified.")),
    ],
    structuralNextSteps: [loc("自动回忆没开关；真账号登录后跑 canary 量双写", "Until an official isolation method (data directory/profile) lands, this executor gets probing and honest labeling only")],
    userAction: loc("agy 要青柠本人用 Google 账号官方登录一次（agy login），而且地区/年龄不符合服务要求时按 S3 直接停用、不绕限制。登录也改变不了「没隔离」这条结构事实。", "agy needs one official sign-in with a Google account in person (agy login), and where region or age doesn't meet the service requirements, S3 says disable it outright rather than working around the restriction. Signing in doesn't change the structural fact that there's no isolation."),
    ruleFiles: {
      managed: [],
      workspace: ["GEMINI.md", "AGENTS.md", ".antigravity/rules.md"],
      global: [".gemini/GEMINI.md"],
      priorityNote: loc("全局与工作区规则是公开机制，具体文件与顺序没实测（没登录跑不起来）。", "Global and workspace rules are a public mechanism; the specific files and order haven't been measured (it won't run without a sign-in)."),
    },
    nativeMemoryPaths: [],
    nativeMemoryNote: loc("原生落点在 agy 自己的全局目录里，我们不往用户全局目录预植 canary——这家 canary 只做零成本部分。", "The native landing spot sits in agy's own global directory, and we don't plant canaries in your global directory — this executor's canary does the zero-cost part only."),
  },
] as const;

export function declarationOf(harness: string): TakeoverDeclaration | undefined {
  const decl = TAKEOVER_DECLARATIONS.find((d) => d.harness === harness);
  if (!decl) return undefined;
  // 文案在这里按这次请求的语言定下来，下游（状态、闸、canary）只见字符串。
  return {
    ...decl,
    disabledSwitches: decl.disabledSwitches.map((item) => localized(item)),
    injection: localized(decl.injection),
    isolation: localized(decl.isolation),
    staticChecks: decl.staticChecks.map((item) => ({
      ...item, label: localized(item.label), detail: localized(item.detail),
    })),
    structuralNextSteps: decl.structuralNextSteps.map((item) => localized(item)),
    userAction: localized(decl.userAction),
    ruleFiles: { ...decl.ruleFiles, priorityNote: localized(decl.ruleFiles.priorityNote) },
    nativeMemoryNote: localized(decl.nativeMemoryNote),
  };
}

interface KvStore {
  getKv(key: string): string | undefined;
  setKv(key: string, value: string, updatedAt: string): void;
}

export interface TakeoverGateInput {
  harness: string;
  descriptor: HarnessDescriptor;
  /** 会话绑了执行器实例（凭据从实例来，全局没登录不算未授权）。 */
  instanceBound: boolean;
  slot?: string | null;
  /** canary 自己的回合要绕过闸——不然没证明的家永远没机会证明。 */
  canary?: boolean;
}

export type TakeoverGateDecision =
  | {
      action: "allow";
      status: MemoryTakeoverStatus | null;
      warning: string | null;
      /** 警告是哪一种。别靠文案前缀判——文案跟语言走，前缀不跟。 */
      warning_code: "MEMORY_UNAVAILABLE_DEGRADED" | "MEMORY_TAKEOVER_COMPAT" | null;
    }
  | {
      action: "block";
      status: MemoryTakeoverStatus;
      code: "MEMORY_TAKEOVER_BLOCKED" | "MEMORY_UNAVAILABLE";
      message: string;
      hint: string;
    };

export class MemoryTakeoverService {
  constructor(
    private readonly store: KvStore,
    private readonly dataDir: string,
    private readonly options: {
      /** 这家有没有配了凭据的实例（状态列表用，免得有实例还报未授权）。 */
      hasInstance?: (harness: string) => boolean;
      /** 记忆服务现在活着吗。app 晚绑定；没给就当活着（单测裸建）。 */
      memoryAlive?: () => boolean;
    } = {},
  ) {}

  /* ---------------------------------------------------------- 设置 */

  settings(): MemoryTakeoverSettings {
    const raw = this.store.getKv(SETTINGS_KEY);
    if (raw === undefined) return { ...DEFAULT_MEMORY_TAKEOVER_SETTINGS, per_harness: {} };
    try {
      return memoryTakeoverSettingsSchema.parse(JSON.parse(raw));
    } catch {
      // 设置坏了就回最保守的默认（严格），不许因为一行坏 JSON 悄悄放行。
      return { ...DEFAULT_MEMORY_TAKEOVER_SETTINGS, per_harness: {} };
    }
  }

  patchSettings(patch: MemoryTakeoverSettingsPatch): MemoryTakeoverSettings {
    const current = this.settings();
    const perHarness = { ...current.per_harness };
    for (const [harness, mode] of Object.entries(patch.per_harness ?? {})) {
      if (mode === null) delete perHarness[harness];
      else perHarness[harness] = mode;
    }
    const next: MemoryTakeoverSettings = memoryTakeoverSettingsSchema.parse({
      default_mode: patch.default_mode ?? current.default_mode,
      per_harness: perHarness,
      outage_policy: patch.outage_policy ?? current.outage_policy,
    });
    this.store.setKv(SETTINGS_KEY, JSON.stringify(next), new Date().toISOString());
    return next;
  }

  modeOf(harness: string): MemoryTakeoverMode {
    const settings = this.settings();
    return settings.per_harness[harness] ?? settings.default_mode;
  }

  /* ------------------------------------------------------ 核验记录 */

  private recordsPath(): string {
    return join(this.dataDir, "memory", "takeover-verifications.json");
  }

  records(): MemoryVerificationRecord[] {
    try {
      const parsed = JSON.parse(readFileSync(this.recordsPath(), "utf8")) as { records?: unknown };
      if (!Array.isArray(parsed.records)) return [];
      return parsed.records.filter(
        (r): r is MemoryVerificationRecord =>
          r !== null &&
          typeof r === "object" &&
          typeof (r as Record<string, unknown>)["harness"] === "string" &&
          typeof (r as Record<string, unknown>)["kind"] === "string" &&
          Array.isArray((r as Record<string, unknown>)["checks"]),
      );
    } catch {
      return [];
    }
  }

  recordVerification(record: MemoryVerificationRecord): void {
    // 保留最近 200 条并按 harness+kind+version+slot 去重最新记录，避免无限膨胀。
    const kept = this.records().filter(
      (r) =>
        !(
          r.harness === record.harness &&
          r.kind === record.kind &&
          r.harness_version === record.harness_version &&
          (r.slot ?? null) === (record.slot ?? null)
        ),
    );
    const all = [...kept, record].slice(-200);
    mkdirSync(join(this.dataDir, "memory"), { recursive: true });
    atomicWriteText(this.recordsPath(), `${JSON.stringify({ version: 1, records: all }, null, 2)}\n`);
  }

  /** 与当前版本（和槽位）匹配的最近模型 canary。版本或槽位对不上就不算数。 */
  private matchingCanary(
    harness: string,
    version: string | null,
    slot: string | null,
  ): { record: MemoryVerificationRecord | null; stale: boolean; slotMismatch: boolean } {
    const mine = this.records().filter((r) => r.harness === harness && r.kind === "model_canary");
    if (mine.length === 0) return { record: null, stale: false, slotMismatch: false };
    const slotMatch = (r: MemoryVerificationRecord): boolean =>
      slot === null ? r.slot === null : r.slot === slot;
    const exact = [...mine].reverse().find((r) => r.harness_version === version && slotMatch(r));
    if (exact !== undefined) return { record: exact, stale: false, slotMismatch: false };
    const sameVersionOtherSlot = mine.some((r) => r.harness_version === version && !slotMatch(r));
    const versionMismatch = mine.some((r) => r.harness_version !== version && slotMatch(r));
    return { record: null, stale: versionMismatch, slotMismatch: sameVersionOtherSlot && !versionMismatch };
  }

  /* -------------------------------------------------------- 五态 */

  statusOf(input: {
    harness: string;
    descriptor: HarnessDescriptor;
    instanceBound?: boolean;
    slot?: string | null;
  }): MemoryTakeoverStatus | null {
    const decl = declarationOf(input.harness);
    if (!decl) return null;
    const { descriptor } = input;
    const slot = input.slot ?? null;
    const { record, stale, slotMismatch } = this.matchingCanary(input.harness, descriptor.version, slot);
    const canaryChecks: MemoryTakeoverCheck[] = CANARY_CHECK_IDS.map((id) => {
      const found = (record?.checks ?? []).find((c) => c.id === id);
      if (found) return found;
      if (record !== null) {
        return check(id, canaryLabel(id), "unverified",
          localized(loc("本次 canary 记录未包含该检查项，需要补跑一次。", "The latest canary record doesn't include this check item; rerun the canary.")));
      }
      return check(id, canaryLabel(id), decl.userAction ? "blocked" : "unverified",
        stale
          ? localized(loc("有旧版本的 canary 记录，但执行器版本变了，旧证明不算数，要重跑。", "There's a canary record from an older version, but the executor version changed, so the old proof doesn't count and it needs rerunning."))
          : slotMismatch
            ? localized(loc("其他槽位跑过同版本 canary，但当前槽位还没验过。", "Another slot ran a canary on this version, but this slot hasn't been verified yet."))
            : decl.userAction
              ? localized(loc(`还没跑过模型 canary，而且现在跑不了：${decl.userAction}`, `No model canary has run yet, and it can't run right now: ${decl.userAction}`))
              : localized(loc("还没跑过模型 canary。零成本检查证明不了原生记忆真没进上下文。", "No model canary has run yet. Zero-cost checks can't prove native memory really stayed out of the context.")));
    });
    const extraCanary = (record?.checks ?? []).filter(
      (c) => !(CANARY_CHECK_IDS as readonly string[]).includes(c.id),
    );
    const checks = [...decl.staticChecks, ...canaryChecks, ...extraCanary];
    const required = checks.filter((c) => c.required_for_full);
    const hasCreds =
      input.instanceBound === true ||
      this.options.hasInstance?.(input.harness) === true ||
      descriptor.auth_state === "configured" ||
      record !== null;

    let state: MemoryTakeoverState;
    let summary: string;
    if (descriptor.install_state === "not_installed" || descriptor.availability === "not_installed") {
      state = "unsupported";
      summary = localized(loc("还没安装，谈不上接管。装好之后按下面的检查逐项证明。", "Not installed yet, so takeover isn't on the table. Once it's installed, the checks below prove it item by item."));
    } else if (descriptor.install_state === "unsupported" || descriptor.availability === "unsupported") {
      state = "unsupported";
      summary = descriptor.unavailable_reason ?? localized(loc("这个执行器当前不可用。", "This executor isn't available right now."));
    } else if (!hasCreds && (descriptor.auth_state === "missing" || descriptor.auth_state === "blocked")) {
      state = "unauthorized";
      summary = decl.userAction ?? localized(loc("没登录也没配实例凭据，先完成官方登录或配实例。", "No sign-in and no instance credentials. Complete the official sign-in or configure an instance first."));
    } else if (required.every((c) => c.status === "passed" || c.status === "not_applicable")) {
      state = "full";
      summary = localized(loc(`完整接管：原生记忆关闭、统一注入和工具都通，而且本机 canary 在当前版本（${descriptor.version ?? "版本未知"}）上证明过预植的原生记忆进不来、测试回合也没写原生记忆。版本一变，这个结论自动作废。`, `Full takeover: native memory is off, unified injection and tools both work, and a local canary on the current version (${descriptor.version ?? "version unknown"}) proved that planted native memory can't get in and the test turn didn't write native memory either. A version change voids this conclusion automatically.`));
    } else if (
      checks.some((c) => c.id === "native_switches" && (c.status === "failed" || c.status === "blocked")) ||
      checks.some((c) => c.id === "canary_native_not_read" && c.status === "failed") ||
      checks.some((c) => c.id === "canary_native_not_written" && c.status === "failed")
    ) {
      state = "native_conflict";
      summary = localized(loc("原生记忆关不掉（或 canary 抓到了它还在读/写）。统一记忆照样注入，但这家会同时维护自己的一份，不符合唯一记忆保证——严格模式下不会让它启动。", "Native memory can't be turned off (or the canary caught it still reading or writing). Unified memory still gets injected, but this executor maintains its own copy at the same time, which breaks the single-memory guarantee — strict mode won't let it start."));
    } else {
      state = "limited";
      const missing = required.filter((c) => c.status !== "passed" && c.status !== "not_applicable");
      summary = localized(loc(`有限接入：开关和注入都接上了，但还没证明到完整接管。差的是：${missing.map((c) => c.label).join("、")}。`, `Limited access: the switches and injection are wired up, but full takeover isn't proven yet. What's missing: ${missing.map((c) => c.label).join(", ")}.`));
    }

    const nextSteps = [...decl.structuralNextSteps];
    if (state !== "full" && record === null && state !== "unsupported") {
      nextSteps.push(
        decl.userAction
          ? localized(loc(`模型 canary 的前置条件：${decl.userAction}`, `Prerequisites for the model canary: ${decl.userAction}`))
          : localized(loc("跑一次模型 canary（预植原生记忆 + 测试回合，会花少量真额度）", "Run one model canary (planted native memory plus a test turn; it spends a little real quota)")),
      );
    }
    if (stale) nextSteps.push(localized(loc("执行器升级过，旧 canary 已失效，重跑一次", "The executor was upgraded and the old canary expired; run it again")));

    return {
      harness: input.harness,
      state,
      mode: this.modeOf(input.harness),
      harness_version: descriptor.version,
      disabled_switches: decl.disabledSwitches,
      injection: decl.injection,
      isolation: decl.isolation,
      tool_channel: toolChannelOf(input.harness)?.status ?? "limited",
      checks,
      summary,
      next_steps: state === "full" ? [] : nextSteps,
      verified_at: record?.recorded_at ?? null,
      stale_verification: stale,
    };
  }

  /* -------------------------------------------------------- 启动闸 */

  /**
   * 每轮启动前问一次。没声明的适配器（mock、测试替身）不在闸的管辖内——
   * 真执行器进 defaultAdapters 却没写声明，c10 测试会当场红，那才是防线，
   * 不是在这里把测试替身全拦下。
   */
  gate(input: TakeoverGateInput): TakeoverGateDecision {
    const status = this.statusOf(input);
    if (status === null) return { action: "allow", status: null, warning: null, warning_code: null };
    if (input.canary === true) return { action: "allow", status, warning: null, warning_code: null };

    const settings = this.settings();
    const alive = this.options.memoryAlive?.() ?? true;
    if (!alive && settings.outage_policy === "block") {
      return {
        action: "block",
        status,
        code: "MEMORY_UNAVAILABLE",
        message: localized(loc("长期记忆服务现在不可用，而你的策略是「记忆不可用就阻止启动」，所以这轮没启动。", "The long-term memory service isn't available right now, and your policy is “block launch when memory is unavailable”, so this turn didn't start.")),
        hint: localized(loc("等记忆服务恢复，或在记忆设置里把宕机策略改成显式降级。降级也不会回退原生记忆。", "Wait for the memory service to recover, or change the outage policy in memory settings to explicit degradation. Degradation won't fall back to native memory either.")),
      };
    }
    if (status.state === "full") {
      return { action: "allow", status, warning: alive ? null : localized(OUTAGE_WARNING), warning_code: alive ? null : "MEMORY_UNAVAILABLE_DEGRADED" };
    }
    if (status.mode === "strict") {
      return {
        action: "block",
        status,
        code: "MEMORY_TAKEOVER_BLOCKED",
        message: localized(loc(`严格统一模式：${input.harness} 还没证明原生记忆已关闭（当前状态：${stateLabel(status.state)}），这轮不启动。${status.summary}`, `Strict unified mode: ${input.harness} hasn't proven its native memory is off yet (current state: ${stateLabel(status.state)}), so this turn won't start. ${status.summary}`)),
        hint: localized(loc(`两条路：${status.next_steps[0] ?? "跑一次核验"}；或者在记忆设置里把这家单独切到兼容模式——兼容能跑，但会话会标注不符合唯一记忆保证。`, `Two roads: ${status.next_steps[0] ?? "run one verification"}; or switch just this executor to compatibility mode in memory settings — compatibility runs, but sessions get marked as breaking the single-memory guarantee.`)),
      };
    }
    return {
      action: "allow",
      status,
      warning_code: "MEMORY_TAKEOVER_COMPAT",
      warning:
        localized(loc(`兼容模式运行：${input.harness} 的记忆接管状态是「${stateLabel(status.state)}」，`, `Running in compatibility mode: ${input.harness}'s memory takeover state is “${stateLabel(status.state)}”, and `)) +
        localized(loc(`这个会话不符合唯一记忆保证，原生记忆可能同时在读或写。${alive ? "" : ` ${localized(OUTAGE_WARNING)}`}`, `this session breaks the single-memory guarantee, so native memory may be reading or writing at the same time.${alive ? "" : ` ${localized(OUTAGE_WARNING)}`}`)),
    };
  }

  /* ------------------------------------------------------ 规则可见 */

  rulesOf(harness: string, workspacePath: string | null, managedHome: string | null): MemoryRulesResponse | null {
    const decl = declarationOf(harness);
    if (!decl) return null;
    const files: MemoryRuleFile[] = [];
    const push = (path: string, scope: MemoryRuleFile["scope"], note: string): void => {
      if (files.some((f) => f.path === path)) return;
      files.push({ path, scope, exists: existsSync(path), note });
    };
    if (managedHome !== null) {
      for (const name of decl.ruleFiles.managed) {
        push(join(managedHome, name), "managed_home", localized(loc("受管目录里的用户层规则，我们不擅自删改", "User-layer rules inside the managed directory; we don't delete or change them on our own")));
      }
    }
    for (const name of decl.ruleFiles.global) {
      push(join(homedir(), name), "global",
        managedHome !== null ? localized(loc("用户全局规则；受管隔离下通常不会被这家加载", "Your global rules; under managed isolation this executor usually won't load them")) : localized(loc("用户全局规则；这家没隔离，它真会加载", "Your global rules; this executor has no isolation, so it really will load them")));
    }
    if (workspacePath !== null && workspacePath !== "") {
      for (const name of decl.ruleFiles.workspace) {
        push(join(workspacePath, name), "workspace", localized(loc("工作区规则", "Workspace rules")));
      }
      // 父目录链：多数工具会往上找，找多远各家不同，这里只列真实存在的。
      let dir = dirname(workspacePath);
      const root = parse(workspacePath).root;
      for (let i = 0; i < 8 && dir !== root; i += 1) {
        for (const name of decl.ruleFiles.workspace) {
          const path = join(dir, name);
          if (existsSync(path)) push(path, "workspace_parent", localized(loc("父目录规则（是否被这家捡到取决于它的查找深度，没实测）", "Parent-directory rules (whether this executor picks them up depends on how deep it looks, which hasn't been measured)")));
        }
        dir = dirname(dir);
      }
    }
    return { harness, workspace_path: workspacePath, files, priority_note: decl.ruleFiles.priorityNote };
  }
}

export const OUTAGE_WARNING =
  loc("长期记忆暂不可用：这轮没有记忆索引，写入也不会生效。原生记忆的关闭开关照常带着，不会因为服务宕机就悄悄长出另一套记忆。", "Long-term memory is temporarily unavailable: this turn has no memory index, and writes won't take effect either. The native memory off switches stay on as usual, so an outage won't quietly grow a second memory.");

/** 宕机降级时塞进注入模板的话，模型和用户看到的是同一句实话。 */
export const OUTAGE_TEMPLATE = `# 长期记忆暂不可用

NexusMemory 服务这轮没起来，所以你没有记忆索引，也调不了记忆工具。

- 如实告诉用户长期记忆暂不可用，别假装记得或已经记下。
- 不要把知识写进 Harness 自己的长期记忆文件、规则文件或本地笔记当后备——那会长出第二套记忆。
- 需要长期记忆作前提的步骤先停下来问用户，别拿猜测顶替。`;

function canaryLabel(id: string): string {
  switch (id) {
    case "canary_injection_received": return localized(loc("canary：统一注入真到达模型", "Canary: unified injection really reaches the model"));
    case "canary_native_not_read": return localized(loc("canary：预植原生记忆进不来（T03）", "Canary: planted native memory can't get in (T03)"));
    case "canary_native_not_written": return localized(loc("canary：测试回合不写原生记忆（T03）", "Canary: the test turn doesn't write native memory (T03)"));
    case "resume_protocol": return localized(loc("resume 后协议仍生效（T11 的 resume 半边）", "The protocol still holds after resume (the resume half of T11)"));
    default: return id;
  }
}

export function stateLabel(state: MemoryTakeoverState): string {
  return localized((() => { switch (state) {
    case "full": return loc("完整接管", "Full takeover");
    case "limited": return loc("有限接入", "Limited access");
    case "native_conflict": return loc("原生记忆冲突", "Native memory conflict");
    case "unsupported": return loc("不支持", "Unsupported");
    case "unauthorized": return loc("未授权", "Unauthorized");
  }
  })());
}
