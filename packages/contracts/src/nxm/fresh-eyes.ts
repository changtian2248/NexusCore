/**
 * CT3 NexusMemory 契约：Fresh-Eyes 零记忆审查请求/响应（CT3_SPEC §2/§7）。
 */
import { z } from "zod";
import { REVIEW_SEVERITIES, reviewRunSchema } from "../ct/review.js";
import { memoryInjectionSchema } from "./tools.js";

/** 发起 Fresh-Eyes 审查请求体。 */
export const freshEyesRunBodySchema = z
  .object({
    harness_id: z.string().min(1).optional(),
    /** C11/B12：按实例跑审查（凭据从库里取）。给了实例就不用再给 harness_id。 */
    instance_id: z.string().min(1).optional(),
    model: z.string().nullable().optional(),
    effort: z.string().nullable().optional(),
    /**
     * 审查对象的工作区。默认不给：审查员在一个全新空目录里只看服务端
     * 递的最小材料，项目指令和数据目录都够不着。明写了工作区，隔离
     * 核验会把项目指令那项标 present，独立性按核验结果定。
     */
    workspace_path: z.string().nullable().optional(),
    /**
     * 隔离关键项验不过时怎么办：默认阻止启动；明写 true 才降级成
     * 「普通复核」继续跑，且全程不许标独立审查（S3 §6/§11）。
     */
    allow_downgrade: z.boolean().default(false),
    /** 审查焦点（可选）：这轮重点看什么。 */
    focus: z.string().max(2000).optional(),
    /**
     * 只建审查会话不跑（旧的手工塞报告路径）。默认真跑：服务端发
     * 审查提示词、解析报告、落盘 findings。prepare_only 留给测试和
     * 外部审查员，不是产品默认。
     */
    prepare_only: z.boolean().default(false),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (!data.harness_id && !data.instance_id) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "harness_id 或 instance_id 至少填一个",
        path: ["harness_id"],
      });
    }
  });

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
