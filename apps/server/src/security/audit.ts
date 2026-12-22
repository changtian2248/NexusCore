/**
 * C6 统一安全审计：身份、动作、对象、结果、授权来源一处可查。
 *
 * 以前审计分散在工具桥、记忆访问、审批三处，「谁批准了什么、谁被拒
 * 过」得翻三张表还对不齐。这里不搬旧表（它们各有用途），而是新开
 * security_audit 收安全边界上的事——身份拒绝、UI 包超声明调用、
 * 紧急停止、策略判定、秘密扫描拦截——查询端点再把审批和工具桥审计
 * 合并进来，用户查一处就够。
 *
 * 硬规矩：审计不留明文敏感正文（S3 §7）。detail 进库前整段过脱敏，
 * 调用方也只该放路径、类型、摘要。访问本身分级：审计端点是主人面，
 * 会话/工具/UI 包凭据在鉴权钩子那层就进不来。
 */
import { randomUUID } from "node:crypto";
import type { Store } from "../db.js";
import { redactText } from "../tool-bridge/redact.js";

export type SecurityAuditResult = "allowed" | "denied" | "approved" | "rejected" | "executed" | "failed" | "info";

export interface SecurityAuditEntry {
  id: string;
  at: string;
  /** 真实身份串：owner / session:<id> / tool:<session>:<turn> / ui-pack:<id> / anonymous。 */
  actor: string;
  action: string;
  object_kind: string | null;
  object_id: string | null;
  result: string;
  /** 授权来源：哪条预设、哪次审批、哪项 UI 包能力。拒绝时写缺的是什么。 */
  authorization: string | null;
  detail: Record<string, unknown>;
  /** 合并查询时标明这条出自哪张表，不冒充同一来源。 */
  source: "security" | "approval" | "tool_bridge";
}

export interface SecurityAuditInput {
  actor: string;
  action: string;
  objectKind?: string | null;
  objectId?: string | null;
  result: SecurityAuditResult;
  authorization?: string | null;
  detail?: Record<string, unknown>;
}

