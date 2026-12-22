/**
 * D5 项目注册表（第七阶段线一）。
 *
 * 以前同一个项目在会话、团队、使命、记忆里是四份互不相认的路径
 * 字符串，记忆那边还自己养了一套 project_id。这里把项目做成一等
 * 对象，并且直接认记忆作用域绑定器已经发出去的那个 id——不另发一
 * 套再指望谁来对账。绑定器不在场时（裸建 runtime 的单测）才自己
 * 发 id，记忆作用域留 null，等下次有绑定器时补。
 *
 * 创建时就校验目录：不存在、不是目录当场拒，别等适配器启动才炸。
 * 非 Git 目录能建项目，但如实标 is_git=false，隔离只能 copy/write-lock，
 * 绝不替用户 git init。
 */
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { ERROR_CODES, loc } from "@nexuscore/contracts";
import type { Store } from "../db.js";
import { HttpError } from "../errors.js";
import { localized } from "../locale.js";

export interface MemoryProjectRef { project_id: string; scope_id: string }
export type MemoryProjectFn = (workspacePath: string) => MemoryProjectRef | null;

export interface ProjectRow {
  id: string; name: string; path: string; git_remote: string | null; is_git: number;
  default_instance_id: string | null; default_harness: string | null; memory_scope_id: string | null;
  acceptance_commands_json: string; last_opened_at: string | null; archived_at: string | null;
  created_at: string; updated_at: string;
}

