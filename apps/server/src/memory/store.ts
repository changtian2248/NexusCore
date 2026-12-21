import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { nestedTransaction, openGuardedDatabase } from "../db-guard.js";
import { matchesTombstoneFingerprint, type TombstoneFingerprint } from "./content.js";

/** SQLite 可写入的标量类型。 */
type SqlValue = string | number | bigint | Uint8Array | null;

/** 记忆作用域行（memory_scopes）。 */
export interface MemoryScopeRow {
  id: string;
  kind: string;
  owner: string;
  name: string;
  access_policy: string;
  created_at: string;
  updated_at: string;
}

/** 记忆条目行（memory_entries）。 */
export interface MemoryEntryRow {
  id: string;
  scope_id: string;
  type: string;
  title: string;
  summary: string;
  body_md: string;
  status: string;
  revision: number;
  tags_json: string;
  source_refs_json: string;
  confidence: number | null;
  verified_at: string | null;
  expires_at: string | null;
  experience_json: string | null;
  idempotency_key: string | null;
  created_at: string;
  updated_at: string;
  /** C13 v6：内容哈希与事实键，去重真查它们，不再算了就扔。 */
  content_hash?: string | null;
  fact_key?: string | null;
  body_key?: string | null;
  /** C12 v6：来源可信度、程序侧标记、冲突对面。 */
  source_trust?: string;
  flags_json?: string;
  conflict_with_json?: string;
}

/** 记忆修订行（memory_revisions）。 */
export interface MemoryRevisionRow {
  id: string;
  entry_id: string;
  revision: number;
  change_reason: string;
  changed_by: string;
  content_hash: string;
  created_at: string;
  /** C15 v6：这一版的完整快照，条目级回滚靠它。旧版本为 null。 */
  snapshot_json?: string | null;
}

/** 作用域授权行（memory_scope_grants）。 */
export interface MemoryScopeGrantRow {
  id: string;
  scope_id: string;
  principal_kind: string;
  principal_id: string;
  can_read: number;
  can_write: number;
  can_forget: number;
  /** C7：auto（绑定器对账）/ explicit（用户亲手发）。旧代码路径不给时按 explicit。 */
  origin?: string;
  created_at: string;
}

/** C7 工作区→项目映射行（memory_project_workspaces）。项目身份是稳定 UUID，路径只是入口。 */
export interface MemoryProjectWorkspaceRow {
  workspace_key: string;
  project_id: string;
  scope_id: string;
  workspace_path: string;
  origin: string;
  created_at: string;
  updated_at: string;
}

/** 访问审计行（memory_access_events）。 */
export interface MemoryAccessEventRow {
  id: string;
  actor_kind: string;
  actor_id: string;
  action: string;
  scope_id: string | null;
  entry_id: string | null;
  result: string;
  detail: string | null;
  created_at: string;
  /** C16 v6：检索类调用的服务端耗时，经济账的延迟样本。 */
  duration_ms?: number | null;
}

/** 遗忘墓碑行（memory_tombstones）；idempotency_key 为内部防复活列。 */
export interface MemoryTombstoneRow {
  id: string;
  scope_id: string;
  entry_id: string;
  entry_revision: number;
  reason: string;
  idempotency_key: string | null;
  created_at: string;
  /** C13 v6 内容级墓碑：只有哈希和策略，不留被删正文（S3 §7）。 */
  content_hash?: string | null;
  fact_key?: string | null;
  body_key?: string | null;
  policy?: string;
  /** C13 v7 无明文 keyed simhash/minhash 指纹（拦改写标题/正文的复活副本）。 */
  simhash_hex?: string | null;
  minhash_sig?: string | null;
  fp_version?: number | null;
}

/** 规则提案行（memory_rules_proposals）。 */
export interface MemoryRulesProposalRow {
  id: string;
  scope_id: string;
  title: string;
  rationale: string;
  proposed_rule: string;
  source_entry_ids_json: string;
  status: string;
  created_at: string;
}

/** 记忆后台任务行（memory_jobs）；CT4 §3。 */
export interface MemoryJobRow {
  id: string;
  kind: string;
  scope_id: string | null;
  mission_id: string | null;
  agent_id: string | null;
  cycle_id: string | null;
  status: string;
  idempotency_key: string;
  payload_json: string;
  result_json: string | null;
  error_json: string | null;
  attempts: number;
  max_attempts: number;
  lease_owner: string | null;
  lease_expires_at: string | null;
  budget_entry_id: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  ended_at: string | null;
  /** C14 v6：模型已经答完的那份结果。重试复用它，不重复付已完成的调用。 */
  model_result_json?: string | null;
  /** 这次调用的输入水位（提示词哈希），结果和输入对得上才复用。 */
  input_watermark?: string | null;
  /** 排队到什么时候再领（预算不足/模型未配置），别每 5 秒空转。 */
  available_at?: string | null;
}

/** C15 视图文件账：我们上次写下去的哈希。文件和它对不上 = 用户手改了。 */
export interface MemoryViewFileRow {
  scope_id: string;
  entry_id: string;
  path: string;
  written_hash: string;
  updated_at: string;
}

/** AutoDream 运行行（memory_dream_runs）；CT4 §3。 */
export interface MemoryDreamRunRow {
  id: string;
  scope_id: string;
  job_id: string;
  status: string;
  report_json: string | null;
  snapshot_json: string | null;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
  rolled_back_at: string | null;
}

/** 会话记忆设置行（session_memory_settings；CT5 记忆库 v3）。 */
export interface SessionMemorySettingsRow {
  session_id: string;
  mode: string;
  extract_enabled: number;
  /** C9 私有会话标记（v4）；旧代码路径不给时按 0 处理。 */
  private?: number;
  updated_at: string;
}

