import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { type LocalizedText, loc,
  ERROR_CODES,
  type BackupCategory,
  type BackupJob,
  type BackupSummary,
  type CreateBackupBody,
  type RestorePreview,
  type UserBackupPreset,
} from "@nexuscore/contracts";
import type { Store } from "../db.js";
import { HttpError } from "../errors.js";
import { CATALOG } from "../install/catalog.js";
import { readDshSlots, type DshSlotRecord } from "../install/slots.js";
import {
  readArchive,
  readArchiveHeader,
  writeArchive,
  type ArchiveEntry,
  type BackupManifest,
} from "./archive.js";
import { collectBackup } from "./collect.js";
import {
  BUILTIN_PRESETS,
  deleteUserPreset,
  listUserPresets,
  resolvePreset,
  saveUserPreset,
  type ResolvedPreset,
} from "./presets.js";
import { localized } from "../locale.js";

export interface BackupDeps {
  dataDir: string;
  homeDir?: string;
  now?: () => string;
  /** C9：每次备份时现查哪些会话是私有/关了记忆（设置会变，不能构造时抄一份）。 */
  privateSessionIds?: () => ReadonlySet<string>;
}

interface BackupMeta {
  id: string;
  filename: string;
  created_at: string;
  size_bytes: number;
  format_version: number;
  encrypted: boolean;
  contains_secrets: boolean | null;
  scope: { mode: "all" | "harnesses"; harnesses: string[] } | null;
  preset_id: string | null;
  preset_label: string | null;
  include_sessions: boolean | null;
  harnesses: string[] | null;
  auto?: "pre_restore";
  imported?: boolean;
}

const MAX_JOBS = 50;
const CATALOG_IDS = CATALOG.map((entry) => entry.id);
const CATALOG_SET = new Set<string>(CATALOG_IDS);

const RESTORE_WARNINGS = [
  loc("外部真实配置与凭据只做备份，不会自动写回本机真实配置目录", "External real configuration and credentials only get backed up; they won't be written back into this machine's real configuration directories automatically"),
  loc("dsh 插件将按清单提示重新安装；本版本不会自动联网下载", "dsh plugins get reinstalled from the manifest's prompts; this version won't download anything automatically"),
];

function invalid(message: string | LocalizedText): HttpError {
  return new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, message);
}

function notFound(id: string): HttpError {
  return new HttpError(ERROR_CODES.BACKUP_NOT_FOUND, loc(`找不到备份: ${id}`, `Backup not found: ${id}`));
}

/** 归档条目路径形如 payload/harness/<h>/<category>/...（readArchive 已剥掉 tar 的 payload/ 前缀）。 */
function classify(path: string): { harness_id: string; category: string } | undefined {
  const parts = path.split("/");
  if (parts[0] !== "payload" || parts.length < 3) return undefined;
  if (parts[1] === "harness") {
    return { harness_id: parts[2] ?? "", category: parts[3] ?? "settings" };
  }
  if (parts[1] === "app_settings") return { harness_id: "app", category: "app_settings" };
  if (parts[1] === "sessions") return { harness_id: parts[2] ?? "", category: "sessions" };
  if (parts[1] === "secrets") return { harness_id: parts[2] ?? "", category: "secrets" };
  return undefined;
}

function safeSegment(segment: string): boolean {
  return segment.length > 0 && segment !== "." && segment !== ".." && !segment.includes("\\");
}

/** 恢复预校验：sessions.ndjson 必需字段（对照 sessions 表 NOT NULL 列）。 */
const SESSION_REQUIRED: Record<string, "string" | "number"> = {
  id: "string",
  title: "string",
  harness: "string",
  status: "string",
  created_at: "string",
  updated_at: "string",
  harness_locked: "number",
  adapter_protocol_version: "number",
};

/** 恢复预校验：sessions.ndjson 可空列，只能是 string 或 null。 */
const SESSION_NULLABLE = [
  "harness_session_id",
  "harness_slot",
  "harness_profile",
  "model",
  "effort",
  "permission_mode",
  "workspace_path",
] as const;

