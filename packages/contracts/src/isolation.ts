import { z } from "zod";

/** 团队策略可选的隔离模式（含 auto）。 */
export const ISOLATION_MODES = ["auto", "worktree", "copy", "write-lock", "shared"] as const;
export type IsolationMode = (typeof ISOLATION_MODES)[number];

/** 隔离记录实际落地的模式（不含 auto）。 */
export const ISOLATION_EFFECTIVE_MODES = ["worktree", "copy", "write-lock", "shared"] as const;
export type IsolationEffectiveMode = (typeof ISOLATION_EFFECTIVE_MODES)[number];

/** 隔离记录状态。 */
export const ISOLATION_STATUSES = [
  "prepared",
  "active",
  "merged",
  "conflict",
  "discarded",
  "failed",
] as const;
export type IsolationStatus = (typeof ISOLATION_STATUSES)[number];

/** 任务写入隔离记录。 */
export const taskIsolationSchema = z
  .object({
    id: z.string(),
    team_id: z.string(),
    task_id: z.string(),
    attempt_id: z.string().nullable(),
    member_id: z.string(),
    mode: z.enum(ISOLATION_EFFECTIVE_MODES),
    main_workspace: z.string(),
    isolated_workspace: z.string().nullable(),
    branch: z.string().nullable(),
    base_ref: z.string().nullable(),
    commit_sha: z.string().nullable(),
    status: z.enum(ISOLATION_STATUSES),
    conflict_files: z.array(z.string()),
    merge_error: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();

export type TaskIsolation = z.infer<typeof taskIsolationSchema>;

/** 手动合并（isolation_id 可省略，默认最近一条）。 */
export const mergeIsolationBodySchema = z
  .object({
    isolation_id: z.string().min(1).optional(),
  })
  .strict();

export type MergeIsolationBody = z.infer<typeof mergeIsolationBodySchema>;

/** 回滚（isolation_id 可省略，默认最近 merged）。 */
export const rollbackIsolationBodySchema = z
  .object({
    isolation_id: z.string().min(1).optional(),
  })
  .strict();

export type RollbackIsolationBody = z.infer<typeof rollbackIsolationBodySchema>;
