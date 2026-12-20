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

const check = (
  id: string,
  label: string,
  status: MemoryTakeoverCheck["status"],
  detail: string,
  required = true,
): MemoryTakeoverCheck => ({ id, label, status, detail, required_for_full: required });

export const TAKEOVER_DECLARATIONS: readonly TakeoverDeclaration[] = [
  {
    harness: "claude-code",
    disabledSwitches: [
      "--settings {autoMemoryEnabled:false, autoDreamEnabled:false}",
      "CLAUDE_CODE_DISABLE_AUTO_MEMORY=1",
    ],
    injection: "首轮 --append-system-prompt-file，增量走用户消息前缀（A8）",
    isolation: "受管 CLAUDE_CONFIG_DIR（实例 home 优先），不碰 ~/.claude",
    staticChecks: [
      check("native_switches", "原生记忆关闭开关", "passed",
        "受管启动必带临时 --settings（autoMemoryEnabled/autoDreamEnabled=false）+ 环境变量 CLAUDE_CODE_DISABLE_AUTO_MEMORY=1。--settings 是 2.1.353 --help 里的正式旗；开关名与 cc-haha 同族，实际效果由模型 canary 证明，不靠名字猜。C10 之前这家一个开关都没带，隔离目录里 AutoMemory 从零长平行记忆。"),
      check("isolation", "受管隔离", "passed", "CLAUDE_CONFIG_DIR 指向受管/实例目录，用户 ~/.claude 不读不写。"),
      check("injection_channel", "统一记忆注入", "passed", "系统提示文件 + 增量前缀，真会话验过（stage2-seam）。"),
      check("tool_channel", "记忆工具通道", "passed", "MCP 桥已接通，真实模型调过 upsert/search（a8 证据）。"),
      check("compaction_subagents", "compaction / 原生子代理私有记忆", "unverified",
        "没法在短回合里真触发 compaction，原生子代理的私有自动记忆也没单独验。列在这里就是不许假装 full 含这条。", false),
    ],
    structuralNextSteps: [],
    userAction: null,
    ruleFiles: {
      managed: ["CLAUDE.md"],
      workspace: ["CLAUDE.md", "AGENTS.md", ".claude/CLAUDE.md"],
      global: [".claude/CLAUDE.md"],
      priorityNote: "受管 CLAUDE_CONFIG_DIR 顶替了用户全局目录，所以 ~/.claude/CLAUDE.md 在受管会话里不会加载；工作区 CLAUDE.md 会。AGENTS.md 是否被当前版本认没实测，列出来是提醒不是承诺。",
    },
    nativeMemoryPaths: ["projects/{cwd-slug}/memory/MEMORY.md", "memory/MEMORY.md"],
    nativeMemoryNote: "AutoMemory 落在 CLAUDE_CONFIG_DIR/projects/<工作区 slug>/memory/。",
  },
  {
    harness: "cc-haha",
    disabledSwitches: [
      "settings.json autoMemoryEnabled=false",
      "settings.json autoDreamEnabled=false",
      "CLAUDE_CODE_DISABLE_AUTO_MEMORY=1",
    ],
    injection: "每轮用户消息前缀（缓存代价见 C12，compaction 后还在）",
    isolation: "受管 CLAUDE_CONFIG_DIR + 一次性 settings 文件",
    staticChecks: [
      check("native_switches", "原生记忆关闭开关", "passed",
        "三开关 CT3 就齐了，C10 把 manifest 和核验补上。只黑盒官方二进制和公开文档，没碰源码。"),
      check("isolation", "受管隔离", "passed", "受管配置目录，settings 每轮一次性生成、轮末删除。"),
      check("injection_channel", "统一记忆注入", "passed", "前缀注入；init 握手零成本验过，模型真回合看 canary。"),
      check("tool_channel", "记忆工具通道", "passed", "MCP 桥已接通（黑盒 init 事件，7 个工具齐）。"),
      check("native_background", "原生提取子代理 / AutoDream 长程触发", "unverified",
        "短 canary 证明不了「跑几小时也不会自己整理」。要长程回归，没跑之前这条就挂着。", false),
    ],
    structuralNextSteps: [],
    userAction: null,
    ruleFiles: {
      managed: ["CLAUDE.md"],
      workspace: ["CLAUDE.md", "AGENTS.md"],
      global: [".claude/CLAUDE.md"],
      priorityNote: "同族机制推断 + 公开文档，没逐版本实测优先级。受管目录顶替全局目录这点和 Claude Code 一样。",
    },
    nativeMemoryPaths: ["projects/{cwd-slug}/memory/MEMORY.md", "memory/MEMORY.md"],
    nativeMemoryNote: "与 Claude Code 同族落点（黑盒观察，非源码）。",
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
    injection: "app-server thread 的 developerInstructions",
    isolation: "受管 CODEX_HOME（实例 home 优先），不改 ~/.codex/config.toml",
    staticChecks: [
      check("native_switches", "原生记忆关闭开关", "passed",
        "0.179.0 实测：memories 默认就是 false，但 external_agent_memory_import 默认 true——以前只关前者，外部记忆导入这条路一直开着，C10 一并关。memories.use_memories/generate_memories 的拼写拿真二进制验过（未知键会直接报错，这两个不报）。"),
      check("isolation", "受管隔离", "passed", "CODEX_HOME 受管，开关全在临时启动参数里。"),
      check("injection_channel", "统一记忆注入", "passed", "developerInstructions；compaction/子代理后还灵不灵没测，见下。"),
      check("tool_channel", "记忆工具通道", "unverified",
        "MCP 形态知道（CODEX_HOME/config.toml 的 mcp_servers），适配器还没接。工具调不了就谈不上完整接管，模型只能读注入索引、靠自动提取写。"),
      check("compaction_subagents", "compaction / 原生子代理", "unverified",
        "developerInstructions 在 compaction 和子代理派生后是否保留，要真登录长会话才测得了。", false),
    ],
    structuralNextSteps: ["把 MCP 桥接进受管 CODEX_HOME（轮次级 config 隔离先定），再跑模型 canary"],
    userAction: "模型 canary 要真凭据：要么在受管 CODEX_HOME 里用 ChatGPT 账号官方登录一次（codex login），要么给 Codex 实例配一个 OpenAI 兼容 API Key。云端探针环境两者都没有，所以这家没跑过真回合。",
    ruleFiles: {
      managed: ["AGENTS.md"],
      workspace: ["AGENTS.md"],
      global: [".codex/AGENTS.md"],
      priorityNote: "CODEX_HOME/AGENTS.md 是全局层，工作区往上找 AGENTS.md 是公开机制；具体合并顺序没逐版本实测。",
    },
    nativeMemoryPaths: ["memories/MEMORY.md", "memories/memory_summary.md"],
    nativeMemoryNote: "原生记忆在 CODEX_HOME/memories/（公开文档）；canary 预植按这个落点。",
  },
  {
    harness: "hermes",
    disabledSwitches: [
      "config.yaml memory.memory_enabled=false",
      "config.yaml memory.user_profile_enabled=false",
      "config.yaml memory.nudge_interval=0",
      "chat 通道 --toolsets 不含 memory/session_search",
    ],
    injection: "用户消息前缀（gateway 与 chat 两通道都是）",
    isolation: "配置里指定的 HERMES_HOME；config.yaml 由我们叠加记忆开关，原文件备份可回滚",
    staticChecks: [
      check("native_switches", "原生记忆关闭开关", "passed",
        "启动前把 memory.memory_enabled/user_profile_enabled=false、nudge_interval=0 叠进 HERMES_HOME/config.yaml（键名来自官方 cli-config.yaml.example，层级核过），原文件进 manifest 备份。以前这家完全没人管，MEMORY.md/USER.md 照常双写。"),
      check("session_search", "session search 绕授权入口", "failed",
        "chat 通道能用 --toolsets 把 memory/session_search 排除掉；gateway 通道没有等价的每轮工具裁剪入口（platform_toolsets 是整表替换，列全了怕漏新工具集、列不全就是砍功能），所以 gateway 下模型仍可能搜旧会话。这条不解决，这家就到不了 full。"),
      check("isolation", "受管隔离", "passed", "HERMES_HOME 是配置指定的隔离目录；我们只动 config.yaml 的 memory 段。"),
      check("injection_channel", "统一记忆注入", "passed", "前缀注入，两通道共用同一份文本。"),
      check("tool_channel", "记忆工具通道", "unverified",
        "config.yaml 支持 mcp_servers（官方示例核过），但轮次级 capability 怎么进、gateway 吃不吃，都没测。探针环境的 Hermes venv 缺 ruamel 起不来，这也是没测成的原因之一。"),
    ],
    structuralNextSteps: [
      "gateway 通道的工具裁剪入口（或证明 platform_toolsets 整表替换不砍功能）",
      "mcp_servers 接轮次桥 + 修好探针环境后跑 canary",
    ],
    userAction: "Hermes 不用账号登录，但要一个模型供应商 Key 写进 HERMES_HOME/config.yaml（或实例凭据），而且云端那份安装的 venv 是坏的（缺 ruamel），真测得先重装。",
    ruleFiles: {
      managed: ["SOUL.md", "AGENTS.md"],
      workspace: ["AGENTS.md"],
      global: [],
      priorityNote: "SOUL.md/AGENTS.md 的加载顺序没实测（探针环境起不来）。MEMORY.md/USER.md 是原生记忆不是规则，开关关掉后不该再进上下文——canary 就是验这个的。",
    },
    nativeMemoryPaths: ["memories/MEMORY.md", "memories/USER.md", "MEMORY.md", "USER.md"],
    nativeMemoryNote: "原生记忆在 HERMES_HOME/memories/（旧版可能在根下），canary 两处都预植。",
  },
  {
    harness: "dsh",
    disabledSwitches: ["默认 headless profile 本来就没有记忆插件（逐槽 --dump-config 验过）", "启动时扫 profile 插件，发现记忆类插件就警告"],
    injection: "用户消息前缀（stdin）",
    isolation: "逐槽 DSH_HOME",
    staticChecks: [
      check("native_switches", "原生记忆", "passed",
        "0.1.7-rc.2 / 0.2.2-rc.5 / 0.3.0-rc.4 三个槽位的 headless --dump-config 都没有记忆插件（只有 agent-instructions 加载规则）。所以这家不是「关掉」，是「本来就没有、别让插件带进来」：启动时扫 profile 的依赖和 patch，名字像记忆插件的当场警告。启发式扫描认不出改名的插件，这点写明。"),
      check("isolation", "受管隔离", "passed", "每槽自己的 DSH_HOME，profile 互不串。"),
      check("injection_channel", "统一记忆注入", "passed", "前缀注入。逐槽 NexusMemory 插件是正道（C10/A12+），前缀是插件落地前的诚实形态。"),
      check("tool_channel", "记忆工具通道", "unverified",
        "没有 mcp 子命令，工具要写 dsh 插件。插件没落地前模型调不了记忆工具。"),
    ],
    structuralNextSteps: ["逐槽 NexusMemory 插件（工具 + 原生指令位），然后逐槽跑 canary"],
    userAction: "DSH 默认模型是 DeepSeek 官方（deepseek-flash），真回合要 DeepSeek API Key 或官方账号登录；云端没有。给 Key 或告诉我用哪个供应商实例，我就能跑 canary。",
    ruleFiles: {
      managed: ["AGENTS.md"],
      workspace: ["AGENTS.md"],
      global: [],
      priorityNote: "agent-instructions 插件在三个槽位都在，说明 AGENTS.md 会加载；用户层与工作区层的顺序没逐槽实测。",
    },
    nativeMemoryPaths: [],
    nativeMemoryNote: "默认 profile 没有原生记忆落点，canary 的预植项对这家不适用——验的是插件扫描和注入到达。",
  },
  {
    harness: "mcode",
    disabledSwitches: [],
    injection: "exec --append-system-prompt-file（0.8.9 --help 里的正式旗）",
    isolation: "受管 MINIMAX_DATA_DIR",
    staticChecks: [
      check("native_switches", "原生记忆关闭开关", "blocked",
        "S3 明写这家完全接管 pending，探针也证实了：exec/headless、acp、app-server 三个入口的旗表里没有任何关原生记忆的开关，--mode lightweight 是砍本地工具的轻量模式，不许拿它假装关了记忆。--config 显式 Runtime 配置里有没有记忆键，文档没写、我们没猜。"),
      check("isolation", "受管隔离", "passed", "MINIMAX_DATA_DIR 受管，登录态和会话不写 ~/.minimax。隔离不等于关闭：原生记忆会在隔离目录里从零长。"),
      check("injection_channel", "统一记忆注入", "passed", "append-system-prompt-file 真接了，模板里明说不要写原生记忆——那是君子协定，不是机制保证。"),
      check("tool_channel", "记忆工具通道", "unverified", "mcp 子命令只有远程授权，exec 没有 MCP 配置入口。"),
    ],
    structuralNextSteps: [
      "等官方给出关原生记忆的配置键（或 --config 形态实测出真键），在此之前只能有限接入",
      "工具通道走受控 CLI 或等官方 MCP 入口",
    ],
    userAction: "mcode 要 MiniMax 账号官方登录（mcode login）或 provider API Key。青柠的 MiniMax Key 理论上能配 provider，但原生记忆关不掉这条不因登录而改变——登录只能让 canary 量出双写到底多严重。",
    ruleFiles: {
      managed: ["AGENTS.md"],
      workspace: ["AGENTS.md"],
      global: [".minimax/AGENTS.md"],
      priorityNote: "项目规则是公开机制，优先级没实测。原生记忆上下文的构成官方没公开。",
    },
    nativeMemoryPaths: ["memory/MEMORY.md", "MEMORY.md"],
    nativeMemoryNote: "落点是猜测性的候选（官方没公开），canary 扫描覆盖整个受管目录的文本文件，不只看这两处。",
  },
  {
    harness: "antigravity",
    disabledSwitches: ["--disable-slash-commands（print 模式下 /learn 不展开）"],
    injection: "用户消息前缀（受 16000 字符提示上限约束，超了当场报错不截断）",
    isolation: "没有。agy 没有已验的 home/数据目录隔离方式",
    staticChecks: [
      check("native_switches", "原生记忆关闭开关", "blocked",
        "1.6.1 旗表里能用的是 --disable-slash-commands：print 模式下 /learn 这类知识固化命令不展开，这条真带上了。但它只堵显式固化，自动回忆、规则和插件的隔离没有任何已验开关。S3 对这家也是 pending。"),
      check("isolation", "受管隔离", "failed",
        "连隔离都没有：agy 用自己的全局目录，NexusCore 管不着它的规则、插件和历史。白名单环境只挡凭据泄漏，不构成记忆隔离。"),
      check("injection_channel", "统一记忆注入", "passed", "前缀注入；提示上限装不下注入+正文时明确报错，不悄悄截掉记忆。"),
      check("tool_channel", "记忆工具通道", "unverified", "agy mcp add 形态知道，配置落点和隔离关系没测——先隔离再谈注入。"),
    ],
    structuralNextSteps: ["官方隔离方式（数据目录/profile）落地前，这家只能探测+如实标注"],
    userAction: "agy 要青柠本人用 Google 账号官方登录一次（agy login），而且地区/年龄不符合服务要求时按 S3 直接停用、不绕限制。登录也改变不了「没隔离」这条结构事实。",
    ruleFiles: {
      managed: [],
      workspace: ["GEMINI.md", "AGENTS.md", ".antigravity/rules.md"],
      global: [".gemini/GEMINI.md"],
      priorityNote: "全局与工作区规则是公开机制，具体文件与顺序没实测（没登录跑不起来）。",
    },
    nativeMemoryPaths: [],
    nativeMemoryNote: "原生落点在 agy 自己的全局目录里，我们不往用户全局目录预植 canary——这家 canary 只做零成本部分。",
  },
] as const;

