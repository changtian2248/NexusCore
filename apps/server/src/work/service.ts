/**
 * 第七阶段线一的服务面：D5 项目、D3 草稿/队列/附件、D1 交接、
 * D2 归档/导出/搜索/生命周期、D7 产物。路由在 routes.ts，业务在
 * 这里和同目录几个文件里，CLI 和桌面调同一套。
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { ERROR_CODES, loc } from "@nexuscore/contracts";
import type { Store } from "../db.js";
import { HttpError } from "../errors.js";
import { localized } from "../locale.js";
import type { SessionRuntime } from "../runtime.js";
import { scanPromptSecrets } from "../adapters/common/secret-scan.js";
import { artifactView, getArtifact, previewArtifact, projectFileTree, type ArtifactRow } from "./artifacts.js";
import {
  assertAttachmentsSendable, attachmentCapability, attachmentView, deleteAttachmentFiles, enqueue, getAttachments,
  listQueue, queueView, reorderQueue, storeAttachment, ATTACHMENT_LIMITS, type AttachmentRow,
} from "./input.js";
import {
  assertDirectory, backfillProjects, canonicalPath, ensureProject, getProjectRow, gitStatus,
  projectView, touchProject, type MemoryProjectFn, type ProjectRow,
} from "./projects.js";
import { assistantTextOf, searchSessions, type PrivateSessionsFn } from "./search.js";
import { gateExecution } from "../security/execution-policy.js";

export interface WorkDeps {
  memoryProject?: MemoryProjectFn | null;
  privateSessionIds?: PrivateSessionsFn;
  /** 删会话走隐私服务的正门（记忆墓碑、凭据、审批都在那边）。 */
  deleteSession?: (id: string) => unknown;
  bindInstance?: (sessionId: string, instanceId: string) => unknown;
}

const now = (): string => new Date().toISOString();
const notFound = (what: string, id: string): HttpError => new HttpError(
  ERROR_CODES.VALIDATION_INVALID_REQUEST, loc(`${what}不存在`, `That ${what} doesn't exist`), null, { id, not_found: true });

export class WorkService {
  constructor(
    private readonly store: Store,
    private readonly runtime: SessionRuntime,
    private readonly deps: WorkDeps = {},
  ) {}

  /** 启动时旧数据归组。目录没了的留 null，不编项目。 */
  backfill(): { projects: number; linked: number } {
    return backfillProjects(this.store, this.deps.memoryProject ?? null);
  }

  private session(id: string) {
    const row = this.store.getSession(id);
    if (!row) throw new HttpError(ERROR_CODES.SESSION_NOT_FOUND, loc("会话不存在", "Session doesn't exist"), null);
    return row;
  }

  /* -------------------------------------------------------------- D5 项目 */

  listProjects(includeArchived = false): Record<string, unknown>[] {
    const rows = this.store.db.prepare(
      `SELECT * FROM projects ${includeArchived ? "" : "WHERE archived_at IS NULL"} ORDER BY COALESCE(last_opened_at, updated_at) DESC`,
    ).all() as unknown as ProjectRow[];
    return rows.map((r) => projectView(this.store, r));
  }

