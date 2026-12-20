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

/** 创建使命请求体（与契约同构）。 */
export const createMissionBodySchema = missionContractSchema;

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
