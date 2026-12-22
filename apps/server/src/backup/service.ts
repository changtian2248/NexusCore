import { randomUUID } from "node:crypto";
import {
  copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  ERROR_CODES, loc, uiAppearanceSchema,
  type BackupCategory, type BackupJob, type BackupSummary, type CreateBackupBody,
  type RestorePreview, type UserBackupPreset,
} from "@nexuscore/contracts";
import { CredentialService } from "../credentials/service.js";
import type { Store } from "../db.js";
import { HttpError } from "../errors.js";
import { gateExecution } from "../security/execution-policy.js";
import { localized } from "../locale.js";
import { CATALOG } from "../install/catalog.js";
import { readDshSlots } from "../install/slots.js";
import {
  readAnyHeader, readArchiveAny, writeArchiveV2,
  type ArchiveEntry, type BackupManifest, type OpenedArchive,
} from "./archive.js";
import { collectBackup, hermesHome, MIGRATION_NOTE } from "./collect.js";
import {
  restoreDatabase, snapshotDatabase, snapshotMemoryFile, type DatabaseDump,
} from "./database.js";
import {
  BUILTIN_PRESETS, deleteUserPreset, listUserPresets, resolvePreset, saveUserPreset,
  type ResolvedPreset,
} from "./presets.js";
import { applySubstitutions, residualSecretPatterns } from "./secret-content.js";
import { BackupSigning, type SignatureVerdict } from "./signing.js";

/**
 * C17/C18/C19 备份中心。
 *
 * 恢复是事务语义：动手前自动快照（文件原样副本 + 整库导出，本地限量
 * 轮转），写 journal，然后逐类应用；任何一步失败就整体回滚到快照并
 * 报告卡在哪，进程中途死了下次启动按 journal 回滚。不许半套数据，
 * 不许静默丢弃——跳过项逐条进预览和完成报告。
 *
 * 信任先于一切：签名不过的包默认连预览都不给（显式确认才进隔离预览，
 * 应用一律拒绝）；陌生签名者要用户核对指纹；旧 .nxcbackup 没签名，
 * 显式确认后才能恢复，且 exe 路径、槽位、工作区这类可执行指向全剥掉。
 */

export interface BackupDeps {
  dataDir: string;
  homeDir?: string;
  now?: () => string;
  privateSessionIds?: () => ReadonlySet<string>;
  credentials?: CredentialService;
  /** 本机装了哪几家（换机预览报缺家）。没给就按受管目录猜，并明说不准。 */
  installedHarnesses?: () => Promise<string[]> | string[];
  /** 故障注入缝（只给测试子进程）：journal 已写、文件已应用、库还没换时调。生产不传。 */
  onRestoreStep?: (phase: "journal_written" | "files_applied") => void;
}

interface BackupMeta {
  id: string; filename: string; created_at: string; size_bytes: number;
  format_version: number; encrypted: boolean; contains_secrets: boolean | null;
  scope: { mode: "all" | "harnesses"; harnesses: string[] } | null;
  preset_id: string | null; preset_label: string | null;
  include_sessions: boolean | null; harnesses: string[] | null;
  auto?: "pre_restore"; imported?: boolean; fingerprint?: string;
}

const MAX_JOBS = 50;
const MAX_SNAPSHOTS = 3;
const CATALOG_IDS = CATALOG.map((e) => e.id);
const CATALOG_SET = new Set<string>(CATALOG_IDS);
const BACKUP_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function invalid(message: string): HttpError {
  return new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, message);
}
function notFound(id: string): HttpError {
  return new HttpError(ERROR_CODES.BACKUP_NOT_FOUND, localized(loc(`找不到备份: ${id}`, `Backup not found: ${id}`)));
}
function safeSegment(s: string): boolean {
  return s.length > 0 && s !== "." && s !== ".." && !s.includes("\\") && !s.includes("\0");
}
function contained(base: string, parts: string[]): string | null {
  if (!parts.every(safeSegment)) return null;
  const root = resolve(base);
  const dest = resolve(root, ...parts);
  return dest === root || dest.startsWith(root + sep) ? dest : null;
}

/** 可执行指向的键名：未验签包里一律剥掉。 */
const EXECUTABLE_KEY = /(?:^|[-_])(?:exe|executable|binary|bin|command|cmd|shell|home|root|workspace|slot|cwd)(?:$|[-_])|(?:exe|executable|binary|home|root|workspace|slot|bin)Path$|Path$/i;

export function stripExecutablePointers(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripExecutablePointers);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (EXECUTABLE_KEY.test(key)) continue;
      out[key] = stripExecutablePointers(child);
    }
    return out;
  }
  return value;
}

type PlanItem =
  | { kind: "file"; entry: ArchiveEntry; dest: string }
  | { kind: "database"; entry: ArchiveEntry; which: "main" | "memory" }
  | { kind: "kv" | "secrets"; entry: ArchiveEntry }
  | { kind: "sessions"; entry: ArchiveEntry; file: string }
  | { kind: "skip"; entry: ArchiveEntry; reason: string };

const LEGACY_EXTERNAL: Record<string, Record<string, string>> = {
  "claude-code": { settings: ".claude", prompts: ".claude/commands", skills: ".claude/skills", memory: ".claude/memory" },
  codex: { settings: ".codex", prompts: ".codex/prompts", skills: ".codex/skills" },
  mcode: { settings: ".minimax", skills: ".minimax/skills", memory: ".minimax/memory" },
  antigravity: { settings: ".gemini/antigravity-cli" },
  "cc-haha": { settings: ".claude/cc-haha" },
};

export class BackupCenter {
  private readonly homeDir: string;
  private readonly now: () => string;
  private readonly jobs: BackupJob[] = [];
  private readonly listeners = new Set<(job: BackupJob) => void>();
  private readonly credentials: CredentialService;
  readonly signing: BackupSigning;
  /** 启动时按 journal 回滚的结果。没事为 null，出事明说。 */
  readonly startupRecovery: string | null;

  constructor(private readonly store: Store, private readonly deps: BackupDeps) {
    this.homeDir = deps.homeDir ?? homedir();
    this.now = deps.now ?? (() => new Date().toISOString());
    this.credentials = deps.credentials ?? new CredentialService(store, deps.dataDir);
    this.signing = new BackupSigning(deps.dataDir, this.credentials, this.now);
    this.sweepPartials();
    this.startupRecovery = this.recoverFromJournal();
  }

