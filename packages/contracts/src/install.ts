import { z } from "zod";
import { HARNESS_KINDS, INSTALL_STATES, harnessVerificationSchema } from "./harness.js";

export const INSTALLABLE_KINDS = ["one_click", "manual", "builtin", "blocked"] as const;
export type InstallableKind = (typeof INSTALLABLE_KINDS)[number];

export const DETECTED_VIAS = ["builtin", "config", "slot", "global_npm", "path", "none"] as const;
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
});

export type InstallVersions = z.infer<typeof installVersionsSchema>;

export const createInstallJobBodySchema = z
  .object({
    harness: z.string().min(1),
    version: z.string().min(1),
    slot_id: z.string().optional(),
  })
  .strict();

export type CreateInstallJobBody = z.infer<typeof createInstallJobBodySchema>;

export const deleteSlotBodySchema = z
  .object({
    purge: z.boolean().optional(),
  })
  .strict();

export type DeleteSlotBody = z.infer<typeof deleteSlotBodySchema>;
