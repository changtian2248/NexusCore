import { z } from "zod";
import { loc, resolveLocalized, type LocalizedText, type SupportedLocale } from "./i18n.js";
import {
  configFieldSchema,
  evidenceGradeSchema,
  modelCatalogEntrySchema,
  type ConfigField,
} from "./contract-v2.js";

/**
 * A4 已落地的供应商 / 实例 / 凭据 / 订阅账号契约。
 *
 * `contract-v2.ts` 里的 `providerSchema` 是 A3 的草案形状，没冻结也没导出；
 * 这个文件是真正在跑的 API 形状，字段名和草案对齐，冻结时把草案收过来即可，
 * 不要反过来让运行时去迁就一份没验证过的草案。
 *
 * 一条硬规矩贯穿全文件：明文秘密只许出现在「写入」请求体里（`api_key` /
 * `secret` / `passphrase`），任何响应形状里都没有它的位置。响应里只有引用、
 * 「已设置」和末四位。谁想在响应里加一个明文字段，先想想 C5 的验收。
 */

export { configFieldSchema, evidenceGradeSchema, modelCatalogEntrySchema };
export type { ConfigField };
export type ModelCatalogEntry = z.infer<typeof modelCatalogEntrySchema>;

/* ------------------------------------------------------- 供应商与支持声明 */

export const PROVIDER_PROTOCOLS = [
  "openai_compat",
  "anthropic_compat",
  "official_subscription",
  "local",
] as const;
export type ProviderProtocol = (typeof PROVIDER_PROTOCOLS)[number];

export const PROVIDER_AUTH_TYPES = ["api_key", "oauth", "none"] as const;
export type ProviderAuthType = (typeof PROVIDER_AUTH_TYPES)[number];

/**
 * 每家到底能配什么，一处声明、机器可读（ADP-10 的解药：七家不再同一张脸）。
 *
 * `managed_config` 说清原生形态和保注释能力；`credential_channel` 说清明文
 * 在拉起子进程那一刻走哪条路；`evidence` 是 A2 探针的三档口径，没测过的
 * 不许写 probed。`blocked_reason` 非空表示这条注入路径现在会**明确拒绝**，
 * 而不是悄悄忽略 Base URL 然后跑到官方端点上——静默丢配置比报错糟得多。
 */
export interface HarnessProviderSupport {
  harness: string;
  /** multi = 原生支持多供应商；subscription = 只走官方登录；both = 官方订阅 + 官方支持的 API Key 路径。 */
  kind: "multi_provider" | "subscription" | "subscription_and_api_key" | "api_key_only";
  /** 这个 Harness 的实例允许挂的协议（official_subscription 由种子供应商代表，不在这里重复）。 */
  protocols: ProviderProtocol[];
  /** 自定义 Base URL 能不能真生效。不能的时候带 Base URL 的实例会在运行前被拒。 */
  custom_base_url: { state: "supported" | "unsupported" | "unknown"; note: LocalizedText };
  credential_channel: "env" | "restricted_file_per_run" | "official_login" | "none";
  managed_config: {
    format: "json" | "yaml" | "none";
    /** 相对实例受管 home 的文件名；none 时为 null。 */
    relative_path: string | null;
    preserves_comments: boolean;
    preserves_unknown_fields: boolean;
    note: LocalizedText;
  };
  /** 实例 home 能不能真隔离。Hermes 的依赖绑在安装 home 里（A2 实测），假装隔离是说谎。 */
  isolation: "env_home" | "install_per_home" | "data_dir" | "unsupported" | "unknown";
  evidence: "probed" | "official_docs" | "pending_real_call";
  /** 非空 = 自定义供应商注入现在明确拒绝，原因写在这，UI 直接显示。 */
  blocked_reason: LocalizedText | null;
}

