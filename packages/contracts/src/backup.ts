import { z } from "zod";

export const BACKUP_CATEGORIES = [
  "settings",
  "prompts",
  "skills",
  "memory",
  "plugins",
  "secrets",
  "app_settings",
  "sessions",
  "database",
] as const;

export type BackupCategory = (typeof BACKUP_CATEGORIES)[number];

export const BACKUP_PRESET_IDS = ["settings", "standard", "full", "custom"] as const;

export type BackupPresetId = (typeof BACKUP_PRESET_IDS)[number];

export const userBackupPresetSchema = z.object({
  id: z.string(),
  name: z.string().min(1).max(40),
  categories: z.array(z.enum(BACKUP_CATEGORIES)).min(1),
  created_at: z.string(),
});

export type UserBackupPreset = z.infer<typeof userBackupPresetSchema>;

export const BACKUP_JOB_STATUSES = [
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
] as const;

export type BackupJobStatus = (typeof BACKUP_JOB_STATUSES)[number];

const backupScopeSchema = z.object({
  mode: z.enum(["all", "harnesses"]),
  harnesses: z.array(z.string()),
});

export const backupJobSchema = z.object({
  id: z.string(),
  kind: z.enum(["backup", "restore"]),
  status: z.enum(BACKUP_JOB_STATUSES),
  phase: z.string().nullable(),
  progress_message: z.string().nullable(),
  backup_id: z.string().nullable(),
  created_at: z.string(),
  started_at: z.string().nullable(),
  ended_at: z.string().nullable(),
  error: z
    .object({
      code: z.string(),
      message: z.string(),
      hint: z.string().nullable(),
    })
    .nullable(),
});

export type BackupJob = z.infer<typeof backupJobSchema>;

export const backupSummarySchema = z.object({
  id: z.string(),
  filename: z.string(),
  created_at: z.string(),
  size_bytes: z.number().int(),
  format_version: z.number().int(),
  encrypted: z.boolean(),
  contains_secrets: z.boolean().nullable(),
  scope: backupScopeSchema.nullable(),
  preset_id: z.string().nullable(),
  preset_label: z.string().nullable(),
  include_sessions: z.boolean().nullable(),
  harnesses: z.array(z.string()).nullable(),
  auto: z.string().nullable(),
  imported: z.boolean(),
});

export type BackupSummary = z.infer<typeof backupSummarySchema>;

export const restorePreviewSchema = z.object({
  backup_id: z.string(),
  created_at: z.string(),
  encrypted: z.boolean(),
  requires_password: z.boolean(),
  preset_id: z.string().nullable(),
  preset_label: z.string().nullable(),
  scope: backupScopeSchema.nullable(),
  harnesses: z.array(z.string()),
  include_sessions: z.boolean(),
  contains_secrets: z.boolean(),
  entries_count: z.number().int(),
  total_bytes: z.number().int(),
  categories: z.array(
    z.object({ harness_id: z.string(), category: z.string(), files: z.number().int() }),
  ),
  session_summary: z.array(
    z.object({
      harness_id: z.string(),
      sessions: z.number(),
      turns: z.number(),
      events: z.number(),
      bytes: z.number(),
    }),
  ),
  dsh_plugins: z.array(
    z.object({
      slot_id: z.string(),
      version: z.string().nullable(),
      profiles: z.array(
        z.object({
          profile: z.string(),
          plugins: z.array(z.object({ name: z.string(), version: z.string() })),
        }),
      ),
    }),
  ),
  secrets_not_restored: z.array(z.string()),
  plugins_to_reinstall: z.array(
    z.object({
      slot_id: z.string(),
      plugins: z.array(z.object({ name: z.string(), version: z.string() })),
    }),
  ),
  warnings: z.array(z.string()),
  /** C17/C18/C19。旧客户端不认识也无妨，服务端总是给。 */
  signature: z.object({
    status: z.enum(["own", "trusted", "unknown", "invalid", "legacy"]),
    fingerprint: z.string().nullable(),
    algorithm: z.string().nullable(),
    reason: z.string().nullable(),
  }).optional(),
  contains_credentials: z.boolean().optional(),
  relogin_required: z.array(z.object({ harness_id: z.string(), path: z.string(), reason: z.string() })).optional(),
  redacted_secrets: z.array(z.object({ path: z.string(), locator: z.string(), kind: z.string() })).optional(),
  missing_harnesses: z.array(z.string()).optional(),
  database: z.array(z.object({ kind: z.string(), tables: z.number().int(), rows: z.number().int() })).optional(),
  restore_plan: z.object({
    files_new: z.number().int(),
    files_overwrite: z.number().int(),
    files_skipped: z.array(z.object({ path: z.string(), reason: z.string() })),
    credentials: z.number().int(),
    strategy_default: z.enum(["replace", "merge"]),
  }).optional(),
  migration_note: z.string().optional(),
});

export type RestorePreview = z.infer<typeof restorePreviewSchema>;

export const createBackupBodySchema = z
  .object({
    scope: z.union([
      z.object({ mode: z.literal("all") }).strict(),
      z
        .object({
          mode: z.literal("harnesses"),
          harnesses: z.array(z.string().min(1)).min(1),
        })
        .strict(),
    ]),
    preset: z.enum(BACKUP_PRESET_IDS),
    custom_categories: z.array(z.enum(BACKUP_CATEGORIES)).optional(),
    user_preset_id: z.string().optional(),
    include_sessions: z.boolean().optional(),
    /** C9：私有/关了记忆的会话默认不进备份；只有用户显式勾选才进。 */
    include_private_sessions: z.boolean().optional(),
    password: z.string().optional(),
  })
  .strict();

export type CreateBackupBody = z.infer<typeof createBackupBodySchema>;

export const saveUserPresetBodySchema = z
  .object({
    id: z.string().min(1).optional(),
    name: z.string().min(1).max(40),
    categories: z.array(z.enum(BACKUP_CATEGORIES)).min(1),
  })
  .strict();

export type SaveUserPresetBody = z.infer<typeof saveUserPresetBodySchema>;

export const importBackupBodySchema = z.object({ path: z.string().min(1) }).strict();

export type ImportBackupBody = z.infer<typeof importBackupBodySchema>;

export const restorePreviewBodySchema = z.object({
  password: z.string().optional(),
  /** 陌生签名者：用户核对过的指纹。给了且对得上才记住（首次信任）。 */
  trust_signer_fingerprint: z.string().optional(),
  /** 未验签包只许隔离预览，用户显式说「我知道风险」才给看。 */
  acknowledge_unverified: z.boolean().optional(),
}).strict();

export type RestorePreviewBody = z.infer<typeof restorePreviewBodySchema>;

export const createRestoreBodySchema = z
  .object({
    password: z.string().optional(),
    confirm: z.boolean(),
    strategy: z.enum(["replace", "merge"]).optional(),
    trust_signer_fingerprint: z.string().optional(),
    /** 只有旧 .nxcbackup 用得上：显式确认后恢复，且可执行指向全剥掉。 */
    acknowledge_unverified: z.boolean().optional(),
  })
  .strict();

export type CreateRestoreBody = z.infer<typeof createRestoreBodySchema>;
