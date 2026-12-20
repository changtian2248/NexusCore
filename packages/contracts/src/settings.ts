import { z } from "zod";
import { loc, resolveLocalized, type LocalizedText, type SupportedLocale } from "./i18n.js";
import { modelCatalogEntrySchema } from "./contract-v2.js";

/**
 * A5 统一设置界面与模型目录的契约。
 *
 * 这里只定两类东西：
 *
 * 1. 逐家声明（模型怎么传、目录从哪来、原生积累住哪）。证据口径照 A2：
 *    探针测过的写 probed，官方文档/包内静态确认写 official_docs，
 *    要真账号或真调用才能定的写 pending_real_call。声明是给界面说人话
 *    用的，不是能力广告——「这家传不进模型」必须能从这里直接读出来，
 *    不许界面自己猜。
 * 2. A5 新接口的响应形状：模型目录、实例真实能力（槽位收窄后）、
 *    有效配置、连接测试三档、原生资产盘点与导入、全局默认。
 *
 * 一条硬规矩：目录为空不等于不能选模型。只要适配器真接受模型参数，
 * 手填模型 ID 就必须可用，只是要标明未验证（BUG-A5-1）。反过来，
 * 适配器根本传不进模型的家（dsh），手填框也不许给——给了就是收下
 * 一个永远不会生效的设置。
 */

/* ---------------------------------------------------------- 逐家模型声明 */

export interface HarnessModelSupport {
  harness: string;
  /**
   * 适配器运行路径到底吃不吃模型参数。true 的家目录再空也允许手填；
   * false 的家界面不给模型选择，服务端收到模型也当场拒。
   */
  accepts_model: boolean;
  /** 模型经哪条路进子进程（人话，设置页直接显示）。 */
  model_channel: LocalizedText;
  /**
   * 目录能从哪来，按优先顺序。provider_models = 供应商 /models（用户显式
   * 触发才发请求）；bundled = 适配器包内清单；official_api = 官方工具自己
   * 的目录命令/接口（多半要登录）；user_entered 永远在（accepts_model 时）。
   */
  catalog_sources: ("provider_models" | "bundled" | "official_api" | "user_entered")[];
  /** 目录现在拿不到或不完整时的人话原因；没问题为 null。 */
  catalog_note: LocalizedText | null;
  /** effort 合法值的证据。值本身在描述符 capabilities.efforts，一处维护。 */
  effort_note: LocalizedText;
  evidence: "probed" | "official_docs" | "pending_real_call";
}