export const HARNESS_PROVIDER_SUPPORT: Readonly<Record<string, HarnessProviderSupport>> = {
  "cc-haha": {
    harness: "cc-haha",
    kind: "multi_provider",
    protocols: ["anthropic_compat"],
    custom_base_url: {
      state: "supported",
      note: loc("A2 黑盒探针：ANTHROPIC_BASE_URL 指本机 mock 拿到了结构化 401，链路形状成立。OpenAI 兼容的原生形态没黑盒验过，先不放行。", "A2 black-box probe: pointing ANTHROPIC_BASE_URL at a local mock returned a structured 401, so the chain's shape holds. The native OpenAI-compatible form hasn't been black-box verified, so it isn't allowed yet."),
    },
    credential_channel: "env",
    managed_config: {
      format: "json",
      relative_path: "settings.json",
      preserves_comments: false,
      preserves_unknown_fields: true,
      note: loc("JSON 没有注释；带注释的 JSONC 会在解析时被明确拒绝，不会悄悄把注释洗掉。未知字段按深合并原样保留。", "JSON has no comments; JSONC with comments gets refused plainly at parse time rather than having its comments quietly washed away. Unknown fields survive a deep merge untouched."),
    },
    isolation: "env_home",
    evidence: "probed",
    blocked_reason: null,
  },
  "claude-code": {
    harness: "claude-code",
    kind: "subscription_and_api_key",
    protocols: ["anthropic_compat"],
    custom_base_url: {
      state: "supported",
      note: loc("官方支持的 API Key / 网关路径（ANTHROPIC_BASE_URL），A2 探针用本机 mock 验过形状。这不是给订阅造第三方供应商：订阅仍然只走官方登录，API Key 是另一条官方路径。", "The officially supported API key / gateway path (ANTHROPIC_BASE_URL), shape-verified by the A2 probe against a local mock. This doesn't invent a third-party provider for the subscription: the subscription still signs in officially, and the API key is a separate official path."),
    },
    credential_channel: "env",
    managed_config: {
      format: "json",
      relative_path: "settings.json",
      preserves_comments: false,
      preserves_unknown_fields: true,
      note: loc("CLAUDE_CONFIG_DIR 下的 settings.json。JSON 无注释，JSONC 明确拒绝；未知字段保留。settings 是否被当前版本完整采纳待真实调用确认，供应商本身走 env，不依赖它。", "settings.json under CLAUDE_CONFIG_DIR. JSON has no comments and JSONC is refused plainly; unknown fields stay. Whether the current version fully adopts these settings needs a real call to confirm, and the provider itself travels by env, so it doesn't depend on them."),
    },
    isolation: "env_home",
    evidence: "probed",
    blocked_reason: null,
  },
  mcode: {
    harness: "mcode",
    kind: "multi_provider",
    protocols: ["openai_compat", "anthropic_compat"],
    custom_base_url: {
      state: "supported",
      note: loc("真二进制自己写出的形状：MiniMax 端点走官方 minimax_api，别的走 custom_provider.<slug>.options.baseURL。A4 的 provider.<slug> 是猜的、真 mcode 不认，第六阶段已纠正并真跑通 MiniMax 链路。只有自定义供应商还不够，exec 要求数据目录先有 MiniMax 登录或官方 API Key。", "The shape the real binary writes itself: MiniMax endpoints use the official minimax_api, everything else uses custom_provider.<slug>.options.baseURL. A4 guessed provider.<slug>, which real mcode does not recognize; stage six corrected it and ran the MiniMax chain for real. A custom provider alone is not enough — exec wants a MiniMax sign-in or official API key in the data directory first."),
    },
    credential_channel: "restricted_file_per_run",
    managed_config: {
      format: "yaml",
      relative_path: "config.yaml",
      preserves_comments: true,
      preserves_unknown_fields: true,
      note: loc("行级拼接：只替换 NexusCore 管的那几个块和 defaultModel，文件其余部分逐字保留，所以注释和未知字段都在。流式映射和锚点这种形态会明确拒绝，不猜。", "Line-level splicing: only the blocks NexusCore manages and defaultModel get replaced, and the rest of the file stays character for character, comments and unknown fields included. Flow mappings and anchors get refused plainly rather than guessed at."),
    },
    isolation: "data_dir",
    evidence: "probed",
    blocked_reason: null,
  },
  codex: {
    harness: "codex",
    kind: "subscription_and_api_key",
    protocols: ["openai_compat"],
    custom_base_url: {
      state: "unknown",
      note: loc("A2 实测 OPENAI_BASE_URL 不被 app-server 吃；自定义端点要走 config.toml 里的 model_providers，写法待真实调用验证。带 Base URL 的实例现在会被拒，不会悄悄跑到官方端点。", "A2 measured that the app-server doesn't take OPENAI_BASE_URL; custom endpoints have to go through model_providers in config.toml, and that syntax needs a real call to verify. Instances with a Base URL get refused for now rather than quietly running against the official endpoint."),
    },
    credential_channel: "env",
    managed_config: {
      format: "none",
      relative_path: null,
      preserves_comments: false,
      preserves_unknown_fields: false,
      note: loc("config.toml 的受管写入还没做（TOML 保注释要真解析器，见 A4 报告）。官方端点的 API Key 走 CODEX_API_KEY env，不需要配置文件。", "Managed writes to config.toml aren't built yet (keeping TOML comments needs a real parser; see the A4 report). The official endpoint's API key travels as CODEX_API_KEY in env, so no configuration file is needed."),
    },
    isolation: "env_home",
    evidence: "probed",
    blocked_reason: null,
  },
  dsh: {
    harness: "dsh",
    kind: "api_key_only",
    protocols: ["openai_compat", "anthropic_compat", "local"],
    custom_base_url: {
      state: "supported",
      note: loc("每轮现生成 Cordis patch：llm-pi-ai 的命名供应商（apiKeyEnv 只写变量名）加 agent-default-model 钉路由，2026-12-21 真二进制真调用验过。没填 Base URL 就走 DeepSeek 官方路由和 DEEPSEEK_API_KEY。", "A Cordis patch generated fresh each turn: a named llm-pi-ai provider (apiKeyEnv holds only the variable name) plus agent-default-model pinning the route, verified with a real call on 2026-12-21. Without a Base URL it uses DeepSeek own route and DEEPSEEK_API_KEY."),
    },
    credential_channel: "env",
    managed_config: {
      format: "none",
      relative_path: null,
      preserves_comments: false,
      preserves_unknown_fields: false,
      note: loc("没有持久受管配置：patch 是每轮的受限临时文件，轮末删掉，不动槽位 profile 的 cordis.patch.yml，所以也没有漂移可检。", "No persistent managed configuration: the patch is a restricted per-turn file deleted at turn end, and the slot profile cordis.patch.yml is never touched, so there is no drift to check."),
    },
    isolation: "env_home",
    evidence: "probed",
    blocked_reason: null,
  },
  hermes: {
    harness: "hermes",
    kind: "multi_provider",
    protocols: ["openai_compat", "anthropic_compat", "local"],
    custom_base_url: {
      state: "supported",
      note: loc("config.yaml 的 providers.<id> 加 key_env，官方示例里的正路，2026-12-21 真调用验过：密钥只在子进程环境里，不进 argv 也不进文件。Anthropic 协议要 Hermes 自己装好 anthropic 包，缺着会当场 ImportError。", "providers.<id> in config.yaml plus key_env, the official example route, verified with a real call on 2026-12-21: the key lives only in the child environment, never in argv or a file. The Anthropic protocol needs Hermes to have its anthropic package; missing it means an ImportError on the spot."),
    },
    credential_channel: "env",
    managed_config: {
      format: "yaml",
      relative_path: "config.yaml",
      preserves_comments: true,
      preserves_unknown_fields: true,
      note: loc("行级拼接 providers.<id>、model 和 memory 三段，其余逐字保留。memory 段归 NexusCore 管且关着，不然每轮记忆接管会和漂移检测打架。", "Line-level splicing of providers.<id>, model, and memory, with everything else kept character for character. The memory section belongs to NexusCore and stays off, or each turn memory takeover would fight the drift check."),
    },
    // 配置/会话隔离，依赖共享安装目录。枚举里没有这一档，
    // install_per_home 是最接近的实话，细节在隔离说明里。
    isolation: "install_per_home",
    evidence: "probed",
    blocked_reason: null,
  },
  antigravity: {
    harness: "antigravity",
    kind: "subscription",
    protocols: [],
    custom_base_url: {
      state: "unsupported",
      note: loc("A2 实测 GEMINI_API_KEY / GOOGLE_API_KEY 它都不吃，只认 Google 账号 OAuth。没有 API Key 路径，也不给它造。", "A2 measured that it takes neither GEMINI_API_KEY nor GOOGLE_API_KEY — Google account OAuth only. There's no API key path, and none gets invented for it."),
    },
    credential_channel: "official_login",
    managed_config: {
      format: "none",
      relative_path: null,
      preserves_comments: false,
      preserves_unknown_fields: false,
      note: loc("配置面是官方登录和模型目录，不是 Base URL。", "The configuration surface is the official sign-in and the model catalog, not a Base URL."),
    },
    // Linux 实测认 HOME；Windows 的 USERPROFILE 没真机验过。
    isolation: "env_home",
    evidence: "probed",
    blocked_reason: null,
  },
};

