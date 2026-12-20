/**
 * CT3 NexusMemory 契约：记忆作用域与授权（CT3_SPEC §2）。
 * 旧 `ct/memory.ts` 保持不变；本模块为权威。
 */
import { z } from "zod";

/** 作用域种类。 */
export const MEMORY_SCOPE_KINDS = ["user", "project", "team", "agent", "mission"] as const;

/** 作用域访问策略。 */
export const MEMORY_SCOPE_ACCESS_POLICIES = ["owner_only", "granted", "shared"] as const;

/** 作用域授权主体种类。 */
export const MEMORY_SCOPE_PRINCIPAL_KINDS = [
  "owner",
  "session",
  "agent",
  "team",
  "mission",
] as const;

/** 记忆作用域（视图）。 */
export const memoryScopeSchema = z
  .object({
    id: z.string(),
    kind: z.enum(MEMORY_SCOPE_KINDS),
    owner: z.string(),
    name: z.string(),
    access_policy: z.enum(MEMORY_SCOPE_ACCESS_POLICIES),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();

export type MemoryScopeKind = (typeof MEMORY_SCOPE_KINDS)[number];
export type MemoryScopeAccessPolicy = (typeof MEMORY_SCOPE_ACCESS_POLICIES)[number];
export type MemoryScope = z.infer<typeof memoryScopeSchema>;

/** 创建作用域请求体。 */
export const createMemoryScopeBodySchema = z
  .object({
    kind: z.enum(MEMORY_SCOPE_KINDS),
    owner: z.string().min(1).max(120),
    name: z.string().min(1).max(120),
    access_policy: z.enum(MEMORY_SCOPE_ACCESS_POLICIES).optional(),
  })
  .strict();

export type CreateMemoryScopeBody = z.infer<typeof createMemoryScopeBodySchema>;

/** 作用域授权（视图）。 */
export const memoryScopeGrantSchema = z
  .object({
    id: z.string(),
    scope_id: z.string(),
    principal_kind: z.enum(MEMORY_SCOPE_PRINCIPAL_KINDS),
    principal_id: z.string(),
    can_read: z.boolean(),
    can_write: z.boolean(),
    can_forget: z.boolean(),
    created_at: z.string(),
  })
  .strict();

export type MemoryScopeGrant = z.infer<typeof memoryScopeGrantSchema>;

/** 授权请求体（默认只读）。 */
export const grantMemoryScopeBodySchema = z
  .object({
    principal_kind: z.enum(MEMORY_SCOPE_PRINCIPAL_KINDS),
    principal_id: z.string().min(1).max(120),
    can_read: z.boolean().default(true),
    can_write: z.boolean().default(false),
    can_forget: z.boolean().default(false),
  })
  .strict();

export type GrantMemoryScopeBody = z.infer<typeof grantMemoryScopeBodySchema>;