export class SecurityAudit {
  constructor(
    private readonly store: Store,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  /** 记一条。审计写失败不许拖垮主流程，但也不能无声——抛给调用方决定太重，这里吞并留控制台。 */
  record(input: SecurityAuditInput): void {
    try {
      const detail = redactText(JSON.stringify(input.detail ?? {}));
      this.store.db
        .prepare(
          `INSERT INTO security_audit (id, at, actor, action, object_kind, object_id, result, authorization, detail_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          randomUUID(),
          this.now(),
          input.actor,
          input.action,
          input.objectKind ?? null,
          input.objectId ?? null,
          input.result,
          input.authorization ?? null,
          detail.length > 2000 ? JSON.stringify({ truncated: true, preview: detail.slice(0, 1800) }) : detail,
        );
    } catch (error) {
      console.error("[security-audit] 写入失败", error instanceof Error ? error.message : error);
    }
  }

  list(query: { limit?: number; actor?: string; action?: string; result?: string; objectId?: string } = {}): SecurityAuditEntry[] {
    const limit = Math.min(Math.max(query.limit ?? 100, 1), 500);
    const where: string[] = [];
    const params: unknown[] = [];
    if (query.actor) { where.push("actor = ?"); params.push(query.actor); }
    if (query.action) { where.push("action = ?"); params.push(query.action); }
    if (query.result) { where.push("result = ?"); params.push(query.result); }
    if (query.objectId) { where.push("object_id = ?"); params.push(query.objectId); }
    const rows = this.store.db
      .prepare(
        `SELECT * FROM security_audit ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY at DESC, id DESC LIMIT ?`,
      )
      .all(...(params as never[]), limit) as unknown as Record<string, unknown>[];
    return rows.map((row) => ({
      id: String(row["id"]),
      at: String(row["at"]),
      actor: String(row["actor"]),
      action: String(row["action"]),
      object_kind: (row["object_kind"] as string | null) ?? null,
      object_id: (row["object_id"] as string | null) ?? null,
      result: String(row["result"]),
      authorization: (row["authorization"] as string | null) ?? null,
      detail: parseObject(row["detail_json"]),
      source: "security" as const,
    }));
  }

  /**
   * 合并查询：安全审计 + 审批决定 + 工具桥审计，按时间倒序。
   * 审批条目只在「已决定」后进审计视图（pending 不是既成事实），
   * 授权来源写收件箱条目 id，查得到谁、何时、批了什么、凭什么。
   * 记忆访问记录在记忆库里（独立 SQLite），这里够不着也不假装并了——
   * 响应里由端点明说它的查询位置。
   */
  merged(query: { limit?: number; actor?: string; action?: string; result?: string; objectId?: string } = {}): SecurityAuditEntry[] {
    const limit = Math.min(Math.max(query.limit ?? 100, 1), 500);
    const entries = this.list({ ...query, limit });
    // 带了过滤条件时把能对齐的字段下推到 SQL，防止较早的命中记录被 LIMIT 截掉。
    try {
      const aw: string[] = ["decided_at IS NOT NULL"];
      const ap: unknown[] = [];
      if (query.actor) {
        if (query.actor === "owner") {
          aw.push("(decided_by = 'owner' OR decided_by IS NULL OR decided_by = '')");
        } else {
          aw.push("decided_by = ?");
          ap.push(query.actor);
        }
      }
      if (query.action) {
        if (query.action.startsWith("approval.")) {
          aw.push("kind = ?");
          ap.push(query.action.slice("approval.".length));
        } else {
          aw.push("1 = 0");
        }
      }
      if (query.result) {
        aw.push("status = ?");
        ap.push(query.result);
      }
      if (query.objectId) {
        aw.push("(mission_id = ? OR (mission_id IS NULL AND session_id = ?))");
        ap.push(query.objectId, query.objectId);
      }
      const approvals = this.store.db
        .prepare(
          `SELECT id, kind, status, session_id, mission_id, summary, decided_at, decision, decided_by, decision_reason
             FROM approval_items WHERE ${aw.join(" AND ")} ORDER BY decided_at DESC LIMIT ?`,
        )
        .all(...(ap as never[]), limit) as unknown as Record<string, unknown>[];
      for (const row of approvals) {
        const entry: SecurityAuditEntry = {
          id: `approval:${String(row["id"])}`,
          at: String(row["decided_at"]),
          actor: typeof row["decided_by"] === "string" && row["decided_by"] !== "" ? row["decided_by"] : "owner",
          action: `approval.${String(row["kind"])}`,
          object_kind: row["mission_id"] ? "mission" : "session",
          object_id: (row["mission_id"] as string | null) ?? (row["session_id"] as string | null) ?? null,
          result: row["status"] === "approved" ? "approved" : row["status"] === "rejected" ? "rejected" : String(row["status"]),
          authorization: `approval_item:${String(row["id"])}`,
          detail: {
            summary: row["summary"],
            decision: row["decision"] ?? null,
            reason: row["decision_reason"] ?? null,
          },
          source: "approval",
        };
        if (matches(entry, query)) entries.push(entry);
      }
    } catch { /* 老库没有表时不拖垮审计查询 */ }
    try {
      const tw: string[] = [];
      const tp: unknown[] = [];
      if (query.actor) {
        if (query.actor === "tool:unknown") {
          tw.push("session_id IS NULL");
        } else if (query.actor.startsWith("tool:")) {
          const rest = query.actor.slice("tool:".length);
          const sep = rest.indexOf(":");
          if (sep >= 0) {
            tw.push("session_id = ? AND COALESCE(turn_id, '') = ?");
            tp.push(rest.slice(0, sep), rest.slice(sep + 1));
          } else {
            tw.push("1 = 0");
          }
        } else {
          tw.push("1 = 0");
        }
      }
      if (query.action) {
        if (query.action.startsWith("tool.")) {
          tw.push("tool = ?");
          tp.push(query.action.slice("tool.".length));
        } else {
          tw.push("1 = 0");
        }
      }
      if (query.result) {
        tw.push("result = ?");
        tp.push(query.result);
      }
      if (query.objectId) {
        tw.push("session_id = ?");
        tp.push(query.objectId);
      }
      const tools = this.store.db
        .prepare(
          `SELECT id, ts, session_id, turn_id, tool, result, error_code, transport
             FROM tool_bridge_audit ${tw.length ? `WHERE ${tw.join(" AND ")}` : ""} ORDER BY ts DESC LIMIT ?`,
        )
        .all(...(tp as never[]), limit) as unknown as Record<string, unknown>[];
      for (const row of tools) {
        const entry: SecurityAuditEntry = {
          id: `tool:${String(row["id"])}`,
          at: String(row["ts"]),
          actor: row["session_id"] ? `tool:${String(row["session_id"])}:${String(row["turn_id"] ?? "")}` : "tool:unknown",
          action: `tool.${String(row["tool"])}`,
          object_kind: "session",
          object_id: (row["session_id"] as string | null) ?? null,
          result: String(row["result"]),
          authorization: "turn_capability",
          detail: { error_code: row["error_code"] ?? null, transport: row["transport"] },
          source: "tool_bridge",
        };
        if (matches(entry, query)) entries.push(entry);
      }
    } catch { /* 同上 */ }
    entries.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.id < b.id ? 1 : -1));
    return entries.slice(0, limit);
  }
}

function matches(entry: SecurityAuditEntry, query: { actor?: string; action?: string; result?: string; objectId?: string }): boolean {
  if (query.actor && entry.actor !== query.actor) return false;
  if (query.action && entry.action !== query.action) return false;
  if (query.result && entry.result !== query.result) return false;
  if (query.objectId && entry.object_id !== query.objectId) return false;
  return true;
}

function parseObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}
