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
      .max(50)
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
    /** B11：派给本周期新建的成员时写 new_members 里的 key，服务端解析。 */
    assignee_key: z.string().min(1).max(40).nullable().optional(),
    writable_scope: z.array(z.string().min(1).max(500)).max(32).nullable().optional(),
    max_attempts: z.number().int().min(1).max(10).optional(),
    /**
     * B12：主 Agent 在周期额度内自由分配的东西。budget_tokens 是这
     * 个任务的硬配额（唯一预算闸真拦），不是估算装饰；没给就只受
     * 使命/团队池约束。全部任务配额之和超过使命可用额度时计划被打回。
     */
    budget_tokens: z.number().int().positive().nullable().optional(),
    /** 重要任务（high/critical）必须附证据来源，没附服务端打回整份计划。 */
    evidence_sources: z.array(z.string().min(1).max(500)).max(10).default([]),
    /** work = 推进目标；exploration = 无活可干时的知识/技能探索（只极限探索策略收）。 */
    task_kind: z.enum(["work", "exploration"]).default("work"),
    /** 这条任务在回应哪些反馈（feedback_items id），回流对账用。 */
    feedback_ids: z.array(z.string().min(1).max(120)).max(20).default([]),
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
    tags: z.array(z.string().max(80)).max(32).default([]),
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

/**
 * B11：lead 自己组队。新成员默认继承 lead 的实例/执行器（同实例才
 * 有凭据可用），明写 instance_id/harness_id 才换家。授权（策略预设 +
 * 契约成员上限）和预算内直接生效，超出进审批收件箱，批准真建人。
 */
export const leadNewMemberSchema = z
  .object({
    key: z.string().min(1).max(40),
    name: z.string().min(1).max(80),
    /** 这个成员负责什么、为什么需要它。进 brief，也进审批面。 */
    brief: z.string().min(1).max(4000),
    instance_id: z.string().min(1).optional(),
    harness_id: z.string().min(1).max(80).optional(),
    model: z.string().max(120).nullable().optional(),
    effort: z.string().max(60).nullable().optional(),
    permission_mode: z.string().max(60).nullable().optional(),
    /** C2：成员自己的项目目录。父/团队工作区之外要用户审批，凭据目录直接拒。 */
    workspace_path: z.string().min(1).max(1000).nullable().optional(),
  })
  .strict();
export type LeadNewMember = z.infer<typeof leadNewMemberSchema>;

/**
 * B11：换绑申请。换模型/执行器是额度耗尽时的补救，默认进审批；
 * 契约 allow_autonomous_rebind 明写了才直接生效。换绑保留身份和
 * 记忆授权，新会话带任务摘要/成果引用初始化，不是空会话硬撑。
 */
export const leadRebindRequestSchema = z
  .object({
    member_id: z.string().min(1).max(120),
    harness_id: z.string().min(1).max(80),
    model: z.string().max(120).nullable().optional(),
    effort: z.string().max(60).nullable().optional(),
    permission_mode: z.string().max(60).nullable().optional(),
    instance_id: z.string().min(1).optional(),
    reason: z.string().min(1).max(1000),
  })
  .strict();
export type LeadRebindRequest = z.infer<typeof leadRebindRequestSchema>;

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
    new_members: z.array(leadNewMemberSchema).max(8).default([]),
    rebind_requests: z.array(leadRebindRequestSchema).max(8).default([]),
    /** B12：反对意见和替代方案。忠实执行者也要指出明显不合理之处（S2-13）。 */
    dissent: z.array(z.string().min(1).max(1000)).max(10).default([]),
    alternatives: z.array(z.string().min(1).max(1000)).max(10).default([]),
    /** lead 主动申请盲审（服务端按 C11 隔离核验决定真跑还是拒绝）。 */
    request_fresh_eyes: z.boolean().default(false),
    next_wake_seconds: z.number().int().positive().nullable().default(null),
    complete: z.boolean().default(false),
  })
  .strict();

export type LeadCyclePlan = z.infer<typeof leadCyclePlanSchema>;