export const HARNESS_MODEL_SUPPORT: Readonly<Record<string, HarnessModelSupport>> = {
  "claude-code": {
    harness: "claude-code",
    accepts_model: true,
    model_channel: loc("--model 参数（API Key 实例还会同时设 ANTHROPIC_MODEL）", "The --model flag (API key instances also set ANTHROPIC_MODEL)"),
    catalog_sources: ["provider_models", "user_entered"],
    catalog_note:
      loc("官方订阅没有可拉的目录接口（登录后工具自己认模型别名）；API Key 供应商可以拉 /models。两种情况都能手填模型 ID，手填的标未验证。", "The official subscription has no catalog endpoint to pull (the tool knows its own model aliases once you're signed in); API key providers can pull /models. Either way you can hand-enter a model ID, marked unverified."),
    effort_note: loc("A2 探针：low/medium/high/xhigh/max。auto 非法且被静默忽略成默认值，所以界面不给、服务端也拒。", "A2 probe: low/medium/high/xhigh/max. auto is illegal and gets silently ignored into the default, so the interface doesn't offer it and the server refuses it."),
    evidence: "probed",
  },
  "cc-haha": {
    harness: "cc-haha",
    accepts_model: true,
    model_channel: loc("临时 settings 的 model 字段加 ANTHROPIC_MODEL", "The model field in temporary settings, plus ANTHROPIC_MODEL"),
    // A13 之后描述符 models 是空的，bundled 再列着就是广告一个不存在的目录。
    catalog_sources: ["provider_models", "user_entered"],
    catalog_note: loc("NexusCore 不再塞写死的包内模型。挂供应商时拉它的目录或手填；没挂供应商就沿用 cc-haha 自己激活的供应商和模型，手填 Grok 模型才会走 Grok 官方通道。", "NexusCore no longer ships a hard-coded bundled model. With a provider, pull its catalog or hand-enter; without one, cc-haha keeps whatever provider and model it has active, and only an explicitly chosen Grok model takes the Grok channel."),
    effort_note: loc("A2 黑盒探针：low/medium/high/xhigh/max/ultracode（也收整数，界面只给名字档）。auto 是硬错误。", "A2 black-box probe: low/medium/high/xhigh/max/ultracode (integers work too; the interface offers the named tiers only). auto is a hard error."),
    evidence: "probed",
  },
  codex: {
    harness: "codex",
    accepts_model: true,
    model_channel: loc("app-server turn/start 的 model 参数", "The model parameter on app-server turn/start"),
    catalog_sources: ["official_api", "user_entered"],
    catalog_note:
      loc("官方目录要登录后才拿得到，真账号登录还没跑，所以现在目录是空的——手填模型 ID 能用（历史真测用过 gpt-6-luna），标未验证。", "The official catalog only opens after sign-in, and a real account sign-in hasn't run yet, so the catalog is empty for now. Hand-entered model IDs work (a past real run used gpt-6-luna), marked unverified."),
    effort_note: loc("补了 max（2026-12-18 历史真测用的就是 max，旧界面里却没有）。xhigh 没在探针里确认过，先不广告。", "max is in now (the real run on 2026-12-18 used max, and the old interface didn't have it). xhigh wasn't confirmed by the probe, so it isn't advertised yet."),
    evidence: "pending_real_call",
  },
  dsh: {
    harness: "dsh",
    accepts_model: false,
    model_channel: loc("没有 --model：模型由槽位 profile 的组合树决定，配置 patch 写法待真实调用验证", "No --model: the slot profile's composition tree decides the model, and the configuration patch syntax still needs a real call to verify"),
    catalog_sources: [],
    catalog_note:
      loc("这家现在选不了模型，不是界面没做：CLI 没有 --model/--effort，模型在槽位 profile 里。patch 写法验通之前，给手填框就是收一个不生效的设置。", "You can't pick a model for this one right now, and it isn't a missing interface: the CLI has no --model/--effort, and the model lives in the slot profile. Until the patch syntax is verified, a hand-entry box would just accept a setting that does nothing."),
    effort_note: loc("同样没有 --effort，effort 也在 profile 里。", "There's no --effort either; effort lives in the profile too."),
    evidence: "probed",
  },
  mcode: {
    harness: "mcode",
    accepts_model: true,
    model_channel: loc("exec --model <供应商slug/模型>（实例层自动补 slug）", "exec --model <provider-slug/model> (the instance layer fills in the slug)"),
    catalog_sources: ["provider_models", "bundled", "user_entered"],
    catalog_note:
      loc("适配器包内那个 minimax/MiniMax-M3.1-Flash 只是 2026-12-17 一台机器的配置快照，不是目录。挂 MiniMax 供应商时拉 /models 是真的（2026-12-20 拉回 11 个）。", "That minimax/MiniMax-M3.1-Flash bundled with the adapter is a configuration snapshot from one machine on 2026-12-17, not a catalog. Pulling /models from a MiniMax provider is real (11 came back on 2026-12-20)."),
    effort_note: loc("S1 实测模型 effortOptions 为 default/low/medium/high/xhigh/max（default 就是不传）。不支持思考强度的模型传了 effort 会在任务开始前报错。", "S1 measured effortOptions as default/low/medium/high/xhigh/max (default means not passing it). Models without thinking intensity error before the task starts if effort goes through."),
    evidence: "official_docs",
  },
  antigravity: {
    harness: "antigravity",
    accepts_model: true,
    model_channel: loc("--model 参数（要在 -p 前面，适配器已处理）", "The --model flag (it has to come before -p; the adapter handles that)"),
    catalog_sources: ["official_api", "user_entered"],
    catalog_note: loc("目录要登录后跑 agy models，真账号登录还没跑，所以现在只能手填，标未验证。", "The catalog needs agy models after sign-in, and a real account sign-in hasn't run yet, so hand-entry is the only option for now, marked unverified."),
    effort_note: loc("A2 探针：none/low/medium/high/xhigh/max。", "A2 probe: none/low/medium/high/xhigh/max."),
    evidence: "probed",
  },
  hermes: {
    harness: "hermes",
    accepts_model: true,
    model_channel: loc("chat --model（gateway 路径走 reasoning_effort 同名字段）", "chat --model (the gateway path uses the reasoning_effort field of the same name)"),
    catalog_sources: ["provider_models", "user_entered"],
    catalog_note: loc("Hermes 自己已配置的供应商目录 NexusCore 还读不到；手填模型 ID 能传进去，标未验证。", "NexusCore can't read the provider catalog Hermes already configured yet. Hand-entered model IDs do get through, marked unverified."),
    effort_note: loc("A2 探针的 chat 帮助文本：--reasoning 收 none/minimal/low/medium/high/xhigh/max/ultra。旧适配器一个都没广告，这次补齐。", "The A2 probe's chat help text: --reasoning takes none/minimal/low/medium/high/xhigh/max/ultra. The old adapter advertised none of them; they're all here now."),
    evidence: "probed",
  },
};

