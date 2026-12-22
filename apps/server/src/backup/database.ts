import { loc, type LocalizedText } from "@nexuscore/contracts";
import { localized } from "../locale.js";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

/**
 * C18/C19 数据库一致性快照与恢复。
 *
 * 旧实现逐表普通查询（还只查三张会话表），运行中备份能拿到半个回合，
 * 团队使命记忆账本压根不进包。这里在单个读事务里把整库导出成 JSON
 * （SQLite WAL 下读事务就是一个时点），主库和 NexusMemory 各一份。
 * 是 JSON 不是 .sqlite 二进制：跨版本恢复时按列名对齐，多列丢弃并
 * 报告、少列用默认值；用户也能自己打开看。
 *
 * 不进包的表分三类，理由写在清单里：
 * - 凭据与身份（credential_refs 走加密的秘密清单；identity/tool-bridge
 *   令牌是本机身份，换机必须重新发，搬过去等于搬钥匙）；
 * - 本机运行状态（安装任务、登录尝试——新机器上没有意义，还带着源机路径）；
 * - 迁移账本（新机器的 schema 由新机器的程序决定）。
 */

// 声明表存双版，出门时解析（模块级 localized 会冻住语言，见 docs/I18N.md）。
export const EXCLUDED_TABLES: Record<string, LocalizedText> = {
  credential_refs: loc("凭据引用随加密的秘密清单走，后端名不能跟着包跨机", "Credential references travel with the encrypted secret list; backend names can't cross machines with the package"),
  identity_credentials: loc("本机身份令牌，换机重新发", "This machine's identity tokens, reissued on the new machine"),
  tool_bridge_credentials: loc("轮次级工具桥凭据，本机身份", "Per-turn tool-bridge credentials, local identity"),
  install_jobs: loc("本机安装状态，带着源机路径", "Local install state, carrying source-machine paths"),
  auth_login_attempts: loc("本机登录尝试", "Local sign-in attempts"),
  tool_call_log: loc("轮次工具幂等账，本机运行状态；搬过去会让新机器的同号调用误认旧结果", "Per-turn tool idempotency ledger, local state; carrying it over would make the new machine mistake old results for its own"),
  auth_import_plans: loc("本机导入计划，带着源机路径", "Local import plans, carrying source-machine paths"),
  search_fts: loc("全文索引是派生数据，恢复后按轮次重建", "The full-text index is derived and rebuilds from turns after restore"),
  schema_migrations: loc("schema 版本由目标机程序决定", "The target machine's program decides the schema version"),
  memory_migrations: loc("schema 版本由目标机程序决定", "The target machine's program decides the schema version"),
};

export interface TableDump {
  schema: string | null;
  columns: string[];
  rows: Record<string, unknown>[];
}

