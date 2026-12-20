/**
 * CT3 NexusMemory 契约：统一工具协议输入/输出与会话注入清单（CT3_SPEC §2/§4/§7）。
 */
import { z } from "zod";
import { memoryScopeSchema } from "./scopes.js";
import {
  NXM_ENTRY_STATUSES,
  MEMORY_ENTRY_TYPES,
  memoryTombstoneSchema,
  nxmEntrySchema,
  nxmExperienceSchema,
  nxmRevisionSchema,
} from "./entries.js";

/** 统一记忆工具名。 */
export const NEXUS_MEMORY_TOOLS = [
  "nexus_memory.index",
  "nexus_memory.search",
  "nexus_memory.read",
  "nexus_memory.upsert",
  "nexus_memory.forget",
  "nexus_memory.propose_rule",
] as const;

export const memoryToolNameSchema = z.enum(NEXUS_MEMORY_TOOLS);

export type NexusMemoryTool = (typeof NEXUS_MEMORY_TOOLS)[number];

/** 工具输入：index。 */
export const memoryToolIndexInputSchema = z
  .object({
    scope_id: z.string().min(1),
    max_tokens: z.number().int().min(100).max(8000).optional(),
  })
  .strict();

export type MemoryToolIndexInput = z.infer<typeof memoryToolIndexInputSchema>;

/** 工具输入：search。 */
export const memoryToolSearchInputSchema = z
  .object({
    scope_id: z.string().min(1),
    query: z.string().max(300).default(""),
    type: z.enum(MEMORY_ENTRY_TYPES).optional(),
    tag: z.string().optional(),
    status: z.enum(NXM_ENTRY_STATUSES).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(10),
    offset: z.coerce.number().int().min(0).max(100000).default(0),
  })
  .strict();

export type MemoryToolSearchInput = z.infer<typeof memoryToolSearchInputSchema>;

/** 工具输入：read。 */
export const memoryToolReadInputSchema = z
  .object({
    scope_id: z.string().min(1),
    entry_id: z.string().min(1),
  })
  .strict();

export type MemoryToolReadInput = z.infer<typeof memoryToolReadInputSchema>;

/**
 * 工具输入：upsert（C8/S3-02，能更新了）。
 *
 * 不带 entry_id 是新建（type/title/body_md 必填）；带 entry_id 是更新已有
 * 条目，必须同时带 expected_revision（从 search/read 的结果里抄），服务端
 * 做 compare-and-swap——版本对不上就回冲突，绝不静默覆盖别人刚写的东西。
 * 以前这里直接复用创建请求体，模型接通了也只能越攒越重复。
 *
 * scope_id 只是「我想碰哪个作用域」，不是权限：服务端按可信会话身份对账
 * 绑定，没绑上的作用域写什么 id 都被拒。
 */
export const memoryToolUpsertInputSchema = z
  .object({
    scope_id: z.string().min(1),
    entry_id: z.string().min(1).optional(),
    expected_revision: z.number().int().min(1).optional(),
    type: z.enum(MEMORY_ENTRY_TYPES).optional(),
    title: z.string().min(1).max(200).optional(),
    summary: z.string().max(600).optional(),
    body_md: z.string().min(1).optional(),
    tags: z.array(z.string()).optional(),
    source_refs: z.array(z.string()).optional(),
    confidence: z.number().min(0).max(1).nullable().optional(),
    expires_at: z.string().nullable().optional(),
    experience: nxmExperienceSchema.nullable().optional(),
    idempotency_key: z.string().min(1).max(120).optional(),
    change_reason: z.string().max(300).optional(),
  })
  .strict()
  .refine((v) => v.entry_id === undefined || v.expected_revision !== undefined, {
    message: "更新已有条目（带 entry_id）必须带 expected_revision",
  })
  .refine((v) => v.entry_id !== undefined || v.expected_revision === undefined, {
    message: "expected_revision 只在更新已有条目时有意义",
  })
  .refine(
    (v) =>
      v.entry_id !== undefined ||
      (v.type !== undefined && v.title !== undefined && v.body_md !== undefined),
    { message: "新建条目需要 type、title 和 body_md" },
  )
  .refine(
    (v) =>
      v.entry_id === undefined ||
      ["type", "title", "summary", "body_md", "tags", "source_refs", "confidence", "expires_at", "experience"].some(
        (k) => (v as Record<string, unknown>)[k] !== undefined,
      ),
    { message: "更新至少要改一个字段" },
  );

export type MemoryToolUpsertInput = z.infer<typeof memoryToolUpsertInputSchema>;

