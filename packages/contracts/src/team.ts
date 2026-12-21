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
  "waiting",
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

/**
 * 投递状态。failed = 唤醒重试用尽、或错误要人动手/是我们自己的 bug，
 * 系统已经停手并喊了 lead；消息没丢，修好之后 repairInbox 把它放回
 * pending 重新来。别把这种投递继续标 pending——那样看起来像马上会
 * 投，实际永远不会。
 */
export const TEAM_DELIVERY_STATUSES = ["pending", "claimed", "delivered", "quarantined", "failed"] as const;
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
  "delivery.failed",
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
  "team.completed",
  "member.removed",
  "member.lost",
  "member.intervention",
  "task.adjudicated",
  "task.submitted",
  "task.waiting",
  "discussion.blocked",
  "discussion.released",
  "approval.requested",
  "approval.resolved",
  "worker.error",
  "acceptance.passed",
  "acceptance.failed",
  "handoff.created",
  "team.identity_issued",
  "team.identity_rotated",
  "team.identity_revoked",
] as const;
export type TeamEventType = (typeof TEAM_EVENT_TYPES)[number];

/** 8.6：NexusCore 自签发的团队身份令牌前缀与作用域（不绑定任何第三方 harness 凭据）。 */
export const TEAM_IDENTITY_TOKEN_PREFIX = "nxc_tid_";
export const TEAM_IDENTITY_SCOPES_LEAD = ["team:message:send", "team:broadcast", "team:dispatch"] as const;
export const TEAM_IDENTITY_SCOPES_MEMBER = ["team:message:send"] as const;
export const TEAM_IDENTITY_SOURCES = ["nexuscore_team_identity", "owner", "system"] as const;
export type TeamIdentitySource = (typeof TEAM_IDENTITY_SOURCES)[number];

export const teamIdentitySchema = z.object({
  id: z.string(),
  team_id: z.string(),
  member_id: z.string(),
  role: z.enum(TEAM_MEMBER_ROLES),
  issuer: z.literal("nexuscore"),
  token_source: z.literal("nexuscore_team_identity"),
  credential_id: z.string(),
  scopes: z.array(z.string()),
  fingerprint: z.string(),
  created_at: z.string(),
  expires_at: z.string().nullable(),
  revoked_at: z.string().nullable(),
  last_used_at: z.string().nullable(),
});
export type TeamIdentity = z.infer<typeof teamIdentitySchema>;

export const rotateTeamIdentityBodySchema = z
  .object({
    member_id: z.string().min(1).optional(),
  })
  .strict();
export type RotateTeamIdentityBody = z.infer<typeof rotateTeamIdentityBodySchema>;

export const verifyTeamMessageIdentityResponseSchema = z.object({
  message_id: z.string(),
  team_id: z.string(),
  from_member_id: z.string(),
  verified: z.boolean(),
  identity_source: z.enum(TEAM_IDENTITY_SOURCES).nullable(),
  identity_credential_id: z.string().nullable(),
  identity_fingerprint: z.string().nullable(),
  identity_digest: z.string().nullable(),
  reason: z.string(),
});
export type VerifyTeamMessageIdentityResponse = z.infer<typeof verifyTeamMessageIdentityResponseSchema>;


/**
 * B7 程序验收检查。成员说做完不算完：命令由程序在隔离区真跑，
 * 文件/产物/diff 范围由程序真看。命令是任意执行面——用户在主人面
 * 写下的、或项目里以前批准记住的才直接生效，模型提议的新命令先
 * 进审批收件箱，批了才启动任务。
 */
export const acceptanceCheckSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("command"),
    command: z.string().min(1).max(2000),
    timeout_seconds: z.number().int().min(5).max(3600).optional(),
    label: z.string().max(120).optional(),
  }).strict(),
  z.object({ kind: z.literal("file_exists"), path: z.string().min(1).max(1000), label: z.string().max(120).optional() }).strict(),
  // 产物 = 存在、非空、而且是这次任务真改出来的（在程序变更清单里）。
  z.object({ kind: z.literal("artifact"), path: z.string().min(1).max(1000), label: z.string().max(120).optional() }).strict(),
]);
export type AcceptanceCheck = z.infer<typeof acceptanceCheckSchema>;

/** work = 交付活；exploration = 探索性，走轻门（轻门也是门：非空结论+范围）。 */
export const TEAM_TASK_KINDS = ["work", "exploration"] as const;
export type TeamTaskKind = (typeof TEAM_TASK_KINDS)[number];

