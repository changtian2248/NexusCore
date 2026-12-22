/**
 * CT5 契约：软件内通知中心 / 会话记忆设置 / 记忆导出导入与规则提案处置 / 审查列表。
 * 依据 D-046 ①：通知仅做软件内通知与决策中心（不做 SMTP/Webhook，结构可扩展）。
 */
import { z } from "zod";
import { memoryScopeGrantSchema, memoryScopeSchema } from "./nxm/scopes.js";
import { MEMORY_ENTRY_TYPES, nxmCreateMemoryEntryBodySchema, nxmEntrySchema } from "./nxm/entries.js";
import { memoryRuleProposalSchema } from "./nxm/tools.js";
import { reviewFindingSchema, reviewRunSchema } from "./ct/review.js";

// ---------------------------------------------------------------------------
// 通知（软件内通知中心）
// ---------------------------------------------------------------------------

/** 通知状态。 */
export const NOTIFICATION_STATUSES = ["pending", "sent", "read", "failed"] as const;
export type NotificationStatus = (typeof NOTIFICATION_STATUSES)[number];

/** 通知状态 schema。 */
export const notificationStatusSchema = z.enum(NOTIFICATION_STATUSES);

/** 通知（视图）。 */
export const notificationViewSchema = z
  .object({
    id: z.string(),
    mission_id: z.string().nullable(),
    kind: z.string(),
    target: z.string(),
    payload: z.record(z.string(), z.unknown()),
    status: notificationStatusSchema,
    attempts: z.number().int().min(0),
    created_at: z.string(),
    updated_at: z.string(),
    sent_at: z.string().nullable(),
  })
  .strict();

export type NotificationView = z.infer<typeof notificationViewSchema>;