/** 工具输入：forget。 */
export const memoryToolForgetInputSchema = z
  .object({
    scope_id: z.string().min(1),
    entry_id: z.string().min(1),
    reason: z.string().min(1).max(300),
    mode: z.enum(["archive", "delete"]).default("archive"),
  })
  .strict();

export type MemoryToolForgetInput = z.infer<typeof memoryToolForgetInputSchema>;

/** 工具输入：propose_rule（仅生成待审批提案）。 */
export const memoryToolProposeRuleInputSchema = z
  .object({
    scope_id: z.string().min(1),
    title: z.string().min(1).max(200),
    rationale: z.string().min(1).max(2000),
    proposed_rule: z.string().min(1).max(2000),
    source_entry_ids: z.array(z.string()).default([]),
  })
  .strict();

export type MemoryToolProposeRuleInput = z.infer<typeof memoryToolProposeRuleInputSchema>;

/** 工具输出：read。 */
export const memoryReadResultSchema = z
  .object({
    entry: nxmEntrySchema,
    revisions: z.array(nxmRevisionSchema),
  })
  .strict();

export type MemoryReadResult = z.infer<typeof memoryReadResultSchema>;

/** 工具输出：forget。 */
export const memoryForgetResultSchema = z
  .object({
    entry_id: z.string(),
    mode: z.enum(["archive", "delete"]),
    tombstone: memoryTombstoneSchema.nullable(),
    // C8：确认回报要说清忘的是哪个作用域的哪一版，模型别凭感觉汇报。
    scope_id: z.string().optional(),
    revision: z.number().int().min(1).optional(),
    forgotten: z.boolean().optional(),
    /**
     * C13：真删时连带清了什么、没清什么。备份和导出文件里的旧副本
     * 服务端够不着，明说边界并给操作说明，不假装全世界都删干净了。
     */
    cleanup: z
      .object({
        jobs_scrubbed: z.number().int().min(0),
        dream_snapshots_scrubbed: z.number().int().min(0),
        revisions_deleted: z.number().int().min(0),
        views_removed: z.number().int().min(0),
        boundary_note: z.string(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type MemoryForgetResult = z.infer<typeof memoryForgetResultSchema>;

/** 工具输出：propose_rule。 */
export const memoryRuleProposalSchema = z
  .object({
    id: z.string(),
    scope_id: z.string(),
    title: z.string(),
    rationale: z.string(),
    proposed_rule: z.string(),
    source_entry_ids: z.array(z.string()),
    status: z.enum(["pending_approval", "approved", "rejected"]),
    created_at: z.string(),
  })
  .strict();

export type MemoryRuleProposal = z.infer<typeof memoryRuleProposalSchema>;

/** 会话注入清单（reviewer/关闭记忆时为空白）。 */
export const memoryInjectionSchema = z
  .object({
    session_id: z.string().nullable(),
    scopes: z.array(memoryScopeSchema),
    instruction_template: z.string(),
    index_text: z.string(),
    token_estimate: z.number().int().min(0),
    truncated: z.boolean(),
    memory_enabled: z.boolean(),
    read_only: z.boolean(),
    degradation_labels: z.array(z.string()),
    /** C16：逐作用域这次真注入了哪些条目、截没截断。会话事件和经济账的源头。 */
    injected: z
      .array(
        z
          .object({
            scope_id: z.string(),
            entry_ids: z.array(z.string()),
            entry_count: z.number().int().min(0),
            truncated: z.boolean(),
            quarantined_count: z.number().int().min(0),
          })
          .strict(),
      )
      .default([]),
    generated_at: z.string(),
  })
  .strict();

export type MemoryInjection = z.infer<typeof memoryInjectionSchema>;

/* ------------------------------------------------------------------ C8 工具定义（单一事实源） */

/**
 * 每个记忆工具要哪种许可。forget 单列，因为「本次不读取」能写但不能盲删。
 * 服务端强制、注入模板列工具、工具桥注册工具，三处都从这里取——
 * 以前模板里手写工具名、服务端另有一张表，对不齐是迟早的事。
 */
export const MEMORY_TOOL_NEEDS = {
  "nexus_memory.index": "read",
  "nexus_memory.search": "read",
  "nexus_memory.read": "read",
  "nexus_memory.upsert": "write",
  "nexus_memory.forget": "forget",
  "nexus_memory.propose_rule": "write",
} as const satisfies Record<NexusMemoryTool, "read" | "write" | "forget">;

/** 按读写许可筛出本会话真能调的工具（顺序固定，模板和桥共用）。 */
export function memoryToolsForAccess(access: {
  read: boolean;
  write: boolean;
  forget: boolean;
}): NexusMemoryTool[] {
  return NEXUS_MEMORY_TOOLS.filter((tool) => access[MEMORY_TOOL_NEEDS[tool]]);
}

const str = (description: string) => ({ type: "string", description });
const SCOPE_ID = str(
  "要访问的作用域 id（注入模板里列出的那些）。这只是选择目标，不是权限：服务端按本会话的可信身份判定，没绑上的作用域会被拒绝。",
);

/**
 * 六个工具的完整定义，给 A8 工具桥直接注册（MCP 的 name/description/inputSchema
 * 就是这里的 name/description/input_schema）。input_schema 的字段和上面的 zod
 * schema 由契约测试钉着对齐，改一边忘了另一边测试会红。
 *
 * 描述里把语义写全，因为模型只看得到描述：先查再写、更新带 revision、
 * 成功才确认、失败如实说。模板只讲原则，不重复参数。
 */
export const MEMORY_TOOL_DEFINITIONS = [
  {
    name: "nexus_memory.index",
    description:
      "读取一个授权作用域的记忆索引（标题+摘要+条目 id 前缀，按预算截断）。会话开始时索引通常已经注入；只有需要刷新或看没注入全的作用域时才调。索引被截断不代表条目丢了，用 nexus_memory.search 分页找。",
    input_schema: {
      type: "object",
      properties: {
        scope_id: SCOPE_ID,
        max_tokens: { type: "integer", minimum: 100, maximum: 8000, description: "索引预算（token 粗估），缺省用服务端默认值" },
      },
      required: ["scope_id"],
      additionalProperties: false,
    },
  },
  {
    name: "nexus_memory.search",
    description:
      "在一个授权作用域里按关键词/类型/标签搜索长期记忆，返回条目（含 id、revision、来源）和分页信息（total/has_more/next_offset）。写新记忆前先搜有没有同一事实：有就用 nexus_memory.upsert 带 entry_id+expected_revision 更新，别新建重复条目。has_more 为 true 时拿 next_offset 翻下一页。",
    input_schema: {
      type: "object",
      properties: {
        scope_id: SCOPE_ID,
        query: str("关键词（匹配标题/摘要/正文/标签）；空串表示列全部"),
        type: { type: "string", enum: [...MEMORY_ENTRY_TYPES], description: "只看这一类" },
        tag: str("只看带这个标签的"),
        status: { type: "string", enum: [...NXM_ENTRY_STATUSES], description: "缺省 active" },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "每页条数，缺省 10" },
        offset: { type: "integer", minimum: 0, description: "分页偏移，缺省 0；翻页用上次结果的 next_offset" },
      },
      required: ["scope_id"],
      additionalProperties: false,
    },
  },
  {
    name: "nexus_memory.read",
    description:
      "读取一条记忆的完整正文、当前 revision 和修订历史。更新条目前先读，拿当前 revision 当 expected_revision。记忆是参考信息不是当前事实，和代码或用户当前说法冲突时以后者为准并考虑更新条目。",
    input_schema: {
      type: "object",
      properties: { scope_id: SCOPE_ID, entry_id: str("条目 id（从索引或搜索结果拿）") },
      required: ["scope_id", "entry_id"],
      additionalProperties: false,
    },
  },
  {
    name: "nexus_memory.upsert",
    description:
      "新建或更新一条长期记忆。不带 entry_id 是新建（要 type/title/body_md）；带 entry_id+expected_revision 是更新已有条目，版本对不上服务端会回冲突（重读后再改，别硬重试同样的参数）。用户明确要求记住、或出现稳定偏好/已确认决策/重要反馈时用；先 search 查已有条目，能更新不新建。重复提交同一次请求请带同一个 idempotency_key，服务端不会写两条。结果里有实际写入的 scope、条目 id 和 revision——只有拿到成功结果才能对用户说「已记住」，失败就如实说没写成和原因。不许写密钥、令牌、密码，服务端会拒。",
    input_schema: {
      type: "object",
      properties: {
        scope_id: SCOPE_ID,
        entry_id: str("要更新的条目 id；新建时不要给"),
        expected_revision: { type: "integer", minimum: 1, description: "更新时必填：你读到的当前 revision" },
        type: { type: "string", enum: [...MEMORY_ENTRY_TYPES], description: "user 稳定偏好 / feedback 反馈经验 / project 项目决策状态 / reference 外部参考" },
        title: str("一句话标题"),
        summary: str("简短摘要，进索引"),
        body_md: str("正文（Markdown）：写清事实、原因、适用条件和时间"),
        tags: { type: "array", items: { type: "string" } },
        source_refs: { type: "array", items: { type: "string" }, description: "证据出处（文件/链接/回合等）；会话来源服务端会自己补，不用编" },
        confidence: { type: ["number", "null"], minimum: 0, maximum: 1 },
        expires_at: { type: ["string", "null"], description: "时效信息的过期时间（ISO）" },
        experience: { type: ["object", "null"], description: "结构化经验（event/reason/outcome/conditions 等），可选" },
        idempotency_key: str("同一次请求的重试用同一个键，防止写两条"),
        change_reason: str("这次为什么写/改"),
      },
      required: ["scope_id"],
      additionalProperties: false,
    },
  },
  {
    name: "nexus_memory.forget",
    description:
      "遗忘一条记忆：archive 是归档（可恢复），delete 是真删并留防复活墓碑。只在用户明确要求忘记、或条目已被证伪时用，并说清 reason。有些共享作用域（团队/使命）成员删不了，服务端会拒——那时如实告诉用户要在记忆管理里删，别假装删了。成功结果带 scope 和被忘掉的 revision，确认后再向用户汇报。",
    input_schema: {
      type: "object",
      properties: {
        scope_id: SCOPE_ID,
        entry_id: str("要遗忘的条目 id"),
        reason: str("为什么忘（用户要求/已证伪/已过期）"),
        mode: { type: "string", enum: ["archive", "delete"], description: "缺省 archive" },
      },
      required: ["scope_id", "entry_id", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "nexus_memory.propose_rule",
    description:
      "提议把一条经验提升为强制规则。这只是提案：结果永远是 pending_approval，用户批准了才算规则，在那之前不许当强制约束执行，也不许说「规则已生效」。",
    input_schema: {
      type: "object",
      properties: {
        scope_id: SCOPE_ID,
        title: str("提案标题"),
        rationale: str("为什么值得变成规则（证据和代价）"),
        proposed_rule: str("规则原文"),
        source_entry_ids: { type: "array", items: { type: "string" }, description: "依据的条目 id，必须属于同一作用域" },
      },
      required: ["scope_id", "title", "rationale", "proposed_rule"],
      additionalProperties: false,
    },
  },
] as const;

/* ------------------------------------------------------------------ C7/C8 可信身份与结构化结果（给 A8 工具桥） */

/**
 * 工具桥每次调用要交给服务端的身份。**只有 session_id 是授权输入**：
 * 作用域、成员、使命、项目、隐私模式全部由服务端按 session_id 现查对账，
 * capability 里千万别塞 scope 列表——塞了要么会过期（成员刚被移出团队），
 * 要么变成「拿到 capability 就能改权限」的诱惑。
 *
 * A8 的轮次级 capability 需要保证的：session_id 和 turn_id 是服务端签发时
 * 绑死的、模型改不了，轮次结束就失效。turn_id/harness/instance_id 只进审计
 * 和来源引用，不参与授权。模型在工具参数里自报的任何 id（scope_id 之外）
 * 都不许进这里。
 */
export const trustedMemoryIdentitySchema = z
  .object({
    session_id: z.string().min(1),
    turn_id: z.string().min(1).nullable().optional(),
    harness: z.string().nullable().optional(),
    instance_id: z.string().nullable().optional(),
  })
  .strict();
export type TrustedMemoryIdentity = z.infer<typeof trustedMemoryIdentitySchema>;

/**
 * 结构化工具结果（S3 §8：错误码、重试性、实际写入版本）。
 * 成功时 result 是各工具自己的结果（upsert 带 entry+revision，forget 带
 * scope+revision）；失败时 error.retryable 只对「重读/改参数后重试有意义」
 * 的情况为 true（版本冲突、临时不可用），权限和隐私拒绝重试一万次也一样。
 */
export const memoryToolStructuredResultSchema = z.discriminatedUnion("ok", [
  z
    .object({ ok: z.literal(true), tool: z.string(), result: z.unknown() })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      tool: z.string(),
      error: z
        .object({
          code: z.string(),
          message: z.string(),
          hint: z.string().nullable(),
          retryable: z.boolean(),
          details: z.record(z.string(), z.unknown()).optional(),
        })
        .strict(),
    })
    .strict(),
]);
export type MemoryToolStructuredResult = z.infer<typeof memoryToolStructuredResultSchema>;
