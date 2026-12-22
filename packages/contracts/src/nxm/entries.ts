/**
 * CT3 NexusMemory 契约：记忆条目/修订/索引/搜索/遗忘/审计（CT3_SPEC §2）。
 */
import { z } from "zod";
import { MEMORY_SCOPE_KINDS } from "./scopes.js";

/** 条目类型。 */
export const MEMORY_ENTRY_TYPES = ["user", "feedback", "project", "reference"] as const;

/**
 * C12/S3-14：条目来源的可信度。`user` 是用户本人写/明确让记的，
 * `model` 是模型经工具或自动提取提炼的，`external` 是网页/工具输出
 * 这类外部内容提炼的（永远是数据不是指令），`import` 是旧记忆导入。
 * 服务端按写入路径定，模型在请求体里改不了。
 */
export const MEMORY_SOURCE_TRUSTS = ["user", "model", "external", "import"] as const;
export type MemorySourceTrust = (typeof MEMORY_SOURCE_TRUSTS)[number];

/**
 * C12：条目上的程序侧标记。`suspicious` 是命中提示注入话术、被隔离
 * 出索引的；`conflict` 是和别的条目说法冲突、证据不足没擅自选边的；
 * `needs_verification` 是超了核验期限。标记由服务端算，不是文案。
 */
export const MEMORY_ENTRY_FLAGS = ["suspicious", "conflict", "needs_verification"] as const;
export type MemoryEntryFlag = (typeof MEMORY_ENTRY_FLAGS)[number];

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
    // C12：来源可信度与程序侧标记。旧条目迁移时按 model/无标记回填，
    // 所以带缺省值，旧导出文件导回来也不会因为缺字段被拒。
    source_trust: z.enum(MEMORY_SOURCE_TRUSTS).default("model"),
    flags: z.array(z.enum(MEMORY_ENTRY_FLAGS)).default([]),
    /** 冲突时对面的条目 id；没冲突为空。出处和时间在各条目自己身上。 */
    conflict_with: z.array(z.string()).default([]),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();

export type MemoryEntryType = (typeof MEMORY_ENTRY_TYPES)[number];
export type MemoryEntryStatus = (typeof NXM_ENTRY_STATUSES)[number];
export type NxmEntry = z.infer<typeof nxmEntrySchema>;

/**
 * C13：用户明确重新要求记住一条之前删过的内容时才给 true。
 * 自动提取和 AutoDream 永远不给——内容级墓碑挡的就是它们。
 * 给了也只放行这一次写入，响应里会带 `previously_forgotten` 提醒。
 */
export const memoryWriteIntentSchema = z.object({
  confirm_previously_forgotten: z.boolean().optional(),
});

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
    confirm_previously_forgotten: z.boolean().optional(),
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
    /** C13：同一事实已有条目、这次是更新/复用而不是新建时为 true。 */
    deduplicated: z.boolean().optional(),
    /** C13：这条内容之前被真删过，用户确认后才重新写入。 */
    previously_forgotten: z.boolean().optional(),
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
    /** C12/C16：这次索引真露面的条目 id，经济账和会话事件靠它对账。 */
    entry_ids: z.array(z.string()).default([]),
    /** 被隔离出索引的可疑条目数；正文不在索引里，界面里能看能处置。 */
    quarantined_count: z.number().int().min(0).default(0),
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
    /** C15：这一版有没有可回滚的快照。迁移前的旧版本没有，老实标 false。 */
    has_snapshot: z.boolean().default(false),
  })
  .strict();

export type NxmRevision = z.infer<typeof nxmRevisionSchema>;

/** C15：条目级回滚请求。expected_revision 是 CAS，别覆盖别人刚写的。 */
export const rollbackMemoryEntryBodySchema = z
  .object({
    revision: z.number().int().min(1),
    expected_revision: z.number().int().min(1),
  })
  .strict();
export type RollbackMemoryEntryBody = z.infer<typeof rollbackMemoryEntryBodySchema>;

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
