/**
 * D5 运行前基线 + D7 产物一等对象（第七阶段线一）。
 *
 * 每一轮写运行开跑前记 Git 基线（分支、HEAD、脏文件清单带哈希），
 * 跑完拿现在的脏状态和基线比：新出现或内容变了的文件就是这一轮
 * 的产物，diff 存成受管文件。用户运行前就脏着、运行后哈希没变的
 * 文件不算产物——基线看得见它们，验收能证明「你的脏文件没被动」。
 *
 * 任务侧的产物从隔离记录和验收运行现算回填（隔离 diff、冲突双方
 * 版本、验收证据），不另养一份会和隔离表打架的副本。
 */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { extname, join, relative, resolve, sep } from "node:path";
import { ERROR_CODES, loc } from "@nexuscore/contracts";
import type { SessionRow, Store } from "../db.js";
import { HttpError } from "../errors.js";
import { localized } from "../locale.js";
import { git, gitStatus } from "./projects.js";

export interface ArtifactRow {
  id: string; project_id: string | null; session_id: string | null; turn_id: string | null;
  task_id: string | null; mission_id: string | null; kind: string; title: string; path: string;
  stored_rel: string | null; sha256: string | null; size_bytes: number | null; source: string; created_at: string;
}

export function captureBaseline(store: Store, session: SessionRow, turnId: string): void {
  if (!session.workspace_path || !existsSync(session.workspace_path)) return;
  const st = gitStatus(session.workspace_path);
  if (!st.is_git) return;
  store.db.prepare(
    "INSERT OR REPLACE INTO turn_baselines (turn_id,session_id,project_id,workspace_path,branch,head,dirty_json,captured_at) VALUES (?,?,?,?,?,?,?,?)",
  ).run(turnId, session.id, session.project_id ?? null, session.workspace_path, st.branch, st.head,
    JSON.stringify(st.dirty), new Date().toISOString());
}

