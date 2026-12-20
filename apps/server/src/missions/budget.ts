// CT2 使命预算池（CT2-BE-03）：周期 / 预留 / 结算 / 释放 / 增额审批 / 全局池 / 上游耗尽。
// 规格：docs/CT2_SPEC.md §0（D-039）、§4；路由与接线见 §4.5。
import { randomUUID } from "node:crypto";
import {
  ERROR_CODES,
  budgetPeriodSchema,
  missionBudgetSummarySchema,
  missionBudgetViewSchema,
  missionContractSchema,
  missionUsageLedgerEntrySchema,
  resourcePoolSchema,
  type BudgetIncreaseRequestBody,
  type BudgetPeriod,
  type CreateDecisionBody,
  type Decision,
  type DecisionResponse,
  type MissionBudgetSummary,
  type MissionBudgetView,
  type MissionUsageLedgerEntry,
  type PatchMissionBudgetBody,
  type ResourcePool,
} from "@nexuscore/contracts";
import type {
  BudgetPeriodRow,
  DecisionRow,
  MissionRow,
  MissionUsageLedgerRow,
  ResourcePoolRow,
  Store,
} from "../db.js";
import { HttpError } from "../errors.js";
import type { MissionService } from "./service.js";

/** 软上限比例：soft = floor(hard * 0.8)。 */
export const SOFT_RATIO = 0.8;

/** MissionBudgetService 构造参数。 */
export interface MissionBudgetWiringOptions {
  store: Store;
  service: MissionService;
  now?: (() => string) | undefined;
  newId?: (() => string) | undefined;
  /** 由 app.ts 注入（延迟引用 DecisionService，避免循环构造）。 */
  createDecision?: ((missionId: string, body: CreateDecisionBody) => Decision) | undefined;
}

/** 预留入参。 */
export interface ReserveInput {
  tokens: number;
  agentId?: string | null;
  cycleId?: string | null;
  taskId?: string | null;
  source?: "provider" | "estimate" | "simulated" | "unknown";
}

/** 结算入参。 */
export interface SettleInput {
  tokens?: number | null;
  source?: "provider" | "estimate" | "simulated" | "unknown";
}

export type ReserveResult =
  | { ok: true; entry: MissionUsageLedgerEntry; view: MissionBudgetView }
  | { ok: false; code: "budget_exceeded"; message: string; view: MissionBudgetView };

/** 开放区间（none / mission_total / 暂未实现的 daily、monthly）。 */
const OPEN_START = "1970-01-01T00:00:00.000Z";
const OPEN_END = "9999-12-31T23:59:59.999Z";
const DAY_MS = 86400000;

function poolView(row: ResourcePoolRow): ResourcePool {
  return resourcePoolSchema.parse({ ...row });
}

function periodView(row: BudgetPeriodRow): BudgetPeriod {
  return budgetPeriodSchema.parse({ ...row });
}

function ledgerView(row: MissionUsageLedgerRow): MissionUsageLedgerEntry {
  return missionUsageLedgerEntrySchema.parse({ ...row });
}

/** 按周期类型算窗口；weekly 为 UTC 自然周（周一 00:00 起 7 天）。 */
export function periodWindow(period: string, nowIso: string): { start: string; end: string } {
  if (period === "weekly") {
    const d = new Date(Date.parse(nowIso));
    const day = d.getUTCDay(); // 0=周日
    const diff = (day + 6) % 7;
    const startMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - diff * DAY_MS;
    const endMs = startMs + 7 * DAY_MS;
    return { start: new Date(startMs).toISOString(), end: new Date(endMs).toISOString() };
  }
  return { start: OPEN_START, end: OPEN_END };
}

export class MissionBudgetService {
  private readonly store: Store;
  private readonly service: MissionService;
  private readonly now: () => string;
  private readonly newId: () => string;
  private readonly createDecision?: (missionId: string, body: CreateDecisionBody) => Decision;

  constructor(options: MissionBudgetWiringOptions) {
    this.store = options.store;
    this.service = options.service;
    this.now = options.now ?? (() => new Date().toISOString());
    this.newId = options.newId ?? (() => randomUUID());
    if (options.createDecision !== undefined) {
      this.createDecision = options.createDecision;
    }
  }

  // ── 周期与池 ────────────────────────────────────────────────────────

  private strategyOf(mission: MissionRow): string {
    return missionContractSchema.parse(JSON.parse(mission.contract_json)).resource_strategy;
  }

