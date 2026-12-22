/**
 * D10 数据库开门防护：主库和记忆库共用一份。
 *
 * 以前迁移层只有「每版一个事务」，其余全是空白：没有迁移前快照、
 * 没有完整性检查、新版程序写的库旧程序照开、磁盘满和只读把英文
 * SQLite 堆栈直接甩给用户。事务只能保证一版迁移不写一半，保证
 * 不了「迁移本身写错了还能回头」，更保证不了用户装回旧版之后
 * 旧代码不会按旧理解去写新库。
 *
 * 这里的顺序是写死的，两个库都走它：
 *
 * 1. 打开前先认文件：存在但不是 SQLite（文件头不对）直接拒绝，
 *    不许让 SQLite 把它当空库覆盖。
 * 2. quick_check。损坏就拒绝开门并点名快照位置——带病继续写
 *    只会把能救的库写成救不回来的。完整 integrity_check 在迁移
 *    前和诊断时跑，每次启动全扫大库太贵，quick_check 抓得到
 *    页级损坏的大头。
 * 3. 版本对账：库里有本程序不认识的迁移号（新版写的），拒绝。
 *    降级路径是快照回退，不是硬开。
 * 4. 有待跑迁移且库里已有数据时，先 VACUUM INTO 一份一致快照
 *    （WAL 里没落盘的也算进去）再动手。快照失败就不迁移——
 *    「没退路还往前走」正是这包要修的病。快照限量轮转。
 *
 * 错误全是 `DatabaseOpenError`：机器可读的 code、双语人话、下一步，
 * 外加快照清单。main.ts 把它原样打出来，桌面修复界面（线二）和
 * CLI 的离线 `db` 命令读同一份形状。
 */
import { closeSync, existsSync, mkdirSync, openSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { basename, dirname, join } from "node:path";
import { loc, type LocalizedText } from "@nexuscore/contracts";
import { localized } from "./locale.js";

export type DatabaseProblem =
  | "not_a_database"
  | "corrupt"
  | "newer_schema"
  | "snapshot_failed"
  | "migration_failed"
  | "disk_full"
  | "read_only"
  | "locked"
  | "io_error";

export interface DatabaseSnapshot {
  /** 快照文件名（不含目录），CLI 回退按它点名。 */
  name: string;
  path: string;
  /** 快照时库的最高迁移号；解析不出为 null。 */
  schema_version: number | null;
  taken_at: string | null;
  bytes: number;
  reason: string | null;
}

/** 开门失败。message/hint 已按当前语言解析，code 是给程序判的。 */
export class DatabaseOpenError extends Error {
  readonly code: string;
  readonly problem: DatabaseProblem;
  readonly hint: string;
  readonly database: string;
  readonly snapshots: DatabaseSnapshot[];
  readonly detail: Record<string, unknown>;

  constructor(input: {
    problem: DatabaseProblem;
    database: string;
    message: LocalizedText;
    hint: LocalizedText;
    snapshots?: DatabaseSnapshot[];
    detail?: Record<string, unknown>;
  }) {
    super(localized(input.message));
    this.name = "DatabaseOpenError";
    this.problem = input.problem;
    this.code = `NXC-DATABASE-${input.problem.toUpperCase()}`;
    this.hint = localized(input.hint);
    this.database = input.database;
    this.snapshots = input.snapshots ?? [];
    this.detail = input.detail ?? {};
  }

  /** 给终端和修复界面的一份形状，别让各处自己拼字符串再拼岔。 */
  toJSON(): Record<string, unknown> {
    return {
      code: this.code,
      problem: this.problem,
      message: this.message,
      hint: this.hint,
      database: this.database,
      snapshots: this.snapshots,
      detail: this.detail,
    };
  }
}

const SQLITE_HEADER = "SQLite format 3\0";
/** 每库留几份迁移快照。五份够跨几个版本回头，再多就是磁盘税。 */
export const SNAPSHOT_KEEP = 5;

export function snapshotDirOf(databaseFile: string): string {
  return join(dirname(databaseFile), "db-snapshots");
}

function snapshotPrefix(databaseFile: string): string {
  return basename(databaseFile).replace(/\.(db|sqlite3|sqlite)$/i, "");
}

/** 列这个库的快照（新到旧）。目录不存在就是空，不报错。 */
export function listDatabaseSnapshots(databaseFile: string): DatabaseSnapshot[] {
  const dir = snapshotDirOf(databaseFile);
  const prefix = `${snapshotPrefix(databaseFile)}-`;
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.startsWith(prefix) && n.endsWith(".db"));
  } catch {
    return [];
  }
  const out: DatabaseSnapshot[] = [];
  for (const name of names) {
    const path = join(dir, name);
    let bytes = 0;
    try { bytes = statSync(path).size; } catch { continue; }
    // 名字形状：<库>-v<版本>-<时间戳>-<原因>.db；解析不出就如实 null。
    const m = /-v(\d+)-([0-9T-]+Z)-([a-z_]+)\.db$/.exec(name);
    out.push({
      name,
      path,
      schema_version: m ? Number(m[1]) : null,
      taken_at: m ? m[2]!.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, "T$1:$2:$3.$4Z") : null,
      bytes,
      reason: m ? m[3]! : null,
    });
  }
  out.sort((a, b) => {
    const aTime = a.taken_at ? Date.parse(a.taken_at) : Number.NaN;
    const bTime = b.taken_at ? Date.parse(b.taken_at) : Number.NaN;
    if (Number.isFinite(aTime) && Number.isFinite(bTime) && aTime !== bTime) return bTime - aTime;
    if (Number.isFinite(aTime) !== Number.isFinite(bTime)) return Number.isFinite(bTime) ? 1 : -1;
    const aVer = a.schema_version ?? -1;
    const bVer = b.schema_version ?? -1;
    if (aVer !== bVer) return bVer - aVer;
    return a.name < b.name ? 1 : a.name > b.name ? -1 : 0;
  });
  return out;
}

