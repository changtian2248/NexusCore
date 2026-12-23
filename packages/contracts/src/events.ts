import { z } from "zod";
import type { BackupJob } from "./backup.js";
import { installJobSchema } from "./install.js";
import { attachmentViewSchema, sessionViewSchema } from "./session.js";
import type { TeamEvent } from "./team.js";
import type { MissionEvent } from "./ct/mission-events.js";
import type { NodeProtocolEvent } from "./nodes.js";
import { approvalItemSchema } from "./approvals.js";
import { eventDataSchemasV2Additions } from "./contract-v2.js";

export const TURN_STATUSES = [
  "running",
  // A7：原生进程真阻塞在审批上。这个状态以前只存在于使命契约里，
  // 轮次从来没被设置过——现在审批服务挂起 promise 时真写它。
  "waiting_approval",
  "succeeded",
  "failed",
  "cancelled",
  "interrupted",
  "unknown",
] as const;
export type TurnStatus = (typeof TURN_STATUSES)[number];

export const usageSchema = z.object({
  input_tokens: z.number().int().nullable(),
  output_tokens: z.number().int().nullable(),
  cache_read_tokens: z.number().int().nullable(),
  cache_write_tokens: z.number().int().nullable(),
  reasoning_tokens: z.number().int().nullable(),
  total_tokens: z.number().int().nullable(),
  // A1：mock 的数字标 simulated，估算标 estimate。provider 只许给真实执行器报回来的官方用量。
  source: z.enum(["provider", "estimate", "simulated", "unknown"]),
  final: z.boolean(),
  // B2：步/事件 id，增量合并靠它去重。没有 id 就不猜——十步各一百万
  // 和同一行重发十遍长得一模一样，宁可信适配器给的 id。
  event_id: z.string().nullable().optional(),
});

export type Usage = z.infer<typeof usageSchema>;

export const turnErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
  hint: z.string().nullable(),
  // A9：分类和处置语义跟着轮次错误走，UI 和团队重试不用再猜码表。
  // 旧轮次没有这几项，所以 optional，不回填造数。
  error_class: z.string().nullable().optional(),
  disposition: z.enum(["retry", "wait_reset", "user_action", "our_bug"]).nullable().optional(),
  retryable: z.boolean().nullable().optional(),
  retry_after_ms: z.number().int().nullable().optional(),
});

export type TurnError = z.infer<typeof turnErrorSchema>;