  /** 使命级 tokens 池；不存在则按资源策略创建（frontier→none，lean→weekly）。 */
  ensurePool(mission: MissionRow): ResourcePoolRow {
    const existing = this.store
      .listResourcePools({ scope: "mission", missionId: mission.id })
      .find((pool) => pool.metric === "tokens");
    if (existing !== undefined) return existing;

    const strategy = this.strategyOf(mission);
    const ts = this.now();
    const id = this.newId();
    this.store.insertResourcePool({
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
    const created = this.store.getResourcePool(id);
    if (created === undefined) throw new Error("资源池创建失败");
    return created;
  }

  /** 当前窗口的预算周期；不存在则新建（新建且使命被预算阻塞时自动恢复）。 */
  ensurePeriod(mission: MissionRow, pool: ResourcePoolRow): BudgetPeriodRow {
    const win = periodWindow(pool.period, this.now());
    const existing = this.store
      .listBudgetPeriods(mission.id)
      .find((period) => period.period_start === win.start);
    if (existing !== undefined) return existing;

    const ts = this.now();
    const id = this.newId();
    this.store.insertBudgetPeriod({
      id,
      mission_id: mission.id,
      pool_id: pool.id,
      period_start: win.start,
      period_end: win.end,
      hard_limit_tokens: pool.hard_limit,
      soft_limit_tokens:
        pool.hard_limit !== null ? Math.floor(pool.hard_limit * SOFT_RATIO) : null,
      used_tokens: 0,
      reserved_tokens: 0,
      created_at: ts,
      updated_at: ts,
    });

    if (
      mission.status === "budget_blocked" &&
      (pool.hard_limit === null || pool.hard_limit > 0)
    ) {
      this.store.updateMission(mission.id, { status: "ready", updated_at: ts });
      this.service.appendEvent(mission.id, "mission.resumed", {
        mission_id: mission.id,
        reason: "budget_period_reset",
      });
    }

    const created = this.store.getBudgetPeriod(id);
    if (created === undefined) throw new Error("预算周期创建失败");
    return created;
  }

  private currentPeriod(missionId: string): {
    mission: MissionRow;
    pool: ResourcePoolRow;
    period: BudgetPeriodRow;
  } {
    const mission = this.service.requireMissionRow(missionId);
    const pool = this.ensurePool(mission);
    const period = this.ensurePeriod(mission, pool);
    // ensurePeriod 可能因新周期把使命从 budget_blocked 恢复，重新读最新行。
    const latest = this.store.getMission(missionId);
    return { mission: latest ?? mission, pool, period };
  }

  getView(missionId: string): MissionBudgetView {
    const { mission, pool, period } = this.currentPeriod(missionId);
    const settledRows = this.store.listMissionUsageLedger(missionId, {
      status: "settled",
      periodId: period.id,
    });
    const granted = settledRows
      .filter((entry) => entry.kind === "grant")
      .reduce((sum, entry) => sum + (entry.settled_amount ?? 0), 0);
    const unknown = settledRows
      .filter((entry) => entry.kind !== "grant" && entry.source === "unknown")
      .reduce((sum, entry) => sum + (entry.settled_amount ?? 0), 0);
    // BUG-A1-3：来源拆分直接数台账，界面不许再猜「应该是官方用量」。
    const usageBySource = { provider: 0, estimate: 0, simulated: 0, unknown: 0 };
    for (const entry of settledRows) {
      if (entry.kind === "grant") continue;
      const amount = entry.settled_amount ?? 0;
      if (entry.source === "provider") usageBySource.provider += amount;
      else if (entry.source === "estimate") usageBySource.estimate += amount;
      else if (entry.source === "simulated") usageBySource.simulated += amount;
      else usageBySource.unknown += amount;
    }
    const globalPool =
      this.store.listResourcePools({ scope: "global" }).find((p) => p.metric === "tokens") ?? null;

    const hard = period.hard_limit_tokens;
    const soft = period.soft_limit_tokens;
    const used = period.used_tokens;
    const reserved = period.reserved_tokens;
    const available = hard === null ? null : Math.max(0, hard - used - reserved);
    const hardReached = hard !== null && used + reserved >= hard;
    const softReached = soft !== null && used + reserved >= soft;

    return missionBudgetViewSchema.parse({
      mission_id: missionId,
      strategy: this.strategyOf(mission),
      pool: poolView(pool),
      current_period: periodView(period),
      hard_limit_tokens: hard,
      soft_limit_tokens: soft,
      used_tokens: used,
      reserved_tokens: reserved,
      available_tokens: available,
      soft_limit_reached: softReached,
      hard_limit_reached: hardReached,
      granted_extra_tokens: granted,
      unknown_usage_tokens: unknown,
      usage_by_source: usageBySource,
      global_pool: globalPool === null ? null : poolView(globalPool),
      updated_at: this.now(),
    });
  }

  getSummary(missionId: string): MissionBudgetSummary {
    const { period } = this.currentPeriod(missionId);
    const pools = this.store.listResourcePools({ scope: "mission", missionId });
    const periods = this.store.listBudgetPeriods(missionId);
    const granted = this.store
      .listMissionUsageLedger(missionId, { status: "settled", periodId: period.id })
      .filter((entry) => entry.kind === "grant")
      .reduce((sum, entry) => sum + (entry.settled_amount ?? 0), 0);
    return missionBudgetSummarySchema.parse({
      mission_id: missionId,
      pools: pools.map((row) => poolView(row)),
      periods: periods.map((row) => periodView(row)),
      granted_extra_tokens: granted,
      updated_at: this.now(),
    });
  }

  // ── 配置与增额 ──────────────────────────────────────────────────────

  patchConfig(missionId: string, body: PatchMissionBudgetBody): MissionBudgetView {
    const mission = this.service.requireMissionRow(missionId);
    if (mission.status === "archived") {
      throw new HttpError(
        ERROR_CODES.MISSION_INVALID_STATE,
        "使命已归档，不能修改预算配置",
        "归档使命不再接受预算变更",
      );
    }

    const ts = this.now();
    let pool = this.ensurePool(mission);
    if (body.hard_limit_tokens !== undefined || body.period !== undefined) {
      const nextHard =
        body.hard_limit_tokens !== undefined ? body.hard_limit_tokens : pool.hard_limit;
      const nextPeriod = body.period ?? pool.period;
      this.store.updateResourcePool(pool.id, {
        hard_limit: nextHard,
        period: nextPeriod,
        updated_at: ts,
      });
      pool = this.store.getResourcePool(pool.id) ?? pool;
    }

    const period = this.ensurePeriod(mission, pool);
    const hard = pool.hard_limit;
    const soft = hard !== null ? Math.floor(hard * SOFT_RATIO) : null;
    this.store.updateBudgetPeriod(period.id, {
      hard_limit_tokens: hard,
      soft_limit_tokens: soft,
      updated_at: ts,
    });

    const mission2 = this.store.getMission(missionId);
    if (
      mission2 !== undefined &&
      mission2.status === "budget_blocked" &&
      (hard === null || hard - period.used_tokens - period.reserved_tokens > 0)
    ) {
      this.store.updateMission(missionId, { status: "ready", updated_at: ts });
      this.service.appendEvent(missionId, "mission.resumed", {
        mission_id: missionId,
        reason: "budget_updated",
      });
    }

    return this.getView(missionId);
  }

  requestIncrease(missionId: string, body: BudgetIncreaseRequestBody): Decision {
    const mission = this.service.requireMissionRow(missionId);
    if (mission.status === "archived") {
      throw new HttpError(
        ERROR_CODES.MISSION_INVALID_STATE,
        "使命已归档，不能申请预算增额",
        "归档使命不再接受新的增额申请",
      );
    }
    const create = this.createDecision;
    if (create === undefined) throw new Error("createDecision 未注入");

    const decision = create(missionId, {
      kind: "budget_increase",
      title: `预算增额申请：${body.amount_tokens} token`,
      background: body.reason,
      why_now: "当前周期预算不足或预计超限",
      options: [
        {
          id: "approve",
          label: "批准增额",
          description: "按申请额度增加当前周期预算",
          estimated_impact: null,
        },
        { id: "reject", label: "拒绝", description: "不增加预算", estimated_impact: null },
      ],
      recommended_option_id: "approve",
      risks: [],
      reversibility: "reversible",
      cost_impact_tokens: body.amount_tokens,
      requested_by_agent_id: null,
      expires_at: null,
    });

    this.service.appendEvent(missionId, "budget.increase_requested", {
      decision,
      amount_tokens: body.amount_tokens,
      reason: body.reason,
    });
    return decision;
  }

  /** DecisionService 的 onDecisionResolved 钩子：批准即写入 grant 并抬高当前周期上限。 */
  onDecisionResolved(decision: Decision, response: DecisionResponse, _row: DecisionRow): void {
    if (decision.kind !== "budget_increase") return;
    if (decision.status !== "approved") return;
    if (response.response !== "approve") return;

    const amount = decision.cost_impact_tokens ?? 0;
    if (amount <= 0) return;

    const mission = this.service.requireMissionRow(decision.mission_id);
    const pool = this.ensurePool(mission);
    const period = this.ensurePeriod(mission, pool);
    const ts = this.now();

    this.store.insertMissionUsageLedgerEntry({
      id: this.newId(),
      mission_id: decision.mission_id,
      period_id: period.id,
      agent_id: decision.requested_by_agent_id ?? null,
      cycle_id: null,
      task_id: null,
      metric: "tokens",
      kind: "grant",
      reserved_amount: amount,
      settled_amount: amount,
      source: "user_grant",
      status: "settled",
      created_at: ts,
      updated_at: ts,
    });

    if (period.hard_limit_tokens !== null) {
      const newHard = period.hard_limit_tokens + amount;
      this.store.updateBudgetPeriod(period.id, {
        hard_limit_tokens: newHard,
        soft_limit_tokens: Math.floor(newHard * SOFT_RATIO),
        updated_at: ts,
      });
    }

    this.service.appendEvent(decision.mission_id, "budget.increase_granted", {
      decision_id: decision.id,
      amount_tokens: amount,
      budget: this.getView(decision.mission_id),
    });

    if (mission.status === "budget_blocked") {
      this.store.updateMission(mission.id, { status: "ready", updated_at: ts });
      this.service.appendEvent(mission.id, "mission.resumed", {
        mission_id: mission.id,
        reason: "budget_granted",
      });
    }
  }

  // ── 预留 / 结算 / 释放 / 上游耗尽 ───────────────────────────────────

  reserve(missionId: string, input: ReserveInput): ReserveResult {
    const mission = this.service.requireMissionRow(missionId);
    if (!Number.isFinite(input.tokens) || input.tokens < 0) {
      throw new HttpError(ERROR_CODES.BUDGET_INVALID, "tokens 非法", "tokens 必须是非负有限数");
    }
    const amount = Math.trunc(input.tokens);
    const pool = this.ensurePool(mission);
    const period = this.ensurePeriod(mission, pool);
    const ts = this.now();

    const fail = (reason: string, message: string): ReserveResult => {
      const latest = this.store.getMission(missionId);
      if (latest !== undefined && ["ready", "sleeping", "running"].includes(latest.status)) {
        this.store.updateMission(missionId, { status: "budget_blocked", updated_at: ts });
        this.service.appendEvent(missionId, "budget.exhausted", {
          reason,
          message,
          requested_tokens: amount,
          budget: this.getView(missionId),
        });
      }
      return { ok: false, code: "budget_exceeded", message, view: this.getView(missionId) };
    };

    if (
      period.hard_limit_tokens !== null &&
      period.used_tokens + period.reserved_tokens + amount > period.hard_limit_tokens
    ) {
      const available = Math.max(
        0,
        period.hard_limit_tokens - period.used_tokens - period.reserved_tokens,
      );
      return fail("hard_limit", `超过周期硬上限（需 ${amount}，可用 ${available}）`);
    }

    const globalPool = this.store
      .listResourcePools({ scope: "global" })
      .find((p) => p.metric === "tokens");
    if (globalPool !== undefined && globalPool.hard_limit !== null) {
      const global = this.store.sumGlobalLedger();
      if (global.used + global.reserved + amount > globalPool.hard_limit) {
        const available = Math.max(0, globalPool.hard_limit - global.used - global.reserved);
        return fail("shared_pool_exhausted", `共享额度池不足（需 ${amount}，全局可用 ${available}）`);
      }
    }

    const id = this.newId();
    this.store.insertMissionUsageLedgerEntry({
      id,
      mission_id: missionId,
      period_id: period.id,
      agent_id: input.agentId ?? null,
      cycle_id: input.cycleId ?? null,
      task_id: input.taskId ?? null,
      metric: "tokens",
      kind: "reserve",
      reserved_amount: amount,
      settled_amount: null,
      source: input.source ?? "unknown",
      status: "reserved",
      created_at: ts,
      updated_at: ts,
    });
    this.store.updateBudgetPeriod(period.id, {
      reserved_tokens: period.reserved_tokens + amount,
      updated_at: ts,
    });

    const entry = this.requireLedgerEntry(id);
    const view = this.getView(missionId);
    this.service.appendEvent(missionId, "budget.reserved", { entry: ledgerView(entry), budget: view });
    return { ok: true, entry: ledgerView(entry), view };
  }

  settle(
    missionId: string,
    entryId: string,
    input?: SettleInput,
  ): { entry: MissionUsageLedgerEntry; view: MissionBudgetView } {
    const row = this.requireReservable(missionId, entryId);
    const ts = this.now();
    const settled =
      input?.tokens !== undefined &&
      input?.tokens !== null &&
      Number.isFinite(input.tokens) &&
      input.tokens >= 0
        ? Math.trunc(input.tokens)
        : row.reserved_amount;
    const source = input?.source ?? row.source;

    this.store.updateMissionUsageLedgerEntry(row.id, {
      status: "settled",
      settled_amount: settled,
      source,
      updated_at: ts,
    });

    const period = row.period_id === null ? undefined : this.store.getBudgetPeriod(row.period_id);
    if (period !== undefined) {
      this.store.updateBudgetPeriod(period.id, {
        reserved_tokens: Math.max(0, period.reserved_tokens - row.reserved_amount),
        used_tokens: period.used_tokens + settled,
        updated_at: ts,
      });
    }

    const entry = this.requireLedgerEntry(row.id);
    const view = this.getView(missionId);
    this.service.appendEvent(missionId, "budget.settled", { entry: ledgerView(entry), budget: view });
    return { entry: ledgerView(entry), view };
  }

  release(
    missionId: string,
    entryId: string,
  ): { entry: MissionUsageLedgerEntry; view: MissionBudgetView } {
    const row = this.requireReservable(missionId, entryId);
    const ts = this.now();
    this.store.updateMissionUsageLedgerEntry(row.id, {
      status: "released",
      settled_amount: 0,
      updated_at: ts,
    });

    const period = row.period_id === null ? undefined : this.store.getBudgetPeriod(row.period_id);
    if (period !== undefined) {
      this.store.updateBudgetPeriod(period.id, {
        reserved_tokens: Math.max(0, period.reserved_tokens - row.reserved_amount),
        updated_at: ts,
      });
    }

    const entry = this.requireLedgerEntry(row.id);
    const view = this.getView(missionId);
    this.service.appendEvent(missionId, "budget.settled", {
      entry: ledgerView(entry),
      budget: view,
      released: true,
    });
    return { entry: ledgerView(entry), view };
  }

  /** D-039 ③：上游账号额度耗尽 → 使命 budget_blocked + budget.exhausted（reason upstream_quota）。 */
  markUpstreamExhausted(
    missionId: string,
    input: {
      message: string;
      agentId?: string | null;
      taskId?: string | null;
      cycleId?: string | null;
    },
  ): MissionBudgetView {
    const mission = this.service.requireMissionRow(missionId);
    const pool = this.ensurePool(mission);
    this.ensurePeriod(mission, pool);
    const ts = this.now();

    if (mission.status !== "archived" && mission.status !== "completed") {
      this.store.updateMission(missionId, { status: "budget_blocked", updated_at: ts });
    }
    const view = this.getView(missionId);
    this.service.appendEvent(missionId, "budget.exhausted", {
      reason: "upstream_quota",
      message: input.message,
      budget: view,
    });
    return view;
  }

  // ── 内部 ────────────────────────────────────────────────────────────

  private requireLedgerEntry(entryId: string): MissionUsageLedgerRow {
    const row = this.store.getMissionUsageLedgerEntry(entryId);
    if (row === undefined) throw new Error(`台账记录不存在：${entryId}`);
    return row;
  }

  private requireReservable(missionId: string, entryId: string): MissionUsageLedgerRow {
    const row = this.store.getMissionUsageLedgerEntry(entryId);
    if (
      row === undefined ||
      row.mission_id !== missionId ||
      row.kind !== "reserve" ||
      row.status !== "reserved"
    ) {
      throw new HttpError(
        ERROR_CODES.BUDGET_INVALID,
        "预留记录无效或已处理",
        "只有本使命处于 reserved 状态的预留记录可以结算或释放",
      );
    }
    return row;
  }
}
