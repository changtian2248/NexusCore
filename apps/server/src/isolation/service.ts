// M4-BE-05：并发写入隔离服务（worktree / copy / write-lock / shared + 合并 / 冲突 / 检查点回滚）。
// 规格：docs/M4_SPEC.md §6、docs/PRODUCT_DECISIONS.md D-038。
// 安全边界：git 一律经 spawnSync 参数数组执行，不经 shell；不做 push / reset --hard / clean。
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  ERROR_CODES,
  type IsolationEffectiveMode,
  type IsolationStatus,
  type SessionView,
  type TaskIsolation,
  type TeamTask,
} from "@nexuscore/contracts";
import type { Store, TaskIsolationRow, TeamMemberRow, TeamTaskRow } from "../db.js";
import { HttpError } from "../errors.js";
import { taskView, type TeamService } from "../teams/service.js";
import { loc } from "@nexuscore/contracts";

/** 接线用：只暴露可注入的时钟 / id / git 执行器。 */
export interface IsolationWiringOptions {
  now?: () => string;
  newId?: () => string;
  gitBin?: string;
  runGit?: (args: string[], cwd: string) => { code: number; stdout: string; stderr: string };
}

export interface IsolationServiceOptions extends IsolationWiringOptions {
  store: Store;
  dataDir: string;
  runtime: {
    getSession(id: string): SessionView;
    patchSession(id: string, patch: { workspace_path?: string | null }): Promise<SessionView>;
  };
  service?: TeamService;
}

export type PrepareResult =
  | { ok: true; isolation: TaskIsolation; workspacePath: string }
  | { ok: false; code: "isolation_unavailable" | "write_locked" | "isolation_failed"; message: string };

/** 合并前检查点清单项。 */
interface CheckpointFile {
  rel: string;
  existed_before: boolean;
  sha256_before: string | null;
  existed_after: boolean;
  sha256_after: string | null;
}

interface Checkpoint {
  isolation_id: string;
  created_at: string;
  files: CheckpointFile[];
}

/** 复制隔离体积上限：文件数 20000 或总字节 512MB。 */
const MAX_COPY_FILES = 20_000;
const MAX_COPY_BYTES = 512 * 1024 * 1024;

function clip(text: string, max: number): string {
  const value = text.trim();
  return value.length > max ? value.slice(0, max) : value;
}