/** 官方订阅种子供应商的稳定 ID。订阅家在模型里就是这个特殊供应商。 */
export function officialSubscriptionProviderId(harness: string): string {
  return `official:${harness}`;
}

/* ------------------------------------------------------------ 秘密字段声明 */

/**
 * 哪些字段算秘密，契约机器可读声明（A4 定，备份 C18 直接用）。
 *
 * 备份的密码闸必须靠这份声明判断「包里实际有没有 Key」，不再信用户选没选
 * 某个类别。`path` 是点号路径，`*` 通配一段；`backup` 说清这条在备份里
 * 怎么处理：oauth 刷新令牌一律不进包（C18），API Key 只许进带密码的包，
 * 口令本身哪都不许去。
 */
export interface SecretFieldDeclaration {
  /** 这条声明管的载体。 */
  scope:
    | "provider"
    | "credential"
    | "instance"
    | "managed_config"
    | "native_config"
    | "vault"
    | "auth_import";
  path: string;
  secret: true;
  kind: "api_key" | "oauth_refresh" | "oauth_access" | "passphrase" | "derived_key" | "cookie";
  backup: "exclude_always" | "password_gated";
  note: LocalizedText;
}

export const SECRET_FIELD_DECLARATIONS: readonly SecretFieldDeclaration[] = [
  {
    scope: "provider",
    path: "api_key",
    secret: true,
    kind: "api_key",
    backup: "password_gated",
    note: loc("只出现在创建/替换的请求体里。供应商表里只有 credential_ref，响应形状里没有这个字段。", "It appears only in create/replace request bodies. The provider table holds a credential_ref, and the response shape has no such field."),
  },
  {
    scope: "provider",
    path: "request_overrides.proxy_credential_ref",
    secret: true,
    kind: "api_key",
    backup: "password_gated",
    note: loc("代理认证凭据（username:password）只在凭据库里，数据库只存引用和脱敏后的代理 URL；启动子进程那一刻才按需注入 env。", "Proxy authentication credentials (username:password) live only in the credential vault; SQLite keeps only the reference and the stripped proxy URL, injected into env only when spawning the child process."),
  },
  {
    scope: "credential",
    path: "secret",
    secret: true,
    kind: "api_key",
    backup: "password_gated",
    note: loc("凭据库里的明文。SQLite 只存引用、后端名、末四位和版本。", "The plaintext inside the credential vault. SQLite stores only the reference, backend name, last four, and version."),
  },
  {
    scope: "credential",
    path: "last4",
    secret: true,
    kind: "api_key",
    backup: "password_gated",
    note: loc("末四位也是秘密的一部分，只是为了让用户认出是哪把钥匙才显示。无密码备份不该带它。", "The last four are part of the secret too, shown only so you can recognize which key it is. A backup without a password shouldn't carry them."),
  },
  {
    scope: "vault",
    path: "passphrase",
    secret: true,
    kind: "passphrase",
    backup: "exclude_always",
    note: loc("本地加密库的口令，只在内存里，任何地方都不落盘。", "The local encrypted vault's passphrase, in memory only and never written anywhere."),
  },
  {
    scope: "vault",
    path: "derived_key",
    secret: true,
    kind: "derived_key",
    backup: "exclude_always",
    note: loc("scrypt 派生出的主密钥，锁定即清零。", "The scrypt-derived master key, zeroed on lock."),
  },
  {
    scope: "managed_config",
    path: "provider.*.options.apiKey",
    secret: true,
    kind: "api_key",
    backup: "password_gated",
    note: loc("mcode 原生形态要求 Key 在 config.yaml 里。受管文件平时没有它，只在轮次运行期间以 0600 物化、轮次结束 scrub；配置历史里永远是遮盖版。", "mcode's native form wants the key in config.yaml. The managed file doesn't carry it normally; it materializes at 0600 only while a turn runs and gets scrubbed when the turn ends, and configuration history always holds the masked version."),
  },
  {
    scope: "managed_config",
    path: "env.ANTHROPIC_API_KEY",
    secret: true,
    kind: "api_key",
    backup: "password_gated",
    note: loc("NexusCore 自己从不往 settings.json 写密钥（走子进程 env），但用户可能手写进去，扫描时按秘密处理。", "NexusCore never writes keys into settings.json itself (they travel in the child process env), but you might have written one in by hand, so scans treat it as a secret."),
  },
  {
    scope: "managed_config",
    path: "env.ANTHROPIC_AUTH_TOKEN",
    secret: true,
    kind: "api_key",
    backup: "password_gated",
    note: loc("同上。", "Same as above."),
  },
  {
    scope: "native_config",
    path: "auth.json",
    secret: true,
    kind: "oauth_refresh",
    backup: "exclude_always",
    note: loc("Codex / mcode 的官方认证文件，含刷新令牌。导入时只搬文件不读内容，备份一律不带，换机重新登录。", "Codex / mcode official authentication files, refresh tokens included. Importing moves the file without reading it, backups never carry it, and a new machine means signing in again."),
  },
  {
    scope: "native_config",
    path: ".credentials.json",
    secret: true,
    kind: "oauth_refresh",
    backup: "exclude_always",
    note: loc("Claude Code 的官方凭据文件。", "Claude Code's official credential file."),
  },
  {
    scope: "native_config",
    path: "grok-oauth.json",
    secret: true,
    kind: "oauth_refresh",
    backup: "exclude_always",
    note: loc("cc-haha 的 Grok OAuth 文件。NexusCore 只引用路径，从不读值。", "cc-haha's Grok OAuth file. NexusCore references the path and never reads the value."),
  },
  {
    scope: "auth_import",
    path: "files.*.content",
    secret: true,
    kind: "oauth_refresh",
    backup: "exclude_always",
    note: loc("导入预览只列文件名、大小和种类，内容不进 API、不进日志。", "The import preview lists names, sizes, and kinds only; contents enter neither the API nor the logs."),
  },
];