/** 恢复预校验：turns.ndjson 必需字段。 */
const TURN_REQUIRED: Record<string, "string" | "number"> = {
  id: "string",
  session_id: "string",
  user_item_id: "string",
  user_text: "string",
  status: "string",
  started_at: "string",
  ordinal: "number",
  adapter_protocol_version: "number",
};

/** 恢复预校验：turns.ndjson 可空列。 */
const TURN_NULLABLE = ["harness_session_id", "error_json", "usage_json", "ended_at"] as const;

export class BackupCenter {
  private readonly homeDir: string;
  private readonly now: () => string;
  private readonly jobs: BackupJob[] = [];
  private readonly listeners = new Set<(job: BackupJob) => void>();

  constructor(
    private readonly store: Store,
    private readonly deps: BackupDeps,
  ) {
    this.homeDir = deps.homeDir ?? homedir();
    this.now = deps.now ?? (() => new Date().toISOString());
    this.sweepPartials();
  }

  subscribe(listener: (job: BackupJob) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  listPresets(): {
    builtin: { id: "settings" | "standard" | "full"; label: string; categories: BackupCategory[] }[];
    user: UserBackupPreset[];
  } {
    const builtin = (["settings", "standard", "full"] as const).map((id) => ({
      id,
      label: localized(BUILTIN_PRESETS[id].label),
      categories: [...BUILTIN_PRESETS[id].categories],
    }));
    return { builtin, user: listUserPresets(this.store) };
  }

  saveUserPreset(input: { id?: string; name: string; categories: BackupCategory[] }): UserBackupPreset {
    return saveUserPreset(this.store, input, this.now);
  }

  deleteUserPreset(id: string): boolean {
    return deleteUserPreset(this.store, id);
  }

  listBackups(): BackupSummary[] {
    const dir = this.backupsDir();
    let names: string[] = [];
    try {
      names = readdirSync(dir).filter((name) => name.endsWith(".nxcbackup"));
    } catch {
      return [];
    }
    const summaries: BackupSummary[] = [];
    for (const name of names) {
      const id = basename(name, ".nxcbackup");
      try {
        summaries.push(this.summarize(id));
      } catch {
        // 读不出合法头的归档直接跳过。
      }
    }
    summaries.sort((a, b) => (a.created_at === b.created_at ? (a.id < b.id ? 1 : -1) : a.created_at < b.created_at ? 1 : -1));
    return summaries;
  }

  getBackup(id: string): BackupSummary {
    return this.summarize(id);
  }

  deleteBackup(id: string): { removed: true } {
    const file = this.archivePath(id);
    if (!existsSync(file)) throw notFound(id);
    rmSync(file, { force: true });
    rmSync(this.metaPath(id), { force: true });
    return { removed: true };
  }

  exportInfo(id: string): { filePath: string; filename: string } {
    const file = this.archivePath(id);
    if (!existsSync(file)) throw notFound(id);
    return { filePath: file, filename: `${id}.nxcbackup` };
  }

  importBackup(sourcePath: string): BackupSummary {
    let header;
    try {
      header = readArchiveHeader(sourcePath);
    } catch (error) {
      if (error instanceof HttpError && error.code === ERROR_CODES.BACKUP_CORRUPT) throw error;
      throw new HttpError(ERROR_CODES.BACKUP_CORRUPT, loc("无法读取归档", "The archive can't be read"));
    }
    const id = randomUUID();
    mkdirSync(this.backupsDir(), { recursive: true });
    const dest = this.archivePath(id);
    writeFileSync(dest, readFileSync(sourcePath));
    const size = statSync(dest).size;
    const meta: BackupMeta = {
      id,
      filename: `${id}.nxcbackup`,
      created_at: header.created_at,
      size_bytes: size,
      format_version: header.format_version,
      encrypted: header.encrypted,
      contains_secrets: null,
      scope: null,
      preset_id: null,
      preset_label: null,
      include_sessions: null,
      harnesses: null,
      imported: true,
    };
    writeFileSync(this.metaPath(id), JSON.stringify(meta));
    return this.toSummary(meta);
  }

  async createBackupJob(body: CreateBackupBody): Promise<BackupJob> {
    const resolved = resolvePreset(
      {
        preset: body.preset,
        ...(body.custom_categories !== undefined ? { custom_categories: body.custom_categories } : {}),
        ...(body.user_preset_id !== undefined ? { user_preset_id: body.user_preset_id } : {}),
      },
      listUserPresets(this.store),
    );
    const scope = this.normalizeScope(body.scope);
    const password = this.passwordFor(resolved, body.password);
    const backupId = randomUUID();
    const job = this.enqueue({
      id: randomUUID(),
      kind: "backup",
      status: "queued",
      phase: null,
      progress_message: null,
      backup_id: backupId,
      created_at: this.now(),
      started_at: null,
      ended_at: null,
      error: null,
    });
    queueMicrotask(() => {
      void this.runBackupJob(job.id, backupId, scope, resolved, body.include_sessions === true, password, undefined, body.include_private_sessions === true);
    });
    return { ...job };
  }

  listJobs(): BackupJob[] {
    return [...this.jobs];
  }

  getJob(id: string): BackupJob {
    const job = this.jobs.find((item) => item.id === id);
    if (job === undefined) {
      throw new HttpError(ERROR_CODES.BACKUP_JOB_NOT_FOUND, loc(`找不到备份任务: ${id}`, `Backup job not found: ${id}`));
    }
    return { ...job };
  }

  async previewRestore(id: string, opts: { password?: string }): Promise<RestorePreview> {
    const file = this.archivePath(id);
    if (!existsSync(file)) throw notFound(id);
    const { header, manifest, entries } = await readArchive(file, opts.password === undefined ? {} : { password: opts.password });
    return this.buildPreview(id, header.encrypted, manifest, entries);
  }

  async createRestoreJob(
    id: string,
    opts: { password?: string; confirm: boolean },
  ): Promise<BackupJob> {
    if (opts.confirm !== true) throw invalid(loc("恢复必须显式确认", "Restoring needs explicit confirmation"));
    const file = this.archivePath(id);
    if (!existsSync(file)) throw notFound(id);
    const opened = await readArchive(file, opts.password === undefined ? {} : { password: opts.password });
    const job = this.enqueue({
      id: randomUUID(),
      kind: "restore",
      status: "queued",
      phase: null,
      progress_message: null,
      backup_id: id,
      created_at: this.now(),
      started_at: null,
      ended_at: null,
      error: null,
    });
    queueMicrotask(() => {
      void this.runRestoreJob(job.id, opened.manifest, opened.entries);
    });
    return { ...job };
  }

  private backupsDir(): string {
    return join(this.deps.dataDir, "backups");
  }

  private archivePath(id: string): string {
    return join(this.backupsDir(), `${id}.nxcbackup`);
  }

  private metaPath(id: string): string {
    return join(this.backupsDir(), `${id}.meta.json`);
  }

  private sweepPartials(): void {
    try {
      for (const name of readdirSync(this.backupsDir())) {
        if (name.endsWith(".partial")) rmSync(join(this.backupsDir(), name), { force: true });
      }
    } catch {
      // 目录不存在或清理失败都忽略。
    }
  }

  private normalizeScope(
    scope: CreateBackupBody["scope"],
  ): { mode: "all" | "harnesses"; harnesses: string[] } {
    if (scope.mode === "all") return { mode: "all", harnesses: [...CATALOG_IDS] };
    const harnesses: string[] = [];
    for (const id of scope.harnesses) {
      if (!CATALOG_SET.has(id)) throw invalid(loc(`未知的执行器: ${id}`, `Unknown executor: ${id}`));
      if (!harnesses.includes(id)) harnesses.push(id);
    }
    if (harnesses.length === 0) throw invalid(loc("至少选择一个执行器", "Pick at least one executor"));
    return { mode: "harnesses", harnesses };
  }

  private passwordFor(resolved: ResolvedPreset, password: string | undefined): string | undefined {
    const given = password !== undefined && password.length > 0;
    if (resolved.requires_password && !given) {
      throw new HttpError(
        ERROR_CODES.BACKUP_PASSWORD_REQUIRED,
        loc("该备份包含密钥，必须设置密码", "That backup contains secrets, so it needs a password"),
        loc("忘记密码将永久无法恢复", "Forget the password and it can never be restored"),
      );
    }
    if (given && [...(password as string)].length < 8) {
      throw new HttpError(ERROR_CODES.BACKUP_WEAK_PASSWORD, loc("密码至少 8 个字符", "The password needs at least 8 characters"), loc("请使用更长的密码", "Use a longer password"));
    }
    return given ? password : undefined;
  }

  private enqueue(job: BackupJob): BackupJob {
    this.jobs.push(job);
    while (this.jobs.length > MAX_JOBS) {
      const oldest = this.jobs.findIndex((item) => item.status !== "queued" && item.status !== "running");
      if (oldest === -1) break;
      this.jobs.splice(oldest, 1);
    }
    this.emit(job);
    return job;
  }

  private patch(id: string, patch: Partial<BackupJob>): BackupJob {
    const job = this.jobs.find((item) => item.id === id);
    if (job === undefined) throw new Error(localized(loc(`内部错误：任务不存在 ${id}`, `Internal error: job doesn't exist ${id}`)));
    Object.assign(job, patch);
    this.emit(job);
    return job;
  }

  private emit(job: BackupJob): void {
    for (const listener of this.listeners) {
      try {
        listener({ ...job });
      } catch {
        // 监听方出错不影响任务本身。
      }
    }
  }

  private fail(jobId: string, error: unknown): void {
    const code = error instanceof HttpError ? error.code : ERROR_CODES.INTERNAL_ERROR;
    const message = error instanceof Error ? error.message : localized(loc("备份任务失败", "The backup job failed"));
    const hint = error instanceof HttpError ? error.hint : null;
    this.patch(jobId, {
      status: "failed",
      ended_at: this.now(),
      error: { code, message, hint },
    });
  }

  private async runBackupJob(
    jobId: string,
    backupId: string,
    scope: { mode: "all" | "harnesses"; harnesses: string[] },
    preset: ResolvedPreset,
    includeSessions: boolean,
    password: string | undefined,
    auto?: "pre_restore",
    includePrivateSessions = false,
  ): Promise<void> {
    const partial = join(this.backupsDir(), `${backupId}.partial`);
    try {
      this.patch(jobId, { status: "running", phase: "collecting", progress_message: localized(loc("正在采集", "Collecting")), started_at: this.now() });
      const collected = await collectBackup({
        store: this.store,
        dataDir: this.deps.dataDir,
        homeDir: this.homeDir,
        scope,
        preset,
        include_sessions: includeSessions,
        excluded_session_ids: includePrivateSessions
          ? new Set<string>()
          : (this.deps.privateSessionIds?.() ?? new Set<string>()),
        now: this.now,
      });
      this.patch(jobId, { phase: "writing", progress_message: localized(loc("正在写入归档", "Writing the archive")) });
      mkdirSync(this.backupsDir(), { recursive: true });
      const header = await writeArchive(partial, {
        manifest: collected.manifest,
        entries: collected.files,
        ...(password !== undefined ? { password } : {}),
        createdAt: collected.manifest.created_at,
      });
      const finalPath = this.archivePath(backupId);
      renameSync(partial, finalPath);
      const meta: BackupMeta = {
        id: backupId,
        filename: `${backupId}.nxcbackup`,
        created_at: header.created_at,
        size_bytes: statSync(finalPath).size,
        format_version: header.format_version,
        encrypted: header.encrypted,
        contains_secrets: collected.manifest.contains_secrets === true,
        scope,
        preset_id: preset.preset_id,
        preset_label: preset.label,
        include_sessions: includeSessions,
        harnesses: scope.harnesses,
      };
      if (auto !== undefined) meta.auto = auto;
      writeFileSync(this.metaPath(backupId), JSON.stringify(meta));
      this.patch(jobId, { phase: "done", status: "succeeded", ended_at: this.now(), progress_message: localized(loc("备份完成", "Backup complete")) });
    } catch (error) {
      rmSync(partial, { force: true });
      rmSync(this.metaPath(backupId), { force: true });
      this.fail(jobId, error);
    }
  }

  private manifestScope(manifest: BackupManifest): { mode: "all" | "harnesses"; harnesses: string[] } {
    const scope = manifest["scope"];
    if (
      scope !== null &&
      typeof scope === "object" &&
      (scope as { mode?: unknown }).mode === "all"
    ) {
      return { mode: "all", harnesses: [...CATALOG_IDS] };
    }
    const harnesses = Array.isArray(manifest["harnesses"])
      ? (manifest["harnesses"] as unknown[]).filter((id): id is string => typeof id === "string")
      : [];
    return { mode: "harnesses", harnesses };
  }

  private async runRestoreJob(jobId: string, manifest: BackupManifest, entries: ArchiveEntry[]): Promise<void> {
    try {
      this.patch(jobId, { status: "running", phase: "pre_backup", progress_message: localized(loc("恢复前自动备份", "Automatic backup before restore")), started_at: this.now() });
      const preId = randomUUID();
      const scope = this.manifestScope(manifest);
      const preset = resolvePreset({ preset: "standard" }, listUserPresets(this.store));
      await this.runBackupJob(
        jobId,
        preId,
        scope,
        preset,
        manifest["include_sessions"] === true,
        undefined,
        "pre_restore",
      );
      const current = this.jobs.find((item) => item.id === jobId);
      if (current?.status === "failed") return;

      this.patch(jobId, { phase: "applying", progress_message: localized(loc("正在恢复", "Restoring")) });
      // 应用前只读预校验：坏行在这里就失败，避免先写了设置/会话再报错留下部分恢复状态。
      this.prevalidateEntries(entries);
      let warnings = 0;
      // 槽位表先取本机当前值：插件设置属于本机已安装的槽位，不能跟着备份里的 slots.json 写回源机路径。
      const slotsBefore = readDshSlots(this.deps.dataDir);
      for (const entry of entries) warnings += this.applyEntry(entry, slotsBefore);
      const progress = warnings > 0 ? localized(loc(`恢复完成（${warnings} 项已跳过）`, `Restore complete (${warnings} items skipped)`)) : localized(loc("恢复完成", "Restore complete"));
      this.patch(jobId, { phase: "done", status: "succeeded", ended_at: this.now(), progress_message: progress });
    } catch (error) {
      this.fail(jobId, error);
    }
  }

  /** 只恢复 NexusCore 托管的数据。返回跳过计数。 */
  private applyEntry(entry: ArchiveEntry, slotsBefore: DshSlotRecord[]): number {
    const parts = entry.path.split("/");
    if (parts[0] !== "payload") return 0;
    if (parts[1] === "harness" && parts[3] === "settings" && parts.length === 5) {
      const harness = parts[2] ?? "";
      const file = parts[4] ?? "";
      if (!safeSegment(harness) || !safeSegment(file)) return 1;
      // 槽位表是本机安装状态：归档里的 slots.json 不写回，防止把 dsh_home 指到数据目录之外。
      if (harness === "dsh" && file === "slots.json") return 1;
      this.writeManaged(join(this.deps.dataDir, "harness", harness, file), entry.data);
      return 0;
    }
    if (parts[1] === "harness" && parts[2] === "dsh" && parts[3] === "plugins" && parts.length >= 6 && parts[4] !== "manifest.json") {
      return this.applyDshPlugin(parts.slice(4), entry.data, slotsBefore);
    }
    if (entry.path === "payload/app_settings/kv.json") {
      this.applyKv(entry.data);
      return 0;
    }
    if (parts[1] === "sessions" && parts.length === 4) {
      this.applySessions(parts[3] ?? "", entry.data);
      return 0;
    }
    if (parts[1] === "secrets") return 1;
    return 0;
  }

  private writeManaged(file: string, data: Buffer): void {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, data);
  }

