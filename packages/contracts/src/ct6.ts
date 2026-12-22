/**
 * CT6 契约：Agent 派生与显式继承 / 自我改进提案 / 使命洞察。
 * 依据 D-046 ②：派生保留成员身份，继承条目须显式选择，不复制权限与私有历史、不自动启用。
 * 依据 D-035 四层：skill/workflow/plugin/system，仅提案与人工审批，不自动应用。
 */
import { z } from "zod";
import { AGENT_MEMORY_SCOPES, agentSchema } from "./ct/agent.js";
import { BEHAVIOR_TENDENCIES } from "./ct/presets.js";

// ---------------------------------------------------------------------------
// Agent 派生与显式继承
// ---------------------------------------------------------------------------

/** Agent 派生继承记录（视图）。 */
export const agentInheritanceSchema = z
  .object({
    id: z.string(),
    source_agent_id: z.string(),
    target_agent_id: z.string(),
    mission_id: z.string().nullable(),
    inherited_entry_ids: z.array(z.string()),
    note: z.string().nullable(),
    created_at: z.string(),
  })
  .strict();

export type AgentInheritance = z.infer<typeof agentInheritanceSchema>;

/** 派生 Agent 请求体（沿用来历；不复制权限与私有历史，不自动启用）。 */
export const deriveAgentBodySchema = z
  .object({
    mission_id: z.string().min(1),
    name: z.string().min(1).max(80),
    behavior_tendency: z.enum(BEHAVIOR_TENDENCIES).optional(),
    memory_scope: z.enum(AGENT_MEMORY_SCOPES).optional(),
    inherit_entry_ids: z.array(z.string().min(1)).max(100).default([]),
    note: z.string().max(500).optional(),
    /**
     * B11：派生出来的人要能干活。给了绑定（或激活时给），激活就会
     * 真建会话、进使命团队、把选中的经验递进首轮交接；不给绑定就
     * 继承 lead 的实例/执行器。两边都没有时激活明确报错，不再是
     * 「只改状态字段」的假激活。
     */
    instance_id: z.string().min(1).optional(),
    harness_id: z.string().min(1).max(80).optional(),
    model: z.string().nullable().optional(),
    effort: z.string().nullable().optional(),
    permission_mode: z.string().nullable().optional(),
  })
  .strict();

/** B11：激活派生成员时可补绑定；不给就用派生时存的，再没有就继承 lead。 */
export const activateAgentBodySchema = z
  .object({
    instance_id: z.string().min(1).optional(),
    harness_id: z.string().min(1).max(80).optional(),
    model: z.string().nullable().optional(),
    effort: z.string().nullable().optional(),
    permission_mode: z.string().nullable().optional(),
  })
  .strict();
export type ActivateAgentBody = z.infer<typeof activateAgentBodySchema>;

export type DeriveAgentBody = z.infer<typeof deriveAgentBodySchema>;

/** 派生 Agent 响应（新成员默认 suspended，需显式启用）。 */
export const agentDeriveResponseSchema = z
  .object({
    agent: agentSchema,
    inheritance: agentInheritanceSchema,
  })
  .strict();

export type AgentDeriveResponse = z.infer<typeof agentDeriveResponseSchema>;

/** 显式启用派生 Agent 响应（suspended → active；B11 起带真会话和团队成员）。 */
export const agentActivateResponseSchema = z
  .object({
    agent: agentSchema,
    session_id: z.string().nullable().default(null),
    team_member_id: z.string().nullable().default(null),
  })
  .strict();

export type AgentActivateResponse = z.infer<typeof agentActivateResponseSchema>;

// ---------------------------------------------------------------------------
// 自我改进提案（四层：skill / workflow / plugin / system）
// ---------------------------------------------------------------------------

/** 改进提案层级。 */
export const IMPROVEMENT_LAYERS = ["skill", "workflow", "plugin", "system"] as const;
export type ImprovementLayer = (typeof IMPROVEMENT_LAYERS)[number];

/** 改进提案状态（仅人工审批，不自动应用）。 */
export const IMPROVEMENT_PROPOSAL_STATUSES = ["pending_approval", "approved", "rejected"] as const;
export type ImprovementProposalStatus = (typeof IMPROVEMENT_PROPOSAL_STATUSES)[number];