/**
 * 判断一个点号路径是不是已声明的秘密。备份侧拿它扫包内条目；
 * 它只认声明表，所以声明表漏了的字段它也抓不到——新加秘密字段时
 * 必须同时往表里加一行，这条写在测试里钉着。
 */
export function isDeclaredSecretField(scope: SecretFieldDeclaration["scope"], path: string): boolean {
  const parts = path.split(".");
  return SECRET_FIELD_DECLARATIONS.some((decl) => {
    if (decl.scope !== scope) return false;
    const want = decl.path.split(".");
    if (want.length !== parts.length) return false;
    return want.every((segment, i) => segment === "*" || segment === parts[i]);
  });
}

/**
 * 供应商配置 schema（契约 v2 的 ConfigField 形状）。设置界面（A5）按它
 * 驱动通用表单，保存预览靠 `applies` 说清生效时机，秘密字段靠 `secret`
 * 遮盖。三处共用一份，免得表单、预览、备份各写一套字段表再慢慢对不上。
 */
/** 声明形态：label/description 是双版文案，线上形状（ConfigField）由 `providerConfigFields` 解析。 */
export type LocalizedConfigField = Omit<ConfigField, "label" | "description"> & {
  label: LocalizedText;
  description: LocalizedText | null;
};

export const PROVIDER_CONFIG_FIELDS: readonly LocalizedConfigField[] = [
  { key: "name", label: loc("名字", "Name"), type: "string", secret: false, required: true, default: null, applies: "next_run", description: null },
  { key: "protocol", label: loc("协议", "Protocol"), type: "enum", enum_values: [...PROVIDER_PROTOCOLS], secret: false, required: true, default: null, applies: "new_session", description: loc("改协议等于换一家服务，已有原生会话的对话不该接着聊。", "Changing the protocol means changing services; conversations with an existing native session shouldn't continue.") },
  { key: "base_url", label: loc("Base URL", "Base URL"), type: "url", secret: false, required: false, default: null, applies: "next_run", description: loc("下一轮生效。已有原生会话仍能续，但上游换了，上下文缓存之类的东西别指望还在。", "Takes effect next turn. Existing native sessions can still resume, but the upstream changed, so don't count on context caches surviving.") },
  { key: "auth_type", label: loc("认证类型", "Authentication type"), type: "enum", enum_values: [...PROVIDER_AUTH_TYPES], secret: false, required: true, default: "api_key", applies: "next_run", description: null },
  { key: "api_key", label: loc("API Key", "API Key"), type: "secret_ref", secret: true, required: false, default: null, applies: "next_run", description: loc("只写不读。界面上只能看到已设置和末四位。", "Write-only. The interface shows only that it's set, plus the last four.") },
  { key: "default_model", label: loc("默认模型", "Default model"), type: "string", secret: false, required: false, default: null, applies: "next_run", description: null },
  { key: "request_overrides.timeout_ms", label: loc("请求超时", "Request timeout"), type: "number", secret: false, required: false, default: null, applies: "next_run", description: null },
  { key: "request_overrides.retries", label: loc("重试次数", "Retry count"), type: "number", secret: false, required: false, default: null, applies: "next_run", description: null },
  { key: "request_overrides.proxy", label: loc("代理", "Proxy"), type: "url", secret: false, required: false, default: null, applies: "next_run", description: loc("只给这个供应商或实例的子进程，不再七家全看见服务端的代理。若带用户名密码，保存时会自动剥离进凭据库，只在启动子进程时按需注入 env。", "Only this provider's or instance's child processes get it; the seven executors no longer all see the server's proxy. Userinfo in the URL is stripped into the credential vault on save and injected into env only when spawning.") },
  { key: "request_overrides.proxy_credential_ref", label: loc("代理认证凭据", "Proxy auth credential"), type: "secret_ref", secret: true, required: false, default: null, applies: "next_run", description: loc("只写不读。格式为 username:password，或直接从环境变量导入完整代理 URL；不落明文、不进日志和 argv。", "Write-only. Format username:password, or import a full proxy URL from the environment; never stored in plaintext, logs, or argv.") },
];


