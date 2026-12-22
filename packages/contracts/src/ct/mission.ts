/**
 * CT 使命契约（CT0_SPEC §3.1）。
 * `wake_policy` 来自 `cycle.ts`，预设枚举来自 `presets.ts`。
 */
import { z } from "zod";
import { wakePolicySchema } from "./cycle.js";
import {
  BEHAVIOR_TENDENCIES,
  DECISION_AUTHORITY_PRESETS,
  RESOURCE_STRATEGIES,
} from "./presets.js";

/** 使命状态。 */
export const MISSION_STATUSES = [
  "draft",
  "ready",
  "running",
  "sleeping",
  "waiting_approval",
  "budget_blocked",
  "recovering",
  "paused",
  "completed",
  "archived",
] as const;
export type MissionStatus = (typeof MISSION_STATUSES)[number];

/** 衡量指标。 */
export const missionMetricSchema = z
  .object({
    name: z.string().min(1),
    baseline: z.string().nullable(),
    target: z.string().min(1),
    unit: z.string().nullable(),
  })
  .strict();

export type MissionMetric = z.infer<typeof missionMetricSchema>;

/** 资源引用。 */
export const missionResourceRefSchema = z
  .object({
    kind: z.string().min(1),
    ref: z.string().min(1),
    access: z.enum(["read", "write"]).default("read"),
  })
  .strict();

export type MissionResourceRef = z.infer<typeof missionResourceRefSchema>;

/** 完成策略。 */
export const missionCompletionPolicySchema = z
  .object({
    on_target: z.enum(["maintain", "expand_or_complete", "complete"]),
    on_behind: z.enum(["replan", "request_budget", "report"]),
    on_deadline: z.enum(["report", "request_extension"]),
  })
  .strict();

export type MissionCompletionPolicy = z.infer<typeof missionCompletionPolicySchema>;

/** 使命契约（创建/修订的载荷）。 */
export const missionContractSchema = z
  .object({
    title: z.string().min(1).max(200),
    purpose: z.string().min(1),
    objective: z.string().min(1),
    metrics: z.array(missionMetricSchema).default([]),
    deadline: z.string().nullable(),
    review_interval: z.string().nullable(),
    scope: z.array(z.string()).default([]),
    non_goals: z.array(z.string()).default([]),
    resource_refs: z.array(missionResourceRefSchema).default([]),
    // 省略时取 wakePolicySchema 自身默认值（agent_decides / 3600 / 30 / UTC）。
    wake_policy: wakePolicySchema.default({}),
    completion_policy: missionCompletionPolicySchema,
    decision_authority: z.enum(DECISION_AUTHORITY_PRESETS),
    behavior_tendency: z.enum(BEHAVIOR_TENDENCIES),
    resource_strategy: z.enum(RESOURCE_STRATEGIES),
    // B11 追问建契约补全的字段。旧契约没写就落默认值，但 intake 必须
    // 把这几项问出来——空数组是「没定」，界面和提示词都要照实显示，
    // 不能把没定读成「什么都可以自己决定」。
    /** 什么情况下该停/休眠（自然语言，lead 每周期对照）。 */
    stop_conditions: z.array(z.string().min(1).max(500)).max(20).default([]),
    /** 用户明说可以自己决定的事。 */
    autonomous_decisions: z.array(z.string().min(1).max(500)).max(20).default([]),
    /** 必须等用户点头的事；命中就进决策，不许先斩后奏。 */
    must_ask_user: z.array(z.string().min(1).max(500)).max(20).default([]),
    /** 使命团队成员上限（含 lead）。超了进审批收件箱，不是静默拒绝。 */
    max_team_members: z.number().int().min(1).max(32).default(8),
    /**
     * 换绑（换模型/执行器）默认走审批——这是青柠的偏好：模型切换是
     * 额度耗尽时的补救，不是主界面随手切。契约明写 true 才允许
     * lead 在预算内自己换。
     */
    allow_autonomous_rebind: z.boolean().default(false),
    /** 每几个已完成周期自动跑一次盲审；null = 只手动/lead 申请时跑。 */
    fresh_eyes_every_cycles: z.number().int().min(1).max(100).nullable().default(null),
  })
  .strict();

export type MissionContract = z.infer<typeof missionContractSchema>;

