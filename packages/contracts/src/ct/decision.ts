/**
 * CT 决策契约（CT0_SPEC §3.5）。
 * 不 import `policy.ts`，避免循环依赖（`policy.ts` 反向 import `DECISION_KINDS`）。
 */
import { z } from "zod";

/** 决策类型。 */
export const DECISION_KINDS = [
  "approval",
  "budget_increase",
  "contract_change",
  "policy_change",
  "release",
  "other",
] as const;
export type DecisionKind = (typeof DECISION_KINDS)[number];

/** 决策状态。 */
export const DECISION_STATUSES = [
  "proposed",
  "pending",
  "approved",
  "rejected",
  "deferred",
  "expired",
  "canceled",
  "executed",
] as const;
export type DecisionStatus = (typeof DECISION_STATUSES)[number];

/** 决策回复类型。 */
export const DECISION_RESPONSES = [
  "approve",
  "reject",
  "defer",
  "request_more_info",
  "modify",
] as const;
export type DecisionResponseKind = (typeof DECISION_RESPONSES)[number];

/** 可逆性。 */
export const DECISION_REVERSIBILITIES = [
  "reversible",
  "partial",
  "irreversible",
  "unknown",
] as const;
export type DecisionReversibility = (typeof DECISION_REVERSIBILITIES)[number];

/** 决策选项。 */
export const decisionOptionSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1),
    description: z.string().default(""),
    // 模型常漏这个字段（第六阶段真测：lead 周期因此整轮作废），缺省 null。
    estimated_impact: z.string().nullable().default(null),
  })
  .strict();

export type DecisionOption = z.infer<typeof decisionOptionSchema>;

/** 决策（视图）。 */
export const decisionSchema = z
  .object({
    id: z.string(),
    mission_id: z.string(),
    cycle_id: z.string().nullable(),
    kind: z.enum(DECISION_KINDS),
    version: z.number().int().min(1),
    title: z.string().min(1),
    status: z.enum(DECISION_STATUSES),
    background: z.string(),
    why_now: z.string(),
    options: z.array(decisionOptionSchema),
    recommended_option_id: z.string().nullable(),
    risks: z.array(z.string()),
    reversibility: z.enum(DECISION_REVERSIBILITIES),
    cost_impact_tokens: z.number().int().nullable(),
    requested_by_agent_id: z.string().nullable(),
    expires_at: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
    resolved_at: z.string().nullable(),
  })
  .strict();

export type Decision = z.infer<typeof decisionSchema>;

/** 决策回复（视图）。 */
export const decisionResponseSchema = z
  .object({
    id: z.string(),
    decision_id: z.string(),
    response: z.enum(DECISION_RESPONSES),
    option_id: z.string().nullable(),
    conditions: z.string().nullable(),
    responded_by: z.string(),
    created_at: z.string(),
  })
  .strict();

export type DecisionResponse = z.infer<typeof decisionResponseSchema>;

/** 决策回复请求体。 */
export const decisionRespondBodySchema = z
  .object({
    response: z.enum(DECISION_RESPONSES),
    option_id: z.string().nullable().optional(),
    conditions: z.string().nullable().optional(),
    base_version: z.number().int().min(1).optional(),
    /** B3 部分批准：预算增额只批这么多（不许超过申请额，服务端夹紧）。缺省 = 全额。 */
    approved_amount_tokens: z.number().int().positive().optional(),
  })
  .strict();

export type DecisionRespondBody = z.infer<typeof decisionRespondBodySchema>;

/** 创建决策请求体（CT2 §1.3）。 */
export const createDecisionBodySchema = z
  .object({
    kind: z.enum(DECISION_KINDS),
    title: z.string().min(1).max(200),
    background: z.string().max(4000).default(""),
    why_now: z.string().max(2000).default(""),
    options: z.array(decisionOptionSchema).max(10).default([]),
    recommended_option_id: z.string().min(1).max(80).nullable().optional(),
    risks: z.array(z.string().min(1).max(300)).max(20).default([]),
    reversibility: z.enum(DECISION_REVERSIBILITIES).default("unknown"),
    cost_impact_tokens: z.number().int().min(0).nullable().optional(),
    requested_by_agent_id: z.string().nullable().optional(),
    expires_at: z.string().nullable().optional(),
    /** B10：被拒绝过的事复议必须附新证据，无新信息不许反复催促。 */
    new_evidence: z.string().max(2000).nullable().optional(),
    /** 这条决策拦着哪些任务；等待期间无关工作继续。 */
    dependent_task_ids: z.array(z.string()).max(50).optional(),
  })
  .strict();

export type CreateDecisionBody = z.infer<typeof createDecisionBodySchema>;

/** 决策列表查询（CT2 §1.3；status 省略 = 全部）。 */
export const decisionListQuerySchema = z
  .object({
    status: z.enum(DECISION_STATUSES).optional(),
  })
  .strict();

export type DecisionListQuery = z.infer<typeof decisionListQuerySchema>;