/* -------------------------------------------------- 线上形状（文案已解析） */

/** 声明出门前的形状：文案按请求语言定下来，界面和 CLI 拿到的永远是字符串。 */
export type HarnessProviderSupportView = Omit<HarnessProviderSupport, "custom_base_url" | "managed_config" | "blocked_reason"> & {
  custom_base_url: { state: HarnessProviderSupport["custom_base_url"]["state"]; note: string };
  managed_config: Omit<HarnessProviderSupport["managed_config"], "note"> & { note: string };
  blocked_reason: string | null;
};

export function providerSupportView(support: HarnessProviderSupport, locale: SupportedLocale): HarnessProviderSupportView {
  return {
    ...support,
    custom_base_url: { ...support.custom_base_url, note: resolveLocalized(support.custom_base_url.note, locale) },
    managed_config: { ...support.managed_config, note: resolveLocalized(support.managed_config.note, locale) },
    blocked_reason: resolveLocalized(support.blocked_reason, locale),
  };
}

export function providerConfigFields(locale: SupportedLocale): ConfigField[] {
  return PROVIDER_CONFIG_FIELDS.map((field) => ({
    ...field,
    label: resolveLocalized(field.label, locale),
    description: resolveLocalized(field.description, locale),
  }));
}

export function secretFieldDeclarations(locale: SupportedLocale): (Omit<SecretFieldDeclaration, "note"> & { note: string })[] {
  return SECRET_FIELD_DECLARATIONS.map((decl) => ({ ...decl, note: resolveLocalized(decl.note, locale) }));
}

/* ------------------------------------------------------------------ 凭据 */

export const CREDENTIAL_BACKENDS = [
  "linux_secret_service",
  "windows_dpapi",
  "passphrase_vault",
] as const;
export type CredentialBackendId = (typeof CREDENTIAL_BACKENDS)[number];

export const credentialBackendInfoSchema = z
  .object({
    id: z.enum(CREDENTIAL_BACKENDS),
    label: z.string(),
    available: z.boolean(),
    /** 这台机器上它真验过没有。Windows 路径在本机 Ubuntu 上测不了，就老实写未验证。 */
    verified_here: z.boolean(),
    /** 强度说明，用户看得懂的话。退路不许装成系统凭据库。 */
    strength: z.string(),
    unavailable_reason: z.string().nullable(),
  })
  .strict();
export type CredentialBackendInfo = z.infer<typeof credentialBackendInfoSchema>;

export const vaultStateSchema = z
  .object({
    backend: credentialBackendInfoSchema,
    /** not_needed = 系统凭据库在管，没有口令这回事。 */
    passphrase_state: z.enum(["not_needed", "uninitialized", "locked", "unlocked"]),
    /** 其它后端的状态也一并报，设置页能解释「为什么在用退路」。 */
    alternatives: z.array(credentialBackendInfoSchema),
  })
  .strict();
export type VaultState = z.infer<typeof vaultStateSchema>;

export const credentialStatusSchema = z
  .object({
    ref: z.string(),
    set: z.boolean(),
    last4: z.string().nullable(),
    backend: z.enum(CREDENTIAL_BACKENDS),
    /** 每次替换 +1。轮换传播和「哪些会话下次才生效」靠它对账。 */
    version: z.number().int(),
    updated_at: z.string().nullable(),
  })
  .strict();
export type CredentialStatus = z.infer<typeof credentialStatusSchema>;

/* ---------------------------------------------------------------- 供应商 */

export const requestOverridesSchema = z
  .object({
    timeout_ms: z.number().int().positive().nullable(),
    retries: z.number().int().min(0).max(10).nullable(),
    proxy: z.string().nullable(),
    /** 代理认证凭据引用（明文 username:password 只在凭据库，绝不进库/日志/argv）。 */
    proxy_credential_ref: z.string().nullable().optional(),
  })
  .strict();

export const providerViewSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    protocol: z.enum(PROVIDER_PROTOCOLS),
    base_url: z.string().nullable(),
    auth_type: z.enum(PROVIDER_AUTH_TYPES),
    /** 凭据引用，不是明文。 */
    credential_ref: z.string().nullable(),
    credential: credentialStatusSchema.nullable(),
    /** 代理认证凭据状态（只有引用/已设置/末四位，绝无明文）。 */
    proxy_credential: credentialStatusSchema.nullable().optional(),
    models: z.array(modelCatalogEntrySchema),
    /** 目录拉取时间；手填/包内为 null。 */
    models_fetched_at: z.string().nullable(),
    default_model: z.string().nullable(),
    /** 空数组 = 不限（仍要过每家的协议支持声明）。 */
    harness_scope: z.array(z.string()),
    request_overrides: requestOverridesSchema,
    /** 官方订阅种子：不可删、不可改 Base URL，配置面是登录和模型目录。 */
    official: z.boolean(),
    official_harness: z.string().nullable(),
    /** 现在有几个实例引用它。删之前 UI 先看这个。 */
    instance_count: z.number().int(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();
export type ProviderView = z.infer<typeof providerViewSchema>;

const modelInputSchema = modelCatalogEntrySchema;

export const createProviderBodySchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    protocol: z.enum(["openai_compat", "anthropic_compat", "local"]),
    base_url: z.string().trim().min(1).max(500).nullable().optional(),
    auth_type: z.enum(["api_key", "none"]).optional(),
    /** 只写字段。服务端立刻送进凭据库，响应里不会再出现。 */
    api_key: z.string().min(1).max(2000).optional(),
    models: z.array(modelInputSchema).max(500).optional(),
    default_model: z.string().trim().min(1).max(200).nullable().optional(),
    harness_scope: z.array(z.string().min(1)).max(20).optional(),
    request_overrides: requestOverridesSchema.partial().optional(),
  })
  .strict();