/** 使命（视图）。 */
export const missionSchema = z
  .object({
    id: z.string(),
    owner_id: z.string(),
    title: z.string(),
    status: z.enum(MISSION_STATUSES),
    current_version: z.number().int().min(1),
    contract: missionContractSchema,
    lead_agent_id: z.string().nullable(),
    team_id: z.string().nullable(),
    /**
     * 【接缝5·B11 定，待青柠确认】使命 lead 身份按任务书 B1 推荐设计：
     * `parent_session` = 用户正在聊的会话本人当 lead（同一 session_id、
     * 同一条原生上下文，kind 保持 user_chat，只多一个使命引用和 lead
     * 角色）；`lead_chat` = 创建时新开的普通会话当 lead（用户随时能
     * 跟它说话）；`derived` = 用户显式选的独立 lead（mission_member，
     * 带结构化交接，没看过父会话讨论，界面要明说）；null = B11 之前
     * 的存量使命，lead 还是内部会话，不偷偷改身份。
     */
    lead_mode: z.enum(["parent_session", "lead_chat", "derived"]).nullable().default(null),
    /** lead 当前会话；还没绑定时 null。 */
    lead_session_id: z.string().nullable().default(null),
    /** mock 演练使命全程标注，界面/CLI/摘要都不许装成真使命。 */
    rehearsal: z.boolean().default(false),
    /** 主 Agent 工作区；null = 没选项目，文件任务会被隔离拦下并说清。 */
    workspace_path: z.string().nullable().default(null),
    project_id: z.string().nullable().default(null),
    next_wake_at: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
    archived_at: z.string().nullable(),
  })
  .strict();

export type Mission = z.infer<typeof missionSchema>;

/** 使命契约修订（视图）。 */
export const missionRevisionSchema = z
  .object({
    id: z.string(),
    mission_id: z.string(),
    version: z.number().int().min(1),
    contract: missionContractSchema,
    change_summary: z.string().nullable(),
    approved_by: z.string().nullable(),
    effective_at: z.string().nullable(),
    created_at: z.string(),
  })
  .strict();

export type MissionRevision = z.infer<typeof missionRevisionSchema>;

/**
 * B11：创建时选 lead。三种身份见 missionSchema.lead_mode 的注释。
 * `parent_session` 必须给 session_id；另外两种给 instance_id（优先）
 * 或 harness_id。mock 必须明写 rehearsal=true——演练是显式选择，
 * 不是没配置时的兜底（B11-1）。
 */
export const missionLeadSpecSchema = z
  .object({
    mode: z.enum(["parent_session", "lead_chat", "derived"]),
    session_id: z.string().min(1).optional(),
    instance_id: z.string().min(1).optional(),
    harness_id: z.string().min(1).max(80).optional(),
    model: z.string().nullable().optional(),
    effort: z.string().nullable().optional(),
    permission_mode: z.string().nullable().optional(),
    workspace_path: z.string().nullable().optional(),
    rehearsal: z.boolean().default(false),
    /** derived 时给独立 lead 的结构化交接说明（没看过父会话，靠它起步）。 */
    handoff_note: z.string().max(4000).optional(),
  })
  .strict();
export type MissionLeadSpec = z.infer<typeof missionLeadSpecSchema>;

/** B11：预算创建时就能设。不设硬上限要明说无护栏，不给假数字。 */
export const missionCreateBudgetSchema = z
  .object({
    hard_limit_tokens: z.number().int().min(0).nullable(),
    period: z.enum(["daily", "weekly", "monthly", "mission_total", "none"]).default("weekly"),
  })
  .strict();
export type MissionCreateBudget = z.infer<typeof missionCreateBudgetSchema>;

/**
 * 创建使命请求体：契约字段平铺（旧调用方照常能用），外加可选的
 * lead 选择和预算。没给 lead 时使命先建草稿，周期会明确报「还没
 * 选 lead」，不静默退回 mock；环境变量改默认的做法已经退役，
 * 只剩测试注入。
 */
export const createMissionBodySchema = missionContractSchema.extend({
  lead: missionLeadSpecSchema.optional(),
  budget: missionCreateBudgetSchema.optional(),
});

export type CreateMissionBody = z.infer<typeof createMissionBodySchema>;

/** 修订使命契约请求体（并发冲突 → 409 NXC-MISSION-VERSION_CONFLICT，CT1 实现）。 */
export const patchMissionContractBodySchema = z
  .object({
    base_version: z.number().int().min(1),
    contract: missionContractSchema,
    change_summary: z.string().min(1).max(500).optional(),
    approved_by: z.string().nullable().optional(),
  })
  .strict();

export type PatchMissionContractBody = z.infer<typeof patchMissionContractBodySchema>;
