/**
 * A8 工具桥自己的三张表，住在主库里但由桥自己建（CREATE IF NOT EXISTS）。
 *
 * 不进 db.ts 的 MIGRATIONS 数组是有意的：第二阶段四条线并行，谁都可能
 * 追加迁移版本，桥的表和主库表没有外键耦合，自己管能少一处合并冲突。
 * 代价是删会话时得由隐私服务显式叫桥清理（session-privacy 已接）。
 */
import type { Store } from "../db.js";
import type { ToolAuditEntry, TurnAffiliation, TurnCredential } from "./types.js";

export interface TurnCredentialRow extends TurnCredential {
  token_hash: string;
  revoked_at: string | null;
  last_used_at: string | null;
}

export interface InjectionState {
  session_id: string;
  harness: string;
  harness_session_id: string | null;
  template_hash: string;
  index_hash: string;
  delivered_at: string;
}

export class ToolBridgeStore {
  constructor(private readonly store: Store) {
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS tool_bridge_credentials (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        instance_id TEXT,
        harness TEXT NOT NULL,
        harness_slot TEXT,
        harness_profile TEXT,
        affiliation_json TEXT NOT NULL,
        tools_json TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        issued_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        last_used_at TEXT
      );
      CREATE INDEX IF NOT EXISTS tool_bridge_credentials_session_idx
        ON tool_bridge_credentials(session_id, turn_id);
      CREATE TABLE IF NOT EXISTS tool_bridge_audit (
        id TEXT PRIMARY KEY,
        ts TEXT NOT NULL,
        credential_id TEXT,
        session_id TEXT,
        turn_id TEXT,
        affiliation TEXT,
        harness TEXT,
        tool TEXT NOT NULL,
        args_summary TEXT NOT NULL,
        result TEXT NOT NULL,
        error_code TEXT,
        duration_ms INTEGER NOT NULL,
        transport TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tool_bridge_audit_session_idx
        ON tool_bridge_audit(session_id, ts);
      CREATE TABLE IF NOT EXISTS session_injection_state (
        session_id TEXT PRIMARY KEY,
        harness TEXT NOT NULL,
        harness_session_id TEXT,
        template_hash TEXT NOT NULL,
        index_hash TEXT NOT NULL,
        delivered_at TEXT NOT NULL
      );
    `);
  }

  insertCredential(row: TurnCredentialRow): void {
    this.store.db
      .prepare(
        `INSERT INTO tool_bridge_credentials
           (id, session_id, turn_id, instance_id, harness, harness_slot, harness_profile,
            affiliation_json, tools_json, token_hash, issued_at, expires_at, revoked_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.credential_id,
        row.session_id,
        row.turn_id,
        row.instance_id,
        row.harness,
        row.harness_slot,
        row.harness_profile,
        JSON.stringify(row.affiliation),
        JSON.stringify(row.tools),
        row.token_hash,
        row.issued_at,
        row.expires_at,
        row.revoked_at,
        row.last_used_at,
      );
  }

  findByHash(tokenHash: string): TurnCredentialRow | undefined {
    const row = this.store.db
      .prepare("SELECT * FROM tool_bridge_credentials WHERE token_hash = ?")
      .get(tokenHash) as Record<string, unknown> | undefined;
    return row === undefined ? undefined : decodeCredential(row);
  }

  touch(credentialId: string, usedAt: string): void {
    this.store.db
      .prepare("UPDATE tool_bridge_credentials SET last_used_at = ? WHERE id = ?")
      .run(usedAt, credentialId);
  }

  /** 吊销某个轮次还活着的凭据（轮次结束/重签时用）。 */
  revokeTurn(sessionId: string, turnId: string, revokedAt: string): number {
    const result = this.store.db
      .prepare(
        `UPDATE tool_bridge_credentials SET revoked_at = ?
         WHERE session_id = ? AND turn_id = ? AND revoked_at IS NULL`,
      )
      .run(revokedAt, sessionId, turnId);
    return Number(result.changes);
  }

  revokeSession(sessionId: string, revokedAt: string): number {
    const result = this.store.db
      .prepare(
        "UPDATE tool_bridge_credentials SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL",
      )
      .run(revokedAt, sessionId);
    return Number(result.changes);
  }

  listCredentials(sessionId: string): TurnCredentialRow[] {
    return (
      this.store.db
        .prepare(
          "SELECT * FROM tool_bridge_credentials WHERE session_id = ? ORDER BY issued_at ASC, id ASC",
        )
        .all(sessionId) as unknown as Record<string, unknown>[]
    ).map(decodeCredential);
  }

  countCredentials(sessionId: string): number {
    const row = this.store.db
      .prepare("SELECT COUNT(*) AS n FROM tool_bridge_credentials WHERE session_id = ?")
      .get(sessionId) as { n: number };
    return Number(row.n);
  }

  /**
   * 删会话时清凭据和注入状态。审计留着（只有 id、工具名和脱敏摘要，
   * 不含正文），和记忆访问审计同一个口径，删除预览里会说清。
   */
  deleteSession(sessionId: string): void {
    this.store.db.prepare("DELETE FROM tool_bridge_credentials WHERE session_id = ?").run(sessionId);
    this.store.db.prepare("DELETE FROM session_injection_state WHERE session_id = ?").run(sessionId);
  }

  insertAudit(entry: ToolAuditEntry): void {
    this.store.db
      .prepare(
        `INSERT INTO tool_bridge_audit
           (id, ts, credential_id, session_id, turn_id, affiliation, harness, tool,
            args_summary, result, error_code, duration_ms, transport)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.id,
        entry.ts,
        entry.credential_id,
        entry.session_id,
        entry.turn_id,
        entry.affiliation,
        entry.harness,
        entry.tool,
        entry.args_summary,
        entry.result,
        entry.error_code,
        entry.duration_ms,
        entry.transport,
      );
  }

  listAudit(filter: { sessionId?: string; turnId?: string; limit?: number } = {}): ToolAuditEntry[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.sessionId !== undefined) {
      where.push("session_id = ?");
      params.push(filter.sessionId);
    }
    if (filter.turnId !== undefined) {
      where.push("turn_id = ?");
      params.push(filter.turnId);
    }
    params.push(filter.limit ?? 200);
    return this.store.db
      .prepare(
        `SELECT * FROM tool_bridge_audit ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY ts ASC, id ASC LIMIT ?`,
      )
      .all(...params) as unknown as ToolAuditEntry[];
  }

  getInjectionState(sessionId: string): InjectionState | undefined {
    return this.store.db
      .prepare("SELECT * FROM session_injection_state WHERE session_id = ?")
      .get(sessionId) as InjectionState | undefined;
  }

  putInjectionState(state: InjectionState): void {
    this.store.db
      .prepare(
        `INSERT INTO session_injection_state
           (session_id, harness, harness_session_id, template_hash, index_hash, delivered_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           harness = excluded.harness,
           harness_session_id = excluded.harness_session_id,
           template_hash = excluded.template_hash,
           index_hash = excluded.index_hash,
           delivered_at = excluded.delivered_at`,
      )
      .run(
        state.session_id,
        state.harness,
        state.harness_session_id,
        state.template_hash,
        state.index_hash,
        state.delivered_at,
      );
  }
}

function decodeCredential(row: Record<string, unknown>): TurnCredentialRow {
  const parse = <T>(raw: unknown, fallback: T): T => {
    try {
      return JSON.parse(String(raw)) as T;
    } catch {
      return fallback;
    }
  };
  return {
    credential_id: String(row["id"]),
    session_id: String(row["session_id"]),
    turn_id: String(row["turn_id"]),
    instance_id: (row["instance_id"] as string | null) ?? null,
    harness: String(row["harness"]),
    harness_slot: (row["harness_slot"] as string | null) ?? null,
    harness_profile: (row["harness_profile"] as string | null) ?? null,
    affiliation: parse<TurnAffiliation>(row["affiliation_json"], {
      kind: "normal",
      team_id: null,
      mission_id: null,
      member_id: null,
      review_run_id: null,
    }),
    tools: parse<string[]>(row["tools_json"], []),
    token_hash: String(row["token_hash"]),
    issued_at: String(row["issued_at"]),
    expires_at: String(row["expires_at"]),
    revoked_at: (row["revoked_at"] as string | null) ?? null,
    last_used_at: (row["last_used_at"] as string | null) ?? null,
  };
}
