/**
 * B2 全局账本的存储层：收据一张表，旧表只留兼容投影和 legacy 残留。
 *
 * 计数规则只有一条：新账只数 usage_receipts；B2 之前的旧行（id 不在
 * 收据表里的 budget_reservations / mission_usage_ledger）按作用域并进
 * 池子用量（护栏不能因为换账本就失忆），但在汇总视图里单列 legacy，
 * 不假装旧数据可信。新收据在旧表里的同 id 投影永不参与计数。
 */
import { missionContractSchema } from "@nexuscore/contracts";
import type { BudgetPeriodRow, MissionRow, ResourcePoolRow, Store } from "../db.js";

export interface ReceiptRow {
  id: string;
  entry: string;
  lane: string;
  status: string;
  session_id: string | null;
  turn_id: string | null;
  team_id: string | null;
  member_id: string | null;
  task_id: string | null;
  attempt_id: string | null;
  mission_id: string | null;
  mission_period_id: string | null;
  agent_id: string | null;
  cycle_id: string | null;
  memory_job_id: string | null;
  memory_scope_id: string | null;
  actor_kind: string;
  harness: string | null;
  harness_slot: string | null;
  harness_profile: string | null;
  model_requested: string | null;
  model_actual: string | null;
  instance_id: string | null;
  provider_id: string | null;
  config_snapshot_json: string | null;
  reserved_tokens: number;
  settled_tokens: number | null;
  input_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  output_tokens: number | null;
  reasoning_tokens: number | null;
  total_tokens: number | null;
  total_source: string;
  usage_source: string;
  partial: number;
  cost_micros: number | null;
  cost_currency: string | null;
  pricing_version: string | null;
  tool_calls: number | null;
  outcome: string | null;
  denial_json: string | null;
  diagnostics_json: string | null;
  created_at: string;
  updated_at: string;
  settled_at: string | null;
}

const RECEIPT_COLUMNS = [
  "id", "entry", "lane", "status", "session_id", "turn_id", "team_id", "member_id",
  "task_id", "attempt_id", "mission_id", "mission_period_id", "agent_id", "cycle_id",
  "memory_job_id", "memory_scope_id", "actor_kind", "harness", "harness_slot", "harness_profile",
  "model_requested", "model_actual", "instance_id", "provider_id", "config_snapshot_json",
  "reserved_tokens", "settled_tokens", "input_tokens", "cache_read_tokens",
  "cache_write_tokens", "output_tokens", "reasoning_tokens", "total_tokens",
  "total_source", "usage_source", "partial", "cost_micros", "cost_currency",
  "pricing_version", "tool_calls", "outcome", "denial_json", "diagnostics_json", "created_at", "updated_at",
  "settled_at",
] as const;

export function insertReceipt(store: Store, row: ReceiptRow): void {
  store.db
    .prepare(
      `INSERT INTO usage_receipts (${RECEIPT_COLUMNS.join(", ")}) VALUES (${RECEIPT_COLUMNS.map(() => "?").join(", ")})`,
    )
    .run(...RECEIPT_COLUMNS.map((c) => row[c] as string | number | null));
}

export function getReceipt(store: Store, id: string): ReceiptRow | undefined {
  return store.db.prepare("SELECT * FROM usage_receipts WHERE id = ?").get(id) as
    | ReceiptRow
    | undefined;
}

export function receiptByTurn(store: Store, turnId: string): ReceiptRow | undefined {
  return store.db.prepare("SELECT * FROM usage_receipts WHERE turn_id = ?").get(turnId) as
    | ReceiptRow
    | undefined;
}

export function receiptByAttempt(store: Store, attemptId: string): ReceiptRow | undefined {
  return store.db.prepare("SELECT * FROM usage_receipts WHERE attempt_id = ?").get(attemptId) as
    | ReceiptRow
    | undefined;
}

export function updateReceipt(
  store: Store,
  id: string,
  patch: Partial<Omit<ReceiptRow, "id" | "created_at">>,
): void {
  const entries = Object.entries(patch).filter(
    ([key, value]) => value !== undefined && (RECEIPT_COLUMNS as readonly string[]).includes(key),
  );
  if (entries.length === 0) return;
  store.db
    .prepare(
      `UPDATE usage_receipts SET ${entries.map(([key]) => `${key} = ?`).join(", ")} WHERE id = ?`,
    )
    .run(...entries.map(([, value]) => value as string | number | null), id);
}