export type CreateProviderBody = z.infer<typeof createProviderBodySchema>;

/** cc-haha 已有供应商导入（A13）。路径默认 ~/.claude/cc-haha/providers.json。 */
export const ccHahaImportPreviewBodySchema = z.object({ path: z.string().trim().min(1).max(1000).optional() }).strict();
export const ccHahaImportBodySchema = z
  .object({
    path: z.string().trim().min(1).max(1000).optional(),
    /** 预览里的 source_id，逐项点名；不给就是全部可导入的。 */
    source_ids: z.array(z.string().min(1)).max(100).optional(),
    /** Key 一起进凭据库（服务端自己读文件，值不经过 API）。默认 true。 */
    include_keys: z.boolean().optional(),
  })
  .strict();
export type CcHahaImportBody = z.infer<typeof ccHahaImportBodySchema>;

/**
 * 导入预览和结果也进契约。A13 先落了服务端和 CLI，桌面界面要接
 * 同一条路就不能靠猜形状——Key 只报 has_key，值永远不进 API。
 */
export const ccHahaProviderCandidateSchema = z
  .object({
    source_id: z.string(),
    name: z.string(),
    protocol: z.enum(["anthropic_compat", "openai_compat", "local"]).nullable(),
    protocol_raw: z.string().nullable(),
    base_url: z.string().nullable(),
    models: z.array(z.string()),
    default_model: z.string().nullable(),
    has_key: z.boolean(),
    active: z.boolean(),
    importable: z.boolean(),
    notes: z.array(z.string()),
  })
  .strict();
export type CcHahaProviderCandidate = z.infer<typeof ccHahaProviderCandidateSchema>;
export const ccHahaImportPreviewSchema = z
  .object({
    path: z.string(),
    found: z.boolean(),
    candidates: z.array(ccHahaProviderCandidateSchema),
    notes: z.array(z.string()),
  })
  .strict();
export type CcHahaImportPreview = z.infer<typeof ccHahaImportPreviewSchema>;
export const ccHahaImportResultSchema = z
  .object({
    imported: z.array(providerViewSchema),
    skipped: z.array(z.object({ source_id: z.string(), name: z.string(), reason: z.string() }).strict()),
    notes: z.array(z.string()),
  })
  .strict();
export type CcHahaImportResult = z.infer<typeof ccHahaImportResultSchema>;

export const patchProviderBodySchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    protocol: z.enum(["openai_compat", "anthropic_compat", "local"]).optional(),
    base_url: z.string().trim().min(1).max(500).nullable().optional(),
    auth_type: z.enum(["api_key", "none"]).optional(),
    models: z.array(modelInputSchema).max(500).optional(),
    models_fetched_at: z.string().nullable().optional(),
    default_model: z.string().trim().min(1).max(200).nullable().optional(),
    harness_scope: z.array(z.string().min(1)).max(20).optional(),
    request_overrides: requestOverridesSchema.partial().optional(),
    /**
     * 默认 true：改完立刻把引用它的实例的受管配置重新生成，整笔变更要么
     * 全成要么回滚。关掉就只改数据库，配置等用户自己去应用——UI 必须把
     * 「还没生效」说出来，所以响应里带 pending 列表。
     */
    apply_managed_config: z.boolean().optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, { message: "至少提供一个字段" });
export type PatchProviderBody = z.infer<typeof patchProviderBodySchema>;

/** 一次变更会碰到谁。保存前预览和保存后报告共用这个形状。 */
export const changeImpactSchema = z
  .object({
    instances: z.array(
      z.object({ id: z.string(), name: z.string(), harness: z.string(), enabled: z.boolean() }).strict(),
    ),
    sessions: z.array(
      z
        .object({
          id: z.string(),
          title: z.string(),
          instance_id: z.string(),
          status: z.string(),
          has_native_session: z.boolean(),
          applies: z.enum(["next_run", "new_session", "restart"]),
        })
        .strict(),
    ),
    teams: z.array(z.object({ id: z.string(), name: z.string(), status: z.string() }).strict()),
    missions: z.array(z.object({ id: z.string(), title: z.string(), status: z.string() }).strict()),
    /** 还没跑的团队任务/尝试。改配置对它们是「下次运行生效」，用户得知道有几个。 */
    queued_tasks: z.array(
      z.object({ id: z.string(), team_id: z.string(), title: z.string(), status: z.string() }).strict(),
    ),
    running_turns: z.number().int(),
    /** 生效时机的人话说明，逐条。 */
    notes: z.array(z.string()),
  })
  .strict();
export type ChangeImpact = z.infer<typeof changeImpactSchema>;

/* ------------------------------------------------------------------ 实例 */

export const instanceHomeSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("managed") }).strict(),
  z.object({ mode: z.literal("shared_with"), instance_id: z.string().min(1) }).strict(),
  /** 引用用户已有的原生目录。必须显式选，后果在 UI 上持续标注。 */
  z.object({ mode: z.literal("external"), path: z.string().min(1) }).strict(),
]);
export type InstanceHome = z.infer<typeof instanceHomeSchema>;

/**
 * 实例声明的环境变量。明文存数据库，所以秘密样子的键名一律拒绝——
 * Key 有它该去的地方，不许从这个口子绕回明文。
 */
export const declaredEnvSchema = z.record(
  z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "环境变量名不合法"),
  z.string().max(4000),
);

