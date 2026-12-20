import { z } from "zod";

/** 预留记录状态。 */
export const BUDGET_RESERVATION_STATUSES = ["reserved", "settled", "released"] as const;
export type BudgetReservationStatus = (typeof BUDGET_RESERVATION_STATUSES)[number];

/** 团队硬上限默认值。 */
export const DEFAULT_TEAM_HARD_CAP_TOKENS = 400_000_000;

/** 无实测用量时的默认预留额。 */
export const DEFAULT_UNKNOWN_RESERVE_TOKENS = 10_000_000;

/** 软上限相对硬上限的默认比例。 */
export const DEFAULT_SOFT_RATIO = 0.8;

/** 预算预留记录。 */
export const budgetReservationSchema = z
  .object({
    id: z.string(),
    team_id: z.string(),
    member_id: z.string(),
    task_id: z.string().nullable(),
    attempt_id: z.string().nullable(),
    turn_id: z.string().nullable(),
    reserved_tokens: z.number().int().min(0),
    settled_tokens: z.number().int().min(0).nullable(),
    status: z.enum(BUDGET_RESERVATION_STATUSES),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();

export type BudgetReservation = z.infer<typeof budgetReservationSchema>;

/** 成员维度预算。 */
export const teamMemberBudgetSchema = z
  .object({
    member_id: z.string(),
    hard_cap_tokens: z.number().int().positive().nullable(),
    used_tokens: z.number().int().min(0),
    reserved_tokens: z.number().int().min(0),
  })
  .strict();

export type TeamMemberBudget = z.infer<typeof teamMemberBudgetSchema>;

/** 团队预算状态。 */
export const teamBudgetStatusSchema = z
  .object({
    team_id: z.string(),
    hard_cap_tokens: z.number().int().positive().nullable(),
    soft_cap_tokens: z.number().int().positive().nullable(),
    unknown_reserve_tokens: z.number().int().positive(),
    used_tokens: z.number().int().min(0),
    reserved_tokens: z.number().int().min(0),
    available_tokens: z.number().int().min(0).nullable(),
    soft_limit_reached: z.boolean(),
    hard_limit_reached: z.boolean(),
    members: z.array(teamMemberBudgetSchema),
    updated_at: z.string(),
  })
  .strict();

export type TeamBudgetStatus = z.infer<typeof teamBudgetStatusSchema>;

/** 修改团队预算（硬上限可置 null 表示取消）。 */
export const patchTeamBudgetBodySchema = z
  .object({
    hard_cap_tokens: z.number().int().positive().nullable().optional(),
    soft_cap_tokens: z.number().int().positive().nullable().optional(),
    unknown_reserve_tokens: z.number().int().positive().optional(),
    member_caps: z.record(z.string().min(1), z.number().int().positive().nullable()).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: "至少提供一个要修改的字段" });

export type PatchTeamBudgetBody = z.infer<typeof patchTeamBudgetBodySchema>;

/** 预留记录查询。 */
export const budgetReservationsQuerySchema = z
  .object({
    status: z.enum(BUDGET_RESERVATION_STATUSES).optional(),
    limit: z.coerce.number().int().min(1).max(500).default(100),
  })
  .strict();

export type BudgetReservationsQuery = z.infer<typeof budgetReservationsQuerySchema>;
