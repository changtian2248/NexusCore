/**
 * CT5 契约：软件内通知中心 / 会话记忆设置 / 记忆导出导入与规则提案处置 / 审查列表。
 * 依据 D-046 ①：通知仅做软件内通知与决策中心（不做 SMTP/Webhook，结构可扩展）。
 */
import { z } from "zod";
import { memoryScopeGrantSchema, memoryScopeSchema } from "./nxm/scopes.js";
import { nxmCreateMemoryEntryBodySchema, nxmEntrySchema } from "./nxm/entries.js";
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

/** 会话记忆模式：default 正常；read_only 本次不写入；disabled 本次不读取也不生成。 */
export const SESSION_MEMORY_MODES = ["default", "read_only", "disabled"] as const;
export type SessionMemoryMode = (typeof SESSION_MEMORY_MODES)[number];

/** 会话记忆模式 schema。 */
export const sessionMemoryModeSchema = z.enum(SESSION_MEMORY_MODES);

/** 会话记忆设置（视图）。 */
export const sessionMemorySettingsSchema = z
  .object({
    session_id: z.string(),
    mode: sessionMemoryModeSchema,
    extract_enabled: z.boolean(),
    updated_at: z.string(),
  })
  .strict();

export type SessionMemorySettings = z.infer<typeof sessionMemorySettingsSchema>;

/** 更新会话记忆设置请求体（至少提供一个字段）。 */
export const patchSessionMemorySettingsBodySchema = z
  .object({
    mode: sessionMemoryModeSchema.optional(),
    extract_enabled: z.boolean().optional(),
  })
  .strict()
  .refine((v) => v.mode !== undefined || v.extract_enabled !== undefined, {
    message: "至少需要 mode 或 extract_enabled 之一",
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
