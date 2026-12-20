/**
 * CT3 NexusMemory 契约：记忆条目/修订/索引/搜索/遗忘/审计（CT3_SPEC §2）。
 */
import { z } from "zod";
import { MEMORY_SCOPE_KINDS } from "./scopes.js";

/** 条目类型。 */
export const MEMORY_ENTRY_TYPES = ["user", "feedback", "project", "reference"] as const;

/** 条目状态。 */
export const NXM_ENTRY_STATUSES = ["active", "archived", "superseded"] as const;

/** 经验条目验证状态（CT4 §2.5）。 */
export const NXM_VALIDATION_STATUSES = ["unverified", "observed", "verified", "disputed"] as const;
export type NxmValidationStatus = (typeof NXM_VALIDATION_STATUSES)[number];

/** 结构化经验（CT4 §2.5；全部字段可选，取 null/缺省均可）。 */
export const nxmExperienceSchema = z
  .object({
    event: z.string().max(1000).nullable().optional(),
    reason: z.string().max(1000).nullable().optional(),
    outcome: z.string().max(1000).nullable().optional(),
    rule: z.string().max(2000).nullable().optional(),
    conditions: z.string().max(1000).nullable().optional(),
    counterexample: z.string().max(1000).nullable().optional(),
    validation_status: z.enum(NXM_VALIDATION_STATUSES).optional(),
    confidence: z.number().min(0).max(1).nullable().optional(),
    expires_at: z.string().nullable().optional(),
    superseded_by: z.string().nullable().optional(),
  })
  .strict();

export type NxmExperience = z.infer<typeof nxmExperienceSchema>;

/** 访问动作（审计用）。 */
export const MEMORY_ACCESS_ACTIONS = [
  "index",
  "search",
  "read",
  "upsert",
  "forget",
  "propose_rule",
  "export",
  "import",
  "manage",
] as const;

/** 访问结果（审计用）。 */
export const MEMORY_ACCESS_RESULTS = ["allowed", "denied", "not_found", "conflict"] as const;

/** 访问者种类（审计用）。 */
export const MEMORY_ACTOR_KINDS = ["owner", "session", "agent", "reviewer", "tool"] as const;

