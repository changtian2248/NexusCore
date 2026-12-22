/**
 * C16 记忆经济账：这套东西到底花了用户多少钱。
 *
 * 三个来源，各报各的，不混：注入字节和 Token 估计来自会话里的
 * memory.injected 事件（估计就是估计，按家校准并写明）；缓存和后台
 * 成本来自预算账本收据（供应商报的真数，和账本页同源）；检索延迟
 * 和「被读过几次」来自记忆访问审计。以前这些全没有，用户只能凭
 * 感觉猜记忆是不是在烧钱。
 */
import { memoryEconomySchema, type MemoryEconomy } from "@nexuscore/contracts";
import { listReceipts } from "../budget/ledger.js";
import type { Store } from "../db.js";
import { estimateTokens, tokenEstimateNote } from "./content.js";
import type { MemoryService } from "./service.js";

interface InjectedEvent {
  turn_id: string | null;
  ts: string;
  delivery: string;
  harness: string;
  scopes: { scope_id: string; entry_ids: string[] }[];
  injected_bytes: number;
  token_estimate: number;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export class MemoryTransparencyService {
  constructor(
    private readonly store: Store,
    private readonly memory: MemoryService,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  private injectedEvents(since: string | null): InjectedEvent[] {
    const rows = (since === null
      ? this.store.db.prepare("SELECT turn_id, ts, data_json FROM events WHERE type = 'memory.injected' ORDER BY seq ASC").all()
      : this.store.db
          .prepare("SELECT turn_id, ts, data_json FROM events WHERE type = 'memory.injected' AND ts >= ? ORDER BY seq ASC")
          .all(since)) as unknown as { turn_id: string | null; ts: string; data_json: string }[];
    const events: InjectedEvent[] = [];
    for (const row of rows) {
      try {
        const data = JSON.parse(row.data_json) as Record<string, unknown>;
        events.push({
          turn_id: row.turn_id,
          ts: row.ts,
          delivery: typeof data["delivery"] === "string" ? data["delivery"] : "full",
          harness: typeof data["harness"] === "string" ? data["harness"] : "unknown",
          scopes: Array.isArray(data["scopes"])
            ? (data["scopes"] as Record<string, unknown>[]).map((scope) => ({
                scope_id: String(scope["scope_id"] ?? ""),
                entry_ids: Array.isArray(scope["entry_ids"])
                  ? (scope["entry_ids"] as unknown[]).filter((id): id is string => typeof id === "string")
                  : [],
              }))
            : [],
          injected_bytes: Number(data["injected_bytes"] ?? 0),
          token_estimate: Number(data["token_estimate"] ?? 0),
        });
      } catch {
        // 坏事件跳过，经济账不该被一行脏数据拖垮。
      }
    }
    return events;
  }

  economy(options: { since?: string | null; scopeId?: string | null } = {}): MemoryEconomy {
    const since = options.since ?? null;
    const events = this.injectedEvents(since);
    const access = this.memory.store.listAccessEventsSince(since);
    const receipts = listReceipts(this.store, { limit: 100000, ...(since ? { from: since } : {}) });

    // 逐家：注入账 + 这些轮次在账本里的缓存数字。
    const receiptByTurn = new Map(
      receipts.filter((r) => r.turn_id).map((r) => [r.turn_id!, r]),
    );
    const harnessNames = [...new Set(events.map((e) => e.harness))].sort();
    const retrievalByHarness = new Map<string, number[]>();
    // 审计里没有 harness，靠会话归属对回来。
    const sessionHarness = new Map<string, string>();
    for (const event of access) {
      if (!["search", "read", "index"].includes(event.action) || event.duration_ms == null) continue;
      if (event.actor_kind !== "session") continue;
      let harness = sessionHarness.get(event.actor_id);
      if (harness === undefined) {
        harness = this.store.getSession(event.actor_id)?.harness ?? "unknown";
        sessionHarness.set(event.actor_id, harness);
      }
      retrievalByHarness.set(harness, [...(retrievalByHarness.get(harness) ?? []), event.duration_ms]);
    }
    const harnesses = harnessNames.map((harness) => {
      const mine = events.filter((e) => e.harness === harness);
      const deliveries = { full: 0, delta: 0, none: 0 };
      let cacheRead: number | null = null;
      let cacheWrite: number | null = null;
      const seenTurns = new Set<string>();
      for (const event of mine) {
        if (event.delivery === "delta") deliveries.delta += 1;
        else if (event.delivery === "none") deliveries.none += 1;
        else deliveries.full += 1;
        if (event.turn_id && !seenTurns.has(event.turn_id)) {
          seenTurns.add(event.turn_id);
          const receipt = receiptByTurn.get(event.turn_id);
          if (receipt?.cache_read_tokens != null) cacheRead = (cacheRead ?? 0) + receipt.cache_read_tokens;
          if (receipt?.cache_write_tokens != null) cacheWrite = (cacheWrite ?? 0) + receipt.cache_write_tokens;
        }
      }
      const latencies = retrievalByHarness.get(harness) ?? [];
      return {
        harness,
        turns: mine.length,
        deliveries,
        injected_bytes: mine.reduce((sum, e) => sum + e.injected_bytes, 0),
        injected_token_estimate: mine.reduce((sum, e) => sum + e.token_estimate, 0),
        token_estimate_note: tokenEstimateNote(harness),
        cache_read_tokens: cacheRead,
        cache_write_tokens: cacheWrite,
        retrieval_median_ms: median(latencies),
        retrieval_calls: latencies.length,
      };
    });

    // 逐条：真投过几次（none 是缓存命中，不算新注入）、被读过几次。
    const injectedCount = new Map<string, number>();
    const lastUsed = new Map<string, string>();
    for (const event of events) {
      if (event.delivery === "none") continue;
      for (const scope of event.scopes) {
        for (const id of scope.entry_ids) {
          injectedCount.set(id, (injectedCount.get(id) ?? 0) + 1);
          lastUsed.set(id, event.ts);
        }
      }
    }
    const cited = new Map<string, number>();
    for (const event of access) {
      if (event.action !== "read" || !event.entry_id || event.result !== "allowed") continue;
      cited.set(event.entry_id, (cited.get(event.entry_id) ?? 0) + 1);
      const previous = lastUsed.get(event.entry_id);
      if (previous === undefined || event.created_at > previous) lastUsed.set(event.entry_id, event.created_at);
    }
    const rows = this.memory.store
      .listAllMemoryEntries()
      .filter((row) => !options.scopeId || row.scope_id === options.scopeId);
    const entries = rows
      .map((row) => {
        const count = injectedCount.get(row.id) ?? 0;
        return {
          entry_id: row.id,
          scope_id: row.scope_id,
          type: row.type,
          title: row.title,
          status: row.status,
          source_trust: row.source_trust ?? "model",
          flags: this.memory.flagsOf(row),
          injected_count: count,
          cited_count: cited.get(row.id) ?? 0,
          last_used_at: lastUsed.get(row.id) ?? null,
          injected_token_estimate: count * estimateTokens(`- [${row.id}] ${row.title} — ${row.summary}`),
          updated_at: row.updated_at,
        };
      })
      .sort((a, b) => b.injected_token_estimate - a.injected_token_estimate);

    // 后台成本：账本里 background_memory 的收据，种类靠 memory_job_id 对回来。
    const jobKind = new Map(this.memory.store.listAllMemoryJobs().map((job) => [job.id, job.kind]));
    const backgroundReceipts = receipts.filter((r) => r.entry === "background_memory");
    const byKind = (["extract", "dream", "unknown"] as const).map((kind) => {
      const mine = backgroundReceipts.filter(
        (r) => (r.memory_job_id ? (jobKind.get(r.memory_job_id) ?? "unknown") : "unknown") === kind,
      );
      return {
        kind,
        receipts: mine.length,
        settled_tokens: mine.reduce((sum, r) => sum + (r.settled_tokens ?? 0), 0),
      };
    });

    return memoryEconomySchema.parse({
      generated_at: this.now(),
      since,
      harnesses,
      entries,
      background: {
        receipts: backgroundReceipts.length,
        settled_tokens: backgroundReceipts.reduce((sum, r) => sum + (r.settled_tokens ?? 0), 0),
        reserved_tokens: backgroundReceipts
          .filter((r) => r.status === "reserved")
          .reduce((sum, r) => sum + r.reserved_tokens, 0),
        by_kind: byKind,
      },
      // 候选不是判决：服务端只列出来，归档要用户显式选 id。
      unused_entry_ids: entries
        .filter((e) => e.status === "active" && e.injected_count >= 5 && e.cited_count === 0)
        .map((e) => e.entry_id),
      quarantined_count: entries.filter((e) => e.flags.includes("suspicious")).length,
      conflict_count: entries.filter((e) => e.flags.includes("conflict")).length,
    });
  }
}