export interface ReceiptFilter {
  status?: string;
  entry?: string;
  missionId?: string;
  teamId?: string;
  sessionId?: string;
  from?: string;
  to?: string;
  limit?: number;
}

export function listReceipts(store: Store, filter: ReceiptFilter = {}): ReceiptRow[] {
  const where: string[] = [];
  const params: (string | number)[] = [];
  const add = (clause: string, value: string | undefined) => {
    if (value !== undefined) {
      where.push(clause);
      params.push(value);
    }
  };
  add("status = ?", filter.status);
  add("entry = ?", filter.entry);
  add("mission_id = ?", filter.missionId);
  add("team_id = ?", filter.teamId);
  add("session_id = ?", filter.sessionId);
  add("created_at >= ?", filter.from);
  add("created_at < ?", filter.to);
  const limit = Math.min(Math.max(Math.trunc(filter.limit ?? 500), 1), 100_000);
  return store.db
    .prepare(
      `SELECT * FROM usage_receipts ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY created_at DESC, id DESC LIMIT ?`,
    )
    .all(...params, limit) as unknown as ReceiptRow[];
}

export function receiptPoolIds(store: Store, receiptId: string): string[] {
  const rows = store.db
    .prepare("SELECT DISTINCT pool_id FROM usage_receipt_pools WHERE receipt_id = ?")
    .all(receiptId) as { pool_id: string }[];
  return rows.map((r) => r.pool_id);
}

