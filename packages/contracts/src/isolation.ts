import { z } from "zod";

/** 团队策略可选的隔离模式（含 auto）。 */
export const ISOLATION_MODES = ["auto", "worktree", "copy", "write-lock", "shared"] as const;
export type IsolationMode = (typeof ISOLATION_MODES)[number];

/** 隔离记录实际落地的模式（不含 auto）。 */
// B6：snapshot = 只读任务的固定快照（git 分离 worktree / 非 git 副本），
 // 主工作区怎么变审查基线都不动；none = 团队没选项目目录、任务也没
 // 声明文件工作——明着写没有隔离，不再拿 shared 冒充有保护。
export const ISOLATION_EFFECTIVE_MODES = ["worktree", "copy", "write-lock", "shared", "snapshot", "none"] as const;
export type IsolationEffectiveMode = (typeof ISOLATION_EFFECTIVE_MODES)[number];

/** 隔离记录状态。 */
export const ISOLATION_STATUSES = [
  "prepared",
  "active",
  "merged",
  "conflict",
  "discarded",
  "failed",
  "rolled_back",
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
    // B6 追加（可选向后兼容）：运行前基线、生效可写范围、程序数出来的
    // 变更文件、冲突双方版本、合并提交、是否已带入用户未提交修改。
    baseline: z.record(z.unknown()).nullable().optional(),
    effective_scope: z.array(z.string()).nullable().optional(),
    changed_files: z.array(z.string()).optional(),
    conflict_detail: z.array(z.record(z.unknown())).optional(),
    merge_commit_sha: z.string().nullable().optional(),
    include_dirty: z.boolean().optional(),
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
