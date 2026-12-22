import { z } from "zod";
import type { MemoryInjection } from "./nxm/tools.js";
import { SESSION_KINDS, type SessionKind } from "./session.js";

export { SESSION_KINDS, type SessionKind };

/**
 * 契约 v2 类型草案（A3 已结案，见 docs/CONTRACT_FREEZE.md）。
 *
 * 冻结的是五家真跑证明的语义和 adapter.ts 的落地形状，不是这里的
 * HarnessAdapterV2——它零实现，已退役。这个文件保留作历史，外加几份
 * 真在用的 schema（错误枚举、模型目录条目）。新代码不许再往里加
 * 草案形状；冻结面怎么改，冻结文档里写了规矩。
 */

export const ADAPTER_PROTOCOL_VERSION_V2_DRAFT = 2 as const;

/* ---------------------------------------------------------------- 能力声明 */

/**
 * 可选接口必须显式。官方确实不支持的写 unsupported 加原因和合法替代路径，
 * UI 据此如实显示；留空让上层猜正是 ADP-10 的病根（七家同一张卡片脸）。
 * unknown 只许用在「还没测」上，且必须写清解锁条件——它和 unsupported
 * 在 UI 上是两种话，不许混。
 */
export type Capability<T> =
  | { state: "supported"; value: T }
  | { state: "unsupported"; reason: string; alternative: string | null }
  | { state: "unknown"; unlock: string };

export const evidenceGradeSchema = z.enum([
  "probed", // A2 零成本探针测过这条命令
  "official_docs", // 官方公开文档，没真跑
  "pending_real_call", // 要真凭据/额度才测得到
]);
export type EvidenceGrade = z.infer<typeof evidenceGradeSchema>;

/* ------------------------------------------------------------------ 错误 */

/**
 * A2 ERROR_TAXONOMY 的枚举。两条硬规则写在契约里：
 * 1. spawn 前适配器必须 stat cwd 和可执行文件，ENOENT 分不开未安装和坏目录。
 * 2. 没看到终局事件就退出是独立一类（no_terminal_event），不许当成功。
 * 限流/额度/封禁/模型撤销零成本测不到，先留位置，A19 填实测。
 */
export const HARNESS_ERROR_CLASSES = [
  "not_installed",
  "bad_cwd",
  "usage_error", // 坏旗/坏枚举，属我们的 bug，UI 要说清不是用户的错
  "not_logged_in",
  "auth_rejected",
  "auth_expired",
  "rate_limited",
  "quota_exhausted",
  "banned",
  "model_revoked",
  "network",
  "session_not_found",
  "runtime_broken", // 安装坏了，如 mcode --ignore-scripts 缺原生绑定
  "killed",
  "timeout",
  "no_terminal_event",
  "protocol_error",
  "unknown",
] as const;
export type HarnessErrorClass = (typeof HARNESS_ERROR_CLASSES)[number];

export const harnessErrorSchema = z
  .object({
    class: z.enum(HARNESS_ERROR_CLASSES),
    message: z.string(),
    /** 给用户的下一步，如「去设置里登录」。没有就 null，别编。 */
    hint: z.string().nullable(),
    retryable: z.boolean(),
    /** 结构化判据优先于文本匹配；这里记判据来源，方便查误判。 */
    basis: z.enum(["preflight_stat", "structured_event", "exit_code", "stderr_text", "http_status", "signal"]),
    /** 脱敏后的原始片段，可空。进库前必须过脱敏。 */
    raw_excerpt: z.string().nullable(),
  })
  .strict();
export type HarnessError = z.infer<typeof harnessErrorSchema>;

/* ---------------------------------------------------------------- 配置面 */

export const configFieldSchema = z
  .object({
    key: z.string().min(1),
    label: z.string(),
    type: z.enum(["string", "number", "boolean", "enum", "url", "path", "secret_ref"]),
    enum_values: z.array(z.string()).optional(),
    /** 秘密字段由契约机器可读声明，备份的密码闸直接用它判包里有没有 Key。 */
    secret: z.boolean(),
    required: z.boolean(),
    default: z.unknown().nullable(),
    /** 生效时机，保存预览和有效值展示都靠它。 */
    applies: z.enum(["next_run", "new_session", "restart"]),
    description: z.string().nullable(),
  })
  .strict();
