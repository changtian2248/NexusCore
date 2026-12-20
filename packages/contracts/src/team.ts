import { z } from "zod";
import { dispatchRecordSchema } from "./dispatch.js";
import { turnErrorSchema, usageSchema } from "./events.js";

/** 团队状态。 */
export const TEAM_STATUSES = ["active", "paused", "completed", "archived"] as const;
export type TeamStatus = (typeof TEAM_STATUSES)[number];

/** 成员角色。 */
export const TEAM_MEMBER_ROLES = ["lead", "member"] as const;
export type TeamMemberRole = (typeof TEAM_MEMBER_ROLES)[number];

/** 成员状态。 */
export const TEAM_MEMBER_STATUSES = [
  "idle",
  "running",
  "waiting_approval",
  "waiting_message",
  "suspended",
  "unavailable",
  "failed",
  "stopped",
] as const;
export type TeamMemberStatus = (typeof TEAM_MEMBER_STATUSES)[number];

/** 任务状态。 */
export const TEAM_TASK_STATUSES = [
  "pending",
  "blocked",
  "ready",
  "running",
  "paused",
  "review",
  "succeeded",
  "failed",
  "cancelled",
] as const;
export type TeamTaskStatus = (typeof TEAM_TASK_STATUSES)[number];

/** 执行尝试状态。 */
export const TEAM_ATTEMPT_STATUSES = [
  "queued",
  "starting",
  "running",
  "interrupted",
  "succeeded",
  "failed",
  "cancelled",
  "unknown",
] as const;
export type TeamAttemptStatus = (typeof TEAM_ATTEMPT_STATUSES)[number];

/** 消息类型。 */
export const TEAM_MESSAGE_KINDS = ["dm", "broadcast"] as const;
export type TeamMessageKind = (typeof TEAM_MESSAGE_KINDS)[number];

/** 投递状态。 */
export const TEAM_DELIVERY_STATUSES = ["pending", "delivered", "quarantined"] as const;
export type TeamDeliveryStatus = (typeof TEAM_DELIVERY_STATUSES)[number];

/** 团队事件类型。 */
export const TEAM_EVENT_TYPES = [
  "team.created",
  "team.updated",
  "team.paused",
  "team.resumed",
  "team.archived",
  "team.limit",
  "member.created",
  "member.updated",
  "member.status",
  "task.created",
  "task.updated",
  "task.status",
  "attempt.created",
  "attempt.status",
  "message.created",
  "delivery.updated",
  "mailbox.quarantined",
  "mailbox.repaired",
  "dispatch.assigned",
  "dispatch.blocked",
  "dispatch.reassigned",
  "team.budget",
  "isolation.created",
  "isolation.updated",
  "isolation.merged",
  "isolation.conflict",
  "isolation.rolled_back",
] as const;
export type TeamEventType = (typeof TEAM_EVENT_TYPES)[number];

export const teamSchema = z.object({
  id: z.string(),
  name: z.string(),
  parent_session_id: z.string(),
  status: z.enum(TEAM_STATUSES),
  lead_member_id: z.string().nullable(),
  max_messages: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
});

export type Team = z.infer<typeof teamSchema>;