export const eventDataSchemas = {
  "session.updated": z.object({ session: sessionViewSchema }).strict(),
  "user.message": z.object({ item_id: z.string(), text: z.string(), attachments: z.array(attachmentViewSchema).optional() }).strict(),
  "turn.started": z
    .object({
      turn_id: z.string(),
      ordinal: z.number().int(),
      harness: z.string(),
      model: z.string().nullable(),
      effort: z.string().nullable(),
      permission_mode: z.string().nullable(),
    })
    .strict(),
  "harness.session": z.object({ harness_session_id: z.string() }).strict(),
  "item.text.delta": z.object({ item_id: z.string(), delta: z.string() }).strict(),
  "item.reasoning.delta": z.object({ item_id: z.string(), delta: z.string() }).strict(),
  "item.tool_call": z
    .object({
      item_id: z.string(),
      call_id: z.string(),
      tool: z.string(),
      input: z.unknown(),
    })
    .strict(),
  "item.tool_result": z
    .object({
      item_id: z.string(),
      call_id: z.string(),
      status: z.enum(["ok", "error"]),
      output: z.unknown().nullable(),
      error: z.string().nullable(),
    })
    .strict(),
  usage: z.object({ usage: usageSchema }).strict(),
  "turn.completed": z
    .object({
      turn_id: z.string(),
      status: z.enum(["succeeded", "failed", "cancelled", "interrupted", "unknown"]),
      error: turnErrorSchema.nullable(),
    })
    .strict(),
  "adapter.warning": z.object({ code: z.string(), message: z.string() }).strict(),
  // v2 独立诊断事件（与 contract-v2.ts 共享唯一 schema，不再只挤在 adapter.warning 字符串里）。
  "context.compacted": eventDataSchemasV2Additions["context.compacted"],
  "model.replaced": eventDataSchemasV2Additions["model.replaced"],
  "adapter.unknown_event": eventDataSchemasV2Additions["adapter.unknown_event"],
  // A7：审批事件。条目只有脱敏摘要，原文参数不进事件史。
  "approval.requested": z.object({ item: approvalItemSchema }).strict(),
  // C16：会话里的记忆事件，低干扰、可点开看实际内容。注入事件带这轮
  // 真投的索引文本（增量/没投也明说），提取事件带写了哪几条、哪一版。
  "memory.injected": z
    .object({
      delivery: z.enum(["full", "delta", "none"]),
      harness: z.string(),
      scopes: z.array(
        z.object({
          scope_id: z.string(),
          name: z.string(),
          entry_ids: z.array(z.string()),
          entry_count: z.number().int(),
          truncated: z.boolean(),
          quarantined_count: z.number().int(),
        }).strict(),
      ),
      index_text: z.string(),
      injected_bytes: z.number().int(),
      token_estimate: z.number().int(),
      degradation_labels: z.array(z.string()),
    })
    .strict(),
  "memory.extracted": z
    .object({
      job_id: z.string(),
      scope_id: z.string(),
      created: z.number().int(),
      updated: z.number().int(),
      skipped: z.number().int(),
      entries: z.array(
        z.object({
          entry_id: z.string(),
          title: z.string(),
          revision: z.number().int(),
          action: z.enum(["created", "updated", "deduplicated", "quarantined", "rule_candidate"]),
        }).strict(),
      ),
      /** 被内容级墓碑挡下的候选数：删过的事实这轮又被提到，没复活。 */
      tombstoned: z.number().int(),
    })
    .strict(),
  "memory.saved": z
    .object({
      scope_id: z.string(),
      entry_id: z.string(),
      title: z.string(),
      revision: z.number().int(),
      action: z.enum(["created", "updated", "forgotten", "archived"]),
      source: z.string(),
    })
    .strict(),
  "approval.decided": z
    .object({
      item: approvalItemSchema,
      /** allow_once/allow_session/allow_modified/deny/timeout/cancelled/policy_deny。 */
      outcome: z.string(),
    })
    .strict(),
} as const;

export type EventType = keyof typeof eventDataSchemas;

export type EventDataMap = {
  [K in EventType]: z.infer<(typeof eventDataSchemas)[K]>;
};

export const eventSchema = z.object({
  seq: z.number().int(),
  session_id: z.string(),
  turn_id: z.string().nullable(),
  ts: z.string(),
  type: z.string(),
  data: z.record(z.unknown()),
});

export type NexusEvent = z.infer<typeof eventSchema>;

const queryBoolSchema = z
  .union([z.boolean(), z.enum(["1", "0", "true", "false"])])
  .transform((v) => v === true || v === "1" || v === "true");

export const eventsQuerySchema = z.object({
  after_seq: z.coerce.number().int().min(0).default(0),
  before_seq: z.coerce.number().int().min(1).optional(),
  tail: queryBoolSchema.optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(500),
  session_id: z.string().min(1).optional(),
});

export const eventsPageSchema = z.object({
  events: z.array(eventSchema),
  last_seq: z.number().int(),
  first_seq: z.number().int().nullable().optional(),
  head_seq: z.number().int(),
  has_more: z.boolean(),
});

export type EventsPage = z.infer<typeof eventsPageSchema>;

export const wsClientMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ping") }).strict(),
]);

export type WsServerMessage =
  | { type: "event"; event: NexusEvent }
  | { type: "ready"; head_seq: number }
  | { type: "pong" }
  // 安装任务的实时广播。不写入会话 events 表，不影响 seq / ready。
  | { type: "install.job"; job: z.infer<typeof installJobSchema> }
  // 备份/恢复任务的实时广播。同样不进会话 events 表。
  | { type: "backup.job"; job: BackupJob }
  // 团队事件实时广播。不写入会话 events 表，不影响 seq / ready。
  | { type: "team.event"; event: TeamEvent }
  // CT1 追加：使命事件实时广播。
  | { type: "mission.event"; event: MissionEvent }
  // 多端节点协议与手机操控实时广播（不进会话 events 表，不影响 seq / ready）。
  | { type: "node.event"; event: NodeProtocolEvent }
  | { type: "phone_control.event"; event: NodeProtocolEvent };
