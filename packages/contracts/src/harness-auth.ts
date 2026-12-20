import { z } from "zod";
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

export const HARNESS_AUTH_METHODS: readonly HarnessAuthMethod[] = [
  {
    harness: "codex",
    id: "codex_official_login",
    kind: "official_oauth",
    label: "ChatGPT 官方登录",
    command_evidence: "probed",
    flow_evidence: "pending_real_call",
    login_argv: ["codex", "login"],
    logout_argv: ["codex", "logout"],
    probe_argv: ["codex", "login", "status"],
    probe_timeout_ms: 15_000,
    auth_files: ["auth.json"],
    note: "app-server 握手不查登录（A2），所以 login status 是 spawn 前必需探测。受管 CODEX_HOME 必须预先存在，拉起前服务端会建好。",
  },
  {
    harness: "codex",
    id: "codex_api_key",
    kind: "api_key",
    label: "OpenAI API Key（官方端点）",
    command_evidence: "probed",
    flow_evidence: "pending_real_call",
    login_argv: null,
    logout_argv: null,
    probe_argv: null,
    probe_timeout_ms: 15_000,
    auth_files: [],
    note: "凭据变量是 CODEX_API_KEY，OPENAI_API_KEY 实测不改变行为。自定义端点待 config.toml 写法验证。",
  },
  {
    harness: "claude-code",
    id: "claude_official_login",
    kind: "official_oauth",
    label: "Claude 官方登录",
    command_evidence: "probed",
    flow_evidence: "pending_real_call",
    login_argv: ["claude", "auth", "login"],
    logout_argv: ["claude", "auth", "logout"],
    probe_argv: null,
    probe_timeout_ms: 15_000,
    auth_files: [".credentials.json"],
    note: "auth 子命令在 A2 帮助文本里真见过；auth login 的确切旗标待真账号确认，拉起失败会把官方报错原样（脱敏后）摆出来，不吞。",
  },
  {
    harness: "claude-code",
    id: "claude_api_key",
    kind: "api_key",
    label: "Anthropic 兼容 API Key",
    command_evidence: "probed",
    flow_evidence: "pending_real_call",
    login_argv: null,
    logout_argv: null,
    probe_argv: null,
    probe_timeout_ms: 15_000,
    auth_files: [],
    note: "A2 用假 key + 本机 mock 验过 401 形状；真调用等青柠给 API 平台地址和限额 Key。",
  },
  {
    harness: "cc-haha",
    id: "cc_haha_api_key",
    kind: "api_key",
    label: "Anthropic 兼容 API Key",
    command_evidence: "probed",
    flow_evidence: "pending_real_call",
    login_argv: null,
    logout_argv: null,
    probe_argv: null,
    probe_timeout_ms: 15_000,
    auth_files: [],
    note: "黑盒探针验过 ANTHROPIC_API_KEY + ANTHROPIC_BASE_URL。订阅登录按官方文档，NexusCore 不碰它的 OAuth 文件内容。",
  },
  {
    harness: "cc-haha",
    id: "cc_haha_subscription",
    kind: "official_oauth",
    label: "cc-haha 自己的订阅登录",
    command_evidence: "official_docs",
    flow_evidence: "pending_real_call",
    login_argv: null,
    logout_argv: null,
    probe_argv: null,
    probe_timeout_ms: 15_000,
    auth_files: ["cc-haha/grok-oauth.json"],
    note: "sidecar 的登录入口没黑盒验过，login_argv 先留空并报阻塞，不猜命令。合法接入确认还挂在拍板清单上（A13）。",
  },
  {
    harness: "mcode",
    id: "mcode_official_login",
    kind: "official_oauth",
    label: "MiniMax 官方登录",
    command_evidence: "probed",
    flow_evidence: "pending_real_call",
    login_argv: ["mcode", "login"],
    logout_argv: ["mcode", "logout"],
    probe_argv: null,
    probe_timeout_ms: 30_000,
    auth_files: ["auth.json"],
    note: "未登录退出码 3、stderr 一行人话（A2）。冷启动能到 20 秒，探测超时按家放宽。",
  },
  {
    harness: "mcode",
    id: "mcode_api_key",
    kind: "api_key",
    label: "供应商 API Key",
    command_evidence: "official_docs",
    flow_evidence: "pending_real_call",
    login_argv: null,
    logout_argv: null,
    probe_argv: null,
    probe_timeout_ms: 30_000,
    auth_files: [],
    note: "config.yaml 的 provider.<slug>.options.apiKey，轮次期间物化、用完 scrub。",
  },
  {
    harness: "antigravity",
    id: "agy_google_oauth",
    kind: "official_oauth",
    label: "Google 账号登录",
    command_evidence: "probed",
    flow_evidence: "pending_real_call",
    login_argv: ["agy", "login"],
    logout_argv: ["agy", "logout"],
    probe_argv: ["agy", "models"],
    probe_timeout_ms: 15_000,
    auth_files: [],
    note: "只认 Google 账号。agy models 无登录立刻退出，是便宜探针；认证文件位置没验过，所以不靠文件判登录。青柠的账号之前被 403 过，这家可能长期停在待真实账号。",
  },
  {
    harness: "dsh",
    id: "dsh_api_key",
    kind: "api_key",
    label: "DeepSeek API Key",
    command_evidence: "probed",
    flow_evidence: "pending_real_call",
    login_argv: null,
    logout_argv: null,
    probe_argv: null,
    probe_timeout_ms: 30_000,
    auth_files: [".credentials.yaml"],
    note: "无凭据是结构化 MISSING_CREDENTIAL，七家最干净。",
  },
  {
    harness: "hermes",
    id: "hermes_own_config",
    kind: "api_key",
    label: "Hermes 自己已配置的供应商",
    command_evidence: "probed",
    flow_evidence: "pending_real_call",
    login_argv: null,
    logout_argv: null,
    probe_argv: ["hermes", "status"],
    probe_timeout_ms: 30_000,
    auth_files: [],
    note: "status 无凭据退出码 0 可当探针；doctor 90 秒没跑完，不进健康检查。自定义供应商等非 argv 形态验完。",
  },
];

export function authMethodsFor(harness: string): HarnessAuthMethod[] {
  return HARNESS_AUTH_METHODS.filter((method) => method.harness === harness);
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

