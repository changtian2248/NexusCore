import { z } from "zod";
import { HARNESS_KINDS, INSTALL_STATES, harnessDetectionSchema, harnessVerificationSchema } from "./harness.js";

export const INSTALLABLE_KINDS = ["one_click", "manual", "builtin", "blocked"] as const;
export type InstallableKind = (typeof INSTALLABLE_KINDS)[number];

export const DETECTED_VIAS = ["builtin", "config", "slot", "global_npm", "path", "default_location", "none"] as const;
export type DetectedVia = (typeof DETECTED_VIAS)[number];

export const SLOT_STATUSES = ["ready", "unusable", "unknown"] as const;
export type SlotStatus = (typeof SLOT_STATUSES)[number];

export const INSTALL_JOB_STATUSES = ["queued", "running", "succeeded", "failed", "cancelled"] as const;
export type InstallJobStatus = (typeof INSTALL_JOB_STATUSES)[number];

export const INSTALL_JOB_PHASES = ["preparing", "downloading", "verifying", "registering", "done"] as const;
export type InstallJobPhase = (typeof INSTALL_JOB_PHASES)[number];

/** 槽位来源。npm 安装写入 package 与 spec；手工/本地只记 kind。 */
export const slotSourceSchema = z.object({
  kind: z.enum(["npm", "manual", "local"]),
  package: z.string().nullable().optional(),
  spec: z.string().nullable().optional(),
});

export type SlotSource = z.infer<typeof slotSourceSchema>;

export const slotInfoSchema = z.object({
  harness_id: z.string(),
  id: z.string(),
  version: z.string().nullable(),
  label: z.string().nullable(),
  root: z.string(),
  home: z.string().nullable(),
  status: z.enum(SLOT_STATUSES),
  size_bytes: z.number().int().nullable(),
  installed_at: z.string().nullable(),
  source: slotSourceSchema.nullable(),
  /** A11 版本锁定：锁定的槽位不参与更新提醒，也不能直接删。 */
  locked: z.boolean().optional(),
});

export type SlotInfo = z.infer<typeof slotInfoSchema>;

/** 安装中心里一条执行器的来源。 */
export const installSourceSchema = z.object({
  kind: z.enum(["npm", "manual", "builtin"]),
  package: z.string().nullable().optional(),
  bin: z.string().nullable().optional(),
});

export type InstallSource = z.infer<typeof installSourceSchema>;

export const installOverviewItemSchema = z.object({
  harness_id: z.string(),
  name: z.string(),
  installed: z.boolean(),
  availability: z.string(),
  auth_state: z.string(),
  version: z.string().nullable(),
  detected_via: z.enum(DETECTED_VIAS),
  installable: z.enum(INSTALLABLE_KINDS),
  source: installSourceSchema.nullable(),
  manual_hint: z.string().nullable(),
  slots: z.array(slotInfoSchema),
  /** A1：只许给真实端到端通过的真实执行器。零 Harness 时没有一家带这个标。 */
  recommended: z.boolean(),
  kind: z.enum(HARNESS_KINDS).optional(),
  install_state: z.enum(INSTALL_STATES).optional(),
  verification: harnessVerificationSchema.optional(),
  run_warning: z.string().nullable().optional(),
  /** A10 探测详情（来源/路径/版本来源/为什么选它）。 */
  detection: harnessDetectionSchema.nullable().optional(),
  /** A11 手动安装引导，一键安装的家为 null。 */
  manual_guide: z
    .object({ url: z.string(), steps: z.array(z.string()), pick: z.string() })
    .nullable()
    .optional(),
});

export type InstallOverviewItem = z.infer<typeof installOverviewItemSchema>;

export const onboardingStateSchema = z.object({
  first_run: z.boolean(),
  dismissed: z.boolean(),
});

export type OnboardingState = z.infer<typeof onboardingStateSchema>;

export const installOverviewSchema = z.object({
  harnesses: z.array(installOverviewItemSchema),
  onboarding: onboardingStateSchema,
});

export type InstallOverview = z.infer<typeof installOverviewSchema>;

export const installJobErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
  hint: z.string().nullable(),
});

export type InstallJobError = z.infer<typeof installJobErrorSchema>;

export const installJobSchema = z.object({
  id: z.string(),
  harness_id: z.string(),
  version: z.string(),
  slot_id: z.string(),
  status: z.enum(INSTALL_JOB_STATUSES),
  phase: z.enum(INSTALL_JOB_PHASES).nullable(),
  progress_message: z.string().nullable(),
  created_at: z.string(),
  started_at: z.string().nullable(),
  ended_at: z.string().nullable(),
  error: installJobErrorSchema.nullable(),
  log_tail: z.array(z.string()),
});

export type InstallJob = z.infer<typeof installJobSchema>;