/** 记忆条目（视图）。 */
export const nxmEntrySchema = z
  .object({
    id: z.string(),
    scope_id: z.string(),
    type: z.enum(MEMORY_ENTRY_TYPES),
    title: z.string().min(1).max(200),
    summary: z.string().max(600),
    body_md: z.string().min(1),
    status: z.enum(NXM_ENTRY_STATUSES),
    revision: z.number().int().min(1),
    tags: z.array(z.string()),
    source_refs: z.array(z.string()),
    confidence: z.number().min(0).max(1).nullable(),
    verified_at: z.string().nullable(),
    expires_at: z.string().nullable(),
    // CT4 §2.5：结构化经验；为兼容旧服务端输出先设为可选（BE-02 后始终输出）。
    experience: nxmExperienceSchema.nullable().optional(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();

export type MemoryEntryType = (typeof MEMORY_ENTRY_TYPES)[number];
export type MemoryEntryStatus = (typeof NXM_ENTRY_STATUSES)[number];
export type NxmEntry = z.infer<typeof nxmEntrySchema>;

/** 写入（upsert）请求体。 */
export const nxmCreateMemoryEntryBodySchema = z
  .object({
    scope_id: z.string().min(1),
    type: z.enum(MEMORY_ENTRY_TYPES),
    title: z.string().min(1).max(200),
    summary: z.string().max(600).default(""),
    body_md: z.string().min(1),
    tags: z.array(z.string()).default([]),
    source_refs: z.array(z.string()).default([]),
    confidence: z.number().min(0).max(1).nullable().optional(),
    expires_at: z.string().nullable().optional(),
    experience: nxmExperienceSchema.nullable().optional(),
    idempotency_key: z.string().min(1).max(120).optional(),
    change_reason: z.string().max(300).optional(),
  })
  .strict();

export type NxmCreateMemoryEntryBody = z.infer<typeof nxmCreateMemoryEntryBodySchema>;

/** 更新请求体（乐观锁；至少一个非 expected_revision 字段）。 */
export const updateMemoryEntryBodySchema = z
  .object({
    expected_revision: z.number().int().min(1),
    title: z.string().min(1).max(200).optional(),
    summary: z.string().max(600).optional(),
    body_md: z.string().min(1).optional(),
    type: z.enum(MEMORY_ENTRY_TYPES).optional(),
    tags: z.array(z.string()).optional(),
    source_refs: z.array(z.string()).optional(),
    confidence: z.number().min(0).max(1).nullable().optional(),
    verified_at: z.string().nullable().optional(),
    expires_at: z.string().nullable().optional(),
    experience: nxmExperienceSchema.nullable().optional(),
    status: z.enum(NXM_ENTRY_STATUSES).optional(),
    change_reason: z.string().max(300).optional(),
    idempotency_key: z.string().min(1).max(120).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).some((k) => k !== "expected_revision"), {
    message: "至少需要一个非 expected_revision 的更新字段",
  });

export type UpdateMemoryEntryBody = z.infer<typeof updateMemoryEntryBodySchema>;

/** upsert 结果。 */
export const upsertEntryResultSchema = z
  .object({
    entry: nxmEntrySchema,
    created: z.boolean(),
    revision: z.number().int().min(1),
  })
  .strict();

export type UpsertEntryResult = z.infer<typeof upsertEntryResultSchema>;

/** 索引视图（可重建 Markdown 的来源）。 */
export const memoryIndexSchema = z
  .object({
    scope_id: z.string(),
    kind: z.enum(MEMORY_SCOPE_KINDS),
    content: z.string(),
    truncated: z.boolean(),
    token_estimate: z.number().int().min(0),
    entry_count: z.number().int().min(0),
    generated_at: z.string(),
  })
  .strict();

export type MemoryIndex = z.infer<typeof memoryIndexSchema>;

/** 搜索查询。 */
export const memorySearchQuerySchema = z
  .object({
    query: z.string().max(300).default(""),
    type: z.enum(MEMORY_ENTRY_TYPES).optional(),
    tag: z.string().optional(),
    status: z.enum(NXM_ENTRY_STATUSES).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(10),
    // C8：真分页。以前服务端把 offset 写死 0，超一页的条目模型永远翻不到。
    offset: z.coerce.number().int().min(0).max(100000).optional(),
  })
  .strict();

export type MemorySearchQuery = z.infer<typeof memorySearchQuerySchema>;

/** 搜索结果。 */
export const memorySearchResultSchema = z
  .object({
    scope_id: z.string(),
    // 条目带 revision 和 source_refs，模型能拿着 revision 直接走 upsert 更新。
    items: z.array(nxmEntrySchema),
    total: z.number().int().min(0),
    offset: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).optional(),
    has_more: z.boolean().optional(),
    /** 下一页的 offset；没下一页为 null。 */
    next_offset: z.number().int().min(0).nullable().optional(),
  })
  .strict();

export type MemorySearchResult = z.infer<typeof memorySearchResultSchema>;

/** 条目修订记录。 */
export const nxmRevisionSchema = z
  .object({
    id: z.string(),
    entry_id: z.string(),
    revision: z.number().int().min(1),
    change_reason: z.string(),
    changed_by: z.string(),
    content_hash: z.string(),
    created_at: z.string(),
  })
  .strict();

export type NxmRevision = z.infer<typeof nxmRevisionSchema>;

/** 遗忘请求体。 */
export const forgetEntryBodySchema = z
  .object({
    reason: z.string().min(1).max(300),
    mode: z.enum(["archive", "delete"]).default("archive"),
  })
  .strict();

export type ForgetEntryBody = z.infer<typeof forgetEntryBodySchema>;

/** 遗忘墓碑（防复活）。 */
export const memoryTombstoneSchema = z
  .object({
    id: z.string(),
    scope_id: z.string(),
    entry_id: z.string(),
    entry_revision: z.number().int().min(1),
    reason: z.string(),
    created_at: z.string(),
  })
  .strict();

export type MemoryTombstone = z.infer<typeof memoryTombstoneSchema>;

/** 访问审计事件（不含明文正文）。 */
export const memoryAccessEventSchema = z
  .object({
    id: z.string(),
    actor_kind: z.enum(MEMORY_ACTOR_KINDS),
    actor_id: z.string(),
    action: z.enum(MEMORY_ACCESS_ACTIONS),
    scope_id: z.string().nullable(),
    entry_id: z.string().nullable(),
    result: z.enum(MEMORY_ACCESS_RESULTS),
    detail: z.string().nullable(),
    created_at: z.string(),
  })
  .strict();

export type MemoryAccessEvent = z.infer<typeof memoryAccessEventSchema>;