export type ConfigField = z.infer<typeof configFieldSchema>;

/** 一次受管配置写入的流水线产物（A4 实现，契约先定形状）。 */
export interface ManagedConfigPlan {
  /** 要写的原生文件，路径相对实例受管 home。 */
  files: { relative_path: string; content: string; restricted_permissions: boolean }[];
  /** 给人看的 diff，秘密字段遮盖。 */
  preview_diff: string;
  /** 写入前的基线哈希；漂移检测比对它，不许静默覆盖外部改动。 */
  baseline_hash: string | null;
  drift: "none" | "external_change" | "missing";
}

export interface ExternalConfigProbe {
  /** 只读探测：默认只报存在和路径，内容要用户显式选择导入才读。 */
  found: { path: string; kind: string }[];
  import_suggestions: { kind: string; summary: string }[];
}

/* ---------------------------------------------------------------- 认证面 */

export const authMethodSchema = z
  .object({
    id: z.string().min(1),
    kind: z.enum(["official_oauth", "api_key", "local_none", "subscription_cli"]),
    label: z.string(),
    evidence: evidenceGradeSchema,
    /**
     * 登录态探测的命令规格。Codex 和 agy 无凭据时不快速失败（一个连
     * WebSocket 重试、一个弹 OAuth 等 60 秒），spawn 前探测对这两家是
     * 必需不是优化。探测只判存在，绝不读凭据值。
     */
    probe: z
      .object({ argv: z.array(z.string()), timeout_ms: z.number().int().positive() })
      .nullable(),
    /** 拉起官方登录的命令规格；api_key 家为 null。 */
    login_argv: z.array(z.string()).nullable(),
    logout_argv: z.array(z.string()).nullable(),
  })
  .strict();
export type AuthMethod = z.infer<typeof authMethodSchema>;

export type AuthProbeResult =
  | { state: "logged_in"; account_hint: string | null }
  | { state: "not_logged_in" }
  | { state: "expired" }
  | { state: "unknown"; reason: string };

/* ---------------------------------------------------------------- 模型面 */

export const modelCatalogEntrySchema = z
  .object({
    id: z.string().min(1),
    label: z.string(),
    source: z.enum(["official_api", "bundled", "provider_models", "user_entered"]),
    context_tokens: z.number().int().nullable(),
    max_output_tokens: z.number().int().nullable(),
    multimodal: z.boolean().nullable(),
    /**
     * effort 合法值逐家按探针填。A2 推翻了 auto：Claude 静默忽略、
     * cc-haha 硬错误。目录里出现的值必须是这家真接受的。
     */
    efforts: z.array(z.string()),
    is_default: z.boolean().optional(),
  })
  .strict();
export type ModelCatalogEntry = z.infer<typeof modelCatalogEntrySchema>;

export interface ModelCatalog {
  entries: ModelCatalogEntry[];
  /** 拉取时间；bundled/手填为 null。拉不到就明说并允许手填，不许禁用自定义模型。 */
  fetched_at: string | null;
  unavailable_reason: string | null;
}

/* -------------------------------------------------------- 供应商/实例/继承 */

export const providerSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    protocol: z.enum(["openai_compat", "anthropic_compat", "official_subscription", "local"]),
    base_url: z.string().nullable(),
    auth_type: z.enum(["api_key", "oauth", "none"]),
    /** 凭据引用，不是明文。明文只在拉起子进程那一刻注入。 */
    credential_ref: z.string().nullable(),
    default_model: z.string().nullable(),
    /** 适用 Harness 范围；空数组 = 不限。 */
    harness_scope: z.array(z.string()),
    request_overrides: z
      .object({
        timeout_ms: z.number().int().positive().nullable(),
        retries: z.number().int().min(0).nullable(),
        proxy: z.string().nullable(),
      })
      .strict(),
  })
  .strict();