export const installVersionsSchema = z.object({
  harness_id: z.string(),
  package: z.string(),
  dist_tags: z.record(z.string()),
  versions: z.array(z.string()),
  /** A11 逐版本预检（engines/体积/弃用/兼容）。旧客户端可以不看。 */
  version_info: z
    .array(
      z.object({
        version: z.string(),
        engines: z.string().nullable(),
        unpacked_size: z.number().int().nullable(),
        deprecated: z.string().nullable(),
        compatible: z.boolean().nullable(),
        note: z.string().nullable(),
      }),
    )
    .optional(),
});

export type InstallVersions = z.infer<typeof installVersionsSchema>;

export const createInstallJobBodySchema = z
  .object({
    harness: z.string().min(1),
    version: z.string().min(1),
    slot_id: z.string().optional(),
    /** engines 不满足时仍要装（用户明确知道，装后探针照样把关）。 */
    allow_incompatible: z.boolean().optional(),
    /** 已知跑不了的版本（如 DSH 无 --json）仍要装，多半是研究用。 */
    allow_unusable: z.boolean().optional(),
    /** 执行策略 confirm 档下的显式确认。 */ confirm: z.boolean().optional(),
  })
  .strict();

export type CreateInstallJobBody = z.infer<typeof createInstallJobBodySchema>;

export const deleteSlotBodySchema = z
  .object({
    purge: z.boolean().optional(),
  })
  .strict();

export type DeleteSlotBody = z.infer<typeof deleteSlotBodySchema>;

/* ── A10 环境诊断 / A11 手动引导与更新雷达 ─────────────────────────────── */

export const DIAGNOSTIC_STATUSES = ["ok", "warn", "error", "unknown"] as const;
export type DiagnosticStatus = (typeof DIAGNOSTIC_STATUSES)[number];

/** 一项环境检查。detail 是实测值，fix 是「怎么修」，没问题时为 null。 */
export const diagnosticCheckSchema = z.object({
  id: z.string(),
  label: z.string(),
  status: z.enum(DIAGNOSTIC_STATUSES),
  detail: z.string(),
  fix: z.string().nullable(),
});
export type DiagnosticCheck = z.infer<typeof diagnosticCheckSchema>;

/** 一个槽位在当前随包 Node 上能不能活。engines 读自槽位自己的 package.json。 */
export const slotCompatibilitySchema = z.object({
  harness_id: z.string(),
  slot_id: z.string(),
  version: z.string().nullable(),
  engines: z.string().nullable(),
  /** true 能跑，false 跑不了，null 没声明/认不出。 */
  compatible: z.boolean().nullable(),
  detail: z.string(),
  size_bytes: z.number().int().nullable(),
  locked: z.boolean(),
});
export type SlotCompatibility = z.infer<typeof slotCompatibilitySchema>;

export const environmentDiagnosticsSchema = z.object({
  generated_at: z.string(),
  platform: z.string(),
  arch: z.string(),
  checks: z.array(diagnosticCheckSchema),
  slots: z.array(slotCompatibilitySchema),
  harnesses: z.array(
    z.object({
      harness_id: z.string(),
      installed: z.boolean(),
      version: z.string().nullable(),
      detection: harnessDetectionSchema.nullable(),
      unavailable_reason: z.string().nullable(),
    }),
  ),
});
export type EnvironmentDiagnostics = z.infer<typeof environmentDiagnosticsSchema>;

/** 手动安装三家的引导：官方链接 + 步骤。装完复扫或手选路径兜底。 */
export const manualGuideSchema = z.object({
  url: z.string(),
  steps: z.array(z.string()),
  /** 手选路径时要选什么（可执行文件还是安装目录）。 */
  pick: z.string(),
});
export type ManualGuide = z.infer<typeof manualGuideSchema>;

export const manualPathBodySchema = z
  .object({
    harness: z.string().min(1),
    path: z.string().min(1),
    /** 明确同意把数据目录指回真实用户目录（默认拒绝）。 */
    allow_external_home: z.boolean().optional(),
  })
  .strict();
export type ManualPathBody = z.infer<typeof manualPathBodySchema>;

export const slotLockBodySchema = z.object({ locked: z.boolean() }).strict();

/**
 * 更新雷达的一条。升级永远是用户的动作：这里只报告新版本存在，
 * NexusCore 不自动装、不动现有槽位；真要升级也是装进新槽位，
 * 旧槽位继续能用（canary 归 A19，没接通前不冒充已验证）。
 */
export const installUpdateSchema = z.object({
  harness_id: z.string(),
  latest: z.string().nullable(),
  installed_versions: z.array(z.string()),
  locked_versions: z.array(z.string()),
  update_available: z.boolean(),
  note: z.string(),
});
export type InstallUpdate = z.infer<typeof installUpdateSchema>;

/** 注册表里一个版本的预检信息。compatible 按当前随包 Node 判。 */
export const installVersionInfoSchema = z.object({
  version: z.string(),
  engines: z.string().nullable(),
  unpacked_size: z.number().int().nullable(),
  deprecated: z.string().nullable(),
  compatible: z.boolean().nullable(),
  note: z.string().nullable(),
});
export type InstallVersionInfo = z.infer<typeof installVersionInfoSchema>;