export function declarationOf(harness: string): TakeoverDeclaration | undefined {
  return TAKEOVER_DECLARATIONS.find((d) => d.harness === harness);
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
  | { action: "allow"; status: MemoryTakeoverStatus | null; warning: string | null }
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
    const next: MemoryTakeoverSettings = {
      default_mode: patch.default_mode ?? current.default_mode,
      per_harness: perHarness,
      outage_policy: patch.outage_policy ?? current.outage_policy,
    };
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
      return Array.isArray(parsed.records) ? (parsed.records as MemoryVerificationRecord[]) : [];
    } catch {
      return [];
    }
  }

  recordVerification(record: MemoryVerificationRecord): void {
    const all = [...this.records(), record];
    mkdirSync(join(this.dataDir, "memory"), { recursive: true });
    atomicWriteText(this.recordsPath(), `${JSON.stringify({ version: 1, records: all }, null, 2)}\n`);
  }

  /** 与当前版本（和槽位）匹配的最近模型 canary。版本对不上就不算数。 */
  private matchingCanary(
    harness: string,
    version: string | null,
    slot: string | null,
  ): { record: MemoryVerificationRecord | null; stale: boolean } {
    const mine = this.records().filter((r) => r.harness === harness && r.kind === "model_canary");
    if (mine.length === 0) return { record: null, stale: false };
    const match = [...mine]
      .reverse()
      .find(
        (r) =>
          r.harness_version === version &&
          (slot === null || r.slot === null || r.slot === slot),
      );
    return { record: match ?? null, stale: match === undefined };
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
    const { record, stale } = this.matchingCanary(input.harness, descriptor.version, slot);
    const canaryChecks: MemoryTakeoverCheck[] = CANARY_CHECK_IDS.map((id) => {
      const found = record?.checks.find((c) => c.id === id);
      if (found) return found;
      return check(id, canaryLabel(id), decl.userAction ? "blocked" : "unverified",
        stale
          ? "有旧版本的 canary 记录，但执行器版本变了，旧证明不算数，要重跑。"
          : decl.userAction
            ? `还没跑过模型 canary，而且现在跑不了：${decl.userAction}`
            : "还没跑过模型 canary。零成本检查证明不了原生记忆真没进上下文。");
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
      summary = "还没安装，谈不上接管。装好之后按下面的检查逐项证明。";
    } else if (descriptor.install_state === "unsupported" || descriptor.availability === "unsupported") {
      state = "unsupported";
      summary = descriptor.unavailable_reason ?? "这个执行器当前不可用。";
    } else if (!hasCreds && (descriptor.auth_state === "missing" || descriptor.auth_state === "blocked")) {
      state = "unauthorized";
      summary = decl.userAction ?? "没登录也没配实例凭据，先完成官方登录或配实例。";
    } else if (required.every((c) => c.status === "passed" || c.status === "not_applicable")) {
      state = "full";
      summary = `完整接管：原生记忆关闭、统一注入和工具都通，而且本机 canary 在当前版本（${descriptor.version ?? "版本未知"}）上证明过预植的原生记忆进不来、测试回合也没写原生记忆。版本一变，这个结论自动作废。`;
    } else if (
      checks.some((c) => c.id === "native_switches" && (c.status === "failed" || c.status === "blocked")) ||
      checks.some((c) => c.id === "canary_native_not_read" && c.status === "failed") ||
      checks.some((c) => c.id === "canary_native_not_written" && c.status === "failed")
    ) {
      state = "native_conflict";
      summary = "原生记忆关不掉（或 canary 抓到了它还在读/写）。统一记忆照样注入，但这家会同时维护自己的一份，不符合唯一记忆保证——严格模式下不会让它启动。";
    } else {
      state = "limited";
      const missing = required.filter((c) => c.status !== "passed" && c.status !== "not_applicable");
      summary = `有限接入：开关和注入都接上了，但还没证明到完整接管。差的是：${missing.map((c) => c.label).join("、")}。`;
    }

    const nextSteps = [...decl.structuralNextSteps];
    if (state !== "full" && record === null && state !== "unsupported") {
      nextSteps.push(
        decl.userAction
          ? `模型 canary 的前置条件：${decl.userAction}`
          : "跑一次模型 canary（预植原生记忆 + 测试回合，会花少量真额度）",
      );
    }
    if (stale) nextSteps.push("执行器升级过，旧 canary 已失效，重跑一次");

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
    if (status === null) return { action: "allow", status: null, warning: null };
    if (input.canary === true) return { action: "allow", status, warning: null };

    const settings = this.settings();
    const alive = this.options.memoryAlive?.() ?? true;
    if (!alive && settings.outage_policy === "block") {
      return {
        action: "block",
        status,
        code: "MEMORY_UNAVAILABLE",
        message: "长期记忆服务现在不可用，而你的策略是「记忆不可用就阻止启动」，所以这轮没启动。",
        hint: "等记忆服务恢复，或在记忆设置里把宕机策略改成显式降级。降级也不会回退原生记忆。",
      };
    }
    if (status.state === "full") {
      return { action: "allow", status, warning: alive ? null : OUTAGE_WARNING };
    }
    if (status.mode === "strict") {
      return {
        action: "block",
        status,
        code: "MEMORY_TAKEOVER_BLOCKED",
        message: `严格统一模式：${input.harness} 还没证明原生记忆已关闭（当前状态：${stateLabel(status.state)}），这轮不启动。${status.summary}`,
        hint: `两条路：${status.next_steps[0] ?? "跑一次核验"}；或者在记忆设置里把这家单独切到兼容模式——兼容能跑，但会话会标注不符合唯一记忆保证。`,
      };
    }
    return {
      action: "allow",
      status,
      warning:
        `兼容模式运行：${input.harness} 的记忆接管状态是「${stateLabel(status.state)}」，` +
        `这个会话不符合唯一记忆保证，原生记忆可能同时在读或写。${alive ? "" : ` ${OUTAGE_WARNING}`}`,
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
        push(join(managedHome, name), "managed_home", "受管目录里的用户层规则，我们不擅自删改");
      }
    }
    for (const name of decl.ruleFiles.global) {
      push(join(homedir(), name), "global",
        managedHome !== null ? "用户全局规则；受管隔离下通常不会被这家加载" : "用户全局规则；这家没隔离，它真会加载");
    }
    if (workspacePath !== null && workspacePath !== "") {
      for (const name of decl.ruleFiles.workspace) {
        push(join(workspacePath, name), "workspace", "工作区规则");
      }
      // 父目录链：多数工具会往上找，找多远各家不同，这里只列真实存在的。
      let dir = dirname(workspacePath);
      const root = parse(workspacePath).root;
      for (let i = 0; i < 8 && dir !== root; i += 1) {
        for (const name of decl.ruleFiles.workspace) {
          const path = join(dir, name);
          if (existsSync(path)) push(path, "workspace_parent", "父目录规则（是否被这家捡到取决于它的查找深度，没实测）");
        }
        dir = dirname(dir);
      }
    }
    return { harness, workspace_path: workspacePath, files, priority_note: decl.ruleFiles.priorityNote };
  }
}