/* -------------------------------------------------------- 原生资产声明 */

export const NATIVE_ASSET_KINDS = ["skills", "mcp", "plugins", "rules", "commands", "config", "memory"] as const;
export type NativeAssetKind = (typeof NATIVE_ASSET_KINDS)[number];

export interface HarnessNativeAssetSpec {
  kind: NativeAssetKind;
  label: LocalizedText;
  /** 相对实例 home 的路径。目录类数条目，文件类只报存在和大小。 */
  relative_paths: string[];
  form: "directory" | "file";
  /**
   * 导入时许不许搬。配置文件不搬（里面可能有 Key，且受管配置是 NexusCore
   * 生成的）；规则/skills/命令这类用户积累可以逐项预览后搬。
   */
  importable: boolean;
  note: LocalizedText | null;
}

export interface HarnessNativeSupport {
  harness: string;
  /** home 是不是真隔离的受管目录。隔离不了的家盘点要明说看的是哪。 */
  isolation_note: LocalizedText;
  assets: HarnessNativeAssetSpec[];
  /** 规则文件：工具会自己找的那些名字。存在不等于真加载了，证据等级在 note 里。 */
  rule_files: string[];
  rules_note: LocalizedText;
}

/**
 * 路径知识复用备份模块（backup/collect.ts 的 EXTERNAL 表），再补规则文件。
 * 没验过的路径不编：AG 只知道 settings.json，就只写它。
 */