/** 迁移脚本：CT3 v1 建 7 张表；CT4 v2 增加 experience 列与 jobs/dreams/settings 表；CT5 v3 增加会话记忆设置表。 */
const MIGRATIONS: { version: number; sql: string; apply?: (db: DatabaseSync) => void }[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE memory_scopes (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        owner TEXT NOT NULL,
        name TEXT NOT NULL,
        access_policy TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE memory_entries (
        id TEXT PRIMARY KEY,
        scope_id TEXT NOT NULL,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        body_md TEXT NOT NULL,
        status TEXT NOT NULL,
        revision INTEGER NOT NULL,
        tags_json TEXT NOT NULL,
        source_refs_json TEXT NOT NULL,
        confidence REAL,
        verified_at TEXT,
        expires_at TEXT,
        idempotency_key TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX memory_entries_idem_uq ON memory_entries(scope_id, idempotency_key);
      CREATE INDEX memory_entries_scope_idx ON memory_entries(scope_id, status, type);
      CREATE INDEX memory_entries_scope_updated_idx ON memory_entries(scope_id, updated_at);
      CREATE TABLE memory_revisions (
        id TEXT PRIMARY KEY,
        entry_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        change_reason TEXT NOT NULL,
        changed_by TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(entry_id, revision)
      );
      CREATE TABLE memory_scope_grants (
        id TEXT PRIMARY KEY,
        scope_id TEXT NOT NULL,
        principal_kind TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        can_read INTEGER NOT NULL,
        can_write INTEGER NOT NULL,
        can_forget INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(scope_id, principal_kind, principal_id)
      );
      CREATE TABLE memory_access_events (
        id TEXT PRIMARY KEY,
        actor_kind TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        action TEXT NOT NULL,
        scope_id TEXT,
        entry_id TEXT,
        result TEXT NOT NULL,
        detail TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX memory_access_events_scope_idx ON memory_access_events(scope_id, created_at);
      CREATE INDEX memory_access_events_created_idx ON memory_access_events(created_at);
      CREATE TABLE memory_tombstones (
        id TEXT PRIMARY KEY,
        scope_id TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        entry_revision INTEGER NOT NULL,
        reason TEXT NOT NULL,
        idempotency_key TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX memory_tombstones_scope_entry_idx ON memory_tombstones(scope_id, entry_id);
      CREATE INDEX memory_tombstones_scope_idem_idx ON memory_tombstones(scope_id, idempotency_key);
      CREATE TABLE memory_rules_proposals (
        id TEXT PRIMARY KEY,
        scope_id TEXT NOT NULL,
        title TEXT NOT NULL,
        rationale TEXT NOT NULL,
        proposed_rule TEXT NOT NULL,
        source_entry_ids_json TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 2,
    sql: `
      ALTER TABLE memory_entries ADD COLUMN experience_json TEXT;
      CREATE TABLE memory_jobs (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        scope_id TEXT,
        mission_id TEXT,
        agent_id TEXT,
        cycle_id TEXT,
        status TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        payload_json TEXT NOT NULL,
        result_json TEXT,
        error_json TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 2,
        lease_owner TEXT,
        lease_expires_at TEXT,
        budget_entry_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        started_at TEXT,
        ended_at TEXT
      );
      CREATE INDEX memory_jobs_status_created_idx ON memory_jobs(status, created_at);
      CREATE INDEX memory_jobs_scope_kind_created_idx ON memory_jobs(scope_id, kind, created_at);
      CREATE TABLE memory_dream_runs (
        id TEXT PRIMARY KEY,
        scope_id TEXT NOT NULL,
        job_id TEXT NOT NULL,
        status TEXT NOT NULL,
        report_json TEXT,
        snapshot_json TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        ended_at TEXT,
        rolled_back_at TEXT
      );
      CREATE INDEX memory_dream_runs_scope_created_idx ON memory_dream_runs(scope_id, created_at);
      CREATE INDEX memory_dream_runs_job_idx ON memory_dream_runs(job_id);
      CREATE TABLE memory_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 3,
    sql: `
      CREATE TABLE session_memory_settings (
        session_id TEXT PRIMARY KEY,
        mode TEXT NOT NULL DEFAULT 'default',
        extract_enabled INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    // C9：私有会话标记。mode 是 TEXT 无 CHECK，新增 no_read 不用改表。
    version: 4,
    sql: `
      ALTER TABLE session_memory_settings ADD COLUMN private INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    // C7：授权来源（auto 对账 vs explicit 亲手发）、工作区→项目映射，
    // 顺手把没有授权语义的 shared 一次性收成 granted。
    // 旧 grant 一律标 explicit：它们要么是用户发的，要么是旧 provisioning
    // 发的——标 auto 的话绑定器第一次对账就可能把用户亲手发的跨 scope
    // 共享当过期自动授权删掉，宁可让旧的团队授权多活一会儿（成员关系
    // 变化时新的 auto 行会接管新会话，旧行只影响旧会话）。
    version: 5,
    sql: `
      CREATE TABLE IF NOT EXISTS memory_scope_grants (
        id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, principal_kind TEXT NOT NULL,
        principal_id TEXT NOT NULL, can_read INTEGER NOT NULL, can_write INTEGER NOT NULL,
        can_forget INTEGER NOT NULL, created_at TEXT NOT NULL,
        UNIQUE(scope_id, principal_kind, principal_id)
      );
      ALTER TABLE memory_scope_grants ADD COLUMN origin TEXT NOT NULL DEFAULT 'explicit';
      UPDATE memory_scopes SET access_policy = 'granted' WHERE access_policy = 'shared';
      CREATE TABLE memory_project_workspaces (
        workspace_key TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        origin TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX memory_project_workspaces_project_idx
        ON memory_project_workspaces(project_id);
    `,
  },
  {
    // C12-C16：去重/墓碑要查的哈希、来源可信度与标记、修订快照、
    // 模型结果缓存（重试不重复付钱）、任务排队时间、视图手改账、
    // 检索耗时。哈希回填在服务层做（SQL 算不了 sha256），迁移只加列。
    version: 6,
    sql: "",
    // 老库可能缺表（手工拼的 v2 库）：缺哪张就跳过哪张的 ALTER，
    // 不让一次升级把整个记忆库打不开。
    apply: (db) => {
      const tables = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as unknown as { name: string }[]).map((r) => r.name),
      );
      const statements: string[] = ["ALTER TABLE memory_entries ADD COLUMN content_hash TEXT", "ALTER TABLE memory_entries ADD COLUMN fact_key TEXT", "ALTER TABLE memory_entries ADD COLUMN body_key TEXT", "ALTER TABLE memory_entries ADD COLUMN source_trust TEXT NOT NULL DEFAULT 'model'", "ALTER TABLE memory_entries ADD COLUMN flags_json TEXT NOT NULL DEFAULT '[]'", "ALTER TABLE memory_entries ADD COLUMN conflict_with_json TEXT NOT NULL DEFAULT '[]'", "CREATE INDEX memory_entries_content_hash_idx ON memory_entries(scope_id, content_hash)", "CREATE INDEX memory_entries_fact_key_idx ON memory_entries(scope_id, fact_key)", "ALTER TABLE memory_revisions ADD COLUMN snapshot_json TEXT", "ALTER TABLE memory_tombstones ADD COLUMN content_hash TEXT", "ALTER TABLE memory_tombstones ADD COLUMN fact_key TEXT", "ALTER TABLE memory_tombstones ADD COLUMN body_key TEXT", "ALTER TABLE memory_tombstones ADD COLUMN policy TEXT NOT NULL DEFAULT 'block_auto'", "CREATE INDEX memory_tombstones_fact_idx ON memory_tombstones(scope_id, fact_key)", "ALTER TABLE memory_jobs ADD COLUMN model_result_json TEXT", "ALTER TABLE memory_jobs ADD COLUMN input_watermark TEXT", "ALTER TABLE memory_jobs ADD COLUMN available_at TEXT", "ALTER TABLE memory_access_events ADD COLUMN duration_ms REAL", "CREATE TABLE memory_view_files (\n        scope_id TEXT NOT NULL,\n        entry_id TEXT NOT NULL,\n        path TEXT NOT NULL,\n        written_hash TEXT NOT NULL,\n        updated_at TEXT NOT NULL,\n        PRIMARY KEY (scope_id, entry_id)\n      )"];
      for (const statement of statements) {
        const alter = /^ALTER TABLE (\w+)/.exec(statement)?.[1];
        const index = /ON (\w+)\(/.exec(statement)?.[1];
        if (alter && !tables.has(alter)) continue;
        if (!alter && index && !tables.has(index) && statement.startsWith("CREATE INDEX")) continue;
        db.exec(statement);
      }
    },
  },
  {
    version: 7,
    sql: "",
    apply: (db) => {
      const tables = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as unknown as { name: string }[]).map((r) => r.name),
      );
      if (tables.has("memory_tombstones")) {
        const cols = new Set(
          (db.prepare("PRAGMA table_info(memory_tombstones)").all() as unknown as { name: string }[]).map((r) => r.name),
        );
        if (!cols.has("simhash_hex")) db.exec("ALTER TABLE memory_tombstones ADD COLUMN simhash_hex TEXT");
        if (!cols.has("minhash_sig")) db.exec("ALTER TABLE memory_tombstones ADD COLUMN minhash_sig TEXT");
        if (!cols.has("fp_version")) db.exec("ALTER TABLE memory_tombstones ADD COLUMN fp_version INTEGER");
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS memory_internal_secrets (
          name TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
    },
  },
];

const SCOPE_COLUMNS = ["id", "kind", "owner", "name", "access_policy", "created_at", "updated_at"] as const;
const ENTRY_COLUMNS = [
  "id",
  "scope_id",
  "type",
  "title",
  "summary",
  "body_md",
  "status",
  "revision",
  "tags_json",
  "source_refs_json",
  "confidence",
  "verified_at",
  "expires_at",
  "experience_json",
  "idempotency_key",
  "created_at",
  "updated_at",
  "content_hash",
  "fact_key",
  "body_key",
  "source_trust",
  "flags_json",
  "conflict_with_json",
] as const;
const JOB_COLUMNS = [
  "id",
  "kind",
  "scope_id",
  "mission_id",
  "agent_id",
  "cycle_id",
  "status",
  "idempotency_key",
  "payload_json",
  "result_json",
  "error_json",
  "attempts",
  "max_attempts",
  "lease_owner",
  "lease_expires_at",
  "budget_entry_id",
  "created_at",
  "updated_at",
  "started_at",
  "ended_at",
  "model_result_json",
  "input_watermark",
  "available_at",
] as const;
const DREAM_RUN_COLUMNS = [
  "id",
  "scope_id",
  "job_id",
  "status",
  "report_json",
  "snapshot_json",
  "created_at",
  "started_at",
  "ended_at",
  "rolled_back_at",
] as const;
const REVISION_COLUMNS = [
  "id",
  "entry_id",
  "revision",
  "change_reason",
  "changed_by",
  "content_hash",
  "created_at",
  "snapshot_json",
] as const;
const GRANT_COLUMNS = [
  "id",
  "scope_id",
  "principal_kind",
  "principal_id",
  "can_read",
  "can_write",
  "can_forget",
  "origin",
  "created_at",
] as const;
const ACCESS_EVENT_COLUMNS = [
  "id",
  "actor_kind",
  "actor_id",
  "action",
  "scope_id",
  "entry_id",
  "result",
  "detail",
  "created_at",
  "duration_ms",
] as const;
const TOMBSTONE_COLUMNS = [
  "id",
  "scope_id",
  "entry_id",
  "entry_revision",
  "reason",
  "idempotency_key",
  "created_at",
  "content_hash",
  "fact_key",
  "body_key",
  "policy",
  "simhash_hex",
  "minhash_sig",
  "fp_version",
] as const;
const PROPOSAL_COLUMNS = [
  "id",
  "scope_id",
  "title",
  "rationale",
  "proposed_rule",
  "source_entry_ids_json",
  "status",
  "created_at",
] as const;

/** 按固定列名白名单插入整行（逐列显式）。 */
function insertRow(db: DatabaseSync, table: string, columns: readonly string[], row: object): void {
  const record = row as Record<string, unknown>;
  // undefined 的列不进 INSERT，让表默认值生效（v6 的 trust/flags/policy）。
  const present = columns.filter((column) => record[column] !== undefined);
  const sql = `INSERT INTO ${table} (${present.join(", ")}) VALUES (${present.map(() => "?").join(", ")})`;
  const values = present.map((column) => record[column] as SqlValue);
  db.prepare(sql).run(...values);
}

/** 按列名白名单更新，忽略 undefined 字段；非法列直接抛错。 */
function updateRow(
  db: DatabaseSync,
  table: string,
  id: string,
  patch: object,
  allowed: Set<string>,
): void {
  const entries = Object.entries(patch as Record<string, unknown>).filter(([, value]) => value !== undefined);
  for (const [key] of entries) {
    if (!allowed.has(key)) throw new Error(`非法列：${key}`);
  }
  if (entries.length === 0) return;
  const sql = `UPDATE ${table} SET ${entries.map(([key]) => `${key} = ?`).join(", ")} WHERE id = ?`;
  db.prepare(sql).run(...entries.map(([, value]) => value as SqlValue), id);
}

/** LIKE 通配符转义：`\`→`\\`、`%`→`\%`、`_`→`\_`。 */
function escapeLike(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

const SCOPE_PATCH_COLUMNS = new Set(["owner", "name", "access_policy", "updated_at"]);
const ENTRY_PATCH_COLUMNS = new Set([
  "type",
  "title",
  "summary",
  "body_md",
  "status",
  "revision",
  "tags_json",
  "source_refs_json",
  "confidence",
  "verified_at",
  "expires_at",
  "experience_json",
  "idempotency_key",
  "updated_at",
  "content_hash",
  "fact_key",
  "body_key",
  "source_trust",
  "flags_json",
  "conflict_with_json",
]);
const JOB_PATCH_COLUMNS = new Set([
  "status",
  "result_json",
  "error_json",
  "attempts",
  "max_attempts",
  "lease_owner",
  "lease_expires_at",
  "budget_entry_id",
  "payload_json",
  "updated_at",
  "started_at",
  "ended_at",
  "model_result_json",
  "input_watermark",
  "available_at",
]);
const DREAM_RUN_PATCH_COLUMNS = new Set([
  "status",
  "report_json",
  "snapshot_json",
  "started_at",
  "ended_at",
  "rolled_back_at",
]);

/**
 * NexusMemory 独立存储层：`<dataDir>/memory/memory.sqlite3`（唯一权威源）。
 * 只负责表结构与 CRUD/查询，不含权限与业务语义（由 MemoryService 负责）。
 */
export class MemoryStore {
  readonly db: DatabaseSync;

  constructor(dataDir: string, options?: { file?: string }) {
    const file = options?.file ?? join(dataDir, "memory", "memory.sqlite3");
    // D10：记忆库和主库同一道开门防护（快照/完整性/新版拒绝）。
    // 记忆丢了比会话丢了还难补，没道理它反而裸奔。
    this.db = openGuardedDatabase({
      file,
      migrationsTable: "memory_migrations",
      migrations: MIGRATIONS.map((m) => ({
        version: m.version,
        apply: (db) => { if (m.sql) db.exec(m.sql); m.apply?.(db); },
      })),
    }).db;
  }

  private closed = false;

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  // ---------- scopes ----------

  insertMemoryScope(row: MemoryScopeRow): void {
    insertRow(this.db, "memory_scopes", SCOPE_COLUMNS, row);
  }

  getMemoryScope(id: string): MemoryScopeRow | undefined {
    return this.db
      .prepare("SELECT * FROM memory_scopes WHERE id = ?")
      .get(id) as unknown as MemoryScopeRow | undefined;
  }

  listMemoryScopes(filter?: { kind?: string }): MemoryScopeRow[] {
    const where: string[] = [];
    const params: SqlValue[] = [];
    if (filter?.kind !== undefined) {
      where.push("kind = ?");
      params.push(filter.kind);
    }
    const sql = `SELECT * FROM memory_scopes${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at ASC, id ASC`;
    return this.db.prepare(sql).all(...params) as unknown as MemoryScopeRow[];
  }

  updateMemoryScope(id: string, patch: Partial<MemoryScopeRow>): void {
    updateRow(this.db, "memory_scopes", id, patch, SCOPE_PATCH_COLUMNS);
  }

  // ---------- grants ----------

  /** 插入或按 (scope_id, principal_kind, principal_id) 更新权限位；不改 id/created_at。 */
  upsertScopeGrant(row: MemoryScopeGrantRow): void {
    const full = { origin: "explicit", ...row };
    this.db
      .prepare(
        `INSERT INTO memory_scope_grants (${GRANT_COLUMNS.join(", ")})
         VALUES (${GRANT_COLUMNS.map(() => "?").join(", ")})
         ON CONFLICT(scope_id, principal_kind, principal_id) DO UPDATE SET
           can_read = excluded.can_read,
           can_write = excluded.can_write,
           can_forget = excluded.can_forget,
           origin = excluded.origin`,
      )
      .run(...GRANT_COLUMNS.map((column) => (full as unknown as Record<string, unknown>)[column] as SqlValue));
  }

  /** C7：对账删过期自动授权用。调用方必须先确认这行是 auto——这里不替它判断。 */
  deleteScopeGrant(scopeId: string, principalKind: string, principalId: string): void {
    this.db
      .prepare(
        "DELETE FROM memory_scope_grants WHERE scope_id = ? AND principal_kind = ? AND principal_id = ?",
      )
      .run(scopeId, principalKind, principalId);
  }

  // ---------- C7 项目工作区 ----------

  getProjectWorkspace(workspaceKey: string): MemoryProjectWorkspaceRow | undefined {
    return this.db
      .prepare("SELECT * FROM memory_project_workspaces WHERE workspace_key = ?")
      .get(workspaceKey) as unknown as MemoryProjectWorkspaceRow | undefined;
  }

  listProjectWorkspaces(projectId?: string): MemoryProjectWorkspaceRow[] {
    if (projectId === undefined) {
      return this.db
        .prepare("SELECT * FROM memory_project_workspaces ORDER BY created_at ASC, workspace_key ASC")
        .all() as unknown as MemoryProjectWorkspaceRow[];
    }
    return this.db
      .prepare(
        "SELECT * FROM memory_project_workspaces WHERE project_id = ? ORDER BY created_at ASC, workspace_key ASC",
      )
      .all(projectId) as unknown as MemoryProjectWorkspaceRow[];
  }

  findProjectByScope(scopeId: string): MemoryProjectWorkspaceRow | undefined {
    return this.db
      .prepare("SELECT * FROM memory_project_workspaces WHERE scope_id = ? LIMIT 1")
      .get(scopeId) as unknown as MemoryProjectWorkspaceRow | undefined;
  }

  upsertProjectWorkspace(row: MemoryProjectWorkspaceRow): void {
    this.db
      .prepare(
        `INSERT INTO memory_project_workspaces
           (workspace_key, project_id, scope_id, workspace_path, origin, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_key) DO UPDATE SET
           project_id = excluded.project_id,
           scope_id = excluded.scope_id,
           workspace_path = excluded.workspace_path,
           origin = excluded.origin,
           updated_at = excluded.updated_at`,
      )
      .run(
        row.workspace_key,
        row.project_id,
        row.scope_id,
        row.workspace_path,
        row.origin,
        row.created_at,
        row.updated_at,
      );
  }

  getScopeGrant(scopeId: string, principalKind: string, principalId: string): MemoryScopeGrantRow | undefined {
    return this.db
      .prepare(
        "SELECT * FROM memory_scope_grants WHERE scope_id = ? AND principal_kind = ? AND principal_id = ?",
      )
      .get(scopeId, principalKind, principalId) as unknown as MemoryScopeGrantRow | undefined;
  }

  listScopeGrants(scopeId: string): MemoryScopeGrantRow[] {
    return this.db
      .prepare("SELECT * FROM memory_scope_grants WHERE scope_id = ? ORDER BY created_at ASC, id ASC")
      .all(scopeId) as unknown as MemoryScopeGrantRow[];
  }

  // ---------- entries ----------

  insertMemoryEntry(row: MemoryEntryRow): void {
    insertRow(this.db, "memory_entries", ENTRY_COLUMNS, row);
  }

  getMemoryEntry(id: string): MemoryEntryRow | undefined {
    return this.db
      .prepare("SELECT * FROM memory_entries WHERE id = ?")
      .get(id) as unknown as MemoryEntryRow | undefined;
  }

  findEntryByIdempotency(scopeId: string, key: string): MemoryEntryRow | undefined {
    return this.db
      .prepare("SELECT * FROM memory_entries WHERE scope_id = ? AND idempotency_key = ?")
      .get(scopeId, key) as unknown as MemoryEntryRow | undefined;
  }

  listMemoryEntries(scopeId: string, filter?: { type?: string; status?: string }): MemoryEntryRow[] {
    const where = ["scope_id = ?"];
    const params: SqlValue[] = [scopeId];
    if (filter?.type !== undefined) {
      where.push("type = ?");
      params.push(filter.type);
    }
    if (filter?.status !== undefined) {
      where.push("status = ?");
      params.push(filter.status);
    }
    const sql = `SELECT * FROM memory_entries WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, id DESC`;
    return this.db.prepare(sql).all(...params) as unknown as MemoryEntryRow[];
  }

  /**
   * LIKE 搜索（title/summary/body_md/tags_json）+ 过滤（type/tag/status）+ 分页。
   * 默认 status 由调用方决定；本方法只按传入过滤。
   */
  searchMemoryEntries(
    scopeId: string,
    filter: { query?: string; type?: string; tag?: string; status?: string; limit: number; offset?: number },
  ): { rows: MemoryEntryRow[]; total: number } {
    const where = ["scope_id = ?"];
    const params: SqlValue[] = [scopeId];
    if (filter.type !== undefined) {
      where.push("type = ?");
      params.push(filter.type);
    }
    if (filter.status !== undefined) {
      where.push("status = ?");
      params.push(filter.status);
    }
    if (filter.tag !== undefined) {
      where.push("tags_json LIKE ? ESCAPE '\\'");
      params.push(`%"${escapeLike(filter.tag)}"%`);
    }
    const query = filter.query?.trim();
    if (query) {
      const pattern = `%${escapeLike(query)}%`;
      where.push(
        "(title LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR body_md LIKE ? ESCAPE '\\' OR tags_json LIKE ? ESCAPE '\\')",
      );
      params.push(pattern, pattern, pattern, pattern);
    }
    const whereSql = where.join(" AND ");
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS total FROM memory_entries WHERE ${whereSql}`)
      .get(...params) as unknown as { total: number } | undefined;
    const limit = Math.max(1, Math.trunc(filter.limit));
    const offset = Math.max(0, Math.trunc(filter.offset ?? 0));
    const rows = this.db
      .prepare(
        `SELECT * FROM memory_entries WHERE ${whereSql} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as unknown as MemoryEntryRow[];
    return { rows, total: Number(totalRow?.total ?? 0) };
  }

  updateMemoryEntry(id: string, patch: Partial<MemoryEntryRow>): void {
    updateRow(this.db, "memory_entries", id, patch, ENTRY_PATCH_COLUMNS);
  }

  /**
   * C8/T08 真 compare-and-swap：只有 revision 还等于 expected 时才写。
   * 同进程里查-改之间没有 await 本来就不会插队，但双进程（或以后多实例）
   * 靠应用层检查挡不住，条件必须进 UPDATE 本身。返回是否写中了。
   */
  updateMemoryEntryCas(
    id: string,
    expectedRevision: number,
    patch: Partial<MemoryEntryRow>,
  ): boolean {
    const entries = Object.entries(patch as Record<string, unknown>).filter(
      ([, value]) => value !== undefined,
    );
    for (const [key] of entries) {
      if (!ENTRY_PATCH_COLUMNS.has(key)) throw new Error(`非法列：${key}`);
    }
    if (entries.length === 0) return false;
    const result = this.db
      .prepare(
        `UPDATE memory_entries SET ${entries.map(([key]) => `${key} = ?`).join(", ")}
         WHERE id = ? AND revision = ?`,
      )
      .run(...entries.map(([, value]) => value as SqlValue), id, expectedRevision);
    return Number(result.changes) === 1;
  }

  /** 仅删除 entries 行；revisions/tombstones 由 service 管理。 */
  deleteMemoryEntry(id: string): void {
    this.db.prepare("DELETE FROM memory_entries WHERE id = ?").run(id);
  }

  // ---------- revisions ----------

  insertMemoryRevision(row: MemoryRevisionRow): void {
    insertRow(this.db, "memory_revisions", REVISION_COLUMNS, row);
  }

  listMemoryRevisions(entryId: string): MemoryRevisionRow[] {
    return this.db
      .prepare("SELECT * FROM memory_revisions WHERE entry_id = ? ORDER BY revision ASC")
      .all(entryId) as unknown as MemoryRevisionRow[];
  }

  // ---------- tombstones ----------

  insertMemoryTombstone(row: MemoryTombstoneRow): void {
    insertRow(this.db, "memory_tombstones", TOMBSTONE_COLUMNS, row);
  }

  findLatestTombstone(scopeId: string, entryId: string): MemoryTombstoneRow | undefined {
    return this.db
      .prepare(
        "SELECT * FROM memory_tombstones WHERE scope_id = ? AND entry_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
      )
      .get(scopeId, entryId) as unknown as MemoryTombstoneRow | undefined;
  }

  /** key 为 null 时不匹配（返回 undefined）。 */
  findTombstoneByIdempotency(scopeId: string, idempotencyKey: string | null): MemoryTombstoneRow | undefined {
    if (idempotencyKey === null) return undefined;
    return this.db
      .prepare(
        "SELECT * FROM memory_tombstones WHERE scope_id = ? AND idempotency_key = ? ORDER BY created_at DESC, id DESC LIMIT 1",
      )
      .get(scopeId, idempotencyKey) as unknown as MemoryTombstoneRow | undefined;
  }

  listMemoryTombstones(scopeId: string): MemoryTombstoneRow[] {
    return this.db
      .prepare("SELECT * FROM memory_tombstones WHERE scope_id = ? ORDER BY created_at DESC, id DESC")
      .all(scopeId) as unknown as MemoryTombstoneRow[];
  }

  // ---------- access events ----------

  insertMemoryAccessEvent(row: MemoryAccessEventRow): void {
    insertRow(this.db, "memory_access_events", ACCESS_EVENT_COLUMNS, row);
  }

  listMemoryAccessEvents(filter?: {
    scopeId?: string;
    actorKind?: string;
    actorId?: string;
    limit?: number;
  }): MemoryAccessEventRow[] {
    const where: string[] = [];
    const params: SqlValue[] = [];
    if (filter?.scopeId !== undefined) {
      where.push("scope_id = ?");
      params.push(filter.scopeId);
    }
    if (filter?.actorKind !== undefined) {
      where.push("actor_kind = ?");
      params.push(filter.actorKind);
    }
    if (filter?.actorId !== undefined) {
      where.push("actor_id = ?");
      params.push(filter.actorId);
    }
    const limit = Math.min(500, Math.max(1, Math.trunc(filter?.limit ?? 100)));
    const sql = `SELECT * FROM memory_access_events${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, id DESC LIMIT ?`;
    return this.db.prepare(sql).all(...params, limit) as unknown as MemoryAccessEventRow[];
  }

  // ---------- rule proposals ----------

  insertMemoryRuleProposal(row: MemoryRulesProposalRow): void {
    insertRow(this.db, "memory_rules_proposals", PROPOSAL_COLUMNS, row);
  }

  getMemoryRuleProposal(id: string): MemoryRulesProposalRow | undefined {
    return this.db
      .prepare("SELECT * FROM memory_rules_proposals WHERE id = ?")
      .get(id) as unknown as MemoryRulesProposalRow | undefined;
  }

  listMemoryRuleProposals(scopeId: string): MemoryRulesProposalRow[] {
    return this.db
      .prepare("SELECT * FROM memory_rules_proposals WHERE scope_id = ? ORDER BY created_at DESC, id DESC")
      .all(scopeId) as unknown as MemoryRulesProposalRow[];
  }

  /** CT5：更新规则提案状态（表无 updated_at 列，只改 status）。 */
  updateMemoryRuleProposalStatus(id: string, status: string): void {
    this.db.prepare("UPDATE memory_rules_proposals SET status = ? WHERE id = ?").run(status, id);
  }

  // ---------- jobs（memory_jobs；CT4） ----------

  insertMemoryJob(row: MemoryJobRow): void {
    insertRow(this.db, "memory_jobs", JOB_COLUMNS, row);
  }

  getMemoryJob(id: string): MemoryJobRow | undefined {
    return this.db
      .prepare("SELECT * FROM memory_jobs WHERE id = ?")
      .get(id) as unknown as MemoryJobRow | undefined;
  }

  /** 仅更新传入的键（白名单）；空 patch 直接返回。 */
  updateMemoryJob(
    id: string,
    patch: Partial<
      Pick<
        MemoryJobRow,
        | "status"
        | "result_json"
        | "error_json"
        | "attempts"
        | "max_attempts"
        | "lease_owner"
        | "lease_expires_at"
        | "budget_entry_id"
        | "payload_json"
        | "updated_at"
        | "started_at"
        | "ended_at"
        | "model_result_json"
        | "input_watermark"
        | "available_at"
      >
    >,
  ): void {
    updateRow(this.db, "memory_jobs", id, patch, JOB_PATCH_COLUMNS);
  }

  listMemoryJobs(filter?: { status?: string; kind?: string; scopeId?: string; limit?: number }): MemoryJobRow[] {
    const where: string[] = [];
    const params: SqlValue[] = [];
    if (filter?.status !== undefined) {
      where.push("status = ?");
      params.push(filter.status);
    }
    if (filter?.kind !== undefined) {
      where.push("kind = ?");
      params.push(filter.kind);
    }
    if (filter?.scopeId !== undefined) {
      where.push("scope_id = ?");
      params.push(filter.scopeId);
    }
    const limit = Math.min(200, Math.max(1, Math.trunc(filter?.limit ?? 50)));
    const sql = `SELECT * FROM memory_jobs${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, id DESC LIMIT ?`;
    return this.db.prepare(sql).all(...params, limit) as unknown as MemoryJobRow[];
  }

  findMemoryJobByIdempotencyKey(key: string): MemoryJobRow | undefined {
    return this.db
      .prepare("SELECT * FROM memory_jobs WHERE idempotency_key = ?")
      .get(key) as unknown as MemoryJobRow | undefined;
  }

  /** 该作用域最近一条 pending/running 的 dream 任务。 */
  findActiveDreamJob(scopeId: string): MemoryJobRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM memory_jobs
         WHERE kind = 'dream' AND scope_id = ? AND status IN ('pending', 'running')
         ORDER BY created_at DESC, id DESC LIMIT 1`,
      )
      .get(scopeId) as unknown as MemoryJobRow | undefined;
  }

  /**
   * 同步事务原子领取最旧可执行任务：pending，或 running 但租约已过期/缺失。
   * 领取后置 running、写租约并保留首次 started_at；无可领取任务返回 null。
   */
  claimNextMemoryJob(
    leaseOwner: string,
    leaseMs: number,
    nowIso: string,
    /** 本 tick 已处理过的 job。预算排队/失败回 pending 的队头不能饿死后面的任务。 */
    excludeIds: readonly string[] = [],
  ): MemoryJobRow | null {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const candidate = this.db
        .prepare(
          `SELECT * FROM memory_jobs
           WHERE ((status = 'pending' AND (available_at IS NULL OR available_at <= ?))
              OR (status = 'running' AND (lease_expires_at IS NULL OR lease_expires_at <= ?)))
             ${excludeIds.length > 0 ? `AND id NOT IN (${excludeIds.map(() => "?").join(",")})` : ""}
           ORDER BY created_at ASC, id ASC LIMIT 1`,
        )
        .get(nowIso, nowIso, ...excludeIds) as unknown as MemoryJobRow | undefined;
      if (candidate === undefined) {
        this.db.exec("COMMIT");
        return null;
      }
      const leaseExpiresAt = new Date(Date.parse(nowIso) + leaseMs).toISOString();
      this.db
        .prepare(
          `UPDATE memory_jobs
           SET status = 'running', lease_owner = ?, lease_expires_at = ?,
               started_at = COALESCE(started_at, ?), updated_at = ?
           WHERE id = ?`,
        )
        .run(leaseOwner, leaseExpiresAt, nowIso, nowIso, candidate.id);
      const updated = this.getMemoryJob(candidate.id) ?? null;
      this.db.exec("COMMIT");
      return updated;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * 回收租约已过期的 running 任务：attempts 已达上限 → failed + ended_at；
   * 否则清租约回 pending；均写入 error_json="lease_expired"。返回更新后的行。
   */
  recoverStaleMemoryJobs(nowIso: string): MemoryJobRow[] {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const stale = this.db
        .prepare(
          `SELECT * FROM memory_jobs
           WHERE status = 'running' AND (lease_expires_at IS NULL OR lease_expires_at <= ?)
           ORDER BY created_at ASC, id ASC`,
        )
        .all(nowIso) as unknown as MemoryJobRow[];
      const recovered: MemoryJobRow[] = [];
      for (const row of stale) {
        if (Number(row.attempts) >= Number(row.max_attempts)) {
          this.updateMemoryJob(row.id, {
            status: "failed",
            ended_at: nowIso,
            error_json: "lease_expired",
            updated_at: nowIso,
          });
        } else {
          this.updateMemoryJob(row.id, {
            status: "pending",
            lease_owner: null,
            lease_expires_at: null,
            error_json: "lease_expired",
            updated_at: nowIso,
          });
        }
        const latest = this.getMemoryJob(row.id);
        if (latest !== undefined) recovered.push(latest);
      }
      this.db.exec("COMMIT");
      return recovered;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  // ---------- dream runs（memory_dream_runs；CT4） ----------

  insertMemoryDreamRun(row: MemoryDreamRunRow): void {
    insertRow(this.db, "memory_dream_runs", DREAM_RUN_COLUMNS, row);
  }

  getMemoryDreamRun(id: string): MemoryDreamRunRow | undefined {
    return this.db
      .prepare("SELECT * FROM memory_dream_runs WHERE id = ?")
      .get(id) as unknown as MemoryDreamRunRow | undefined;
  }

  /** 仅更新传入的键（白名单）；空 patch 直接返回。 */
  updateMemoryDreamRun(
    id: string,
    patch: Partial<
      Pick<MemoryDreamRunRow, "status" | "report_json" | "snapshot_json" | "started_at" | "ended_at" | "rolled_back_at">
    >,
  ): void {
    updateRow(this.db, "memory_dream_runs", id, patch, DREAM_RUN_PATCH_COLUMNS);
  }

  listMemoryDreamRuns(scopeId: string, limit?: number): MemoryDreamRunRow[] {
    const capped = Math.min(100, Math.max(1, Math.trunc(limit ?? 20)));
    return this.db
      .prepare("SELECT * FROM memory_dream_runs WHERE scope_id = ? ORDER BY created_at DESC, id DESC LIMIT ?")
      .all(scopeId, capped) as unknown as MemoryDreamRunRow[];
  }

  /** 按 job_id 取最新一条运行记录。 */
  findMemoryDreamRunByJobId(jobId: string): MemoryDreamRunRow | undefined {
    return this.db
      .prepare(
        "SELECT * FROM memory_dream_runs WHERE job_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
      )
      .get(jobId) as unknown as MemoryDreamRunRow | undefined;
  }

  // ---------- settings（memory_settings；CT4） ----------

  getMemorySetting(key: string): string | null {
    const row = this.db
      .prepare("SELECT value_json FROM memory_settings WHERE key = ?")
      .get(key) as unknown as { value_json: string } | undefined;
    return row === undefined ? null : row.value_json;
  }

  setMemorySetting(key: string, valueJson: string, updatedAt: string): void {
    this.db
      .prepare(
        `INSERT INTO memory_settings (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(key, valueJson, updatedAt);
  }

  // ---------- session memory settings（session_memory_settings；CT5 v3） ----------

  getSessionMemorySettings(sessionId: string): SessionMemorySettingsRow | undefined {
    return this.db
      .prepare("SELECT * FROM session_memory_settings WHERE session_id = ?")
      .get(sessionId) as unknown as SessionMemorySettingsRow | undefined;
  }

  upsertSessionMemorySettings(row: SessionMemorySettingsRow): void {
    this.db
      .prepare(
        `INSERT INTO session_memory_settings (session_id, mode, extract_enabled, private, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           mode = excluded.mode,
           extract_enabled = excluded.extract_enabled,
           private = excluded.private,
           updated_at = excluded.updated_at`,
      )
      .run(row.session_id, row.mode, row.extract_enabled, row.private ?? 0, row.updated_at);
  }

  /** 全部会话记忆设置行（备份过滤私有/关记忆会话时用；没行的会话就是 default+非私有）。 */
  listSessionMemorySettings(): SessionMemorySettingsRow[] {
    return this.db
      .prepare("SELECT * FROM session_memory_settings ORDER BY session_id ASC")
      .all() as unknown as SessionMemorySettingsRow[];
  }

  deleteSessionMemorySettings(sessionId: string): void {
    this.db.prepare("DELETE FROM session_memory_settings WHERE session_id = ?").run(sessionId);
  }

  // ---------- C9 会话删除连带清理（扫描在 service，落库在这里） ----------

  listAllMemoryEntries(): MemoryEntryRow[] {
    return this.db
      .prepare("SELECT * FROM memory_entries ORDER BY scope_id ASC, id ASC")
      .all() as unknown as MemoryEntryRow[];
  }

  listAllMemoryJobs(): MemoryJobRow[] {
    return this.db
      .prepare("SELECT * FROM memory_jobs ORDER BY created_at ASC, id ASC")
      .all() as unknown as MemoryJobRow[];
  }

  listAllDreamRuns(): MemoryDreamRunRow[] {
    return this.db
      .prepare("SELECT * FROM memory_dream_runs ORDER BY created_at ASC, id ASC")
      .all() as unknown as MemoryDreamRunRow[];
  }

  /** 整条删后台任务，连它名下的 dream run 一起——payload/snapshot 里可能有会话原文。 */
  deleteMemoryJob(id: string): void {
    this.db.prepare("DELETE FROM memory_dream_runs WHERE job_id = ?").run(id);
    this.db.prepare("DELETE FROM memory_jobs WHERE id = ?").run(id);
  }

  updateDreamRunText(id: string, reportJson: string | null, snapshotJson: string | null): void {
    this.db
      .prepare("UPDATE memory_dream_runs SET report_json = ?, snapshot_json = ? WHERE id = ?")
      .run(reportJson, snapshotJson, id);
  }

  listGrantsForPrincipal(principalKind: string, principalId: string): MemoryScopeGrantRow[] {
    return this.db
      .prepare(
        "SELECT * FROM memory_scope_grants WHERE principal_kind = ? AND principal_id = ? ORDER BY scope_id ASC",
      )
      .all(principalKind, principalId) as unknown as MemoryScopeGrantRow[];
  }

  deleteGrantsForPrincipal(principalKind: string, principalId: string): void {
    this.db
      .prepare("DELETE FROM memory_scope_grants WHERE principal_kind = ? AND principal_id = ?")
      .run(principalKind, principalId);
  }

  // ---------- C12-C16：去重/墓碑/视图账/租约心跳 ----------

  findEntryByContentHash(scopeId: string, hash: string): MemoryEntryRow | undefined {
    return this.db
      .prepare(
        "SELECT * FROM memory_entries WHERE scope_id = ? AND content_hash = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 1",
      )
      .get(scopeId, hash) as unknown as MemoryEntryRow | undefined;
  }

  findEntryByFactKey(scopeId: string, factKey: string): MemoryEntryRow | undefined {
    return this.db
      .prepare(
        "SELECT * FROM memory_entries WHERE scope_id = ? AND fact_key = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 1",
      )
      .get(scopeId, factKey) as unknown as MemoryEntryRow | undefined;
  }

  /** 实例内部密钥（绝不经 API/视图对外暴露），供 keyed 墓碑指纹使用。 */
  getOrCreateInternalSecret(name: string, now: string): string {
    const existing = this.db
      .prepare("SELECT value FROM memory_internal_secrets WHERE name = ?")
      .get(name) as unknown as { value: string } | undefined;
    if (existing !== undefined) return existing.value;
    const generated = randomBytes(32).toString("hex");
    this.db
      .prepare("INSERT OR IGNORE INTO memory_internal_secrets (name, value, created_at) VALUES (?, ?, ?)")
      .run(name, generated, now);
    const row = this.db
      .prepare("SELECT value FROM memory_internal_secrets WHERE name = ?")
      .get(name) as unknown as { value: string };
    return row.value;
  }

  /** 内容级墓碑：先走索引精确匹配，未命中再做无明文 keyed SimHash/MinHash 指纹比对。 */
  findContentTombstone(
    scopeId: string,
    keys: {
      contentHash?: string | null;
      factKey?: string | null;
      bodyKey?: string | null;
      fingerprint?: TombstoneFingerprint | null;
    },
  ): MemoryTombstoneRow | undefined {
    const clauses: string[] = [];
    const params: SqlValue[] = [scopeId];
    if (keys.contentHash) { clauses.push("content_hash = ?"); params.push(keys.contentHash); }
    if (keys.factKey) { clauses.push("fact_key = ?"); params.push(keys.factKey); }
    if (keys.bodyKey) { clauses.push("body_key = ?"); params.push(keys.bodyKey); }
    if (clauses.length > 0) {
      const exact = this.db
        .prepare(
          `SELECT * FROM memory_tombstones WHERE scope_id = ? AND (${clauses.join(" OR ")}) ORDER BY created_at DESC LIMIT 1`,
        )
        .get(...params) as unknown as MemoryTombstoneRow | undefined;
      if (exact !== undefined) return exact;
    }
    if (keys.fingerprint) {
      const rows = this.db
        .prepare(
          "SELECT * FROM memory_tombstones WHERE scope_id = ? AND simhash_hex IS NOT NULL AND minhash_sig IS NOT NULL ORDER BY created_at DESC LIMIT 500",
        )
        .all(scopeId) as unknown as MemoryTombstoneRow[];
      for (const row of rows) {
        if (matchesTombstoneFingerprint(keys.fingerprint, row).matched) return row;
      }
    }
    return undefined;
  }

  deleteMemoryRevisions(entryId: string): number {
    const result = this.db.prepare("DELETE FROM memory_revisions WHERE entry_id = ?").run(entryId);
    return Number(result.changes);
  }

  getMemoryRevision(entryId: string, revision: number): MemoryRevisionRow | undefined {
    return this.db
      .prepare("SELECT * FROM memory_revisions WHERE entry_id = ? AND revision = ?")
      .get(entryId, revision) as unknown as MemoryRevisionRow | undefined;
  }

  setRevisionSnapshot(entryId: string, revision: number, snapshotJson: string): void {
    this.db
      .prepare("UPDATE memory_revisions SET snapshot_json = ? WHERE entry_id = ? AND revision = ? AND snapshot_json IS NULL")
      .run(snapshotJson, entryId, revision);
  }

  listViewFiles(scopeId: string): MemoryViewFileRow[] {
    return this.db
      .prepare("SELECT * FROM memory_view_files WHERE scope_id = ? ORDER BY entry_id ASC")
      .all(scopeId) as unknown as MemoryViewFileRow[];
  }

  upsertViewFile(row: MemoryViewFileRow): void {
    this.db
      .prepare(
        `INSERT INTO memory_view_files (scope_id, entry_id, path, written_hash, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(scope_id, entry_id) DO UPDATE SET path = excluded.path,
           written_hash = excluded.written_hash, updated_at = excluded.updated_at`,
      )
      .run(row.scope_id, row.entry_id, row.path, row.written_hash, row.updated_at);
  }

  deleteViewFile(scopeId: string, entryId: string): void {
    this.db.prepare("DELETE FROM memory_view_files WHERE scope_id = ? AND entry_id = ?").run(scopeId, entryId);
  }

  /**
   * C14 租约心跳：只有还握着租约的那个 owner 能续。模型轮次能跑
   * 600 秒、租约 30 秒，没心跳时双进程必重复执行重复付钱。
   */
  renewMemoryJobLease(jobId: string, leaseOwner: string, leaseExpiresAt: string, nowIso: string): boolean {
    const result = this.db
      .prepare(
        "UPDATE memory_jobs SET lease_expires_at = ?, updated_at = ? WHERE id = ? AND status = 'running' AND lease_owner = ?",
      )
      .run(leaseExpiresAt, nowIso, jobId, leaseOwner);
    return Number(result.changes) === 1;
  }

  /** 经济账要的访问事件（不限 500 条；本地库，窗口由调用方给）。 */
  listAccessEventsSince(sinceIso: string | null): MemoryAccessEventRow[] {
    return (sinceIso === null
      ? this.db.prepare("SELECT * FROM memory_access_events ORDER BY created_at ASC").all()
      : this.db
          .prepare("SELECT * FROM memory_access_events WHERE created_at >= ? ORDER BY created_at ASC")
          .all(sinceIso)) as unknown as MemoryAccessEventRow[];
  }

  private tx: ReturnType<typeof nestedTransaction> | null = null;

  /** 可嵌套事务，见 db-guard 的 nestedTransaction。 */
  transaction<T>(fn: () => T): T {
    this.tx ??= nestedTransaction(this.db);
    return this.tx(fn);
  }
}
