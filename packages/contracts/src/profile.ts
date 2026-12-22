import { z } from "zod";

/** 画像来源。 */
export const PROFILE_SOURCES = ["seed", "default", "user"] as const;
export type ProfileSource = (typeof PROFILE_SOURCES)[number];

/** 主观评分：1..5，cost 越高越省。 */
export const profileRatingsSchema = z
  .object({
    quality: z.number().int().min(1).max(5),
    speed: z.number().int().min(1).max(5),
    cost: z.number().int().min(1).max(5),
  })
  .strict();

export type ProfileRatings = z.infer<typeof profileRatingsSchema>;

const profileTagListSchema = z.array(z.string().min(1).max(120)).max(20);

/** 用户主观画像（可编辑，与实测分开存）。 */
export const profileSubjectiveSchema = z
  .object({
    ratings: profileRatingsSchema,
    strengths: profileTagListSchema,
    weaknesses: profileTagListSchema,
    best_for: profileTagListSchema,
    notes: z.string().max(4000),
    flagship: z.boolean(),
  })
  .strict();

export type ProfileSubjective = z.infer<typeof profileSubjectiveSchema>;

/** 实测聚合（程序维护，用户不可直接改）。 */
export const profileObservedSchema = z
  .object({
    sample_count: z.number().int().min(0),
    success_count: z.number().int().min(0),
    failure_count: z.number().int().min(0),
    avg_tokens: z.number().min(0).nullable(),
    p90_tokens: z.number().min(0).nullable(),
    avg_duration_ms: z.number().min(0).nullable(),
    avg_tool_calls: z.number().min(0).nullable(),
    retries: z.number().int().min(0),
    // B7：验收没过的 attempt 数与返工率（B8 消费；没样本给 null 不造数）。
    acceptance_failures: z.number().int().min(0).optional(),
    rework_rate: z.number().min(0).max(1).nullable().optional(),
    last_used_at: z.string().nullable(),
    versions: z.array(z.string()),
    updated_at: z.string(),
  })
  .strict();

export type ProfileObserved = z.infer<typeof profileObservedSchema>;

/** 能力画像（harness/slot/profile/provider/model/effort 组合）。 */
export const capabilityProfileSchema = z
  .object({
    id: z.string(),
    key: z.string(),
    harness_id: z.string(),
    harness_slot: z.string().nullable(),
    harness_profile: z.string().nullable(),
    provider: z.string().nullable(),
    model: z.string().nullable(),
    effort: z.string().nullable(),
    label: z.string(),
    subjective: profileSubjectiveSchema,
    observed: profileObservedSchema,
    source: z.enum(PROFILE_SOURCES),
    user_overridden: z.boolean(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();

export type CapabilityProfile = z.infer<typeof capabilityProfileSchema>;

/** combo key 的输入部分。 */
export interface ProfileKeyParts {
  harness_id: string;
  harness_slot?: string | null;
  harness_profile?: string | null;
  provider?: string | null;
  model?: string | null;
  effort?: string | null;
}

const normalizeKeyPart = (value: string | null | undefined): string =>
  typeof value === "string" ? value.trim() : "";

/**
 * 生成稳定的 combo key：`harness=<id>|slot=<值>|profile=<值>|provider=<值>|model=<值>|effort=<值>`。
 * 空/未传归一化为空串；除首尾空白外不做额外处理。
 */
export function profileComboKey(parts: ProfileKeyParts): string {
  return [
    `harness=${normalizeKeyPart(parts.harness_id)}`,
    `slot=${normalizeKeyPart(parts.harness_slot)}`,
    `profile=${normalizeKeyPart(parts.harness_profile)}`,
    `provider=${normalizeKeyPart(parts.provider)}`,
    `model=${normalizeKeyPart(parts.model)}`,
    `effort=${normalizeKeyPart(parts.effort)}`,
  ].join("|");
}

const optionalComboString = z.string().min(1).nullable().optional();

/** 显式创建/更新一个 combo 的主观画像。 */
export const createProfileBodySchema = z
  .object({
    harness_id: z.string().min(1),
    harness_slot: optionalComboString,
    harness_profile: optionalComboString,
    provider: optionalComboString,
    model: optionalComboString,
    effort: optionalComboString,
    label: z.string().min(1).max(80),
    subjective: profileSubjectiveSchema,
  })
  .strict();

export type CreateProfileBody = z.infer<typeof createProfileBodySchema>;

/** 修改主观画像（部分字段）。 */
export const patchProfileBodySchema = z
  .object({
    label: z.string().min(1).max(80).optional(),
    ratings: z
      .object({
        quality: z.number().int().min(1).max(5).optional(),
        speed: z.number().int().min(1).max(5).optional(),
        cost: z.number().int().min(1).max(5).optional(),
      })
      .strict()
      .optional(),
    strengths: profileTagListSchema.optional(),
    weaknesses: profileTagListSchema.optional(),
    best_for: profileTagListSchema.optional(),
    notes: z.string().max(4000).optional(),
    flagship: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: "至少提供一个要修改的字段" });

export type PatchProfileBody = z.infer<typeof patchProfileBodySchema>;