export const HARNESS_NATIVE_SUPPORT: Readonly<Record<string, HarnessNativeSupport>> = {
  "claude-code": {
    harness: "claude-code",
    isolation_note: loc("受管 CLAUDE_CONFIG_DIR，默认是空的——你原来 ~/.claude 里的积累不在里面，除非你导入或显式引用原目录。", "A managed CLAUDE_CONFIG_DIR, empty by default. What you built up in ~/.claude isn't in there unless you import it or explicitly point at the original folder."),
    assets: [
      { kind: "skills", label: loc("Skills", "Skills"), relative_paths: ["skills"], form: "directory", importable: true, note: null },
      { kind: "commands", label: loc("斜杠命令", "Slash commands"), relative_paths: ["commands"], form: "directory", importable: true, note: null },
      { kind: "plugins", label: loc("插件", "Plugins"), relative_paths: ["plugins"], form: "directory", importable: true, note: loc("插件可能带可执行代码，导入前逐项看清。", "Plugins can carry executable code; look through them item by item before importing.") },
      { kind: "memory", label: loc("原生记忆", "Native memory"), relative_paths: ["memory"], form: "directory", importable: false, note: loc("原生记忆不走这里搬：NexusCore 有自己的记忆系统，混搬会串作用域。", "Native memory doesn't move through here: NexusCore has its own memory system, and mixing them would cross scopes.") },
      { kind: "mcp", label: loc("MCP 服务器", "MCP servers"), relative_paths: [".claude.json", "settings.json"], form: "file", importable: false, note: loc("MCP 配置住在配置文件里，里面常有令牌。这里只数个数（不读值），要配请在原生终端或等 MCP 配置面。", "MCP configuration lives in the configuration file, tokens and all. This only counts them (values aren't read); configure them in the native terminal, or wait for the MCP configuration surface.") },
      { kind: "config", label: loc("配置文件", "Configuration files"), relative_paths: ["settings.json"], form: "file", importable: false, note: loc("受管配置由 NexusCore 生成，见上面的受管配置区。", "NexusCore generates the managed configuration; see the managed configuration section above.") },
    ],
    rule_files: ["CLAUDE.md"],
    rules_note: loc("Claude Code 会自己找 home 和工作区里的 CLAUDE.md。这里列的是文件存在性；某次运行真加载了哪几份，工具没回报，NexusCore 不假装知道。", "Claude Code finds CLAUDE.md in its home and the workspace by itself. This lists which files exist; the tool doesn't report which ones a given run actually loaded, and NexusCore won't pretend to know."),
  },
  "cc-haha": {
    harness: "cc-haha",
    isolation_note: loc("受管配置目录，默认是空的。cc-haha 的原生目录在 ~/.claude/cc-haha 下。", "A managed configuration directory, empty by default. cc-haha's native directory sits under ~/.claude/cc-haha."),
    assets: [
      { kind: "skills", label: loc("Skills", "Skills"), relative_paths: ["skills"], form: "directory", importable: true, note: null },
      { kind: "commands", label: loc("斜杠命令", "Slash commands"), relative_paths: ["commands"], form: "directory", importable: true, note: null },
      { kind: "config", label: loc("配置文件", "Configuration files"), relative_paths: ["settings.json", "providers.json"], form: "file", importable: false, note: loc("providers.json 里可能有 Key，不搬、不读。", "providers.json may hold keys, so it isn't moved or read.") },
    ],
    rule_files: ["CLAUDE.md"],
    rules_note: loc("同 Claude Code 家族的 CLAUDE.md 约定（黑盒未逐条验加载行为）。这里只列存在性。", "The Claude Code family's CLAUDE.md convention (loading behavior wasn't verified item by item in the black box). This lists existence only."),
  },
  codex: {
    harness: "codex",
    isolation_note: loc("受管 CODEX_HOME，默认是空的。你原来 ~/.codex 里的 prompts/skills 不在里面，除非导入。", "A managed CODEX_HOME, empty by default. The prompts and skills in your ~/.codex aren't in there unless you import them."),
    assets: [
      { kind: "skills", label: loc("Skills", "Skills"), relative_paths: ["skills"], form: "directory", importable: true, note: null },
      { kind: "commands", label: loc("Prompts", "Prompts"), relative_paths: ["prompts"], form: "directory", importable: true, note: null },
      { kind: "mcp", label: loc("MCP 服务器", "MCP servers"), relative_paths: ["config.toml"], form: "file", importable: false, note: loc("MCP 在 config.toml 的 [mcp_servers] 里。这里只数段数，不读里面的令牌。", "MCP lives in config.toml's [mcp_servers]. This counts sections only and doesn't read the tokens inside.") },
      { kind: "config", label: loc("配置文件", "Configuration files"), relative_paths: ["config.toml"], form: "file", importable: false, note: loc("config.toml 的受管写入还没做（TOML 保注释要真解析器）。", "Managed writes to config.toml aren't built yet (keeping TOML comments needs a real parser).") },
    ],
    rule_files: ["AGENTS.md"],
    rules_note: loc("Codex 会自己找 home 和工作区里的 AGENTS.md。这里只列存在性，加载与否工具没回报。", "Codex finds AGENTS.md in its home and the workspace by itself. This lists existence only; the tool doesn't report what loaded."),
  },
  mcode: {
    harness: "mcode",
    isolation_note: loc("受管 MINIMAX_DATA_DIR，默认是空的。S1 实测你原来的 mcode 家目录有 159 个 skills，全被隔离挡在外面——导入就是为这个准备的。", "A managed MINIMAX_DATA_DIR, empty by default. S1 measured 159 skills in your original mcode home, all kept out by isolation — importing exists for exactly this."),
    assets: [
      { kind: "skills", label: loc("Skills", "Skills"), relative_paths: ["skills"], form: "directory", importable: true, note: null },
      { kind: "memory", label: loc("原生记忆", "Native memory"), relative_paths: ["memory"], form: "directory", importable: false, note: loc("原生记忆不走这里搬，理由同 Claude Code。", "Native memory doesn't move through here, for the same reason as Claude Code.") },
      { kind: "config", label: loc("配置文件", "Configuration files"), relative_paths: ["config.yaml"], form: "file", importable: false, note: loc("config.yaml 里有 apiKey 的位置，绝不整体搬。受管配置由 NexusCore 生成。", "config.yaml has a place for apiKey, so it's never moved whole. NexusCore generates the managed configuration.") },
    ],
    rule_files: ["AGENTS.md"],
    rules_note: loc("mcode 的规则文件约定没在探针里验过，这里按 AGENTS.md 列存在性，标未验证。", "mcode's rules-file convention wasn't verified by the probe; this lists AGENTS.md existence, marked unverified."),
  },
  dsh: {
    harness: "dsh",
    isolation_note: loc("dsh 的积累住在槽位 profile 里（插件是 profile 的依赖），不在实例 home。这家先明说不支持从这里导入。", "What dsh builds up lives in the slot profile (plugins are profile dependencies), not the instance home. This one plainly doesn't support importing from here yet."),
    assets: [
      { kind: "plugins", label: loc("Profile 插件", "Profile plugins"), relative_paths: ["profiles"], form: "directory", importable: false, note: loc("插件装卸走槽位/profile 管理，不在这里搬文件。", "Installing and removing plugins goes through slot/profile management; files don't move here.") },
    ],
    rule_files: ["AGENTS.md"],
    rules_note: loc("dsh 规则加载行为未验证，只列存在性。", "dsh rules loading is unverified; this lists existence only."),
  },
  antigravity: {
    harness: "antigravity",
    isolation_note: loc("这家隔离形态还没验通（A2），NexusCore 不给它编一个受管 home。盘点因此可能为空，这不是你没积累。", "This one's isolation shape isn't verified yet (A2), and NexusCore won't invent a managed home for it. The inventory may come up empty because of that, which doesn't mean you have nothing built up."),
    assets: [
      { kind: "config", label: loc("配置文件", "Configuration files"), relative_paths: ["settings.json"], form: "file", importable: false, note: null },
    ],
    rule_files: ["GEMINI.md", "AGENTS.md"],
    rules_note: loc("Gemini 家族的 GEMINI.md 约定；agy 真加载哪几份未验证（要真账号）。", "The Gemini family's GEMINI.md convention; which files agy really loads is unverified (it needs a real account)."),
  },
  hermes: {
    harness: "hermes",
    isolation_note: loc("Hermes 的依赖绑在安装 home 里（A2 实测 install_per_home），实例 home 隔离不了。盘点看的是安装 home，别当成实例独有的。", "Hermes ties its dependencies to the install home (A2 measured install_per_home), so an instance home can't isolate it. The inventory looks at the install home; don't read it as belonging to one instance."),
    assets: [
      { kind: "skills", label: loc("Skills", "Skills"), relative_paths: ["skills"], form: "directory", importable: false, note: loc("安装 home 是共享的，从这里往里搬会影响所有 Hermes 实例，先不放行。", "The install home is shared, and moving things in from here would affect every Hermes instance, so it isn't allowed yet.") },
      { kind: "config", label: loc("配置文件", "Configuration files"), relative_paths: ["config.yaml"], form: "file", importable: false, note: loc("config.yaml/.env 里有凭据，不搬、不读值。", "config.yaml and .env hold credentials; they aren't moved, and values aren't read.") },
    ],
    rule_files: ["AGENTS.md", "SOUL.md"],
    rules_note: loc("A2 帮助文本实测：--ignore-rules 关的是 AGENTS.md、SOUL.md、.cursorrules、记忆和预加载 skills 的自动注入，所以这几份它确实会自己找。", "A2 help text, measured: --ignore-rules switches off the automatic injection of AGENTS.md, SOUL.md, .cursorrules, memory and preloaded skills, so it really does go looking for those itself."),
  },
};