  private applyDshPlugin(rest: string[], data: Buffer, slotsBefore: DshSlotRecord[]): number {
    const [slotId, profile, ...rel] = rest;
    if (
      slotId === undefined ||
      profile === undefined ||
      rel.length === 0 ||
      ![slotId, profile, ...rel].every(safeSegment)
    ) {
      return 1;
    }
    // 槽位只认本机恢复前的槽位表；本机没有该槽位就跳过并计数，不回退到归档写回的槽位表。
    const slot = slotsBefore.find((item) => item.id === slotId);
    if (slot === undefined) return 1;
    // 归档相对路径已含 profiles/<profile>/，这里只去掉重复的 profile 段。
    const inner = rel[0] === "profiles" && rel[1] === profile ? rel.slice(2) : rel;
    // 写入前做路径 containment：最终路径必须落在 <dshHome>/profiles/<profile> 之内。
    const base = resolve(slot.dshHome, "profiles", profile);
    const dest = resolve(base, ...inner);
    if (dest !== base && !dest.startsWith(base + sep)) return 1;
    this.writeManaged(dest, data);
    return 0;
  }

  /** 恢复前只读预校验：只检查会被 restoreUpsert 写入的行，不写文件、不写 DB。 */
  private prevalidateEntries(entries: ArchiveEntry[]): void {
    for (const entry of entries) {
      const parts = entry.path.split("/");
      if (parts[0] !== "payload" || parts[1] !== "sessions" || parts.length !== 4) continue;
      if (parts[3] === "sessions.ndjson") {
        this.prevalidateNdjson(entry.data, "sessions.ndjson", SESSION_REQUIRED, SESSION_NULLABLE);
      } else if (parts[3] === "turns.ndjson") {
        this.prevalidateNdjson(entry.data, "turns.ndjson", TURN_REQUIRED, TURN_NULLABLE);
      }
    }
  }

