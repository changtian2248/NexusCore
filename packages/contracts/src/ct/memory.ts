/**
 * CT 记忆契约（CT0_SPEC §3.7）。
 */
import { z } from "zod";

/** 记忆分层。 */
export const MEMORY_LAYERS = [
  "core_mission",
  "working",
  "project",
  "experience",
  "user",
  "agent_experience",
  "skill",
  "raw_history",
] as const;

/** 隐私级别。 */
export const MEMORY_PRIVACY_LEVELS = ["mission", "agent", "user_private"] as const;

/** 校验状态。 */
export const MEMORY_VALIDATION_STATUSES = [
  "unverified",
  "verified",
  "disputed",
  "superseded",
  "expired",
] as const;

/** 条目状态。 */
export const MEMORY_ENTRY_STATUSES = ["active", "archived", "deleted"] as const;

/** 来源类型。 */
export const MEMORY_SOURCE_KINDS = [
  "event",
  "artifact",
  "feedback",
  "review",
  "user_statement",
  "external",
  "agent_output",
] as const;

/** 记忆条目（视图）。 */
export const memoryEntrySchema = z
  .object({
    id: z.string(),
    mission_id: z.string().nullable(),
    agent_id: z.string().nullable(),
    layer: z.enum(MEMORY_LAYERS),
    scope: z.string(),
    title: z.string().min(1),
    content: z.string(),
    structured: z.record(z.unknown()).nullable(),
    source_refs: z.array(z.string()),
    confidence: z.number().min(0).max(1),
    privacy: z.enum(MEMORY_PRIVACY_LEVELS),
    validation_status: z.enum(MEMORY_VALIDATION_STATUSES),
    status: z.enum(MEMORY_ENTRY_STATUSES),
    expires_at: z.string().nullable(),
    superseded_by: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();

export type MemoryEntry = z.infer<typeof memoryEntrySchema>;

/** 记忆来源（视图）。 */
export const memorySourceSchema = z
  .object({
    id: z.string(),
    memory_id: z.string().nullable(),
    mission_id: z.string().nullable(),
    kind: z.enum(MEMORY_SOURCE_KINDS),
    ref: z.string().min(1),
    excerpt: z.string().nullable(),
    observed_at: z.string(),
    created_at: z.string(),
  })
  .strict();

export type MemorySource = z.infer<typeof memorySourceSchema>;

/** 创建记忆条目请求体（CT3 使用）。 */
export const createMemoryEntryBodySchema = z
  .object({
    mission_id: z.string().min(1),
    agent_id: z.string().nullable().optional(),
    layer: z.enum(MEMORY_LAYERS),
    scope: z.string().default("mission"),
    title: z.string().min(1).max(200),
    content: z.string().min(1),
    structured: z.record(z.unknown()).nullable().optional(),
    source_refs: z.array(z.string()).default([]),
    confidence: z.number().min(0).max(1).default(0.5),
    privacy: z.enum(MEMORY_PRIVACY_LEVELS).default("mission"),
    validation_status: z.enum(MEMORY_VALIDATION_STATUSES).default("unverified"),
  })
  .strict();

export type CreateMemoryEntryBody = z.infer<typeof createMemoryEntryBodySchema>;