export interface DatabaseDump {
  kind: "nexuscore-database" | "nexusmemory-database";
  taken_at: string;
  tables: Record<string, TableDump>;
  excluded: { table: string; reason: string }[];
  notes: string[];
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

function tableNames(db: DatabaseSync): { name: string; sql: string | null }[] {
  return db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as unknown as { name: string; sql: string | null }[];
}

function columnsOf(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info("${table}")`).all() as unknown as { name: string }[]).map((c) => c.name);
}

function jsonable(value: unknown): unknown {
  if (typeof value === "bigint") return Number(value);
  if (value instanceof Uint8Array) return { __blob_b64: Buffer.from(value).toString("base64") };
  return value;
}

export interface SnapshotOptions {
  excludedSessionIds?: ReadonlySet<string>;
  now?: () => string;
}

/** 单个读事务里导出整库。私有会话和没跑完的回合在事务内剔掉。 */
export function snapshotDatabase(
  db: DatabaseSync,
  kind: DatabaseDump["kind"],
  opts: SnapshotOptions = {},
): DatabaseDump {
  const notes: string[] = [];
  const excluded: DatabaseDump["excluded"] = [];
  const tables: Record<string, TableDump> = {};
  db.exec("BEGIN");
  try {
    // 先算要剔的会话和回合，全程用同一时点的视图。
    const has = (t: string) => tableNames(db).some((item) => item.name === t);
    const droppedSessions = new Set<string>(opts.excludedSessionIds ?? []);
    const droppedTurns = new Set<string>();
    const droppedSessionTurns = new Set<string>();
    const droppedSessionAttachments = new Set<string>();
    if (kind === "nexuscore-database" && has("turns")) {
      const running = db
        .prepare("SELECT id FROM turns WHERE status IN ('running','queued','pending','in_progress')")
        .all() as unknown as { id: string }[];
      for (const row of running) droppedTurns.add(row.id);
      if (running.length > 0) notes.push(localized(loc(`${running.length} 个没跑完的回合没进包（运行中备份不拿半个回合）`, `${running.length} unfinished turns stayed out (a backup taken mid-run doesn't grab half a turn)`)));
      if (droppedSessions.size > 0) {
        for (const sid of droppedSessions) {
          for (const row of db.prepare("SELECT id FROM turns WHERE session_id = ?").all(sid) as unknown as { id: string }[]) {
            droppedSessionTurns.add(row.id);
          }
        }
      }
    }
    if (kind === "nexuscore-database" && has("attachments") && droppedSessions.size > 0) {
      for (const sid of droppedSessions) {
        for (const row of db.prepare("SELECT id FROM attachments WHERE session_id = ?").all(sid) as unknown as { id: string }[]) {
          droppedSessionAttachments.add(row.id);
        }
      }
    }
    if (droppedSessions.size > 0) notes.push(localized(loc(`${droppedSessions.size} 个私有或关了记忆的会话没进包（连带回合、事件和绑定）`, `${droppedSessions.size} private or memory-off sessions stayed out (with their turns, events and bindings)`)));
    for (const { name, sql } of tableNames(db)) {
      if (!IDENT.test(name) || name.startsWith("search_fts_")) continue;
      if (Object.hasOwn(EXCLUDED_TABLES, name)) {
        excluded.push({ table: name, reason: localized(EXCLUDED_TABLES[name]!) });
        continue;
      }
      const columns = columnsOf(db, name);
      let rows = (db.prepare(`SELECT * FROM "${name}"`).all() as unknown as Record<string, unknown>[])
        .map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, jsonable(v)])));
      if (droppedSessions.size > 0) {
        if (name === "sessions") rows = rows.filter((r) => !droppedSessions.has(String(r["id"])));
        else if (columns.includes("session_id")) rows = rows.filter((r) => !droppedSessions.has(String(r["session_id"])));
        if (name === "session_memory_settings") rows = rows.filter((r) => !droppedSessions.has(String(r["session_id"])));
        // 交接表有 from/to 两列，没有 session_id；envelope_text 里带着旧会话原话，不能漏进备份。
        if (name === "session_handoffs") {
          rows = rows.filter((r) => !droppedSessions.has(String(r["from_session_id"])) && !droppedSessions.has(String(r["to_session_id"])));
        }
      }
      if (name === "turns") rows = rows.filter((r) => !droppedTurns.has(String(r["id"])));
      if (name === "turn_attachments" && (droppedTurns.size > 0 || droppedSessionTurns.size > 0 || droppedSessionAttachments.size > 0)) {
        rows = rows.filter((r) =>
          !droppedTurns.has(String(r["turn_id"]))
          && !droppedSessionTurns.has(String(r["turn_id"]))
          && !droppedSessionAttachments.has(String(r["attachment_id"])),
        );
      }
      if (name === "turn_baselines" && droppedTurns.size > 0) {
        rows = rows.filter((r) => !droppedTurns.has(String(r["turn_id"])));
      }
      if (name === "attachments" && droppedTurns.size > 0) {
        // 附件本体留（用户上传的），只摘掉没进包的轮次引用，别恢复出悬空外键。
        rows = rows.map((r) => (r["turn_id"] !== null && droppedTurns.has(String(r["turn_id"])) ? { ...r, turn_id: null } : r));
      }
      if (name === "events") rows = rows.filter((r) => r["turn_id"] === null || !droppedTurns.has(String(r["turn_id"])));
      if (name === "sessions") {
        // 恢复出来的会话不该是「运行中」——那个进程在源机器上。
        rows = rows.map((r) => (r["status"] === "running" ? { ...r, status: "idle" } : r));
      }
      tables[name] = { schema: sql, columns, rows };
    }
    db.exec("ROLLBACK");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* 已回滚 */ }
    throw error;
  }
  return { kind, taken_at: (opts.now ?? (() => new Date().toISOString()))(), tables, excluded, notes };
}

