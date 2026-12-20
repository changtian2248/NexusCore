import { z } from "zod";

/**
 * C10：七家记忆接管的契约（S3 §10/§11/§13/§15）。
 *
 * 核心纪律写进形状里：接管状态不是适配器自报的一句话，而是服务端从
 * 「适配器真做了什么（声明）+ 本机核验记录（canary，带版本）+ 安装/登录
 * 事实」推导出来的。没跑过 canary 的家永远到不了 `full`；版本变了，
 * 旧记录自动失效，状态自己降回去，不等谁想起来改静态表。
 */

/** S3 §13 五态。`full` 必须满足 §15 的 T03 等验收，见服务端推导。 */
export const MEMORY_TAKEOVER_STATES = [
  "full",
  "limited",
  "native_conflict",
  "unsupported",
  "unauthorized",
] as const;
export type MemoryTakeoverState = (typeof MEMORY_TAKEOVER_STATES)[number];

/** 严格统一 / 兼容。兼容是用户逐家显式放宽，会话里必须醒目标注。 */
export const MEMORY_TAKEOVER_MODES = ["strict", "compat"] as const;
export type MemoryTakeoverMode = (typeof MEMORY_TAKEOVER_MODES)[number];

export const memoryTakeoverSettingsSchema = z
  .object({
    /** 没单独设过的家走这个。默认严格（任务书 D-C2 附带项建议）。 */
    default_mode: z.enum(MEMORY_TAKEOVER_MODES),
    /** 逐家放宽/收紧。键是 harness id。 */
    per_harness: z.record(z.string(), z.enum(MEMORY_TAKEOVER_MODES)),
    /**
     * 记忆服务宕机时怎么办：`block` 阻止启动（需要记忆作前提的活别瞎跑），
     * `degrade` 显式降级继续——降级也绝不回退原生记忆，关闭开关照带。
     */
    outage_policy: z.enum(["block", "degrade"]),
  })
  .strict();
export type MemoryTakeoverSettings = z.infer<typeof memoryTakeoverSettingsSchema>;

export const DEFAULT_MEMORY_TAKEOVER_SETTINGS: MemoryTakeoverSettings = {
  default_mode: "strict",
  per_harness: {},
  outage_policy: "degrade",
};

/**
 * 一项核验的结论。`unverified` 和 `blocked` 分开：前者是还没测，
 * 后者是测不了且写清差什么（比如要用户本人登录）。混成一个词，
 * 用户就不知道该点「运行核验」还是该去登录。
 */
export const MEMORY_CHECK_STATUSES = [
  "passed",
  "failed",
  "unverified",
  "blocked",
  "not_applicable",
] as const;
export type MemoryCheckStatus = (typeof MEMORY_CHECK_STATUSES)[number];

export const memoryTakeoverCheckSchema = z
  .object({
    id: z.string(),
    label: z.string(),
    status: z.enum(MEMORY_CHECK_STATUSES),
    /** 一句话证据或原因。passed 要说清怎么验的，别只写「通过」。 */
    detail: z.string(),
    /** 这项是不是 `full` 的必需项。 */
    required_for_full: z.boolean(),
  })
  .strict();
export type MemoryTakeoverCheck = z.infer<typeof memoryTakeoverCheckSchema>;

/** 一次本机核验的记录。按 harness+版本(+槽位)存，版本变了就不算数。 */
export const memoryVerificationRecordSchema = z
  .object({
    harness: z.string(),
    /** 核验时适配器报的执行器版本；报不出来就是 null，那记录只能算参考。 */
    harness_version: z.string().nullable(),
    slot: z.string().nullable(),
    /** zero_cost = 没花模型钱的检查；model_canary = 真跑了测试回合。 */
    kind: z.enum(["zero_cost", "model_canary"]),
    checks: z.array(memoryTakeoverCheckSchema),
    /** 模型 canary 的用量（账本收据同源）；零成本为 null。 */
    usage: z
      .object({
        input_tokens: z.number().nullable(),
        output_tokens: z.number().nullable(),
        turns: z.number().int(),
      })
      .strict()
      .nullable(),
    recorded_at: z.string(),
  })
  .strict();
