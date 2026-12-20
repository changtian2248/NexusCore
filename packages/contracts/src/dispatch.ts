import { z } from "zod";
import { CAPABILITY_KEYS } from "./harness.js";
import { ISOLATION_MODES } from "./isolation.js";

/** 派单策略。 */
export const DISPATCH_STRATEGIES = [
  "balanced",
  "quality",
  "budget",
  "reserve_flagship",
  "manual",
] as const;
export type DispatchStrategy = (typeof DISPATCH_STRATEGIES)[number];

/** 自定义权重（三项和必须大于 0）。 */
export const dispatchWeightsSchema = z
  .object({
    quality: z.number().min(0),
    cost: z.number().min(0),
    speed: z.number().min(0),
  })
  .strict()
  .refine((w) => w.quality + w.cost + w.speed > 0, { message: "权重之和必须大于 0" });

export type DispatchWeights = z.infer<typeof dispatchWeightsSchema>;

/** 各策略默认权重。 */
export const DEFAULT_DISPATCH_WEIGHTS: Record<
  DispatchStrategy,
  { quality: number; cost: number; speed: number }
> = {
  balanced: { quality: 0.4, cost: 0.3, speed: 0.3 },
  quality: { quality: 0.7, cost: 0.1, speed: 0.2 },
  budget: { quality: 0.2, cost: 0.6, speed: 0.2 },
  reserve_flagship: { quality: 0.4, cost: 0.3, speed: 0.3 },
  manual: { quality: 0.4, cost: 0.3, speed: 0.3 },
};

/** 阻塞原因（code 为自由字符串，如 member_unavailable / harness_not_ready / budget_exceeded / excluded / manual / task_locked）。 */
export const dispatchBlockerSchema = z
  .object({
    code: z.string().min(1),
    message: z.string(),
  })
  .strict();

export type DispatchBlocker = z.infer<typeof dispatchBlockerSchema>;

/** 预计用量。 */
export const dispatchEstimateSchema = z
  .object({
    unknown_usage: z.boolean(),
    avg_tokens: z.number().nonnegative().nullable(),
    reserved_tokens: z.number().int().positive(),
  })
  .strict();

export type DispatchEstimate = z.infer<typeof dispatchEstimateSchema>;

/** 派单候选（可行与排除同构）。 */
export const dispatchCandidateSchema = z
  .object({
    member_id: z.string(),
    name: z.string(),
    role: z.enum(["lead", "member"]),
    harness_id: z.string(),
    harness_slot: z.string().nullable(),
    harness_profile: z.string().nullable(),
    model: z.string().nullable(),
    effort: z.string().nullable(),
    permission_mode: z.string().nullable(),
    profile_key: z.string(),
    score: z.number(),
    feasible: z.boolean(),
    reasons: z.array(z.string()),
    blockers: z.array(dispatchBlockerSchema),
    /**
     * A1：不阻塞派单、但必须给用户看的警告（模拟执行器、未验证、显式放行的未验证能力）。
     * 可选只是为了不破坏 v1 旧夹具，服务端恒提供。
     */
    warnings: z.array(z.string()).optional(),
    /** B8：这个成员当前队列深度（已派未完 + 在跑），评分含负载。 */
    queue_depth: z.number().int().min(0).optional(),
    estimated: dispatchEstimateSchema,
  })
  .strict();

export type DispatchCandidate = z.infer<typeof dispatchCandidateSchema>;

/** 派单决策里的预算摘要。 */
export const dispatchBudgetSummarySchema = z
  .object({
    hard_cap_tokens: z.number().int().positive().nullable(),
    soft_cap_tokens: z.number().int().positive().nullable(),
    used_tokens: z.number().int().min(0),
    reserved_tokens: z.number().int().min(0),
    available_tokens: z.number().int().min(0).nullable(),
    would_reserve_tokens: z.number().int().min(0),
    allowed: z.boolean(),
    reason: z.string().nullable(),
  })
  .strict();

