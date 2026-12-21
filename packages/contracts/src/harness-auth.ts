import { z } from "zod";
import { DEFAULT_LOCALE, loc, resolveLocalized, type LocalizedText, type SupportedLocale } from "./i18n.js";
import { HARNESS_ERROR_CLASSES } from "./contract-v2.js";

/**
 * A6 认证与登录路径的数据层契约。
 *
 * 边界先说清，免得后面有人把这份契约当成「登录做完了」：
 *
 * - 这里定的是登录状态机、官方 login 命令的拉起机制、登录态探测（只判
 *   存在）和已有原生配置的导入预览。真账号登录要青柠指定账号，没账号的
 *   家停在阻塞，不许拿假登录态验收。
 * - 订阅只走官方工具自己的认证接口。不提取 token、不反代、不伪装客户端。
 *   导入是「搬官方工具自己的认证文件」，内容不读、不进 API。
 * - 向导和设置页共用这套状态机（A21 收口向导），所以状态在服务端，
 *   不在某个 React 组件的 useState 里。
 */

export const AUTH_METHOD_KINDS = ["official_oauth", "api_key", "local_none"] as const;

/**
 * 逐家认证方式声明。`login_argv` 的第一个元素是逻辑命令名，服务端按
 * PATH 和受管安装位置解析真路径；解析不到就报阻塞，不编一条能跑的命令。
 * 证据等级照 A2 口径：帮助文本里真见过的命令算 probed（命令存在），
 * 但「登录流程跑通过」在真账号之前一律是 pending_real_call，两个字段分开记。
 */
export interface HarnessAuthMethod {
  harness: string;
  id: string;
  kind: (typeof AUTH_METHOD_KINDS)[number];
  label: string;
  /** 命令本身的存在性证据。 */
  command_evidence: "probed" | "official_docs" | "pending_real_call";
  /** 整个登录流程真跑通过没有。2026-12-20 七家全是 pending_real_call。 */
  flow_evidence: "probed" | "official_docs" | "pending_real_call";
  login_argv: string[] | null;
  logout_argv: string[] | null;
  /** spawn 前的便宜探测命令（Codex/agy 无凭据不快速失败，探测是必需不是优化）。 */
  probe_argv: string[] | null;
  probe_timeout_ms: number;
  /** 相对实例 home 的认证文件。探测只 stat，绝不读值。 */
  auth_files: string[];
  note: string;
}

/** 声明的存储形态；`authMethodsFor` 按请求语言解析成线上的 HarnessAuthMethod。 */
type LocalizedHarnessAuthMethod = Omit<HarnessAuthMethod, "label" | "note"> & {
  label: LocalizedText;
  note: LocalizedText;
};