/** 改进提案（视图）。 */
export const improvementProposalSchema = z
  .object({
    id: z.string(),
    mission_id: z.string().nullable(),
    agent_id: z.string().nullable(),
    layer: z.enum(IMPROVEMENT_LAYERS),
    title: z.string(),
    rationale: z.string(),
    proposal: z.record(z.string(), z.unknown()),
    status: z.enum(IMPROVEMENT_PROPOSAL_STATUSES),
    reviewed_by: z.string().nullable(),
    reviewed_at: z.string().nullable(),
    review_note: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();

export type ImprovementProposal = z.infer<typeof improvementProposalSchema>;

/** 创建改进提案请求体（proposal 序列化后不得超过 64KB）。 */
export const createImprovementProposalBodySchema = z
  .object({
    mission_id: z.string().min(1).nullable().optional(),
    agent_id: z.string().min(1).nullable().optional(),
    layer: z.enum(IMPROVEMENT_LAYERS),
    title: z.string().min(1).max(200),
    rationale: z.string().min(1).max(4000),
    proposal: z.record(z.string(), z.unknown()),
  })
  .strict()
  .superRefine((value, ctx) => {
    const size = JSON.stringify(value.proposal).length;
    if (size > 65536) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["proposal"],
        message: "proposal 序列化后不得超过 65536 字符（64KB）",
      });
    }
  });

export type CreateImprovementProposalBody = z.infer<typeof createImprovementProposalBodySchema>;

/** 改进提案审批请求体（仅人工审批）。 */
export const respondImprovementProposalBodySchema = z
  .object({
    decision: z.enum(["approve", "reject"]),
    note: z.string().max(1000).optional(),
  })
  .strict();

export type RespondImprovementProposalBody = z.infer<typeof respondImprovementProposalBodySchema>;

/** 改进提案处置响应。 */
export const improvementProposalResponseSchema = z
  .object({
    proposal: improvementProposalSchema,
  })
  .strict();

export type ImprovementProposalResponse = z.infer<typeof improvementProposalResponseSchema>;

/** 改进提案列表响应。 */
export const improvementProposalListResponseSchema = z
  .object({
    proposals: z.array(improvementProposalSchema),
  })
  .strict();

export type ImprovementProposalListResponse = z.infer<typeof improvementProposalListResponseSchema>;

/** 改进提案列表查询。 */
export const improvementProposalListQuerySchema = z
  .object({
    status: z.enum(IMPROVEMENT_PROPOSAL_STATUSES).optional(),
    mission_id: z.string().min(1).optional(),
    layer: z.enum(IMPROVEMENT_LAYERS).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict();

export type ImprovementProposalListQuery = z.infer<typeof improvementProposalListQuerySchema>;

// ---------------------------------------------------------------------------
// 使命洞察（经验复盘 / 可观测性摘要）
// ---------------------------------------------------------------------------

const missionInsightCyclesSchema = z
  .object({
    total: z.number().int().min(0),
    completed: z.number().int().min(0),
    failed: z.number().int().min(0),
    cancelled: z.number().int().min(0),
    interrupted: z.number().int().min(0),
    running: z.number().int().min(0),
  })
  .strict();

const missionInsightTasksSchema = z
  .object({
    total: z.number().int().min(0),
    succeeded: z.number().int().min(0),
    failed: z.number().int().min(0),
    running: z.number().int().min(0),
    ready: z.number().int().min(0),
    blocked: z.number().int().min(0),
  })
  .strict();

const missionInsightBudgetSchema = z
  .object({
    used_tokens: z.number().int().min(0),
    reserved_tokens: z.number().int().min(0),
    unknown_usage_tokens: z.number().int().min(0),
    hard_limit_tokens: z.number().int().nullable(),
    available_tokens: z.number().int().nullable(),
  })
  .strict();

/** 使命洞察（视图）。 */
export const missionInsightsSchema = z
  .object({
    mission_id: z.string(),
    generated_at: z.string(),
    cycles: missionInsightCyclesSchema,
    tasks: missionInsightTasksSchema,
    budget: missionInsightBudgetSchema,
    memory_entries_count: z.number().int().min(0),
    review_runs_count: z.number().int().min(0),
    review_findings_count: z.number().int().min(0),
    pending_decisions_count: z.number().int().min(0),
    last_cycle_summary: z.string().nullable(),
  })
  .strict();

export type MissionInsights = z.infer<typeof missionInsightsSchema>;

/** 使命洞察响应。 */
export const missionInsightsResponseSchema = z
  .object({
    insights: missionInsightsSchema,
  })
  .strict();

export type MissionInsightsResponse = z.infer<typeof missionInsightsResponseSchema>;
