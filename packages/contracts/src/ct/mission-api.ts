/**
 * CT1 使命 API 契约（CT1_SPEC §2.3）。
 * 仅由 `index.ts` 导出；其它契约模块不 import 本文件，避免循环依赖。
 */
import { z } from "zod";
import { sessionViewSchema } from "../session.js";
import { agentBindingSchema, agentSchema } from "./agent.js";
import { missionCycleSchema, scheduleSchema, triggerEventSchema } from "./cycle.js";
import { missionEventSchema } from "./mission-events.js";
import { policyVerdictSchema } from "./policy.js";
import { decisionSchema } from "./decision.js";
import { MISSION_STATUSES, missionSchema } from "./mission.js";

/** 使命动作请求体（start / pause / resume / stop）。 */
export const missionActionBodySchema = z
  .object({
    reason: z.string().min(1).max(500).optional(),
    /** B15：true = 在跑的那轮跑完再停；缺省立即取消在跑轮次。 */
    finish_current_turn: z.boolean().optional(),
  })
  .strict();

export type MissionActionBody = z.infer<typeof missionActionBodySchema>;

/** 唤醒使命请求体（wake）。 */
export const wakeMissionBodySchema = z
  .object({
    reason: z.string().min(1).max(500).optional(),
    client_request_id: z.string().min(1).max(120).optional(),
  })
  .strict();

export type WakeMissionBody = z.infer<typeof wakeMissionBodySchema>;

/** 使命详情（响应）。 */
export const missionDetailSchema = z
  .object({
    mission: missionSchema,
    agents: z.array(agentSchema),
    schedules: z.array(scheduleSchema),
    active_cycle: missionCycleSchema.nullable(),
    latest_cycle: missionCycleSchema.nullable(),
  })
  .strict();

export type MissionDetail = z.infer<typeof missionDetailSchema>;

/** 使命列表查询（status 省略 = 全部状态；limit 默认 50）。 */
export const missionListQuerySchema = z
  .object({
    status: z.enum(MISSION_STATUSES).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict();

export type MissionListQuery = z.infer<typeof missionListQuerySchema>;

/** 使命事件查询（after_seq 默认 0；支持 before_seq / tail 尾页与倒序翻页；limit 默认 100）。 */
export const missionEventsQuerySchema = z
  .object({
    after_seq: z.coerce.number().int().min(0).default(0),
    before_seq: z.coerce.number().int().min(1).optional(),
    tail: z
      .union([z.boolean(), z.enum(["1", "0", "true", "false"])])
      .transform((v) => v === true || v === "1" || v === "true")
      .optional(),
    limit: z.coerce.number().int().min(1).max(500).default(100),
  })
  .strict();

export type MissionEventsQuery = z.infer<typeof missionEventsQuerySchema>;

/** 使命事件分页（响应）。 */
export const missionEventsPageSchema = z
  .object({
    events: z.array(missionEventSchema),
    last_seq: z.number().int(),
    first_seq: z.number().int().nullable().optional(),
    head_seq: z.number().int(),
    has_more: z.boolean(),
  })
  .strict();

export type MissionEventsPage = z.infer<typeof missionEventsPageSchema>;

/** 唤醒使命响应（202）。 */
export const wakeMissionResponseSchema = z
  .object({
    mission: missionSchema,
    trigger: triggerEventSchema,
  })
  .strict();

export type WakeMissionResponse = z.infer<typeof wakeMissionResponseSchema>;

/** 策略判定响应（CT2 §1.5）。 */
export const policyEvaluateResponseSchema = z
  .object({
    verdict: policyVerdictSchema,
  })
  .strict();

export type PolicyEvaluateResponse = z.infer<typeof policyEvaluateResponseSchema>;

/** 创建决策响应（CT2 §1.5）。 */
export const decisionCreateResponseSchema = z
  .object({
    decision: decisionSchema,
  })
  .strict();

export type DecisionCreateResponse = z.infer<typeof decisionCreateResponseSchema>;

/** 决策列表响应（CT2 §1.5）。 */
export const decisionListResponseSchema = z
  .object({
    decisions: z.array(decisionSchema),
  })
  .strict();

export type DecisionListResponse = z.infer<typeof decisionListResponseSchema>;

/** 决策回复响应（CT2 §1.5）。 */
export const decisionRespondResponseSchema = z
  .object({
    decision: decisionSchema,
  })
  .strict();

export type DecisionRespondResponse = z.infer<typeof decisionRespondResponseSchema>;

/** 预算增额申请响应（CT2 §1.5）。 */
export const budgetIncreaseResponseSchema = z
  .object({
    decision: decisionSchema,
  })
  .strict();

export type BudgetIncreaseResponse = z.infer<typeof budgetIncreaseResponseSchema>;

/** Agent 详情响应（CT4 §2.3；当前绑定可为空）。 */
export const agentDetailResponseSchema = z
  .object({
    agent: agentSchema,
    binding: agentBindingSchema.nullable(),
  })
  .strict();

export type AgentDetailResponse = z.infer<typeof agentDetailResponseSchema>;

/** Agent 换绑响应（CT4 §2.3；返回新绑定与新会话）。 */
export const agentBindingChangeResponseSchema = z
  .object({
    agent: agentSchema,
    binding: agentBindingSchema,
    session: sessionViewSchema,
  })
  .strict();

export type AgentBindingChangeResponse = z.infer<typeof agentBindingChangeResponseSchema>;
