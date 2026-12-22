// B6：工作区隔离真触发（worktree / copy / snapshot / write-lock / shared / none
// + 基线 / 生效范围 / 合并 / 冲突双方版本 / 检查点与 revert 回滚）。
//
// 引擎是 M4 留下的真货，这次补的是入口和语义完整性：
// - 没选项目目录不再静默 shared。讨论任务明着记 none，声明了文件工作
//   的任务直接拦下——用户以为有 worktree 保护而实际上没有，比明确
//   没有危险得多。
// - 空范围是只读快照，不是正在变化的主工作区（S1B B-08）。
// - 成员级和任务级范围取交集，合并前程序核对全部变更，越界整单拦下，
//   不许 git add -A 全收。提交只提交数得出来的变更文件。
// - 运行前记基线（分支、HEAD、脏文件）。worktree 从 HEAD 切，未提交
//   修改默认不在成员视野里且提示词明说；任务可以选带脏状态，带进去
//   的文件记了哈希，成员没动过的不会被算成它的变更，更不会被提交。
// - 合并前查主工作区脏状态，撞车给双方版本；auto_merge 默认关（和
//   派单策略一个口径，以前这里默认开、那边默认关），未合并的任务
//   停在 review，不解锁下游（B7-3），批准合并才完成。
// - 隔离区跨轮次活着：等回复、验收返工、执行器崩了重试，复用的都是
//   同一个 worktree。以前等回复那一刻就按成功合并了，成员回来发现
//   脚下的地换了。
//
// 安全边界不变：git 一律参数数组，不 push、不 reset --hard、不 clean、
// 不 force。回滚合并提交走 revert（新提交），历史不改写。
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  ERROR_CODES,
  type IsolationEffectiveMode,
  type IsolationStatus,
  type SessionView,
  type TaskIsolation,
  type TeamTask,
} from "@nexuscore/contracts";
import type { Store, TaskIsolationRow, TeamMemberRow, TeamTaskRow } from "../db.js";
import { loc } from "@nexuscore/contracts";
import { HttpError } from "../errors.js";
import { taskView, type TeamService } from "../teams/service.js";
import { intersectScopes, normalizeScopeEntries, outOfScope } from "./scope.js";
import { listAcceptanceRuns } from "../teams/acceptance.js";
import { getHandoff, listHandoffs, patchHandoff } from "../teams/handoff.js";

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
  | {
      ok: true;
      isolation: TaskIsolation;
      workspacePath: string;
      effectiveScope: string[] | null;
      baseline: Record<string, unknown> | null;
      reused: boolean;
      notes: string[];
    }
  | { ok: false; code: "isolation_unavailable" | "write_locked" | "isolation_failed"; message: string };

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

const MAX_COPY_FILES = 20_000;
const MAX_COPY_BYTES = 512 * 1024 * 1024;
const EXCERPT_CAP = 4000;

function clip(text: string, max: number): string {
  const value = text.trim();
  return value.length > max ? value.slice(0, max) : value;
}
function parseJson(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}
function jsonArray(raw: string | null | undefined): unknown[] | null {
  const parsed = parseJson(raw);
  return Array.isArray(parsed) ? parsed : null;
}
function scopeOf(raw: string | null | undefined): string[] | null {
  const parsed = jsonArray(raw);
  if (parsed === null) return null;
  try {
    return normalizeScopeEntries(parsed.filter((v): v is string => typeof v === "string"));
  } catch {
    return parsed.filter((v): v is string => typeof v === "string");
  }
}
/** git status --porcelain -z 的 NUL 分隔输出 → 路径（重命名保留旧路径删除与新路径，且不破坏含空白或 -> 的文件名）。 */
function porcelainPaths(stdout: string): Array<{ path: string; status: string }> {
  const out: Array<{ path: string; status: string }> = [];
  if (stdout.includes("\0")) {
    const parts = stdout.split("\0");
    for (let i = 0; i < parts.length; i += 1) {
      const entry = parts[i] ?? "";
      if (entry.length < 4) continue;
      const status = entry.slice(0, 2);
      const path = entry.slice(3).replace(/\/$/, "");
      if (status[0] === "R" || status[0] === "C") {
        const orig = (parts[i + 1] ?? "").replace(/\/$/, "");
        i += 1;
        if (orig !== "") out.push({ path: orig, status: "D " });
        if (path !== "") out.push({ path, status });
      } else if (path !== "") {
        out.push({ path, status });
      }
    }
    return out;
  }
  for (const line of stdout.split("\n")) {
    if (line.length < 4) continue;
    const status = line.slice(0, 2);
    let rest = line.slice(3);
    if (rest.startsWith('"') && rest.endsWith('"')) {
      try { rest = JSON.parse(rest) as string; } catch { /* 原样 */ }
    }
    if ((status[0] === "R" || status[0] === "C") && rest.includes(" -> ")) {
      const [from, to] = rest.split(" -> ") as [string, string];
      out.push({ path: from, status: "D " }, { path: to, status });
    } else if (rest !== "") {
      out.push({ path: rest.replace(/\/$/, ""), status });
    }
  }
  return out;
}

