/**
 * CT4 NexusMemory NM3 自动化契约：自动提取 / AutoDream / 任务 / 设置（CT4_SPEC §2.6）。
 * 依赖方向：nxm/automation → ct/mission-budget（仅枚举 USAGE_SOURCES）与 nxm/entries，无循环。
 */
import { z } from "zod";
import { USAGE_SOURCES } from "../ct/mission-budget.js";
import { MEMORY_ENTRY_TYPES, nxmExperienceSchema } from "./entries.js";

/** 记忆后台任务类型。 */
export const MEMORY_JOB_KINDS = ["extract", "dream"] as const;
export type MemoryJobKind = (typeof MEMORY_JOB_KINDS)[number];

/** 记忆后台任务状态。 */
export const MEMORY_JOB_STATUSES = [
  "pending",
  "running",
  "completed",
  "failed",
  "cancelled",
  "skipped",
] as const;
export type MemoryJobStatus = (typeof MEMORY_JOB_STATUSES)[number];

/** AutoDream 运行状态。 */
export const MEMORY_DREAM_RUN_STATUSES = [
  "pending",
  "running",
  "completed",
  "failed",
  "cancelled",
] as const;
export type MemoryDreamRunStatus = (typeof MEMORY_DREAM_RUN_STATUSES)[number];

/** 记忆自动化设置（视图 / 存储结构，D-044 默认全部开启且不设额外限额）。 */
export const memoryAutomationSettingsSchema = z
  .object({
    extract_enabled: z.boolean(),
    dream_enabled: z.boolean(),
    dream_min_interval_hours: z.number().min(0),
    dream_min_sessions: z.number().int().min(1),
    dream_paused_scopes: z.array(z.string()),
    extract_harness: z.string().nullable(),
    extract_model: z.string().nullable(),
    dream_harness: z.string().nullable(),
    dream_model: z.string().nullable(),
    extract_instance_id: z.string().min(1).nullable().optional(),
    dream_instance_id: z.string().min(1).nullable().optional(),
    extract_reserve_tokens: z.number().int().min(0),
    dream_reserve_tokens: z.number().int().min(0),
    /**
     * C13：没有价值关键词时，攒够多少字才值得为提取起一次模型。
     * 以前写死 800，普通长回复每条都触发一次真实调用；现在可配，
     * 而且同会话的待提取回合会合并成一个任务，不为每条消息起模型。
     */
    extract_min_chars: z.number().int().min(200).max(100000).default(4000),
    /** C13：提取完成之后原文留多久（小时）。0 = 完成即清，默认就是 0。 */
    extract_raw_retention_hours: z.number().min(0).max(168).default(0),
  })
  .strict();

export type MemoryAutomationSettings = z.infer<typeof memoryAutomationSettingsSchema>;

/** 自动化默认值（与 CT4_SPEC §2.6 一致）。 */
export const MEMORY_AUTOMATION_DEFAULTS: MemoryAutomationSettings = Object.freeze({
  extract_enabled: true,
  dream_enabled: true,
  dream_min_interval_hours: 24,
  dream_min_sessions: 5,
  dream_paused_scopes: Object.freeze([]) as unknown as string[],
  extract_harness: null,
  extract_model: null,
  dream_harness: null,
  dream_model: null,
  extract_reserve_tokens: 50000,
  dream_reserve_tokens: 200000,
  extract_min_chars: 4000,
  extract_raw_retention_hours: 0,
});

