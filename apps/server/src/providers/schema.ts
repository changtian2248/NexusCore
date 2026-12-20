import type { Store } from "../db.js";

/**
 * A4/A6 的表，就地建、不进 db.ts 的迁移表。
 *
 * 理由很实际：第二阶段四条线并行，全都会去抢 MIGRATIONS 的下一个版本号，
 * 合并时必撞。功能自己的表用幂等 DDL 建在功能目录里，合并就只是加文件。
 * 代价是 schema 不在一处看全——等四条线合完、表形稳定了，再由主控统一
 * 收进迁移表，那时候收是一次机械搬运。
 *
 * 规矩：这里只许 CREATE IF NOT EXISTS 和「列不存在才加」，不许改别人的表。
 * 会话绑实例因此是独立的绑定表，不是往 sessions 加列。
 */

function ensureColumn(store: Store, table: string, column: string, ddl: string): void {
  const columns = store.db.prepare(`PRAGMA table_info(${table})`).all() as unknown as {
    name: string;
  }[];
  if (columns.some((row) => row.name === column)) return;
  store.db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}

let done = new WeakSet<Store>();

export function ensureProviderSchema(store: Store): void {
  if (done.has(store)) return;
  store.db.exec(`
    -- 凭据引用。明文永远不在这张表里：只有引用、后端、末四位和版本。
    CREATE TABLE IF NOT EXISTS credential_refs (
      ref TEXT PRIMARY KEY,
      backend TEXT NOT NULL,
      last4 TEXT,
      version INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      protocol TEXT NOT NULL,
      base_url TEXT,
      auth_type TEXT NOT NULL,
      credential_ref TEXT,
      models_json TEXT NOT NULL DEFAULT '[]',
      models_fetched_at TEXT,
      default_model TEXT,
      harness_scope_json TEXT NOT NULL DEFAULT '[]',
      request_overrides_json TEXT NOT NULL DEFAULT '{}',
      official INTEGER NOT NULL DEFAULT 0,
      official_harness TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS quota_pools (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      note TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS subscription_accounts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      harness TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      account_hint TEXT,
      plan TEXT,
      quota_pool_id TEXT,
      windows_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    -- 执行器实例（A3 模型的第一份真实表）。唯一性只在 id 上：
    -- 同一 Harness 同一槽位挂多个供应商实例是正常用法，不是冲突。
    CREATE TABLE IF NOT EXISTS executor_instances (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      harness TEXT NOT NULL,
      slot TEXT,
      provider_id TEXT NOT NULL,
      credential_ref TEXT,
      profile TEXT,
      defaults_json TEXT NOT NULL DEFAULT '{}',
      quota_pool_id TEXT,
      subscription_account_id TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      home_json TEXT NOT NULL DEFAULT '{"mode":"managed"}',
      declared_env_json TEXT NOT NULL DEFAULT '{}',
      request_overrides_json TEXT NOT NULL DEFAULT '{}',
      origin TEXT NOT NULL DEFAULT 'user',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS executor_instances_provider_idx ON executor_instances(provider_id);
    CREATE INDEX IF NOT EXISTS executor_instances_harness_idx ON executor_instances(harness);

    -- 会话 → 实例。独立绑定表，不动 sessions 的列（并行线都在碰那张表）。
    CREATE TABLE IF NOT EXISTS session_instance_bindings (
      session_id TEXT PRIMARY KEY,
      instance_id TEXT NOT NULL,
      bound_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS session_instance_bindings_instance_idx
      ON session_instance_bindings(instance_id);

    -- 受管配置的基线。漂移检测比的就是 baseline_hash。
    CREATE TABLE IF NOT EXISTS managed_config_files (
      instance_id TEXT NOT NULL,
      relative_path TEXT NOT NULL,
      baseline_hash TEXT NOT NULL,
      version INTEGER NOT NULL,
      applied_at TEXT NOT NULL,
      PRIMARY KEY (instance_id, relative_path)
    );

    -- 配置历史。内容永远是遮盖版（秘密字段不进历史），默认保留 30 版。
    CREATE TABLE IF NOT EXISTS managed_config_versions (
      id TEXT PRIMARY KEY,
      instance_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      reason TEXT NOT NULL,
      files_json TEXT NOT NULL,
      contains_redactions INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS managed_config_versions_instance_idx
      ON managed_config_versions(instance_id, version DESC);

    -- A6 登录尝试。状态机在服务端，向导和设置页共用。
    CREATE TABLE IF NOT EXISTS auth_login_attempts (
      id TEXT PRIMARY KEY,
      instance_id TEXT NOT NULL,
      harness TEXT NOT NULL,
      method_id TEXT NOT NULL,
      state TEXT NOT NULL,
      command_json TEXT,
      urls_json TEXT NOT NULL DEFAULT '[]',
      device_codes_json TEXT NOT NULL DEFAULT '[]',
      output_tail TEXT NOT NULL DEFAULT '',
      exit_code INTEGER,
      hint TEXT,
      manual_command TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS auth_login_attempts_instance_idx
      ON auth_login_attempts(instance_id, created_at DESC);

    -- A6 导入计划。只存文件名/大小/种类，内容不进库。
    CREATE TABLE IF NOT EXISTS auth_import_plans (
      id TEXT PRIMARY KEY,
      instance_id TEXT NOT NULL,
      source_path TEXT NOT NULL,
      files_json TEXT NOT NULL,
      warnings_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      consumed_at TEXT
    );
  `);
  // 将来加列走这里，幂等。
  ensureColumn(store, "providers", "models_fetched_at", "models_fetched_at TEXT");
  done.add(store);
}

/** 测试用：同一个 Store 重新走一遍幂等 DDL。 */
export function resetProviderSchemaCacheForTests(): void {
  done = new WeakSet();
}