  subscribe(listener: (job: BackupJob) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  listPresets(): { builtin: { id: "settings" | "standard" | "full"; label: string; categories: BackupCategory[] }[]; user: UserBackupPreset[]; migration_note: string; own_fingerprint: string | null } {
    return {
      builtin: (["settings", "standard", "full"] as const).map((id) => ({
        id, label: localized(BUILTIN_PRESETS[id].label), categories: [...BUILTIN_PRESETS[id].categories],
      })),
      user: listUserPresets(this.store),
      migration_note: localized(MIGRATION_NOTE),
      own_fingerprint: this.signing.ownFingerprint(),
    };
  }

  saveUserPreset(input: { id?: string; name: string; categories: BackupCategory[] }): UserBackupPreset {
    return saveUserPreset(this.store, input, this.now);
  }
  deleteUserPreset(id: string): boolean { return deleteUserPreset(this.store, id); }

  listBackups(): BackupSummary[] {
    let names: string[] = [];
    try { names = readdirSync(this.backupsDir()); } catch { return []; }
    const ids = new Set<string>();
    for (const name of names) {
      const match = /^([0-9a-f-]{36})\.(?:zip|nxcbackup)$/i.exec(name);
      if (match?.[1] !== undefined) ids.add(match[1]);
    }
    const out: BackupSummary[] = [];
    for (const id of ids) {
      try { out.push(this.summarize(id)); } catch { /* 读不出的不列 */ }
    }
    out.sort((a, b) => (a.created_at === b.created_at ? (a.id < b.id ? 1 : -1) : a.created_at < b.created_at ? 1 : -1));
    return out;
  }

  getBackup(id: string): BackupSummary { return this.summarize(id); }

  deleteBackup(id: string): { removed: true } {
    const file = this.archivePath(id);
    rmSync(file, { force: true });
    rmSync(this.metaPath(id), { force: true });
    return { removed: true };
  }

  exportInfo(id: string): { filePath: string; filename: string } {
    const file = this.archivePath(id);
    return { filePath: file, filename: basename(file) };
  }

  private busyJob: "backup" | "restore" | null = null;

  async importBackup(sourcePath: string): Promise<BackupSummary> {
    const header = await readAnyHeader(sourcePath);
    const id = randomUUID();
    mkdirSync(this.backupsDir(), { recursive: true });
    const filename = `${id}.${header.format_version === 2 ? "zip" : "nxcbackup"}`;
    const dest = join(this.backupsDir(), filename);
    const partial = `${dest}.partial`;
    try {
      copyFileSync(sourcePath, partial);
      renameSync(partial, dest);
    } catch (error) {
      rmSync(partial, { force: true });
      throw error;
    }
    const manifest = header.manifest;
    const meta: BackupMeta = {
      id, filename, created_at: header.created_at, size_bytes: statSync(dest).size,
      format_version: header.format_version, encrypted: header.encrypted,
      contains_secrets: manifest === undefined ? null : manifest["contains_secrets"] === true,
      scope: null, preset_id: null, preset_label: null, include_sessions: null,
      harnesses: Array.isArray(manifest?.["harnesses"]) ? (manifest["harnesses"] as string[]) : null,
      imported: true,
      ...(header.fingerprint !== undefined ? { fingerprint: header.fingerprint } : {}),
    };
    writeFileSync(this.metaPath(id), JSON.stringify(meta));
    return this.toSummary(meta);
  }

  async createBackupJob(body: CreateBackupBody): Promise<BackupJob> {
    if (this.busyJob !== null) {
      throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, localized(loc(`当前已有${this.busyJob === "restore" ? "恢复" : "备份"}任务正在运行`, `A ${this.busyJob} job is already running`)), localized(loc("等当前任务结束后再发起", "Wait for the current job to finish first")));
    }
    const resolved = resolvePreset({
      preset: body.preset,
      ...(body.custom_categories !== undefined ? { custom_categories: body.custom_categories } : {}),
      ...(body.user_preset_id !== undefined ? { user_preset_id: body.user_preset_id } : {}),
    }, listUserPresets(this.store));
    const scope = this.normalizeScope(body.scope);
    const password = this.passwordFor(resolved, body.password);
    const backupId = randomUUID();
    this.busyJob = "backup";
    const job = this.enqueue({
      id: randomUUID(), kind: "backup", status: "queued", phase: null, progress_message: null,
      backup_id: backupId, created_at: this.now(), started_at: null, ended_at: null, error: null,
    });
    queueMicrotask(() => {
      void this.runBackupJob(job.id, backupId, scope, resolved, body.include_sessions === true, password, body.include_private_sessions === true)
        .finally(() => { if (this.busyJob === "backup") this.busyJob = null; });
    });
    return { ...job };
  }