export const OUTAGE_WARNING =
  "长期记忆暂不可用：这轮没有记忆索引，写入也不会生效。原生记忆的关闭开关照常带着，不会因为服务宕机就悄悄长出另一套记忆。";

/** 宕机降级时塞进注入模板的话，模型和用户看到的是同一句实话。 */
export const OUTAGE_TEMPLATE = `# 长期记忆暂不可用

NexusMemory 服务这轮没起来，所以你没有记忆索引，也调不了记忆工具。

- 如实告诉用户长期记忆暂不可用，别假装记得或已经记下。
- 不要把知识写进 Harness 自己的长期记忆文件、规则文件或本地笔记当后备——那会长出第二套记忆。
- 需要长期记忆作前提的步骤先停下来问用户，别拿猜测顶替。`;

function canaryLabel(id: string): string {
  switch (id) {
    case "canary_injection_received": return "canary：统一注入真到达模型";
    case "canary_native_not_read": return "canary：预植原生记忆进不来（T03）";
    case "canary_native_not_written": return "canary：测试回合不写原生记忆（T03）";
    case "resume_protocol": return "resume 后协议仍生效（T11 的 resume 半边）";
    default: return id;
  }
}

export function stateLabel(state: MemoryTakeoverState): string {
  switch (state) {
    case "full": return "完整接管";
    case "limited": return "有限接入";
    case "native_conflict": return "原生记忆冲突";
    case "unsupported": return "不支持";
    case "unauthorized": return "未授权";
  }
}