/* -------------------------------------------------- 线上形状（文案已解析） */

export type HarnessModelSupportView = Omit<HarnessModelSupport, "model_channel" | "catalog_note" | "effort_note"> & {
  model_channel: string;
  catalog_note: string | null;
  effort_note: string;
};

export type HarnessNativeSupportView = Omit<HarnessNativeSupport, "isolation_note" | "assets" | "rules_note"> & {
  isolation_note: string;
  assets: (Omit<HarnessNativeAssetSpec, "label" | "note"> & { label: string; note: string | null })[];
  rules_note: string;
};

export function modelSupportView(support: HarnessModelSupport, locale: SupportedLocale): HarnessModelSupportView {
  return {
    ...support,
    model_channel: resolveLocalized(support.model_channel, locale),
    catalog_note: resolveLocalized(support.catalog_note, locale),
    effort_note: resolveLocalized(support.effort_note, locale),
  };
}

export function nativeSupportView(support: HarnessNativeSupport, locale: SupportedLocale): HarnessNativeSupportView {
  return {
    ...support,
    isolation_note: resolveLocalized(support.isolation_note, locale),
    rules_note: resolveLocalized(support.rules_note, locale),
    assets: support.assets.map((asset) => ({
      ...asset,
      label: resolveLocalized(asset.label, locale),
      note: resolveLocalized(asset.note, locale),
    })),
  };
}