  createProject(body: { confirm?: boolean; path?: string; name?: string; default_instance_id?: string | null; default_harness?: string | null; acceptance_commands?: string[] }): Record<string, unknown> {
    if (!body.path?.trim()) {
      throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("项目要给目录", "A project needs a folder"),
        loc("用文件夹选择器选，或者给绝对路径", "Pick one with the folder chooser, or give an absolute path"));
    }
    const path = canonicalPath(body.path.trim());
    assertDirectory(path);
    gateExecution(this.store, { action: "project_register", actor: "owner", objectKind: "project", objectId: path, confirmed: body.confirm === true });
    const existing = this.store.db.prepare("SELECT * FROM projects WHERE path = ?").get(path) as ProjectRow | undefined;
    const project = existing ?? ensureProject(this.store, path, this.deps.memoryProject ?? null);
    if (!project) throw notFound("项目目录", path);
    const patch: string[] = []; const args: unknown[] = [];
    if (body.name?.trim()) { patch.push("name = ?"); args.push(body.name.trim()); }
    if (body.default_instance_id !== undefined) { patch.push("default_instance_id = ?"); args.push(body.default_instance_id); }
    if (body.default_harness !== undefined) { patch.push("default_harness = ?"); args.push(body.default_harness); }
    if (body.acceptance_commands) { patch.push("acceptance_commands_json = ?"); args.push(JSON.stringify(body.acceptance_commands.slice(0, 20))); }
    patch.push("archived_at = NULL", "last_opened_at = ?", "updated_at = ?"); args.push(now(), now());
    this.store.db.prepare(`UPDATE projects SET ${patch.join(", ")} WHERE id = ?`).run(...args as never[], project.id);
    // 这个目录下还没归组的旧会话/团队/使命顺手认回来。
    this.backfill();
    return { ...projectView(this.store, getProjectRow(this.store, project.id), true), already_existed: Boolean(existing) };
  }

  getProject(id: string): Record<string, unknown> {
    const row = getProjectRow(this.store, id);
    const sessions = this.store.db.prepare("SELECT id,title,harness,status,archived_at,updated_at,kind FROM sessions WHERE project_id = ? ORDER BY updated_at DESC LIMIT 100").all(id);
    const teams = this.store.db.prepare("SELECT id,name,status,updated_at FROM teams WHERE project_id = ? ORDER BY updated_at DESC").all(id);
    const missions = this.store.db.prepare("SELECT id,title,status,updated_at FROM missions WHERE project_id = ? ORDER BY updated_at DESC").all(id);
    const spend = this.store.db.prepare(
      `SELECT COALESCE(SUM(total_tokens),0) AS tokens, COUNT(*) AS receipts FROM usage_receipts
       WHERE session_id IN (SELECT id FROM sessions WHERE project_id = ?) AND status = 'settled'`,
    ).get(id);
    return { ...projectView(this.store, row, true), sessions, teams, missions, usage: spend,
      rules: this.projectRules(row.path) };
  }

  patchProject(id: string, body: Record<string, unknown>): Record<string, unknown> {
    getProjectRow(this.store, id);
    const allowed: Record<string, string> = {
      name: "name", default_instance_id: "default_instance_id", default_harness: "default_harness",
    };
    const sets: string[] = []; const args: unknown[] = [];
    for (const [key, col] of Object.entries(allowed)) {
      if (body[key] !== undefined) { sets.push(`${col} = ?`); args.push(body[key]); }
    }
    if (Array.isArray(body["acceptance_commands"])) {
      sets.push("acceptance_commands_json = ?"); args.push(JSON.stringify((body["acceptance_commands"] as unknown[]).slice(0, 20)));
    }
    if (body["archived"] === true) { sets.push("archived_at = ?"); args.push(now()); }
    if (body["archived"] === false) sets.push("archived_at = NULL");
    if (sets.length === 0) {
      throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("没给要改的字段", "Nothing to change"), null);
    }
    sets.push("updated_at = ?"); args.push(now());
    this.store.db.prepare(`UPDATE projects SET ${sets.join(", ")} WHERE id = ?`).run(...args as never[], id);
    return projectView(this.store, getProjectRow(this.store, id), true);
  }

  /** 取消注册，不碰磁盘上的项目。会话的路径兼容字段留着。 */
  unregisterProject(id: string): Record<string, unknown> {
    const row = getProjectRow(this.store, id);
    const counts = (projectView(this.store, row)["counts"] ?? {}) as Record<string, number>;
    this.store.transaction(() => {
      for (const t of ["sessions", "teams", "missions", "work_artifacts", "turn_baselines"]) {
        this.store.db.prepare(`UPDATE ${t} SET project_id = NULL WHERE project_id = ?`).run(id);
      }
      this.store.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
    });
    return { id, path: row.path, unregistered: true, detached: counts,
      note: localized(loc("只是取消注册：磁盘上的目录、会话和历史都没动，重新添加同一个目录会把它们认回来",
        "This only unregisters it: the folder, sessions, and history stay put, and adding the same folder again claims them back")) };
  }

  projectFiles(id: string, sub = "", depth = 3): Record<string, unknown> {
    const row = getProjectRow(this.store, id);
    touchProject(this.store, id);
    return projectFileTree(row.path, sub, depth);
  }

  projectGit(id: string): Record<string, unknown> {
    const row = getProjectRow(this.store, id);
    return { project_id: id, path: row.path, ...gitStatus(row.path) };
  }

  /** WRK-05：项目里有哪些规则文件、谁的。只看不改厂商原生文件。 */
  projectRules(path: string): Record<string, unknown>[] {
    const known: [string, string][] = [
      ["AGENTS.md", "通用（Codex 等）"], ["CLAUDE.md", "Claude Code / cc-haha"],
      [".claude/CLAUDE.md", "Claude Code / cc-haha"], ["GEMINI.md", "Antigravity"],
      [".cursorrules", "Cursor"], [".github/muse-instructions.md", "Copilot"],
      ["HERMES.md", "Hermes"], [".hermes.md", "Hermes"],
    ];
    const managed = this.store.db.prepare(
      "SELECT name, enabled FROM managed_extensions WHERE kind = 'rule' AND (workspace_path = ? OR workspace_path IS NULL)",
    ).all(path) as unknown as { name: string; enabled: number }[];
    return [
      ...known.filter(([f]) => existsSync(join(path, f))).map(([f, owner]) => ({
        file: f, owner, source: "native_file",
        bytes: statSync(join(path, f)).size,
        note: localized(loc("厂商原生文件，NexusCore 只展示不改写", "The vendor's own file; NexusCore shows it and never rewrites it")),
      })),
      ...managed.map((r) => ({ file: r.name, owner: "NexusCore 受管规则", source: "managed", enabled: r.enabled === 1 })),
    ];
  }

  /** 「在终端打开」的诚实版：服务端不替桌面拉终端，给出确切目录和命令。 */
  terminalHint(id: string): Record<string, unknown> {
    const row = getProjectRow(this.store, id);
    const win = process.platform === "win32";
    return { project_id: id, cwd: row.path,
      command: win ? `wt -d "${row.path}"` : `xdg-open "${row.path}"`,
      shell_command: win ? `cd /d "${row.path}"` : `cd "${row.path}"`,
      note: localized(loc("内嵌终端这一版不做。桌面端会用系统终端打开这个目录；CLI 把命令打给你",
        "There's no embedded terminal in this version. The desktop opens this folder in your system terminal; the CLI prints the command")) };
  }

  lastSelection(): Record<string, unknown> {
    const raw = this.store.getKv("d1.last_selection");
    const selection = raw ? JSON.parse(raw) as Record<string, unknown> : null;
    return { selection, recent_projects: this.listProjects().slice(0, 8) };
  }

  /* -------------------------------------------------------------- D3 输入 */

  capabilities(harness?: string): Record<string, unknown> {
    const ids = harness ? [harness] : ["claude-code", "cc-haha", "mcode", "dsh", "hermes", "codex", "antigravity", "mock"];
    return { limits: ATTACHMENT_LIMITS, harnesses: ids.map(attachmentCapability) };
  }

  uploadAttachment(sessionId: string, name: string, data: Buffer, confirmed = false): Record<string, unknown> {
    const session = this.session(sessionId);
    gateExecution(this.store, { action: "attachment_upload", actor: "owner", objectKind: "session", objectId: sessionId, confirmed, detail: { name, bytes: data.length } });
    const row = storeAttachment(this.store, sessionId, name, data);
    const cap = attachmentCapability(session.harness);
    return { attachment: attachmentView(row),
      ...(row.kind === "image" && cap.images === "unsupported"
        ? { warning: cap.note } : {}),
      delivery: row.kind === "text" ? "inline_text" : cap.images };
  }

  listAttachments(sessionId: string): Record<string, unknown>[] {
    this.session(sessionId);
    return (this.store.db.prepare("SELECT * FROM attachments WHERE session_id = ? ORDER BY created_at").all(sessionId) as unknown as AttachmentRow[])
      .map((r) => ({ ...attachmentView(r) }));
  }

  attachmentContent(id: string, confirmed = false): { row: AttachmentRow; data: Buffer } {
    const row = this.store.db.prepare("SELECT * FROM attachments WHERE id = ?").get(id) as AttachmentRow | undefined;
    if (!row) throw notFound("附件", id);
    gateExecution(this.store, { action: "data_export", actor: "owner", objectKind: "attachment", objectId: id, confirmed });
    return { row, data: readFileSync(join(this.store.dataDir, row.stored_rel)) };
  }

  deleteAttachment(sessionId: string, id: string): Record<string, unknown> {
    const [row] = getAttachments(this.store, sessionId, [id]);
    if (!row) throw notFound("附件", id);
    this.store.db.prepare("DELETE FROM attachments WHERE id = ?").run(id);
    this.store.db.prepare("DELETE FROM turn_attachments WHERE attachment_id = ?").run(id);
    rmSync(join(this.store.dataDir, row.stored_rel), { force: true });
    return { id, deleted: true };
  }

  getDraft(sessionId: string): Record<string, unknown> {
    this.session(sessionId);
    const row = this.store.db.prepare("SELECT * FROM session_drafts WHERE session_id = ?").get(sessionId) as
      { text: string; attachment_ids_json: string; version: number; updated_at: string } | undefined;
    return row
      ? { session_id: sessionId, text: row.text, attachment_ids: JSON.parse(row.attachment_ids_json), version: row.version, updated_at: row.updated_at }
      : { session_id: sessionId, text: "", attachment_ids: [], version: 0, updated_at: null };
  }

  /** 草稿存服务端：切换、重启、崩溃后都还在。多窗口以最后编辑为准，版本号让界面能提示。 */
  putDraft(sessionId: string, body: { text?: string; attachment_ids?: string[]; base_version?: number }): Record<string, unknown> {
    this.session(sessionId);
    const current = this.getDraft(sessionId);
    if (body.attachment_ids?.length) getAttachments(this.store, sessionId, body.attachment_ids);
    const version = Number(current["version"]) + 1;
    this.store.db.prepare(
      `INSERT INTO session_drafts (session_id,text,attachment_ids_json,version,updated_at) VALUES (?,?,?,?,?)
       ON CONFLICT(session_id) DO UPDATE SET text=excluded.text, attachment_ids_json=excluded.attachment_ids_json, version=excluded.version, updated_at=excluded.updated_at`,
    ).run(sessionId, body.text ?? "", JSON.stringify(body.attachment_ids ?? []), version, now());
    return { ...this.getDraft(sessionId),
      ...(body.base_version !== undefined && body.base_version !== Number(current["version"])
        ? { conflict: true, note: localized(loc("另一个窗口刚改过这份草稿；按最后编辑为准，你这份赢了",
            "Another window just edited this draft. Last edit wins, and yours did")) } : {}) };
  }

  clearDraft(sessionId: string): Record<string, unknown> {
    this.store.db.prepare("DELETE FROM session_drafts WHERE session_id = ?").run(sessionId);
    return { session_id: sessionId, cleared: true };
  }

  queue(sessionId: string): Record<string, unknown> {
    const session = this.session(sessionId);
    return { session_id: sessionId, running: session.status === "running",
      items: listQueue(this.store, sessionId).map(queueView),
      steer: false, steer_note: attachmentCapability(session.harness).steer_note };
  }


  /** 显式入队/改队列和忙时排队同一套闸：秘密不落库，附件能力先验。 */
  private guardQueue(sessionId: string, text: string, attachmentIds: string[]): void {
    if (scanPromptSecrets(text).length > 0) {
      throw new HttpError(ERROR_CODES.RUNTIME_SECRET_SCAN_BLOCKED,
        loc("这条要进队列的消息里有疑似秘密，队列要落库，所以先拦下来", "This message headed for the queue contains something that looks like a secret; the queue lives on disk, so it's paused here"),
        loc("把秘密拿掉再排队，或者等会话空了直接发并确认放行", "Take the secret out and queue it, or send it directly when the session is free and confirm the release"));
    }
    if (attachmentIds.length) {
      const row = this.store.getSession(sessionId)!;
      assertAttachmentsSendable(this.store, row, getAttachments(this.store, sessionId, attachmentIds), []);
    }
  }

  enqueueExplicit(sessionId: string, body: { text?: string; attachment_ids?: string[] }): Record<string, unknown> {
    this.session(sessionId);
    if (!body.text?.trim()) throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("队列条目要有文本", "A queue item needs text"), null);
    this.guardQueue(sessionId, body.text, body.attachment_ids ?? []);
    const item = enqueue(this.store, sessionId, body.text, body.attachment_ids ?? []);
    return { queue_item: queueView(item), ...this.queue(sessionId) };
  }

  patchQueueItem(sessionId: string, itemId: string, body: { text?: string; attachment_ids?: string[]; retry?: boolean }): Record<string, unknown> {
    const row = listQueue(this.store, sessionId).find((r) => r.id === itemId);
    if (!row) throw notFound("队列条目", itemId);
    this.guardQueue(sessionId, body.text ?? row.text, body.attachment_ids ?? (JSON.parse(row.attachment_ids_json) as string[]));
    this.store.db.prepare("UPDATE session_queue SET text = ?, attachment_ids_json = ?, status = ?, last_error = ?, updated_at = ? WHERE id = ?")
      .run(body.text ?? row.text,
        JSON.stringify(body.attachment_ids ?? JSON.parse(row.attachment_ids_json)),
        body.retry ? "queued" : row.status, body.retry ? null : row.last_error, now(), itemId);
    return this.queue(sessionId);
  }

  deleteQueueItem(sessionId: string, itemId: string): Record<string, unknown> {
    const r = this.store.db.prepare("DELETE FROM session_queue WHERE id = ? AND session_id = ?").run(itemId, sessionId);
    if (Number(r.changes) === 0) throw notFound("队列条目", itemId);
    return this.queue(sessionId);
  }

  reorder(sessionId: string, ids: string[]): Record<string, unknown> {
    reorderQueue(this.store, sessionId, ids);
    return this.queue(sessionId);
  }

  /** 失败轮次一键重试：保留原输入和附件。存的文本是脱敏版，明说。 */
  async retry(sessionId: string, turnId?: string): Promise<Record<string, unknown>> {
    this.session(sessionId);
    const turn = turnId ? this.store.getTurn(turnId)
      : this.store.db.prepare("SELECT * FROM turns WHERE session_id = ? AND status IN ('failed','cancelled','interrupted') ORDER BY ordinal DESC LIMIT 1").get(sessionId) as ReturnType<Store["getTurn"]>;
    if (!turn || turn.session_id !== sessionId) {
      throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("没有可重试的轮次", "There's no turn to retry"), loc("重试只针对失败、取消或中断的轮次", "Retry is for failed, cancelled, or interrupted turns"));
    }
    const attachments = (this.store.db.prepare("SELECT attachment_id FROM turn_attachments WHERE turn_id = ?").all(turn.id) as unknown as { attachment_id: string }[])
      .map((r) => r.attachment_id)
      .filter((id) => this.store.db.prepare("SELECT 1 FROM attachments WHERE id = ?").get(id));
    const result = await this.runtime.sendMessage(sessionId, turn.user_text, { attachmentIds: attachments });
    return { ...result, retried_turn_id: turn.id,
      note: localized(loc("原输入和附件都保留了。库里存的文本是脱敏版，所以当初放行过的秘密不会被重试再发一遍",
        "The original input and attachments came along. The stored text is the redacted version, so a secret you released back then doesn't get sent again by a retry")) };
  }

  async continueTurn(sessionId: string): Promise<Record<string, unknown>> {
    const session = this.session(sessionId);
    const native = session.harness_session_id !== null;
    const result = await this.runtime.sendMessage(sessionId,
      "继续刚才没做完的。先说清你停在哪一步，再接着做；已经做完的部分不要重做。");
    return { ...result, mode: native ? "native_resume" : "fresh_turn",
      note: native
        ? localized(loc("这是原生会话里的新轮次，上下文还在", "A new turn in the native session; the context is still there"))
        : localized(loc("这个会话还没有原生上下文，所以这是全新轮次，不是续接", "This session has no native context yet, so this is a fresh turn, not a resume")) };
  }

  /* -------------------------------------------------------------- D1 交接 */

  handoffEnvelope(sessionId: string, note?: string): string {
    const s = this.session(sessionId);
    const project = s.project_id ? this.store.db.prepare("SELECT * FROM projects WHERE id = ?").get(s.project_id) as ProjectRow | undefined : undefined;
    const turns = this.store.db.prepare("SELECT * FROM turns WHERE session_id = ? ORDER BY ordinal").all(sessionId) as unknown as
      { id: string; ordinal: number; user_text: string; status: string }[];
    const lines = [
      "# NexusCore 显式交接",
      "",
      `用户把会话「${s.title}」（${s.harness}${s.model ? ` / ${s.model}` : ""}）交接给你继续。你没看过那个会话的原生上下文，下面是 NexusCore 从自己记录里拼的交接包：用户的原话逐轮都在（约束以原话为准），助手的回复只带最近几轮的节选。拿不准的细节就问用户，别装记得。`,
      "",
      ...(project ? [`项目：${project.name}（${project.path}${project.is_git ? "，Git" : "，非 Git"}）`] : s.workspace_path ? [`工作区：${s.workspace_path}`] : []),
      ...(note?.trim() ? ["", `用户交接时补的话：${note.trim()}`] : []),
      "",
      "## 用户逐轮说过的话（约束和要求以这里为准）",
    ];
    let budget = 24_000;
    for (const t of turns) {
      const text = t.user_text.slice(0, 4000);
      if (budget - text.length < 0) { lines.push("- （更早的轮次因长度省略，需要时让用户补）"); break; }
      budget -= text.length;
      lines.push(`- 第 ${t.ordinal} 轮（${t.status}）：${text}`);
    }
    const recent = turns.slice(-3);
    if (recent.length) {
      lines.push("", "## 最近几轮助手的回复（节选）");
      for (const t of recent) {
        const text = assistantTextOf(this.store, t.id).slice(0, 3000);
        if (text) lines.push(`### 第 ${t.ordinal} 轮`, text);
      }
    }
    const artifacts = this.store.db.prepare(
      "SELECT kind,title,path FROM work_artifacts WHERE session_id = ? ORDER BY created_at DESC LIMIT 30",
    ).all(sessionId) as unknown as { kind: string; title: string; path: string }[];
    if (artifacts.length) {
      lines.push("", "## 那个会话产出的文件");
      for (const a of artifacts) lines.push(`- [${a.kind}] ${a.path}`);
    }
    lines.push("", "带着这些继续。用户在旧会话里定下的约束继续有效，除非他亲口改。");
    return lines.join("\n");
  }

  async handoff(sessionId: string, body: {
    harness?: string; instance_id?: string; model?: string | null; effort?: string | null;
    permission_mode?: string | null; title?: string; note?: string; project_id?: string | null;
    confirm_full_access?: boolean;
  }): Promise<Record<string, unknown>> {
    const from = this.session(sessionId);
    if (!body.harness) throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST,
      loc("交接要选目标执行器", "A handoff needs a target executor"), null);
    const envelope = this.handoffEnvelope(sessionId, body.note);
    const created = await this.runtime.createSession({
      harness: body.harness,
      title: body.title ?? `${from.title}（交接）`,
      ...(body.model !== undefined ? { model: body.model } : {}),
      effort: body.effort ?? null,
      permission_mode: body.permission_mode ?? from.permission_mode,
      confirm_full_access: body.confirm_full_access,
      project_id: body.project_id !== undefined ? body.project_id : from.project_id ?? null,
      ...(body.project_id === null ? {} : from.project_id ? {} : { workspace_path: from.workspace_path }),
    });
    if (body.instance_id && this.deps.bindInstance) this.deps.bindInstance(created.id, body.instance_id);
    const id = randomUUID();
    this.store.transaction(() => {
      this.store.db.prepare("INSERT INTO session_handoffs (id,from_session_id,to_session_id,note,envelope_text,created_at) VALUES (?,?,?,?,?,?)")
        .run(id, sessionId, created.id, body.note ?? null, envelope, now());
      // 交接包挂 pending_handoff：新会话第一轮真投出去，成功才算送到
      // （和原生续接失败的交接同一条路，不另造投递状态机）。
      this.store.updateSession(created.id, { pending_handoff: envelope });
    });
    return { handoff_id: id, from_session_id: sessionId, session: this.runtime.getSession(created.id),
      envelope_chars: envelope.length,
      note: localized(loc("新会话第一轮会带着交接包跑；它没看过旧会话的原生上下文，交接包里明说了",
        "The new session's first turn carries the handoff package. It hasn't seen the old native context, and the package says so")) };
  }

  handoffs(sessionId: string): Record<string, unknown> {
    this.session(sessionId);
    const rows = this.store.db.prepare(
      "SELECT id,from_session_id,to_session_id,note,created_at,LENGTH(envelope_text) AS envelope_chars FROM session_handoffs WHERE from_session_id = ? OR to_session_id = ? ORDER BY created_at",
    ).all(sessionId, sessionId);
    return { session_id: sessionId, handoffs: rows };
  }

  /* -------------------------------------------------------------- D2 生命周期 */

  archive(sessionId: string, archived: boolean): Record<string, unknown> {
    const s = this.session(sessionId);
    if (archived && (s.status === "running" || this.runtime.isSessionBusy(sessionId))) {
      throw new HttpError(ERROR_CODES.SESSION_BUSY,
        loc("会话正在跑，跑完再归档", "The session is running; archive it when it finishes"),
        loc("队列里还有消息的话，先决定发还是删", "If messages are still queued, decide whether they go out or go away first"));
    }
    this.store.updateSession(sessionId, { archived_at: archived ? now() : null, updated_at: now() });
    return { session: this.runtime.getSession(sessionId) };
  }

  exportSession(sessionId: string, format: "md" | "json", confirmed = false): { body: string; content_type: string; filename: string } {
    const s = this.session(sessionId);
    gateExecution(this.store, { action: "data_export", actor: "owner", objectKind: "session", objectId: sessionId, confirmed, detail: { format } });
    const turns = this.store.db.prepare("SELECT * FROM turns WHERE session_id = ? ORDER BY ordinal").all(sessionId) as unknown as
      { id: string; ordinal: number; user_text: string; status: string; started_at: string; ended_at: string | null; usage_json: string | null; error_json: string | null }[];
    const attachments = this.listAttachments(sessionId);
    const artifacts = (this.store.db.prepare("SELECT * FROM work_artifacts WHERE session_id = ? ORDER BY created_at").all(sessionId) as unknown as ArtifactRow[])
      .map((r) => artifactView(this.store, r));
    const safe = s.title.replace(/[^\w\- \u4e00-\u9fff]/g, "_").slice(0, 60) || "session";
    if (format === "json") {
      return { content_type: "application/json", filename: `${safe}.json`, body: JSON.stringify({
        exported_at: now(), format: "nexuscore-session-1",
        session: this.runtime.getSession(sessionId),
        turns: turns.map((t) => ({ ...t, assistant_text: assistantTextOf(this.store, t.id),
          usage: t.usage_json ? JSON.parse(t.usage_json) : null, error: t.error_json ? JSON.parse(t.error_json) : null })),
        attachments, artifacts,
        note: "附件本体不在这个 JSON 里（只有元数据和哈希）；要本体走附件下载或完整备份。文本是库里的脱敏版。",
      }, null, 2) };
    }
    const lines = [`# ${s.title}`, "",
      `- 执行器：${s.harness}${s.model ? ` / ${s.model}` : ""}`,
      ...(s.workspace_path ? [`- 工作区：${s.workspace_path}`] : []),
      `- 导出：${now()}（NexusCore，文本为脱敏版）`, ""];
    for (const t of turns) {
      lines.push(`## 第 ${t.ordinal} 轮（${t.status}，${t.started_at}）`, "", "### 用户", "", t.user_text, "");
      const a = assistantTextOf(this.store, t.id);
      if (a) lines.push("### 助手", "", a, "");
      if (t.error_json) lines.push(`> 错误：${(JSON.parse(t.error_json) as { message?: string }).message ?? t.error_json}`, "");
    }
    if (attachments.length) {
      lines.push("## 附件", "", ...attachments.map((a) => `- ${a["name"]}（${a["kind"]}，${a["size_bytes"]} 字节，sha256 ${String(a["sha256"]).slice(0, 12)}…）`), "");
    }
    if (artifacts.length) {
      lines.push("## 产物", "", ...artifacts.map((a) => `- [${a["kind"]}] ${a["path"]}`), "");
    }
    return { content_type: "text/markdown; charset=utf-8", filename: `${safe}.md`, body: lines.join("\n") };
  }

  search(q: string, limit = 30): Record<string, unknown> {
    return searchSessions(this.store, q, limit, this.deps.privateSessionIds);
  }

  private dirBytes(path: string): { bytes: number; files: number } {
    let bytes = 0; let files = 0;
    const walk = (dir: string): void => {
      let entries; try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const full = join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.isFile()) { try { bytes += statSync(full).size; files += 1; } catch { /* 正在写 */ } }
      }
    };
    walk(path);
    return { bytes, files };
  }

  /** NEW-023：占用数字现量磁盘，不拿行数估字节糊弄。 */
  lifecycle(): Record<string, unknown> {
    const d = this.store.dataDir;
    const count = (sql: string): number => (this.store.db.prepare(sql).get() as { n: number }).n;
    const dbBytes = ["nexuscore.db", "nexuscore.db-wal", "nexuscore.db-shm"]
      .reduce((n, f) => n + (existsSync(join(d, f)) ? statSync(join(d, f)).size : 0), 0);
    const categories = [
      { kind: "database", label: localized(loc("主数据库（会话/事件/账本）", "Main database (sessions, events, ledger)")), bytes: dbBytes,
        rows: { sessions: count("SELECT COUNT(*) n FROM sessions"), turns: count("SELECT COUNT(*) n FROM turns"),
          events: count("SELECT COUNT(*) n FROM events"), receipts: count("SELECT COUNT(*) n FROM usage_receipts") } },
      { kind: "memory", label: localized(loc("记忆库和视图", "Memory database and views")), ...this.dirBytes(join(d, "memory")) },
      { kind: "attachments", label: localized(loc("附件", "Attachments")), ...this.dirBytes(join(d, "attachments")),
        rows: { attachments: count("SELECT COUNT(*) n FROM attachments"),
          orphan: count("SELECT COUNT(*) n FROM attachments WHERE turn_id IS NULL") } },
      { kind: "artifacts", label: localized(loc("产物 diff", "Artifact diffs")), ...this.dirBytes(join(d, "artifacts")),
        rows: { artifacts: count("SELECT COUNT(*) n FROM work_artifacts") } },
      { kind: "teams", label: localized(loc("团队信箱和隔离区", "Team mailboxes and isolation")), ...this.dirBytes(join(d, "teams")) },
      { kind: "harness", label: localized(loc("执行器受管目录", "Managed executor directories")), ...this.dirBytes(join(d, "harness")) },
      { kind: "backups", label: localized(loc("备份", "Backups")), ...this.dirBytes(join(d, "backups")) },
      { kind: "tmp", label: localized(loc("临时文件", "Temporary files")), ...this.dirBytes(join(d, "tmp")) },
    ];
    return {
      data_dir: d, categories,
      total_bytes: categories.reduce((n, c) => n + (c.bytes ?? 0), 0),
      sessions: { active: count("SELECT COUNT(*) n FROM sessions WHERE archived_at IS NULL AND kind='user_chat'"),
        archived: count("SELECT COUNT(*) n FROM sessions WHERE archived_at IS NOT NULL") },
      drafts: count("SELECT COUNT(*) n FROM session_drafts WHERE text != ''"),
      queued: count("SELECT COUNT(*) n FROM session_queue"),
      retention: JSON.parse(this.store.getKv("d2.retention") ?? "{}") as unknown,
      note: localized(loc("数字是现量的磁盘占用。清理永远预览先行，恢复点和你的项目目录不在清理范围里",
        "These numbers come from measuring the disk right now. Cleanup always previews first, and restore points and your project folders are never in scope")) ,
    };
  }

  setRetention(body: Record<string, unknown>): Record<string, unknown> {
    const current = JSON.parse(this.store.getKv("d2.retention") ?? "{}") as Record<string, unknown>;
    const next = { ...current, ...body };
    this.store.setKv("d2.retention", JSON.stringify(next), now());
    return { retention: next, note: localized(loc("保留策略只影响清理预览的默认勾选，不会在后台自己删东西", "The retention policy only shapes the cleanup preview's defaults; nothing deletes itself in the background")) };
  }

  cleanupPreview(): Record<string, unknown> {
    const orphans = this.store.db.prepare(
      `SELECT a.* FROM attachments a WHERE a.turn_id IS NULL
       AND a.id NOT IN (SELECT value FROM session_drafts, json_each(session_drafts.attachment_ids_json))
       AND a.id NOT IN (SELECT value FROM session_queue, json_each(session_queue.attachment_ids_json))`,
    ).all() as unknown as AttachmentRow[];
    const tmp = this.dirBytes(join(this.store.dataDir, "tmp"));
    const failed = this.store.db.prepare("SELECT COUNT(*) n FROM session_queue WHERE status='failed'").get() as { n: number };
    const emptyDrafts = this.store.db.prepare("SELECT COUNT(*) n FROM session_drafts WHERE text='' AND attachment_ids_json='[]'").get() as { n: number };
    return { items: [
      { kind: "orphan_attachments", count: orphans.length, bytes: orphans.reduce((n, a) => n + a.size_bytes, 0),
        names: orphans.slice(0, 20).map((a) => a.name),
        note: localized(loc("上传了但没发出去、草稿和队列也没引用它们的附件", "Attachments uploaded but never sent, and not referenced by a draft or the queue")) },
      { kind: "tmp", count: tmp.files, bytes: tmp.bytes, note: localized(loc("数据目录里的临时文件", "Temporary files in the data directory")) },
      { kind: "failed_queue", count: failed.n, bytes: 0, note: localized(loc("发送失败还挂着的队列条目（删了就不再重试）", "Queue items that failed to send (deleting them ends any retry)")) },
      { kind: "empty_drafts", count: emptyDrafts.n, bytes: 0, note: localized(loc("空草稿行", "Empty draft rows")) },
    ], untouched: ["项目目录", "备份和恢复点", "会话历史和账本", "记忆"] };
  }

  cleanup(kinds: string[], confirmed = true): Record<string, unknown> {
    // 路由层已经要过 confirm:true 并把预览摆在前面，这里的 confirmed
    // 是那次真确认，不是替用户点头。
    gateExecution(this.store, { action: "data_cleanup", actor: "owner", confirmed, detail: { kinds } });
    // 先全量校验类别，避免执行前几项删除后遇到未知类别抛错导致半完成。
    const allowedKinds = new Set(["orphan_attachments", "tmp", "failed_queue", "empty_drafts"]);
    for (const kind of kinds) {
      if (!allowedKinds.has(kind)) {
        throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST,
          loc(`不认识的清理类别：${kind}`, `Unknown cleanup category: ${kind}`),
          loc("先看清理预览，类别以那里为准", "Check the cleanup preview; its categories are the list"));
      }
    }
    const preview = this.cleanupPreview();
    const done: Record<string, unknown>[] = [];
    for (const kind of kinds) {
      if (kind === "orphan_attachments") {
        const orphans = this.store.db.prepare(
          `SELECT a.* FROM attachments a WHERE a.turn_id IS NULL
           AND a.id NOT IN (SELECT value FROM session_drafts, json_each(session_drafts.attachment_ids_json))
           AND a.id NOT IN (SELECT value FROM session_queue, json_each(session_queue.attachment_ids_json))`,
        ).all() as unknown as AttachmentRow[];
        for (const a of orphans) {
          rmSync(join(this.store.dataDir, a.stored_rel), { force: true });
          this.store.db.prepare("DELETE FROM attachments WHERE id = ?").run(a.id);
        }
        done.push({ kind, removed: orphans.length, bytes: orphans.reduce((n, a) => n + a.size_bytes, 0) });
      } else if (kind === "tmp") {
        const before = this.dirBytes(join(this.store.dataDir, "tmp"));
        rmSync(join(this.store.dataDir, "tmp"), { recursive: true, force: true });
        done.push({ kind, removed: before.files, bytes: before.bytes });
      } else if (kind === "failed_queue") {
        done.push({ kind, removed: Number(this.store.db.prepare("DELETE FROM session_queue WHERE status='failed'").run().changes) });
      } else if (kind === "empty_drafts") {
        done.push({ kind, removed: Number(this.store.db.prepare("DELETE FROM session_drafts WHERE text='' AND attachment_ids_json='[]'").run().changes) });
      } else {
        throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST,
          loc(`不认识的清理类别：${kind}`, `Unknown cleanup category: ${kind}`),
          loc("先看清理预览，类别以那里为准", "Check the cleanup preview; its categories are the list"));
      }
    }
    return { preview_was: preview["items"], done };
  }

  /** 删团队/使命：记录真删，会话和账本留着。跑着的不许删。 */
  deleteTeamOrMission(kind: "team" | "mission", id: string, confirmed = false): Record<string, unknown> {
    gateExecution(this.store, { action: "data_cleanup", actor: "owner", objectKind: kind, objectId: id, confirmed, detail: { operation: "delete_record" } });
    const table = kind === "team" ? "teams" : "missions";
    const row = this.store.db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) as { status: string } | undefined;
    if (!row) throw notFound(kind === "team" ? "团队" : "使命", id);
    const running = this.store.db.prepare(
      kind === "team"
        ? "SELECT COUNT(*) n FROM turns WHERE status IN ('running','waiting_approval') AND session_id IN (SELECT session_id FROM team_members WHERE team_id = ?)"
        : "SELECT COUNT(*) n FROM turns WHERE status IN ('running','waiting_approval') AND session_id IN (SELECT id FROM sessions WHERE mission_id = ?)",
    ).get(id) as { n: number };
    if (running.n > 0) {
      throw new HttpError(ERROR_CODES.SESSION_BUSY,
        loc("还有轮次在跑，不能删", "Turns are still running, so this can't be deleted yet"),
        loc("先暂停或紧急停止，跑完再删", "Pause it or hit the emergency stop first, then delete"));
    }
    const col = kind === "team" ? "team_id" : "mission_id";
    const keep = new Set(["usage_receipts", "sessions", "teams", "missions", "search_fts"]);
    const tables = (this.store.db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'search_fts%'",
    ).all() as unknown as { name: string }[])
      .map((t) => t.name)
      .filter((name) => !keep.has(name))
      .filter((name) => (this.store.db.prepare(`PRAGMA table_info("${name}")`).all() as unknown as { name: string }[]).some((c) => c.name === col));
    const removed: Record<string, number> = {};
    this.store.db.exec("PRAGMA foreign_keys = OFF");
    try {
      this.store.transaction(() => {
        for (const name of tables) {
          const r = this.store.db.prepare(`DELETE FROM "${name}" WHERE ${col} = ?`).run(id);
          if (Number(r.changes)) removed[name] = Number(r.changes);
        }
        if (kind === "team") {
          this.store.db.prepare("UPDATE missions SET team_id = NULL WHERE team_id = ?").run(id);
          this.store.db.prepare("DELETE FROM wake_schedules WHERE owner_kind='team' AND owner_id = ?").run(id);
        } else {
          // 会话留作历史：摘掉使命引用，kind 不动（成员会话不会因此
          // 漏进普通列表冒充聊天）。
          this.store.db.prepare("UPDATE sessions SET mission_id = NULL WHERE mission_id = ?").run(id);
          this.store.db.prepare("DELETE FROM wake_schedules WHERE owner_kind='mission' AND owner_id = ?").run(id);
          this.store.db.prepare("DELETE FROM mission_intakes WHERE mission_id = ?").run(id);
        }
        this.store.db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
      });
    } finally {
      this.store.db.exec("PRAGMA foreign_keys = ON");
    }
    return { id, kind, deleted: true, removed_rows: removed,
      note: localized(loc("记录真删了。会话历史和用量账本留着——账本不可变，会话要删去会话那边删（连带记忆墓碑）",
        "The records are really gone. Session history and the usage ledger stay: the ledger doesn't change, and sessions delete through their own path so memory tombstones come along")) };
  }

  deleteSessionFiles(id: string): void { deleteAttachmentFiles(this.store, id); }

  /* -------------------------------------------------------------- D7 产物 */

  listArtifacts(q: { session_id?: string; project_id?: string; task_id?: string; turn_id?: string }): Record<string, unknown> {
    const where: string[] = []; const args: string[] = [];
    for (const key of ["session_id", "project_id", "task_id", "turn_id"] as const) {
      if (q[key]) { where.push(`${key} = ?`); args.push(q[key] as string); }
    }
    const rows = this.store.db.prepare(
      `SELECT * FROM work_artifacts ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT 300`,
    ).all(...args as never[]) as unknown as ArtifactRow[];
    const artifacts = rows.map((r) => artifactView(this.store, r));
    // 任务侧现算：隔离 diff/冲突和验收证据在它们自己的表里，这里
    // 引用不复制，免得两份打架。
    let taskExtra: Record<string, unknown>[] = [];
    if (q.task_id) {
      const iso = this.store.db.prepare("SELECT * FROM task_isolations WHERE task_id = ? ORDER BY created_at DESC").all(q.task_id) as unknown as Record<string, unknown>[];
      const acc = this.store.db.prepare("SELECT * FROM task_acceptance_runs WHERE task_id = ? ORDER BY created_at DESC").all(q.task_id) as unknown as Record<string, unknown>[];
      const task = this.store.getTeamTask(q.task_id);
      taskExtra = [
        ...iso.map((i) => ({ kind: "isolation", id: i["id"], task_id: q.task_id, status: i["status"],
          mode: i["mode"], branch: i["branch"], commit_sha: i["commit_sha"],
          conflict_files: JSON.parse(String(i["conflict_files_json"] ?? "[]")) as unknown,
          diff_route: `/api/v1/teams/${String(i["team_id"])}/tasks/${q.task_id}/diff` })),
        ...acc.map((a) => ({ kind: "acceptance", id: a["id"], task_id: q.task_id, verdict: a["verdict"] ?? a["status"], created_at: a["created_at"] })),
        ...(task ? (JSON.parse(task.artifacts_json || "[]") as unknown[]).map((a, i) => ({ kind: "declared", id: `declared-${i}`, task_id: q.task_id, value: a })) : []),
      ];
    }
    return { artifacts: [...artifacts, ...taskExtra] };
  }

  artifact(id: string): Record<string, unknown> { return { artifact: artifactView(this.store, getArtifact(this.store, id)) }; }
  artifactPreview(id: string): Record<string, unknown> { return previewArtifact(this.store, getArtifact(this.store, id)); }

  artifactExport(id: string, confirmed = false): { data: Buffer; filename: string } {
    const row = getArtifact(this.store, id);
    gateExecution(this.store, { action: "data_export", actor: "owner", objectKind: "artifact", objectId: id, confirmed });
    const view = artifactView(this.store, row);
    const absolute = view["absolute_path"] as string;
    if (!existsSync(absolute)) {
      throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("这个文件已经不在磁盘上了", "That file isn't on disk any more"),
        loc("本轮 diff 还在产物里，改动内容查得到", "The turn's diff is still in the artifacts, so the change itself is still readable"));
    }
    return { data: readFileSync(absolute), filename: row.path.split("/").at(-1) || "artifact" };
  }

  artifactReveal(id: string): Record<string, unknown> {
    const row = getArtifact(this.store, id);
    const view = artifactView(this.store, row);
    const absolute = view["absolute_path"] as string;
    return { artifact: view, absolute_path: absolute,
      command: process.platform === "win32" ? `explorer /select,"${absolute}"` : `xdg-open "${join(absolute, "..")}"`,
      note: localized(loc("桌面端会用系统文件管理器定位它；CLI 把路径和命令打给你", "The desktop reveals it in your file manager; the CLI prints the path and command")) };
  }

  baseline(sessionId: string, turnId: string): Record<string, unknown> {
    const row = this.store.db.prepare("SELECT * FROM turn_baselines WHERE turn_id = ? AND session_id = ?").get(turnId, sessionId) as
      { dirty_json: string } & Record<string, unknown> | undefined;
    if (!row) return { baseline: null, note: localized(loc("这一轮没有 Git 基线（没工作区，或工作区不是 Git）", "This turn has no Git baseline (no workspace, or the workspace isn't Git)")) };
    const dirty = JSON.parse(row.dirty_json) as { path: string; sha256: string | null }[];
    const current = existsSync(String(row["workspace_path"])) ? gitStatus(String(row["workspace_path"])) : null;
    return { baseline: { ...row, dirty },
      user_dirty_untouched: current
        ? dirty.filter((d) => current.dirty.some((c) => c.path === d.path && c.sha256 === d.sha256)).map((d) => d.path)
        : [] };
  }
}
