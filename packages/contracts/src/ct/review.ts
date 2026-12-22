/**
 * CT 评审契约（CT0_SPEC §3.8）。
 * `reviewIsolationSchema` 为 T09 冻结结构：评审必须隔离记忆与历史。
 */
import { z } from "zod";
import { nxmEntrySchema } from "../nxm/entries.js";

/** 评审运行状态。 */
export const REVIEW_RUN_STATUSES = [
  "pending",
  "running",
  "completed",
  "failed",
  "cancelled",
] as const;

/** 评审结论严重度。 */
export const REVIEW_SEVERITIES = ["info", "low", "medium", "high", "critical"] as const;

/** 评审结论处置。 */
export const FINDING_DISPOSITIONS = [
  "unreviewed",
  "adopt",
  "trial",
  "defer",
  "reject",
  "user_decision",
] as const;

/** 评审隔离声明（T09 冻结）。 */
export const reviewIsolationSchema = z
  .object({
    fresh_session: z.boolean(),
    memory_injection: z.literal("none"),
    history_passed: z.boolean(),
    resume_disabled: z.boolean(),
    harness_auto_memory: z.enum(["isolated", "degraded", "unknown"]),
    project_instructions: z.enum(["isolated", "present", "unknown"]),
    degradation_labels: z.array(z.string()),
    notes: z.string().nullable(),
    /**
     * C11：隔离声明是启动核验的结果，不是对所有 Harness 一样的静态
     * 常量。checks 逐项写清验了什么、证据是什么；independent=false
     * 就是「普通复核」，界面和摘要都不许叫它独立审查。旧记录没这两
     * 个字段，默认 false/空——旧的 unknown 声明本来就没证明过隔离。
     */
    independent: z.boolean().default(false),
    checks: z
      .array(
        z
          .object({
            id: z.string(),
            status: z.enum(["passed", "failed", "unverified", "blocked"]),
            detail: z.string(),
          })
          .strict(),
      )
      .default([]),
  })
  .strict();

export type ReviewIsolation = z.infer<typeof reviewIsolationSchema>;

/** 评审运行（视图）。 */
export const reviewRunSchema = z
  .object({
    id: z.string(),
    mission_id: z.string(),
    cycle_id: z.string().nullable(),
    reviewer_agent_id: z.string().nullable(),
    reviewer_session_id: z.string().nullable(),
    harness_id: z.string(),
    model: z.string().nullable(),
    status: z.enum(REVIEW_RUN_STATUSES),
    isolation: reviewIsolationSchema,
    report_artifact_id: z.string().nullable(),
    report_summary: z.string().nullable(),
    started_at: z.string().nullable(),
    ended_at: z.string().nullable(),
    created_at: z.string(),
  })
  .strict();

export type ReviewRun = z.infer<typeof reviewRunSchema>;

/** 评审结论（视图）。 */
export const reviewFindingSchema = z
  .object({
    id: z.string(),
    review_run_id: z.string(),
    mission_id: z.string(),
    finding_no: z.number().int().min(1),
    title: z.string().min(1),
    category: z.string(),
    severity: z.enum(REVIEW_SEVERITIES),
    observation: z.string(),
    evidence: z.string().nullable(),
    impact: z.string().nullable(),
    suggestion: z.string().nullable(),
    estimated_cost: z.string().nullable(),
    confidence: z.number().min(0).max(1).nullable(),
    disposition: z.enum(FINDING_DISPOSITIONS),
    disposition_reason: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();

export type ReviewFinding = z.infer<typeof reviewFindingSchema>;

/** 评审发现处置请求体（CT4 §2.4）；`sediment_to_memory` 为真时经主 Agent 审核沉淀为记忆。 */
export const disposeReviewFindingBodySchema = z
  .object({
    disposition: z.enum(FINDING_DISPOSITIONS),
    disposition_reason: z.string().max(1000).nullable().optional(),
    sediment_to_memory: z.boolean().default(false),
    /**
     * C13：这条发现要沉淀的记忆之前被真删过时，墓碑会挡下第一次
     * 处置。只有用户本人显式确认才带这个重交；后台永远没这条路。
     */
    confirm_previously_forgotten: z.boolean().optional(),
  })
  .strict();

export type DisposeReviewFindingBody = z.infer<typeof disposeReviewFindingBodySchema>;

/** 评审发现处置响应（CT4 §2.4）；未沉淀记忆时 `memory_entry` 为 null。 */
export const disposeReviewFindingResponseSchema = z
  .object({
    finding: reviewFindingSchema,
    memory_entry: nxmEntrySchema.nullable(),
  })
  .strict();

export type DisposeReviewFindingResponse = z.infer<typeof disposeReviewFindingResponseSchema>;