function parseJsonArray(raw: string | null): unknown[] | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export class IsolationService {
  private readonly store: Store;
  private readonly dataDir: string;
  private readonly runtime: IsolationServiceOptions["runtime"];
  private readonly service: TeamService | null;
  private readonly now: () => string;
  private readonly newId: () => string;
  private readonly runGit: (args: string[], cwd: string) => { code: number; stdout: string; stderr: string };

  constructor(options: IsolationServiceOptions) {
    this.store = options.store;
    this.dataDir = options.dataDir;
    this.runtime = options.runtime;
    this.service = options.service ?? null;
    this.now = options.now ?? (() => new Date().toISOString());
    this.newId = options.newId ?? (() => randomUUID());
    const gitBin = options.gitBin ?? "git";
    this.runGit =
      options.runGit ??
      ((args, cwd) => {
        const res = spawnSync(gitBin, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 30_000 });
        return { code: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
      });
  }

  // ───────────────────────── 视图与校验 ─────────────────────────

  view(row: TaskIsolationRow): TaskIsolation {
    const conflicts = parseJsonArray(row.conflict_files_json);
    const mode = (["worktree", "copy", "write-lock", "shared"] as const).includes(
      row.mode as IsolationEffectiveMode,
    )
      ? (row.mode as IsolationEffectiveMode)
      : "shared";
    const status = (["prepared", "active", "merged", "conflict", "discarded", "failed"] as const).includes(
      row.status as IsolationStatus,
    )
      ? (row.status as IsolationStatus)
      : "failed";
    return {
      id: row.id,
      team_id: row.team_id,
      task_id: row.task_id,
      attempt_id: row.attempt_id ?? null,
      member_id: row.member_id,
      mode,
      main_workspace: row.main_workspace,
      isolated_workspace: row.isolated_workspace ?? null,
      branch: row.branch ?? null,
      base_ref: row.base_ref ?? null,
      commit_sha: row.commit_sha ?? null,
      status,
      conflict_files: conflicts === null ? [] : conflicts.filter((v): v is string => typeof v === "string"),
      merge_error: row.merge_error ?? null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  private requireTeam(teamId: string): void {
    if (this.store.getTeam(teamId) === undefined) {
      throw new HttpError(ERROR_CODES.TEAM_NOT_FOUND, loc(`团队不存在: ${teamId}`, `Team doesn't exist: ${teamId}`));
    }
  }

  private requireTask(teamId: string, taskId: string): TeamTaskRow {
    const task = this.store.getTeamTask(taskId);
    if (task === undefined || task.team_id !== teamId) {
      throw new HttpError(ERROR_CODES.TEAM_TASK_NOT_FOUND, loc(`任务不存在: ${taskId}`, `Task doesn't exist: ${taskId}`));
    }
    return task;
  }

  private requireMember(teamId: string, memberId: string): TeamMemberRow {
    const member = this.store.getTeamMember(memberId);
    if (member === undefined || member.team_id !== teamId) {
      throw new HttpError(ERROR_CODES.TEAM_MEMBER_NOT_FOUND, loc(`成员不存在: ${memberId}`, `Member doesn't exist: ${memberId}`));
    }
    return member;
  }

  private policy(teamId: string): { mode: string; autoMerge: boolean } {
    const row = this.store.getTeamPolicy(teamId);
    return { mode: row?.isolation_mode ?? "auto", autoMerge: row ? row.auto_merge === 1 : true };
  }

  /** 主工作区：优先 lead 会话，其次第一个非空成员会话；都没有返回 null。 */
  private mainWorkspaceOf(teamId: string): string | null {
    const team = this.store.getTeam(teamId);
    if (team === undefined) return null;
    const leadId = team.lead_member_id;
    if (leadId !== null && leadId !== undefined) {
      const lead = this.store.getTeamMember(leadId);
      if (lead !== undefined) {
        const path = this.sessionWorkspace(lead.session_id);
        if (path !== null) return path;
      }
    }
    for (const member of this.store.listTeamMembers(teamId)) {
      const path = this.sessionWorkspace(member.session_id);
      if (path !== null) return path;
    }
    return null;
  }

  private sessionWorkspace(sessionId: string): string | null {
    try {
      const path = this.runtime.getSession(sessionId).workspace_path;
      return path === null || path === undefined || path === "" ? null : path;
    } catch {
      return null;
    }
  }

  /** 仅当 dir 自身就是 git 仓库根时返回 true（不隔离仓库子目录，避免误操作）。 */
  private isGitRepo(dir: string): boolean {
    const inside = this.runGit(["rev-parse", "--is-inside-work-tree"], dir);
    if (inside.code !== 0 || inside.stdout.trim() !== "true") return false;
    const top = this.runGit(["rev-parse", "--show-toplevel"], dir);
    if (top.code !== 0 || top.stdout.trim() === "") return false;
    // --show-prefix 为空表示 dir 就是仓库根（避免 Windows 短/长路径差异导致的误判）。
    const prefix = this.runGit(["rev-parse", "--show-prefix"], dir);
    return prefix.code === 0 && prefix.stdout.trim() === "";
  }

  private hashFile(abs: string): string {
    return createHash("sha256").update(readFileSync(abs)).digest("hex");
  }

  /** 递归列出相对路径（正斜杠），跳过 skipDirs 中的目录名与同名文件。 */
  private walkFiles(root: string, skipDirs: string[]): string[] {
    const out: string[] = [];
    const walk = (dir: string, prefix: string): void => {
      let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (skipDirs.includes(entry.name)) continue;
        const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
        const abs = join(dir, entry.name);
        if (entry.isDirectory()) walk(abs, rel);
        else if (entry.isFile()) out.push(rel);
      }
    };
    walk(root, "");
    return out.sort();
  }

  private copyTree(src: string, dst: string, skip: string[]): void {
    mkdirSync(dst, { recursive: true });
    for (const entry of readdirSync(src, { withFileTypes: true })) {
      if (skip.includes(entry.name)) continue;
      const from = join(src, entry.name);
      const to = join(dst, entry.name);
      if (entry.isDirectory()) this.copyTree(from, to, skip);
      else if (entry.isFile()) {
        mkdirSync(dirname(to), { recursive: true });
        copyFileSync(from, to);
      }
    }
  }

  private dirStats(root: string, skip: string[]): { files: number; bytes: number } {
    let files = 0;
    let bytes = 0;
    for (const rel of this.walkFiles(root, skip)) {
      try {
        bytes += statSync(join(root, rel)).size;
        files += 1;
      } catch {
        // 统计期间被删的文件忽略。
      }
    }
    return { files, bytes };
  }

  private checkpointDir(teamId: string, isolationId: string): string {
    return join(this.dataDir, "teams", teamId, "isolations", isolationId);
  }

  private isolationDir(teamId: string, taskId: string, attemptNo: number, isolationId: string): string {
    return join(
      this.dataDir,
      "teams",
      teamId,
      "isolations",
      `${taskId.slice(0, 8)}-a${attemptNo}-${isolationId.slice(0, 8)}`,
    );
  }

  private emit(teamId: string, type: "isolation.created" | "isolation.updated" | "isolation.merged" | "isolation.conflict" | "isolation.rolled_back", data: Record<string, unknown>): void {
    this.service?.emitEvent(teamId, type, data);
  }

  private latestRow(id: string): TaskIsolationRow {
    const row = this.store.getTaskIsolation(id);
    if (row === undefined) {
      throw new HttpError(ERROR_CODES.ISOLATION_INVALID_STATE, loc("隔离记录不存在", "That isolation record doesn't exist"), loc("可能已被清理", "It may already have been cleaned up"));
    }
    return row;
  }

  private update(id: string, patch: Partial<TaskIsolationRow>): TaskIsolationRow {
    this.store.updateTaskIsolation(id, patch);
    return this.latestRow(id);
  }

  /** 相对路径必须在 main 内（拒绝 ../ 越界）。 */
  private resolveInside(main: string, rel: string): string | null {
    const abs = resolve(main, rel);
    const base = resolve(main);
    if (abs === base) return null;
    if (!abs.startsWith(base + sep)) return null;
    return abs;
  }

  // ───────────────────────── 查询 ─────────────────────────

  listIsolations(teamId: string, taskId: string): TaskIsolation[] {
    this.requireTeam(teamId);
    this.requireTask(teamId, taskId);
    return this.store.listTaskIsolations(taskId).map((row) => this.view(row));
  }

  // ───────────────────────── 准备 ─────────────────────────

  async prepare(input: {
    teamId: string;
    taskId: string;
    memberId: string;
    attemptNo: number;
    sessionId?: string;
  }): Promise<PrepareResult> {
    const { teamId, taskId, attemptNo } = input;
    this.requireTeam(teamId);
    const task = this.requireTask(teamId, taskId);
    const member = this.requireMember(teamId, input.memberId);
    const pol = this.policy(teamId);
    const main = this.mainWorkspaceOf(teamId);
    if (main === null) {
      // M3 兼容：老团队 / UI 创建的团队没有工作区路径，不做任何隔离，直接在默认环境里跑任务。
      const fallbackId = this.newId();
      const fallbackNow = this.now();
      const fallbackRow: TaskIsolationRow = {
        id: fallbackId,
        team_id: teamId,
        task_id: taskId,
        attempt_id: null,
        member_id: member.id,
        mode: "shared",
        main_workspace: "",
        isolated_workspace: null,
        branch: null,
        base_ref: null,
        commit_sha: null,
        base_manifest_json: null,
        status: "active",
        conflict_files_json: "[]",
        merge_error: null,
        created_at: fallbackNow,
        updated_at: fallbackNow,
      };
      this.store.insertTaskIsolation(fallbackRow);
      const fallbackLatest = this.latestRow(fallbackId);
      this.emit(teamId, "isolation.created", { task_id: taskId, isolation: this.view(fallbackLatest) });
      return { ok: true, isolation: this.view(fallbackLatest), workspacePath: "" };
    }

    const scope = parseJsonArray(task.writable_scope_json);
    const readOnly = scope !== null && scope.length === 0;
    const gitRepo = readOnly ? false : this.isGitRepo(main);

    let mode: IsolationEffectiveMode;
    if (readOnly) mode = "shared";
    else if (pol.mode === "shared") mode = "shared";
    else if (pol.mode === "write-lock") mode = "write-lock";
    else if (pol.mode === "copy") mode = "copy";
    else if (pol.mode === "worktree") {
      if (!gitRepo) {
        return { ok: false, code: "isolation_unavailable", message: "工作区不是 Git 仓库，无法使用 worktree 隔离" };
      }
      mode = "worktree";
    } else mode = gitRepo ? "worktree" : "copy";

    if (mode === "copy") {
      const stats = this.dirStats(main, [".git"]);
      if (stats.files > MAX_COPY_FILES || stats.bytes > MAX_COPY_BYTES) {
        if (pol.mode === "copy") {
          return { ok: false, code: "isolation_failed", message: "工作区过大，无法复制隔离" };
        }
        mode = "write-lock";
      }
    }

    if (mode === "write-lock") {
      const locked = this.store
        .listTeamIsolations(teamId, { status: "active" })
        .some((row) => row.mode === "write-lock");
      if (locked) {
        return { ok: false, code: "write_locked", message: "另一写任务正持有写锁" };
      }
    }

    const isolationId = this.newId();
    const now = this.now();
    let isolated: string | null = null;
    let branch: string | null = null;
    let baseRef: string | null = null;
    let manifest: Record<string, string> | null = null;

    if (mode === "worktree") {
      const safe = (v: string): string => v.replace(/[^0-9a-zA-Z_-]/g, "");
      branch = `nexuscore/${safe(teamId.slice(0, 8))}/${safe(taskId.slice(0, 8))}-a${attemptNo}-${safe(isolationId.slice(0, 8))}`;
      const base = this.runGit(["rev-parse", "HEAD"], main);
      if (base.code !== 0) {
        return { ok: false, code: "isolation_failed", message: "仓库尚无提交或 git 失败" };
      }
      const worktreeDir = this.isolationDir(teamId, taskId, attemptNo, isolationId);
      mkdirSync(dirname(worktreeDir), { recursive: true });
      const added = this.runGit(["worktree", "add", "-b", branch, worktreeDir, "HEAD"], main);
      if (added.code !== 0) {
        return { ok: false, code: "isolation_failed", message: `git worktree add 失败：${clip(added.stderr || added.stdout, 200)}` };
      }
      isolated = worktreeDir;
      baseRef = base.stdout.trim();
    } else if (mode === "copy") {
      const copyDir = this.isolationDir(teamId, taskId, attemptNo, isolationId);
      try {
        mkdirSync(dirname(copyDir), { recursive: true });
        this.copyTree(main, copyDir, [".git"]);
        const files: Record<string, string> = {};
        for (const rel of this.walkFiles(copyDir, [".git"])) {
          files[rel] = this.hashFile(join(copyDir, rel));
        }
        manifest = files;
        isolated = copyDir;
      } catch (error) {
        try {
          rmSync(copyDir, { recursive: true, force: true });
        } catch {
          // 清理失败不影响错误返回。
        }
        return {
          ok: false,
          code: "isolation_failed",
          message: `复制隔离失败：${clip(error instanceof Error ? error.message : String(error), 200)}`,
        };
      }
    }

    const row: TaskIsolationRow = {
      id: isolationId,
      team_id: teamId,
      task_id: taskId,
      attempt_id: null,
      member_id: member.id,
      mode,
      main_workspace: main,
      isolated_workspace: mode === "write-lock" || mode === "shared" ? null : isolated,
      branch,
      base_ref: baseRef,
      commit_sha: null,
      base_manifest_json: manifest === null ? null : JSON.stringify(manifest),
      status: "active",
      conflict_files_json: "[]",
      merge_error: null,
      created_at: now,
      updated_at: now,
    };
    this.store.insertTaskIsolation(row);

    let workspacePath = main;
    if (isolated !== null) {
      try {
        await this.runtime.patchSession(member.session_id, { workspace_path: isolated });
        workspacePath = isolated;
      } catch (error) {
        const message = `切换会话工作区失败：${clip(error instanceof Error ? error.message : String(error), 200)}`;
        this.update(isolationId, { status: "failed", merge_error: message, updated_at: this.now() });
        this.cleanup(row);
        return { ok: false, code: "isolation_failed", message };
      }
    }

    const latest = this.latestRow(isolationId);
    this.emit(teamId, "isolation.created", { task_id: taskId, isolation: this.view(latest) });
    return { ok: true, isolation: this.view(latest), workspacePath };
  }

  /** 失败时尽力清理已建的 worktree / 副本目录（保留分支，不做破坏性操作）。 */
  private cleanup(row: TaskIsolationRow): void {
    if (row.isolated_workspace === null) return;
    if (row.mode === "worktree") {
      try {
        this.runGit(["worktree", "remove", "--force", row.isolated_workspace], row.main_workspace);
      } catch {
        // 清理尽力而为。
      }
    }
    try {
      rmSync(row.isolated_workspace, { recursive: true, force: true });
    } catch {
      // 目录可能仍被占用。
    }
  }

  // ───────────────────────── 收尾 ─────────────────────────

  async finalize(input: {
    isolationId: string;
    outcome: "succeeded" | "failed" | "cancelled" | "interrupted" | "unknown";
    taskTitle?: string | null;
  }): Promise<{ isolation: TaskIsolation; restored: boolean }> {
    const row = this.store.getTaskIsolation(input.isolationId);
    if (row === undefined) {
      throw new HttpError(ERROR_CODES.ISOLATION_INVALID_STATE, loc("隔离记录不存在", "That isolation record doesn't exist"), loc("可能已被清理", "It may already have been cleaned up"));
    }
    if (row.status !== "active" && row.status !== "prepared") {
      return { isolation: this.view(row), restored: false };
    }
    const teamId = row.team_id;

    // 还原成员会话工作区（worktree / copy）。
    if (row.isolated_workspace !== null) {
      const member = this.store.getTeamMember(row.member_id);
      if (member !== undefined) {
        try {
          await this.runtime.patchSession(member.session_id, { workspace_path: row.main_workspace });
        } catch {
          // 还原失败不阻断收尾。
        }
      }
    }

    if (input.outcome !== "succeeded" || row.mode === "shared" || row.mode === "write-lock") {
      const status = input.outcome === "succeeded" ? "merged" : "discarded";
      const latest = this.update(row.id, { status, updated_at: this.now() });
      this.emit(teamId, status === "merged" ? "isolation.merged" : "isolation.updated", {
        task_id: row.task_id,
        isolation: this.view(latest),
      });
      return { isolation: this.view(latest), restored: true };
    }

    if (row.mode === "worktree") {
      const commitSha = this.commitWorktree(row, input.taskTitle ?? null);
      const pol = this.policy(teamId);
      if (!pol.autoMerge) {
        const latest = this.update(row.id, { commit_sha: commitSha, updated_at: this.now() });
        this.emit(teamId, "isolation.updated", { task_id: row.task_id, isolation: this.view(latest) });
        return { isolation: this.view(latest), restored: true };
      }
      const merged = this.mergeWorktree(row, commitSha);
      if (!merged.ok) {
        const latest = this.update(row.id, {
          status: "conflict",
          commit_sha: commitSha,
          conflict_files_json: JSON.stringify(merged.conflictFiles),
          merge_error: merged.mergeError,
          updated_at: this.now(),
        });
        this.emit(teamId, "isolation.conflict", {
          task_id: row.task_id,
          isolation: this.view(latest),
          conflict_files: merged.conflictFiles,
        });
        return { isolation: this.view(latest), restored: true };
      }
      const latest = this.update(row.id, { status: "merged", commit_sha: commitSha, updated_at: this.now() });
      this.emit(teamId, "isolation.merged", { task_id: row.task_id, isolation: this.view(latest) });
      return { isolation: this.view(latest), restored: true };
    }

    // copy：按 base 清单比对。
    const plan = this.planCopy(row);
    if (plan.conflicts.length > 0) {
      const latest = this.update(row.id, {
        status: "conflict",
        conflict_files_json: JSON.stringify(plan.conflicts),
        merge_error: "主工作区存在冲突改动",
        updated_at: this.now(),
      });
      this.emit(teamId, "isolation.conflict", {
        task_id: row.task_id,
        isolation: this.view(latest),
        conflict_files: plan.conflicts,
      });
      return { isolation: this.view(latest), restored: true };
    }
    const pol = this.policy(teamId);
    if (!pol.autoMerge) {
      const latest = this.update(row.id, { updated_at: this.now() });
      this.emit(teamId, "isolation.updated", { task_id: row.task_id, isolation: this.view(latest) });
      return { isolation: this.view(latest), restored: true };
    }
    this.applyCopy(row, plan);
    const latest = this.update(row.id, { status: "merged", updated_at: this.now() });
    this.emit(teamId, "isolation.merged", { task_id: row.task_id, isolation: this.view(latest) });
    return { isolation: this.view(latest), restored: true };
  }

  /** worktree 内提交全部改动；无改动返回 null。 */
  private commitWorktree(row: TaskIsolationRow, taskTitle: string | null): string | null {
    const dir = row.isolated_workspace;
    if (dir === null) return row.commit_sha ?? null;
    this.runGit(["add", "-A"], dir);
    const status = this.runGit(["status", "--porcelain"], dir);
    if (status.stdout.trim() === "") return row.commit_sha ?? null;
    const title = clip(taskTitle ?? "task", 60);
    const commit = this.runGit(
      ["-c", "user.name=NexusCore", "-c", "user.email=nexuscore@local", "commit", "-m", `nexuscore: ${title} (attempt)`],
      dir,
    );
    if (commit.code !== 0) return row.commit_sha ?? null;
    const head = this.runGit(["rev-parse", "HEAD"], dir);
    return head.code === 0 ? head.stdout.trim() : (row.commit_sha ?? null);
  }

  /** 建检查点 + `merge --no-ff`；冲突时收集冲突文件并 `merge --abort`。 */
  private mergeWorktree(
    row: TaskIsolationRow,
    commitSha: string | null,
  ): { ok: true } | { ok: false; conflictFiles: string[]; mergeError: string } {
    const main = row.main_workspace;
    const branch = row.branch;
    if (branch === null) return { ok: false, conflictFiles: [], mergeError: "隔离记录缺少分支" };
    const diff = this.runGit(["diff", "--name-only", "HEAD", branch], main);
    const changed = diff.code === 0 ? diff.stdout.split("\n").map((v) => v.trim()).filter((v) => v !== "") : [];
    const checkpoint = this.writeCheckpoint(row, changed);
    const merged = this.runGit(
      [
        "-c",
        "user.name=NexusCore",
        "-c",
        "user.email=nexuscore@local",
        "merge",
        "--no-ff",
        "-m",
        `nexuscore: merge ${branch}`,
        branch,
      ],
      main,
    );
    if (merged.code === 0) {
      this.sealCheckpoint(row, checkpoint);
      return { ok: true };
    }
    const conflicts = this.runGit(["diff", "--name-only", "--diff-filter=U"], main);
    const conflictFiles =
      conflicts.code === 0
        ? conflicts.stdout.split("\n").map((v) => v.trim()).filter((v) => v !== "")
        : [];
    this.runGit(["merge", "--abort"], main);
    void commitSha;
    return { ok: false, conflictFiles, mergeError: clip(merged.stderr || merged.stdout, 500) };
  }

  /** copy 模式：比对隔离目录与 base 清单，并检测主工作区冲突。 */
  private planCopy(row: TaskIsolationRow): { changed: string[]; deleted: string[]; conflicts: string[] } {
    const dir = row.isolated_workspace;
    const main = row.main_workspace;
    const changed: string[] = [];
    const deleted: string[] = [];
    const conflicts: string[] = [];
    if (dir === null) return { changed, deleted, conflicts };
    let base: Record<string, string> = {};
    if (row.base_manifest_json !== null) {
      try {
        const parsed: unknown = JSON.parse(row.base_manifest_json);
        if (typeof parsed === "object" && parsed !== null) {
          for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof value === "string") base[key] = value;
          }
        }
      } catch {
        base = {};
      }
    }
    const current = new Map<string, string>();
    for (const rel of this.walkFiles(dir, [".git"])) {
      try {
        current.set(rel, this.hashFile(join(dir, rel)));
      } catch {
        // 读不到的文件按不存在处理。
      }
    }
    const mainChanged = (rel: string): boolean => {
      const abs = join(main, rel);
      if (!existsSync(abs)) return false;
      try {
        const hash = this.hashFile(abs);
        return base[rel] === undefined || hash !== base[rel];
      } catch {
        return false;
      }
    };
    for (const [rel, hash] of current) {
      if (base[rel] === hash) continue;
      changed.push(rel);
      if (mainChanged(rel)) conflicts.push(rel);
    }
    for (const rel of Object.keys(base)) {
      if (current.has(rel)) continue;
      deleted.push(rel);
      if (mainChanged(rel)) conflicts.push(rel);
    }
    return { changed: changed.sort(), deleted: deleted.sort(), conflicts: [...new Set(conflicts)].sort() };
  }

  /** copy 模式：建检查点后把变更写回主工作区。 */
  private applyCopy(row: TaskIsolationRow, plan: { changed: string[]; deleted: string[] }): void {
    const main = row.main_workspace;
    const dir = row.isolated_workspace;
    if (dir === null) return;
    const checkpoint = this.writeCheckpoint(row, [...plan.changed, ...plan.deleted]);
    for (const rel of plan.changed) {
      const target = this.resolveInside(main, rel);
      const source = this.resolveInside(dir, rel);
      if (target === null || source === null) continue;
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(source, target);
    }
    for (const rel of plan.deleted) {
      const target = this.resolveInside(main, rel);
      if (target === null) continue;
      try {
        rmSync(target, { force: true });
      } catch {
        // 删除失败不阻断其余文件。
      }
    }
    this.sealCheckpoint(row, checkpoint);
  }

  // ───────────────────────── 检查点 ─────────────────────────

  private writeCheckpoint(row: TaskIsolationRow, rels: string[]): Checkpoint {
    const dir = this.checkpointDir(row.team_id, row.id);
    const filesDir = join(dir, "files");
    mkdirSync(filesDir, { recursive: true });
    const files: CheckpointFile[] = [];
    for (const rel of rels) {
      const abs = this.resolveInside(row.main_workspace, rel);
      if (abs === null) continue;
      const exists = existsSync(abs);
      let before: string | null = null;
      if (exists) {
        try {
          const saved = join(filesDir, rel);
          mkdirSync(dirname(saved), { recursive: true });
          copyFileSync(abs, saved);
          before = this.hashFile(abs);
        } catch {
          before = null;
        }
      }
      files.push({ rel, existed_before: exists && before !== null, sha256_before: before, existed_after: false, sha256_after: null });
    }
    const checkpoint: Checkpoint = { isolation_id: row.id, created_at: this.now(), files };
    writeFileSync(join(dir, "checkpoint.json"), JSON.stringify(checkpoint, null, 2), "utf8");
    return checkpoint;
  }

  /** 合并后记录每个文件在主工作区的状态（回滚校验依据）。 */
  private sealCheckpoint(row: TaskIsolationRow, checkpoint: Checkpoint): void {
    for (const file of checkpoint.files) {
      const abs = this.resolveInside(row.main_workspace, file.rel);
      if (abs === null || !existsSync(abs)) {
        file.existed_after = false;
        file.sha256_after = null;
        continue;
      }
      try {
        file.existed_after = true;
        file.sha256_after = this.hashFile(abs);
      } catch {
        file.existed_after = false;
        file.sha256_after = null;
      }
    }
    const dir = this.checkpointDir(row.team_id, row.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "checkpoint.json"), JSON.stringify(checkpoint, null, 2), "utf8");
  }

  // ───────────────────────── 启动恢复 ─────────────────────────

  /** 残留 active / prepared：attempt 已成功 → 正常收尾；其余保守丢弃并还原会话。 */
  async recoverAll(): Promise<void> {
    for (const team of this.store.listTeams()) {
      const teamId = team.id;
      const rows = [
        ...this.store.listTeamIsolations(teamId, { status: "active" }),
        ...this.store.listTeamIsolations(teamId, { status: "prepared" }),
      ];
      for (const row of rows) {
        const attempt = row.attempt_id !== null ? this.store.getTeamAttempt(row.attempt_id) : undefined;
        if (attempt !== undefined && attempt.status === "succeeded") {
          try {
            await this.finalize({ isolationId: row.id, outcome: "succeeded" });
          } catch {
            // 单条失败不阻断其余恢复。
          }
          continue;
        }
        const member = this.store.getTeamMember(row.member_id);
        if (member !== undefined && row.isolated_workspace !== null) {
          try {
            await this.runtime.patchSession(member.session_id, { workspace_path: row.main_workspace });
          } catch {
            // 还原失败不阻断。
          }
        }
        const latest = this.update(row.id, { status: "discarded", updated_at: this.now() });
        this.emit(teamId, "isolation.updated", { task_id: row.task_id, isolation: this.view(latest) });
      }
    }
  }

  // ───────────────────────── 手动合并 ─────────────────────────

  async mergeIsolation(
    teamId: string,
    taskId: string,
    body: { isolation_id?: string | undefined },
  ): Promise<{ isolation: TaskIsolation; task: TeamTask }> {
    this.requireTeam(teamId);
    this.requireTask(teamId, taskId);
    const rows = this.store.listTaskIsolations(taskId);
    let row: TaskIsolationRow | undefined;
    if (body.isolation_id !== undefined) {
      row = rows.find((r) => r.id === body.isolation_id);
      if (row === undefined) {
        throw new HttpError(ERROR_CODES.ISOLATION_INVALID_STATE, loc("隔离记录不存在或不属于该任务", "That isolation record doesn't exist or doesn't belong to this task"));
      }
    } else {
      const candidates = rows.filter((r) => r.status === "active" || r.status === "conflict");
      row = candidates.sort((a, b) =>
        a.created_at === b.created_at ? (a.id < b.id ? 1 : -1) : a.created_at < b.created_at ? 1 : -1,
      )[0];
      if (row === undefined) {
        throw new HttpError(ERROR_CODES.ISOLATION_INVALID_STATE, loc("没有可合并的隔离记录", "There's no isolation record to merge"));
      }
    }

    if (row.status === "merged") {
      throw new HttpError(ERROR_CODES.ISOLATION_INVALID_STATE, loc("已合并", "Already merged"), loc("无需重复合并", "No need to merge again"));
    }
    if (row.status === "conflict") {
      throw new HttpError(ERROR_CODES.ISOLATION_CONFLICT, loc("隔离存在冲突", "The isolation has conflicts"), loc("先解决主工作区冲突", "Resolve the conflicts in the main workspace first"), {
        conflict_files: this.view(row).conflict_files,
      });
    }
    if (row.status !== "active" && row.status !== "prepared") {
      throw new HttpError(ERROR_CODES.ISOLATION_INVALID_STATE, loc(`隔离状态不可合并: ${row.status}`, `Isolation in this state can't merge: ${row.status}`));
    }

    let latest: TaskIsolationRow;
    if (row.mode === "worktree") {
      const commitSha = row.commit_sha ?? this.commitWorktree(row, null);
      const merged = this.mergeWorktree(row, commitSha);
      if (!merged.ok) {
        latest = this.update(row.id, {
          status: "conflict",
          commit_sha: commitSha,
          conflict_files_json: JSON.stringify(merged.conflictFiles),
          merge_error: merged.mergeError,
          updated_at: this.now(),
        });
        this.emit(teamId, "isolation.conflict", {
          task_id: taskId,
          isolation: this.view(latest),
          conflict_files: merged.conflictFiles,
        });
        throw new HttpError(ERROR_CODES.ISOLATION_CONFLICT, loc("隔离存在冲突", "The isolation has conflicts"), loc("先解决主工作区冲突", "Resolve the conflicts in the main workspace first"), {
          conflict_files: merged.conflictFiles,
        });
      }
      latest = this.update(row.id, { status: "merged", commit_sha: commitSha, updated_at: this.now() });
    } else if (row.mode === "copy") {
      const plan = this.planCopy(row);
      if (plan.conflicts.length > 0) {
        latest = this.update(row.id, {
          status: "conflict",
          conflict_files_json: JSON.stringify(plan.conflicts),
          merge_error: "主工作区存在冲突改动",
          updated_at: this.now(),
        });
        this.emit(teamId, "isolation.conflict", {
          task_id: taskId,
          isolation: this.view(latest),
          conflict_files: plan.conflicts,
        });
        throw new HttpError(ERROR_CODES.ISOLATION_CONFLICT, loc("隔离存在冲突", "The isolation has conflicts"), loc("先解决主工作区冲突", "Resolve the conflicts in the main workspace first"), {
          conflict_files: plan.conflicts,
        });
      }
      this.applyCopy(row, plan);
      latest = this.update(row.id, { status: "merged", updated_at: this.now() });
    } else {
      latest = this.update(row.id, { status: "merged", updated_at: this.now() });
    }

    this.emit(teamId, "isolation.merged", { task_id: taskId, isolation: this.view(latest) });
    const task = this.store.getTeamTask(taskId);
    return { isolation: this.view(latest), task: taskView(task ?? this.requireTask(teamId, taskId)) };
  }

  // ───────────────────────── 回滚 ─────────────────────────

  async rollbackIsolation(
    teamId: string,
    taskId: string,
    body: { isolation_id?: string | undefined },
  ): Promise<{ isolation: TaskIsolation; rolled_back_files: string[] }> {
    this.requireTeam(teamId);
    this.requireTask(teamId, taskId);
    const rows = this.store.listTaskIsolations(taskId);
    let row: TaskIsolationRow | undefined;
    if (body.isolation_id !== undefined) {
      row = rows.find((r) => r.id === body.isolation_id);
    } else {
      const merged = rows.filter((r) => r.status === "merged");
      row = merged[merged.length - 1];
    }
    if (row === undefined) {
      throw new HttpError(ERROR_CODES.ISOLATION_INVALID_STATE, loc("没有可回滚的已合并隔离", "There's no merged isolation to roll back"));
    }
    if (row.status !== "merged") {
      throw new HttpError(ERROR_CODES.ISOLATION_INVALID_STATE, loc(`隔离状态不可回滚: ${row.status}`, `Isolation in this state can't roll back: ${row.status}`));
    }

    const dir = this.checkpointDir(teamId, row.id);
    const manifestPath = join(dir, "checkpoint.json");
    if (!existsSync(manifestPath)) {
      throw new HttpError(ERROR_CODES.ISOLATION_INVALID_STATE, loc("缺少检查点，无法回滚", "The checkpoint is missing, so there's no rollback"));
    }
    let checkpoint: Checkpoint;
    try {
      checkpoint = JSON.parse(readFileSync(manifestPath, "utf8")) as Checkpoint;
    } catch {
      throw new HttpError(ERROR_CODES.ISOLATION_INVALID_STATE, loc("检查点损坏，无法回滚", "The checkpoint is damaged, so there's no rollback"));
    }
    if (!Array.isArray(checkpoint.files)) {
      throw new HttpError(ERROR_CODES.ISOLATION_INVALID_STATE, loc("检查点损坏，无法回滚", "The checkpoint is damaged, so there's no rollback"));
    }

    const main = row.main_workspace;
    const conflictFiles: string[] = [];
    const targets: Array<{ file: CheckpointFile; abs: string }> = [];
    for (const file of checkpoint.files) {
      const abs = this.resolveInside(main, file.rel);
      if (abs === null) {
        conflictFiles.push(file.rel);
        continue;
      }
      const exists = existsSync(abs);
      const hash = exists ? this.hashFile(abs) : null;
      if (exists !== file.existed_after || hash !== file.sha256_after) conflictFiles.push(file.rel);
      targets.push({ file, abs });
    }
    if (conflictFiles.length > 0) {
      throw new HttpError(
        ERROR_CODES.ISOLATION_CONFLICT,
        loc("主工作区在合并后已被修改，无法安全回滚", "The main workspace changed after the merge, so a rollback wouldn't be safe"),
        loc("请先手动处理这些文件", "Handle these files by hand first"),
        { conflict_files: conflictFiles },
      );
    }

    const rolledBack: string[] = [];
    for (const { file, abs } of targets) {
      if (file.existed_before) {
        const saved = join(dir, "files", file.rel);
        if (!existsSync(saved)) {
          throw new HttpError(ERROR_CODES.ISOLATION_INVALID_STATE, loc(`检查点缺少文件内容: ${file.rel}`, `The checkpoint is missing file contents: ${file.rel}`));
        }
        mkdirSync(dirname(abs), { recursive: true });
        copyFileSync(saved, abs);
      } else {
        rmSync(abs, { force: true });
      }
      rolledBack.push(file.rel);
    }

    const latest = this.latestRow(row.id);
    this.emit(teamId, "isolation.rolled_back", {
      task_id: taskId,
      isolation: this.view(latest),
      rolled_back_files: rolledBack,
    });
    return { isolation: this.view(latest), rolled_back_files: rolledBack };
  }
}

/** 相对路径工具导出（测试与路由复用）。 */
export function relativeToMain(main: string, abs: string): string {
  return relative(main, abs).split(sep).join("/");
}
