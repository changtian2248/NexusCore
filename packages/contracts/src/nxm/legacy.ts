/**
 * CT3 NexusMemory 契约：旧记忆只读扫描与逐项确认导入（CT3_SPEC §2/§6）。
 */
import { z } from "zod";
import { MEMORY_SCOPE_KINDS } from "./scopes.js";
import { MEMORY_ENTRY_TYPES, nxmEntrySchema } from "./entries.js";

/** 扫描请求体（只读，不改源文件）。 */
export const legacyScanBodySchema = z
  .object({
    paths: z.array(z.string().min(1)).min(1).max(20),
  })
  .strict();

export type LegacyScanBody = z.infer<typeof legacyScanBodySchema>;

/** 扫描候选。 */
export const legacyCandidateSchema = z
  .object({
    candidate_id: z.string(),
    source_path: z.string(),
    excerpt: z.string(),
    suggested_type: z.enum(MEMORY_ENTRY_TYPES),
    suggested_scope_kind: z.enum(MEMORY_SCOPE_KINDS),
    confidence: z.number().min(0).max(1),
  })
  .strict();

export type LegacyCandidate = z.infer<typeof legacyCandidateSchema>;

/** 扫描结果。 */
export const legacyScanResultSchema = z
  .object({
    candidates: z.array(legacyCandidateSchema),
    scanned_files: z.number().int().min(0),
    skipped: z.array(z.string()),
  })
  .strict();

export type LegacyScanResult = z.infer<typeof legacyScanResultSchema>;

/** 导入项（用户逐项确认后的内容）。 */
export const legacyImportItemSchema = z
  .object({
    candidate_id: z.string().optional(),
    source_path: z.string().min(1),
    type: z.enum(MEMORY_ENTRY_TYPES),
    title: z.string().min(1).max(200),
    summary: z.string().max(600).default(""),
    body_md: z.string().min(1),
    tags: z.array(z.string()).default([]),
    idempotency_key: z.string().min(1).max(120).optional(),
  })
  .strict();

export type LegacyImportItem = z.infer<typeof legacyImportItemSchema>;

/** 导入请求体。 */
export const legacyImportBodySchema = z
  .object({
    scope_id: z.string().min(1),
    items: z.array(legacyImportItemSchema).min(1).max(50),
  })
  .strict();

export type LegacyImportBody = z.infer<typeof legacyImportBodySchema>;

/** 导入结果。 */
export const legacyImportResultSchema = z
  .object({
    created: z.number().int().min(0),
    updated: z.number().int().min(0),
    entries: z.array(nxmEntrySchema),
  })
  .strict();

export type LegacyImportResult = z.infer<typeof legacyImportResultSchema>;