export const executorInstanceViewSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    harness: z.string(),
    slot: z.string().nullable(),
    provider_id: z.string(),
    /** 实例自己的凭据覆盖；null = 用供应商的那把。 */
    credential_ref: z.string().nullable(),
    credential: credentialStatusSchema.nullable(),
    /** 实例专属代理认证凭据状态（只有引用/已设置/末四位，绝无明文）。 */
    proxy_credential: credentialStatusSchema.nullable().optional(),
    profile: z.string().nullable(),
    defaults: z
      .object({
        model: z.string().nullable(),
        effort: z.string().nullable(),
        permission_preset: z.string().nullable(),
      })
      .strict(),
    quota_pool_id: z.string().nullable(),
    subscription_account_id: z.string().nullable(),
    enabled: z.boolean(),
    home: instanceHomeSchema,
    /** 解析后的受管 home 绝对路径；这家隔离不了时为 null，不编一个假路径。 */
    home_path: z.string().nullable(),
    declared_env: declaredEnvSchema,
    request_overrides: requestOverridesSchema,
    origin: z.enum(["user", "legacy_synthesized"]),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();
export type ExecutorInstanceView = z.infer<typeof executorInstanceViewSchema>;

export const createInstanceBodySchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    harness: z.string().min(1),
    slot: z.string().min(1).nullable().optional(),
    provider_id: z.string().min(1),
    profile: z.string().min(1).nullable().optional(),
    defaults: z
      .object({
        model: z.string().min(1).nullable().optional(),
        effort: z.string().min(1).nullable().optional(),
        permission_preset: z.string().min(1).nullable().optional(),
      })
      .strict()
      .optional(),
    quota_pool_id: z.string().min(1).nullable().optional(),
    subscription_account_id: z.string().min(1).nullable().optional(),
    enabled: z.boolean().optional(),
    home: instanceHomeSchema.optional(),
    declared_env: declaredEnvSchema.optional(),
    request_overrides: requestOverridesSchema.partial().optional(),
    /** 实例专属 Key（只写）。不给就用供应商的那把。 */
    api_key: z.string().min(1).max(2000).optional(),
  })
  .strict();
export type CreateInstanceBody = z.infer<typeof createInstanceBodySchema>;

export const patchInstanceBodySchema = createInstanceBodySchema
  .omit({ harness: true, api_key: true })
  .partial()
  .extend({ apply_managed_config: z.boolean().optional() })
  .strict()
  .refine((body) => Object.keys(body).length > 0, { message: "至少提供一个字段" });
export type PatchInstanceBody = z.infer<typeof patchInstanceBodySchema>;

export const cloneInstanceBodySchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    /** 克隆时可以换供应商，原实例和它的账本不受影响（新 ID、新 home）。 */
    provider_id: z.string().min(1).optional(),
  })
  .strict();

/* ------------------------------------------------------ 订阅账号与额度池 */

export const QUOTA_WINDOW_KINDS = ["five_hours", "day", "week", "month", "custom"] as const;
export const QUOTA_UNITS = ["tokens", "requests", "percent", "usd", "credits"] as const;
/** 数字哪来的。官方接口读到的、手填的、根本不知道的，UI 上是三种话。 */
export const QUOTA_SOURCES = ["official", "user_entered", "unknown"] as const;

export const subscriptionQuotaWindowSchema = z
  .object({
    kind: z.enum(QUOTA_WINDOW_KINDS),
    /** custom 时的窗口长度（分钟），其余 null。 */
    custom_minutes: z.number().int().positive().nullable(),
    unit: z.enum(QUOTA_UNITS),
    /** 窗口总量。不知道就 null，不编数字。 */
    limit: z.number().nonnegative().nullable(),
    /**
     * 官方/手填的「已用」观测值和观测时间。这是数据供给，不是账本：
     * B2 的全局账本拿它做校准和保留区，A4 不在这里记每一笔消耗。
     */
    observed_used: z.number().nonnegative().nullable(),
    observed_at: z.string().nullable(),
    resets_at: z.string().nullable(),
    source: z.enum(QUOTA_SOURCES),
    note: z.string().nullable(),
  })
  .strict();
export type SubscriptionQuotaWindow = z.infer<typeof subscriptionQuotaWindowSchema>;

export const subscriptionAccountViewSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    harness: z.string(),
    /** 归属的官方订阅供应商。 */
    provider_id: z.string(),
    /** 用户自己给的账号标识（如邮箱前缀）。NexusCore 不从认证文件里挖这个。 */
    account_hint: z.string().nullable(),
    plan: z.string().nullable(),
    quota_pool_id: z.string().nullable(),
    windows: z.array(subscriptionQuotaWindowSchema),
    instance_ids: z.array(z.string()),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();
export type SubscriptionAccountView = z.infer<typeof subscriptionAccountViewSchema>;

export const createSubscriptionAccountBodySchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    harness: z.string().min(1),
    account_hint: z.string().max(200).nullable().optional(),
    plan: z.string().max(120).nullable().optional(),
    quota_pool_id: z.string().min(1).nullable().optional(),
    windows: z.array(subscriptionQuotaWindowSchema).max(10).optional(),
  })
  .strict();

export const patchSubscriptionAccountBodySchema = createSubscriptionAccountBodySchema
  .omit({ harness: true })
  .partial()
  .strict()
  .refine((body) => Object.keys(body).length > 0, { message: "至少提供一个字段" });

export const quotaPoolViewSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    note: z.string().nullable(),
    account_ids: z.array(z.string()),
    instance_ids: z.array(z.string()),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();
export type QuotaPoolView = z.infer<typeof quotaPoolViewSchema>;

export const createQuotaPoolBodySchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    note: z.string().max(500).nullable().optional(),
  })
  .strict();

/**
 * 给预算账本（B2/B3）的数据供给。边界说清：
 *
 * - A4 负责对象和供给：池里有哪些账号、哪些实例在花这个池、每个窗口的
 *   总量/重置时间/来源/观测值有多新。
 * - B2/B3 负责语义：每一笔消耗怎么记、预留怎么算、池子之间怎么连成链、
 *   观测值和本地台账对不上时信谁。
 *
 * `instance_ids` 是并集：直接挂池的实例，加上挂了池内账号的实例。
 * 账本按这个并集归集消耗，不用再自己拼两条关系。
 */
