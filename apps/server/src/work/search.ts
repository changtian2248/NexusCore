/**
 * D2 全文搜索。SQLite FTS5 + trigram 分词：unicode61 对中文基本
 * 不分词（「红石」查不到「红石电路」），trigram 能查三字以上；
 * 一两个字的查询 FTS 帮不上，走有界 LIKE 兜底并明说。
 *
 * 索引是派生数据：轮次跑完时写入（用户输入 + 助手正文），旧轮次
 * 第一次搜索时按水位线回填。关了记忆/私有的会话不进索引——搜索
 * 能翻出「完全无记忆」会话的正文，那个开关就又是假的了。
 */
import { loc } from "@nexuscore/contracts";
import type { Store } from "../db.js";
import { localized } from "../locale.js";

export type PrivateSessionsFn = () => Set<string>;
const nonePrivate: PrivateSessionsFn = () => new Set();

export function assistantTextOf(store: Store, turnId: string): string {
  const rows = store.db.prepare(
    "SELECT data_json FROM events WHERE turn_id = ? AND type = 'item.text.delta' ORDER BY seq",
  ).all(turnId) as unknown as { data_json: string }[];
  return rows.map((r) => (JSON.parse(r.data_json) as { delta?: string }).delta ?? "").join("");
}

export function indexTurn(store: Store, sessionId: string, turnId: string, priv: PrivateSessionsFn = nonePrivate): void {
  try {
    if (priv().has(sessionId)) { store.db.prepare("DELETE FROM search_fts WHERE session_id = ?").run(sessionId); return; }
    const session = store.getSession(sessionId);
    const turn = store.getTurn(turnId);
    if (!session || !turn) return;
    store.db.prepare("DELETE FROM search_fts WHERE turn_id = ?").run(turnId);
    const body = `${turn.user_text}\n${assistantTextOf(store, turnId)}`.slice(0, 200_000);
    store.db.prepare("INSERT INTO search_fts (session_id, turn_id, kind, title, body) VALUES (?,?,?,?,?)")
      .run(sessionId, turnId, session.kind ?? "user_chat", session.title, body);
  } catch { /* 索引失败不拖垮轮次；下次回填会补 */ }
}

export function backfillSearch(store: Store, priv: PrivateSessionsFn = nonePrivate): number {
  const mark = store.getKv("search.backfill_turn_rowid");
  // turns 没有自增列，用 started_at+id 的简单全量差集：已索引的跳过。
  const indexed = new Set((store.db.prepare("SELECT turn_id FROM search_fts").all() as unknown as { turn_id: string }[]).map((r) => r.turn_id));
  const rows = store.db.prepare(
    "SELECT id, session_id FROM turns WHERE status IN ('succeeded','failed','cancelled','interrupted') ORDER BY started_at LIMIT 20000",
  ).all() as unknown as { id: string; session_id: string }[];
  let n = 0;
  for (const row of rows) {
    if (indexed.has(row.id)) continue;
    indexTurn(store, row.session_id, row.id, priv);
    n += 1;
  }
  if (mark === undefined || n > 0) store.setKv("search.backfill_turn_rowid", new Date().toISOString(), new Date().toISOString());
  return n;
}

export function searchSessions(store: Store, query: string, limit = 30, privFn: PrivateSessionsFn = nonePrivate): Record<string, unknown> {
  const q = query.trim();
  if (!q) return { query: q, hits: [], method: "none" };
  backfillSearch(store, privFn);
  const priv = privFn();
  let rows: { session_id: string; turn_id: string; title: string; body: string }[] = [];
  let method = "fts5_trigram";
  if ([...q].length >= 3) {
    try {
      rows = store.db.prepare(
        "SELECT session_id, turn_id, title, body FROM search_fts WHERE search_fts MATCH ? ORDER BY rank LIMIT ?",
      ).all(`"${q.replaceAll('"', '""')}"`, limit * 3) as unknown as typeof rows;
    } catch { rows = []; }
  }
  if (rows.length === 0) {
    method = [...q].length >= 3 ? "like_fallback" : "like_short_query";
    rows = store.db.prepare(
      "SELECT session_id, turn_id, title, body FROM search_fts WHERE body LIKE ? OR title LIKE ? LIMIT ?",
    ).all(`%${q}%`, `%${q}%`, limit * 3) as unknown as typeof rows;
  }
  const hits: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (priv.has(row.session_id) || seen.has(row.turn_id)) continue;
    seen.add(row.turn_id);
    const session = store.getSession(row.session_id);
    if (!session) continue;
    const at = row.body.toLowerCase().indexOf(q.toLowerCase());
    hits.push({
      session_id: row.session_id, turn_id: row.turn_id, title: session.title,
      harness: session.harness, project_id: session.project_id ?? null,
      archived: Boolean(session.archived_at),
      snippet: at >= 0 ? row.body.slice(Math.max(0, at - 60), at + q.length + 120).replace(/\s+/g, " ") : row.body.slice(0, 180),
      updated_at: session.updated_at,
    });
    if (hits.length >= limit) break;
  }
  return { query: q, method, hits,
    note: localized(loc("关了记忆的会话不进索引，这里查不到它们", "Sessions with memory off never enter the index, so they don't show up here")) };
}
