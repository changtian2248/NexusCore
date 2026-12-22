/**
 * B2 账本视图：「昨晚那 300 万 token 花哪了」要答得出来，
 * 而且每个切法加总都对得上——因为它们本来就是同一批行。
 */
import {
  cacheHitRate,
  ledgerSummarySchema,
  usageReceiptSchema,
  type LedgerGroup,
  type LedgerSummary,
  type UsageReceipt,
} from "@nexuscore/contracts";
import type { Store } from "../db.js";
import { listReceipts, receiptPoolIds, type ReceiptRow } from "./ledger.js";

export function receiptView(store: Store, row: ReceiptRow): UsageReceipt {
  return usageReceiptSchema.parse({
    id: row.id,
    entry: row.entry,
    lane: row.lane,
    status: row.status,
    session_id: row.session_id,
    turn_id: row.turn_id,
    team_id: row.team_id,
    member_id: row.member_id,
    task_id: row.task_id,
    attempt_id: row.attempt_id,
    mission_id: row.mission_id,
    mission_period_id: row.mission_period_id,
    agent_id: row.agent_id,
    cycle_id: row.cycle_id,
    memory_job_id: row.memory_job_id,
    memory_scope_id: row.memory_scope_id ?? null,
    actor_kind: row.actor_kind,
    harness: row.harness,
    model_requested: row.model_requested,
    model_actual: row.model_actual,
    instance_id: row.instance_id,
    provider_id: row.provider_id,
    quota_pool_ids: receiptPoolIds(store, row.id),
    reserved_tokens: row.reserved_tokens,
    settled_tokens: row.settled_tokens,
    input_tokens: row.input_tokens,
    cache_read_tokens: row.cache_read_tokens,
    cache_write_tokens: row.cache_write_tokens,
    output_tokens: row.output_tokens,
    reasoning_tokens: row.reasoning_tokens,
    total_tokens: row.total_tokens,
    total_source: row.total_source,
    usage_source: row.usage_source,
    partial: row.partial === 1,
    cache_hit_rate: cacheHitRate(row, row.harness),
    cost_micros: row.cost_micros,
    cost_currency: row.cost_currency,
    over_reserve_tokens: Math.max(0, (row.settled_tokens ?? 0) - row.reserved_tokens),
    outcome: row.outcome,
    created_at: row.created_at,
    settled_at: row.settled_at,
  });
}

function groupOf(key: string, rows: ReceiptRow[]): LedgerGroup {
  const group: LedgerGroup = {
    key,
    calls: rows.length,
    settled_tokens: 0,
    reserved_tokens: 0,
    provider_tokens: 0,
    simulated_tokens: 0,
    unknown_tokens: 0,
    cost_micros: null,
  };
  for (const row of rows) {
    if (row.status === "reserved") group.reserved_tokens += row.reserved_tokens;
    if (row.status !== "settled") continue;
    const amount = row.settled_tokens ?? 0;
    group.settled_tokens += amount;
    if (row.usage_source === "provider") group.provider_tokens += amount;
    else if (row.usage_source === "simulated") group.simulated_tokens += amount;
    else if (row.usage_source !== "estimate") group.unknown_tokens += amount;
    if (row.cost_micros !== null) group.cost_micros = (group.cost_micros ?? 0) + row.cost_micros;
  }
  return group;
}

function grouped(rows: ReceiptRow[], keyOf: (row: ReceiptRow) => string | null): LedgerGroup[] {
  const buckets = new Map<string, ReceiptRow[]>();
  for (const row of rows) {
    const key = keyOf(row);
    if (key === null) continue;
    const bucket = buckets.get(key) ?? [];
    bucket.push(row);
    buckets.set(key, bucket);
  }
  return [...buckets.entries()]
    .map(([key, bucket]) => groupOf(key, bucket))
    .sort((a, b) => b.settled_tokens - a.settled_tokens || (a.key < b.key ? -1 : 1));
}

export function ledgerSummary(
  store: Store,
  range: { from?: string; to?: string } = {},
): LedgerSummary {
  const rows = listReceipts(store, { ...range, limit: 100_000 });
  const legacySum = (sql: string) =>
    Number((store.db.prepare(sql).get() as { total: number }).total);
  return ledgerSummarySchema.parse({
    from: range.from ?? null,
    to: range.to ?? null,
    total: groupOf("total", rows),
    by_entry: grouped(rows, (r) => r.entry),
    by_actor_kind: grouped(rows, (r) => r.actor_kind),
    by_mission: grouped(rows, (r) => r.mission_id),
    by_team: grouped(rows, (r) => r.team_id),
    legacy: {
      team_reservations_settled_tokens: legacySum(
        `SELECT COALESCE(SUM(COALESCE(settled_tokens,0)),0) AS total FROM budget_reservations
         WHERE status='settled' AND id NOT IN (SELECT id FROM usage_receipts)`,
      ),
      mission_ledger_settled_tokens: legacySum(
        `SELECT COALESCE(SUM(COALESCE(settled_amount,0)),0) AS total FROM mission_usage_ledger
         WHERE status='settled' AND kind != 'grant' AND id NOT IN (SELECT id FROM usage_receipts)`,
      ),
    },
  });
}
