/**
 * CT4 Lead 周期规划契约（CT4_SPEC §2.1）。
 * 主控 Agent 每周期输出的结构化计划；`schema_version` 必须显式给出 1（不给默认值）。
 */
import { z } from "zod";
import { MEMORY_ENTRY_TYPES, nxmExperienceSchema } from "../nxm/entries.js";
import { createDecisionBodySchema } from "./decision.js";

/** Lead 周期评估状态。 */
export const LEAD_ASSESSMENT_STATUSES = ["on_track", "at_risk", "achieved", "blocked"] as const;
export type LeadAssessmentStatus = (typeof LEAD_ASSESSMENT_STATUSES)[number];

/** Lead 任务优先级。 */
export const LEAD_TASK_PRIORITIES = ["low", "medium", "high", "critical"] as const;
export type LeadTaskPriority = (typeof LEAD_TASK_PRIORITIES)[number];

/** 周期评估（含指标更新）。 */
export const leadAssessmentSchema = z
  .object({
    status: z.enum(LEAD_ASSESSMENT_STATUSES),
    progress_note: z.string().max(2000).default(""),
    metric_updates: z
      .array(
        z
          .object({
            name: z.string().min(1).max(120),
            current: z.string().max(300),
          })
          .strict(),
      )
      .default([]),
  })
  .strict();

export type LeadAssessment = z.infer<typeof leadAssessmentSchema>;

/** 计划任务（由 TeamWorker 落到团队任务板执行）。 */
export const leadTaskPlanSchema = z
  .object({
    key: z.string().min(1).max(40),
    title: z.string().min(1).max(200),
    description: z.string().min(1).max(20000),
    acceptance: z.string().max(20000).nullable().optional(),
    priority: z.enum(LEAD_TASK_PRIORITIES).default("medium"),
    depends_on: z.array(z.string().min(1).max(40)).max(64).default([]),
    assignee_member_id: z.string().min(1).max(120).nullable().optional(),
    writable_scope: z.array(z.string().min(1)).max(32).nullable().optional(),
    max_attempts: z.number().int().min(1).max(10).optional(),
  })
  .strict();

export type LeadTaskPlan = z.infer<typeof leadTaskPlanSchema>;

/** 周期记忆更新（经审核/敏感筛查后写入）。 */
export const leadMemoryUpdateSchema = z
  .object({
    type: z.enum(MEMORY_ENTRY_TYPES),
    title: z.string().min(1).max(200),
    summary: z.string().min(1).max(500),
    body_md: z.string().min(1).max(20000),
    tags: z.array(z.string()).default([]),
    experience: nxmExperienceSchema.nullable().optional(),
  })
  .strict();

export type LeadMemoryUpdate = z.infer<typeof leadMemoryUpdateSchema>;

/** 预算增额请求。 */
export const leadBudgetRequestSchema = z
  .object({
    amount_tokens: z.number().int().positive(),
    reason: z.string().min(1).max(1000),
  })
  .strict();

export type LeadBudgetRequest = z.infer<typeof leadBudgetRequestSchema>;

/** Lead 周期计划（模型必须显式输出 `schema_version: 1`）。 */
export const leadCyclePlanSchema = z
  .object({
    schema_version: z.literal(1),
    summary: z.string().min(1).max(2000),
    assessment: leadAssessmentSchema,
    tasks: z.array(leadTaskPlanSchema).max(20).default([]),
    decisions: z.array(createDecisionBodySchema).max(10).default([]),
    budget_increase_request: leadBudgetRequestSchema.nullable().default(null),
    memory_updates: z.array(leadMemoryUpdateSchema).max(10).default([]),
    next_wake_seconds: z.number().int().positive().nullable().default(null),
    complete: z.boolean().default(false),
  })
  .strict();

export type LeadCyclePlan = z.infer<typeof leadCyclePlanSchema>;