function stamp(date: Date): string {
  return date.toISOString().replace(/[:.]/g, "-");
}

/**
 * 把一个开着的库快照到 db-snapshots/，轮转到 SNAPSHOT_KEEP。
 * VACUUM INTO 出的是一致副本（含 WAL），比复制文件可靠——复制
 * WAL 模式的库文件，-wal 没跟上就少最近的事务。
 */
export function takeDatabaseSnapshot(
  db: DatabaseSync,
  databaseFile: string,
  input: { schemaVersion: number; reason: string; now?: Date },
): DatabaseSnapshot {
  const dir = snapshotDirOf(databaseFile);
  mkdirSync(dir, { recursive: true });
  const name = `${snapshotPrefix(databaseFile)}-v${input.schemaVersion}-${stamp(input.now ?? new Date())}-${input.reason}.db`;
  const path = join(dir, name);
  // VACUUM INTO 不收参数绑定，路径是我们自己拼的（目录 + 生成名），
  // 单引号转义够了；用户输入进不到这里。
  db.exec(`VACUUM INTO '${path.replace(/'/g, "''")}'`);
  const all = listDatabaseSnapshots(databaseFile);
  for (const old of all.slice(SNAPSHOT_KEEP)) {
    if (old.name === name) continue;
    try { rmSync(old.path, { force: true }); } catch { /* 轮转删不掉不挡迁移，下次再删 */ }
  }
  return listDatabaseSnapshots(databaseFile).find((s) => s.name === name)
    ?? { name, path, schema_version: input.schemaVersion, taken_at: null, bytes: statSync(path).size, reason: input.reason };
}