/** 一轮跑完回填产物。失败不拖垮轮次终态，但也不编产物。 */
export function recordTurnArtifacts(store: Store, sessionId: string, turnId: string): number {
  try {
    const base = store.db.prepare("SELECT * FROM turn_baselines WHERE turn_id = ?").get(turnId) as
      { workspace_path: string; project_id: string | null; head: string | null; dirty_json: string } | undefined;
    if (!base || !existsSync(base.workspace_path)) return 0;
    const session = store.getSession(sessionId);
    const before = new Map((JSON.parse(base.dirty_json) as { path: string; sha256: string | null }[]).map((d) => [d.path, d.sha256]));
    const now = gitStatus(base.workspace_path);
    const changed = now.dirty.filter((d) => !before.has(d.path) || before.get(d.path) !== d.sha256);
    // HEAD 动了说明这一轮提交过：提交里的文件也算产物，diff 按基线..HEAD。
    let committed: string[] = [];
    if (base.head && now.head && base.head !== now.head) {
      const r = git(base.workspace_path, ["diff", "--name-only", `${base.head}..${now.head}`]);
      if (r.ok && r.out) committed = r.out.split("\n").filter(Boolean);
    }
    if (changed.length === 0 && committed.length === 0) return 0;
    const ts = new Date().toISOString();
    let n = 0;
    const seen = new Set<string>();
    for (const file of [...changed.map((c) => ({ path: c.path, sha256: c.sha256 })),
                        ...committed.map((p) => ({ path: p, sha256: null as string | null }))]) {
      if (seen.has(file.path) || file.path.startsWith(".nexuscore/")) continue;
      seen.add(file.path);
      const full = join(base.workspace_path, file.path);
      let size: number | null = null; let sha = file.sha256;
      try { if (statSync(full).isFile()) { size = statSync(full).size; sha ??= createHash("sha256").update(readFileSync(full)).digest("hex"); } } catch { /* 删了的文件 */ }
      store.db.prepare(
        "INSERT INTO work_artifacts (id,project_id,session_id,turn_id,task_id,mission_id,kind,title,path,stored_rel,sha256,size_bytes,source,created_at) VALUES (?,?,?,?,NULL,?,'file',?,?,NULL,?,?,?,?)",
      ).run(randomUUID(), base.project_id, sessionId, turnId, session?.mission_id ?? null, file.path, file.path, sha, size,
        committed.includes(file.path) ? "turn_commit" : "turn_workspace_change", ts);
      n += 1;
    }
    // diff 本体存受管文件：工作区之后再怎么变，这一轮改了什么都还查得到。
    const diffs: string[] = [];
    if (base.head && now.head && base.head !== now.head) {
      const r = git(base.workspace_path, ["diff", `${base.head}..${now.head}`]);
      if (r.ok && r.out) diffs.push(r.out);
    }
    const trackedChanged = changed.filter((c) => c.status !== "??").map((c) => c.path);
    if (trackedChanged.length > 0) {
      const wt = git(base.workspace_path, ["diff", "HEAD", "--", ...trackedChanged.slice(0, 200)]);
      if (wt.ok && wt.out) diffs.push(wt.out);
    }
    const untracked = changed.filter((c) => c.status === "??").map((c) => c.path);
    for (const p of untracked.slice(0, 50)) {
      const r = git(base.workspace_path, ["diff", "--no-index", "--", process.platform === "win32" ? "NUL" : "/dev/null", p]);
      if (r.out) diffs.push(r.out);
    }
    const diffText = diffs.join("\n").slice(0, 2 * 1024 * 1024);
    if (diffText) {
      const rel = join("artifacts", sessionId, `${turnId}.diff`);
      mkdirSync(join(store.dataDir, "artifacts", sessionId), { recursive: true });
      writeFileSync(join(store.dataDir, rel), diffText);
      store.db.prepare(
        "INSERT INTO work_artifacts (id,project_id,session_id,turn_id,task_id,mission_id,kind,title,path,stored_rel,sha256,size_bytes,source,created_at) VALUES (?,?,?,?,NULL,?,'diff',?,?,?,?,?,?,?)",
      ).run(randomUUID(), base.project_id, sessionId, turnId, session?.mission_id ?? null,
        `本轮 diff（${seen.size} 个文件）`, rel, rel,
        createHash("sha256").update(diffText).digest("hex"), Buffer.byteLength(diffText), "turn_diff", ts);
      n += 1;
    }
    return n;
  } catch {
    return 0;
  }
}

export function artifactView(store: Store, row: ArtifactRow): Record<string, unknown> {
  const project = row.project_id
    ? store.db.prepare("SELECT path,name FROM projects WHERE id = ?").get(row.project_id) as { path: string; name: string } | undefined
    : undefined;
  const absolute = row.stored_rel ? join(store.dataDir, row.stored_rel)
    : project ? join(project.path, row.path) : row.path;
  return {
    ...row, absolute_path: absolute, exists: existsSync(absolute),
    project_name: project?.name ?? null,
  };
}

export function getArtifact(store: Store, id: string): ArtifactRow {
  const row = store.db.prepare("SELECT * FROM work_artifacts WHERE id = ?").get(id) as ArtifactRow | undefined;
  if (!row) throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST,
    loc("产物不存在", "That artifact doesn't exist"), null, { artifact_id: id, not_found: true });
  return row;
}

const TEXT_EXT = new Set([".md", ".txt", ".json", ".ts", ".tsx", ".js", ".mjs", ".py", ".rs", ".go", ".java", ".c", ".h", ".cpp", ".css", ".html", ".toml", ".yaml", ".yml", ".diff", ".patch", ".log", ".csv", ".sh", ".sql"]);
const IMAGE_EXT: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml" };