/** 通知列表查询。 */
export const notificationListQuerySchema = z
  .object({
    unread: z.enum(["1", "0", "true", "false"]).optional(),
    mission_id: z.string().min(1).optional(),
    /** 按通知 kind 精确匹配或前缀匹配（如 team. 或 quota.）。 */
    kind: z.string().min(1).max(100).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict();

export type NotificationListQuery = z.infer<typeof notificationListQuerySchema>;

/** 通知列表响应。 */
export const notificationListResponseSchema = z
  .object({
    notifications: z.array(notificationViewSchema),
    unread_count: z.number().int().min(0),
  })
  .strict();

export type NotificationListResponse = z.infer<typeof notificationListResponseSchema>;

/** 标记单条通知已读响应。 */
export const notificationReadResponseSchema = z
  .object({
    notification: notificationViewSchema,
  })
  .strict();

export type NotificationReadResponse = z.infer<typeof notificationReadResponseSchema>;

/** 全部标记已读响应。 */
export const notificationReadAllResponseSchema = z
  .object({
    updated: z.number().int().min(0),
  })
  .strict();

export type NotificationReadAllResponse = z.infer<typeof notificationReadAllResponseSchema>;

// ---------------------------------------------------------------------------
// 会话记忆设置（本次不读取 / 完全无记忆 / 本次不生成 / 恢复）
// ---------------------------------------------------------------------------

/**
 * 会话记忆模式（C9：读和写分开，文案与服务端行为必须一致）。
 * - default：可读可写，回合后可自动提取；
 * - no_read（本次不读取）：不注入索引、不给检索工具，服务端拒绝 index/search/read；
 *   写入仍允许（除非 extract_enabled=false，自动提取也会停），删除不允许——看不见就不该盲删；
 * - read_only（本次不生成）：可读取，但不提取、不给写入工具，服务端拒绝 upsert/propose_rule/forget；
 * - disabled（完全无记忆）：两者都关。
 */
export const SESSION_MEMORY_MODES = ["default", "no_read", "read_only", "disabled"] as const;
export type SessionMemoryMode = (typeof SESSION_MEMORY_MODES)[number];

/** 模式 → 读写许可的唯一口径，服务端强制与界面文案都从这里取，别各写一份。 */
export function sessionMemoryAccess(mode: SessionMemoryMode): {
  read: boolean;
  write: boolean;
  forget: boolean;
} {
  switch (mode) {
    case "default":
      return { read: true, write: true, forget: true };
    case "no_read":
      return { read: false, write: true, forget: false };
    case "read_only":
      return { read: true, write: false, forget: false };
    case "disabled":
      return { read: false, write: false, forget: false };
  }
}

/** 会话记忆模式 schema。 */
export const sessionMemoryModeSchema = z.enum(SESSION_MEMORY_MODES);

/** 会话记忆设置（视图）。 */
export const sessionMemorySettingsSchema = z
  .object({
    session_id: z.string(),
    mode: sessionMemoryModeSchema,
    extract_enabled: z.boolean(),
    /** 私有会话：默认不进备份，也不应被其它智能体当普通历史读。旧行/旧夹具缺省 false。 */
    private: z.boolean().default(false),
    updated_at: z.string(),
  })
  .strict();

export type SessionMemorySettings = z.infer<typeof sessionMemorySettingsSchema>;

/** 更新会话记忆设置请求体（至少提供一个字段）。 */
export const patchSessionMemorySettingsBodySchema = z
  .object({
    mode: sessionMemoryModeSchema.optional(),
    extract_enabled: z.boolean().optional(),
    private: z.boolean().optional(),
  })
  .strict()
  .refine((v) => v.mode !== undefined || v.extract_enabled !== undefined || v.private !== undefined, {
    message: "至少需要 mode、extract_enabled 或 private 之一",
  });

export type PatchSessionMemorySettingsBody = z.infer<typeof patchSessionMemorySettingsBodySchema>;

/** 会话记忆设置响应。 */
export const sessionMemorySettingsResponseSchema = z
  .object({
    settings: sessionMemorySettingsSchema,
  })
  .strict();

export type SessionMemorySettingsResponse = z.infer<typeof sessionMemorySettingsResponseSchema>;

// ---------------------------------------------------------------------------
// C9 会话内记住/忘记、会话删除预览；C1 每会话凭据
// ---------------------------------------------------------------------------

/**
 * 会话内「记住」请求体。scope_id/type 可选：不给时服务端按会话绑定推断
 * （使命会话进使命作用域+project，其余进用户作用域+user）。
 * source_refs 由服务端写 session:<id>，客户端不能伪造来源。
 */
export const sessionRememberBodySchema = z
  .object({
    scope_id: z.string().min(1).optional(),
    type: z.enum(MEMORY_ENTRY_TYPES).optional(),
    title: z.string().min(1).max(200),
    content: z.string().min(1),
    tags: z.array(z.string()).max(20).optional(),
    idempotency_key: z.string().min(1).max(120).optional(),
  })
  .strict();
export type SessionRememberBody = z.infer<typeof sessionRememberBodySchema>;

/** 会话内「忘记」请求体：按作用域+条目遗忘，归档或真删由用户选。 */
export const sessionForgetBodySchema = z
  .object({
    scope_id: z.string().min(1),
    entry_id: z.string().min(1),
    reason: z.string().min(1).max(300).default("会话内显式忘记"),
    mode: z.enum(["archive", "delete"]).default("archive"),
  })
  .strict();
export type SessionForgetBody = z.infer<typeof sessionForgetBodySchema>;

/** 删除会话会连带清掉什么（预览与结果共用同一份计数，免得两处口径漂移）。 */
export const sessionDeletionCountsSchema = z
  .object({
    turns: z.number().int().min(0),
    events: z.number().int().min(0),
    /** source_refs 里引用了本会话/其回合的记忆条目数。 */
    memory_source_refs: z.number().int().min(0),
    /** payload 里带着本会话原文的记忆后台任务数（整条任务删除）。 */
    memory_jobs: z.number().int().min(0),
    /** 会话凭据数（一并吊销删除）。 */
    credentials: z.number().int().min(0),
    scope_grants: z.number().int().min(0),
  })
  .strict();
export type SessionDeletionCounts = z.infer<typeof sessionDeletionCountsSchema>;

export const sessionDeletionPreviewSchema = z
  .object({
    session_id: z.string(),
    title: z.string(),
    private: z.boolean(),
    mode: sessionMemoryModeSchema,
    counts: sessionDeletionCountsSchema,
    /** 非空 = 现在不能删（在跑、被团队/使命引用等），每条说清为什么。 */
    blockers: z.array(z.string()),
    /** 删完仍然留下的东西，如实告诉用户，不装全清了。 */
    retained: z.array(z.string()),
  })
  .strict();
export type SessionDeletionPreview = z.infer<typeof sessionDeletionPreviewSchema>;

export const deleteSessionBodySchema = z
  .object({
    /** true 时连派生记忆条目一起真删；默认只摘掉来源引用，条目本身留下。 */
    delete_derived_memories: z.boolean().default(false),
  })
  .strict();
export type DeleteSessionBody = z.infer<typeof deleteSessionBodySchema>;

export const sessionDeletionResultSchema = z
  .object({
    session_id: z.string(),
    deleted: z.literal(true),
    counts: sessionDeletionCountsSchema,
    derived_memories_deleted: z.number().int().min(0),
  })
  .strict();
export type SessionDeletionResult = z.infer<typeof sessionDeletionResultSchema>;

/**
 * 每会话凭据签发响应（C1）。credential 明文只在这一次响应里出现，
 * 服务端只存哈希；调用方不得落盘、不得进日志/argv/子进程环境明文。
 */
export const sessionCredentialResponseSchema = z
  .object({
    session_id: z.string(),
    credential_id: z.string(),
    credential: z.string(),
    scopes: z.array(z.string()),
    expires_at: z.string().nullable(),
  })
  .strict();
export type SessionCredentialResponse = z.infer<typeof sessionCredentialResponseSchema>;

// ---------------------------------------------------------------------------
// 记忆导出 / 导入、规则提案处置、授权列表
// ---------------------------------------------------------------------------

/** 记忆导出包。 */
export const memoryExportSchema = z
  .object({
    schema_version: z.literal(1),
    exported_at: z.string(),
    scope: memoryScopeSchema,
    entries: z.array(nxmEntrySchema),
  })
  .strict();

export type MemoryExport = z.infer<typeof memoryExportSchema>;

/** 记忆导入请求体（条目 scope_id 由服务端校验/覆写为 target_scope_id）。 */
export const memoryImportBodySchema = z
  .object({
    target_scope_id: z.string().min(1),
    entries: z.array(nxmCreateMemoryEntryBodySchema).max(500),
  })
  .strict();

export type MemoryImportBody = z.infer<typeof memoryImportBodySchema>;

/** 记忆导入响应。 */
export const memoryImportResponseSchema = z
  .object({
    created: z.number().int().min(0),
    updated: z.number().int().min(0),
    skipped: z.number().int().min(0),
    entries: z.array(nxmEntrySchema),
  })
  .strict();

export type MemoryImportResponse = z.infer<typeof memoryImportResponseSchema>;

/** 规则提案处置请求体（仅人工审批）。 */
export const respondMemoryRuleProposalBodySchema = z
  .object({
    decision: z.enum(["approve", "reject"]),
  })
  .strict();

export type RespondMemoryRuleProposalBody = z.infer<typeof respondMemoryRuleProposalBodySchema>;

/** 规则提案处置响应。 */
export const memoryRuleProposalResponseSchema = z
  .object({
    proposal: memoryRuleProposalSchema,
  })
  .strict();

export type MemoryRuleProposalResponse = z.infer<typeof memoryRuleProposalResponseSchema>;

/** 规则提案列表响应。 */
export const memoryRuleProposalListResponseSchema = z
  .object({
    proposals: z.array(memoryRuleProposalSchema),
  })
  .strict();

export type MemoryRuleProposalListResponse = z.infer<typeof memoryRuleProposalListResponseSchema>;

/** 记忆作用域授权列表响应。 */
export const memoryScopeGrantsResponseSchema = z
  .object({
    grants: z.array(memoryScopeGrantSchema),
  })
  .strict();

export type MemoryScopeGrantsResponse = z.infer<typeof memoryScopeGrantsResponseSchema>;

// ---------------------------------------------------------------------------
// 审查列表（使命工作空间 UI 用）
// ---------------------------------------------------------------------------

/** Fresh-Eyes 评审运行列表响应。 */
export const freshEyesListResponseSchema = z
  .object({
    review_runs: z.array(reviewRunSchema),
  })
  .strict();

export type FreshEyesListResponse = z.infer<typeof freshEyesListResponseSchema>;

/** 评审结论列表响应。 */
export const reviewFindingsResponseSchema = z
  .object({
    findings: z.array(reviewFindingSchema),
  })
  .strict();

export type ReviewFindingsResponse = z.infer<typeof reviewFindingsResponseSchema>;
