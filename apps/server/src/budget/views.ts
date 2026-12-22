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
import { receiptPoolIds, receiptPoolIdsBatch, type ReceiptRow } from "./ledger.js";

export function receiptView(store: Store, row: ReceiptRow, preloadedPoolIds?: string[]): UsageReceipt {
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
    quota_pool_ids: preloadedPoolIds ?? receiptPoolIds(store, row.id),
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

export function receiptViews(store: Store, rows: ReceiptRow[]): UsageReceipt[] {
  if (rows.length === 0) return [];
  const pools = receiptPoolIdsBatch(store, rows.map((r) => r.id));
  return rows.map((row) => receiptView(store, row, pools.get(row.id) ?? []));
}

const AGG_COLS = `
  COUNT(*) AS calls,
  COALESCE(SUM(CASE WHEN status = 'settled' THEN COALESCE(settled_tokens, 0) ELSE 0 END), 0) AS settled_tokens,
  COALESCE(SUM(CASE WHEN status = 'reserved' THEN reserved_tokens ELSE 0 END), 0) AS reserved_tokens,
  COALESCE(SUM(CASE WHEN status = 'settled' AND usage_source = 'provider' THEN COALESCE(settled_tokens, 0) ELSE 0 END), 0) AS provider_tokens,
  COALESCE(SUM(CASE WHEN status = 'settled' AND usage_source = 'simulated' THEN COALESCE(settled_tokens, 0) ELSE 0 END), 0) AS simulated_tokens,
  COALESCE(SUM(CASE WHEN status = 'settled' AND usage_source NOT IN ('provider', 'simulated', 'estimate') THEN COALESCE(settled_tokens, 0) ELSE 0 END), 0) AS unknown_tokens,
  SUM(CASE WHEN status = 'settled' THEN cost_micros ELSE NULL END) AS cost_micros
`;

interface AggRow {
  key?: string;
  calls: number;
  settled_tokens: number;
  reserved_tokens: number;
  provider_tokens: number;
  simulated_tokens: number;
  unknown_tokens: number;
  cost_micros: number | null;
}

interface CubeRow extends AggRow {
  entry: string;
  actor_kind: string;
  mission_id: string | null;
  team_id: string | null;
}

function emptyAcc(): LedgerGroup {
  return { key: "", calls: 0, settled_tokens: 0, reserved_tokens: 0, provider_tokens: 0, simulated_tokens: 0, unknown_tokens: 0, cost_micros: null };
}

function addCubeRow(target: LedgerGroup, row: AggRow): void {
  target.calls += Number(row.calls);
  target.settled_tokens += Number(row.settled_tokens);
  target.reserved_tokens += Number(row.reserved_tokens);
  target.provider_tokens += Number(row.provider_tokens);
  target.simulated_tokens += Number(row.simulated_tokens);
  target.unknown_tokens += Number(row.unknown_tokens);
  if (row.cost_micros !== null && row.cost_micros !== undefined) {
    target.cost_micros = (target.cost_micros ?? 0) + Number(row.cost_micros);
  }
}

function sortGroups(map: Map<string, LedgerGroup>): LedgerGroup[] {
  return [...map.values()].sort(
    (a, b) => b.settled_tokens - a.settled_tokens || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );
}

export function ledgerSummary(
  store: Store,
  range: { from?: string; to?: string } = {},
): LedgerSummary {
  const where: string[] = [];
  const params: string[] = [];
  if (range.from !== undefined) {
    where.push("created_at >= ?");
    params.push(range.from);
  }
  if (range.to !== undefined) {
    where.push("created_at < ?");
    params.push(range.to);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  // 单次扫描聚合四维组合（不读 config_snapshot_json 等大列），再在内存里折叠成四个切面与总计。
  const cube = store.db
    .prepare(
      `SELECT entry, actor_kind, mission_id, team_id, ${AGG_COLS}
       FROM usage_receipts ${whereSql}
       GROUP BY entry, actor_kind, mission_id, team_id`,
    )
    .all(...params) as unknown as CubeRow[];

  const total = { ...emptyAcc(), key: "total" };
  const byEntry = new Map<string, LedgerGroup>();
  const byActor = new Map<string, LedgerGroup>();
  const byMission = new Map<string, LedgerGroup>();
  const byTeam = new Map<string, LedgerGroup>();
  const fold = (map: Map<string, LedgerGroup>, key: string | null, row: CubeRow) => {
    if (key === null) return;
    let bucket = map.get(key);
    if (!bucket) {
      bucket = { ...emptyAcc(), key };
      map.set(key, bucket);
    }
    addCubeRow(bucket, row);
  };
  for (const row of cube) {
    addCubeRow(total, row);
    fold(byEntry, row.entry, row);
    fold(byActor, row.actor_kind, row);
    fold(byMission, row.mission_id, row);
    fold(byTeam, row.team_id, row);
  }

  const legacySum = (sql: string) =>
    Number((store.db.prepare(sql).get(...params) as { total: number }).total);
  return ledgerSummarySchema.parse({
    from: range.from ?? null,
    to: range.to ?? null,
    total,
    by_entry: sortGroups(byEntry),
    by_actor_kind: sortGroups(byActor),
    by_mission: sortGroups(byMission),
    by_team: sortGroups(byTeam),
    legacy: {
      team_reservations_settled_tokens: legacySum(
        `SELECT COALESCE(SUM(COALESCE(settled_tokens,0)),0) AS total FROM budget_reservations
         WHERE status='settled' AND id NOT IN (SELECT id FROM usage_receipts)${where.length > 0 ? ` AND ${where.join(" AND ")}` : ""}`,
      ),
      mission_ledger_settled_tokens: legacySum(
        `SELECT COALESCE(SUM(COALESCE(settled_amount,0)),0) AS total FROM mission_usage_ledger
         WHERE status='settled' AND kind != 'grant' AND id NOT IN (SELECT id FROM usage_receipts)${where.length > 0 ? ` AND ${where.join(" AND ")}` : ""}`,
      ),
    },
  });
}
