/**
 * D11 诊断可见：后台为什么没干活，用户在一处看得见。
 *
 * 以前失败散在各处：团队 worker 的异常进了团队事件流（得先知道
 * 是哪个团队），唤醒 tick 的异常整层吞掉，崩溃留下的 unknown
 * 工具调用和唤醒谁都列不出来，库的完整性和快照更没地方看。
 * 用户遇到「它不动了」只能翻日志文件，或者干脆以为产品坏了。
 *
 * 这里不建新表（第七阶段迁移号归线一）：worker 错误是 app_kv 里
 * 的环形缓冲，unknown 清单现查各表，库健康现跑检查。诊断包是
 * 这份快照加环境信息，整棵脱敏后才落盘——它存在的意义就是能
 * 直接发给人看，里面不许有 Key、令牌或会话正文。
 */
import { join } from "node:path";
import type { Store } from "./db.js";
import { checkDatabaseIntegrity, inspectDatabase, listDatabaseSnapshots, writePrivateFile } from "./db-guard.js";
import { readCleanupQueue } from "./adapters/temp-files.js";
import { redactDeep, redactText } from "./tool-bridge/redact.js";

export const WORKER_ERRORS_KV = "diagnostics.worker_errors";
const WORKER_ERROR_KEEP = 100;

export interface WorkerErrorEntry {
  at: string;
  worker: string;
  phase: string | null;
  message: string;
}

/** 记一条 worker 异常。诊断写失败不许拖垮 worker 本身。 */
export function recordWorkerError(store: Store, worker: string, error: unknown, phase?: string): void {
  const message = redactText(error instanceof Error ? error.message : String(error)).slice(0, 500);
  console.error(`[${worker}] ${phase ?? ""} ${message}`);
  try {
    const entries = listWorkerErrors(store);
    entries.unshift({ at: new Date().toISOString(), worker, phase: phase ?? null, message });
    store.setKv(WORKER_ERRORS_KV, JSON.stringify(entries.slice(0, WORKER_ERROR_KEEP)), new Date().toISOString());
  } catch {
    // 库都写不进去时日志里至少有一条。
  }
}

export function listWorkerErrors(store: Store): WorkerErrorEntry[] {
  try {
    const raw = store.getKv(WORKER_ERRORS_KV);
    const parsed = raw === undefined ? [] : (JSON.parse(raw) as unknown);
    return Array.isArray(parsed) ? (parsed as WorkerErrorEntry[]) : [];
  } catch {
    return [];
  }
}

function rows(store: Store, sql: string, ...params: (string | number)[]): Record<string, unknown>[] {
  try {
    return store.db.prepare(sql).all(...params) as unknown as Record<string, unknown>[];
  } catch {
    return []; // 老库/没这张表：诊断不该因为缺一张表整页打不开
  }
}

export class DiagnosticsService {
  constructor(
    private readonly store: Store,
    private readonly dataDir: string,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  /**
   * 一页看全：库健康与快照、崩溃留下的 unknown、在跑与卡住的、
   * 最近的 worker 异常、删不掉的临时文件。full 才跑完整
   * integrity_check（大库贵），默认 quick。
   */
  snapshot(full = false): Record<string, unknown> {
    const store = this.store;
    const integrity = checkDatabaseIntegrity(store.db, full);
    const versions = rows(store, "SELECT version FROM schema_migrations ORDER BY version").map((r) => Number(r["version"]));
    return {
      at: this.now(),
      database: {
        file: store.databaseFile,
        schema_version: versions.length > 0 ? Math.max(...versions) : null,
        integrity: { ok: integrity.ok, full, problems: integrity.problems.slice(0, 20), foreign_key_problems: integrity.foreignKeyProblems },
        migrated_this_start: store.migrated,
        pre_migration_snapshot: store.preMigrationSnapshot,
        snapshots: listDatabaseSnapshots(store.databaseFile),
      },
      memory_database: inspectDatabase(join(this.dataDir, "memory", "memory.sqlite3"), "memory_migrations"),
      // 崩溃留下的账。每一类都点名到行，用户能照着核对再决定，
      // 系统不会自己重做其中任何一条。
      unknown: {
        turns: rows(store,
          "SELECT id, session_id, started_at, ended_at FROM turns WHERE status='unknown' ORDER BY started_at DESC LIMIT 50"),
        tool_calls: rows(store,
          "SELECT session_id, tool, call_id, created_at, finished_at FROM tool_call_log WHERE status='unknown' ORDER BY created_at DESC LIMIT 50"),
        wakes: rows(store,
          "SELECT id, owner_kind, owner_id, kind, status, last_result, next_wake_at FROM wake_schedules WHERE last_result LIKE 'unknown:%' ORDER BY updated_at DESC LIMIT 50"),
        tasks_in_review: rows(store,
          "SELECT id, team_id, title, status_reason, updated_at FROM team_tasks WHERE status='review' ORDER BY updated_at DESC LIMIT 50"),
      },
      running: {
        turns: rows(store, "SELECT id, session_id, status, started_at FROM turns WHERE status IN ('running','waiting_approval') ORDER BY started_at LIMIT 50"),
        mission_cycles: rows(store, "SELECT id, mission_id, lease_owner, lease_expires_at FROM mission_cycles WHERE status='running' LIMIT 50"),
        install_jobs: rows(store, "SELECT id, harness_id, status, phase FROM install_jobs WHERE status IN ('queued','running') LIMIT 20"),
      },
      // 第七阶段新表：队列卡住也是「它不动了」的一种。只给 id 和
      // 状态，排队文本是会话正文，不进诊断包。
      session_queue: rows(store,
        "SELECT id, session_id, position, status, last_error, created_at FROM session_queue WHERE status IN ('held','failed') ORDER BY created_at LIMIT 50"),
      worker_errors: listWorkerErrors(store).slice(0, 50),
      // 临时文件可能含凭据：只给路径和错误码，内容一个字都不带。
      temp_cleanup_queue: readCleanupQueue(this.dataDir),
      emergency_stop: (() => {
        try {
          const raw = store.getKv("security.emergency_stop");
          return raw === undefined ? { engaged: false } : (JSON.parse(raw) as Record<string, unknown>);
        } catch { return { engaged: true, reason: "record unreadable" }; }
      })(),
    };
  }

  /**
   * 脱敏诊断包：快照 + 运行环境，整棵过脱敏再落 0600。
   * 不含会话正文、记忆、凭据、供应商配置——诊断包要能直接发出去，
   * 含什么比不含什么更需要克制。
   */
  exportBundle(): { path: string; bundle: Record<string, unknown> } {
    const bundle = redactDeep({
      kind: "nexuscore-diagnostics/1",
      exported_at: this.now(),
      platform: { os: process.platform, arch: process.arch, node: process.version },
      contains: "database health, crash leftovers (ids only), stuck session queue items (ids and status only), worker errors, cleanup queue. No session text, memory, credentials, or provider configuration.",
      diagnostics: this.snapshot(true),
    }) as Record<string, unknown>;
    const path = join(this.dataDir, "diagnostics", `diagnostics-${this.now().replace(/[:.]/g, "-")}.json`);
    writePrivateFile(path, `${JSON.stringify(bundle, null, 2)}\n`);
    return { path, bundle };
  }
}