export const teamSchema = z.object({
  id: z.string(),
  name: z.string(),
  parent_session_id: z.string(),
  status: z.enum(TEAM_STATUSES),
  lead_member_id: z.string().nullable(),
  max_messages: z.number().int(),
  // B4/B5：防环与授权边界。旧客户端不认识也无妨（多字段），服务端永远给真值。
  max_members: z.number().int().optional(),
  // 列表摘要带人数，侧栏不用逐个团队拉详情数人头。
  member_count: z.number().int().optional(),
  discussion_turn_budget: z.number().int().optional(),
  discussion_turns_used: z.number().int().optional(),
  broadcast_cooldown_seconds: z.number().int().optional(),
  closeout: z.record(z.unknown()).nullable().optional(),
  // B6：项目目录（默认继承父会话）；null = 没选项目，文件任务会被拦下，界面明说。
  workspace_path: z.string().nullable().optional(),
  project_id: z.string().nullable().optional(),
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
  instance_id: z.string().nullable().optional(),
  workspace_path: z.string().nullable().optional(),
  removed_at: z.string().nullable().optional(),
  last_seen_at: z.string().nullable().optional(),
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
  // B4：状态原因（阻塞因谁失败/在等谁/为什么进 review）与结构化提交结果。
  status_reason: z.string().nullable().optional(),
  result: z.record(z.unknown()).nullable().optional(),
  // B6/B7：任务分型、程序验收、返工账、等合并/等验收的事实。
  task_kind: z.enum(TEAM_TASK_KINDS).optional(),
  acceptance_checks: z.array(acceptanceCheckSchema).optional(),
  acceptance_commands_approved: z.boolean().optional(),
  include_dirty_workspace: z.boolean().optional(),
  rework_count: z.number().int().optional(),
  gate: z.record(z.unknown()).nullable().optional(),
  handoff_id: z.string().nullable().optional(),
  /** B12：lead 分配的任务硬配额（唯一预算闸真拦）；null = 没单独配额。 */
  budget_tokens: z.number().int().nullable().optional(),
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
  isolation_id: z.string().nullable().optional(),
  acceptance: z.record(z.unknown()).nullable().optional(),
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
  sender_kind: z.enum(["member", "system", "user"]).optional(),
  in_reply_to_message_id: z.string().nullable(),
  /** 8.6：消息对外身份审计字段（旧消息为 null，不伪造）。 */
  identity_source: z.enum(TEAM_IDENTITY_SOURCES).nullable().optional(),
  identity_credential_id: z.string().nullable().optional(),
  identity_fingerprint: z.string().nullable().optional(),
  identity_digest: z.string().nullable().optional(),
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
  claimed_at: z.string().nullable().optional(),
  acknowledged_at: z.string().nullable().optional(),
  // 唤醒重试的账：真失败过几次（限流等窗口的不算）、最早什么时候再试、
  // 上一次为什么失败。旧行没有这几项，optional 不回填造数。
  wake_attempts: z.number().int().optional(),
  next_attempt_at: z.string().nullable().optional(),
  last_error: z.record(z.unknown()).nullable().optional(),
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
    // B5：供应商经执行器实例进来（A4），不另设一套供应商字段。
    instance_id: z.string().min(1).optional(),
    // B6：成员自己的项目目录；不写继承团队（团队继承父会话）。
    workspace_path: z.string().min(1).nullable().optional(),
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
    max_members: z.number().int().min(1).max(64).optional(),
    discussion_turn_budget: z.number().int().min(1).max(10000).optional(),
    workspace_path: z.string().min(1).nullable().optional(),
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
    workspace_path: z.string().min(1).nullable().optional(),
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
    task_kind: z.enum(TEAM_TASK_KINDS).optional(),
    acceptance_checks: z.array(acceptanceCheckSchema).max(32).optional(),
    include_dirty_workspace: z.boolean().optional(),
    budget_tokens: z.number().int().positive().nullable().optional(),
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
    task_kind: z.enum(TEAM_TASK_KINDS).optional(),
    acceptance_checks: z.array(acceptanceCheckSchema).max(32).optional(),
    include_dirty_workspace: z.boolean().optional(),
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
    before_seq: z.coerce.number().int().min(1).optional(),
    tail: z
      .union([z.boolean(), z.enum(["1", "0", "true", "false"])])
      .transform((v) => v === true || v === "1" || v === "true")
      .optional(),
    limit: z.coerce.number().int().min(1).max(1000).default(200),
  })
  .strict();

export type TeamEventsQuery = z.infer<typeof teamEventsQuerySchema>;

/** B4：团队设置（消息上限以前指着不存在的操作，现在真有这个端点）。 */
export const patchTeamBodySchema = z
  .object({
    name: z.string().min(1).max(80).optional(),
    max_messages: z.number().int().min(1).max(100000).optional(),
    max_members: z.number().int().min(1).max(64).optional(),
    discussion_turn_budget: z.number().int().min(1).max(10000).optional(),
    broadcast_cooldown_seconds: z.number().int().min(0).max(3600).optional(),
    /** 人工放行：把本段讨论轮次计数清零，pending 投递下一 tick 继续。 */
    release_discussion: z.boolean().optional(),
    workspace_path: z.string().min(1).nullable().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: "至少提供一个要修改的字段" });
export type PatchTeamBody = z.infer<typeof patchTeamBodySchema>;

/** B4：review/failed 的人工裁决。attempt 历史永远保留。 */
export const adjudicateTeamTaskBodySchema = z
  .object({
    action: z.enum(["retry", "reassign", "abandon", "accept"]),
    member_id: z.string().min(1).nullable().optional(),
    note: z.string().max(2000).optional(),
    extra_attempts: z.number().int().min(1).max(10).optional(),
  })
  .strict();
export type AdjudicateTeamTaskBody = z.infer<typeof adjudicateTeamTaskBodySchema>;

export const completeTeamBodySchema = z
  .object({
    force: z.boolean().optional(),
    summary: z.string().max(20000).optional(),
  })
  .strict();
export type CompleteTeamBody = z.infer<typeof completeTeamBodySchema>;

export const replaceTeamMemberBodySchema = z
  .object({
    member: teamMemberSpecSchema,
    transfer_tasks: z.boolean().optional(),
  })
  .strict();
export type ReplaceTeamMemberBody = z.infer<typeof replaceTeamMemberBodySchema>;

/** B6 交接信封的判断部分可编辑（事实部分程序填，改不动）。 */
export const patchHandoffBodySchema = z
  .object({
    summary: z.string().max(20000).nullable().optional(),
    open_questions: z.array(z.string().max(2000)).max(64).optional(),
    next_steps: z.array(z.string().max(2000)).max(64).optional(),
    constraints: z.array(z.string().max(2000)).max(64).optional(),
    archived: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: "至少提供一个要修改的字段" });
export type PatchHandoffBody = z.infer<typeof patchHandoffBodySchema>;
