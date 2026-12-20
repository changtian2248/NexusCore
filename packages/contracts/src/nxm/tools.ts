/**
 * CT3 NexusMemory 契约：统一工具协议输入/输出与会话注入清单（CT3_SPEC §2/§4/§7）。
 */
import { z } from "zod";
import { memoryScopeSchema } from "./scopes.js";
import {
  NXM_ENTRY_STATUSES,
  MEMORY_ENTRY_TYPES,
  nxmCreateMemoryEntryBodySchema,
  memoryTombstoneSchema,
  nxmEntrySchema,
  nxmRevisionSchema,
} from "./entries.js";

/** 统一记忆工具名。 */
export const NEXUS_MEMORY_TOOLS = [
  "nexus_memory.index",
  "nexus_memory.search",
  "nexus_memory.read",
  "nexus_memory.upsert",
  "nexus_memory.forget",
  "nexus_memory.propose_rule",
] as const;

export const memoryToolNameSchema = z.enum(NEXUS_MEMORY_TOOLS);

export type NexusMemoryTool = (typeof NEXUS_MEMORY_TOOLS)[number];

/** 工具输入：index。 */
export const memoryToolIndexInputSchema = z
  .object({
    scope_id: z.string().min(1),
    max_tokens: z.number().int().min(100).max(8000).optional(),
  })
  .strict();

export type MemoryToolIndexInput = z.infer<typeof memoryToolIndexInputSchema>;

/** 工具输入：search。 */
export const memoryToolSearchInputSchema = z
  .object({
    scope_id: z.string().min(1),
    query: z.string().max(300).default(""),
    type: z.enum(MEMORY_ENTRY_TYPES).optional(),
    tag: z.string().optional(),
    status: z.enum(NXM_ENTRY_STATUSES).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(10),
  })
  .strict();

export type MemoryToolSearchInput = z.infer<typeof memoryToolSearchInputSchema>;

/** 工具输入：read。 */
export const memoryToolReadInputSchema = z
  .object({
    scope_id: z.string().min(1),
    entry_id: z.string().min(1),
  })
  .strict();

export type MemoryToolReadInput = z.infer<typeof memoryToolReadInputSchema>;

/** 工具输入：upsert（复用写入请求体）。 */
export const memoryToolUpsertInputSchema = nxmCreateMemoryEntryBodySchema;

export type MemoryToolUpsertInput = z.infer<typeof memoryToolUpsertInputSchema>;

/** 工具输入：forget。 */
export const memoryToolForgetInputSchema = z
  .object({
    scope_id: z.string().min(1),
    entry_id: z.string().min(1),
    reason: z.string().min(1).max(300),
    mode: z.enum(["archive", "delete"]).default("archive"),
  })
  .strict();

export type MemoryToolForgetInput = z.infer<typeof memoryToolForgetInputSchema>;

/** 工具输入：propose_rule（仅生成待审批提案）。 */
export const memoryToolProposeRuleInputSchema = z
  .object({
    scope_id: z.string().min(1),
    title: z.string().min(1).max(200),
    rationale: z.string().min(1).max(2000),
    proposed_rule: z.string().min(1).max(2000),
    source_entry_ids: z.array(z.string()).default([]),
  })
  .strict();

export type MemoryToolProposeRuleInput = z.infer<typeof memoryToolProposeRuleInputSchema>;

/** 工具输出：read。 */
export const memoryReadResultSchema = z
  .object({
    entry: nxmEntrySchema,
    revisions: z.array(nxmRevisionSchema),
  })
  .strict();

export type MemoryReadResult = z.infer<typeof memoryReadResultSchema>;

/** 工具输出：forget。 */
export const memoryForgetResultSchema = z
  .object({
    entry_id: z.string(),
    mode: z.enum(["archive", "delete"]),
    tombstone: memoryTombstoneSchema.nullable(),
  })
  .strict();

export type MemoryForgetResult = z.infer<typeof memoryForgetResultSchema>;

/** 工具输出：propose_rule。 */
export const memoryRuleProposalSchema = z
  .object({
    id: z.string(),
    scope_id: z.string(),
    title: z.string(),
    rationale: z.string(),
    proposed_rule: z.string(),
    source_entry_ids: z.array(z.string()),
    status: z.enum(["pending_approval", "approved", "rejected"]),
    created_at: z.string(),
  })
  .strict();

export type MemoryRuleProposal = z.infer<typeof memoryRuleProposalSchema>;

/** 会话注入清单（reviewer/关闭记忆时为空白）。 */
export const memoryInjectionSchema = z
  .object({
    session_id: z.string().nullable(),
    scopes: z.array(memoryScopeSchema),
    instruction_template: z.string(),
    index_text: z.string(),
    token_estimate: z.number().int().min(0),
    truncated: z.boolean(),
    memory_enabled: z.boolean(),
    read_only: z.boolean(),
    degradation_labels: z.array(z.string()),
    generated_at: z.string(),
  })
  .strict();

export type MemoryInjection = z.infer<typeof memoryInjectionSchema>;