export const HARNESS_AUTH_METHODS: readonly LocalizedHarnessAuthMethod[] = [
  {
    harness: "codex",
    id: "codex_official_login",
    kind: "official_oauth",
    label: loc("ChatGPT 官方登录", "ChatGPT official sign-in"),
    command_evidence: "probed",
    flow_evidence: "pending_real_call",
    login_argv: ["codex", "login"],
    logout_argv: ["codex", "logout"],
    probe_argv: ["codex", "login", "status"],
    probe_timeout_ms: 15_000,
    auth_files: ["auth.json"],
    note: loc("app-server 握手不查登录（A2），所以 login status 是 spawn 前必需探测。受管 CODEX_HOME 必须预先存在，拉起前服务端会建好。", "The app-server handshake doesn't check sign-in (A2), so login status is a required probe before spawning. The managed CODEX_HOME has to exist beforehand, and the server creates it before launching."),
  },
  {
    harness: "codex",
    id: "codex_api_key",
    kind: "api_key",
    label: loc("OpenAI API Key（官方端点）", "OpenAI API key (official endpoint)"),
    command_evidence: "probed",
    flow_evidence: "pending_real_call",
    login_argv: null,
    logout_argv: null,
    probe_argv: null,
    probe_timeout_ms: 15_000,
    auth_files: [],
    note: loc("凭据变量是 CODEX_API_KEY，OPENAI_API_KEY 实测不改变行为。自定义端点待 config.toml 写法验证。", "The credential variable is CODEX_API_KEY; OPENAI_API_KEY measurably changes nothing. Custom endpoints wait on verifying the config.toml syntax."),
  },
  {
    harness: "claude-code",
    id: "claude_official_login",
    kind: "official_oauth",
    label: loc("Claude 官方登录", "Claude official sign-in"),
    command_evidence: "probed",
    flow_evidence: "pending_real_call",
    login_argv: ["claude", "auth", "login"],
    logout_argv: ["claude", "auth", "logout"],
    // 2026-12-21 对官方 2.1.353 零成本实测：auth status 回 JSON，
    // 未登录 loggedIn:false 且退出码 1；auth login 的旗是
    // --claudeai（默认）/--console/--email/--sso。
    probe_argv: ["claude", "auth", "status"],
    probe_timeout_ms: 15_000,
    auth_files: [".credentials.json"],
    note: loc("auth login/logout/status 和旗标 2026-12-21 对官方 2.1.353 零成本确认过；真账号登录流程还没跑（不碰账号），拉起失败会把官方报错原样（脱敏后）摆出来，不吞。", "auth login/logout/status and their flags were confirmed at zero cost against official 2.1.353 on 2026-12-21; a real account sign-in hasn't run, and a failed launch shows the official error as it came (redacted) rather than swallowing it."),
  },
  {
    harness: "claude-code",
    id: "claude_api_key",
    kind: "api_key",
    label: loc("Anthropic 兼容 API Key", "Anthropic-compatible API key"),
    command_evidence: "probed",
    flow_evidence: "pending_real_call",
    login_argv: null,
    logout_argv: null,
    probe_argv: null,
    probe_timeout_ms: 15_000,
    auth_files: [],
    note: loc("A2 用假 key + 本机 mock 验过 401 形状；真调用等青柠给 API 平台地址和限额 Key。", "A2 verified the 401 shape with a fake key and a local mock; a real call waits on an API platform address and a quota-limited key."),
  },
  {
    harness: "cc-haha",
    id: "cc_haha_api_key",
    kind: "api_key",
    label: loc("Anthropic 兼容 API Key", "Anthropic-compatible API key"),
    command_evidence: "probed",
    flow_evidence: "pending_real_call",
    login_argv: null,
    logout_argv: null,
    probe_argv: null,
    probe_timeout_ms: 15_000,
    auth_files: [],
    note: loc("黑盒探针验过 ANTHROPIC_API_KEY + ANTHROPIC_BASE_URL。订阅登录按官方文档，NexusCore 不碰它的 OAuth 文件内容。", "The black-box probe verified ANTHROPIC_API_KEY plus ANTHROPIC_BASE_URL. Subscription sign-in follows the official docs, and NexusCore doesn't touch the contents of its OAuth file."),
  },
  {
    harness: "cc-haha",
    id: "cc_haha_subscription",
    kind: "official_oauth",
    label: loc("cc-haha 自己的订阅登录", "cc-haha's own subscription sign-in"),
    command_evidence: "official_docs",
    flow_evidence: "pending_real_call",
    login_argv: null,
    logout_argv: null,
    probe_argv: null,
    probe_timeout_ms: 15_000,
    auth_files: ["cc-haha/grok-oauth.json"],
    note: loc("sidecar 的登录入口没黑盒验过，login_argv 先留空并报阻塞，不猜命令。合法接入确认还挂在拍板清单上（A13）。", "The sidecar's sign-in entry point hasn't been black-box verified, so login_argv stays empty and reports blocked rather than guessing a command. Confirming legitimate access is still on the decision list (A13)."),
  },
  {
    harness: "mcode",
    id: "mcode_official_login",
    kind: "official_oauth",
    label: loc("MiniMax 官方登录", "MiniMax official sign-in"),
    command_evidence: "probed",
    flow_evidence: "pending_real_call",
    login_argv: ["mcode", "login"],
    logout_argv: ["mcode", "logout"],
    probe_argv: null,
    probe_timeout_ms: 30_000,
    auth_files: ["auth.json"],
    note: loc("未登录退出码 3、stderr 一行人话。login 有 --region cn|global 和 --no-browser；真账号登录还没跑，NexusCore 不替你登。", "Not signed in means exit code 3 and one human line on stderr. login offers --region cn|global and --no-browser; no real account sign-in has run, and NexusCore will not sign in for you."),
  },
  {
    harness: "mcode",
    id: "mcode_api_key",
    kind: "api_key",
    label: loc("供应商 API Key", "Provider API key"),
    command_evidence: "official_docs",
    flow_evidence: "pending_real_call",
    login_argv: null,
    logout_argv: null,
    probe_argv: null,
    probe_timeout_ms: 30_000,
    auth_files: [],
    note: loc("MiniMax 端点走官方 minimax_api（真调用验过），别的端点走 custom_provider.<slug>；都只在轮次期间物化、用完 scrub。只有自定义供应商还不够，exec 要 MiniMax 登录或官方 Key 打底。", "MiniMax endpoints use the official minimax_api, verified with a real call; other endpoints use custom_provider.<slug>. Both materialize only during the turn and get scrubbed after. A custom provider alone is not enough — exec wants a MiniMax sign-in or official key first."),
  },
  {
    harness: "antigravity",
    id: "agy_google_oauth",
    kind: "official_oauth",
    label: loc("Google 账号登录", "Google account sign-in"),
    command_evidence: "probed",
    flow_evidence: "pending_real_call",
    login_argv: ["agy", "login"],
    logout_argv: ["agy", "logout"],
    probe_argv: ["agy", "login", "--status"],
    probe_timeout_ms: 15_000,
    auth_files: [],
    note: loc("只认 Google 账号。便宜探针是 agy login --status（1.6.1 实测未登录退出 1 并直说 not signed in），比 agy models 干净。登录跑在受管 HOME 里，不碰你原来的目录。账号之前被 403 过，这家可能长期停在待真实账号。", "Google accounts only. The cheap probe is agy login --status, which on 1.6.1 exits 1 and says not signed in — cleaner than agy models. Sign-in runs inside the managed HOME. This account has seen a 403 before, and this executor may stay waiting on a real account for a long time."),
  },
  {
    harness: "dsh",
    id: "dsh_api_key",
    kind: "api_key",
    label: loc("DeepSeek API Key", "DeepSeek API key"),
    command_evidence: "probed",
    flow_evidence: "pending_real_call",
    login_argv: null,
    logout_argv: null,
    probe_argv: null,
    probe_timeout_ms: 30_000,
    auth_files: [".credentials.yaml"],
    note: loc("无凭据是结构化 MISSING_CREDENTIAL，七家最干净。", "Missing credentials come back as a structured MISSING_CREDENTIAL, the cleanest of the seven."),
  },
  {
    harness: "hermes",
    id: "hermes_own_config",
    kind: "api_key",
    label: loc("供应商 API Key（key_env）", "Provider API key (key_env)"),
    command_evidence: "probed",
    flow_evidence: "pending_real_call",
    login_argv: null,
    logout_argv: null,
    probe_argv: ["hermes", "status"],
    probe_timeout_ms: 30_000,
    auth_files: [],
    note: loc("命名供应商加 key_env 已真跑通，密钥不进 argv。status 无凭据退出码 0 可当探针；doctor 90 秒没跑完，不进健康检查。", "Named providers plus key_env ran for real, and the key never enters argv. status exits 0 without credentials and works as a probe; doctor did not finish in 90 seconds, so it stays out of health checks."),
  },
];