export function snapshotMemoryFile(file: string, opts: SnapshotOptions = {}): DatabaseDump | null {
  if (!existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return snapshotDatabase(db, "nexusmemory-database", opts);
  } finally {
    db.close();
  }
}

export interface RestoreDatabaseReport {
  tables: { table: string; rows: number; dropped_columns: string[]; created: boolean }[];
  skipped: { table: string; reason: string }[];
  paused_missions: number;
  paused_schedules: number;
  held_queue_items: number;
}

function valueOf(value: unknown): string | number | bigint | Uint8Array | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "object" && typeof (value as { __blob_b64?: unknown }).__blob_b64 === "string") {
    return Buffer.from((value as { __blob_b64: string }).__blob_b64, "base64");
  }
  return JSON.stringify(value);
}

/**
 * 恢复整库，一个事务。replace = 包里的表先清再灌（换机迁移）；
 * merge = 按主键覆盖合并，事件按内容去重，恢复两次不翻倍。
 *
 * BAK-12：使命和唤醒恢复后一律暂停。覆盖面补上使命的那天这条就得
 * 同批做——一恢复就自动开跑烧钱、还可能在没装齐的环境里乱跑，
 * 是最不能接受的那种惊喜。用户逐个确认环境和凭据后再启用。
 */
export function restoreDatabase(
  db: DatabaseSync,
  dump: DatabaseDump,
  strategy: "replace" | "merge",
): RestoreDatabaseReport {
  const report: RestoreDatabaseReport = { tables: [], skipped: [], paused_missions: 0, paused_schedules: 0, held_queue_items: 0 };
  db.exec("PRAGMA foreign_keys = OFF");
  db.exec("BEGIN");
  try {
    const existing = new Set(tableNames(db).map((t) => t.name));
    const affectedByTable = new Map<string, Set<string>>();
    for (const [name, table] of Object.entries(dump.tables)) {
      if (!IDENT.test(name) || Object.hasOwn(EXCLUDED_TABLES, name)) {
        report.skipped.push({ table: name, reason: localized(loc("不恢复的表（凭据/身份/本机状态）", "Tables that aren't restored (credentials / identity / local state)")) });
        continue;
      }
      let created = false;
      if (!existing.has(name)) {
        // 目标机还没有这张表（比如没装过某功能）：用包里的建表语句补，
        // 只认 CREATE TABLE 一条，别的 SQL 一概不跑。
        const sql = table.schema?.trim() ?? "";
        if (!/^CREATE TABLE (IF NOT EXISTS )?["\[]?[A-Za-z_][A-Za-z0-9_]*["\]]?\s*\(/i.test(sql) || sql.includes(";")) {
          report.skipped.push({ table: name, reason: localized(loc("目标机没有这张表，包里的建表语句也不合规", "The target machine doesn't have this table, and the package's CREATE statement isn't compliant either")) });
          continue;
        }
        db.exec(sql);
        created = true;
      }
      const targetColumns = columnsOf(db, name);
      const usable = table.columns.filter((c) => targetColumns.includes(c) && IDENT.test(c));
      const dropped = table.columns.filter((c) => !usable.includes(c));
      if (usable.length === 0) {
        report.skipped.push({ table: name, reason: localized(loc("没有能对齐的列", "No columns line up")) });
        continue;
      }
      if (strategy === "replace") db.exec(`DELETE FROM "${name}"`);
      let rows = table.rows;
      // 事件幂等：merge 时按 (session, turn, ts, type, data) 去重，
      // seq 是本机自增，不能跟着包走。
      const columns = name === "events" && strategy === "merge" ? usable.filter((c) => c !== "seq") : usable;
      if (name === "events" && strategy === "merge") {
        const dedupeCols = ["session_id", "turn_id", "ts", "type", "data_json"].filter((c) => targetColumns.includes(c));
        if (dedupeCols.length > 0) {
          const seen = new Set(
            (db.prepare(`SELECT ${dedupeCols.map((c) => `"${c}"`).join(", ")} FROM events`).all() as unknown as Record<string, unknown>[])
              .map((r) => JSON.stringify(dedupeCols.map((c) => r[c] ?? null))),
          );
          rows = rows.filter((r) => !seen.has(JSON.stringify(dedupeCols.map((c) => r[c] ?? null))));
        }
      }
      const verb = strategy === "merge" ? "INSERT OR REPLACE" : "INSERT";
      const stmt = db.prepare(
        `${verb} INTO "${name}" (${columns.map((c) => `"${c}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      );
      for (const row of rows) stmt.run(...columns.map((c) => valueOf(row[c])));
      if (strategy === "merge" && usable.includes("id")) {
        const ids = new Set(rows.map((r) => r["id"]).filter((v): v is string => typeof v === "string" && v !== ""));
        affectedByTable.set(name, ids);
      }
      report.tables.push({ table: name, rows: rows.length, dropped_columns: dropped, created });
    }
    if (dump.kind === "nexuscore-database") {
      const names = new Set(tableNames(db).map((t) => t.name));
      const runScopedUpdate = (table: string, baseSql: string, params: (string | number | null)[] = []): number => {
        if (!names.has(table)) return 0;
        if (strategy === "merge") {
          const ids = [...(affectedByTable.get(table) ?? [])];
          if (ids.length === 0) return 0;
          let changed = 0;
          for (let i = 0; i < ids.length; i += 400) {
            const chunk = ids.slice(i, i + 400);
            const ph = chunk.map(() => "?").join(", ");
            const res = db.prepare(`${baseSql} AND id IN (${ph})`).run(...params, ...chunk);
            changed += Number(res.changes);
          }
          return changed;
        }
        return Number(db.prepare(baseSql).run(...params).changes);
      };
      if (names.has("missions")) {
        report.paused_missions = runScopedUpdate(
          "missions",
          "UPDATE missions SET status='paused', next_wake_at=NULL WHERE status IN ('running','sleeping','waiting_approval','budget_blocked','recovering','ready')",
        );
      }
      if (names.has("schedules")) {
        report.paused_schedules = runScopedUpdate(
          "schedules",
          "UPDATE schedules SET status='paused', next_wake_at=NULL WHERE status='active'",
        );
      }
      if (names.has("wake_schedules")) {
        report.paused_schedules += runScopedUpdate(
          "wake_schedules",
          "UPDATE wake_schedules SET status='paused' WHERE status='active'",
        );
      }
      if (names.has("managed_extensions")) {
        runScopedUpdate("managed_extensions", "UPDATE managed_extensions SET enabled=0 WHERE kind='mcp'");
      }
      if (names.has("trigger_events")) {
        runScopedUpdate("trigger_events", "UPDATE trigger_events SET status='skipped' WHERE status IN ('pending','claimed')");
      }
      if (names.has("team_deliveries")) {
        runScopedUpdate(
          "team_deliveries",
          "UPDATE team_deliveries SET status='failed', validation_error=? WHERE status='pending'",
          [localized(loc("备份恢复后暂停：环境确认后再人工重试", "Paused after a backup restore: retry by hand once you've confirmed the environment"))],
        );
      }
      if (names.has("session_queue")) {
        report.held_queue_items = runScopedUpdate(
          "session_queue",
          "UPDATE session_queue SET status='held', last_error=? WHERE status='queued'",
          [localized(loc("备份恢复后暂停：确认环境后点继续发送", "Held after a backup restore: press continue once you've confirmed the environment"))],
        );
      }
      if (names.has("sessions")) {
        runScopedUpdate("sessions", "UPDATE sessions SET status='idle' WHERE status='running'");
      }
      if (strategy === "replace" && names.has("search_fts")) {
        // 整库替换后清空派生全文索引，免得已不在包里的旧会话/旧轮次继续出现在搜索里；
        // 下次搜索时 backfillSearch 会按恢复后的轮次重建。
        db.exec("DELETE FROM search_fts");
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* 已回滚 */ }
    throw error;
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
  return report;
}