/** SQLite 错误 → 人能照着做的问题分类。认不出来归 io_error，原文留 detail。 */
export function classifySqliteError(error: unknown): DatabaseProblem {
  const text = error instanceof Error ? `${error.message} ${(error as { code?: string }).code ?? ""}` : String(error);
  const errcode = (error as { errcode?: number } | null)?.errcode;
  if (/SQLITE_FULL|database or disk is full|ENOSPC|EFBIG|file too large|no space left/i.test(text) || errcode === 13) return "disk_full";
  if (/SQLITE_READONLY|attempt to write a readonly|EACCES|EPERM|permission denied|read-only file system|EROFS/i.test(text) || errcode === 8) return "read_only";
  if (/SQLITE_BUSY|database is locked|SQLITE_LOCKED/i.test(text) || errcode === 5 || errcode === 6) return "locked";
  if (/SQLITE_CORRUPT|malformed|not a database|file is not a database/i.test(text) || errcode === 11 || errcode === 26) return "corrupt";
  return "io_error";
}

function problemCopy(problem: DatabaseProblem, file: string): { message: LocalizedText; hint: LocalizedText } {
  switch (problem) {
    case "disk_full":
      return {
        message: loc(`磁盘满了，数据库 ${file} 写不进去`, `The disk is full, so the database ${file} can't be written`),
        hint: loc("先清出空间再打开 NexusCore。数据库本身没被写坏——SQLite 写不完的事务会自己回滚。", "Free up some space, then open NexusCore again. The database wasn't damaged — SQLite rolls back a transaction it couldn't finish."),
      };
    case "read_only":
      return {
        message: loc(`数据库 ${file} 只读，NexusCore 写不进去`, `The database ${file} is read-only, so NexusCore can't write to it`),
        hint: loc("检查数据目录的权限（是不是只读盘、同步盘锁着、或文件被标了只读），改成可写再开。", "Check the data directory's permissions — a read-only drive, a sync client holding it, or a file marked read-only — then make it writable and reopen."),
      };
    case "locked":
      return {
        message: loc(`数据库 ${file} 被另一个进程锁着`, `The database ${file} is locked by another process`),
        hint: loc("多半是另一个 NexusCore 还开着。关掉它再开这个；单实例锁本该先拦住，撞到这条说明锁文件可能被手动删过。", "Another NexusCore is probably still open. Close it first. The single-instance lock should have caught this, so its lock file may have been deleted by hand."),
      };
    case "corrupt":
    case "not_a_database":
      return {
        message: loc(`数据库 ${file} 损坏了，NexusCore 没敢继续往里写`, `The database ${file} is damaged, so NexusCore didn't keep writing to it`),
        hint: loc("用 nexuscore db snapshots 看迁移快照，nexuscore db restore-snapshot <名字> 回退到最近一份；损坏的原文件会留着改名，不会直接删。没有快照就从备份恢复。", "Run nexuscore db snapshots to see migration snapshots and nexuscore db restore-snapshot <name> to roll back to the newest one. The damaged original is renamed and kept, never deleted outright. With no snapshot, restore from a backup."),
      };
    default:
      return {
        message: loc(`数据库 ${file} 打开失败`, `The database ${file} couldn't be opened`),
        hint: loc("原始错误在 detail 里。先确认数据目录还在、磁盘没问题，再用 nexuscore db check 看一遍。", "The original error is in detail. Confirm the data directory still exists and the disk is healthy, then run nexuscore db check."),
      };
  }
}

/** 把任意 SQLite 异常包成人话。已经是 DatabaseOpenError 的原样过。 */
export function databaseError(error: unknown, file: string): DatabaseOpenError {
  if (error instanceof DatabaseOpenError) return error;
  const problem = classifySqliteError(error);
  const copy = problemCopy(problem, file);
  return new DatabaseOpenError({
    problem,
    database: file,
    ...copy,
    snapshots: listDatabaseSnapshots(file),
    detail: { original: error instanceof Error ? error.message : String(error) },
  });
}