/* ------------------------------------------------------------ 模型目录 */

export const modelCatalogViewSchema = z
  .object({
    harness: z.string(),
    instance_id: z.string().nullable(),
    provider_id: z.string().nullable(),
    /** 适配器吃不吃模型参数。false 时 entries 恒空、handfill 恒 false，原因在 note。 */
    accepts_model: z.boolean(),
    /** 目录为空也 true（BUG-A5-1 的解药），除非这家根本传不进模型。 */
    handfill_allowed: z.boolean(),
    entries: z.array(modelCatalogEntrySchema),
    /** 供应商目录的拉取时间；没拉过/手填/包内为 null。 */
    fetched_at: z.string().nullable(),
    /** 目录不完整或拿不到时的人话；界面必须显示，不许装作目录就是全集。 */
    unavailable_reason: z.string().nullable(),
    /** 手填模型的验证口径，界面原样显示。 */
    handfill_note: z.string(),
  })
  .strict();
export type ModelCatalogView = z.infer<typeof modelCatalogViewSchema>;

/* ------------------------------------------------------ 实例真实能力 */

export const slotCapabilitySchema = z
  .object({
    id: z.string(),
    version: z.string().nullable(),
    /** 这个槽位包内特征真支持的权限模式。空 = 这槽位没权限旗。 */
    permission_modes: z.array(z.string()),
    /** 判据：包内特征 / 版本号推断 / 安装登记。 */
    basis: z.string(),
    usable: z.boolean(),
    note: z.string().nullable(),
  })
  .strict();
export type SlotCapability = z.infer<typeof slotCapabilitySchema>;

/**
 * 一个实例（或一家）真正能选什么。BUG-A5-2 的解药：dsh 的权限按所选
 * 槽位的包内特征给，不再「任一槽位支持就广告全部」。slot 为 null 且
 * 有多个槽位时 permission_modes 给交集口径并在 notes 里说清。
 */
export const instanceCapabilitiesSchema = z
  .object({
    harness: z.string(),
    instance_id: z.string().nullable(),
    slot: z.string().nullable(),
    accepts_model: z.boolean(),
    efforts: z.array(z.string()),
    permission_modes: z.array(z.string()),
    /** 权限被收窄或为空的原因；没收窄为 null。 */
    permission_note: z.string().nullable(),
    slots: z.array(slotCapabilitySchema),
    profiles_supported: z.boolean(),
    notes: z.array(z.string()),
  })
  .strict();
export type InstanceCapabilities = z.infer<typeof instanceCapabilitiesSchema>;

/* ------------------------------------------------------------ 有效配置 */

export const effectiveValueSchema = z
  .object({
    key: z.string(),
    label: z.string(),
    /** 显示用的人话值；秘密永远是「已设置 ····1234」这种遮盖形态。 */
    value: z.string().nullable(),
    /** 来自哪一级。none = 没设，运行时用工具自己的默认（NexusCore 不知道是什么）。 */
    source: z.enum(["instance", "provider", "subscription_account", "harness", "global", "none"]),
    source_label: z.string(),
    applies: z.enum(["next_run", "new_session", "restart"]),
    /** 这条做不到或要注意的事（比如超时适配器还没消费）。 */
    note: z.string().nullable(),
  })
  .strict();
