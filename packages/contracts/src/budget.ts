import { z } from "zod";

/** 预留记录状态。 */
export const BUDGET_RESERVATION_STATUSES = ["reserved", "settled", "released"] as const;
export type BudgetReservationStatus = (typeof BUDGET_RESERVATION_STATUSES)[number];

/** 团队硬上限默认值。 */
export const DEFAULT_TEAM_HARD_CAP_TOKENS = 400_000_000;

/**
 * 无实测用量时的默认预留额。第七阶段从 1000 万降到 100 万：1000 万
 * 撞过 500 万的使命预算，任务一轮没跑就直接 budget_blocked——预留
 * 是估算不是实花，估得比整个使命还大，闸就从保护变成了摆设。
 * 真超了有运行中检查停轮次，任务配额也会再钳一层。
 */
export const DEFAULT_UNKNOWN_RESERVE_TOKENS = 1_000_000;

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

/** 团队预算周期。`none` 是终身累计，界面要照实写，别假装它会重置。 */
export const TEAM_BUDGET_PERIODS = ["none", "daily", "weekly", "monthly"] as const;
export type TeamBudgetPeriod = (typeof TEAM_BUDGET_PERIODS)[number];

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
    // B3：服务端恒提供；可选只是不破坏 v1 旧夹具。`default` 的硬上限是
    // 产品给的兜底护栏，不许显示成「你设的预算」；`none` 就是真没护栏。
    period: z.enum(TEAM_BUDGET_PERIODS).optional(),
    period_start: z.string().nullable().optional(),
    period_end: z.string().nullable().optional(),
    hard_cap_source: z.enum(["default", "user", "none"]).optional(),
    /** 所属使命（团队挂在使命下时，团队消耗同时进使命池；视图是同一本账的两种切法）。 */
    mission_id: z.string().nullable().optional(),
  })
  .strict();

export type TeamBudgetStatus = z.infer<typeof teamBudgetStatusSchema>;

