/**
 * CT3 NexusMemory 契约：Fresh-Eyes 零记忆审查请求/响应（CT3_SPEC §2/§7）。
 */
import { z } from "zod";
import { REVIEW_SEVERITIES, reviewRunSchema } from "../ct/review.js";
import { memoryInjectionSchema } from "./tools.js";

/** 发起 Fresh-Eyes 审查请求体。 */
export const freshEyesRunBodySchema = z
  .object({
    harness_id: z.string().min(1),
    model: z.string().nullable().optional(),
    effort: z.string().nullable().optional(),
    workspace_path: z.string().nullable().optional(),
  })
  .strict();

export type FreshEyesRunBody = z.infer<typeof freshEyesRunBodySchema>;

/** 审查结论（写入用）。 */
export const reviewFindingInputSchema = z
  .object({
    title: z.string().min(1).max(200),
    category: z.string().min(1).max(80),
    severity: z.enum(REVIEW_SEVERITIES),
    observation: z.string().min(1).max(4000),
    evidence: z.string().max(4000).nullable().optional(),
    impact: z.string().max(2000).nullable().optional(),
    suggestion: z.string().max(4000).nullable().optional(),
    confidence: z.number().min(0).max(1).nullable().optional(),
  })
  .strict();

export type ReviewFindingInput = z.infer<typeof reviewFindingInputSchema>;

/** 提交审查报告请求体。 */
export const reviewReportBodySchema = z
  .object({
    summary: z.string().min(1).max(4000),
    findings: z.array(reviewFindingInputSchema).max(50).default([]),
  })
  .strict();

export type ReviewReportBody = z.infer<typeof reviewReportBodySchema>;

/** 发起审查响应。 */
export const freshEyesRunResponseSchema = z
  .object({
    review_run: reviewRunSchema,
    reviewer_agent_id: z.string(),
    reviewer_session_id: z.string(),
    injection: memoryInjectionSchema,
  })
  .strict();

export type FreshEyesRunResponse = z.infer<typeof freshEyesRunResponseSchema>;

/** 提交报告响应。 */
export const reviewReportResponseSchema = z
  .object({
    review_run: reviewRunSchema,
  })
  .strict();

export type ReviewReportResponse = z.infer<typeof reviewReportResponseSchema>;