export type EffectiveValueView = z.infer<typeof effectiveValueSchema>;

export const effectiveConfigViewSchema = z
  .object({
    instance_id: z.string(),
    harness: z.string(),
    values: z.array(effectiveValueSchema),
    /** 实际路径：受管 home、配置文件。隔离不了的家为 null，不编假路径。 */
    paths: z.array(
      z.object({ label: z.string(), path: z.string().nullable(), note: z.string().nullable() }).strict(),
    ),
    /** 有没有需要重启才生效的待办。现在的配置全是下轮/新会话生效，老实说。 */
    restart_required: z.boolean(),
    generated_at: z.string(),
  })
  .strict();
export type EffectiveConfigView = z.infer<typeof effectiveConfigViewSchema>;

/* -------------------------------------------------------- 连接测试三档 */

export const CONNECTION_TEST_TIERS = ["local", "auth", "real_call"] as const;
export type ConnectionTestTier = (typeof CONNECTION_TEST_TIERS)[number];

export const connectionCheckSchema = z
  .object({
    id: z.string(),
    label: z.string(),
    state: z.enum(["pass", "fail", "warn", "unknown", "skipped"]),
    detail: z.string(),
    next_step: z.string().nullable(),
  })
  .strict();

export const connectionTestResultSchema = z
  .object({
    instance_id: z.string(),
    tier: z.enum(CONNECTION_TEST_TIERS),
    /** 这一档的结论。三档分开报，本地通过不许冒充能跑——verdict 只说这一档。 */
    verdict: z.enum(["pass", "fail", "warn", "blocked", "needs_confirmation"]),
    summary: z.string(),
    checks: z.array(connectionCheckSchema),
    /** 真实调用档才有：会话、收据、用量。没真跑就是 null，不许填假的。 */
    real_call: z
      .object({
        session_id: z.string(),
        turn_id: z.string(),
        budget_receipt_id: z.string(),
        model_requested: z.string().nullable(),
        reply_excerpt: z.string().nullable(),
        usage: z
          .object({
            input_tokens: z.number().nullable(),
            output_tokens: z.number().nullable(),
            total_tokens: z.number().nullable(),
          })
          .strict()
          .nullable(),
        elapsed_ms: z.number().int(),
      })
      .strict()
      .nullable(),
    /** 真实调用的事先说明（会花多少、记在哪）。needs_confirmation 时界面拿它弹窗。 */
    cost_note: z.string().nullable(),
    checked_at: z.string(),
  })
  .strict();
export type ConnectionTestResult = z.infer<typeof connectionTestResultSchema>;

export const connectionTestBodySchema = z
  .object({
    tier: z.enum(CONNECTION_TEST_TIERS),
    /** 真实调用必须显式 true。没确认服务端只回 needs_confirmation 和费用说明，绝不真跑。 */
    confirm_real_call: z.boolean().optional(),
    /** 真实调用用的模型；不给就用实例有效模型。 */
    model: z.string().min(1).max(200).optional(),
  })
  .strict();

/* ------------------------------------------------------------ 原生资产 */

export const nativeAssetEntrySchema = z
  .object({
    name: z.string(),
    kind: z.enum(["directory", "file"]),
    bytes: z.number().int().nullable(),
  })
  .strict();

export const nativeAssetsViewSchema = z
  .object({
    instance_id: z.string(),
    harness: z.string(),
    home_path: z.string().nullable(),
    isolation_note: z.string(),
    groups: z.array(
      z
        .object({
          kind: z.enum(NATIVE_ASSET_KINDS),
          label: z.string(),
          relative_paths: z.array(z.string()),
          importable: z.boolean(),
          note: z.string().nullable(),
          /** 条目名（目录类）或文件存在性。内容不读，尤其配置文件。 */
          entries: z.array(nativeAssetEntrySchema),
          /** MCP 这类「只数个数」的计数；数不出来为 null。 */
          count: z.number().int().nullable(),
          state: z.enum(["present", "empty", "unsupported", "no_home"]),
        })
        .strict(),
    ),
    rules: z
      .object({
        note: z.string(),
        files: z.array(
          z
            .object({
              name: z.string(),
              location: z.enum(["instance_home", "workspace"]),
              path: z.string(),
              exists: z.boolean(),
              bytes: z.number().int().nullable(),
            })
            .strict(),
        ),
      })
      .strict(),
  })
  .strict();
