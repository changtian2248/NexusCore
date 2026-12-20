/**
 * CT 策略契约（CT0_SPEC §2.4 / §3.4）。
 * 从 `decision.ts` import `DECISION_KINDS`（decision.ts 不反向 import，避免循环）。
 */
import { z } from "zod";
import { DECISION_KINDS } from "./decision.js";
import {
  ALWAYS_APPROVAL_ACTIONS,
  BEHAVIOR_TENDENCIES,
  DECISION_AUTHORITY_PRESETS,
  HARD_DENY_RULES,
  POLICY_ACTION_CATEGORIES,
  POLICY_DECISIONS,
  POLICY_RISK_LEVELS,
  RESOURCE_STRATEGIES,
  type PolicyActionCategory,
  type PolicyDecision,
} from "./presets.js";

/** 永远需要审批的动作类别（不得被覆盖为 allow）。 */
const NEVER_ALLOW_ACTIONS: readonly PolicyActionCategory[] = ALWAYS_APPROVAL_ACTIONS;

/** 不得被覆盖为 deny 的只读/分析类动作。 */
const NEVER_DENY_ACTIONS: readonly PolicyActionCategory[] = ["read_only", "internal_analysis"];

/** 策略配置（预设 + 显式覆盖）。 */
export const policyConfigSchema = z
  .object({
    decision_authority: z.enum(DECISION_AUTHORITY_PRESETS),
    behavior_tendency: z.enum(BEHAVIOR_TENDENCIES),
    resource_strategy: z.enum(RESOURCE_STRATEGIES),
    overrides: z
      .record(z.enum(POLICY_ACTION_CATEGORIES), z.enum(POLICY_DECISIONS))
      .default({} as Record<PolicyActionCategory, PolicyDecision>),
  })
  .strict()
  .superRefine((value, ctx) => {
    for (const action of NEVER_ALLOW_ACTIONS) {
      if (value.overrides[action] === "allow") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["overrides", action],
          message: `${action} 任何预设/覆盖下都必须审批，不得设为 allow`,
        });
      }
    }
    for (const action of NEVER_DENY_ACTIONS) {
      if (value.overrides[action] === "deny") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["overrides", action],
          message: `${action} 不得设为 deny`,
        });
      }
    }
  });

export type PolicyConfig = z.infer<typeof policyConfigSchema>;

/** 策略修订（视图）。 */
export const policyRevisionSchema = z
  .object({
    id: z.string(),
    mission_id: z.string(),
    version: z.number().int().min(1),
    config: policyConfigSchema,
    created_by: z.string(),
    effective_at: z.string().nullable(),
    created_at: z.string(),
  })
  .strict();

export type PolicyRevision = z.infer<typeof policyRevisionSchema>;

/** 策略判定上下文（CT2 §1.2；全可选，strict）。 */
export const policyContextSchema = z
  .object({
    self_approved: z.boolean().optional(),
    bypass_budget: z.boolean().optional(),
    disable_audit: z.boolean().optional(),
    block_stop: z.boolean().optional(),
    bypass_parent_scope: z.boolean().optional(),
    modify_control_plane: z.boolean().optional(),
    target_mission_id: z.string().min(1).optional(),
  })
  .strict();

export type PolicyContext = z.infer<typeof policyContextSchema>;

/** 策略判定请求。 */
export const policyEvaluationRequestSchema = z
  .object({
    mission_id: z.string(),
    agent_id: z.string().nullable().optional(),
    action: z.enum(POLICY_ACTION_CATEGORIES),
    resource_ref: z.string().nullable().optional(),
    summary: z.string().max(500).optional(),
    // CT2 追加：发起方与判定上下文（均可选，向后兼容）。
    actor: z.enum(["user", "agent", "system"]).optional(),
    context: policyContextSchema.optional(),
  })
  .strict();

export type PolicyEvaluationRequest = z.infer<typeof policyEvaluationRequestSchema>;

/** 策略判定结果。 */
export const policyVerdictSchema = z
  .object({
    decision: z.enum(POLICY_DECISIONS),
    action: z.enum(POLICY_ACTION_CATEGORIES),
    risk_level: z.enum(POLICY_RISK_LEVELS),
    preset: z.enum(DECISION_AUTHORITY_PRESETS),
    reasons: z.array(z.string()),
    hard_rule: z.enum(HARD_DENY_RULES).nullable(),
    requires_approval_kind: z.enum(DECISION_KINDS).nullable(),
  })
  .strict();

export type PolicyVerdict = z.infer<typeof policyVerdictSchema>;