/** 预览：文本给有界内容，图片给 base64，其余如实说只能导出/定位。 */
export function previewArtifact(store: Store, row: ArtifactRow): Record<string, unknown> {
  const view = artifactView(store, row);
  const absolute = view["absolute_path"] as string;
  if (!existsSync(absolute)) {
    return { artifact: view, preview: null, note: localized(loc("文件已经不在磁盘上了（可能被后面的改动删了）；产物记录和本轮 diff 还在", "The file is gone from disk (a later change may have deleted it); the artifact record and this turn's diff remain")) };
  }
  let size: number;
  try {
    const st = statSync(absolute);
    if (!st.isFile()) {
      return { artifact: view, preview: null, note: localized(loc("这不是普通文件，不做预览", "Not a regular file; skipping preview")) };
    }
    size = st.size;
  } catch {
    return { artifact: view, preview: null, note: localized(loc("文件已经不在磁盘上了（可能被后面的改动删了）；产物记录和本轮 diff 还在", "The file is gone from disk (a later change may have deleted it); the artifact record and this turn's diff remain")) };
  }
  const ext = extname(row.path).toLowerCase() || extname(absolute).toLowerCase();
  if (IMAGE_EXT[ext]) {
    if (size <= 5 * 1024 * 1024) {
      const buf = readFileSync(absolute);
      return { artifact: view, preview: { kind: "image", media_type: IMAGE_EXT[ext], base64: buf.toString("base64") } };
    }
    return { artifact: view, preview: null, note: localized(loc("图片超过 5 MB 上限，不做内联预览；可以导出或在文件管理器里定位", "Image exceeds the 5 MB inline preview limit; export it or reveal it in your file manager")) };
  }
  const READ_CAP = 800_000;
  const toRead = Math.min(size, READ_CAP + 4);
  const buf = Buffer.allocUnsafe(toRead);
  let bytesRead = 0;
  const fd = openSync(absolute, "r");
  try {
    while (bytesRead < toRead) {
      const n = readSync(fd, buf, bytesRead, toRead - bytesRead, bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
  } finally {
    closeSync(fd);
  }
  const slice = buf.subarray(0, bytesRead);
  if (row.kind === "diff" || TEXT_EXT.has(ext) || !slice.includes(0)) {
    const text = slice.toString("utf8");
    return { artifact: view, preview: { kind: ext === ".md" ? "markdown" : row.kind === "diff" ? "diff" : "text",
      text: text.slice(0, 200_000), truncated: size > bytesRead || text.length > 200_000 } };
  }
  return { artifact: view, preview: null, note: localized(loc("二进制文件不做预览；可以导出，或者在文件管理器里定位", "Binaries don't preview; export it, or reveal it in your file manager")) };
}

/**
 * 项目文件树（只读）。有界：不进 .git/node_modules，深度和条目数
 * 都有上限并明说截断——大仓库不该把界面拖死。
 */
export function projectFileTree(root: string, sub = "", depth = 3): Record<string, unknown> {
  const base = resolve(join(root, sub));
  if (base !== resolve(root) && !base.startsWith(resolve(root) + sep)) {
    throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST,
      loc("路径跑出项目目录了", "That path escapes the project directory"),
      loc("文件树只看项目里面；项目外的文件去它自己的项目里看", "The file tree only looks inside the project"));
  }
  let count = 0; let truncated = false;
  const SKIP = new Set([".git", "node_modules", "dist", "dist-test", "target", "__pycache__", ".venv"]);
  const walk = (dir: string, d: number): unknown[] => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    const out: unknown[] = [];
    for (const e of entries) {
      if (count >= 800) { truncated = true; break; }
      if (e.isDirectory() && SKIP.has(e.name)) { out.push({ name: e.name, kind: "dir", skipped: true, path: relative(root, join(dir, e.name)) }); count += 1; continue; }
      count += 1;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        out.push({ name: e.name, kind: "dir", path: relative(root, full), children: d > 0 ? walk(full, d - 1) : undefined, ...(d === 0 ? { deeper: true } : {}) });
      } else {
        let size: number | null = null;
        try { size = statSync(full).size; } catch { /* 坏软链 */ }
        out.push({ name: e.name, kind: e.isSymbolicLink() ? "symlink" : "file", path: relative(root, full), size_bytes: size });
      }
    }
    return out;
  };
  return { root, path: sub || ".", entries: walk(base, Math.min(Math.max(depth, 0), 6)), truncated,
    note: truncated ? "条目太多，截到 800 条；点子目录继续看" : null };
}