/** 批量读取一批收据对应的去重 pool_id，消除列表接口 N+1 查询。 */
export function receiptPoolIdsBatch(store: Store, receiptIds: string[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  if (receiptIds.length === 0) return map;
  const CHUNK = 500;
  for (let i = 0; i < receiptIds.length; i += CHUNK) {
    const slice = receiptIds.slice(i, i + CHUNK);
    const placeholders = slice.map(() => "?").join(", ");
    const rows = store.db
      .prepare(`SELECT DISTINCT receipt_id, pool_id FROM usage_receipt_pools WHERE receipt_id IN (${placeholders})`)
      .all(...slice) as { receipt_id: string; pool_id: string }[];
    for (const r of rows) {
      const list = map.get(r.receipt_id);
      if (list) list.push(r.pool_id);
      else map.set(r.receipt_id, [r.pool_id]);
    }
  }
  return map;
}

export function tagReceiptPool(
  store: Store,
  receiptId: string,
  poolId: string,
  windowKind: string,
  windowStart: string,
  windowEnd: string,
): void {
  store.db
    .prepare(
      "INSERT OR IGNORE INTO usage_receipt_pools (receipt_id, pool_id, window_kind, window_start, window_end) VALUES (?, ?, ?, ?, ?)",
    )
    .run(receiptId, poolId, windowKind, windowStart, windowEnd);
}

/* ───────────────────────── 池子用量 ───────────────────────── */

export interface ScopeUsage {
  used: number;
  reserved: number;
  unknown: number;
  bySource: { provider: number; estimate: number; simulated: number; unknown: number };
  costMicros: number | null;
}

function emptyScope(): ScopeUsage {
  return {
    used: 0,
    reserved: 0,
    unknown: 0,
    bySource: { provider: 0, estimate: 0, simulated: 0, unknown: 0 },
    costMicros: null,
  };
}

function addRow(acc: ScopeUsage, status: string, reserved: number, settled: number | null, source: string, cost: number | null): void {
  if (status === "reserved") {
    acc.reserved += reserved;
    return;
  }
  if (status !== "settled") return;
  const amount = settled ?? 0;
  acc.used += amount;
  if (source === "provider") acc.bySource.provider += amount;
  else if (source === "estimate") acc.bySource.estimate += amount;
  else if (source === "simulated") acc.bySource.simulated += amount;
  else {
    acc.bySource.unknown += amount;
    acc.unknown += amount;
  }
  if (cost !== null) acc.costMicros = (acc.costMicros ?? 0) + cost;
}

export interface UsageScope {
  missionId?: string;
  missionPeriodId?: string;
  teamId?: string;
  memberId?: string;
  taskId?: string;
  /** 额度池窗口：只数打了这个池标签、且创建时间落在窗口里的收据。 */
  pool?: { id: string; windowStart: string; windowEnd: string };
  /** 时间窗口（团队周期等）。 */
  from?: string;
  to?: string;
  excludeReceiptId?: string;
  /**
   * 旧账并入口径：使命池并旧使命账，团队池并旧团队账，全局池两边都并
   * （旧世界里一次调用最多进一本，规划/记忆进使命账、任务/消息进团队账）。
   * 订阅池不并——旧行不知道自己属于哪个账号，硬算就是造数。
   */
  legacy?: "mission" | "team" | "global" | null;
}

export function usageInScope(store: Store, scope: UsageScope): ScopeUsage {
  const acc = emptyScope();
  const where: string[] = ["r.status IN ('reserved', 'settled')"];
  const params: string[] = [];
  const add = (clause: string, value: string | undefined) => {
    if (value !== undefined) {
      where.push(clause);
      params.push(value);
    }
  };
  add("r.mission_id = ?", scope.missionId);
  add("r.mission_period_id = ?", scope.missionPeriodId);
  add("r.team_id = ?", scope.teamId);
  add("r.member_id = ?", scope.memberId);
  add("r.task_id = ?", scope.taskId);
  add("r.created_at >= ?", scope.from);
  add("r.created_at < ?", scope.to);
  add("r.id != ?", scope.excludeReceiptId);
  let join = "";
  if (scope.pool !== undefined) {
    join = "JOIN usage_receipt_pools p ON p.receipt_id = r.id AND p.pool_id = ?";
    params.unshift(scope.pool.id);
    where.push("r.created_at >= ?", "r.created_at < ?");
    params.push(scope.pool.windowStart, scope.pool.windowEnd);
  }
  // 一张收据可能挂同池的多个窗口标签，按收据去重再汇总。
  const rows = store.db
    .prepare(
      `SELECT DISTINCT r.id, r.status, r.reserved_tokens, r.settled_tokens, r.usage_source, r.cost_micros
       FROM usage_receipts r ${join} WHERE ${where.join(" AND ")}`,
    )
    .all(...params) as unknown as {
    status: string;
    reserved_tokens: number;
    settled_tokens: number | null;
    usage_source: string;
    cost_micros: number | null;
  }[];
  for (const row of rows) {
    addRow(acc, row.status, row.reserved_tokens, row.settled_tokens, row.usage_source, row.cost_micros);
  }

  if (scope.legacy === "mission" || scope.legacy === "global") {
    const legacyWhere = ["kind != 'grant'", "id NOT IN (SELECT id FROM usage_receipts)"];
    const legacyParams: string[] = [];
    if (scope.legacy === "mission") {
      if (scope.missionId !== undefined) {
        legacyWhere.push("mission_id = ?");
        legacyParams.push(scope.missionId);
      }
      if (scope.missionPeriodId !== undefined) {
        legacyWhere.push("period_id = ?");
        legacyParams.push(scope.missionPeriodId);
      }
    }
    const from = scope.pool?.windowStart ?? scope.from;
    const to = scope.pool?.windowEnd ?? scope.to;
    if (from !== undefined) {
      legacyWhere.push("created_at >= ?");
      legacyParams.push(from);
    }
    if (to !== undefined) {
      legacyWhere.push("created_at < ?");
      legacyParams.push(to);
    }
    const legacy = store.db
      .prepare(
        `SELECT status, reserved_amount, settled_amount, source FROM mission_usage_ledger WHERE ${legacyWhere.join(" AND ")}`,
      )
      .all(...legacyParams) as unknown as {
      status: string;
      reserved_amount: number;
      settled_amount: number | null;
      source: string;
    }[];
    for (const row of legacy) addRow(acc, row.status, row.reserved_amount, row.settled_amount, row.source, null);
  }

  if (scope.legacy === "team" || scope.legacy === "global") {
    const legacyWhere = ["id NOT IN (SELECT id FROM usage_receipts)"];
    const legacyParams: string[] = [];
    if (scope.legacy === "team") {
      if (scope.teamId !== undefined) {
        legacyWhere.push("team_id = ?");
        legacyParams.push(scope.teamId);
      }
      if (scope.memberId !== undefined) {
        legacyWhere.push("member_id = ?");
        legacyParams.push(scope.memberId);
      }
    }
    const from = scope.pool?.windowStart ?? scope.from;
    const to = scope.pool?.windowEnd ?? scope.to;
    if (from !== undefined) {
      legacyWhere.push("created_at >= ?");
      legacyParams.push(from);
    }
    if (to !== undefined) {
      legacyWhere.push("created_at < ?");
      legacyParams.push(to);
    }
    const legacy = store.db
      .prepare(
        `SELECT status, reserved_tokens, settled_tokens FROM budget_reservations WHERE ${legacyWhere.join(" AND ")}`,
      )
      .all(...legacyParams) as unknown as {
      status: string;
      reserved_tokens: number;
      settled_tokens: number | null;
    }[];
    // 旧团队账没记来源，全部算 unknown，不许追认成官方用量。
    for (const row of legacy) addRow(acc, row.status, row.reserved_tokens, row.settled_tokens, "unknown", null);
  }
  return acc;
}

/* ───────────────────────── 周期 ───────────────────────── */

export const OPEN_START = "1970-01-01T00:00:00.000Z";
export const OPEN_END = "9999-12-31T23:59:59.999Z";
const DAY_MS = 86400000;

/**
 * 按周期类型算窗口（B3-3：daily/monthly 是真周期，不再落开放区间）。
 * 全部 UTC 自然边界——拍-B8 的保守默认，时区做成真字段归 B13，
 * 到时候这里加一个时区参数，不用推翻调用方。
 */
export function periodWindow(period: string, nowIso: string): { start: string; end: string } {
  const d = new Date(Date.parse(nowIso));
  if (period === "daily") {
    const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    return { start: new Date(start).toISOString(), end: new Date(start + DAY_MS).toISOString() };
  }
  if (period === "weekly") {
    const day = d.getUTCDay();
    const diff = (day + 6) % 7;
    const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - diff * DAY_MS;
    return { start: new Date(start).toISOString(), end: new Date(start + 7 * DAY_MS).toISOString() };
  }
  if (period === "monthly") {
    const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
    const end = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
    return { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
  }
  return { start: OPEN_START, end: OPEN_END };
}

export function strategyOfMission(mission: MissionRow): string {
  try {
    return missionContractSchema.parse(JSON.parse(mission.contract_json)).resource_strategy;
  } catch {
    return "lean";
  }
}

/**
 * 使命级 tokens 池。极限探索（frontier）也建池、也认用户填的硬上限——
 * S2 §9.1 原文明说仍受硬上限约束，旧实现反着写（S2-05）。没填上限就是
 * hard_limit null，界面明说无护栏，不拿策略名冒充「不需要上限」。
 */
export function ensureMissionPool(
  store: Store,
  mission: MissionRow,
  now: () => string,
  newId: () => string,
): ResourcePoolRow {
  const existing = store
    .listResourcePools({ scope: "mission", missionId: mission.id })
    .find((pool) => pool.metric === "tokens");
  if (existing !== undefined) return existing;
  const strategy = strategyOfMission(mission);
  const ts = now();
  const id = newId();
  store.insertResourcePool({
    id,
    scope: "mission",
    mission_id: mission.id,
    name: "使命预算",
    metric: "tokens",
    hard_limit: null,
    period: strategy === "frontier" ? "none" : "weekly",
    reset_at: null,
    created_at: ts,
    updated_at: ts,
  });
  const created = store.getResourcePool(id);
  if (created === undefined) throw new Error("资源池创建失败");
  return created;
}

/**
 * 当前窗口的周期行。used/reserved 两列从此只是兼容缓存，读数一律走
 * usageInScope 聚合（B3-5：崩在「插台账→改计数器」中间，计数器就永久错了）。
 */
export function ensureMissionPeriod(
  store: Store,
  mission: MissionRow,
  pool: ResourcePoolRow,
  now: () => string,
  newId: () => string,
  onResumed?: (missionId: string) => void,
): BudgetPeriodRow {
  const win = periodWindow(pool.period, now());
  const existing = store
    .listBudgetPeriods(mission.id)
    .find((period) => period.period_start === win.start && period.pool_id === pool.id);
  if (existing !== undefined) return existing;
  const ts = now();
  const id = newId();
  store.insertBudgetPeriod({
    id,
    mission_id: mission.id,
    pool_id: pool.id,
    period_start: win.start,
    period_end: win.end,
    hard_limit_tokens: pool.hard_limit,
    soft_limit_tokens: pool.hard_limit !== null ? Math.floor(pool.hard_limit * 0.8) : null,
    used_tokens: 0,
    reserved_tokens: 0,
    created_at: ts,
    updated_at: ts,
  });
  if (mission.status === "budget_blocked" && (pool.hard_limit === null || pool.hard_limit > 0)) {
    store.updateMission(mission.id, { status: "ready", updated_at: ts });
    onResumed?.(mission.id);
  }
  const created = store.getBudgetPeriod(id);
  if (created === undefined) throw new Error("预算周期创建失败");
  return created;
}

/** 当前周期已批准的额外授权（和原始配额分开，批准不许就地改写上限）。 */
export function grantedExtraTokens(store: Store, missionId: string, periodId: string): number {
  const row = store.db
    .prepare(
      `SELECT COALESCE(SUM(COALESCE(settled_amount, 0)), 0) AS total FROM mission_usage_ledger
       WHERE mission_id = ? AND period_id = ? AND kind = 'grant' AND status = 'settled'`,
    )
    .get(missionId, periodId) as { total: number };
  return Number(row.total);
}

/**
 * 生效中的额外授权（B3 之后的申请）。旧 grant 已经就地改写过周期上限，
 * 再加一遍就是给旧周期凭空加钱，所以有效上限只加新申请批的那部分；
 * 展示用的 granted_extra 仍数全部 grant。
 */
export function approvedIncreaseTokens(store: Store, periodId: string): number {
  const row = store.db
    .prepare(
      `SELECT COALESCE(SUM(COALESCE(approved_amount_tokens, 0)), 0) AS total
       FROM budget_increase_requests WHERE period_id = ? AND status = 'approved'`,
    )
    .get(periodId) as { total: number };
  return Number(row.total);
}

/* ───────────────────────── 归属反查 ───────────────────────── */

export interface SessionAttribution {
  teamId: string | null;
  memberId: string | null;
  memberRole: string | null;
  missionId: string | null;
  reviewMissionId: string | null;
}

/**
 * 从会话反查归属。这是闸的兜底：调用方忘了带上下文（或者新入口压根
 * 不知道有上下文这回事），成员会话照样进团队池和使命池，盲审会话
 * 照样进使命池。归属以库为准，不信调用方自报的「我不属于任何使命」。
 */
export function attributionOfSession(store: Store, sessionId: string): SessionAttribution {
  const member = store.currentTeamMemberForSession(sessionId);
  const session = store.getSession(sessionId);
  let missionId = session?.mission_id ?? null;
  if (missionId === null && member !== undefined) {
    const mission = store.db
      .prepare("SELECT id FROM missions WHERE team_id = ? ORDER BY created_at ASC LIMIT 1")
      .get(member.team_id) as { id: string } | undefined;
    missionId = mission?.id ?? null;
  }
  const review = store.findReviewRunByReviewerSession(sessionId);
  if (missionId === null && review !== undefined) missionId = review.mission_id;
  return {
    teamId: member?.team_id ?? null,
    memberId: member?.id ?? null,
    memberRole: member?.role ?? null,
    missionId,
    reviewMissionId: review?.mission_id ?? null,
  };
}

export function missionIdOfTeam(store: Store, teamId: string): string | null {
  const mission = store.db
    .prepare("SELECT id FROM missions WHERE team_id = ? ORDER BY created_at ASC LIMIT 1")
    .get(teamId) as { id: string } | undefined;
  return mission?.id ?? null;
}