function checkHeader(file: string): void {
  if (!existsSync(file)) return;
  const size = statSync(file).size;
  if (size === 0) return; // 零字节是 SQLite 认的空库
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(16);
    const read = readSync(fd, buf, 0, 16, 0);
    if (read < 16 || buf.toString("latin1") !== SQLITE_HEADER) {
      const copy = problemCopy("not_a_database", file);
      throw new DatabaseOpenError({
        problem: "not_a_database",
        database: file,
        message: loc(`${file} 不是 SQLite 数据库（文件头对不上），NexusCore 没敢覆盖它`, `${file} isn't a SQLite database — the file header doesn't match — so NexusCore didn't overwrite it`),
        hint: copy.hint,
        snapshots: listDatabaseSnapshots(file),
        detail: { bytes: size },
      });
    }
  } finally {
    closeSync(fd);
  }
}

function pragmaRows(db: DatabaseSync, pragma: string): string[] {
  return (db.prepare(`PRAGMA ${pragma}`).all() as unknown as Record<string, unknown>[])
    .map((row) => String(Object.values(row)[0] ?? ""));
}

/** 完整性检查。full 跑 integrity_check + 外键，quick 只跑 quick_check。 */
export function checkDatabaseIntegrity(
  db: DatabaseSync,
  full: boolean,
): { ok: boolean; problems: string[]; foreignKeyProblems: string[] } {
  const problems: string[] = [];
  for (const row of pragmaRows(db, full ? "integrity_check" : "quick_check")) {
    if (row !== "ok") problems.push(row);
  }
  // 外键孤儿单独报、不挡开门：那多半是我们自己的旧 bug 留的账，
  // 把用户锁在门外不让升级，孤儿也不会自己消失。诊断里看得见。
  const foreignKeyProblems: string[] = [];
  if (full) {
    const fk = db.prepare("PRAGMA foreign_key_check").all() as unknown as Record<string, unknown>[];
    for (const row of fk.slice(0, 20)) {
      foreignKeyProblems.push(`${String(row["table"])} rowid ${String(row["rowid"])} -> ${String(row["parent"])}`);
    }
    if (fk.length > 20) foreignKeyProblems.push(`…还有 ${fk.length - 20} 条`);
  }
  return { ok: problems.length === 0, problems, foreignKeyProblems };
}

export interface GuardedMigration {
  version: number;
  apply: (db: DatabaseSync) => void;
}

export interface OpenGuardedOptions {
  file: string;
  migrationsTable: string;
  migrations: GuardedMigration[];
  /** 对账钩子：认事实不认号的那种历史修正，跑在版本检查之前。 */
  reconcile?: (db: DatabaseSync, applied: Set<number>) => void;
  /**
   * 故障注入缝（只给测试的子进程用）：迁移事务里、提交之前调。
   * 生产代码不传。它存在是因为「迁移中途杀进程」没法靠时序猜——
   * 子进程在这里报到再挂住，父进程真 SIGKILL，验的是真回滚。
   */
  onMigrationStep?: (version: number, phase: "before_commit") => void;
  now?: () => Date;
}

export interface GuardedDatabase {
  db: DatabaseSync;
  /** 本次开门真跑了哪几版迁移；空数组 = 没升级。 */
  migrated: number[];
  /** 迁移前拍的快照；没迁移或新库为 null。 */
  snapshot: DatabaseSnapshot | null;
}

/**
 * 按上面的顺序开一个库。失败抛 DatabaseOpenError，且保证句柄已关——
 * 半开的库锁着文件，用户连回退快照都做不了。
 */