export type DispatchBudgetSummary = z.infer<typeof dispatchBudgetSummarySchema>;

/** 派单决策（纯计算，不落库）。 */
export const dispatchDecisionSchema = z
  .object({
    team_id: z.string(),
    task_id: z.string().nullable(),
    strategy: z.enum(DISPATCH_STRATEGIES),
    task_kind: z.string().nullable(),
    decided_at: z.string(),
    locked_member_id: z.string().nullable(),
    recommended_member_id: z.string().nullable(),
    candidates: z.array(dispatchCandidateSchema),
    excluded: z.array(dispatchCandidateSchema),
    budget: dispatchBudgetSummarySchema,
  })
  .strict();

export type DispatchDecision = z.infer<typeof dispatchDecisionSchema>;

/** 派单推荐请求。 */
export const dispatchRecommendBodySchema = z
  .object({
    team_id: z.string().min(1),
    task_id: z.string().min(1).nullable().optional(),
    strategy: z.enum(DISPATCH_STRATEGIES).optional(),
    task_kind: z.string().min(1).max(80).optional(),
    exclude_member_ids: z.array(z.string().min(1)).max(64).optional(),
    /**
     * A1：这个任务必须具备的能力。默认只有 verified 算满足；用户显式
     * `allow_unverified_capabilities: true` 才能放行未验证能力，放行了也带警告。
     */
    required_capabilities: z.array(z.enum(CAPABILITY_KEYS)).max(10).optional(),
    allow_unverified_capabilities: z.boolean().optional(),
  })
  .strict();

export type DispatchRecommendBody = z.infer<typeof dispatchRecommendBodySchema>;

/** 落到任务上的派单摘要。 */
export const dispatchRecordSchema = z
  .object({
    strategy: z.enum(DISPATCH_STRATEGIES),
    decided_at: z.string(),
    member_id: z.string().nullable(),
    score: z.number().nullable(),
    reason_summary: z.string(),
    blockers: z.array(dispatchBlockerSchema),
  })
  .strict();

export type DispatchRecord = z.infer<typeof dispatchRecordSchema>;

/** 重派/交接：member_id（非空字符串）与 auto=true 二选一。 */
export const reassignTeamTaskBodySchema = z
  .object({
    member_id: z.string().min(1).nullable().optional(),
    auto: z.boolean().optional(),
    strategy: z.enum(DISPATCH_STRATEGIES).optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    const hasMember = typeof v.member_id === "string" && v.member_id.length > 0;
    const hasAuto = v.auto === true;
    if (hasMember && hasAuto) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["auto"],
        message: "member_id 与 auto=true 只能二选一",
      });
    }
    if (!hasMember && !hasAuto) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["member_id"],
        message: "必须提供 member_id 或 auto=true",
      });
    }
  });

export type ReassignTeamTaskBody = z.infer<typeof reassignTeamTaskBodySchema>;

/** 团队策略。 */
export const teamPolicySchema = z
  .object({
    team_id: z.string(),
    strategy: z.enum(DISPATCH_STRATEGIES),
    weights: dispatchWeightsSchema.nullable(),
    default_auto_dispatch: z.boolean(),
    isolation_mode: z.enum(ISOLATION_MODES),
    auto_merge: z.boolean(),
    updated_at: z.string(),
  })
  .strict();

export type TeamPolicy = z.infer<typeof teamPolicySchema>;

/** 修改团队策略。 */
export const patchTeamPolicyBodySchema = z
  .object({
    strategy: z.enum(DISPATCH_STRATEGIES).optional(),
    weights: dispatchWeightsSchema.nullable().optional(),
    default_auto_dispatch: z.boolean().optional(),
    isolation_mode: z.enum(ISOLATION_MODES).optional(),
    auto_merge: z.boolean().optional(),
    // B6：shared 是「所有人直接写主工作区」，选它必须明着确认无隔离。
    no_isolation_ack: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: "至少提供一个要修改的字段" });

export type PatchTeamPolicyBody = z.infer<typeof patchTeamPolicyBodySchema>;
