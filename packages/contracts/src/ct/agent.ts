/**
 * CT Agent 契约（CT0_SPEC §3.2）。
 */
import { z } from "zod";
import { BEHAVIOR_TENDENCIES } from "./presets.js";

/** Agent 角色。 */
export const AGENT_ROLES = ["lead", "member", "temp_reviewer"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

/** Agent 状态。 */
export const AGENT_STATUSES = ["active", "suspended", "retired", "failed"] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];

/** Agent 记忆范围。 */
export const AGENT_MEMORY_SCOPES = ["mission", "agent", "none"] as const;
export type AgentMemoryScope = (typeof AGENT_MEMORY_SCOPES)[number];

/** Agent（视图）。 */
export const agentSchema = z
  .object({
    id: z.string(),
    mission_id: z.string().nullable(),
    role: z.enum(AGENT_ROLES),
    name: z.string().min(1),
    status: z.enum(AGENT_STATUSES),
    behavior_tendency: z.enum(BEHAVIOR_TENDENCIES).nullable(),
    memory_scope: z.enum(AGENT_MEMORY_SCOPES),
    current_binding_id: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();

export type Agent = z.infer<typeof agentSchema>;

/** Agent 绑定（视图）。 */
export const agentBindingSchema = z
  .object({
    id: z.string(),
    agent_id: z.string(),
    mission_id: z.string().nullable(),
    harness_id: z.string(),
    model: z.string().nullable(),
    effort: z.string().nullable(),
    permission_mode: z.string().nullable(),
    harness_slot: z.string().nullable(),
    harness_profile: z.string().nullable(),
    session_id: z.string().nullable(),
    status: z.enum(["active", "retired"]),
    created_at: z.string(),
    retired_at: z.string().nullable(),
  })
  .strict();

export type AgentBinding = z.infer<typeof agentBindingSchema>;

/** 创建 Agent 请求体（供 CT1）。 */
export const createAgentBodySchema = z
  .object({
    mission_id: z.string(),
    role: z.enum(AGENT_ROLES),
    name: z.string().min(1).max(80),
    behavior_tendency: z.enum(BEHAVIOR_TENDENCIES).optional(),
    memory_scope: z.enum(AGENT_MEMORY_SCOPES).optional(),
  })
  .strict();

export type CreateAgentBody = z.infer<typeof createAgentBodySchema>;

/** 更换 Agent 绑定请求体（CT4 §2.2）；换绑保留身份与授权记忆。 */
export const changeAgentBindingBodySchema = z
  .object({
    harness_id: z.string().min(1).max(80),
    model: z.string().nullable().optional(),
    effort: z.string().nullable().optional(),
    permission_mode: z.string().nullable().optional(),
    harness_slot: z.string().nullable().optional(),
    harness_profile: z.string().nullable().optional(),
    workspace_path: z.string().nullable().optional(),
    reason: z.string().min(1).max(500).optional(),
    /** B11：按实例换绑（凭据从库里取）；给了实例 harness_id 仍要对齐。 */
    instance_id: z.string().min(1).optional(),
  })
  .strict();

export type ChangeAgentBindingBody = z.infer<typeof changeAgentBindingBodySchema>;