export type Provider = z.infer<typeof providerSchema>;

/**
 * 执行器实例 = Harness + 槽位 + 供应商 + 凭据 + Profile + 默认值。
 * 同一 Harness 同一槽位允许多个供应商实例并存，这是青柠的真实用法；
 * 唯一性只在 id 上。会话/成员/画像/预算/冷却/备份全部引用实例 id。
 */
export const executorInstanceSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    harness: z.string(),
    slot: z.string().nullable(),
    provider_id: z.string(),
    credential_ref: z.string().nullable(),
    profile: z.string().nullable(),
    defaults: z
      .object({
        model: z.string().nullable(),
        effort: z.string().nullable(),
        permission_preset: z.string().nullable(),
      })
      .strict(),
    quota_pool_id: z.string().nullable(),
    enabled: z.boolean(),
    /** 受管 home：每实例自己的，或显式共享。Hermes 不能只改 env 隔离（A2），
     *  所以隔离方式由适配器声明，实例只记选择。 */
    home: z.discriminatedUnion("mode", [
      z.object({ mode: z.literal("managed") }).strict(),
      z.object({ mode: z.literal("shared_with"), instance_id: z.string() }).strict(),
      z.object({ mode: z.literal("external"), path: z.string() }).strict(),
    ]),
    /** 旧散字段合成的实例标 legacy，合成不了的会话不建实例、标遗留。 */
    origin: z.enum(["user", "legacy_synthesized"]),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();
export type ExecutorInstance = z.infer<typeof executorInstanceSchema>;

/** 配置继承四级：全局默认 → 实例 → 项目/工作区 → 会话。 */
export const CONFIG_LEVELS = ["global", "instance", "project", "session"] as const;
export type ConfigLevel = (typeof CONFIG_LEVELS)[number];

export interface EffectiveValue<T> {
  value: T;
  from: ConfigLevel;
  applies: "next_run" | "new_session" | "restart";
}

/** 运行开始时锁定的有效配置快照。版本进快照，升级前后的样本不混。 */
export interface EffectiveConfigSnapshot {
  instance_id: string;
  harness: string;
  harness_version: string | null;
  slot: string | null;
  provider_id: string;
  model: string | null;
  effort: string | null;
  permission_preset: string | null;
  /** 逐字段的来源级，UI 查「这个值哪来的」靠它。 */
  sources: Record<string, ConfigLevel>;
  taken_at: string;
}

/* ------------------------------------------------------------------ 身份 */

/**
 * 会话 kind 是服务端写的事实，不再靠标题前缀识别内部会话（S3-11）。
 * 父会话主模型就是 lead 本人（B-01）：团队使命不另开 lead 会话，
 * 父会话 kind 保持 user_chat、归属里多一个 mission 引用和 lead 角色，
 * 上下文天然连续，不需要交接摘要。成员会话是独立会话。
 */
// SESSION_KINDS / SessionKind 的唯一来源在 session.ts（C7 已落库的形状），
// 这里只 import 再转出。草案和运行代码同名两份迟早漂移，第二阶段合并收掉。
// 【接缝5·B11 已定，待青柠确认】按上面草案落地：parent_session/lead_chat
// 的使命 lead 保持 user_chat + mission 引用 + lead 角色；derived 和存量
// 使命仍是 mission_member。判定在 scope-binding，设计记录见 docs/MISSION_B1112.md。

export const sessionIdentitySchema = z
  .object({
    session_id: z.string(),
    kind: z.enum(SESSION_KINDS),
    instance_id: z.string().nullable(), // null 只许遗留会话（配置不完整，UI 明说）
    project_id: z.string().nullable(),
    team_id: z.string().nullable(),
    mission_id: z.string().nullable(),
    member_id: z.string().nullable(),
    /** user_chat 会话兼任 lead 时为 "lead"，其余 null。 */
    mission_role: z.enum(["lead"]).nullable(),
    parent_session_id: z.string().nullable(),
  })
  .strict();
