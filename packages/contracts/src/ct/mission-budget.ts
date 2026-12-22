/**
 * CT 使命预算/用量契约（CT0_SPEC §3.6）。
 * 文件名避免与既有 `budget.ts`（团队预算）冲突。
 */
import { z } from "zod";
import { RESOURCE_STRATEGIES } from "./presets.js";

/** 资源衡量指标。 */
export const RESOURCE_METRICS = [
  "tokens",
  "api_cost_micros",
  "model_calls",
  "tool_calls",
  "runtime_ms",
] as const;

/** 资源池作用域。 */
export const RESOURCE_POOL_SCOPES = ["global", "mission"] as const;

/** 资源池周期。 */
export const RESOURCE_POOL_PERIODS = [
  "none",
  "daily",
  "weekly",
  "monthly",
  "mission_total",
] as const;

/** 用量台账条目类型（CT2 追加 `grant`：用户批准增额）。 */
export const MISSION_USAGE_KINDS = [
  "reserve",
  "settle",
  "release",
  "message_usage",
  "grant",
] as const;

/**
 * 用量来源（CT2 追加 `user_grant`：用户批准的增额；A1 追加 `simulated`：mock 编的数字）。
 * `provider` 只许给真实执行器报回来的官方用量，界面标签按这份来源显示，不许默认挂官方。
 */
export const USAGE_SOURCES = ["provider", "estimate", "simulated", "unknown", "user_grant"] as const;

/** 已结算用量按来源拆分（不含增额）。UI 的来源标签只认这份拆分。 */
export const usageBySourceSchema = z
  .object({
    provider: z.number().int().min(0),
    estimate: z.number().int().min(0),
    simulated: z.number().int().min(0),
    unknown: z.number().int().min(0),
  })
  .strict();
export type UsageBySource = z.infer<typeof usageBySourceSchema>;

/** 预留状态。 */
export const USAGE_RESERVATION_STATUSES = ["reserved", "settled", "released"] as const;

/** 资源池（视图）。 */
export const resourcePoolSchema = z
  .object({
    id: z.string(),
    scope: z.enum(RESOURCE_POOL_SCOPES),
    mission_id: z.string().nullable(),
    name: z.string().min(1),
    metric: z.enum(RESOURCE_METRICS),
    // 硬上限为非负整数；无上限用 null。
    hard_limit: z.number().int().min(0).nullable(),
    period: z.enum(RESOURCE_POOL_PERIODS),
    reset_at: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();

export type ResourcePool = z.infer<typeof resourcePoolSchema>;

/** 预算周期（视图）。 */
export const budgetPeriodSchema = z
  .object({
    id: z.string(),
    mission_id: z.string(),
    pool_id: z.string().nullable(),
    period_start: z.string(),
    period_end: z.string(),
    hard_limit_tokens: z.number().int().nullable(),
    soft_limit_tokens: z.number().int().nullable(),
    used_tokens: z.number().int().min(0),
    reserved_tokens: z.number().int().min(0),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();

export type BudgetPeriod = z.infer<typeof budgetPeriodSchema>;

/** 使命用量台账条目（视图）。 */
export const missionUsageLedgerEntrySchema = z
  .object({
    id: z.string(),
    mission_id: z.string(),
    period_id: z.string().nullable(),
    agent_id: z.string().nullable(),
    cycle_id: z.string().nullable(),
    task_id: z.string().nullable(),
    metric: z.enum(RESOURCE_METRICS),
    kind: z.enum(MISSION_USAGE_KINDS),
    reserved_amount: z.number().int().min(0),
    settled_amount: z.number().int().min(0).nullable(),
    source: z.enum(USAGE_SOURCES),
    status: z.enum(USAGE_RESERVATION_STATUSES),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();

export type MissionUsageLedgerEntry = z.infer<typeof missionUsageLedgerEntrySchema>;

/** 使命预算汇总（视图）。 */
export const missionBudgetSummarySchema = z
  .object({
    mission_id: z.string(),
    pools: z.array(resourcePoolSchema),
    periods: z.array(budgetPeriodSchema),
    granted_extra_tokens: z.number().int().min(0),
    updated_at: z.string(),
  })
  .strict();

export type MissionBudgetSummary = z.infer<typeof missionBudgetSummarySchema>;

/** 预算配置更新请求体（CT2 §1.1；soft 上限一律按 hard 的 80% 自动计算，不单独配置）。 */
export const patchMissionBudgetBodySchema = z
  .object({
    // null 表示取消上限。
    hard_limit_tokens: z.number().int().min(0).nullable().optional(),
    // B3-3：daily/monthly 现在是真周期（UTC 自然日/自然月），选了不再等于没选。
    period: z.enum(["daily", "weekly", "monthly", "mission_total", "none"]).optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 0, { message: "至少提供一个字段" });

export type PatchMissionBudgetBody = z.infer<typeof patchMissionBudgetBodySchema>;

/**
 * 预算增额申请（B3 重做，S2-07/S4-11）。Agent 申请要答全：还剩多少
 * （服务端按账本填，不信模型自报）、拿去干什么、预期收益和证据、
 * 不批准的替代方案、要多少、期限。旧调用方只给 amount+reason 还能进，
 * 但缺的字段在申请记录里就是空的，审批面要照实显示「没给证据」。
 */
export const budgetIncreaseRequestBodySchema = z
  .object({
    amount_tokens: z.number().int().positive(),
    reason: z.string().min(1).max(1000),
    purpose: z.string().min(1).max(2000).optional(),
    expected_benefit: z.string().min(1).max(2000).optional(),
    evidence: z.string().min(1).max(2000).optional(),
    alternative_if_rejected: z.string().min(1).max(2000).optional(),
    /** 申请有效期；过期或跨周期之后旧批准不能沿用。缺省服务端给当前周期末。 */
    expires_at: z.string().nullable().optional(),
  })
  .strict();

export type BudgetIncreaseRequestBody = z.infer<typeof budgetIncreaseRequestBodySchema>;

/** 使命预算视图（CT2 §1.1；响应）。 */
export const missionBudgetViewSchema = z
  .object({
    mission_id: z.string(),
    strategy: z.enum(RESOURCE_STRATEGIES),
    pool: resourcePoolSchema.nullable(),
    current_period: budgetPeriodSchema.nullable(),
    hard_limit_tokens: z.number().int().nullable(),
    soft_limit_tokens: z.number().int().nullable(),
    used_tokens: z.number().int().min(0),
    reserved_tokens: z.number().int().min(0),
    available_tokens: z.number().int().nullable(),
    soft_limit_reached: z.boolean(),
    hard_limit_reached: z.boolean(),
    granted_extra_tokens: z.number().int().min(0),
    // B3：原始配额和额外授权分开存分开显示，批准增额不许就地改写上限装作本来就这么多。
    original_hard_limit_tokens: z.number().int().nullable().optional(),
    unknown_usage_tokens: z.number().int().min(0),
    // A1：服务端恒提供；可选只是为了不破坏 v1 旧夹具。缺失时 UI 不许猜来源。
    usage_by_source: usageBySourceSchema.optional(),
    global_pool: resourcePoolSchema.nullable(),
    updated_at: z.string(),
  })
  .strict();

export type MissionBudgetView = z.infer<typeof missionBudgetViewSchema>;