export function openGuardedDatabase(options: OpenGuardedOptions): GuardedDatabase {
  const { file, migrationsTable } = options;
  mkdirSync(dirname(file), { recursive: true });
  checkHeader(file);
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(file);
  } catch (error) {
    throw databaseError(error, file);
  }
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    // quick_check 要在 journal_mode=WAL 之前：损坏的库先别让它建 -wal。
    const quick = checkDatabaseIntegrity(db, false);
    if (!quick.ok) {
      const copy = problemCopy("corrupt", file);
      throw new DatabaseOpenError({
        problem: "corrupt", database: file, ...copy,
        snapshots: listDatabaseSnapshots(file),
        detail: { integrity: quick.problems.slice(0, 20) },
      });
    }
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec(
      `CREATE TABLE IF NOT EXISTS ${migrationsTable} (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)`,
    );
    const applied = new Set(
      (db.prepare(`SELECT version FROM ${migrationsTable}`).all() as unknown as { version: number }[])
        .map((row) => Number(row.version)),
    );
    options.reconcile?.(db, applied);

    const known = new Set(options.migrations.map((m) => m.version));
    const unknown = [...applied].filter((v) => !known.has(v)).sort((a, b) => a - b);
    if (unknown.length > 0) {
      const newest = Math.max(...known);
      throw new DatabaseOpenError({
        problem: "newer_schema",
        database: file,
        message: loc(
          `这个数据库是更新的 NexusCore 写的（库里有迁移 ${unknown.join("、")}，这份程序只认识到 ${newest}），旧程序没敢打开它`,
          `A newer NexusCore wrote this database (it carries migrations ${unknown.join(", ")}, and this build only knows up to ${newest}), so the older build won't open it`,
        ),
        hint: loc(
          "装回新版就能直接开。真要留在旧版，用 nexuscore db restore-snapshot 回退到升级前的快照——升级之后的数据会不在，快照清单里有时间和版本。",
          "Reinstalling the newer version opens it as-is. To stay on this version, use nexuscore db restore-snapshot to roll back to the pre-upgrade snapshot; data written after the upgrade won't be in it, and the snapshot list shows times and versions.",
        ),
        snapshots: listDatabaseSnapshots(file),
        detail: { unknown_versions: unknown, known_up_to: newest },
      });
    }

    const pending = options.migrations.filter((m) => !applied.has(m.version));
    let snapshot: DatabaseSnapshot | null = null;
    if (pending.length > 0 && applied.size > 0) {
      // 有数据才值得快照；全新库拍一份空的只会挤掉真退路。
      const full = checkDatabaseIntegrity(db, true);
      if (!full.ok) {
        const copy = problemCopy("corrupt", file);
        throw new DatabaseOpenError({
          problem: "corrupt", database: file,
          message: loc(`迁移前的完整检查没过，NexusCore 没敢在带病的库上升级：${file}`, `The full pre-migration check failed, so NexusCore won't upgrade a damaged database: ${file}`),
          hint: copy.hint,
          snapshots: listDatabaseSnapshots(file),
          detail: { integrity: full.problems.slice(0, 20), pending: pending.map((m) => m.version) },
        });
      }
      try {
        snapshot = takeDatabaseSnapshot(db, file, {
          schemaVersion: Math.max(...applied),
          reason: "pre_migration",
          ...(options.now ? { now: options.now() } : {}),
        });
      } catch (error) {
        const problem = classifySqliteError(error);
        throw new DatabaseOpenError({
          problem: problem === "io_error" ? "snapshot_failed" : problem,
          database: file,
          message: loc(`迁移前快照没拍成，所以这次升级没做：${file}`, `The pre-migration snapshot failed, so this upgrade didn't happen: ${file}`),
          hint: problem === "disk_full"
            ? problemCopy("disk_full", file).hint
            : loc("没有退路就不升级，这是故意的。确认数据目录可写、空间够，再打开一次。", "No way back, no upgrade — that's deliberate. Confirm the data directory is writable with room to spare, then open it again."),
          snapshots: listDatabaseSnapshots(file),
          detail: { original: error instanceof Error ? error.message : String(error), pending: pending.map((m) => m.version) },
        });
      }
    }

    const migrated: number[] = [];
    for (const migration of pending) {
      db.exec("BEGIN");
      try {
        migration.apply(db);
        db.prepare(`INSERT INTO ${migrationsTable} (version, applied_at) VALUES (?, ?)`)
          .run(migration.version, new Date().toISOString());
        options.onMigrationStep?.(migration.version, "before_commit");
        db.exec("COMMIT");
      } catch (error) {
        try { db.exec("ROLLBACK"); } catch { /* 事务可能已被 SQLite 自己回滚 */ }
        const problem = classifySqliteError(error);
        throw new DatabaseOpenError({
          problem: problem === "io_error" ? "migration_failed" : problem,
          database: file,
          message: loc(
            `数据库迁移到第 ${migration.version} 版失败了，这一版已整体回滚${migrated.length > 0 ? `（前面的 ${migrated.join("、")} 版已经生效）` : ""}`,
            `Migrating the database to version ${migration.version} failed, and that version rolled back whole${migrated.length > 0 ? ` (versions ${migrated.join(", ")} before it did apply)` : ""}`,
          ),
          hint: snapshot
            ? loc(`升级前的快照在 ${snapshot.path}，nexuscore db restore-snapshot ${snapshot.name} 能回退。原始错误在 detail 里，报问题时带上它。`, `The pre-upgrade snapshot is at ${snapshot.path}; nexuscore db restore-snapshot ${snapshot.name} rolls back. The original error is in detail — include it in a bug report.`)
            : loc("原始错误在 detail 里。别手动改库，先把整个数据目录复制一份再说。", "The original error is in detail. Don't edit the database by hand; copy the whole data directory first."),
          snapshots: listDatabaseSnapshots(file),
          detail: { version: migration.version, migrated_before: migrated, original: error instanceof Error ? error.message : String(error) },
        });
      }
      migrated.push(migration.version);
    }
    return { db, migrated, snapshot };
  } catch (error) {
    try { db.close(); } catch { /* 已关 */ }
    throw error instanceof DatabaseOpenError ? error : databaseError(error, file);
  }
}