export type SessionIdentity = z.infer<typeof sessionIdentitySchema>;

/**
 * 工具通道句柄——每会话凭据的受控下发（本包定的决定，理由见草案 §5）。
 *
 * C1 的 nxs_ 长效凭据永远不出 NexusCore 服务端进程：服务端为每个在跑轮次
 * 起一个轮次级工具桥（进程内 HTTP MCP 或子进程，凭据经 stdin 管道首行
 * 交给子进程桥），适配器拿到的只是这个句柄。句柄里的 capability 是
 * 单轮次、单会话、轮次结束即吊销的随机值；模型就算从自己的配置或环境里
 * 读到它，也只能调它本来就有权的本会话工具，且轮次一结束就失效。
 * 适配器不得把 capability 写进日志、事件或持久配置；只能进受限权限的
 * 临时配置（0600）或 harness 的临时 env，轮次结束删除。
 */
export interface ToolChannelHandle {
  transport: "mcp_http" | "mcp_stdio_shim" | "controlled_cli";
  /** mcp_http: loopback 端点（capability 在路径段里）；stdio shim: shim 路径+参数。 */
  endpoint: string;
  shim_argv?: string[];
  /** 本轮真能调的工具清单，和注入模板对齐（S3 §9）。 */
  tools: string[];
  expires: "turn_end";
}

/* ------------------------------------------------------------------ 审批 */

export const approvalRequestSchema = z
  .object({
    request_id: z.string(),
    kind: z.enum(["command", "file_write", "network", "tool", "other"]),
    summary: z.string(),
    /** 脱敏后的细节（命令、路径）。 */
    detail: z.string().nullable(),
    native: z.record(z.unknown()).nullable(),
  })
  .strict();
export type ApprovalRequest = z.infer<typeof approvalRequestSchema>;

export type ApprovalDecision =
  | { decision: "allow_once" }
  | { decision: "allow_session"; scope: string }
  | { decision: "deny"; reason: string | null };

/** 权限预设到原生旗标的映射声明。映射不了的预设要明说降级，不许静默换。 */
export interface PermissionMapping {
  preset: string;
  native_flags: string[];
  /** 原生表达不了这个预设时的诚实说明；表达得了为 null。 */
  degradation: string | null;
  evidence: EvidenceGrade;
}

/* ------------------------------------------------------------------ 事件 */

/**
 * v2 新增事件（v1 的 events.ts 不动）。工具入参/输出进库前过脱敏是
 * 服务端的闸，不是适配器的自觉——适配器产出原始事件，runtime 脱敏后落库。
 */
export const eventDataSchemasV2Additions = {
  "approval.requested": z.object({ request: approvalRequestSchema }).strict(),
  "approval.decided": z
    .object({
      request_id: z.string(),
      decision: z.enum(["allow_once", "allow_session", "deny", "timeout", "cancelled"]),
      decided_by: z.enum(["user", "preset", "policy"]),
    })
    .strict(),
  "context.compacted": z
    .object({
      trigger: z.enum(["auto", "manual", "unknown"]),
      before_tokens: z.number().int().nullable(),
      after_tokens: z.number().int().nullable(),
    })
    .strict(),
  /** mcode 的 model.replaced（S1A-违4）：模型被上游换了，用户得知道。 */
  "model.replaced": z
    .object({ requested: z.string().nullable(), actual: z.string(), reason: z.string().nullable() })
    .strict(),
  /** BUG-A3-1 的结构化版：原生续接失败、已新建，旧 ID 进历史。 */
  "harness.session_replaced": z
    .object({
      previous_id: z.string(),
      new_id: z.string(),
      reason: z.enum(["resume_failed", "unknown"]),
    })
    .strict(),
  /**
   * 未知事件不再静默进 rawTail。协议对不上时用户至少看到诊断，
   * 我们也有样本可修。excerpt 脱敏且截断。
   */
  "adapter.unknown_event": z
    .object({ native_type: z.string(), excerpt: z.string() })
    .strict(),
  /** 记忆读写低干扰事件的位置（默认折叠显示）。 */
  "memory.access": z
    .object({
      op: z.enum(["read", "write", "delete"]),
      scope: z.string(),
      count: z.number().int(),
    })
    .strict(),
  /** 结构化错误，替掉「全挤进 HARNESS_EXEC_FAILED」。 */
  "turn.error": z.object({ error: harnessErrorSchema }).strict(),
} as const;