export const teamMemberSchema = z.object({
  id: z.string(),
  team_id: z.string(),
  name: z.string(),
  role: z.enum(TEAM_MEMBER_ROLES),
  harness_id: z.string(),
  harness_slot: z.string().nullable(),
  harness_profile: z.string().nullable(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  permission_mode: z.string().nullable(),
  writable_scope: z.array(z.string()).nullable(),
  status: z.enum(TEAM_MEMBER_STATUSES),
  session_id: z.string(),
  last_error: turnErrorSchema.nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

export type TeamMember = z.infer<typeof teamMemberSchema>;

export const teamArtifactSchema = z
  .object({
    kind: z.string(),
    ref: z.string(),
    label: z.string().optional(),
  })
  .strict();

export type TeamArtifact = z.infer<typeof teamArtifactSchema>;

export const teamTaskSchema = z.object({
  id: z.string(),
  team_id: z.string(),
  title: z.string(),
  description: z.string(),
  acceptance: z.string().nullable(),
  assignee_member_id: z.string().nullable(),
  status: z.enum(TEAM_TASK_STATUSES),
  priority: z.number().int(),
  depends_on: z.array(z.string()),
  writable_scope: z.array(z.string()).nullable(),
  artifacts: z.array(teamArtifactSchema),
  max_attempts: z.number().int(),
  attempt_count: z.number().int(),
  result_summary: z.string().nullable(),
  created_by_member_id: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  started_at: z.string().nullable(),
  ended_at: z.string().nullable(),
  // M4 追加（可选，保持向后兼容）。
  auto_dispatch: z.boolean().optional(),
  dispatch: dispatchRecordSchema.nullable().optional(),
});

export type TeamTask = z.infer<typeof teamTaskSchema>;

export const teamAttemptSchema = z.object({
  id: z.string(),
  task_id: z.string(),
  member_id: z.string(),
  team_id: z.string(),
  attempt_no: z.number().int(),
  status: z.enum(TEAM_ATTEMPT_STATUSES),
  session_id: z.string(),
  turn_id: z.string().nullable(),
  error: turnErrorSchema.nullable(),
  usage: usageSchema.nullable(),
  result_text: z.string().nullable(),
  created_at: z.string(),
  started_at: z.string().nullable(),
  ended_at: z.string().nullable(),
});

export type TeamAttempt = z.infer<typeof teamAttemptSchema>;

export const teamMessageSchema = z.object({
  id: z.string(),
  client_message_id: z.string().nullable(),
  team_id: z.string(),
  from_member_id: z.string(),
  kind: z.enum(TEAM_MESSAGE_KINDS),
  to_member_id: z.string().nullable(),
  body: z.string(),
  auto_reply: z.boolean(),
  in_reply_to_message_id: z.string().nullable(),
  created_at: z.string(),
});

export type TeamMessage = z.infer<typeof teamMessageSchema>;

export const teamDeliverySchema = z.object({
  id: z.string(),
  team_id: z.string(),
  message_id: z.string(),
  recipient_member_id: z.string(),
  seq: z.number().int(),
  status: z.enum(TEAM_DELIVERY_STATUSES),
  delivered_at: z.string().nullable(),
  delivered_turn_id: z.string().nullable(),
  validation_error: z.string().nullable(),
  file_rel: z.string(),
  created_at: z.string(),
});

export type TeamDelivery = z.infer<typeof teamDeliverySchema>;

export const teamEventSchema = z.object({
  seq: z.number().int(),
  team_id: z.string(),
  ts: z.string(),
  type: z.string(),
  data: z.record(z.unknown()),
});

export type TeamEvent = z.infer<typeof teamEventSchema>;

export const teamMemberSpecSchema = z
  .object({
    name: z.string().min(1).max(40),
    harness_id: z.string().min(1),
    harness_slot: z.string().min(1).optional(),
    harness_profile: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    effort: z.string().min(1).optional(),
    permission_mode: z.string().min(1).optional(),
    writable_scope: z.array(z.string().min(1)).nullable().optional(),
  })
  .strict();

export type TeamMemberSpec = z.infer<typeof teamMemberSpecSchema>;

export const createTeamBodySchema = z
  .object({
    name: z.string().min(1).max(80),
    parent_session_id: z.string().min(1),
    lead: teamMemberSpecSchema,
    members: z.array(teamMemberSpecSchema).max(16).optional(),
    max_messages: z.number().int().min(1).max(100000).optional(),
  })
  .strict();

export type CreateTeamBody = z.infer<typeof createTeamBodySchema>;

/** 新增成员与成员规格同构。 */
export const addTeamMemberBodySchema = teamMemberSpecSchema;

export type AddTeamMemberBody = z.infer<typeof addTeamMemberBodySchema>;

export const patchTeamMemberBodySchema = z
  .object({
    name: z.string().min(1).max(40).optional(),
    harness_id: z.string().min(1).optional(),
    harness_slot: z.string().min(1).nullable().optional(),
    harness_profile: z.string().min(1).nullable().optional(),
    model: z.string().min(1).nullable().optional(),
    effort: z.string().min(1).nullable().optional(),
    permission_mode: z.string().min(1).nullable().optional(),
    writable_scope: z.array(z.string().min(1)).nullable().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: "至少提供一个要修改的字段" });

export type PatchTeamMemberBody = z.infer<typeof patchTeamMemberBodySchema>;

export const createTeamTaskBodySchema = z
  .object({
    title: z.string().min(1).max(200),
    description: z.string().min(1).max(20000),
    acceptance: z.string().max(20000).nullable().optional(),
    assignee_member_id: z.string().min(1).nullable().optional(),
    priority: z.number().int().min(0).max(1000).optional(),
    depends_on: z.array(z.string().min(1)).max(64).optional(),
    writable_scope: z.array(z.string().min(1)).nullable().optional(),
    max_attempts: z.number().int().min(1).max(10).optional(),
    artifacts: z.array(teamArtifactSchema).max(64).optional(),
    auto_dispatch: z.boolean().optional(),
  })
  .strict();

export type CreateTeamTaskBody = z.infer<typeof createTeamTaskBodySchema>;

export const patchTeamTaskBodySchema = z
  .object({
    title: z.string().min(1).max(200).optional(),
    description: z.string().min(1).max(20000).optional(),
    acceptance: z.string().max(20000).nullable().optional(),
    assignee_member_id: z.string().min(1).nullable().optional(),
    priority: z.number().int().min(0).max(1000).optional(),
    depends_on: z.array(z.string().min(1)).max(64).optional(),
    writable_scope: z.array(z.string().min(1)).nullable().optional(),
    max_attempts: z.number().int().min(1).max(10).optional(),
    auto_dispatch: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: "至少提供一个要修改的字段" });

export type PatchTeamTaskBody = z.infer<typeof patchTeamTaskBodySchema>;

export const sendTeamMessageBodySchema = z
  .object({
    from_member_id: z.string().min(1),
    kind: z.enum(TEAM_MESSAGE_KINDS),
    to_member_id: z.string().min(1).nullable().optional(),
    body: z.string().min(1).max(20000),
    client_message_id: z.string().min(1).max(80).optional(),
    in_reply_to_message_id: z.string().min(1).nullable().optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.kind === "dm" && (typeof v.to_member_id !== "string" || v.to_member_id.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["to_member_id"],
        message: "私信必须指定收件人",
      });
    }
    if (v.kind === "broadcast" && v.to_member_id !== undefined && v.to_member_id !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["to_member_id"],
        message: "广播不能指定收件人",
      });
    }
  });

export type SendTeamMessageBody = z.infer<typeof sendTeamMessageBodySchema>;

export const teamEventsQuerySchema = z
  .object({
    after_seq: z.coerce.number().int().min(0).default(0),
    limit: z.coerce.number().int().min(1).max(1000).default(200),
  })
  .strict();

export type TeamEventsQuery = z.infer<typeof teamEventsQuerySchema>;