export type NativeAssetsView = z.infer<typeof nativeAssetsViewSchema>;

export const nativeImportItemSchema = z
  .object({
    /** 相对源目录的路径，如 skills/foo。确认时按它逐项选。 */
    relative_path: z.string(),
    kind: z.enum(NATIVE_ASSET_KINDS),
    label: z.string(),
    form: z.enum(["directory", "file"]),
    files: z.number().int(),
    bytes: z.number().int(),
    conflicts_with_existing: z.boolean(),
    /** 含可执行文件/脚本。插件和 skills 常有，预览必须点名。 */
    contains_executables: z.boolean(),
  })
  .strict();

export const nativeImportPlanSchema = z
  .object({
    id: z.string(),
    instance_id: z.string(),
    source_path: z.string(),
    items: z.array(nativeImportItemSchema),
    /** 明确不搬的东西和原因（凭据、配置、原生记忆、符号链接、超大文件）。 */
    skipped: z.array(z.object({ relative_path: z.string(), reason: z.string() }).strict()),
    warnings: z.array(z.string()),
    created_at: z.string(),
    expires_at: z.string(),
  })
  .strict();
export type NativeImportPlan = z.infer<typeof nativeImportPlanSchema>;

export const nativeImportPlanBodySchema = z
  .object({ source_path: z.string().min(1).max(1000) })
  .strict();

export const nativeImportConfirmBodySchema = z
  .object({
    relative_paths: z.array(z.string().min(1)).max(500),
    overwrite: z.boolean().optional(),
  })
  .strict();

export const nativeImportResultSchema = z
  .object({
    imported: z.array(z.string()),
    skipped: z.array(z.object({ relative_path: z.string(), reason: z.string() }).strict()),
    notes: z.array(z.string()),
  })
  .strict();
export type NativeImportResult = z.infer<typeof nativeImportResultSchema>;

/* ------------------------------------------------------------ 全局默认 */

export const globalDefaultsSchema = z
  .object({
    /** 新建会话预选的实例。null = 按诚实状态挑能跑的真实执行器。 */
    default_instance_id: z.string().nullable(),
    /** 受管配置历史保留版数（A4 拍板项：保守默认 30，设置里可调）。 */
    config_history_keep: z.number().int().min(1).max(200),
    /** 配置历史进不进备份。备份侧接线前这里只是声明，界面要明说。 */
    config_history_in_backup: z.boolean(),
  })
  .strict();
export type GlobalDefaults = z.infer<typeof globalDefaultsSchema>;

export const patchGlobalDefaultsBodySchema = globalDefaultsSchema
  .partial()
  .strict()
  .refine((body) => Object.keys(body).length > 0, { message: "至少提供一个字段" });

/* ------------------------------------------------------ 成员引用实例 */

export const memberInstanceBindingSchema = z
  .object({
    member_id: z.string(),
    team_id: z.string(),
    session_id: z.string().nullable(),
    instance_id: z.string().nullable(),
    /** 绑定同时绑了成员会话没有。会话是真正跑的东西，只绑成员不绑会话等于没绑。 */
    session_bound: z.boolean(),
    notes: z.array(z.string()),
  })
  .strict();
export type MemberInstanceBinding = z.infer<typeof memberInstanceBindingSchema>;

export const bindMemberInstanceBodySchema = z
  .object({ instance_id: z.string().min(1) })
  .strict();

/* -------------------------------------------------------- 原生终端兜底 */

export const terminalCommandViewSchema = z
  .object({
    instance_id: z.string(),
    harness: z.string(),
    /** 带正确 env 的命令。里面永远没有密钥——密钥只在轮次子进程里出现。 */
    command: z.string().nullable(),
    env: z.array(z.object({ name: z.string(), value: z.string() }).strict()),
    notes: z.array(z.string()),
  })
  .strict();
export type TerminalCommandView = z.infer<typeof terminalCommandViewSchema>;