export const quotaPoolSupplySchema = z
  .object({
    pool: quotaPoolViewSchema,
    accounts: z.array(subscriptionAccountViewSchema),
    instance_ids: z.array(z.string()),
    windows: z.array(
      z
        .object({
          account_id: z.string(),
          harness: z.string(),
          window: subscriptionQuotaWindowSchema,
          /** 观测值距今多少秒；没观测过为 null。账本据此决定这数字还值不值得信。 */
          observed_age_seconds: z.number().int().nullable(),
        })
        .strict(),
    ),
    generated_at: z.string(),
  })
  .strict();
export type QuotaPoolSupply = z.infer<typeof quotaPoolSupplySchema>;

/* ------------------------------------------------------------ 受管配置 */

export const DRIFT_STATES = ["none", "external_change", "missing", "never_applied"] as const;
export const DRIFT_RESOLUTIONS = ["accept_external", "restore_managed", "manual_merge"] as const;
export type DriftResolution = (typeof DRIFT_RESOLUTIONS)[number];

export const managedConfigFilePlanSchema = z
  .object({
    relative_path: z.string(),
    format: z.enum(["json", "yaml"]),
    drift: z.enum(DRIFT_STATES),
    baseline_hash: z.string().nullable(),
    current_hash: z.string().nullable(),
    /** 统一 diff，秘密字段已遮盖。没变化时为空串。 */
    diff: z.string(),
    changed: z.boolean(),
    preserves_comments: z.boolean(),
    preserves_unknown_fields: z.boolean(),
    /** 这一份配置做不到的事，明说（比如 JSON 保不了注释）。 */
    limitations: z.array(z.string()),
  })
  .strict();

export const managedConfigPlanViewSchema = z
  .object({
    instance_id: z.string(),
    harness: z.string(),
    /** 这家有没有受管配置文件。没有就说清为什么，供应商靠 env 生效。 */
    state: z.enum(["ready", "no_managed_config", "blocked"]),
    reason: z.string().nullable(),
    files: z.array(managedConfigFilePlanSchema),
    impact: changeImpactSchema,
    /** 有漂移时必须三选一，服务端不会替用户选。 */
    drift_choices: z.array(
      z.object({ id: z.enum(DRIFT_RESOLUTIONS), label: z.string(), consequence: z.string() }).strict(),
    ),
  })
  .strict();
export type ManagedConfigPlanView = z.infer<typeof managedConfigPlanViewSchema>;

export const applyManagedConfigBodySchema = z
  .object({
    drift_resolution: z.enum(DRIFT_RESOLUTIONS).optional(),
    confirm: z.boolean().optional(),
    /** manual_merge 时用户合并好的内容，按相对路径给。服务端校验后再写。 */
    merged_files: z
      .array(z.object({ relative_path: z.string().min(1), content: z.string().max(500_000) }).strict())
      .max(10)
      .optional(),
  })
  .strict();

export const managedConfigVersionSchema = z
  .object({
    id: z.string(),
    instance_id: z.string(),
    version: z.number().int(),
    reason: z.string(),
    files: z.array(
      z.object({ relative_path: z.string(), hash: z.string(), bytes: z.number().int() }).strict(),
    ),
    /** 历史里有没有遮盖过的秘密字段。有的话回滚后密钥要重新注入（本来也会）。 */
    contains_redactions: z.boolean(),
    created_at: z.string(),
  })
  .strict();

/* -------------------------------------------------------------- 凭据请求 */

export const putCredentialBodySchema = z
  .object({ secret: z.string().min(1).max(2000) })
  .strict();

export const vaultPassphraseBodySchema = z
  .object({ passphrase: z.string().min(1).max(500) })
  .strict();

/** 轮换/清除之后谁受影响、什么时候生效。 */
export const credentialPropagationSchema = z
  .object({
    credential: credentialStatusSchema,
    impact: changeImpactSchema,
    /** 正在跑的轮次用的是旧钥匙，这是事实不是 bug，得说出来。 */
    running_turns_keep_old_secret: z.number().int(),
  })
  .strict();

export const createInstanceSessionBodySchema = z
  .object({
    title: z.string().optional(),
    workspace_path: z.string().nullable().optional(),
    model: z.string().nullable().optional(),
    effort: z.string().nullable().optional(),
    permission_mode: z.string().nullable().optional(),
    confirm_full_access: z.boolean().optional(),
  })
  .strict();

export const bindSessionInstanceBodySchema = z
  .object({ instance_id: z.string().min(1) })
  .strict();

export const rollbackManagedConfigBodySchema = z
  .object({ version: z.number().int().positive().optional(), confirm: z.boolean().optional() })
  .strict();

/**
 * 从外部来源导入凭据。青柠的真测密钥放在服务端机器上的 0600 文件里，
 * 让他再把 Key 粘进界面一遍既麻烦又多一次暴露；这里只传路径和变量名，
 * 服务端自己读、直接进凭据库，明文不经过 HTTP 请求体，也不进响应。
 */
export const credentialImportBodySchema = z
  .object({
    source: z.discriminatedUnion("kind", [
      z
        .object({
          kind: z.literal("env_file"),
          path: z.string().min(1).max(1000),
          variable: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
        })
        .strict(),
      z.object({ kind: z.literal("raw_file"), path: z.string().min(1).max(1000) }).strict(),
      z
        .object({
          kind: z.literal("environment"),
          variable: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
        })
        .strict(),
    ]),
  })
  .strict();
export type CredentialImportBody = z.infer<typeof credentialImportBodySchema>;