/** 自动化设置补丁（所有字段可选，至少一个字段）。 */
export const memoryAutomationSettingsPatchSchema = z
  .object({
    extract_enabled: z.boolean().optional(),
    dream_enabled: z.boolean().optional(),
    dream_min_interval_hours: z.number().min(0).optional(),
    dream_min_sessions: z.number().int().min(1).optional(),
    dream_paused_scopes: z.array(z.string()).optional(),
    extract_harness: z.string().nullable().optional(),
    extract_model: z.string().nullable().optional(),
    dream_harness: z.string().nullable().optional(),
    dream_model: z.string().nullable().optional(),
    extract_instance_id: z.string().min(1).nullable().optional(),
    dream_instance_id: z.string().min(1).nullable().optional(),
    extract_reserve_tokens: z.number().int().min(0).optional(),
    dream_reserve_tokens: z.number().int().min(0).optional(),
    extract_min_chars: z.number().int().min(200).max(100000).optional(),
    extract_raw_retention_hours: z.number().min(0).max(168).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: "至少提供一个字段" });

export type MemoryAutomationSettingsPatch = z.infer<typeof memoryAutomationSettingsPatchSchema>;

/** 自动化设置响应。 */
export const memorySettingsResponseSchema = z
  .object({
    settings: memoryAutomationSettingsSchema,
    /**
     * C14：提取/整理到底配没配模型。没配就明说未配置、不运行——
     * 以前用户作用域默认跑 mock 还报「模拟整理完成」，那是假完成。
     * `source` 说清这家是设置里选的还是自动化默认执行器。
     */
    models: z
      .object({
        extract: z
          .object({
            configured: z.boolean(),
            harness: z.string().nullable(),
            model: z.string().nullable(),
            instance_id: z.string().nullable().optional(),
            source: z.enum(["settings", "automation_default", "none"]),
          })
          .strict(),
        dream: z
          .object({
            configured: z.boolean(),
            harness: z.string().nullable(),
            model: z.string().nullable(),
            instance_id: z.string().nullable().optional(),
            source: z.enum(["settings", "automation_default", "none"]),
          })
          .strict(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type MemorySettingsResponse = z.infer<typeof memorySettingsResponseSchema>;

/** 自动提取结果（模型输出；candidates 元素允许为 null，便于模型输出时跳过空项）。 */
export const memoryExtractResultSchema = z
  .object({
    candidates: z
      .array(
        z
          .object({
            type: z.enum(MEMORY_ENTRY_TYPES),
            title: z.string().min(1).max(200),
            summary: z.string().min(1).max(500),
            body_md: z.string().min(1).max(20000),
            tags: z.array(z.string()).default([]),
            experience: nxmExperienceSchema.nullable().optional(),
          })
          .strict()
          .nullable(),
      )
      .max(20)
      .default([]),
  })
  .strict();

export type MemoryExtractResult = z.infer<typeof memoryExtractResultSchema>;

/** AutoDream 整理计划（模型输出，应用前做 revision 校验）。 */
export const memoryDreamPlanSchema = z
  .object({
    summary: z.string().min(1).max(2000),
    merged: z
      .array(
        z
          .object({
            source_entry_ids: z.array(z.string()).min(1),
            type: z.enum(MEMORY_ENTRY_TYPES),
            title: z.string().min(1).max(200),
            summary: z.string().min(1).max(500),
            body_md: z.string().min(1).max(20000),
            tags: z.array(z.string()).default([]),
          })
          .strict(),
      )
      .max(10)
      .default([]),
    archived: z
      .array(
        z
          .object({
            entry_id: z.string(),
            reason: z.string().min(1).max(500),
          })
          .strict(),
      )
      .max(20)
      .default([]),
    conflicts: z
      .array(
        z
          .object({
            entry_ids: z.array(z.string()).min(1),
            note: z.string().min(1).max(1000),
          })
          .strict(),
      )
      .max(20)
      .default([]),
  })
  .strict();

export type MemoryDreamPlan = z.infer<typeof memoryDreamPlanSchema>;

/** 记忆后台任务（视图）。 */
export const memoryJobSchema = z
  .object({
    id: z.string(),
    kind: z.enum(MEMORY_JOB_KINDS),
    scope_id: z.string().nullable(),
    mission_id: z.string().nullable(),
    agent_id: z.string().nullable(),
    cycle_id: z.string().nullable(),
    status: z.enum(MEMORY_JOB_STATUSES),
    idempotency_key: z.string(),
    attempts: z.number().int(),
    max_attempts: z.number().int(),
    budget_entry_id: z.string().nullable(),
    result: z.record(z.unknown()).nullable(),
    error: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
    started_at: z.string().nullable(),
    ended_at: z.string().nullable(),
  })
  .strict();

export type MemoryJob = z.infer<typeof memoryJobSchema>;

/** AutoDream 运行报告（视图）。 */
export const memoryDreamReportSchema = z
  .object({
    summary: z.string(),
    created_entry_ids: z.array(z.string()),
    archived_entry_ids: z.array(z.string()),
    conflicts: z.array(
      z
        .object({
          entry_ids: z.array(z.string()),
          note: z.string(),
        })
        .strict(),
    ),
    skipped: z.array(z.string()),
    /** C14 第 2 步真收集了什么证据；旧报告没有，所以可选。 */
    evidence: z
      .object({
        entries_considered: z.number().int().min(0),
        stale_entry_ids: z.array(z.string()),
        conflict_entry_ids: z.array(z.string()),
        recent_session_ids: z.array(z.string()),
        unused_entry_ids: z.array(z.string()),
      })
      .strict()
      .nullable()
      .optional(),
    tokens: z.number().int().nullable(),
    // 报告用量来源：沿用 USAGE_SOURCES（包含 user_grant，实际后台调用只会产出 provider/estimate/unknown）。
    usage_source: z.enum(USAGE_SOURCES).nullable(),
    rollback: z
      .object({
        at: z.string(),
        restored: z.array(z.string()),
        archived: z.array(z.string()),
        skipped: z.array(z.string()),
      })
      .strict()
      .nullable(),
  })
  .strict();

export type MemoryDreamReport = z.infer<typeof memoryDreamReportSchema>;

/** AutoDream 运行记录（视图）。 */
export const memoryDreamRunSchema = z
  .object({
    id: z.string(),
    scope_id: z.string(),
    job_id: z.string(),
    status: z.enum(MEMORY_DREAM_RUN_STATUSES),
    report: memoryDreamReportSchema.nullable(),
    created_at: z.string(),
    started_at: z.string().nullable(),
    ended_at: z.string().nullable(),
    rolled_back_at: z.string().nullable(),
  })
  .strict();

export type MemoryDreamRun = z.infer<typeof memoryDreamRunSchema>;

/** 手动触发 AutoDream 请求体。 */
export const createDreamBodySchema = z
  .object({
    reason: z.string().min(1).max(500).optional(),
  })
  .strict();

export type CreateDreamBody = z.infer<typeof createDreamBodySchema>;

/** 手动触发 AutoDream 响应。 */
export const memoryDreamRunResponseSchema = z
  .object({
    dream_run: memoryDreamRunSchema,
  })
  .strict();

export type MemoryDreamRunResponse = z.infer<typeof memoryDreamRunResponseSchema>;

/** AutoDream 运行列表响应。 */
export const memoryDreamRunListResponseSchema = z
  .object({
    dream_runs: z.array(memoryDreamRunSchema),
  })
  .strict();

export type MemoryDreamRunListResponse = z.infer<typeof memoryDreamRunListResponseSchema>;

/** 记忆后台任务列表响应。 */
export const memoryJobsListResponseSchema = z
  .object({
    jobs: z.array(memoryJobSchema),
  })
  .strict();

export type MemoryJobsListResponse = z.infer<typeof memoryJobsListResponseSchema>;

/** 记忆后台任务查询（limit 默认 50）。 */
export const memoryJobsQuerySchema = z
  .object({
    kind: z.enum(MEMORY_JOB_KINDS).optional(),
    status: z.enum(MEMORY_JOB_STATUSES).optional(),
    scope_id: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict();

export type MemoryJobsQuery = z.infer<typeof memoryJobsQuerySchema>;