  private prevalidateNdjson(
    data: Buffer,
    file: string,
    required: Record<string, "string" | "number">,
    nullable: readonly string[],
  ): void {
    const lines = data.toString("utf8").split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      if (line.trim() === "") continue;
      let row: unknown;
      try {
        row = JSON.parse(line);
      } catch {
        // 与 applySessions 保持一致：解析失败或非对象行跳过。
        continue;
      }
      if (row === null || typeof row !== "object" || Array.isArray(row)) continue;
      const record = row as Record<string, unknown>;
      for (const [field, kind] of Object.entries(required)) {
        const value = record[field];
        if (kind === "string") {
          if (typeof value !== "string" || value === "") {
            throw new Error(localized(loc(`恢复归档校验失败：${file} 第 ${index + 1} 行缺少有效 ${field}`, `Restore archive validation failed: ${file} line ${index + 1} is missing a valid ${field}`)));
          }
        } else if (typeof value !== "number" || !Number.isFinite(value)) {
          throw new Error(localized(loc(`恢复归档校验失败：${file} 第 ${index + 1} 行缺少有效 ${field}`, `Restore archive validation failed: ${file} line ${index + 1} is missing a valid ${field}`)));
        }
      }
      for (const field of nullable) {
        const value = record[field];
        if (value === undefined || value === null) continue;
        if (typeof value !== "string") {
          throw new Error(localized(loc(`恢复归档校验失败：${file} 第 ${index + 1} 行字段 ${field} 类型非法`, `Restore archive validation failed: ${file} line ${index + 1} has an illegal type for field ${field}`)));
        }
      }
    }
  }

  private applyKv(data: Buffer): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data.toString("utf8"));
    } catch {
      return;
    }
    const entries = (parsed as { entries?: unknown }).entries;
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      if (entry === null || typeof entry !== "object") continue;
      const row = entry as { key?: unknown; value?: unknown; updated_at?: unknown };
      if (typeof row.key !== "string" || typeof row.value !== "string") continue;
      this.store.restoreUpsertKv(row.key, row.value, typeof row.updated_at === "string" ? row.updated_at : this.now());
    }
  }

  private applySessions(file: string, data: Buffer): void {
    const lines = data.toString("utf8").split(/\r?\n/).filter((line) => line.trim() !== "");
    for (const line of lines) {
      let row: unknown;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (row === null || typeof row !== "object") continue;
      if (file === "sessions.ndjson") this.store.restoreUpsertSession(row as never);
      else if (file === "turns.ndjson") this.store.restoreUpsertTurn(row as never);
      else if (file === "events.ndjson") {
        const event = row as { session_id?: unknown; turn_id?: unknown; ts?: unknown; type?: unknown; data_json?: unknown };
        if (typeof event.session_id !== "string" || typeof event.ts !== "string" || typeof event.type !== "string") continue;
        this.store.restoreAppendEvent({
          session_id: event.session_id,
          turn_id: typeof event.turn_id === "string" ? event.turn_id : null,
          ts: event.ts,
          type: event.type,
          data_json: typeof event.data_json === "string" ? event.data_json : JSON.stringify(event.data_json ?? {}),
        });
      }
    }
  }

  private buildPreview(
    id: string,
    encrypted: boolean,
    manifest: BackupManifest,
    entries: ArchiveEntry[],
  ): RestorePreview {
    const counts = new Map<string, { harness_id: string; category: string; files: number }>();
    const secretHarnesses = new Set<string>();
    for (const entry of entries) {
      const classified = classify(entry.path);
      if (classified === undefined) continue;
      const key = `${classified.harness_id}\u0000${classified.category}`;
      const existing = counts.get(key);
      if (existing === undefined) counts.set(key, { ...classified, files: 1 });
      else existing.files += 1;
      if (classified.category === "secrets") secretHarnesses.add(classified.harness_id);
    }
    const preset = manifest["preset"];
    const presetRecord = preset !== null && typeof preset === "object" ? (preset as Record<string, unknown>) : undefined;
    const dshPlugins = Array.isArray(manifest["dsh_plugins"])
      ? (manifest["dsh_plugins"] as RestorePreview["dsh_plugins"])
      : [];
    const sessionSummary = Array.isArray(manifest["session_summary"])
      ? (manifest["session_summary"] as RestorePreview["session_summary"])
      : [];
    const scope = manifest["scope"];
    return {
      backup_id: id,
      created_at: manifest.created_at,
      encrypted,
      requires_password: encrypted,
      preset_id: typeof presetRecord?.["id"] === "string" ? presetRecord["id"] : null,
      preset_label: typeof presetRecord?.["label"] === "string" ? presetRecord["label"] : null,
      scope:
        scope !== null && typeof scope === "object" && typeof (scope as { mode?: unknown }).mode === "string"
          ? (scope as RestorePreview["scope"])
          : null,
      harnesses: Array.isArray(manifest["harnesses"])
        ? (manifest["harnesses"] as unknown[]).filter((item): item is string => typeof item === "string")
        : [],
      include_sessions: manifest["include_sessions"] === true,
      contains_secrets: manifest["contains_secrets"] === true,
      entries_count: entries.length,
      total_bytes: entries.reduce((sum, entry) => sum + entry.data.length, 0),
      categories: [...counts.values()],
      session_summary: sessionSummary,
      dsh_plugins: dshPlugins,
      secrets_not_restored: [...secretHarnesses],
      plugins_to_reinstall: dshPlugins.map((slot) => ({
        slot_id: slot.slot_id,
        plugins: slot.profiles.flatMap((profile) => profile.plugins),
      })),
      warnings: RESTORE_WARNINGS.map((warning) => localized(warning)),
    };
  }

  private summarize(id: string): BackupSummary {
    const file = this.archivePath(id);
    if (!existsSync(file)) throw notFound(id);
    const header = readArchiveHeader(file);
    const meta = this.readMeta(id);
    if (meta !== undefined && meta.id === id) return this.toSummary(meta);
    return {
      id,
      filename: `${id}.nxcbackup`,
      created_at: header.created_at,
      size_bytes: statSync(file).size,
      format_version: header.format_version,
      encrypted: header.encrypted,
      contains_secrets: null,
      scope: null,
      preset_id: null,
      preset_label: null,
      include_sessions: null,
      harnesses: null,
      auto: null,
      imported: true,
    };
  }

  private readMeta(id: string): BackupMeta | undefined {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.metaPath(id), "utf8"));
      if (parsed === null || typeof parsed !== "object") return undefined;
      return parsed as BackupMeta;
    } catch {
      return undefined;
    }
  }

  private toSummary(meta: BackupMeta): BackupSummary {
    return {
      id: meta.id,
      filename: meta.filename,
      created_at: meta.created_at,
      size_bytes: meta.size_bytes,
      format_version: meta.format_version,
      encrypted: meta.encrypted,
      contains_secrets: meta.contains_secrets,
      scope: meta.scope,
      preset_id: meta.preset_id,
      preset_label: meta.preset_label,
      include_sessions: meta.include_sessions,
      harnesses: meta.harnesses,
      auto: meta.auto ?? null,
      imported: meta.imported === true,
    };
  }
}
