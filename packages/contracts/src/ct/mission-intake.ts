/**
 * B11 对话建契约（intake）+ B12 反馈入周期契约。
 *
 * intake 不是一张大表单：用户给一句愿景，lead 会话真追问（目标、
 * 成功指标、非目标、截止、范围、预算和周期、停止条件、哪些能自己
 * 决定、哪些必须等他），问够了才产出一份可编辑的契约草稿。表单
 * 是对话结果的可编辑视图，不是入口本身。确认时 lead 就是 intake
 * 那个会话本人（接缝5：同一 session_id，kind 保持 user_chat），
 * 用户谈过的一切天然在场，不用搬运。
 */
import { z } from "zod";
import { missionContractSchema, missionCreateBudgetSchema, missionLeadSpecSchema } from "./mission.js";

export const MISSION_INTAKE_STATUSES = ["collecting", "ready", "confirmed", "abandoned"] as const;
export type MissionIntakeStatus = (typeof MISSION_INTAKE_STATUSES)[number];

/** intake 视图。draft 是模型产出的契约草稿（未确认前只是草稿）。 */
export const missionIntakeSchema = z
  .object({
    id: z.string(),
    session_id: z.string(),
    status: z.enum(MISSION_INTAKE_STATUSES),
    vision: z.string(),
    /** 模型这轮追问的问题；ready 后为空。 */
    questions: z.array(z.string()),
    /** 模型给的契约草稿；collecting 时可能已经有半成品。 */
    draft: missionContractSchema.nullable(),
    /** 模型建议的预算（用户确认时可改）；null = 还没问到/没建议。 */
    suggested_budget: missionCreateBudgetSchema.nullable(),
    /** 还缺什么（服务端按契约完整性算，不信模型自报问够了）。 */
    missing: z.array(z.string()),
    mission_id: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();
export type MissionIntake = z.infer<typeof missionIntakeSchema>;

/**
 * 开始 intake：要么在已有普通会话里谈（session_id，那个会话之后
 * 就是 lead 本人），要么按实例/执行器新开一个 lead 会话。mock 必须
 * 明写 rehearsal。
 */
export const createMissionIntakeBodySchema = z
  .object({
    vision: z.string().min(1).max(4000),
    session_id: z.string().min(1).optional(),
    instance_id: z.string().min(1).optional(),
    harness_id: z.string().min(1).max(80).optional(),
    model: z.string().nullable().optional(),
    effort: z.string().nullable().optional(),
    permission_mode: z.string().nullable().optional(),
    workspace_path: z.string().nullable().optional(),
    rehearsal: z.boolean().default(false),
    /** 用户时区（IANA）。界面传系统时区，CLI 传本机时区；不写死 UTC。 */
    timezone: z.string().min(1).max(80).optional(),
  })
  .strict();
export type CreateMissionIntakeBody = z.infer<typeof createMissionIntakeBodySchema>;

/** 回答追问（自由文本，一次答多少都行）。 */
export const answerMissionIntakeBodySchema = z
  .object({ text: z.string().min(1).max(8000) })
  .strict();
export type AnswerMissionIntakeBody = z.infer<typeof answerMissionIntakeBodySchema>;

/**
 * 确认 intake：契约以用户编辑后的版本为准（不给就用草稿），预算
 * 在这一步定死（不给 = 用建议值，两边都没有 = 无硬上限且明说）。
 * lead 默认就是 intake 会话本人；明写 lead 才换（比如显式派生独立
 * lead，界面会标它没看过这场对话）。
 */
export const confirmMissionIntakeBodySchema = z
  .object({
    contract: missionContractSchema.optional(),
    budget: missionCreateBudgetSchema.optional(),
    lead: missionLeadSpecSchema.optional(),
    start: z.boolean().default(false),
  })
  .strict();
export type ConfirmMissionIntakeBody = z.infer<typeof confirmMissionIntakeBodySchema>;

/** B12 反馈源最小版：用户中途说话（MIS-22）和手动投喂外部材料（MIS-17）。 */
export const MISSION_FEEDBACK_SOURCES = ["user", "manual"] as const;

export const missionFeedbackItemSchema = z
  .object({
    id: z.string(),
    mission_id: z.string(),
    source: z.enum(MISSION_FEEDBACK_SOURCES),
    content: z.string(),
    status: z.enum(["new", "consumed"]),
    consumed_cycle_id: z.string().nullable(),
    created_at: z.string(),
  })
  .strict();
export type MissionFeedbackItem = z.infer<typeof missionFeedbackItemSchema>;

export const createMissionFeedbackBodySchema = z
  .object({
    content: z.string().min(1).max(8000),
    source: z.enum(MISSION_FEEDBACK_SOURCES).default("user"),
    /** true = 投喂完顺手唤醒一个周期（使命在跑/暂停时只入队不唤醒）。 */
    wake: z.boolean().default(false),
  })
  .strict();
export type CreateMissionFeedbackBody = z.infer<typeof createMissionFeedbackBodySchema>;

/** 模型每轮交的追问+草稿（服务端解析，格式不对不落库）。 */
export const missionIntakeReplySchema = z.object({
  questions: z.array(z.string().min(1).max(1000)).max(12).default([]),
  draft: missionContractSchema.nullable().default(null),
  suggested_budget: missionCreateBudgetSchema.nullable().default(null),
});