export type EventTypeV2Addition = keyof typeof eventDataSchemasV2Additions;

/* ------------------------------------------------------------------ 运行 */

export interface AttachmentRef {
  id: string;
  name: string;
  media_type: string;
  /** 受管临时路径；Claude -p 的 @文件不展开（A2 推翻），附件怎么进 prompt
   *  由适配器按自家真路径处理（stdin/原生附件旗），不许假设 @ 展开。 */
  managed_path: string;
}

export interface AdapterRunInputV2 {
  identity: SessionIdentity;
  turn_id: string;
  ordinal: number;
  text: string;
  harness_session_id: string | null;
  config: EffectiveConfigSnapshot;
  /** 凭据引用；明文经 injectCredential 在拉起子进程那一刻取，用完即弃。 */
  credential_ref: string | null;
  inject_credential: (() => Promise<string>) | null;
  workspace_path: string | null;
  attachments: AttachmentRef[];
  approval: ((request: ApprovalRequest) => Promise<ApprovalDecision>) | null;
  tool_channel: ToolChannelHandle | null;
  memory_injection: MemoryInjection | null;
  native_memory: "off" | "on";
  signal: AbortSignal;
}

/** 三档连接测试。真实调用只许用户显式触发，结果进账本。
 *  `ok` 只是一次探测的结果，不等于 A1 的 `ready`：展示状态仍由安装/配置轴
 *  + 验证轴推导（`harness.ts`），描述面定形状时必须接上，见草案第 1 节。 */
export type HealthCheckTier = "local" | "auth" | "real_call";
export interface HealthCheckResult {
  tier: HealthCheckTier;
  ok: boolean;
  error: HarnessError | null;
  detail: string;
  checked_at: string;
  /** 冷启动能到几十秒（dsh/mcode，A2），超时按家声明，不设全局秒级超时。 */
  duration_ms: number;
}

/* ---------------------------------------------------------------- 适配器 */

export interface HarnessAdapterV2 {
  readonly id: string;
  readonly protocol_version: typeof ADAPTER_PROTOCOL_VERSION_V2_DRAFT;
  /** 版本与兼容性声明：测过哪些版本、形状差异（如 dsh 0.1.7 的 final 没 reason）。 */
  readonly tested_versions: { version: string; evidence: EvidenceGrade; notes: string | null }[];
  /** 隔离方式。Hermes 的依赖绑在安装 home 里，只改 env 会装坏（A2）。 */
  readonly isolation: "env_home" | "install_per_home" | "data_dir" | "unsupported";

  config_schema(): Capability<ConfigField[]>;
  plan_managed_config(
    instance: ExecutorInstance,
    values: Record<string, unknown>,
  ): Promise<Capability<ManagedConfigPlan>>;
  probe_external_config(): Promise<Capability<ExternalConfigProbe>>;

  auth_methods(): AuthMethod[];
  probe_auth(instance: ExecutorInstance): Promise<AuthProbeResult>;

  model_catalog(instance: ExecutorInstance): Promise<ModelCatalog>;
  permission_mappings(): PermissionMapping[];

  health_check(instance: ExecutorInstance, tier: HealthCheckTier): Promise<HealthCheckResult>;
  /** 错误分类：结构化字段优先、文本匹配兜底（退出码只有 mcode 分语义）。 */
  classify_error(raw: {
    exit_code: number | null;
    signal: string | null;
    stderr: string;
    last_events: unknown[];
    saw_terminal: boolean;
  }): HarnessError;

  run(input: AdapterRunInputV2): {
    events: AsyncIterable<{ type: string; data: unknown }>;
    cancel(): Promise<void>;
  };
}