/** 修改团队预算（硬上限可置 null 表示取消）。 */
export const patchTeamBudgetBodySchema = z
  .object({
    hard_cap_tokens: z.number().int().positive().nullable().optional(),
    soft_cap_tokens: z.number().int().positive().nullable().optional(),
    unknown_reserve_tokens: z.number().int().positive().optional(),
    period: z.enum(TEAM_BUDGET_PERIODS).optional(),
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

/* ════════════════════════════════════════════════════════════════════════
 * B2/B3：用量口径、全局账本、预算闸（第二阶段，未冻结）
 *
 * 一句话：一次模型调用一张收据，团队/使命/订阅视图只是同一本账的切法。
 * 这里定的是口径和接口形状；真实链路还没跑过（A2 只有零成本失败样本，
 * 用量全是 0），所以各家的语义声明标着证据等级，真测对不上就改声明，
 * 不许在账本里打特例补丁。
 * ════════════════════════════════════════════════════════════════════════ */

/** 用量分量。null = 这家没提供，永远不许把 null 当 0 记。 */
export interface UsageComponents {
  input_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  output_tokens: number | null;
  reasoning_tokens: number | null;
  total_tokens: number | null;
}

/**
 * 一家执行器的用量语义声明。
 *
 * - `event_mode` 说清 usage 事件流怎么合并：`final_only` 只在结尾给总量；
 *   `steps_then_final` 中途是每步增量、结尾给累计（中途失败要把增量加起来，
 *   final 到了就用 final，别再叠加）；`cumulative_snapshots` 每条都是到目前
 *   为止的累计（取最后一条，加起来就是重复计数）；`step_totals` 每条是一次
 *   模型请求的量，没有累计终值（去重后求和）。
 * - `input_includes_cache` / `output_includes_reasoning` 决定 total 怎么推导
 *   和缓存命中率的分母。Anthropic 风格 input 不含缓存，OpenAI 风格含；
 *   猜错一个，账就系统性地多算或少算一整块缓存。
 * - `evidence`：`adapter_code` 是读适配器代码得出的，`official_docs` 是官方
 *   文档，`pending_real_call` 是还没真测、只能按最保守的理解先行。
 */
export interface UsageSemantics {
  event_mode: "final_only" | "steps_then_final" | "cumulative_snapshots" | "step_totals";
  /** `input_tokens` 本身是否已包含 `cache_read_tokens` / `cache_write_tokens`。 */
  input_includes_cache: boolean | null;
  /** 适配器/供应商直接报回的 `total_tokens` 是否已包含缓存读/写（agy 1.6.1 实证 total=in+out 且不含 cache_read）。 */
  total_includes_cache?: boolean | null;
  output_includes_reasoning: boolean | null;
  final_guaranteed: boolean;
  evidence: "adapter_code" | "official_docs" | "pending_real_call";
  note: string;
}

/**
 * 各家语义声明（B2 建表，2026-12-21 按 D18/D21-08 真实样本回填）。
 * 没登记的家走 `DEFAULT_USAGE_SEMANTICS`：只信 final、包含关系全未知，
 * total 缺了就按 input+output 推导并标 derived，缓存命中率给 null。
 */
export const USAGE_SEMANTICS: Record<string, UsageSemantics> = {
  "claude-code": {
    event_mode: "final_only",
    input_includes_cache: false,
    total_includes_cache: true,
    output_includes_reasoning: true,
    final_guaranteed: false,
    evidence: "adapter_code",
    note: "D21-08/stage5 实证：result.usage 给 input/cache_read/cache_creation/output，total 写死 null（BUG B2-2），按 Anthropic 口径四者相加。推理在 output 里，不单报。",
  },
  "cc-haha": {
    event_mode: "final_only",
    input_includes_cache: false,
    total_includes_cache: true,
    output_includes_reasoning: true,
    final_guaranteed: false,
    evidence: "adapter_code",
    note: "D21-08/stage5 实证：同 claude-code 形状（total=in+out+cache）；适配器自己把分量和写进 total，口径函数复核。",
  },
  codex: {
    event_mode: "cumulative_snapshots",
    input_includes_cache: true,
    total_includes_cache: true,
    output_includes_reasoning: true,
    final_guaranteed: false,
    evidence: "adapter_code",
    note: "2026-12-22 D18/D21 codex 0.164.0-alpha.9（4 轮）与 0.179.0（1 轮，45826+83=45909，gpt-6-luna）真实样本均证实 OpenAI 口径：input_tokens 含 cache_read_tokens，output_tokens 含 reasoning_tokens，total=input+output（44689+281=44970、36577+143=36720、14406+16=14422、56766+147=56913、45826+83=45909）。证据 docs/evidence/stage9-codex-live/。",
  },
  dsh: {
    event_mode: "steps_then_final",
    input_includes_cache: false,
    total_includes_cache: true,
    output_includes_reasoning: true,
    final_guaranteed: false,
    evidence: "adapter_code",
    note: "D21-08/stage6 四条真实样本实证：total = input + cache_read + cache_write + output（如 14734+48128+567=63429）；step_end 为增量、final 为累计。",
  },
  antigravity: {
    event_mode: "cumulative_snapshots",
    input_includes_cache: false,
    total_includes_cache: false,
    output_includes_reasoning: true,
    final_guaranteed: false,
    evidence: "adapter_code",
    note: "D18/D21-04 真实样本实证（agy 1.6.1）：第 2/3 轮 cache_read_tokens > input_tokens，且 total_tokens = input + output（不含 cache_read）；thinking_tokens 包含在 output_tokens 内。",
  },
  hermes: {
    event_mode: "final_only",
    input_includes_cache: true,
    total_includes_cache: true,
    output_includes_reasoning: null,
    final_guaranteed: false,
    evidence: "adapter_code",
    note: "D21-08/stage6 三条真实样本实证（OpenAI 口径）：input_tokens 已包含 cache_read_tokens（如 in=47709, cr=39424, out=458, total=48167），total=in+out 即已含缓存。",
  },
  mcode: {
    event_mode: "final_only",
    input_includes_cache: false,
    total_includes_cache: true,
    output_includes_reasoning: true,
    final_guaranteed: false,
    evidence: "adapter_code",
    note: "D21-08/stage6 四条真实样本实证：total = input + cache_read + cache_write + output（如 22659+66370+1180=90209）；usageIncomplete 时标 source unknown。",
  },
  mock: {
    event_mode: "final_only",
    input_includes_cache: true,
    total_includes_cache: true,
    output_includes_reasoning: true,
    final_guaranteed: true,
    evidence: "adapter_code",
    note: "编的数字，source 恒 simulated。账本里单独拆分，不许混进官方用量。",
  },
};

export const DEFAULT_USAGE_SEMANTICS: UsageSemantics = {
  event_mode: "final_only",
  input_includes_cache: null,
  total_includes_cache: null,
  output_includes_reasoning: null,
  final_guaranteed: false,
  evidence: "pending_real_call",
  note: "没登记语义的执行器：只信 final，包含关系未知，total 缺了按 input+output 推导。",
};

export function usageSemanticsOf(harness: string | null | undefined): UsageSemantics {
  return (harness !== null && harness !== undefined ? USAGE_SEMANTICS[harness] : undefined) ??
    DEFAULT_USAGE_SEMANTICS;
}

/** total 是怎么来的。`provider` 只许给执行器真报的 total，推导的就说推导。 */
export type UsageTotalSource = "provider" | "derived" | "unknown";

/**
 * 全产品唯一的 total 口径（BUG B2-4：以前团队账只读 total、使命账分量求和
 * 还把推理重复加、记忆账又是第三套，同一轮三本账三个数）。
 *
 * 规则：执行器报了 total 就用它（它比我们清楚自己的计费口径）。没报时按
 * 语义声明推导：input 不含缓存就把缓存读/写加上，含或未知就不加（未知时
 * 宁可少算并标 derived，也不编一个包含关系）；推理只在声明说 output 不含
 * 推理时才加，其余情况推理是 output 的子集，重复加就是造数。
 * input 和 output 都没有就返回 null——未知就是未知。
 */
export function totalFromUsage(
  usage: UsageComponents,
  harness?: string | null,
): { total_tokens: number | null; total_source: UsageTotalSource } {
  if (usage.total_tokens !== null) {
    return { total_tokens: usage.total_tokens, total_source: "provider" };
  }
  if (usage.input_tokens === null && usage.output_tokens === null) {
    return { total_tokens: null, total_source: "unknown" };
  }
  const semantics = usageSemanticsOf(harness);
  let total = (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0);
  if (semantics.input_includes_cache === false) {
    total += (usage.cache_read_tokens ?? 0) + (usage.cache_write_tokens ?? 0);
  }
  if (semantics.output_includes_reasoning === false) {
    total += usage.reasoning_tokens ?? 0;
  }
  return { total_tokens: total, total_source: "derived" };
}

/**
 * 跨家统一有效输入口径（含缓存读/写）。
 * - `input_includes_cache === true`（Hermes/OpenAI/Codex）：`input_tokens` 本身即有效输入；
 * - `input_includes_cache === false`（Anthropic/DSH/mcode/agy）：`input + cache_read + cache_write`；
 * - 未知语义或缺少 `input_tokens`：返回 null，绝不编数。
 */
export function effectiveInputTokens(usage: UsageComponents, harness?: string | null): number | null {
  const semantics = usageSemanticsOf(harness);
  if (usage.input_tokens === null || semantics.input_includes_cache === null) return null;
  if (semantics.input_includes_cache) return usage.input_tokens;
  return usage.input_tokens + (usage.cache_read_tokens ?? 0) + (usage.cache_write_tokens ?? 0);
}

export interface NormalizedUsageTotals {
  /** 供应商原始上报 total_tokens（原样保留）。 */
  provider_total_tokens: number | null;
  /** 含缓存的统一有效输入 token（跨家可比；语义未知时 null）。 */
  effective_input_tokens: number | null;
  /** 不含缓存的净新增输入 token（`input_includes_cache=true` 时扣减 cache_read/write，下界为 0）。 */
  uncached_input_tokens: number | null;
  /** 含缓存的统一总 token（跨家可比：effective_input + output + 独立推理；语义未知时 null）。 */
  comparable_total_tokens: number | null;
  /** 原始 total_tokens 是否含缓存。 */
  total_includes_cache: boolean | null;
}

/**
 * 跨家缓存口径统一视图：不篡改供应商原报 `total_tokens`，另行给出
 * `effective_input_tokens` / `uncached_input_tokens` / `comparable_total_tokens`
 * 供账本对账与跨家比较使用（如 agy 1.6.1 原始 total 不含 cache_read，此处补齐可比总量）。
 */
export function normalizedUsageTotals(usage: UsageComponents, harness?: string | null): NormalizedUsageTotals {
  const semantics = usageSemanticsOf(harness);
  const effectiveInput = effectiveInputTokens(usage, harness);
  const uncachedInput =
    usage.input_tokens === null || semantics.input_includes_cache === null
      ? null
      : semantics.input_includes_cache
        ? Math.max(0, usage.input_tokens - (usage.cache_read_tokens ?? 0) - (usage.cache_write_tokens ?? 0))
        : usage.input_tokens;
  let comparableTotal: number | null = null;
  if (effectiveInput !== null && usage.output_tokens !== null) {
    comparableTotal =
      effectiveInput +
      usage.output_tokens +
      (semantics.output_includes_reasoning === false ? (usage.reasoning_tokens ?? 0) : 0);
  }
  return {
    provider_total_tokens: usage.total_tokens,
    effective_input_tokens: effectiveInput,
    uncached_input_tokens: uncachedInput,
    comparable_total_tokens: comparableTotal,
    total_includes_cache: semantics.total_includes_cache ?? null,
  };
}

/**
 * 缓存命中率，全产品一个定义：cache_read ÷ 有效输入。
 * 有效输入在 input 含缓存时就是 input，不含时是 input+cache_read+cache_write。
 * 包含关系未知、没报缓存读、或分母为 0，一律 null——给不出可信数字就别给。
 */
export function cacheHitRate(usage: UsageComponents, harness?: string | null): number | null {
  if (usage.cache_read_tokens === null) return null;
  const effectiveInput = effectiveInputTokens(usage, harness);
  if (effectiveInput === null || effectiveInput <= 0) return null;
  return Math.max(0, Math.min(1, usage.cache_read_tokens / effectiveInput));
}

/** 五个模型调用入口，外加盲审（它经普通会话路由进来，归属靠库里反查）。 */
export const MODEL_CALL_ENTRIES = [
  "interactive",
  "team_message",
  "team_task",
  "mission_planning",
  "background_memory",
  "review",
  // B13 定时唤醒。后台车道：唤醒不许吃交互保留区，秘密扫描也按内部提示词走（没人在旁边应答 409）。
  "scheduled_wake",
] as const;
export type ModelCallEntry = (typeof MODEL_CALL_ENTRIES)[number];

/**
 * 交互 / 后台两条车道。后台永远不碰交互保留区（NEW-007）：
 * 后台把晚上要用的额度吃光，一次就够用户关掉所有后台功能。
 */
export type ModelCallLane = "interactive" | "background";

export function laneOfEntry(entry: ModelCallEntry): ModelCallLane {
  return entry === "interactive" ? "interactive" : "background";
}

/** 没有历史样本时各入口的保守预留。团队任务优先用团队配置的 unknown_reserve。 */
export const DEFAULT_ENTRY_RESERVE_TOKENS: Record<ModelCallEntry, number> = {
  interactive: 200_000,
  team_message: 200_000,
  team_task: DEFAULT_UNKNOWN_RESERVE_TOKENS,
  mission_planning: 200_000,
  background_memory: 200_000,
  review: 500_000,
  scheduled_wake: 200_000,
};

/* ------------------------------------------------ A4 供给：订阅账号与额度池 */

/**
 * 一个额度窗口。边界由供给方算好再给闸——官方有接口的家用官方重置时间，
 * 接不了的用手填周期。闸只按 [window_start, window_end) 汇总账本，
 * 自己不猜「五小时窗口应该从哪一刻算起」。
 */
export const quotaWindowSchema = z
  .object({
    /** 窗口标识，如 `5h` / `weekly` / `monthly` / `none`。同一池可以同时挂多个窗口。 */
    kind: z.string().min(1),
    window_start: z.string(),
    window_end: z.string(),
    /** token 硬上限；null = 这个窗口不限 token（可能只限订阅单位）。 */
    hard_limit_tokens: z.number().int().min(0).nullable(),
    soft_limit_tokens: z.number().int().min(0).nullable(),
    /** 交互保留区：后台车道永远不碰的最后一截。 */
    interactive_reserve_tokens: z.number().int().min(0),
    /** 账本之外的已知消耗（官方接口报的、或用户手填的期初量）。没有就 0，别猜余额。 */
    external_used_tokens: z.number().int().min(0),
    external_used_source: z.enum(["official", "manual", "none"]),
  })
  .strict();
export type QuotaWindow = z.infer<typeof quotaWindowSchema>;

/**
 * 额度池：一个订阅账号、一个 API 供应商、或全局兜底池。
 * token、费用、订阅额度是三本不同的量，永远分开存分开显示：
 * token 账本真有数，费用只在供给方给了价格表时才算，订阅单位
 * （如「5 小时窗口用了 62%」）只在官方真报时才有，接不了就 null。
 */
export const quotaPoolSchema = z
  .object({
    id: z.string().min(1),
    kind: z.enum(["subscription", "api_provider", "global"]),
    name: z.string().min(1),
    /** 归属的供应商/账号引用（A4 的对象），全局池为 null。凭据引用绝不进这里。 */
    provider_id: z.string().nullable(),
    account_label: z.string().nullable(),
    windows: z.array(quotaWindowSchema),
    /** 费用硬上限（微单位，如微美元）；没价格表就 null，闸不拿 token 冒充钱。 */
    hard_limit_cost_micros: z.number().int().min(0).nullable(),
    cost_currency: z.string().nullable(),
    /** 官方报的订阅用量快照；接不了官方接口就 null，不许从 token 反推一个假百分比。 */
    subscription_usage: z
      .object({
        unit: z.string().min(1),
        used: z.number().min(0),
        limit: z.number().min(0).nullable(),
        resets_at: z.string().nullable(),
        source: z.enum(["official", "manual"]),
        fetched_at: z.string(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type QuotaPool = z.infer<typeof quotaPoolSchema>;

/** 一次调用的价格。供给方没有可信价格就返回 null，收据的费用就留空。 */
export interface ModelPricing {
  currency: string;
  input_micros_per_million: number;
  cache_read_micros_per_million: number | null;
  cache_write_micros_per_million: number | null;
  output_micros_per_million: number;
  /** 价格表版本/来源，进收据快照，改价之后旧收据不跟着变。 */
  pricing_version: string;
}

/** 闸问供给方时带上的调用身份。实例模型（A3）落地前，harness+槽位+profile 就是实例的替身。 */
export interface QuotaCallIdentity {
  harness: string | null;
  harness_slot: string | null;
  harness_profile: string | null;
  model: string | null;
  /** A3 执行器实例 id；实例没落地时 null，落地后供给方优先按它绑池。 */
  instance_id: string | null;
  provider_id: string | null;
}

/**
 * A4 要实现的供给接口（B3 定形状，A4 填实体）。
 *
 * - `poolsForCall` 返回这次调用受哪些池约束（通常是实例绑的订阅池 + 全局池）。
 *   返回空数组是合法的，意思就是「没绑池、没护栏」，界面要照实显示。
 * - 供给方不许在这里发网络请求阻塞闸：官方用量靠后台刷新缓存，这里读缓存。
 * - `pricingFor` 没有可信价格就 null。闸绝不内置一张会过期的价格表。
 */
export interface QuotaSupply {
  poolsForCall(identity: QuotaCallIdentity, nowIso: string): QuotaPool[];
  pricingFor?(identity: QuotaCallIdentity): ModelPricing | null;
}

/* -------------------------------------------------------- 收据与账本视图 */

/** 收据状态。reserved 是在跑/待核销，settled 是核销完，released 是没真调用就放行了额度。 */
export const USAGE_RECEIPT_STATUSES = ["reserved", "settled", "released"] as const;
export type UsageReceiptStatus = (typeof USAGE_RECEIPT_STATUSES)[number];

/**
 * 一张运行收据（NEW-005）。turn_id 唯一、attempt_id 唯一，重复事件和重试
 * 核销在数据库层就进不来第二遍。归属字段同时记全（会话/团队/成员/使命/
 * 记忆任务），所以「昨晚那 300 万花哪了」和「使命视图为什么含团队消耗」
 * 是同一个查询的两种分组，不存在对不上的第二本账。
 */
export const usageReceiptSchema = z
  .object({
    id: z.string(),
    entry: z.enum(MODEL_CALL_ENTRIES),
    lane: z.enum(["interactive", "background"]),
    status: z.enum(USAGE_RECEIPT_STATUSES),
    session_id: z.string().nullable(),
    turn_id: z.string().nullable(),
    team_id: z.string().nullable(),
    member_id: z.string().nullable(),
    task_id: z.string().nullable(),
    attempt_id: z.string().nullable(),
    mission_id: z.string().nullable(),
    mission_period_id: z.string().nullable(),
    agent_id: z.string().nullable(),
    cycle_id: z.string().nullable(),
    memory_job_id: z.string().nullable(),
    /** 后台记忆写到的作用域（C7 绑定算的）；非记忆调用和旧收据 null。 */
    memory_scope_id: z.string().nullable(),
    /** 主 Agent / 子代理（团队成员）/ 后台 / 用户本人会话。原生子代理的量含在父轮次里，单独拆不出来就别拆。 */
    actor_kind: z.enum(["user_session", "lead", "team_member", "background", "reviewer"]),
    harness: z.string().nullable(),
    model_requested: z.string().nullable(),
    /** 实际跑的模型（mcode model.replaced 之类）；不知道就 null，不拿请求模型冒充。 */
    model_actual: z.string().nullable(),
    instance_id: z.string().nullable(),
    provider_id: z.string().nullable(),
    quota_pool_ids: z.array(z.string()),
    reserved_tokens: z.number().int().min(0),
    settled_tokens: z.number().int().min(0).nullable(),
    input_tokens: z.number().int().nullable(),
    cache_read_tokens: z.number().int().nullable(),
    cache_write_tokens: z.number().int().nullable(),
    output_tokens: z.number().int().nullable(),
    reasoning_tokens: z.number().int().nullable(),
    total_tokens: z.number().int().nullable(),
    total_source: z.enum(["provider", "derived", "unknown"]),
    usage_source: z.enum(["provider", "estimate", "simulated", "unknown"]),
    /** 只拿到部分计量（中途失败/取消/usageIncomplete）：数字是下限，不是全量。 */
    partial: z.boolean(),
    cache_hit_rate: z.number().min(0).max(1).nullable(),
    /** 费用和 token 分开：没价格表就是 null。 */
    cost_micros: z.number().int().min(0).nullable(),
    cost_currency: z.string().nullable(),
    /** 单次调用超了预留/硬上限的如实标记。第三方那头不可能精确截断，账要说清超了多少。 */
    over_reserve_tokens: z.number().int().min(0),
    outcome: z.string().nullable(),
    created_at: z.string(),
    settled_at: z.string().nullable(),
  })
  .strict();
export type UsageReceipt = z.infer<typeof usageReceiptSchema>;

/** 账本汇总的一行分组。unknown 单列，不许混进 provider 里装精确。 */
export const ledgerGroupSchema = z
  .object({
    key: z.string(),
    calls: z.number().int().min(0),
    settled_tokens: z.number().int().min(0),
    reserved_tokens: z.number().int().min(0),
    provider_tokens: z.number().int().min(0),
    simulated_tokens: z.number().int().min(0),
    unknown_tokens: z.number().int().min(0),
    cost_micros: z.number().int().min(0).nullable(),
  })
  .strict();
export type LedgerGroup = z.infer<typeof ledgerGroupSchema>;

export const ledgerSummarySchema = z
  .object({
    from: z.string().nullable(),
    to: z.string().nullable(),
    total: ledgerGroupSchema,
    by_entry: z.array(ledgerGroupSchema),
    by_actor_kind: z.array(ledgerGroupSchema),
    by_mission: z.array(ledgerGroupSchema),
    by_team: z.array(ledgerGroupSchema),
    /** 旧账（B2 之前两本账的残留）单列标 legacy，不并进新账假装可信。 */
    legacy: z
      .object({
        team_reservations_settled_tokens: z.number().int().min(0),
        mission_ledger_settled_tokens: z.number().int().min(0),
      })
      .strict(),
  })
  .strict();
export type LedgerSummary = z.infer<typeof ledgerSummarySchema>;

/** 闸拒绝时给调用方的结构化原因。界面靠它显示「被哪道池、还剩多少」拦下。 */
export const budgetDenialSchema = z
  .object({
    pool_kind: z.enum(["quota_pool", "mission", "team", "member", "task"]),
    pool_id: z.string(),
    pool_name: z.string(),
    window_kind: z.string().nullable(),
    reason: z.enum(["hard_limit", "interactive_reserve", "cost_limit"]),
    requested_tokens: z.number().int().min(0),
    available_tokens: z.number().int().min(0),
    hard_limit_tokens: z.number().int().min(0).nullable(),
    resets_at: z.string().nullable(),
    message: z.string(),
  })
  .strict();
export type BudgetDenial = z.infer<typeof budgetDenialSchema>;

/** 全局池配置（A4 的订阅池落地前，这是用户能真设的兜底护栏）。 */
export const patchGlobalBudgetBodySchema = z
  .object({
    hard_limit_tokens: z.number().int().min(0).nullable().optional(),
    period: z.enum(["none", "daily", "weekly", "monthly"]).optional(),
    interactive_reserve_tokens: z.number().int().min(0).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: "至少提供一个要修改的字段" });
export type PatchGlobalBudgetBody = z.infer<typeof patchGlobalBudgetBodySchema>;

/* ════════════════════════════════════════════════════════════════════════
 * 9.1：额度中心（窗口用量来源标注 + 冷却到期自动解除暂停并续跑排队任务）
 * ════════════════════════════════════════════════════════════════════════ */

export const QUOTA_CENTER_SOURCES = ["official", "manual", "estimated", "unknown"] as const;
export type QuotaCenterSource = (typeof QUOTA_CENTER_SOURCES)[number];

export const QUOTA_CENTER_WINDOW_KINDS = ["five_hours", "day", "week", "month", "custom"] as const;
export type QuotaCenterWindowKind = (typeof QUOTA_CENTER_WINDOW_KINDS)[number];

export const QUOTA_CENTER_UNITS = ["tokens", "requests", "percent", "usd", "credits"] as const;
export type QuotaCenterUnit = (typeof QUOTA_CENTER_UNITS)[number];

export const QUOTA_COOLDOWN_STATES = ["active", "resumed", "cleared"] as const;
export type QuotaCooldownState = (typeof QUOTA_COOLDOWN_STATES)[number];

export const quotaWindowStatusSchema = z
  .object({
    id: z.string(),
    provider_id: z.string(),
    account_id: z.string().nullable(),
    instance_id: z.string().nullable(),
    harness: z.string().nullable(),
    label: z.string(),
    window_kind: z.enum(QUOTA_CENTER_WINDOW_KINDS),
    custom_minutes: z.number().int().positive().nullable(),
    unit: z.enum(QUOTA_CENTER_UNITS),
    limit: z.number().nonnegative().nullable(),
    used: z.number().nonnegative().nullable(),
    remaining: z.number().nonnegative().nullable(),
    source: z.enum(QUOTA_CENTER_SOURCES),
    source_detail: z.string().nullable(),
    window_start: z.string().nullable(),
    window_end: z.string().nullable(),
    resets_at: z.string().nullable(),
    observed_at: z.string().nullable(),
    cooldown_active: z.boolean(),
    cooldown_reason: z.string().nullable(),
    cooldown_until: z.string().nullable(),
    remaining_seconds: z.number().int().min(0).nullable(),
    paused_items_count: z.number().int().min(0),
    editable: z.boolean(),
  })
  .strict();
export type QuotaWindowStatus = z.infer<typeof quotaWindowStatusSchema>;

export const quotaCooldownSchema = z
  .object({
    id: z.string(),
    breaker_key: z.string(),
    harness: z.string(),
    instance_id: z.string().nullable(),
    provider_id: z.string().nullable(),
    state: z.enum(QUOTA_COOLDOWN_STATES),
    source: z.enum(QUOTA_CENTER_SOURCES),
    reason: z.string(),
    started_at: z.string(),
    until_at: z.string(),
    remaining_seconds: z.number().int().min(0),
    auto_resume: z.boolean(),
    paused_items_count: z.number().int().min(0),
    resumed_at: z.string().nullable(),
    resumed_summary: z.record(z.unknown()).nullable(),
  })
  .strict();
export type QuotaCooldown = z.infer<typeof quotaCooldownSchema>;

export const quotaCenterSnapshotSchema = z
  .object({
    generated_at: z.string(),
    windows: z.array(quotaWindowStatusSchema),
    cooldowns: z.array(quotaCooldownSchema),
    active_cooldown_count: z.number().int().min(0),
    paused_queue_count: z.number().int().min(0),
    summary_by_source: z.object({
      official: z.number().int().min(0),
      manual: z.number().int().min(0),
      estimated: z.number().int().min(0),
      unknown: z.number().int().min(0),
    }),
  })
  .strict();
export type QuotaCenterSnapshot = z.infer<typeof quotaCenterSnapshotSchema>;

export const upsertQuotaWindowBodySchema = z
  .object({
    id: z.string().min(1).optional(),
    provider_id: z.string().trim().min(1).max(120),
    harness: z.string().trim().min(1).max(80).nullable().optional(),
    account_id: z.string().trim().min(1).max(120).nullable().optional(),
    instance_id: z.string().trim().min(1).max(120).nullable().optional(),
    label: z.string().trim().min(1).max(160).optional(),
    window_kind: z.enum(QUOTA_CENTER_WINDOW_KINDS),
    custom_minutes: z.number().int().positive().nullable().optional(),
    unit: z.enum(QUOTA_CENTER_UNITS),
    limit: z.number().nonnegative().nullable().optional(),
    used: z.number().nonnegative().nullable().optional(),
    source: z.enum(QUOTA_CENTER_SOURCES).default("manual"),
    source_detail: z.string().max(400).nullable().optional(),
    resets_at: z.string().nullable().optional(),
  })
  .strict();
export type UpsertQuotaWindowBody = z.infer<typeof upsertQuotaWindowBodySchema>;

export const enterCooldownBodySchema = z
  .object({
    harness: z.string().trim().min(1).max(80),
    instance_id: z.string().trim().min(1).max(120).nullable().optional(),
    provider_id: z.string().trim().min(1).max(120).nullable().optional(),
    source: z.enum(QUOTA_CENTER_SOURCES).default("manual"),
    reason: z.string().trim().min(1).max(400).optional(),
    until_at: z.string().optional(),
    duration_seconds: z.number().int().min(1).max(7 * 86400).optional(),
    auto_resume: z.boolean().default(true),
  })
  .strict()
  .refine((v) => v.until_at !== undefined || v.duration_seconds !== undefined, {
    message: "必须指定 until_at 或 duration_seconds",
  });
export type EnterCooldownBody = z.infer<typeof enterCooldownBodySchema>;
