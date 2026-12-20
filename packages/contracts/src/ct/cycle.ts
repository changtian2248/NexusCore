/**
 * CT 循环与调度契约（CT0_SPEC §3.3）。
 * `wakePolicySchema` 在此定义，由 `mission.ts` import。
 */
import { z } from "zod";

/** 循环状态。 */
export const CYCLE_STATUSES = [
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
] as const;
export type CycleStatus = (typeof CYCLE_STATUSES)[number];

/** 触发来源。 */
export const TRIGGER_KINDS = [
  "timer",
  "event",
  "manual",
  "monitor",
  "approval",
  "budget_refresh",
  "recovery",
] as const;
export type TriggerKind = (typeof TRIGGER_KINDS)[number];

/** 唤醒策略模式。 */
export const WAKE_POLICY_MODES = ["agent_decides", "interval", "manual_only"] as const;
export type WakePolicyMode = (typeof WAKE_POLICY_MODES)[number];

/** 唤醒策略（默认值：agent_decides / 3600s / 30 天 / UTC）。 */
export const wakePolicySchema = z
  .object({
    mode: z.enum(WAKE_POLICY_MODES).default("agent_decides"),
    min_cooldown_seconds: z.number().int().min(0).default(3600),
    // CT1 追加：定频唤醒间隔（秒）；省略 → null（输出总含该字段）。
    interval_seconds: z.number().int().positive().nullable().default(null),
    max_next_wake_days: z.number().int().min(1).default(30),
    timezone: z.string().default("UTC"),
  })
  .strict();

export type WakePolicy = z.infer<typeof wakePolicySchema>;

/** 使命循环（视图）。 */
export const missionCycleSchema = z
  .object({
    id: z.string(),
    mission_id: z.string(),
    cycle_no: z.number().int().min(1),
    trigger_kind: z.enum(TRIGGER_KINDS),
    trigger_event_id: z.string().nullable(),
    status: z.enum(CYCLE_STATUSES),
    summary: z.string().nullable(),
    lease_owner: z.string().nullable(),
    lease_expires_at: z.string().nullable(),
    started_at: z.string().nullable(),
    ended_at: z.string().nullable(),
    created_at: z.string(),
  })
  .strict();

export type MissionCycle = z.infer<typeof missionCycleSchema>;

/** 调度条目（视图）。 */
export const scheduleSchema = z
  .object({
    id: z.string(),
    mission_id: z.string(),
    kind: z.enum(["wake", "review", "monitor"]),
    status: z.enum(["active", "paused", "cancelled", "fired"]),
    next_wake_at: z.string().nullable(),
    timezone: z.string(),
    interval_seconds: z.number().int().min(1).nullable(),
    reason: z.string().nullable(),
    created_by_agent_id: z.string().nullable(),
    dedupe_key: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();

export type Schedule = z.infer<typeof scheduleSchema>;

/** 触发事件（视图）。 */
export const triggerEventSchema = z
  .object({
    id: z.string(),
    mission_id: z.string(),
    kind: z.enum(TRIGGER_KINDS),
    source: z.string().min(1),
    dedupe_key: z.string().min(1),
    payload: z.record(z.unknown()),
    status: z.enum(["pending", "claimed", "processed", "skipped", "failed"]),
    cycle_id: z.string().nullable(),
    received_at: z.string(),
    processed_at: z.string().nullable(),
  })
  .strict();

export type TriggerEvent = z.infer<typeof triggerEventSchema>;