export function git(path: string, args: string[], timeoutMs = 10_000): { ok: boolean; out: string } {
  const r = spawnSync("git", ["-C", path, ...args], { encoding: "utf8", timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
  return { ok: r.status === 0, out: (r.stdout ?? "").trimEnd() /* trim 会吃掉 porcelain 行首空格，路径就少一位 */ };
}

export interface GitStatus {
  is_git: boolean; branch: string | null; head: string | null; remote: string | null;
  dirty: { path: string; status: string; sha256: string | null }[];
  /** 给人看的降级说明。Git 项目为 null。 */
  note: string | null;
}

/** 现查 Git 状态。脏文件带内容哈希，运行后才能判「用户的脏文件没被动过」。 */
export function gitStatus(path: string, withHashes = true): GitStatus {
  const inside = git(path, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.out !== "true") {
    return {
      is_git: false, branch: null, head: null, remote: null, dirty: [],
      note: localized(loc(
        "不是 Git 仓库：隔离只能用 copy 或 write-lock，没有分支、提交和 diff 基线。NexusCore 不会替你 git init",
        "Not a Git repository: isolation can only copy or write-lock, and there's no branch, commit, or diff baseline. NexusCore won't git init for you",
      )),
    };
  }
  const branch = git(path, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const head = git(path, ["rev-parse", "HEAD"]);
  const remote = git(path, ["remote", "get-url", "origin"]);
  const st = git(path, ["-c", "core.quotePath=false", "status", "--porcelain=v1", "-uall", "-z"]);
  const dirty: GitStatus["dirty"] = [];
  if (st.ok && st.out) {
    const entries = st.out.split("\0");
    for (let i = 0; i < entries.length && dirty.length < 2000; i += 1) {
      const entry = entries[i]!;
      if (entry.length < 4) continue;
      const status = entry.slice(0, 2);
      const rel = entry.slice(3);
      // -z 下重命名/复制后紧跟一条旧路径，跳过它，保留新路径。
      if (status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") {
        i += 1;
      }
      let sha: string | null = null;
      if (withHashes) {
        try {
          const full = join(path, rel);
          if (statSync(full).isFile()) sha = createHash("sha256").update(readFileSync(full)).digest("hex");
        } catch { /* 删掉的文件没有哈希，如实 null */ }
      }
      dirty.push({ path: rel, status, sha256: sha });
    }
  }
  return {
    is_git: true,
    branch: branch.ok ? branch.out : null,
    head: head.ok ? head.out : null,
    remote: remote.ok ? remote.out : null,
    dirty, note: null,
  };
}

/** 规范化路径：绝对化 + realpath（软链的两个写法是同一个项目）。 */
export function canonicalPath(raw: string): string {
  const abs = isAbsolute(raw) ? raw : resolve(raw);
  try { return realpathSync(abs); } catch { return resolve(abs); }
}

export function assertDirectory(path: string): void {
  let st;
  try { st = statSync(path); } catch {
    throw new HttpError(
      ERROR_CODES.VALIDATION_INVALID_REQUEST,
      loc(`目录不存在：${path}`, `That directory doesn't exist: ${path}`),
      loc("选一个真实存在的文件夹；NexusCore 不会替你凭空建项目目录", "Pick a folder that really exists; NexusCore won't invent a project directory"),
    );
  }
  if (!st.isDirectory()) {
    throw new HttpError(
      ERROR_CODES.VALIDATION_INVALID_REQUEST,
      loc(`这不是目录：${path}`, `That's not a directory: ${path}`),
      loc("项目要指着文件夹，不是单个文件", "A project points at a folder, not a single file"),
    );
  }
}

export function projectView(store: Store, row: ProjectRow, fresh = false): Record<string, unknown> {
  const counts = store.db.prepare(
    `SELECT (SELECT COUNT(*) FROM sessions WHERE project_id = ?) AS sessions,
            (SELECT COUNT(*) FROM teams WHERE project_id = ?) AS teams,
            (SELECT COUNT(*) FROM missions WHERE project_id = ?) AS missions,
            (SELECT COUNT(*) FROM work_artifacts WHERE project_id = ?) AS artifacts`,
  ).get(row.id, row.id, row.id, row.id) as unknown as Record<string, number>;
  const status = fresh && existsSync(row.path) ? gitStatus(row.path, false) : null;
  return {
    id: row.id, name: row.name, path: row.path,
    is_git: status ? status.is_git : row.is_git === 1,
    git_remote: status ? status.remote : row.git_remote,
    ...(status ? { branch: status.branch, head: status.head, dirty_count: status.dirty.length, git_note: status.note } : {}),
    exists: existsSync(row.path),
    default_instance_id: row.default_instance_id, default_harness: row.default_harness,
    memory_scope_id: row.memory_scope_id,
    acceptance_commands: JSON.parse(row.acceptance_commands_json || "[]") as unknown,
    counts, last_opened_at: row.last_opened_at, archived_at: row.archived_at,
    created_at: row.created_at, updated_at: row.updated_at,
  };
}

export function getProjectRow(store: Store, id: string): ProjectRow {
  const row = store.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as ProjectRow | undefined;
  if (!row) {
    throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST,
      loc("项目不存在", "That project doesn't exist"),
      loc("先看项目列表，或用目录新建一个", "Check the project list first, or create one from a folder"),
      { project_id: id, not_found: true });
  }
  return row;
}

/**
 * 按路径拿到项目，没有就建。记忆绑定器在场时认它发的 id 和作用域。
 * 目录不存在返回 null（旧数据归组和内部路径用，不许因为一个早删了的
 * 目录让建会话/启动失败）；显式创建走 createProject，那边会当场拒。
 */
export function ensureProject(store: Store, rawPath: string, memoryProject?: MemoryProjectFn | null): ProjectRow | null {
  const path = canonicalPath(rawPath);
  const existing = store.db.prepare("SELECT * FROM projects WHERE path = ?").get(path) as ProjectRow | undefined;
  if (existing) {
    if (existing.memory_scope_id === null && memoryProject) {
      const ref = memoryProject(path);
      if (ref) {
        store.db.prepare("UPDATE projects SET memory_scope_id = ? WHERE id = ?").run(ref.scope_id, existing.id);
        existing.memory_scope_id = ref.scope_id;
      }
    }
    return existing;
  }
  if (!existsSync(path) || !statSync(path).isDirectory()) return null;
  const ref = memoryProject ? memoryProject(path) : null;
  // 绑定器的 id 可能已经被别的路径占了（worktree 认亲到同一仓库）。
  // 那正是「同一个项目」的意思：直接认那一行，不再建第二个。
  if (ref) {
    const kin = store.db.prepare("SELECT * FROM projects WHERE id = ?").get(ref.project_id) as ProjectRow | undefined;
    if (kin) return kin;
  }
  const st = gitStatus(path, false);
  const now = new Date().toISOString();
  const row: ProjectRow = {
    id: ref?.project_id ?? randomUUID(),
    name: basename(path) || path, path,
    git_remote: st.remote, is_git: st.is_git ? 1 : 0,
    default_instance_id: null, default_harness: null,
    memory_scope_id: ref?.scope_id ?? null,
    acceptance_commands_json: "[]", last_opened_at: now, archived_at: null,
    created_at: now, updated_at: now,
  };
  store.db.prepare(
    `INSERT INTO projects (id,name,path,git_remote,is_git,default_instance_id,default_harness,memory_scope_id,acceptance_commands_json,last_opened_at,archived_at,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(row.id, row.name, row.path, row.git_remote, row.is_git, null, null, row.memory_scope_id, "[]", now, null, now, now);
  return row;
}

/**
 * 旧数据归组：会话/团队/使命里还没 project_id 但有真实目录的，
 * 按路径归到同一个项目。目录已经没了的留 null，不编项目。
 * 幂等，启动时跑一次就行。
 */
export function backfillProjects(store: Store, memoryProject?: MemoryProjectFn | null): { projects: number; linked: number } {
  let linked = 0;
  const before = (store.db.prepare("SELECT COUNT(*) AS n FROM projects").get() as { n: number }).n;
  for (const table of ["sessions", "teams", "missions"] as const) {
    const rows = store.db.prepare(
      `SELECT id, workspace_path FROM ${table} WHERE project_id IS NULL AND workspace_path IS NOT NULL AND workspace_path != ''`,
    ).all() as unknown as { id: string; workspace_path: string }[];
    for (const row of rows) {
      const project = ensureProject(store, row.workspace_path, memoryProject);
      if (!project) continue;
      store.db.prepare(`UPDATE ${table} SET project_id = ? WHERE id = ?`).run(project.id, row.id);
      linked += 1;
    }
  }
  const after = (store.db.prepare("SELECT COUNT(*) AS n FROM projects").get() as { n: number }).n;
  return { projects: after - before, linked };
}

export function touchProject(store: Store, id: string): void {
  store.db.prepare("UPDATE projects SET last_opened_at = ? WHERE id = ?").run(new Date().toISOString(), id);
}