export function authMethodsFor(harness: string, locale: SupportedLocale = DEFAULT_LOCALE): HarnessAuthMethod[] {
  return HARNESS_AUTH_METHODS.filter((method) => method.harness === harness).map((method) => ({
    ...method,
    label: resolveLocalized(method.label, locale),
    note: resolveLocalized(method.note, locale),
  }));
}

/* ------------------------------------------------------------ 登录状态机 */

/**
 * 一次登录尝试的状态。迁移表在服务端强制，UI 只负责显示：
 *
 * created → launching → awaiting_user → verifying → succeeded
 *                     ↘ failed / cancelled / timed_out / blocked（任一非终态可进）
 *
 * `blocked` 和 `failed` 分开：没装工具、命令没验过、没账号是阻塞，
 * 不是用户登录失败。混在一起用户会以为自己密码错了。
 */
export const LOGIN_ATTEMPT_STATES = [
  "created",
  "launching",
  "awaiting_user",
  "verifying",
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
  "blocked",
] as const;
export type LoginAttemptState = (typeof LOGIN_ATTEMPT_STATES)[number];

export const LOGIN_TERMINAL_STATES: readonly LoginAttemptState[] = [
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
  "blocked",
];

export const loginAttemptViewSchema = z
  .object({
    id: z.string(),
    instance_id: z.string(),
    harness: z.string(),
    method_id: z.string(),
    state: z.enum(LOGIN_ATTEMPT_STATES),
    /** 实际拉起的命令（路径 + 参数）。没拉起来为 null。里面永远没有密钥。 */
    command: z.array(z.string()).nullable(),
    /** 官方流程打出来的链接和设备码，UI 清楚摆给用户。 */
    urls: z.array(z.string()),
    device_codes: z.array(z.string()),
    /** 脱敏、截断后的终端输出尾巴。OAuth 链接里的 state/code_challenge 已遮盖。 */
    output_tail: z.string(),
    exit_code: z.number().int().nullable(),
    /** 给用户的下一步。阻塞时写清解锁条件。 */
    hint: z.string().nullable(),
    /** 手动方式（高级）：带正确 env 的命令。不能是唯一路径，但要给。 */
    manual_command: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
    finished_at: z.string().nullable(),
  })
  .strict();