export type MemoryVerificationRecord = z.infer<typeof memoryVerificationRecordSchema>;

export const memoryTakeoverStatusSchema = z
  .object({
    harness: z.string(),
    state: z.enum(MEMORY_TAKEOVER_STATES),
    /** 生效模式（逐家设置覆盖默认）。 */
    mode: z.enum(MEMORY_TAKEOVER_MODES),
    harness_version: z.string().nullable(),
    /** 适配器启动时真带的原生记忆关闭开关（拼写以真二进制探针为准）。 */
    disabled_switches: z.array(z.string()),
    /** 统一记忆怎么进去的；进不去就明说进不去。 */
    injection: z.string(),
    isolation: z.string(),
    /** 工具桥状态（A8 单一事实源转述），没接通就到不了 full。 */
    tool_channel: z.enum(["wired", "form_known", "limited"]),
    checks: z.array(memoryTakeoverCheckSchema),
    /** 为什么是这个状态，给人看的一段话。 */
    summary: z.string(),
    /** 差哪一步才能升级；full 时为空数组。 */
    next_steps: z.array(z.string()),
    /** 最近一次与当前版本匹配的核验时间；版本变了就是 null。 */
    verified_at: z.string().nullable(),
    /** 有旧版本记录但版本对不上时为 true——升级了，要重验。 */
    stale_verification: z.boolean(),
  })
  .strict();
export type MemoryTakeoverStatus = z.infer<typeof memoryTakeoverStatusSchema>;

export const memoryTakeoverResponseSchema = z
  .object({
    settings: memoryTakeoverSettingsSchema,
    harnesses: z.array(memoryTakeoverStatusSchema),
  })
  .strict();
export type MemoryTakeoverResponse = z.infer<typeof memoryTakeoverResponseSchema>;

export const memoryTakeoverSettingsPatchSchema = z
  .object({
    default_mode: z.enum(MEMORY_TAKEOVER_MODES).optional(),
    /** 值给 null = 删掉这家的单独设置，回默认。 */
    per_harness: z.record(z.string(), z.enum(MEMORY_TAKEOVER_MODES).nullable()).optional(),
    outage_policy: z.enum(["block", "degrade"]).optional(),
  })
  .strict();
export type MemoryTakeoverSettingsPatch = z.infer<typeof memoryTakeoverSettingsPatchSchema>;

export const memoryVerifyBodySchema = z
  .object({
    /** model_canary 会真跑模型回合、花真额度，调用方必须显式选。 */
    kind: z.enum(["zero_cost", "model_canary"]),
    /** 绑哪个执行器实例跑（凭据/受管 home 从实例来）；不给走默认受管目录。 */
    instance_id: z.string().nullable().optional(),
    slot: z.string().nullable().optional(),
    model: z.string().nullable().optional(),
  })
  .strict();
export type MemoryVerifyBody = z.infer<typeof memoryVerifyBodySchema>;

/** S3-17：这家实际会加载哪些规则文件。探不到优先级就标 unknown，不假定。 */
export const memoryRuleFileSchema = z
  .object({
    path: z.string(),
    scope: z.enum(["global", "managed_home", "workspace", "workspace_parent"]),
    exists: z.boolean(),
    /** 这家公开机制里它的位置；没实测过优先级就写清没实测。 */
    note: z.string(),
  })
  .strict();
export type MemoryRuleFile = z.infer<typeof memoryRuleFileSchema>;

export const memoryRulesResponseSchema = z
  .object({
    harness: z.string(),
    workspace_path: z.string().nullable(),
    files: z.array(memoryRuleFileSchema),
    priority_note: z.string(),
  })
  .strict();
export type MemoryRulesResponse = z.infer<typeof memoryRulesResponseSchema>;