export class IsolationService {
  private readonly store: Store;
  private readonly dataDir: string;
  private readonly runtime: IsolationServiceOptions["runtime"];
  private readonly service: TeamService | null;
  private readonly now: () => string;
  private readonly newId: () => string;
  private readonly runGit: (args: string[], cwd: string) => { code: number; stdout: string; stderr: string };
  private readonly finalizing = new Set<string>();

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
        const res = spawnSync(gitBin, args, {
          cwd, encoding: "utf8", windowsHide: true, timeout: 60_000,
          maxBuffer: 32 * 1024 * 1024,
        });
        return { code: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
      });
  }

  view(row: TaskIsolationRow): TaskIsolation {
    const modes = ["worktree", "copy", "write-lock", "shared", "snapshot", "none"] as const;
    const statuses = ["prepared", "active", "merged", "conflict", "discarded", "failed", "rolled_back"] as const;
    const strings = (raw: string | null | undefined): string[] =>
      (jsonArray(raw) ?? []).filter((v): v is string => typeof v === "string");
    return {
      id: row.id,
      team_id: row.team_id,
      task_id: row.task_id,
      attempt_id: row.attempt_id ?? null,
      member_id: row.member_id,
      mode: modes.includes(row.mode as IsolationEffectiveMode) ? (row.mode as IsolationEffectiveMode) : "shared",
      main_workspace: row.main_workspace,
      isolated_workspace: row.isolated_workspace ?? null,
      branch: row.branch ?? null,
      base_ref: row.base_ref ?? null,
      commit_sha: row.commit_sha ?? null,
      status: statuses.includes(row.status as IsolationStatus) ? (row.status as IsolationStatus) : "failed",
      conflict_files: strings(row.conflict_files_json),
      merge_error: row.merge_error ?? null,
      baseline: parseJson(row.baseline_json) as Record<string, unknown> | null,
      effective_scope: row.effective_scope_json ? strings(row.effective_scope_json) : null,
      changed_files: strings(row.changed_files_json),
      conflict_detail: (jsonArray(row.conflict_detail_json) ?? []) as Array<Record<string, unknown>>,
      merge_commit_sha: row.merge_commit_sha ?? null,
      include_dirty: (row.include_dirty ?? 0) === 1,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  private requireTeam(teamId: string) {
    const team = this.store.getTeam(teamId);
    if (team === undefined) throw new HttpError(ERROR_CODES.TEAM_NOT_FOUND, loc(`团队不存在: ${teamId}`, `Team doesn't exist: ${teamId}`));
    return team;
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

  /** 策略一个口径：没记录就是 auto + 不自动合并（A7：没问过人别合进主干）。 */
  policy(teamId: string): { mode: string; autoMerge: boolean } {
    const row = this.store.getTeamPolicy(teamId);
    return { mode: row?.isolation_mode ?? "auto", autoMerge: row ? row.auto_merge === 1 : false };
  }

  private sessionWorkspace(sessionId: string): string | null {
    try {
      const path = this.runtime.getSession(sessionId).workspace_path;
      return path === null || path === undefined || path === "" ? null : path;
    } catch {
      return null;
    }
  }

  /**
   * 项目目录的裁决顺序：成员自己的 → 团队的（建队时继承父会话）→
   * 父会话现在的 → lead 会话。会话工作区可能是某个隔离区（成员
   * 正等回复时就停在 worktree 里），那种路径不算项目目录。
   */
  mainWorkspaceOf(teamId: string, member?: TeamMemberRow): string | null {
    const team = this.store.getTeam(teamId);
    if (team === undefined) return null;
    const isolatedDirs = new Set(
      this.store.listTeamIsolations(teamId).map((r) => r.isolated_workspace).filter(Boolean),
    );
    const candidates: Array<string | null | undefined> = [
      member?.workspace_path,
      team.workspace_path,
      this.sessionWorkspace(team.parent_session_id),
    ];
    if (team.lead_member_id) {
      const lead = this.store.getTeamMember(team.lead_member_id);
      if (lead) candidates.push(lead.workspace_path, this.sessionWorkspace(lead.session_id));
    }
    for (const candidate of candidates) {
      if (candidate && candidate !== "" && !isolatedDirs.has(candidate) && existsSync(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  private isGitRepo(dir: string): boolean {
    const inside = this.runGit(["rev-parse", "--is-inside-work-tree"], dir);
    if (inside.code !== 0 || inside.stdout.trim() !== "true") return false;
    const prefix = this.runGit(["rev-parse", "--show-prefix"], dir);
    return prefix.code === 0 && prefix.stdout.trim() === "";
  }
  private gitHead(dir: string): string | null {
    const res = this.runGit(["rev-parse", "HEAD"], dir);
    return res.code === 0 ? res.stdout.trim() : null;
  }
  private dirtyFiles(dir: string): Array<{ path: string; status: string }> {
    const res = this.runGit(["status", "--porcelain", "-z", "-uall"], dir);
    return res.code === 0 ? porcelainPaths(res.stdout) : [];
  }
  private hashFile(abs: string): string | null {
    try { return createHash("sha256").update(readFileSync(abs)).digest("hex"); } catch { return null; }
  }

  private walkFiles(root: string, skipDirs: string[]): string[] {
    const out: string[] = [];
    const walk = (dir: string, prefix: string): void => {
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (skipDirs.includes(entry.name)) continue;
        const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
        if (entry.isDirectory()) walk(join(dir, entry.name), rel);
        else out.push(rel); // 文件和符号链接都算在册，不静默消失
      }
    };
    walk(root, "");
    return out.sort();
  }

  /**
   * 复制目录。符号链接不许静默跳过（B6-2）：指向项目内的照原样重建，
   * 指向项目外或断掉的记进 skipped，基线和提示词都会明说缺了什么——
   * 把外部链接复制进来等于让成员写到项目外面去。
   */
  private copyTree(src: string, dst: string, skip: string[], root = src, dstRoot = dst): string[] {
    const skipped: string[] = [];
    mkdirSync(dst, { recursive: true });
    for (const entry of readdirSync(src, { withFileTypes: true })) {
      if (skip.includes(entry.name)) continue;
      const from = join(src, entry.name);
      const to = join(dst, entry.name);
      const rel = relative(root, from).split(sep).join("/");
      if (entry.isSymbolicLink()) {
        let target: string;
        try { target = readlinkSync(from); } catch { skipped.push(rel); continue; }
        const resolved = isAbsolute(target) ? target : resolve(dirname(from), target);
        const inside = resolved === resolve(root) || resolved.startsWith(resolve(root) + sep);
        if (!inside || !existsSync(resolved)) {
          skipped.push(`${rel} → ${target}（${inside ? "断链" : "指向项目外"}）`);
          continue;
        }
        try {
          mkdirSync(dirname(to), { recursive: true });
          symlinkSync(isAbsolute(target) ? join(dstRoot, relative(root, resolved)) : target, to);
        } catch {
          // Windows 没权限建链接就复制内容，至少文件在。
          try { copyFileSync(resolved, to); } catch { skipped.push(rel); }
        }
      } else if (entry.isDirectory()) {
        skipped.push(...this.copyTree(from, to, skip, root, dstRoot));
      } else if (entry.isFile()) {
        mkdirSync(dirname(to), { recursive: true });
        copyFileSync(from, to);
      }
    }
    return skipped;
  }

  private dirStats(root: string, skip: string[]): { files: number; bytes: number } {
    let files = 0; let bytes = 0;
    for (const rel of this.walkFiles(root, skip)) {
      try { bytes += lstatSync(join(root, rel)).size; files += 1; } catch { /* 统计期间没了 */ }
    }
    return { files, bytes };
  }
  private manifestOf(root: string): Record<string, string | null> {
    const files: Record<string, string | null> = {};
    for (const rel of this.walkFiles(root, [".git"])) files[rel] = this.hashFile(join(root, rel));
    return files;
  }
  private checkpointDir(teamId: string, isolationId: string): string {
    return join(this.dataDir, "teams", teamId, "isolations", isolationId);
  }
  private isolationDir(teamId: string, taskId: string, attemptNo: number, isolationId: string): string {
    return join(this.dataDir, "teams", teamId, "isolations",
      `${taskId.slice(0, 8)}-a${attemptNo}-${isolationId.slice(0, 8)}`);
  }
  private emit(teamId: string, type: "isolation.created" | "isolation.updated" | "isolation.merged" | "isolation.conflict" | "isolation.rolled_back", data: Record<string, unknown>): void {
    this.service?.emitEvent(teamId, type, data);
  }
  private latestRow(id: string): TaskIsolationRow {
    const row = this.store.getTaskIsolation(id);
    if (row === undefined) throw new HttpError(ERROR_CODES.ISOLATION_INVALID_STATE, loc("隔离记录不存在", "That isolation record doesn't exist"), loc("可能已被清理", "It may already have been cleaned up"));
    return row;
  }
  private update(id: string, patch: Partial<TaskIsolationRow>): TaskIsolationRow {
    this.store.updateTaskIsolation(id, patch);
    return this.latestRow(id);
  }
  private resolveInside(main: string, rel: string): string | null {
    const abs = resolve(main, rel);
    const base = resolve(main);
    if (abs === base || !abs.startsWith(base + sep)) return null;
    try {
      const baseReal = existsSync(base) ? realpathSync(base) : base;
      let probe = abs;
      while (!existsSync(probe) && probe !== dirname(probe)) probe = dirname(probe);
      if (existsSync(probe)) {
        const probeReal = realpathSync(probe);
        if (probeReal !== baseReal && !probeReal.startsWith(baseReal + sep)) return null;
      }
    } catch {
      return null;
    }
    return abs;
  }

  listIsolations(teamId: string, taskId: string): TaskIsolation[] {
    this.requireTeam(teamId);
    this.requireTask(teamId, taskId);
    return this.store.listTaskIsolations(taskId).map((row) => this.view(row));
  }

  /** 还活着的隔离区（active/prepared）。返工、等回复、重试都复用它。 */
  activeIsolation(taskId: string): TaskIsolationRow | null {
    const rows = this.store.listTaskIsolations(taskId)
      .filter((r) => r.status === "active" || r.status === "prepared" || r.status === "conflict");
    return rows[rows.length - 1] ?? null;
  }

  // ───────────────────────── 准备 ─────────────────────────

  async prepare(input: {
    teamId: string;
    taskId: string;
    memberId: string;
    attemptNo: number;
    sessionId?: string;
    attemptId?: string;
  }): Promise<PrepareResult> {
    const { teamId, taskId, attemptNo } = input;
    this.requireTeam(teamId);
    const task = this.requireTask(teamId, taskId);
    const member = this.requireMember(teamId, input.memberId);

    // 复用还活着的隔离区：等回复回来、验收返工、崩了重试、换了人接手，
    // 脚下都是同一块地，半截工作不丢。换人时隔离区跟着任务走。
    const existing = this.activeIsolation(taskId);
    if (existing !== null && (existing.isolated_workspace === null || existsSync(existing.isolated_workspace))) {
      const notes = ["复用这个任务已有的隔离区，之前的半截工作还在，别从头重做。"];
      if (existing.member_id !== member.id) {
        notes.push("这个隔离区是上一位成员留下的，里面是它干到一半的状态。");
      }
      const row = this.update(existing.id, {
        status: "active",
        conflict_files_json: "[]",
        conflict_detail_json: null,
        merge_error: null,
        member_id: member.id,
        attempt_id: input.attemptId ?? existing.attempt_id,
        updated_at: this.now(),
      });
      let workspacePath = row.main_workspace;
      if (row.isolated_workspace !== null) {
        try {
          await this.runtime.patchSession(member.session_id, { workspace_path: row.isolated_workspace });
          workspacePath = row.isolated_workspace;
        } catch (error) {
          return {
            ok: false,
            code: "isolation_failed",
            message: `复用隔离区切换会话工作区失败：${error instanceof Error ? error.message : String(error)}`,
          };
        }
      }
      return {
        ok: true, isolation: this.view(row), workspacePath,
        effectiveScope: row.effective_scope_json ? (jsonArray(row.effective_scope_json) as string[]) : null,
        baseline: parseJson(row.baseline_json) as Record<string, unknown> | null,
        reused: true, notes,
      };
    }

    const taskScope = scopeOf(task.writable_scope_json);
    const memberScope = scopeOf(member.writable_scope_json);
    const { scope: effectiveScope, droppedPairs } = intersectScopes(memberScope, taskScope);
    const checks = jsonArray(task.acceptance_checks_json) ?? [];
    // 声明了文件工作：给了范围（含只读空集）、或定义了要跑命令/看文件的验收。
    const needsFiles = taskScope !== null || memberScope !== null || checks.length > 0;
    const main = this.mainWorkspaceOf(teamId, member);
    const notes: string[] = [];
    if (droppedPairs > 0) {
      notes.push(`成员级和任务级范围有 ${droppedPairs} 对 glob 算不准交集，程序按收紧处理，生效范围可能比你想的小。`);
    }

    if (main === null) {
      if (needsFiles) {
        return {
          ok: false, code: "isolation_unavailable",
          message: "团队没选项目目录，这个任务却声明了文件工作（可写范围或验收检查）。先给团队选项目目录，或者把任务改成纯讨论/探索。NexusCore 不会假装有隔离。",
        };
      }
      const row = this.insertRow({
        teamId, taskId, memberId: member.id, attemptId: input.attemptId ?? null,
        mode: "none", main: "", isolated: null, branch: null, baseRef: null,
        manifest: null, effectiveScope,
        baseline: { captured_at: this.now(), workspace: null, note: "团队没选项目目录；纯讨论任务，没有文件隔离" },
        includeDirty: false,
      });
      this.emit(teamId, "isolation.created", { task_id: taskId, isolation: this.view(row) });
      return { ok: true, isolation: this.view(row), workspacePath: "", effectiveScope, baseline: parseJson(row.baseline_json) as Record<string, unknown>, reused: false, notes: ["团队没选项目目录，这单是纯讨论，没有文件隔离。"] };
    }

    const pol = this.policy(teamId);
    const gitRepo = this.isGitRepo(main);
    const head = gitRepo ? this.gitHead(main) : null;
    const dirty = gitRepo ? this.dirtyFiles(main) : [];
    const readOnly = effectiveScope !== null && effectiveScope.length === 0;
    const includeDirty = (task.include_dirty_workspace ?? 0) === 1;

    let mode: IsolationEffectiveMode;
    if (readOnly) mode = "snapshot";
    else if (pol.mode === "shared") mode = "shared";
    else if (pol.mode === "write-lock") mode = "write-lock";
    else if (pol.mode === "copy") mode = "copy";
    else if (pol.mode === "worktree") {
      if (!gitRepo) return { ok: false, code: "isolation_unavailable", message: "工作区不是 Git 仓库，无法使用 worktree 隔离" };
      if (head === null) return { ok: false, code: "isolation_unavailable", message: "仓库还没有任何提交，worktree 切不出来。先做一次初始提交，或把隔离改成复制。" };
      mode = "worktree";
    } else mode = gitRepo && head !== null ? "worktree" : "copy";

    if (mode === "copy" || (mode === "snapshot" && !(gitRepo && head !== null))) {
      const stats = this.dirStats(main, [".git"]);
      if (stats.files > MAX_COPY_FILES || stats.bytes > MAX_COPY_BYTES) {
        if (mode === "snapshot") {
          return { ok: false, code: "isolation_failed", message: `项目太大（${stats.files} 个文件），只读快照复制不出来。把它做成 Git 仓库就能用分离 worktree 快照。` };
        }
        if (pol.mode === "copy") return { ok: false, code: "isolation_failed", message: "工作区过大，无法复制隔离" };
        mode = "write-lock";
        notes.push("项目太大复制不了，降级成写锁：直接写主工作区，但同一时间只有一个写任务。");
      }
    }
    if (mode === "write-lock") {
      const locked = this.store.listTeamIsolations(teamId, { status: "active" })
        .some((row) => row.mode === "write-lock");
      if (locked) return { ok: false, code: "write_locked", message: "另一写任务正持有写锁" };
    }

    const isolationId = this.newId();
    let isolated: string | null = null;
    let branch: string | null = null;
    let manifest: Record<string, string | null> | null = null;
    let skippedLinks: string[] = [];
    const branchName = gitRepo
      ? (this.runGit(["symbolic-ref", "--short", "-q", "HEAD"], main).stdout.trim() || null)
      : null;

    const makeCopy = (): string | null => {
      const copyDir = this.isolationDir(teamId, taskId, attemptNo, isolationId);
      try {
        mkdirSync(dirname(copyDir), { recursive: true });
        skippedLinks = this.copyTree(main, copyDir, [".git"]);
        manifest = this.manifestOf(copyDir);
        return copyDir;
      } catch {
        try { rmSync(copyDir, { recursive: true, force: true }); } catch { /* 尽力 */ }
        return null;
      }
    };

    if (mode === "worktree" || (mode === "snapshot" && gitRepo && head !== null)) {
      const dir = this.isolationDir(teamId, taskId, attemptNo, isolationId);
      mkdirSync(dirname(dir), { recursive: true });
      const safe = (v: string): string => v.replace(/[^0-9a-zA-Z_-]/g, "");
      let added;
      if (mode === "snapshot") {
        // 分离 HEAD 的固定快照：主工作区之后怎么提交，这份都不动。
        added = this.runGit(["worktree", "add", "--detach", dir, head as string], main);
      } else {
        branch = `nexuscore/${safe(teamId.slice(0, 8))}/${safe(taskId.slice(0, 8))}-a${attemptNo}-${safe(isolationId.slice(0, 8))}`;
        added = this.runGit(["worktree", "add", "-b", branch, dir, head as string], main);
      }
      if (added.code !== 0) {
        return { ok: false, code: "isolation_failed", message: `git worktree add 失败：${clip(added.stderr || added.stdout, 300)}` };
      }
      isolated = dir;
      if (dirty.length > 0 && mode === "worktree" && includeDirty) {
        // 带脏状态：用户未提交的修改/新文件/删除照样带进来，并逐个记
        // 哈希。成员没动过的脏文件不算它的变更，也不会被提交回去。
        manifest = {};
        for (const item of dirty) {
          const from = this.resolveInside(main, item.path);
          const to = this.resolveInside(dir, item.path);
          if (from === null || to === null) continue;
          if (existsSync(from) && statSync(from).isFile()) {
            mkdirSync(dirname(to), { recursive: true });
            copyFileSync(from, to);
            manifest[item.path] = this.hashFile(to);
          } else if (!existsSync(from)) {
            rmSync(to, { force: true });
            manifest[item.path] = null;
          }
        }
        notes.push(`按任务设置带进了用户 ${dirty.length} 个未提交文件。没动过的不会算你的变更，动了的会。`);
      } else if (dirty.length > 0) {
        notes.push(
          `主工作区有 ${dirty.length} 个未提交文件（${dirty.slice(0, 8).map((d) => d.path).join("、")}${dirty.length > 8 ? " 等" : ""}），` +
          `${mode === "snapshot" ? "快照" : "worktree"}从 HEAD ${head?.slice(0, 12)} 切的，那些修改不在你视野里，别当它们不存在去重写同一处。`,
        );
      }
    } else if (mode === "copy" || mode === "snapshot") {
      isolated = makeCopy();
      if (isolated === null) return { ok: false, code: "isolation_failed", message: "复制隔离失败" };
      if (dirty.length > 0) notes.push("副本是从主工作区当前状态复制的，用户未提交的修改也在里面。");
      if (skippedLinks.length > 0) {
        notes.push(`这些符号链接没复制进来：${skippedLinks.join("；")}。缺了它们跑不起来就明说，别自己造。`);
      }
    } else {
      // shared / write-lock 直接写主工作区，基线清单是事后数变更的唯一依据。
      if (gitRepo) {
        manifest = {};
        for (const item of dirty) manifest[item.path] = this.hashFile(join(main, item.path));
      } else {
        const stats = this.dirStats(main, [".git"]);
        manifest = stats.files <= MAX_COPY_FILES ? this.manifestOf(main) : null;
        if (manifest === null) notes.push("项目太大没做基线清单，这单的变更文件程序数不全。");
      }
      notes.push(mode === "shared"
        ? "团队策略是无隔离（shared）：你直接写主工作区，用户明着确认过。范围核对在事后，越界的文件已经在主工作区里了，所以更要守范围。"
        : "写锁模式：直接写主工作区，同一时间只有你一个写任务。");
    }

    const baseline: Record<string, unknown> = {
      captured_at: this.now(),
      workspace: main,
      git: gitRepo ? { branch: branchName, head, dirty_files: dirty } : null,
      dirty_file_count: dirty.length,
      include_dirty: includeDirty && mode === "worktree",
      skipped_symlinks: skippedLinks,
      scope_dropped_pairs: droppedPairs,
      member_scope: memberScope,
      task_scope: taskScope,
      policy_mode: pol.mode,
      auto_merge: pol.autoMerge,
    };
    const row = this.insertRow({
      id: isolationId, teamId, taskId, memberId: member.id, attemptId: input.attemptId ?? null,
      mode, main, isolated, branch, baseRef: head, manifest, effectiveScope, baseline,
      includeDirty: includeDirty && mode === "worktree",
    });

    let workspacePath = main;
    if (isolated !== null) {
      try {
        await this.runtime.patchSession(member.session_id, { workspace_path: isolated });
        workspacePath = isolated;
      } catch (error) {
        const message = `切换会话工作区失败：${clip(error instanceof Error ? error.message : String(error), 200)}`;
        this.update(row.id, { status: "failed", merge_error: message, updated_at: this.now() });
        this.cleanupDir(row);
        return { ok: false, code: "isolation_failed", message };
      }
    } else if (this.sessionWorkspace(member.session_id) !== main) {
      // 成员会话可能还停在上一个任务的目录；写主工作区的单先切回来。
      try { await this.runtime.patchSession(member.session_id, { workspace_path: main }); } catch { /* 下一步会暴露 */ }
    }
    this.emit(teamId, "isolation.created", { task_id: taskId, isolation: this.view(row) });
    return { ok: true, isolation: this.view(row), workspacePath, effectiveScope, baseline, reused: false, notes };
  }

  private insertRow(input: {
    id?: string; teamId: string; taskId: string; memberId: string; attemptId: string | null;
    mode: IsolationEffectiveMode; main: string; isolated: string | null; branch: string | null;
    baseRef: string | null; manifest: Record<string, string | null> | null;
    effectiveScope: string[] | null; baseline: Record<string, unknown>; includeDirty: boolean;
  }): TaskIsolationRow {
    const now = this.now();
    const row: TaskIsolationRow = {
      id: input.id ?? this.newId(),
      team_id: input.teamId,
      task_id: input.taskId,
      attempt_id: input.attemptId,
      member_id: input.memberId,
      mode: input.mode,
      main_workspace: input.main,
      isolated_workspace: input.isolated,
      branch: input.branch,
      base_ref: input.baseRef,
      commit_sha: null,
      base_manifest_json: input.manifest === null ? null : JSON.stringify(input.manifest),
      status: "active",
      conflict_files_json: "[]",
      merge_error: null,
      baseline_json: JSON.stringify(input.baseline),
      effective_scope_json: input.effectiveScope === null ? null : JSON.stringify(input.effectiveScope),
      changed_files_json: "[]",
      conflict_detail_json: "[]",
      merge_commit_sha: null,
      include_dirty: input.includeDirty ? 1 : 0,
      created_at: now,
      updated_at: now,
    };
    this.store.insertTaskIsolation(row);
    return this.latestRow(row.id);
  }

  private cleanupDir(row: TaskIsolationRow): void {
    if (row.isolated_workspace === null) return;
    if (row.branch !== null || row.mode === "snapshot") {
      try { this.runGit(["worktree", "remove", "--force", row.isolated_workspace], row.main_workspace); } catch { /* 尽力 */ }
    }
    try { rmSync(row.isolated_workspace, { recursive: true, force: true }); } catch { /* 可能被占用 */ }
  }

  // ───────────────────────── 变更数算 ─────────────────────────

  /**
   * 程序自己数变更，不听成员说。git 看 base..HEAD 加工作区状态
   * （成员自己提交了也算），副本比哈希清单。带进来的脏文件没动过
   * 的不算——那是用户的活，不是成员的产物。
   */
  changedFiles(row: TaskIsolationRow): string[] {
    const manifest = (parseJson(row.base_manifest_json) ?? {}) as Record<string, string | null>;
    const unchangedDirty = (dir: string, rel: string): boolean =>
      rel in manifest && this.hashFile(join(dir, rel)) === manifest[rel];

    if (row.mode === "none") return [];
    if (row.mode === "worktree" || (row.mode === "snapshot" && row.branch === null && row.base_ref !== null && row.isolated_workspace !== null && existsSync(join(row.isolated_workspace, ".git")))) {
      const dir = row.isolated_workspace;
      if (dir === null || !existsSync(dir)) return (jsonArray(row.changed_files_json) ?? []) as string[];
      const committed = new Set<string>();
      if (row.base_ref) {
        const diff = this.runGit(["diff", "--name-only", `${row.base_ref}..HEAD`], dir);
        if (diff.code === 0) {
          for (const line of diff.stdout.split("\n")) if (line.trim()) committed.add(line.trim());
        }
      }
      const out = new Set(committed);
      for (const item of this.dirtyFiles(dir)) {
        if (!committed.has(item.path) && unchangedDirty(dir, item.path)) continue;
        out.add(item.path);
      }
      return [...out].sort();
    }
    if (row.mode === "copy" || row.mode === "snapshot") {
      const plan = this.planCopy(row);
      return [...plan.changed, ...plan.deleted].sort();
    }
    // shared / write-lock：主工作区和基线比。
    const main = row.main_workspace;
    if (row.base_ref !== null && this.isGitRepo(main)) {
      const committed = new Set<string>();
      const diff = this.runGit(["diff", "--name-only", `${row.base_ref}..HEAD`], main);
      if (diff.code === 0) for (const line of diff.stdout.split("\n")) if (line.trim()) committed.add(line.trim());
      const out = new Set(committed);
      for (const item of this.dirtyFiles(main)) {
        if (!committed.has(item.path) && unchangedDirty(main, item.path)) continue;
        out.add(item.path);
      }
      return [...out].sort();
    }
    if (row.base_manifest_json === null) return [];
    const current = this.manifestOf(main);
    const out = new Set<string>();
    for (const [rel, hash] of Object.entries(current)) if (manifest[rel] !== hash) out.add(rel);
    for (const rel of Object.keys(manifest)) if (!(rel in current)) out.add(rel);
    return [...out].sort();
  }

  /** 验收门要的三样：在哪儿跑、改了什么、范围是什么。顺手把变更落库。 */
  inspect(isolationId: string | null | undefined): {
    row: TaskIsolationRow | null; cwd: string | null; changedFiles: string[]; effectiveScope: string[] | null;
  } {
    if (!isolationId) return { row: null, cwd: null, changedFiles: [], effectiveScope: null };
    const row = this.store.getTaskIsolation(isolationId);
    if (row === undefined) return { row: null, cwd: null, changedFiles: [], effectiveScope: null };
    const changed = this.changedFiles(row);
    this.store.updateTaskIsolation(row.id, { changed_files_json: JSON.stringify(changed), updated_at: this.now() });
    const cwd = row.isolated_workspace ?? (row.main_workspace !== "" ? row.main_workspace : null);
    return {
      row: this.latestRow(row.id),
      cwd: cwd !== null && existsSync(cwd) ? cwd : null,
      changedFiles: changed,
      effectiveScope: row.effective_scope_json ? (jsonArray(row.effective_scope_json) as string[]) : null,
    };
  }

  private excerpt(abs: string | null): { exists: boolean; sha256: string | null; excerpt: string | null } {
    if (abs === null || !existsSync(abs)) return { exists: false, sha256: null, excerpt: null };
    try {
      const buf = readFileSync(abs);
      const text = buf.includes(0) ? null : buf.toString("utf8").slice(0, EXCERPT_CAP);
      return { exists: true, sha256: createHash("sha256").update(buf).digest("hex"), excerpt: text };
    } catch {
      return { exists: true, sha256: null, excerpt: null };
    }
  }

  /** 冲突双方版本：主工作区现在长什么样，成员那边长什么样。 */
  private conflictDetail(row: TaskIsolationRow, files: string[]): Array<Record<string, unknown>> {
    return files.map((rel) => {
      let isolatedSide = this.excerpt(row.isolated_workspace ? this.resolveInside(row.isolated_workspace, rel) : null);
      if (!isolatedSide.exists && row.branch) {
        // worktree 目录可能已经收了，分支还在，从分支读成员版本。
        const shown = this.runGit(["show", `${row.branch}:${rel}`], row.main_workspace);
        if (shown.code === 0) {
          isolatedSide = { exists: true, sha256: createHash("sha256").update(shown.stdout).digest("hex"), excerpt: shown.stdout.slice(0, EXCERPT_CAP) };
        }
      }
      const base = row.base_ref
        ? (() => {
            const shown = this.runGit(["show", `${row.base_ref}:${rel}`], row.main_workspace);
            return shown.code === 0
              ? { exists: true, sha256: createHash("sha256").update(shown.stdout).digest("hex"), excerpt: shown.stdout.slice(0, EXCERPT_CAP) }
              : { exists: false, sha256: null, excerpt: null };
          })()
        : null;
      return {
        path: rel,
        main: this.excerpt(this.resolveInside(row.main_workspace, rel)),
        isolated: isolatedSide,
        base,
      };
    });
  }

  // ───────────────────────── 收尾 ─────────────────────────

  /**
   * outcome 三类：
   * - succeeded：验收已过（worker 先跑门再到这里；直接调用也会再查
   *   一遍范围）。有变更且 auto_merge 开着就合并；关着就提交好停在
   *   active 等批准，任务那边停 review 不解锁下游。
   * - keep：等回复、返工、崩了重试。隔离区原样活着，会话先切回主
   *   工作区（成员聊天不该停在 worktree 里），下次 prepare 复用。
   * - 其余：丢弃。
   */
  async finalize(input: {
    isolationId: string;
    outcome: "succeeded" | "failed" | "cancelled" | "interrupted" | "unknown" | "keep";
    taskTitle?: string | null;
    /** 用户在审批里批了合并：这一次不用再看 auto_merge 策略。 */
    mergeApproved?: boolean;
  }): Promise<{ isolation: TaskIsolation; restored: boolean; merged: boolean; awaitingMerge: boolean }> {
    if (this.finalizing.has(input.isolationId)) {
      const current = this.latestRow(input.isolationId);
      return { isolation: this.view(current), restored: false, merged: current.status === "merged", awaitingMerge: false };
    }
    this.finalizing.add(input.isolationId);
    try {
    const row = this.latestRow(input.isolationId);
    if (row.status !== "active" && row.status !== "prepared") {
      return { isolation: this.view(row), restored: false, merged: row.status === "merged", awaitingMerge: false };
    }
    const teamId = row.team_id;
    const restore = async (): Promise<void> => {
      if (row.isolated_workspace === null) return;
      const member = this.store.getTeamMember(row.member_id);
      if (member !== undefined) {
        try { await this.runtime.patchSession(member.session_id, { workspace_path: row.main_workspace || null }); } catch { /* 不阻断 */ }
      }
    };

    if (input.outcome === "keep") {
      // 等回复时成员还要在同一个隔离区继续写，所以会话不切走；
      // 返工/重试下一次 prepare 会再切进来。区分靠任务状态。
      const task = this.store.getTeamTask(row.task_id);
      if (task?.status !== "waiting") await restore();
      const changed = this.changedFiles(row);
      const latest = this.update(row.id, { changed_files_json: JSON.stringify(changed), updated_at: this.now() });
      return { isolation: this.view(latest), restored: true, merged: false, awaitingMerge: false };
    }
    await restore();

    // await 之后重读状态，避免并发/重复 finalize 二次合并或覆盖检查点。
    const afterRestore = this.latestRow(row.id);
    if (afterRestore.status !== "active" && afterRestore.status !== "prepared") {
      return { isolation: this.view(afterRestore), restored: false, merged: afterRestore.status === "merged", awaitingMerge: false };
    }

    if (input.outcome !== "succeeded") {
      const latest = this.update(row.id, { status: "discarded", updated_at: this.now() });
      this.emit(teamId, "isolation.updated", { task_id: row.task_id, isolation: this.view(latest) });
      return { isolation: this.view(latest), restored: true, merged: false, awaitingMerge: false };
    }

    const changed = this.changedFiles(afterRestore);
    this.store.updateTaskIsolation(row.id, { changed_files_json: JSON.stringify(changed), updated_at: this.now() });
    const fresh = this.latestRow(row.id);

    if (fresh.mode === "snapshot") {
      // 只读单做完快照就收掉；主工作区从头到尾没被碰过。
      this.cleanupDir(fresh);
      const latest = this.update(row.id, { status: "discarded", updated_at: this.now() });
      this.emit(teamId, "isolation.updated", { task_id: row.task_id, isolation: this.view(latest) });
      return { isolation: this.view(latest), restored: true, merged: true, awaitingMerge: false };
    }
    if (fresh.mode === "none" || fresh.mode === "shared" || fresh.mode === "write-lock" || changed.length === 0) {
      const latest = this.update(row.id, { status: "merged", updated_at: this.now() });
      this.emit(teamId, "isolation.merged", { task_id: row.task_id, isolation: this.view(latest), nothing_to_merge: changed.length === 0 });
      return { isolation: this.view(latest), restored: true, merged: true, awaitingMerge: false };
    }

    // 范围防线（worker 的门已经判过，直接调用也别想绕）。
    const scope = fresh.effective_scope_json ? (jsonArray(fresh.effective_scope_json) as string[]) : null;
    const out = outOfScope(scope, changed);
    if (out.length > 0) {
      const latest = this.update(row.id, {
        status: "conflict",
        conflict_files_json: JSON.stringify(out),
        conflict_detail_json: JSON.stringify(this.conflictDetail(fresh, out)),
        merge_error: `变更越界，整单没合并：${out.join("、")}`,
        updated_at: this.now(),
      });
      this.emit(teamId, "isolation.conflict", { task_id: row.task_id, isolation: this.view(latest), conflict_files: out });
      return { isolation: this.view(latest), restored: true, merged: false, awaitingMerge: false };
    }

    const wantMerge = input.mergeApproved === true || this.policy(teamId).autoMerge;
    if (fresh.mode === "worktree") {
      const committed = this.commitWorktree(fresh, changed, input.taskTitle ?? null);
      if (!committed.ok) {
        return { isolation: this.view(this.markConflict(row, changed, committed.error, committed.commitSha)), restored: true, merged: false, awaitingMerge: false };
      }
      const commitSha = committed.commitSha;
      if (!wantMerge) {
        const latest = this.update(row.id, { commit_sha: commitSha, updated_at: this.now() });
        this.emit(teamId, "isolation.updated", { task_id: row.task_id, isolation: this.view(latest), awaiting_merge: true });
        return { isolation: this.view(latest), restored: true, merged: false, awaitingMerge: true };
      }
      const merged = this.mergeWorktree(this.latestRow(row.id), changed);
      if (!merged.ok) return { isolation: this.view(this.markConflict(row, merged.conflictFiles, merged.mergeError, commitSha)), restored: true, merged: false, awaitingMerge: false };
      const latest = this.update(row.id, { status: "merged", commit_sha: commitSha, merge_commit_sha: merged.mergeCommitSha, updated_at: this.now() });
      this.emit(teamId, "isolation.merged", { task_id: row.task_id, isolation: this.view(latest) });
      return { isolation: this.view(latest), restored: true, merged: true, awaitingMerge: false };
    }

    // copy
    const plan = this.planCopy(fresh);
    if (plan.conflicts.length > 0) {
      return { isolation: this.view(this.markConflict(row, plan.conflicts, "主工作区在任务期间被改过同一批文件，双方版本都在冲突记录里", null)), restored: true, merged: false, awaitingMerge: false };
    }
    if (!wantMerge) {
      const latest = this.update(row.id, { updated_at: this.now() });
      this.emit(teamId, "isolation.updated", { task_id: row.task_id, isolation: this.view(latest), awaiting_merge: true });
      return { isolation: this.view(latest), restored: true, merged: false, awaitingMerge: true };
    }
    this.applyCopy(fresh, plan);
    const latest = this.update(row.id, { status: "merged", updated_at: this.now() });
    this.emit(teamId, "isolation.merged", { task_id: row.task_id, isolation: this.view(latest) });
    return { isolation: this.view(latest), restored: true, merged: true, awaitingMerge: false };
    } finally {
      this.finalizing.delete(input.isolationId);
    }
  }

  private markConflict(row: TaskIsolationRow, files: string[], message: string, commitSha: string | null): TaskIsolationRow {
    const fresh = this.latestRow(row.id);
    const latest = this.update(row.id, {
      status: "conflict",
      ...(commitSha !== null ? { commit_sha: commitSha } : {}),
      conflict_files_json: JSON.stringify(files),
      conflict_detail_json: JSON.stringify(this.conflictDetail(fresh, files)),
      merge_error: message,
      updated_at: this.now(),
    });
    this.emit(row.team_id, "isolation.conflict", { task_id: row.task_id, isolation: this.view(latest), conflict_files: files });
    return latest;
  }

  /**
   * 只提交数得出来的变更文件。以前 git add -A：带进来的脏文件、
   * 范围外的东西、工具生成的垃圾全进提交。成员自己提交过的
   * HEAD 已经在分支上，这里只补没提交的那部分。
   */
  private commitWorktree(
    row: TaskIsolationRow,
    changed: string[],
    taskTitle: string | null,
  ): { ok: true; commitSha: string | null } | { ok: false; commitSha: string | null; error: string } {
    const dir = row.isolated_workspace;
    if (dir === null || !existsSync(dir)) return { ok: true, commitSha: row.commit_sha ?? null };
    const dirtyPaths = new Set(this.dirtyFiles(dir).map((d) => d.path));
    const toStage = changed.filter((rel) => dirtyPaths.has(rel));
    if (toStage.length > 0) {
      const added = this.runGit(["add", "--", ...toStage], dir);
      if (added.code !== 0) {
        return { ok: false, commitSha: row.commit_sha ?? null, error: `worktree git add 失败：${clip(added.stderr || added.stdout, 500)}` };
      }
      const staged = this.runGit(["diff", "--cached", "--name-only"], dir);
      if (staged.stdout.trim() !== "") {
        const title = clip(taskTitle ?? "task", 60);
        const committed = this.runGit(
          ["-c", "user.name=NexusCore", "-c", "user.email=nexuscore@local", "commit", "-m", `nexuscore: ${title}`],
          dir,
        );
        if (committed.code !== 0) {
          return { ok: false, commitSha: row.commit_sha ?? null, error: `worktree git commit 失败：${clip(committed.stderr || committed.stdout, 500)}` };
        }
      }
    }
    const head = this.gitHead(dir);
    return { ok: true, commitSha: head !== null && head !== row.base_ref ? head : (row.commit_sha ?? null) };
  }

  /**
   * 合并前先查主工作区脏状态：用户未提交的文件和成员变更撞上，
   * 直接报冲突带双方版本，绝不让 git merge 去碰用户的脏文件
   * （B6-3 以前 merge 失败冲突清单还是空的）。没撞上才建检查点
   * 真合并，冲突就收集文件并 abort，主工作区不留半合并。
   */
  private mergeWorktree(
    row: TaskIsolationRow,
    changed: string[],
  ): { ok: true; mergeCommitSha: string | null } | { ok: false; conflictFiles: string[]; mergeError: string } {
    const main = row.main_workspace;
    if (row.branch === null) return { ok: false, conflictFiles: changed, mergeError: "隔离记录缺少分支" };
    const dirtyNow = new Set(this.dirtyFiles(main).map((d) => d.path));
    const collision = changed.filter((rel) => dirtyNow.has(rel));
    if (collision.length > 0) {
      return {
        ok: false,
        conflictFiles: collision,
        mergeError: `主工作区这些文件有你未提交的修改，成员也改了同一批：${collision.join("、")}。先提交或收起你的修改，再批准合并；成员版本在分支 ${row.branch} 上，没丢。`,
      };
    }
    const before = this.gitHead(main);
    const checkpoint = this.writeCheckpoint(row, changed);
    const merged = this.runGit(
      ["-c", "user.name=NexusCore", "-c", "user.email=nexuscore@local",
        "merge", "--no-ff", "-m", `nexuscore: merge ${row.branch}`, row.branch],
      main,
    );
    if (merged.code === 0) {
      const after = this.gitHead(main);
      if (changed.length > 0 && after === before) {
        return {
          ok: false,
          conflictFiles: changed,
          mergeError: `git merge 未产生新提交（主工作区 HEAD 未变化），改动可能仍留在 worktree 分支 ${row.branch} 上`,
        };
      }
      this.sealCheckpoint(row, checkpoint);
      return { ok: true, mergeCommitSha: after !== before ? after : null };
    }
    const conflicts = this.runGit(["diff", "--name-only", "--diff-filter=U"], main);
    let conflictFiles = conflicts.code === 0
      ? conflicts.stdout.split("\n").map((v) => v.trim()).filter(Boolean)
      : [];
    this.runGit(["merge", "--abort"], main);
    if (conflictFiles.length === 0) conflictFiles = changed;
    return {
      ok: false,
      conflictFiles,
      mergeError: `合并冲突（主工作区已还原，没留半合并）：${clip(merged.stderr || merged.stdout, 500)}`,
    };
  }

  /**
   * copy 比对。主工作区那边：改过、或者任务期间被用户删了而成员
   * 又改了副本（B6-1），都算冲突——以前删了的文件会被静默复活。
   */
  private planCopy(row: TaskIsolationRow): { changed: string[]; deleted: string[]; conflicts: string[] } {
    const dir = row.isolated_workspace;
    const main = row.main_workspace;
    if (dir === null || !existsSync(dir)) return { changed: [], deleted: [], conflicts: [] };
    const base = (parseJson(row.base_manifest_json) ?? {}) as Record<string, string | null>;
    const current = this.manifestOf(dir);
    const changed: string[] = [];
    const deleted: string[] = [];
    const conflicts: string[] = [];
    const mainDiverged = (rel: string): boolean => {
      const abs = this.resolveInside(main, rel);
      if (abs === null) return true;
      if (!(rel in base)) return existsSync(abs); // 成员新建的，主工作区也冒出来一个
      if (!existsSync(abs)) return true; // 用户删了
      return this.hashFile(abs) !== base[rel];
    };
    for (const [rel, hash] of Object.entries(current)) {
      if (base[rel] === hash && rel in base) continue;
      changed.push(rel);
      if (mainDiverged(rel)) conflicts.push(rel);
    }
    for (const rel of Object.keys(base)) {
      if (rel in current) continue;
      deleted.push(rel);
      // 成员删了、用户也删了不算冲突；用户改过才算。
      const abs = join(main, rel);
      if (existsSync(abs) && this.hashFile(abs) !== base[rel]) conflicts.push(rel);
    }
    return { changed: changed.sort(), deleted: deleted.sort(), conflicts: [...new Set(conflicts)].sort() };
  }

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
      if (target !== null) rmSync(target, { force: true });
    }
    this.sealCheckpoint(row, checkpoint);
  }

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
        } catch { before = null; }
      }
      files.push({ rel, existed_before: exists && before !== null, sha256_before: before, existed_after: false, sha256_after: null });
    }
    const checkpoint: Checkpoint = { isolation_id: row.id, created_at: this.now(), files };
    writeFileSync(join(dir, "checkpoint.json"), JSON.stringify(checkpoint, null, 2), "utf8");
    return checkpoint;
  }

  private sealCheckpoint(row: TaskIsolationRow, checkpoint: Checkpoint): void {
    for (const file of checkpoint.files) {
      const abs = this.resolveInside(row.main_workspace, file.rel);
      file.existed_after = abs !== null && existsSync(abs);
      file.sha256_after = file.existed_after && abs !== null ? this.hashFile(abs) : null;
    }
    const dir = this.checkpointDir(row.team_id, row.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "checkpoint.json"), JSON.stringify(checkpoint, null, 2), "utf8");
  }

  /**
   * 启动恢复。还活着的隔离区大多是故意的（等回复、返工、等合并），
   * 不再一律丢弃——只收那种任务已经终态、隔离区还挂着的残留。
   */
  async recoverAll(): Promise<void> {
    for (const team of this.store.listTeams()) {
      const rows = [
        ...this.store.listTeamIsolations(team.id, { status: "active" }),
        ...this.store.listTeamIsolations(team.id, { status: "prepared" }),
      ];
      for (const row of rows) {
        const task = this.store.getTeamTask(row.task_id);
        if (task !== undefined && !["succeeded", "cancelled"].includes(task.status)) continue;
        if (task?.status === "succeeded") {
          try { await this.finalize({ isolationId: row.id, outcome: "succeeded" }); continue; } catch { /* 落到丢弃 */ }
        }
        const member = this.store.getTeamMember(row.member_id);
        if (member !== undefined && row.isolated_workspace !== null) {
          try { await this.runtime.patchSession(member.session_id, { workspace_path: row.main_workspace || null }); } catch { /* 尽力 */ }
        }
        const latest = this.update(row.id, { status: "discarded", updated_at: this.now() });
        this.emit(team.id, "isolation.updated", { task_id: row.task_id, isolation: this.view(latest) });
      }
    }
  }

  // ───────────────────────── 手动合并 / 回滚 / diff ─────────────────────────

  /**
   * 用户批准合并（主人面或审批收件箱）。合并真进了主工作区，
   * 任务才从 review 变 succeeded 并解锁下游——B7-3 的另一半，
   * 以前手动合并只改隔离行，任务和下游谁都不动。
   */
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
      if (row === undefined) throw new HttpError(ERROR_CODES.ISOLATION_INVALID_STATE, loc("隔离记录不存在或不属于该任务", "That isolation record doesn't exist or doesn't belong to this task"));
    } else {
      row = [...rows].reverse().find((r) => r.status === "active" || r.status === "conflict" || r.status === "prepared");
      if (row === undefined) throw new HttpError(ERROR_CODES.ISOLATION_INVALID_STATE, loc("没有可合并的隔离记录", "There's no isolation record to merge"));
    }
    if (row.status === "merged") throw new HttpError(ERROR_CODES.ISOLATION_INVALID_STATE, loc("已合并", "Already merged"), loc("无需重复合并", "No need to merge again"));
    if (row.status !== "active" && row.status !== "prepared" && row.status !== "conflict") {
      throw new HttpError(ERROR_CODES.ISOLATION_INVALID_STATE, loc(`隔离状态不可合并: ${row.status}`, `Isolation in this state can't merge: ${row.status}`));
    }
    // 冲突单允许重试合并：用户把主工作区收拾好了，再点一次就该真试，
    // 不是永远回一句「存在冲突」。
    if (row.status === "conflict") {
      row = this.update(row.id, { status: "active", conflict_files_json: "[]", merge_error: null, updated_at: this.now() });
    }
    const task = this.requireTask(teamId, taskId);
    // B7：手动合并不是验收门的后门。正在跑的、没验过的、验失败的
    // 都不能靠点一次合并变成成功；只有程序判过通过、卡在等合并
    // 或冲突的任务能在这里重试。
    const gate = task.gate_json ? (JSON.parse(task.gate_json) as { verdict?: string }) : null;
    if (gate?.verdict !== "passed") {
      throw new HttpError(ERROR_CODES.TEAM_ACCEPTANCE_PENDING,
        loc("这单还没通过程序验收，不能手动合并", "This task hasn't passed program acceptance yet, so it can't be merged by hand"),
        loc("等成员交活后程序真跑验收；验失败的先裁决返工，别绕过门", "Wait for the member to hand in the work and the program to really run acceptance. Failed work gets sent back for rework first — don't go around the gate"));
    }
    const done = await this.finalize({
      isolationId: row.id, outcome: "succeeded", taskTitle: task.title, mergeApproved: true,
    });
    if (done.isolation.status === "conflict") {
      throw new HttpError(ERROR_CODES.ISOLATION_CONFLICT, done.isolation.merge_error ?? loc("隔离存在冲突", "The isolation has conflicts"),
        loc("冲突记录里有双方版本；收拾好主工作区再合并一次，或裁决让成员返工", "The conflict record holds both versions. Tidy the main workspace and merge again, or send it back to the member for rework"),
        { conflict_files: done.isolation.conflict_files, conflict_detail: done.isolation.conflict_detail });
    }
    let latestTask = this.requireTask(teamId, taskId);
    if (done.merged && this.service !== null && ["review", "waiting"].includes(latestTask.status)) {
      const moved = this.service.transitionTask(teamId, taskId, "succeeded", {
        ended_at: this.now(), status_reason: null, gate_pending: 0,
      });
      if (moved !== null) {
        latestTask = moved;
        this.service.notifyTaskDone(teamId, moved);
      }
    }
    return { isolation: done.isolation, task: taskView(latestTask) };
  }

  /**
   * 回滚。git 合并走 revert 合并提交（历史不改写，工作区回干净），
   * 副本走检查点。任务状态同步回 review 并通知 lead——以前文件
   * 退回去了任务还写着 succeeded，仓库是「已合并但反向脏」。
   */
  async rollbackIsolation(
    teamId: string,
    taskId: string,
    body: { isolation_id?: string | undefined },
  ): Promise<{ isolation: TaskIsolation; rolled_back_files: string[]; task: TeamTask }> {
    this.requireTeam(teamId);
    this.requireTask(teamId, taskId);
    const rows = this.store.listTaskIsolations(taskId);
    const row = body.isolation_id !== undefined
      ? rows.find((r) => r.id === body.isolation_id)
      : [...rows].reverse().find((r) => r.status === "merged");
    if (row === undefined) throw new HttpError(ERROR_CODES.ISOLATION_INVALID_STATE, loc("没有可回滚的已合并隔离", "There's no merged isolation to roll back"));
    if (row.status !== "merged") throw new HttpError(ERROR_CODES.ISOLATION_INVALID_STATE, loc(`隔离状态不可回滚: ${row.status}`, `Isolation in this state can't roll back: ${row.status}`));
    const main = row.main_workspace;
    const changed = (jsonArray(row.changed_files_json) ?? []) as string[];
    let rolledBack: string[] = [];

    if (row.merge_commit_sha && main !== "" && this.isGitRepo(main)) {
      const dirtyNow = new Set(this.dirtyFiles(main).map((d) => d.path));
      const collision = changed.filter((rel) => dirtyNow.has(rel));
      if (collision.length > 0) {
        throw new HttpError(ERROR_CODES.ISOLATION_CONFLICT,
          loc("主工作区这些文件有未提交修改，回滚会碰到它们", "These files in the main workspace have uncommitted changes, and a rollback would touch them"), loc("先提交或收起你的修改再回滚", "Commit or stash your changes, then roll back"),
          { conflict_files: collision });
      }
      const reverted = this.runGit(
        ["-c", "user.name=NexusCore", "-c", "user.email=nexuscore@local",
          "revert", "--no-edit", "-m", "1", row.merge_commit_sha],
        main,
      );
      if (reverted.code !== 0) {
        const conflicts = this.runGit(["diff", "--name-only", "--diff-filter=U"], main);
        this.runGit(["revert", "--abort"], main);
        throw new HttpError(ERROR_CODES.ISOLATION_CONFLICT,
          loc(`回滚冲突（后面的提交改过同一处，主工作区已还原）：${clip(reverted.stderr || reverted.stdout, 400)}`, `Rollback conflict (later commits changed the same place; the main workspace was restored): ${clip(reverted.stderr || reverted.stdout, 400)}`),
          loc("手动 revert 那个合并提交，或先处理后面的改动", "Revert that merge commit by hand, or deal with the later changes first"),
          { conflict_files: conflicts.stdout.split("\n").map((v) => v.trim()).filter(Boolean) });
      }
      rolledBack = changed;
    } else {
      const dir = this.checkpointDir(teamId, row.id);
      const manifestPath = join(dir, "checkpoint.json");
      if (!existsSync(manifestPath)) {
        throw new HttpError(ERROR_CODES.ISOLATION_INVALID_STATE,
          changed.length === 0 ? loc("这单没有合并任何文件，没什么可回滚", "This task didn't merge any files, so there's nothing to roll back") : loc("缺少检查点，无法回滚", "The checkpoint is missing, so there's no rollback"));
      }
      const checkpoint = parseJson(readFileSync(manifestPath, "utf8")) as Checkpoint | null;
      if (checkpoint === null || !Array.isArray(checkpoint.files)) {
        throw new HttpError(ERROR_CODES.ISOLATION_INVALID_STATE, loc("检查点损坏，无法回滚", "The checkpoint is damaged, so there's no rollback"));
      }
      const conflictFiles: string[] = [];
      const targets: Array<{ file: CheckpointFile; abs: string }> = [];
      for (const file of checkpoint.files) {
        const abs = this.resolveInside(main, file.rel);
        if (abs === null) { conflictFiles.push(file.rel); continue; }
        const exists = existsSync(abs);
        if (exists !== file.existed_after || (exists ? this.hashFile(abs) : null) !== file.sha256_after) {
          conflictFiles.push(file.rel);
        }
        targets.push({ file, abs });
      }
      if (conflictFiles.length > 0) {
        throw new HttpError(ERROR_CODES.ISOLATION_CONFLICT, loc("主工作区在合并后已被修改，无法安全回滚", "The main workspace changed after the merge, so a rollback wouldn't be safe"),
          loc("请先手动处理这些文件", "Handle these files by hand first"), { conflict_files: conflictFiles });
      }
      for (const { file, abs } of targets) {
        if (file.existed_before) {
          const saved = join(dir, "files", file.rel);
          if (!existsSync(saved)) throw new HttpError(ERROR_CODES.ISOLATION_INVALID_STATE, loc(`检查点缺少文件内容: ${file.rel}`, `The checkpoint is missing file contents: ${file.rel}`));
          mkdirSync(dirname(abs), { recursive: true });
          copyFileSync(saved, abs);
        } else {
          rmSync(abs, { force: true });
        }
        rolledBack.push(file.rel);
      }
    }

    const latest = this.update(row.id, { status: "rolled_back", updated_at: this.now() });
    this.emit(teamId, "isolation.rolled_back", { task_id: taskId, isolation: this.view(latest), rolled_back_files: rolledBack });
    let task = this.requireTask(teamId, taskId);
    if (this.service !== null && task.status === "succeeded") {
      const moved = this.service.transitionTask(teamId, taskId, "review", {
        ended_at: null,
        status_reason: `合并已回滚（${rolledBack.join("、")}）。下游如果已经开工，它脚下的基线变了，先看一眼再裁决。`,
      });
      if (moved !== null) {
        task = moved;
        this.service.notifyLead(teamId,
          `任务「${task.title}」的合并被用户回滚了，任务回 review。已经解锁的下游要重新看基线。`,
          `system:rollback-${row.id}`);
      }
    }
    return { isolation: this.view(latest), rolled_back_files: rolledBack, task: taskView(task) };
  }

  /**
   * diff 查看器的数据：没有它用户审查成员改动只能跳去外部 Git
   * 工具，工作流断在最后一步。git 给真 diff（基线到分支/工作区），
   * 副本给逐文件前后文本，冲突把双方版本一起带上。
   */
  diffOf(teamId: string, taskId: string, isolationId?: string): Record<string, unknown> {
    this.requireTeam(teamId);
    this.requireTask(teamId, taskId);
    const rows = this.store.listTaskIsolations(taskId);
    const row = isolationId ? rows.find((r) => r.id === isolationId) : rows[rows.length - 1];
    if (row === undefined) return { isolation: null, changed_files: [], diff: "", files: [] };
    const changed = row.status === "active" || row.status === "conflict"
      ? this.changedFiles(row)
      : ((jsonArray(row.changed_files_json) ?? []) as string[]);
    let diff = "";
    const files: Array<Record<string, unknown>> = [];
    if (row.base_ref && row.main_workspace !== "" && this.isGitRepo(row.main_workspace) && row.mode !== "copy") {
      const dir = row.isolated_workspace !== null && existsSync(row.isolated_workspace) ? row.isolated_workspace : row.main_workspace;
      const target = dir === row.main_workspace && row.branch ? row.branch : null;
      const res = target
        ? this.runGit(["diff", `${row.base_ref}...${target}`], row.main_workspace)
        : this.runGit(["diff", row.base_ref, "--", ...changed], dir);
      diff = res.code === 0 ? res.stdout.slice(0, 200_000) : "";
      if (dir !== row.main_workspace) {
        // 未跟踪的新文件 git diff 不给，逐个补成新增内容。
        const untracked = this.dirtyFiles(dir).filter((d) => d.status === "??" && changed.includes(d.path));
        for (const item of untracked) {
          const side = this.excerpt(join(dir, item.path));
          if (side.excerpt !== null) {
            diff += `\n--- /dev/null\n+++ b/${item.path}（新文件）\n${side.excerpt.split("\n").map((l) => `+${l}`).join("\n")}\n`;
          }
        }
      }
    }
    for (const rel of changed.slice(0, 100)) {
      files.push({
        path: rel,
        main: this.excerpt(row.main_workspace ? this.resolveInside(row.main_workspace, rel) : null),
        isolated: this.excerpt(row.isolated_workspace ? this.resolveInside(row.isolated_workspace, rel) : null),
      });
    }
    return {
      isolation: this.view(row),
      changed_files: changed,
      diff,
      files,
      conflict_detail: jsonArray(row.conflict_detail_json) ?? [],
    };
  }

  acceptanceRuns(teamId: string, taskId: string): Array<Record<string, unknown>> {
    this.requireTeam(teamId); this.requireTask(teamId, taskId);
    return listAcceptanceRuns(this.store, taskId);
  }
  handoffs(teamId: string, taskId: string) {
    this.requireTeam(teamId); this.requireTask(teamId, taskId);
    return listHandoffs(this.store, taskId);
  }
  patchHandoffById(teamId: string, taskId: string, handoffId: string, patch: Record<string, unknown>) {
    this.requireTeam(teamId); this.requireTask(teamId, taskId);
    const current = getHandoff(this.store, handoffId);
    if (current === null || current.task?.id !== taskId) {
      throw new HttpError(ERROR_CODES.TEAM_TASK_NOT_FOUND, loc(`找不到交接包 ${handoffId}`, `Handoff package not found: ${handoffId}`));
    }
    return patchHandoff(this.store, handoffId, patch as never, this.now);
  }
}

export function relativeToMain(main: string, abs: string): string {
  return relative(main, abs).split(sep).join("/");
}