export type LoginAttemptView = z.infer<typeof loginAttemptViewSchema>;

/** 登录态探测结果。只判存在和形态，不读值。 */
export const authProbeViewSchema = z
  .object({
    instance_id: z.string(),
    harness: z.string(),
    state: z.enum(["logged_in", "not_logged_in", "expired", "banned", "api_key_set", "unknown"]),
    /** 判据：认证文件存在 / 凭据已设置 / 探测命令 / 根本没法判。 */
    basis: z.enum(["auth_file", "credential_ref", "probe_command", "unavailable"]),
    detail: z.string(),
    next_step: z.string().nullable(),
    checked_at: z.string(),
  })
  .strict();
export type AuthProbeView = z.infer<typeof authProbeViewSchema>;

/**
 * 认证失败形态分类。枚举复用 A2 税目，`evidence` 标这条判据是探针
 * 录到的还是预留位——封禁 403 零成本测不到，判据写了但等级不许冒充。
 */
export const authFailureClassSchema = z
  .object({
    class: z.enum(HARNESS_ERROR_CLASSES),
    retryable: z.boolean(),
    /** 认证类失败要断路：自动重试只会烧时间（Claude 对 401 自己就重试 10 次）。 */
    circuit_break: z.boolean(),
    next_step: z.string(),
    basis: z.enum(["structured_event", "exit_code", "stderr_text", "http_status"]),
    evidence: z.enum(["probed", "official_docs", "pending_real_call"]),
  })
  .strict();
export type AuthFailureClass = z.infer<typeof authFailureClassSchema>;

/* ------------------------------------------------------ 已有原生配置导入 */

export const authImportFileSchema = z
  .object({
    /** 相对源目录的路径。 */
    relative_path: z.string(),
    kind: z.enum(["auth", "config", "other"]),
    bytes: z.number().int(),
    modified_at: z.string(),
    /** 含 OAuth 刷新令牌：导入要明说，备份一律不带（C18）。 */
    contains_oauth_refresh: z.boolean(),
    /** 目标位置已经有同名文件。确认时默认不覆盖，要显式说覆盖。 */
    conflicts_with_existing: z.boolean(),
  })
  .strict();

export const authImportPlanSchema = z
  .object({
    id: z.string(),
    instance_id: z.string(),
    source_path: z.string(),
    files: z.array(authImportFileSchema),
    warnings: z.array(z.string()),
    created_at: z.string(),
    expires_at: z.string(),
  })
  .strict();
export type AuthImportPlan = z.infer<typeof authImportPlanSchema>;

export const createAuthImportBodySchema = z
  .object({
    /** 用户显式给的原生目录。服务端不自己去猜、不扫真实 home。 */
    source_path: z.string().min(1).max(1000),
  })
  .strict();

export const confirmAuthImportBodySchema = z
  .object({
    /** 逐项确认：只搬列出来的。空数组等于什么都不搬。 */
    relative_paths: z.array(z.string().min(1)).max(50),
    overwrite: z.boolean().optional(),
  })
  .strict();

export const startLoginBodySchema = z
  .object({
    method_id: z.string().min(1),
    /** 登录流程超时（秒）。官方流程要等用户在浏览器里点，给足。 */
    timeout_seconds: z.number().int().min(10).max(1800).optional(),
  })
  .strict();

