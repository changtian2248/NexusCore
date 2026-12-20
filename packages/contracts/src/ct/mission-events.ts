/**
 * CT 使命事件契约（CT0_SPEC §3.9）。
 * 本阶段不改 `events.ts` 的 `WsServerMessage`（`mission.event` 在 CT1 接入）。
 */
import { z } from "zod";

/** 使命事件类型（36 个，顺序按 §3.9 + CT1/CT2/B11/B12 追加，不得缺/重）。 */
export const MISSION_EVENT_TYPES = [
  "mission.created",
  "mission.contract_updated",
  "mission.started",
  "mission.paused",
  "mission.resumed",
  "mission.stopped",
  "mission.completed",
  "mission.archived",
  "cycle.started",
  "cycle.completed",
  "cycle.failed",
  "cycle.cancelled",
  "cycle.checkpointed",
  "wake.scheduled",
  "wake.triggered",
  "wake.skipped",
  "task.assigned",
  "review.started",
  "review.completed",
  "decision.requested",
  "decision.responded",
  "budget.reserved",
  "budget.settled",
  "budget.exhausted",
  "budget.increase_requested",
  "budget.increase_granted",
  // B3：软上限跨越通知；跨周期批准被拒入账。
  "budget.soft_limit",
  "budget.increase_expired",
  "memory.updated",
  "policy.updated",
  "schedule.created",
  "recovery.started",
  "recovery.completed",
  "policy.denied",
  // B11/B12
  "feedback.received",
  "agent.created",
] as const;
export type MissionEventType = (typeof MISSION_EVENT_TYPES)[number];

/** 使命事件可见性。 */
export const MISSION_EVENT_VISIBILITIES = ["mission", "user"] as const;
export type MissionEventVisibility = (typeof MISSION_EVENT_VISIBILITIES)[number];

/** 使命事件（视图）。 */
export const missionEventSchema = z
  .object({
    id: z.string(),
    mission_id: z.string(),
    seq: z.number().int().min(1),
    cycle_id: z.string().nullable(),
    task_id: z.string().nullable(),
    agent_id: z.string().nullable(),
    type: z.enum(MISSION_EVENT_TYPES),
    data: z.record(z.unknown()),
    dedupe_key: z.string().nullable(),
    schema_version: z.literal(1),
    visibility: z.enum(MISSION_EVENT_VISIBILITIES),
    created_at: z.string(),
  })
  .strict();

export type MissionEvent = z.infer<typeof missionEventSchema>;