  /** C18：外观/主题/置顶收回服务端，不然换机就丢。localStorage 只剩离线缓存。 */
  uiPreferences(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const key of ["ui.theme", "ui.appearance", "ui.pinned_sessions"]) {
      const raw = this.store.getKv(key);
      if (raw !== undefined) { try { out[key.slice(3)] = JSON.parse(raw); } catch { /* 坏值当没有 */ } }
    }
    return out;
  }
  setUiPreference(name: string, value: unknown): void {
    if (!["theme", "appearance", "pinned_sessions"].includes(name)) throw invalid(localized(loc(`不认识的界面偏好: ${name}`, `Unknown interface preference: ${name}`)));
    if (name === "appearance" && !uiAppearanceSchema.safeParse(value).success) {
      throw invalid(localized(loc("外观偏好格式有误，请检查动效和音量范围", "Invalid appearance settings. Check the motion and volume ranges.")));
    }
    this.store.setKv(`ui.${name}`, JSON.stringify(value), this.now());
  }

  listJobs(): BackupJob[] { return [...this.jobs]; }
  getJob(id: string): BackupJob {
    const job = this.jobs.find((j) => j.id === id);
    if (job === undefined) throw new HttpError(ERROR_CODES.BACKUP_JOB_NOT_FOUND, localized(loc(`找不到备份任务: ${id}`, `Backup job not found: ${id}`)));
    return { ...job };
  }

  async previewRestore(id: string, opts: { password?: string | undefined; trust_signer_fingerprint?: string | undefined; acknowledge_unverified?: boolean | undefined }): Promise<RestorePreview> {
    const opened = await readArchiveAny(this.archivePath(id), opts.password === undefined ? {} : { password: opts.password });
    const verdict = this.judge(opened, opts, "preview");
    return this.buildPreview(id, opened, verdict);
  }

  async createRestoreJob(id: string, opts: { password?: string | undefined; confirm: boolean; strategy?: "replace" | "merge" | undefined; trust_signer_fingerprint?: string | undefined; acknowledge_unverified?: boolean | undefined }): Promise<BackupJob> {
    if (opts.confirm !== true) throw invalid(localized(loc("恢复必须显式确认", "Restoring needs explicit confirmation")));
    if (this.busyJob !== null) {
      throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, localized(loc(`当前已有${this.busyJob === "restore" ? "恢复" : "备份"}任务正在运行`, `A ${this.busyJob} job is already running`)), localized(loc("等当前任务结束后再发起", "Wait for the current job to finish first")));
    }
    // C2：签名判定管包可不可信，执行策略管这台机器现在许不许恢复。
    gateExecution(this.store, { action: "backup_restore", actor: "owner", objectKind: "backup", objectId: id, confirmed: opts.confirm, detail: { strategy: opts.strategy ?? "replace" } });
    this.busyJob = "restore";
    try {
      const opened = await readArchiveAny(this.archivePath(id), opts.password === undefined ? {} : { password: opts.password });
      const verdict = this.judge(opened, opts, "restore");
      const job = this.enqueue({
        id: randomUUID(), kind: "restore", status: "queued", phase: null, progress_message: null,
        backup_id: id, created_at: this.now(), started_at: null, ended_at: null, error: null,
      });
      queueMicrotask(() => {
        void this.runRestoreJob(job.id, opened, verdict, opts.strategy)
          .finally(() => { if (this.busyJob === "restore") this.busyJob = null; });
      });
      return { ...job };
    } catch (error) {
      this.busyJob = null;
      throw error;
    }
  }

  /** 信任判定。preview 允许显式确认后看未验签包，restore 不允许（旧包除外且剥指向）。 */
  private judge(opened: OpenedArchive, opts: { trust_signer_fingerprint?: string | undefined; acknowledge_unverified?: boolean | undefined }, mode: "preview" | "restore"): SignatureVerdict | { status: "legacy"; fingerprint: null } {
    if (opened.format_version === 1) {
      if (mode === "restore" && opts.acknowledge_unverified !== true) {
        throw new HttpError(ERROR_CODES.BACKUP_SIGNATURE_INVALID,
          localized(loc("这是旧格式备份，没有签名，没法证明它没被改过", "This is an old-format backup with no signature, so there's no way to prove it hasn't been changed")),
          localized(loc("确认是你自己的包之后，显式勾选「我知道风险」才能恢复；恢复时 exe 路径、槽位、工作区这类可执行指向会全剥掉。", "Once you're sure it's your own package, tick “I understand the risk” to restore it. Executable pointers like exe paths, slots and workspaces all get stripped during the restore.")));
      }
      return { status: "legacy", fingerprint: null };
    }
    let verdict = this.signing.verdict(opened.signature);
    if (verdict.status === "unknown" && opts.trust_signer_fingerprint !== undefined && opened.signature !== null) {
      this.signing.trust(opened.signature, opts.trust_signer_fingerprint);
      verdict = this.signing.verdict(opened.signature);
    }
    if (verdict.status === "unknown") {
      throw new HttpError(ERROR_CODES.BACKUP_SIGNER_UNTRUSTED,
        localized(loc("这台机器没见过这个备份的签名者", "This machine has never seen this backup's signer")),
        localized(loc(`包的指纹是 ${verdict.fingerprint}。去源机器的备份页核对本机指纹，对得上再确认信任；对不上就别恢复。`, `The package fingerprint is ${verdict.fingerprint}. Compare it with the local fingerprint on the source machine's backup page; trust it only if they match, and don't restore it if they don't.`)),
        { fingerprint: verdict.fingerprint });
    }
    if (verdict.status === "invalid") {
      if (mode === "preview" && opts.acknowledge_unverified === true) return verdict;
      throw new HttpError(ERROR_CODES.BACKUP_SIGNATURE_INVALID,
        localized(loc(`备份签名验不过：${verdict.reason}`, `The backup signature doesn't verify: ${verdict.reason}`)),
        mode === "preview"
          ? localized(loc("显式勾选「我知道风险」可以隔离预览看结构，但这个包应用不了。", "Ticking “I understand the risk” lets you preview the structure in isolation, but this package can't be applied."))
          : localized(loc("未验签的包不许恢复。隔离预览可以看结构，应用不行——这是防「别人发个配置包、恢复后跑攻击者 exe」的那道闸。", "Unverified packages don't get restored. The isolated preview can show the structure, but applying it is out — that's the gate against someone sending a configuration package that runs an attacker's exe after you restore it.")),
        { fingerprint: verdict.fingerprint });
    }
    return verdict;
  }

  private backupsDir(): string { return join(this.deps.dataDir, "backups"); }

  /** id 是服务端生成的标识符：先校验形状、再查目录里真有这个文件，才拼路径。 */
  private archivePath(id: string): string {
    if (!BACKUP_ID_RE.test(id)) throw notFound(id);
    let names: string[] = [];
    try { names = readdirSync(this.backupsDir()); } catch { throw notFound(id); }
    const name = names.find((n) => n === `${id}.zip` || n === `${id}.nxcbackup`);
    if (name === undefined) throw notFound(id);
    return join(this.backupsDir(), name);
  }

  private metaPath(id: string): string {
    if (!BACKUP_ID_RE.test(id)) throw notFound(id);
    return join(this.backupsDir(), `${id}.meta.json`);
  }

  private sweepPartials(): void {
    try {
      for (const name of readdirSync(this.backupsDir())) {
        if (name.endsWith(".partial")) rmSync(join(this.backupsDir(), name), { force: true });
      }
    } catch { /* 目录不存在 */ }
  }

  private normalizeScope(scope: CreateBackupBody["scope"]): { mode: "all" | "harnesses"; harnesses: string[] } {
    if (scope.mode === "all") return { mode: "all", harnesses: [...CATALOG_IDS] };
    const harnesses: string[] = [];
    for (const id of scope.harnesses) {
      if (!CATALOG_SET.has(id)) throw invalid(localized(loc(`未知的执行器: ${id}`, `Unknown executor: ${id}`)));
      if (!harnesses.includes(id)) harnesses.push(id);
    }
    if (harnesses.length === 0) throw invalid(localized(loc("至少选择一个执行器", "Pick at least one executor")));
    return { mode: "harnesses", harnesses };
  }

  private passwordFor(resolved: ResolvedPreset, password: string | undefined): string | undefined {
    const given = password !== undefined && password.length > 0;
    if (resolved.requires_password && !given) {
      throw new HttpError(ERROR_CODES.BACKUP_PASSWORD_REQUIRED, localized(loc("该备份包含密钥，必须设置密码", "That backup contains secrets, so it needs a password")), localized(loc("带 Key 必须设密码，没得商量。忘记密码将永久无法恢复。", "Anything carrying keys needs a password, no exceptions. Forget the password and it can never be restored.")));
    }
    if (given && [...(password as string)].length < 8) {
      throw new HttpError(ERROR_CODES.BACKUP_WEAK_PASSWORD, localized(loc("密码至少 8 个字符", "The password needs at least 8 characters")), localized(loc("请使用更长的密码", "Use a longer password")));
    }
    return given ? password : undefined;
  }

  private enqueue(job: BackupJob): BackupJob {
    this.jobs.push(job);
    while (this.jobs.length > MAX_JOBS) {
      const oldest = this.jobs.findIndex((j) => j.status !== "queued" && j.status !== "running");
      if (oldest === -1) break;
      this.jobs.splice(oldest, 1);
    }
    this.emit(job);
    return job;
  }
  private patch(id: string, patch: Partial<BackupJob>): BackupJob {
    const job = this.jobs.find((j) => j.id === id);
    if (job === undefined) throw new Error(localized(loc(`内部错误：任务不存在 ${id}`, `Internal error: job ${id} doesn't exist`)));
    Object.assign(job, patch);
    this.emit(job);
    return job;
  }
  private emit(job: BackupJob): void {
    for (const listener of this.listeners) { try { listener({ ...job }); } catch { /* 监听方出错不影响任务 */ } }
  }
  private fail(jobId: string, error: unknown): void {
    this.patch(jobId, {
      status: "failed", ended_at: this.now(),
      error: {
        code: error instanceof HttpError ? error.code : ERROR_CODES.INTERNAL_ERROR,
        message: error instanceof Error ? error.message : localized(loc("备份任务失败", "The backup job failed")),
        hint: error instanceof HttpError ? error.hint : null,
      },
    });
  }

  private async runBackupJob(
    jobId: string, backupId: string,
    scope: { mode: "all" | "harnesses"; harnesses: string[] },
    preset: ResolvedPreset, includeSessions: boolean, password: string | undefined,
    includePrivateSessions = false,
  ): Promise<void> {
    const partial = join(this.backupsDir(), `${backupId}.partial`);
    try {
      this.patch(jobId, { status: "running", phase: "collecting", progress_message: localized(loc("正在采集并扫描秘密", "Collecting and scanning for secrets")), started_at: this.now() });
      const collected = await collectBackup({
        store: this.store, dataDir: this.deps.dataDir, homeDir: this.homeDir,
        scope, preset, include_sessions: includeSessions,
        excluded_session_ids: includePrivateSessions ? new Set<string>() : (this.deps.privateSessionIds?.() ?? new Set<string>()),
        credentials: this.credentials,
        exclude_credential_ref: this.signing.ownCredentialRef(),
        now: this.now,
      });
      // 内容决定密码，不信类别：扫出秘密且没密码，整个备份失败。
      if (collected.contains_secrets && password === undefined) {
        throw new HttpError(ERROR_CODES.BACKUP_PASSWORD_REQUIRED, localized(loc("采集内容里扫到了 API Key，这个包必须设密码", "The scan found API keys in the collected content, so this package needs a password")), null);
      }
      if (password === undefined) {
        for (const file of collected.files) {
          const hits = residualSecretPatterns(file.data);
          if (hits.length > 0) {
            throw new HttpError(ERROR_CODES.BACKUP_NOT_ALLOWED,
              localized(loc(`成品复扫在 ${file.path} 里还发现 ${hits.join("/")} 形态的秘密，备份已中止`, `The final rescan still found secrets shaped like ${hits.join("/")} in ${file.path}, so the backup stopped`)),
              localized(loc("这是扫描器的洞，不是你的问题。把这个路径报出来，别绕过去。", "That's a hole in the scanner, not your problem. Report this path instead of working around it.")));
          }
        }
      }
      this.patch(jobId, { phase: "writing", progress_message: localized(loc("正在写入并签名", "Writing and signing")) });
      mkdirSync(this.backupsDir(), { recursive: true });
      const result = await writeArchiveV2(partial, {
        manifest: collected.manifest,
        entries: collected.files,
        ...(password !== undefined ? { password } : {}),
        signer: this.signing.signer(),
      });
      const filename = `${backupId}.zip`;
      renameSync(partial, join(this.backupsDir(), filename));
      const meta: BackupMeta = {
        id: backupId, filename, created_at: collected.manifest.created_at,
        size_bytes: statSync(join(this.backupsDir(), filename)).size,
        format_version: 2, encrypted: result.encrypted,
        contains_secrets: collected.contains_secrets, scope,
        preset_id: preset.preset_id, preset_label: preset.label,
        include_sessions: collected.manifest["include_sessions"] === true,
        harnesses: scope.harnesses, fingerprint: result.fingerprint,
      };
      writeFileSync(this.metaPath(backupId), JSON.stringify(meta));
      const redactedList = collected.manifest["redacted_secrets"];
      const redacted = Array.isArray(redactedList) ? redactedList.length : 0;
      this.patch(jobId, {
        phase: "done", status: "succeeded", ended_at: this.now(),
        progress_message: redacted > 0 ? localized(loc(`备份完成（${redacted} 处秘密已遮盖，清单里列了位置）`, `Backup complete (${redacted} secrets redacted; the manifest lists where)`)) : localized(loc("备份完成", "Backup complete")),
      });
    } catch (error) {
      rmSync(partial, { force: true });
      this.fail(jobId, error);
    }
  }

  /** 条目 → 落点。预览和应用共用同一份计划，免得预览说的和真做的不一样。 */
  private plan(opened: OpenedArchive): PlanItem[] {
    const slots = readDshSlots(this.deps.dataDir);
    return opened.entries.map((entry) => this.planEntry(entry, opened.format_version, slots));
  }

  private planEntry(entry: ArchiveEntry, version: number, slots: ReturnType<typeof readDshSlots>): PlanItem {
    const parts = entry.path.split("/");
    const skip = (reason: string): PlanItem => ({ kind: "skip", entry, reason });
    if (parts[0] !== "payload") return skip(localized(loc("不认识的条目", "Unrecognized entry")));
    if (entry.path === "payload/secrets/secrets.json") return { kind: "secrets", entry };
    if (entry.path === "payload/database/nexuscore.json") return { kind: "database", entry, which: "main" };
    if (entry.path === "payload/database/nexusmemory.json") return { kind: "database", entry, which: "memory" };
    if (entry.path === "payload/app_settings/kv.json") return { kind: "kv", entry };
    if (parts[1] === "sessions" && parts.length === 4) return { kind: "sessions", entry, file: parts[3]! };
    if (parts[1] === "secrets") return skip(localized(loc("旧格式的秘密碎片没法安全对回凭据引用，不恢复；请重新填 Key", "Secret fragments from the old format can't be matched back to credential references safely, so they aren't restored; enter the keys again")));
    if (parts[1] === "memory-views") {
      // 只收 views/ 下的 Markdown：记忆目录其余部分是数据库本体，
      // 走 payload/database 的 JSON，不许一个包直接把 .sqlite 写回来。
      const rel = parts.slice(2);
      if (rel.length === 0 || !rel[rel.length - 1]!.endsWith(".md")) {
        return skip(localized(loc("记忆视图里只恢复 Markdown", "Only Markdown is restored inside memory views")));
      }
      const dest = contained(join(this.deps.dataDir, "memory", "views"), rel);
      return dest === null ? skip(localized(loc("路径不安全", "Unsafe path"))) : { kind: "file", entry, dest };
    }
    if (parts[1] === "managed") {
      const rel = parts.slice(2);
      // 受管目录也不是什么都能写：备份自己、凭据库、信任记录、数据库文件全挡。
      if (["backups", "credentials", "runtime", "memory"].includes(rel[0] ?? "") ||
          rel.some((p) => ["backup-trust.json", "nexuscore.db", "nexuscore.db-wal", "nexuscore.db-shm", "nexuscore.db-journal", "slots.json"].includes(p))) {
        return skip(localized(loc("受管目录里的保护区，不从备份写回", "A protected area inside the managed directory; backups don't write it back")));
      }
      const dest = contained(this.deps.dataDir, rel);
      return dest === null ? skip(localized(loc("路径不安全", "Unsafe path"))) : { kind: "file", entry, dest };
    }
    if (parts[1] === "external") {
      const harness = parts[2] ?? "";
      if (!CATALOG_SET.has(harness)) {
        return skip(localized(loc(`未知的执行器外部目录: ${harness}`, `Unknown harness external directory: ${harness}`)));
      }
      const base = harness === "hermes" ? hermesHome(this.homeDir, this.deps.dataDir) : this.homeDir;
      const dest = contained(base, parts.slice(3));
      return dest === null ? skip(localized(loc("路径不安全", "Unsafe path"))) : { kind: "file", entry, dest };
    }
    if (parts[1] === "dsh-plugins") {
      if (parts[2] === "manifest.json") return skip(localized(loc("插件清单只作重装提示", "The plugin list is only a reinstall prompt")));
      const [slotId, profile, ...rel] = parts.slice(2);
      const slot = slots.find((s) => s.id === slotId);
      if (slot === undefined || profile === undefined || !safeSegment(profile)) return skip(localized(loc(`本机没有 dsh 槽位 ${slotId ?? "?"} 或 profile 名不合法`, `This machine has no dsh slot ${slotId ?? "?"} or the profile name is invalid`)));
      const dest = contained(join(slot.dshHome, "profiles", profile), rel);
      return dest === null ? skip(localized(loc("路径不安全", "Unsafe path"))) : { kind: "file", entry, dest };
    }
    if (version === 1 && parts[1] === "harness") {
      const harness = parts[2] ?? "";
      const category = parts[3] ?? "";
      if (harness === "dsh" && category === "plugins") {
        if (parts[4] === "manifest.json") return skip(localized(loc("插件清单只作重装提示", "The plugin list is only a reinstall prompt")));
        const [slotId, profile, ...rel] = parts.slice(4);
        const slot = slots.find((s) => s.id === slotId);
        if (slot === undefined || profile === undefined || !safeSegment(profile)) return skip(localized(loc(`本机没有 dsh 槽位 ${slotId ?? "?"} 或 profile 名不合法`, `This machine has no dsh slot ${slotId ?? "?"} or the profile name is invalid`)));
        const inner = rel[0] === "profiles" && rel[1] === profile ? rel.slice(2) : rel;
        const dest = contained(join(slot.dshHome, "profiles", profile), inner);
        return dest === null ? skip(localized(loc("路径不安全", "Unsafe path"))) : { kind: "file", entry, dest };
      }
      if (category === "settings" && parts.length === 5) {
        const file = parts[4]!;
        if (file === "slots.json") return skip(localized(loc("槽位表是本机安装状态", "The slot table is this machine's install state")));
        if (file === "config.json") {
          const dest = contained(this.deps.dataDir, ["harness", harness, file]);
          return dest === null ? skip(localized(loc("路径不安全", "Unsafe path"))) : { kind: "file", entry, dest };
        }
        const base = harness === "hermes" ? hermesHome(this.homeDir, this.deps.dataDir)
          : LEGACY_EXTERNAL[harness]?.["settings"] !== undefined ? join(this.homeDir, ...LEGACY_EXTERNAL[harness]!["settings"]!.split("/")) : null;
        if (base === null) return skip(localized(loc("旧包里这家的外部设置没有已知落点", "This harness's external settings in the old package have no known destination")));
        const dest = contained(base, [file]);
        return dest === null ? skip(localized(loc("路径不安全", "Unsafe path"))) : { kind: "file", entry, dest };
      }
      const baseRel = harness === "hermes"
        ? ({ skills: "skills", memory: "memories" } as Record<string, string>)[category]
        : LEGACY_EXTERNAL[harness]?.[category];
      if (baseRel === undefined) return skip(localized(loc(`旧包里 ${harness}/${category} 没有已知落点`, `${harness}/${category} in the old package has no known destination`)));
      const base = harness === "hermes" ? join(hermesHome(this.homeDir, this.deps.dataDir), baseRel) : join(this.homeDir, ...baseRel.split("/"));
      const dest = contained(base, parts.slice(4));
      return dest === null ? skip(localized(loc("路径不安全", "Unsafe path"))) : { kind: "file", entry, dest };
    }
    return skip(localized(loc("不认识的条目", "Unrecognized entry")));
  }

  /* ---------- 快照与回滚（NEW-024：危险操作前快照，本地限量轮转） ---------- */

  private snapshotsDir(): string { return join(this.backupsDir(), ".snapshots"); }
  private journalPath(): string { return join(this.backupsDir(), ".restore-journal.json"); }
  private memoryFile(): string { return join(this.deps.dataDir, "memory", "memory.sqlite3"); }

  private takeSnapshot(plan: PlanItem[]): string {
    const id = `${this.now().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
    const dir = join(this.snapshotsDir(), id);
    mkdirSync(join(dir, "files"), { recursive: true, mode: 0o700 });
    const files: { dest: string; stored: string | null }[] = [];
    plan.filter((p) => p.kind === "file").forEach((item, index) => {
      const dest = (item as { dest: string }).dest;
      if (existsSync(dest)) {
        writeFileSync(join(dir, "files", String(index)), readFileSync(dest), { mode: 0o600 });
        files.push({ dest, stored: String(index) });
      } else files.push({ dest, stored: null });
    });
    // 整库导出不扫秘密：快照只在本机、0600、限量轮转，它就是回滚的原样。
    writeFileSync(join(dir, "nexuscore.json"), JSON.stringify(snapshotDatabase(this.store.db, "nexuscore-database", { now: this.now })), { mode: 0o600 });
    const memory = snapshotMemoryFile(this.memoryFile(), { now: this.now });
    if (memory !== null) writeFileSync(join(dir, "nexusmemory.json"), JSON.stringify(memory), { mode: 0o600 });
    writeFileSync(join(dir, "snapshot.json"), JSON.stringify({ files, memory_existed: memory !== null, taken_at: this.now() }), { mode: 0o600 });
    // 轮转：只留最近几份。
    const all = readdirSync(this.snapshotsDir()).sort();
    for (const old of all.slice(0, Math.max(0, all.length - MAX_SNAPSHOTS))) {
      if (old !== id) rmSync(join(this.snapshotsDir(), old), { recursive: true, force: true });
    }
    return dir;
  }

  private rollback(dir: string, credentialBackup?: Map<string, string | null>): void {
    const meta = JSON.parse(readFileSync(join(dir, "snapshot.json"), "utf8")) as {
      files: { dest: string; stored: string | null }[]; memory_existed: boolean;
    };
    for (const file of meta.files) {
      if (file.stored === null) rmSync(file.dest, { force: true });
      else {
        mkdirSync(dirname(file.dest), { recursive: true });
        writeFileSync(file.dest, readFileSync(join(dir, "files", file.stored)));
      }
    }
    restoreDatabase(this.store.db, JSON.parse(readFileSync(join(dir, "nexuscore.json"), "utf8")) as DatabaseDump, "replace");
    if (meta.memory_existed) {
      const db = new DatabaseSync(this.memoryFile());
      try { restoreDatabase(db, JSON.parse(readFileSync(join(dir, "nexusmemory.json"), "utf8")) as DatabaseDump, "replace"); }
      finally { db.close(); }
    } else {
      rmSync(this.memoryFile(), { force: true });
      rmSync(`${this.memoryFile()}-wal`, { force: true });
      rmSync(`${this.memoryFile()}-shm`, { force: true });
    }
    // 凭据原值只在内存里留着（不落快照文件）。进程死了这半边回不去，
    // journal 恢复会在报告里明说，让用户核对 Key。
    if (credentialBackup !== undefined) {
      for (const [ref, old] of credentialBackup) {
        if (old === null) this.credentials.destroy(ref);
        else this.credentials.restore(ref, old);
      }
    }
  }

  private recoverFromJournal(): string | null {
    if (!existsSync(this.journalPath())) return null;
    try {
      const journal = JSON.parse(readFileSync(this.journalPath(), "utf8")) as { snapshot: string; started_at: string };
      this.rollback(journal.snapshot);
      rmSync(this.journalPath(), { force: true });
      return localized(loc(`上次恢复中途进程没了（${journal.started_at}），启动时已按快照整体回滚；凭据库那半边没法自动核对，建议看一眼各家 Key 还在不在。`, `The process died partway through the last restore (${journal.started_at}), so startup rolled everything back from the snapshot. The credential-store half can't be checked automatically — take a look at whether each harness's keys are still there.`));
    } catch (error) {
      return localized(loc(`恢复 journal 在，但回滚失败了：${error instanceof Error ? error.message : "未知"}。快照还在 ${this.snapshotsDir()}，别删。`, `The restore journal is there but the rollback failed: ${error instanceof Error ? error.message : "unknown"}. The snapshot is still in ${this.snapshotsDir()} — don't delete it.`));
    }
  }

  private async runRestoreJob(
    jobId: string, opened: OpenedArchive,
    verdict: SignatureVerdict | { status: "legacy"; fingerprint: null },
    strategyInput?: "replace" | "merge" | undefined,
  ): Promise<void> {
    const plan = this.plan(opened);
    const hasDatabase = plan.some((p) => p.kind === "database");
    const strategy = strategyInput ?? (hasDatabase ? "replace" : "merge");
    let snapshot: string | null = null;
    const credentialBackup = new Map<string, string | null>();
    let phase = localized(loc("快照", "snapshot"));
    try {
      this.patch(jobId, { status: "running", phase: "pre_backup", progress_message: localized(loc("恢复前自动快照", "Automatic snapshot before restore")), started_at: this.now() });
      // 秘密清单先解析，凭据库锁着就在动手前失败。
      const secretsItem = plan.find((p) => p.kind === "secrets");
      const secrets = secretsItem === undefined ? { substitutions: {} as Record<string, string>, credentials: [] as { ref: string; value: string }[] }
        : JSON.parse(secretsItem.entry.data.toString("utf8")) as { substitutions: Record<string, string>; credentials: { ref: string; value: string }[] };
      for (const cred of secrets.credentials) credentialBackup.set(cred.ref, this.credentials.resolve(cred.ref));
      snapshot = this.takeSnapshot(plan);
      mkdirSync(this.backupsDir(), { recursive: true });
      writeFileSync(this.journalPath(), JSON.stringify({ snapshot, started_at: this.now() }), { mode: 0o600 });
      this.deps.onRestoreStep?.("journal_written");
      this.patch(jobId, { phase: "applying", progress_message: localized(loc("正在恢复", "Restoring")) });

      const legacy = verdict.status === "legacy";
      const prepare = (entry: ArchiveEntry): Buffer => {
        let data = applySubstitutions(entry.data, secrets.substitutions);
        if (legacy && entry.path.endsWith(".json")) {
          try { data = Buffer.from(JSON.stringify(stripExecutablePointers(JSON.parse(data.toString("utf8"))), null, 2), "utf8"); }
          catch { /* 坏 JSON 原样？不行——未验签的坏配置不落地 */ throw new Error(localized(loc(`旧包里的 ${entry.path} 不是合法 JSON，未验签内容不落地`, `${entry.path} in the old package isn't valid JSON, and unverified content doesn't land on disk`))); }
        }
        return data;
      };

      let filesWritten = 0;
      phase = localized(loc("文件", "files"));
      for (const item of plan) {
        if (item.kind !== "file") continue;
        mkdirSync(dirname(item.dest), { recursive: true });
        writeFileSync(item.dest, prepare(item.entry));
        filesWritten += 1;
      }
      this.deps.onRestoreStep?.("files_applied");
      phase = localized(loc("应用设置与会话", "app settings and sessions"));
      for (const item of plan) {
        if (item.kind === "kv") this.applyKv(prepare(item.entry), legacy);
        if (item.kind === "sessions") {
          try { this.applySessions(item.file, prepare(item.entry), legacy); }
          catch (e) { throw new Error(localized(loc(`${item.file} 恢复失败：${e instanceof Error ? e.message : "未知"}`, `${item.file} failed to restore: ${e instanceof Error ? e.message : "unknown"}`))); }
        }
      }
      const reports: string[] = [];
      phase = localized(loc("数据库", "database"));
      for (const item of plan) {
        if (item.kind !== "database") continue;
        const dump = JSON.parse(prepare(item.entry).toString("utf8")) as DatabaseDump;
        if (item.which === "main") {
          const r = restoreDatabase(this.store.db, dump, strategy);
          reports.push(localized(loc(`主库 ${r.tables.length} 张表/${r.tables.reduce((n, t) => n + t.rows, 0)} 行`, `Main database: ${r.tables.length} tables / ${r.tables.reduce((n, t) => n + t.rows, 0)} rows`)));
          if (r.paused_missions > 0 || r.paused_schedules > 0) reports.push(localized(loc(`${r.paused_missions} 个使命和 ${r.paused_schedules} 条唤醒已暂停，确认环境和凭据后再逐个启用`, `${r.paused_missions} missions and ${r.paused_schedules} wake-ups are paused; enable them one by one after confirming the environment and credentials`)));
          if (r.held_queue_items > 0) reports.push(localized(loc(`${r.held_queue_items} 条排队消息已暂停，确认环境后点继续发送`, `${r.held_queue_items} queued messages are held; press continue after confirming the environment`)));
          for (const s of r.skipped) reports.push(localized(loc(`跳过表 ${s.table}（${s.reason}）`, `Skipped table ${s.table} (${s.reason})`)));
        } else {
          mkdirSync(dirname(this.memoryFile()), { recursive: true });
          const db = new DatabaseSync(this.memoryFile());
          try {
            const r = restoreDatabase(db, dump, strategy);
            reports.push(localized(loc(`NexusMemory ${r.tables.length} 张表/${r.tables.reduce((n, t) => n + t.rows, 0)} 行`, `NexusMemory: ${r.tables.length} tables / ${r.tables.reduce((n, t) => n + t.rows, 0)} rows`)));
          } finally { db.close(); }
        }
      }
      phase = localized(loc("凭据", "credentials"));
      for (const cred of secrets.credentials) this.credentials.restore(cred.ref, cred.value);

      rmSync(this.journalPath(), { force: true });
      const skipped = plan.filter((p) => p.kind === "skip") as { entry: ArchiveEntry; reason: string }[];
      const relogin = (opened.manifest["relogin_required"] as { harness_id: string }[] | undefined) ?? [];
      const bits = [localized(loc(`恢复完成：${filesWritten} 个文件`, `Restore complete: ${filesWritten} files`)), ...reports];
      if (secrets.credentials.length > 0) bits.push(localized(loc(`${secrets.credentials.length} 把 API Key 已进本机凭据库`, `${secrets.credentials.length} API keys are in this machine's credential store`)));
      if (skipped.length > 0) bits.push(localized(loc(`${skipped.length} 项跳过（${[...new Set(skipped.map((s) => s.reason))].slice(0, 3).join("；")}）`, `${skipped.length} items skipped (${[...new Set(skipped.map((s) => s.reason))].slice(0, 3).join("; ")})`)));
      if (relogin.length > 0) bits.push(localized(loc(`${[...new Set(relogin.map((r) => r.harness_id))].join("/")} 需要走官方重新登录`, `${[...new Set(relogin.map((r) => r.harness_id))].join("/")} need an official sign-in again`)));
      this.patch(jobId, { phase: "done", status: "succeeded", ended_at: this.now(), progress_message: bits.join(localized(loc("。", ". "))) });
    } catch (error) {
      let rollbackNote = "";
      if (snapshot !== null) {
        try {
          this.rollback(snapshot, credentialBackup);
          rmSync(this.journalPath(), { force: true });
          rollbackNote = localized(loc(`。卡在「${phase}」，已整体回滚到恢复前快照，没有半套数据`, `. It got stuck at “${phase}” and everything rolled back to the pre-restore snapshot; there's no half-restored data`));
        } catch (rollbackError) {
          rollbackNote = localized(loc(`。卡在「${phase}」，而且回滚也失败了（${rollbackError instanceof Error ? rollbackError.message : "未知"}）——快照在 ${snapshot}，journal 还在，重启会再试`, `. It got stuck at “${phase}” and the rollback failed too (${rollbackError instanceof Error ? rollbackError.message : "unknown"}) — the snapshot is in ${snapshot}, the journal is still there, and a restart will try again`));
        }
      }
      const message = localized(loc(`${error instanceof Error ? error.message : "恢复失败"}${rollbackNote}`, `${error instanceof Error ? error.message : "The restore failed"}${rollbackNote}`));
      this.fail(jobId, error instanceof HttpError ? new HttpError(error.code, message, error.hint) : new Error(message));
    }
  }

  private applyKv(data: Buffer, legacy: boolean): void {
    const parsed = JSON.parse(data.toString("utf8")) as { entries?: unknown };
    if (!Array.isArray(parsed.entries)) return;
    for (const entry of parsed.entries) {
      if (entry === null || typeof entry !== "object") continue;
      const row = entry as { key?: unknown; value?: unknown; updated_at?: unknown };
      if (typeof row.key !== "string" || typeof row.value !== "string") continue;
      if (legacy && EXECUTABLE_KEY.test(row.key)) continue;
      this.store.restoreUpsertKv(row.key, row.value, typeof row.updated_at === "string" ? row.updated_at : this.now());
    }
  }

  private applySessions(file: string, data: Buffer, legacy: boolean): void {
    for (const line of data.toString("utf8").split(/\r?\n/)) {
      if (line.trim() === "") continue;
      const row = JSON.parse(line) as Record<string, unknown>;
      if (file === "sessions.ndjson") {
        // 未验签包的工作区和槽位指向不许落地；验签包也明说路径可能对不上。
        if (legacy) { row["workspace_path"] = null; row["harness_slot"] = null; }
        if (row["status"] === "running") row["status"] = "idle";
        this.store.restoreUpsertSession(row as never);
      } else if (file === "turns.ndjson") this.store.restoreUpsertTurn(row as never);
      else if (file === "events.ndjson") {
        if (typeof row["session_id"] !== "string" || typeof row["ts"] !== "string" || typeof row["type"] !== "string") continue;
        this.store.restoreAppendEvent({
          session_id: row["session_id"],
          turn_id: typeof row["turn_id"] === "string" ? row["turn_id"] : null,
          ts: row["ts"], type: row["type"],
          data_json: typeof row["data_json"] === "string" ? row["data_json"] : JSON.stringify(row["data_json"] ?? {}),
        });
      }
    }
  }

  private async buildPreview(
    id: string, opened: OpenedArchive,
    verdict: SignatureVerdict | { status: "legacy"; fingerprint: null },
  ): Promise<RestorePreview> {
    const manifest = opened.manifest;
    const plan = this.plan(opened);
    const counts = new Map<string, { harness_id: string; category: string; files: number }>();
    for (const declared of manifest.entries) {
      const harness_id = declared.harness_id ?? declared.path.split("/")[2] ?? "app";
      const category = declared.category ?? declared.path.split("/")[1] ?? "settings";
      const key = `${harness_id}\0${category}`;
      const existing = counts.get(key);
      if (existing === undefined) counts.set(key, { harness_id, category, files: 1 });
      else existing.files += 1;
    }
    const preset = manifest["preset"] as Record<string, unknown> | undefined;
    const dshPlugins = Array.isArray(manifest["dsh_plugins"]) ? (manifest["dsh_plugins"] as RestorePreview["dsh_plugins"]) : [];
    const harnesses = Array.isArray(manifest["harnesses"]) ? (manifest["harnesses"] as string[]) : [];
    let installed: string[];
    try {
      installed = this.deps.installedHarnesses !== undefined
        ? await this.deps.installedHarnesses()
        : CATALOG_IDS.filter((h) => existsSync(join(this.deps.dataDir, "harness", h, "config.json")) || existsSync(join(this.deps.dataDir, "harness", h, "slots.json")));
    } catch { installed = []; }
    const withContent = new Set([...counts.values()].map((c) => c.harness_id));
    const missing = harnesses.filter((h) => h !== "mock" && withContent.has(h) && !installed.includes(h));
    const warnings: string[] = [];
    if (verdict.status === "legacy") warnings.push(localized(loc("旧格式包没有签名：显式确认后才能恢复，exe 路径、槽位、工作区指向会全剥掉，旧秘密碎片不恢复。", "Old-format packages have no signature: restoring takes explicit confirmation, exe paths, slots and workspace pointers all get stripped, and old secret fragments aren't restored.")));
    if (verdict.status === "invalid") warnings.push(localized(loc("签名验不过，这是隔离预览——只能看，这个包应用不了。", "The signature doesn't verify, so this is an isolated preview — look only, this package can't be applied.")));
    if (missing.length > 0) warnings.push(localized(loc(`本机没装 ${missing.join("/")}：它们的设置和实例会恢复进来，但暂时不可用，装上之后就能用。`, `This machine doesn't have ${missing.join("/")} installed. Their settings and instances restore anyway but stay unavailable until you install them.`)));
    if (manifest["platform"] !== undefined && manifest["platform"] !== process.platform) {
      warnings.push(localized(loc(`源机器是 ${String(manifest["platform"])}，本机是 ${process.platform}：工作区绝对路径和盘符大概率对不上，会话打开时按提示改路径。`, `The source machine is ${String(manifest["platform"])} and this one is ${process.platform}: absolute workspace paths and drive letters probably won't line up, so fix paths as prompted when you open sessions.`)));
    }
    const hasDatabase = plan.some((p) => p.kind === "database");
    if (hasDatabase) warnings.push(localized(loc("使命和唤醒恢复后一律暂停，确认环境和凭据后再逐个启用——不会一恢复就自动开跑。", "Missions and wake-ups always come back paused. Confirm the environment and credentials, then enable them one by one — nothing starts running on its own right after a restore.")));
    warnings.push(localized(loc("dsh 插件按清单提示重新安装；本版本不会自动联网下载。", "dsh plugins get reinstalled from the manifest's prompts; this version won't download anything automatically.")));
    warnings.push(localized(loc("恢复前会自动快照，失败整体回滚。OAuth 登录态不在包里，相关执行器要走官方重新登录。", "NexusCore snapshots the current state first and rolls everything back if the restore fails. OAuth sign-ins aren't in the package, so those executors need an official sign-in again.")));
    const files = plan.filter((p) => p.kind === "file") as { dest: string }[];
    const secretsItem = plan.find((p) => p.kind === "secrets");
    let credentialCount = 0;
    if (secretsItem !== undefined) {
      try { credentialCount = (JSON.parse(secretsItem.entry.data.toString("utf8")) as { credentials: unknown[] }).credentials.length; } catch { /* 坏清单恢复时会失败并回滚 */ }
    }
    return {
      backup_id: id,
      created_at: manifest.created_at,
      encrypted: opened.encrypted,
      requires_password: opened.encrypted,
      preset_id: typeof preset?.["id"] === "string" ? preset["id"] : null,
      preset_label: typeof preset?.["label"] === "string" ? preset["label"] : null,
      scope: (manifest["scope"] as RestorePreview["scope"]) ?? null,
      harnesses,
      include_sessions: manifest["include_sessions"] === true,
      contains_secrets: manifest["contains_secrets"] === true,
      entries_count: opened.entries.length,
      total_bytes: opened.entries.reduce((n, e) => n + e.data.length, 0),
      categories: [...counts.values()],
      session_summary: Array.isArray(manifest["session_summary"]) ? (manifest["session_summary"] as RestorePreview["session_summary"]) : [],
      dsh_plugins: dshPlugins,
      secrets_not_restored: plan.filter((p) => p.kind === "skip" && p.entry.path.startsWith("payload/secrets/")).map((p) => p.entry.path),
      plugins_to_reinstall: dshPlugins.map((s) => ({ slot_id: s.slot_id, plugins: s.profiles.flatMap((p) => p.plugins) })),
      warnings,
      signature: {
        status: verdict.status,
        fingerprint: verdict.fingerprint,
        algorithm: opened.signature?.algorithm ?? null,
        reason: verdict.status === "invalid" ? verdict.reason : null,
      },
      contains_credentials: credentialCount > 0,
      relogin_required: (manifest["relogin_required"] as RestorePreview["relogin_required"]) ?? [],
      redacted_secrets: (manifest["redacted_secrets"] as RestorePreview["redacted_secrets"]) ?? [],
      missing_harnesses: missing,
      database: (manifest["database"] as RestorePreview["database"]) ?? [],
      restore_plan: {
        files_new: files.filter((f) => !existsSync(f.dest)).length,
        files_overwrite: files.filter((f) => existsSync(f.dest)).length,
        files_skipped: (plan.filter((p) => p.kind === "skip") as { entry: ArchiveEntry; reason: string }[])
          .map((p) => ({ path: p.entry.path, reason: p.reason })),
        credentials: credentialCount,
        strategy_default: hasDatabase ? "replace" : "merge",
      },
      migration_note: typeof manifest["migration_note"] === "string" ? manifest["migration_note"] : localized(MIGRATION_NOTE),
    };
  }

  private summarize(id: string): BackupSummary {
    const file = this.archivePath(id);
    const meta = this.readMeta(id);
    if (meta !== undefined && meta.id === id) return this.toSummary(meta);
    return {
      id, filename: basename(file), created_at: statSync(file).mtime.toISOString(),
      size_bytes: statSync(file).size, format_version: file.endsWith(".zip") ? 2 : 1,
      encrypted: false, contains_secrets: null, scope: null, preset_id: null,
      preset_label: null, include_sessions: null, harnesses: null, auto: null, imported: true,
    };
  }

  private readMeta(id: string): BackupMeta | undefined {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.metaPath(id), "utf8"));
      return parsed !== null && typeof parsed === "object" ? (parsed as BackupMeta) : undefined;
    } catch { return undefined; }
  }

  private toSummary(meta: BackupMeta): BackupSummary {
    return {
      id: meta.id, filename: meta.filename, created_at: meta.created_at,
      size_bytes: meta.size_bytes, format_version: meta.format_version,
      encrypted: meta.encrypted, contains_secrets: meta.contains_secrets,
      scope: meta.scope, preset_id: meta.preset_id, preset_label: meta.preset_label,
      include_sessions: meta.include_sessions, harnesses: meta.harnesses,
      auto: meta.auto ?? null, imported: meta.imported === true,
    };
  }
}
