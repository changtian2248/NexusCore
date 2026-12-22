/**
 * C15/C16：文本视图手改、记忆经济账与批量清理的契约。
 *
 * 经济账的纪律写进形状里：注入的 Token 数是**估计**（按家校准，
 * 字段名就带 estimate），后台成本和缓存数字来自预算账本收据，
 * 是真数。两者不许混成一个含糊的 total 让用户以为都测准了。
 */
import { z } from "zod";
import { MEMORY_ENTRY_FLAGS, MEMORY_ENTRY_TYPES, MEMORY_SOURCE_TRUSTS } from "./entries.js";

/** 一个被手改过的 topic 视图。SQLite 仍是权威，改动等用户显式处置。 */
export const memoryViewEditSchema = z
  .object({
    scope_id: z.string(),
    entry_id: z.string(),
    path: z.string(),
    /** 库里当前版本；条目已归档/删除但视图被手改留着时为 null。 */
    current_revision: z.number().int().nullable(),
    current_title: z.string().nullable(),
    current_summary: z.string().nullable(),
    current_body_md: z.string().nullable(),
    /** 从手改文件里解析出来的内容；解析不出来就整份原文放 edited_body_md。 */
    edited_title: z.string().nullable(),
    edited_summary: z.string().nullable(),
    edited_body_md: z.string(),
    parseable: z.boolean(),
    detected_at: z.string(),
  })
  .strict();
export type MemoryViewEdit = z.infer<typeof memoryViewEditSchema>;

export const memoryViewEditsResponseSchema = z
  .object({ edits: z.array(memoryViewEditSchema) })
  .strict();

/** 手改处置：import 走 CAS 写回库，discard 用库里版本覆盖文件。 */
export const resolveMemoryViewEditBodySchema = z
  .object({
    action: z.enum(["import", "discard"]),
    /** import 时必填：你看 diff 时库里的 revision，变了就冲突不覆盖。 */
    expected_revision: z.number().int().min(1).optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.action === "import" && data.expected_revision === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "import 时必须提供 expected_revision",
        path: ["expected_revision"],
      });
    }
  });
export type ResolveMemoryViewEditBody = z.infer<typeof resolveMemoryViewEditBodySchema>;

/** 逐家注入账。bytes 是真字节数，token 是估计，缓存来自账本收据。 */
export const memoryInjectionEconomySchema = z
  .object({
    harness: z.string(),
    turns: z.number().int().min(0),
    /** 真投了全份/增量/没投（缓存友好规划省下的那部分看得见）。 */
    deliveries: z
      .object({
        full: z.number().int().min(0),
        delta: z.number().int().min(0),
        none: z.number().int().min(0),
      })
      .strict(),
    injected_bytes: z.number().int().min(0),
    injected_token_estimate: z.number().int().min(0),
    /** 估计怎么算的（按家校准的系数说明），不冒充官方计数。 */
    token_estimate_note: z.string(),
    /** 这些轮次在账本里的缓存读取（供应商报的；没报就是 null）。 */
    cache_read_tokens: z.number().int().nullable(),
    cache_write_tokens: z.number().int().nullable(),
    /** 检索延迟：search/read/index 工具调用的服务端耗时中位数；没样本为 null。 */
    retrieval_median_ms: z.number().nullable(),
    retrieval_calls: z.number().int().min(0),
  })
  .strict();
export type MemoryInjectionEconomy = z.infer<typeof memoryInjectionEconomySchema>;

/** 每条记忆的使用账。「注入 50 次从没被读过」靠这张表找出来。 */
export const memoryEntryEconomySchema = z
  .object({
    entry_id: z.string(),
    scope_id: z.string(),
    type: z.enum(MEMORY_ENTRY_TYPES),
    title: z.string(),
    status: z.string(),
    source_trust: z.enum(MEMORY_SOURCE_TRUSTS),
    flags: z.array(z.enum(MEMORY_ENTRY_FLAGS)),
    injected_count: z.number().int().min(0),
    /** 被 read 工具真读过几次。search 命中不算引用，读了才算。 */
    cited_count: z.number().int().min(0),
    last_used_at: z.string().nullable(),
    /** 累计注入成本估计（索引行 Token × 注入次数）。 */
    injected_token_estimate: z.number().int().min(0),
    updated_at: z.string(),
  })
  .strict();
export type MemoryEntryEconomy = z.infer<typeof memoryEntryEconomySchema>;

export const memoryEconomySchema = z
  .object({
    generated_at: z.string(),
    /** 统计窗口起点；null = 有记录以来。 */
    since: z.string().nullable(),
    harnesses: z.array(memoryInjectionEconomySchema),
    entries: z.array(memoryEntryEconomySchema),
    /** 后台记忆（提取+整理）在预算账本里的真账，和账本页同源。 */
    background: z
      .object({
        receipts: z.number().int().min(0),
        settled_tokens: z.number().int().min(0),
        reserved_tokens: z.number().int().min(0),
        by_kind: z.array(
          z
            .object({
              kind: z.enum(["extract", "dream", "unknown"]),
              receipts: z.number().int().min(0),
              settled_tokens: z.number().int().min(0),
            })
            .strict(),
        ),
      })
      .strict(),
    /** 注入过不少次、一次没被读过的条目 id（批量清理的候选，不自动删）。 */
    unused_entry_ids: z.array(z.string()),
    quarantined_count: z.number().int().min(0),
    conflict_count: z.number().int().min(0),
  })
  .strict();
export type MemoryEconomy = z.infer<typeof memoryEconomySchema>;

/** 批量归档：只认显式 id 列表。服务端不替用户决定哪条没用。 */
export const archiveMemoryEntriesBodySchema = z
  .object({
    scope_id: z.string().min(1),
    entry_ids: z.array(z.string().min(1)).min(1).max(200),
    reason: z.string().min(1).max(300).default("经济账批量清理：长期注入但没被读过"),
  })
  .strict();
export type ArchiveMemoryEntriesBody = z.infer<typeof archiveMemoryEntriesBodySchema>;

export const archiveMemoryEntriesResultSchema = z
  .object({
    archived: z.array(z.string()),
    skipped: z.array(z.object({ entry_id: z.string(), reason: z.string() }).strict()),
  })
  .strict();
export type ArchiveMemoryEntriesResult = z.infer<typeof archiveMemoryEntriesResultSchema>;