/**
 * 用快照换掉当前库（离线操作，服务端必须没在跑——调用方先查单实例）。
 * 当前库改名留着（.replaced-<时间>），-wal/-shm 一起挪：新库配旧 WAL
 * 是经典的二次损坏。快照先验完整性，坏快照不许换上去。
 */
export function restoreDatabaseSnapshot(file: string, snapshotName: string): { restored: DatabaseSnapshot; replaced: string | null } {
  const snapshot = listDatabaseSnapshots(file).find((s) => s.name === snapshotName);
  if (!snapshot) {
    throw new DatabaseOpenError({
      problem: "io_error", database: file,
      message: loc(`没有这份快照：${snapshotName}`, `No such snapshot: ${snapshotName}`),
      hint: loc("nexuscore db snapshots 列出真有的。", "nexuscore db snapshots lists the ones that exist."),
      snapshots: listDatabaseSnapshots(file),
    });
  }
  checkHeader(snapshot.path);
  const probe = new DatabaseSync(snapshot.path, { readOnly: true });
  try {
    const check = checkDatabaseIntegrity(probe, true);
    if (!check.ok) {
      throw new DatabaseOpenError({
        problem: "corrupt", database: snapshot.path,
        message: loc(`快照 ${snapshotName} 自己就没过完整检查，没敢拿它换`, `Snapshot ${snapshotName} doesn't pass its own integrity check, so it won't be swapped in`),
        hint: loc("换一份更早的快照，或从备份恢复。", "Pick an earlier snapshot, or restore from a backup."),
        snapshots: listDatabaseSnapshots(file),
        detail: { integrity: check.problems.slice(0, 20) },
      });
    }
  } finally {
    probe.close();
  }
  let replaced: string | null = null;
  const hasMain = existsSync(file);
  const hasWal = existsSync(`${file}-wal`);
  const hasShm = existsSync(`${file}-shm`);
  if (hasMain || hasWal || hasShm) {
    replaced = `${file}.replaced-${stamp(new Date())}`;
    const moved: Array<[string, string]> = [];
    try {
      for (const suffix of ["", "-wal", "-shm"]) {
        const src = `${file}${suffix}`;
        if (!existsSync(src)) continue;
        const dst = `${replaced}${suffix}`;
        renameSync(src, dst);
        moved.push([src, dst]);
      }
    } catch (error) {
      for (let i = moved.length - 1; i >= 0; i -= 1) {
        const [src, dst] = moved[i]!;
        try { renameSync(dst, src); } catch { /* 回滚失败不掩盖原始错误 */ }
      }
      throw databaseError(error, file);
    }
  }
  // 复制而不是挪：快照留着，回退错了还能再选。
  const source = new DatabaseSync(snapshot.path, { readOnly: true });
  try {
    source.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  } catch (error) {
    // 换到一半失败：把原库挪回来，别留一个没有库的数据目录。
    if (replaced !== null && !existsSync(file)) {
      renameSync(replaced, file);
      for (const suffix of ["-wal", "-shm"]) {
        if (existsSync(`${replaced}${suffix}`)) renameSync(`${replaced}${suffix}`, `${file}${suffix}`);
      }
    }
    throw databaseError(error, file);
  } finally {
    source.close();
  }
  return { restored: snapshot, replaced };
}

/** 离线诊断：不开服务端也能看库的版本、完整性和快照。只读。 */
export function inspectDatabase(file: string, migrationsTable: string): Record<string, unknown> {
  if (!existsSync(file)) {
    return { database: file, exists: false, snapshots: listDatabaseSnapshots(file) };
  }
  try {
    checkHeader(file);
  } catch (error) {
    return { database: file, exists: true, ok: false, error: (error as DatabaseOpenError).toJSON() };
  }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const integrity = checkDatabaseIntegrity(db, true);
    let versions: number[] = [];
    try {
      versions = (db.prepare(`SELECT version FROM ${migrationsTable} ORDER BY version`).all() as unknown as { version: number }[])
        .map((r) => Number(r.version));
    } catch { /* 表不在 = 没迁移过 */ }
    const tables = (db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'").get() as { n: number }).n;
    return {
      database: file, exists: true, ok: integrity.ok,
      integrity_problems: integrity.problems.slice(0, 20),
      foreign_key_problems: integrity.foreignKeyProblems,
      schema_versions: versions,
      schema_version: versions.length > 0 ? Math.max(...versions) : null,
      tables: Number(tables), bytes: statSync(file).size,
      snapshots: listDatabaseSnapshots(file),
    };
  } finally {
    db.close();
  }
}

/** 诊断包用的写入小工具：0600 落盘。 */
export function writePrivateFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { encoding: "utf8", mode: 0o600 });
}

/**
 * 可嵌套事务（内层 SAVEPOINT）。D10 之前两个 Store 的事务都不能
 * 嵌套，于是「建实体 + 记幂等账」只要建实体那半边自己开了事务，
 * 外层就包不上去——杀在中间就会重复建。内层失败只回滚内层。
 */
export function nestedTransaction(db: DatabaseSync): <T>(fn: () => T) => T {
  let depth = 0;
  return <T>(fn: () => T): T => {
    const mine = depth;
    const savepoint = `nxc_${mine}`;
    db.exec(mine === 0 ? "BEGIN" : `SAVEPOINT ${savepoint}`);
    depth = mine + 1;
    try {
      const result = fn();
      depth = mine;
      db.exec(mine === 0 ? "COMMIT" : `RELEASE ${savepoint}`);
      return result;
    } catch (error) {
      depth = mine;
      try {
        if (mine === 0) db.exec("ROLLBACK");
        else {
          db.exec(`ROLLBACK TO ${savepoint}`);
          db.exec(`RELEASE ${savepoint}`);
        }
      } catch { /* SQLite 可能已自己回滚（磁盘满等） */ }
      throw error;
    }
  };
}
