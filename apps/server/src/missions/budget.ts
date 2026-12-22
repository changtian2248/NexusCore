// 使命预算（B2/B3 重写）：视图是全局账本的使命切法，预留一律走预算闸。
//
// 旧版三处病在这里一起修：计数器改台账聚合（B3-5，崩在中间不再永久错）、
// daily/monthly 是真周期（B3-3）、极限探索认硬上限（S2-05）。增额申请
// 单独落表：原始配额和额外授权分开存，批准不就地改写上限，跨周期批准
// 靠到期时间挡住，部分批准只加批的那部分（S2-07）。
import { randomUUID } from "node:crypto";
import {
  ERROR_CODES,
  budgetPeriodSchema,
  missionBudgetSummarySchema,
  missionBudgetViewSchema,
  missionUsageLedgerEntrySchema,
  resourcePoolSchema,
  type BudgetIncreaseRequestBody,
  type BudgetPeriod,
  type CreateDecisionBody,
  type Decision,
  type DecisionRespondBody,
  type DecisionResponse,
  type MissionBudgetSummary,
  type MissionBudgetView,
  type MissionUsageLedgerEntry,
  type ModelCallEntry,
  type PatchMissionBudgetBody,
  type ResourcePool,
} from "@nexuscore/contracts";
import { BudgetGate } from "../budget/gate.js";
import {
  approvedIncreaseTokens,
  ensureMissionPeriod,
  ensureMissionPool,
  getReceipt,
  grantedExtraTokens,
  periodWindow,
  strategyOfMission,
  usageInScope,
} from "../budget/ledger.js";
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
import { loc } from "@nexuscore/contracts";

export const SOFT_RATIO = 0.8;
export { periodWindow };

export interface MissionBudgetWiringOptions {
  store: Store;
  service: MissionService;
  gate?: BudgetGate;
  now?: (() => string) | undefined;
  newId?: (() => string) | undefined;
  createDecision?: ((missionId: string, body: CreateDecisionBody) => Decision) | undefined;
}

export interface ReserveInput {
  tokens: number;
  agentId?: string | null;
  cycleId?: string | null;
  taskId?: string | null;
  source?: "provider" | "estimate" | "simulated" | "unknown";
  /** B3：入口和会话带上，收据归属才完整；不带就按使命规划记。 */
  entry?: ModelCallEntry;
  sessionId?: string | null;
  memoryJobId?: string | null;
  memoryScopeId?: string | null;
  harness?: string | null;
  model?: string | null;
}

export interface SettleInput {
  tokens?: number | null;
  source?: "provider" | "estimate" | "simulated" | "unknown";
}

export type ReserveResult =
  | { ok: true; entry: MissionUsageLedgerEntry; view: MissionBudgetView }
  | { ok: false; code: "budget_exceeded"; message: string; view: MissionBudgetView };

function poolView(row: ResourcePoolRow): ResourcePool {
  return resourcePoolSchema.parse({ ...row });
}

function ledgerView(row: MissionUsageLedgerRow): MissionUsageLedgerEntry {
  return missionUsageLedgerEntrySchema.parse({ ...row });
}

export class MissionBudgetService {
  private readonly store: Store;
  private readonly service: MissionService;
  readonly gate: BudgetGate;
  private readonly now: () => string;
  private readonly newId: () => string;
  private readonly createDecision?: (missionId: string, body: CreateDecisionBody) => Decision;

  constructor(options: MissionBudgetWiringOptions) {
    this.store = options.store;
    this.service = options.service;
    this.now = options.now ?? (() => new Date().toISOString());
    this.newId = options.newId ?? (() => randomUUID());
    this.gate = options.gate ?? new BudgetGate(this.store, { now: this.now, newId: this.newId });
    if (options.createDecision !== undefined) this.createDecision = options.createDecision;
    // 闸拦下使命相关调用时的统一出口：使命进 budget_blocked 并发事件。
    // 团队池单独拦下的不算使命耗尽，别把使命也停了。
    this.gate.bindHooks({
      onMissionBlocked: (missionId, denial) => {
        if (denial.pool_kind !== "mission" && denial.pool_kind !== "quota_pool") return;
        const mission = this.store.getMission(missionId);
        if (mission === undefined) return;
        if (["ready", "sleeping", "running"].includes(mission.status)) {
          this.store.updateMission(missionId, { status: "budget_blocked", updated_at: this.now() });
          this.service.appendEvent(missionId, "budget.exhausted", {
            reason: denial.pool_kind === "quota_pool" ? "shared_pool_exhausted" : "hard_limit",
            message: denial.message,
            requested_tokens: denial.requested_tokens,
            denial,
            budget: this.getView(missionId),
          });
        }
      },
      onMissionResumed: (missionId) => {
        this.service.appendEvent(missionId, "mission.resumed", {
          mission_id: missionId,
          reason: "budget_period_reset",
        });
      },
      onSoftLimit: (notice) => {
        if (notice.poolKind !== "mission" || notice.missionId === null) return;
        this.service.appendEvent(notice.missionId, "budget.soft_limit", {
          used_tokens: notice.usedTokens,
          reserved_tokens: notice.reservedTokens,
          soft_limit_tokens: notice.softLimitTokens,
          hard_limit_tokens: notice.hardLimitTokens,
          budget: this.getView(notice.missionId),
        });
      },
    });
  }

  ensurePool(mission: MissionRow): ResourcePoolRow {
    return ensureMissionPool(this.store, mission, this.now, this.newId);
  }

  ensurePeriod(mission: MissionRow, pool: ResourcePoolRow): BudgetPeriodRow {
    return ensureMissionPeriod(this.store, mission, pool, this.now, this.newId, (id) =>
      this.service.appendEvent(id, "mission.resumed", {
        mission_id: id,
        reason: "budget_period_reset",
      }),
    );
  }

  private currentPeriod(missionId: string) {
    const mission = this.service.requireMissionRow(missionId);
    const pool = this.ensurePool(mission);
    const period = this.ensurePeriod(mission, pool);
    return { mission: this.store.getMission(missionId) ?? mission, pool, period };
  }

  /** 周期读数一律聚合账本（B3-5）。周期行上的计数器只是兼容缓存，不读。 */
  private periodView(period: BudgetPeriodRow): BudgetPeriod {
    const usage = usageInScope(this.store, {
      missionId: period.mission_id,
      missionPeriodId: period.id,
      legacy: "mission",
    });
    const extra = approvedIncreaseTokens(this.store, period.id);
    const hard = period.hard_limit_tokens === null ? null : period.hard_limit_tokens + extra;
    return budgetPeriodSchema.parse({
      ...period,
      hard_limit_tokens: hard,
      soft_limit_tokens: hard === null ? null : Math.floor(hard * SOFT_RATIO),
      used_tokens: usage.used,
      reserved_tokens: usage.reserved,
    });
  }

  getView(missionId: string): MissionBudgetView {
    const { mission, pool, period } = this.currentPeriod(missionId);
    const usage = usageInScope(this.store, {
      missionId,
      missionPeriodId: period.id,
      legacy: "mission",
    });
    const extra = approvedIncreaseTokens(this.store, period.id);
    const hard = period.hard_limit_tokens === null ? null : period.hard_limit_tokens + extra;
    const soft = hard === null ? null : Math.floor(hard * SOFT_RATIO);
    const globalPool =
      this.store.listResourcePools({ scope: "global" }).find((p) => p.metric === "tokens") ?? null;
    return missionBudgetViewSchema.parse({
      mission_id: missionId,
      strategy: strategyOfMission(mission),
      pool: poolView(pool),
      current_period: this.periodView(period),
      hard_limit_tokens: hard,
      soft_limit_tokens: soft,
      used_tokens: usage.used,
      reserved_tokens: usage.reserved,
      available_tokens: hard === null ? null : Math.max(0, hard - usage.used - usage.reserved),
      soft_limit_reached: soft !== null && usage.used + usage.reserved >= soft,
      hard_limit_reached: hard !== null && usage.used + usage.reserved >= hard,
      granted_extra_tokens: grantedExtraTokens(this.store, missionId, period.id),
      original_hard_limit_tokens: period.hard_limit_tokens,
      unknown_usage_tokens: usage.unknown,
      usage_by_source: usage.bySource,
      global_pool: globalPool === null ? null : poolView(globalPool),
      updated_at: this.now(),
    });
  }

  getSummary(missionId: string): MissionBudgetSummary {
    const { period } = this.currentPeriod(missionId);
    return missionBudgetSummarySchema.parse({
      mission_id: missionId,
      pools: this.store
        .listResourcePools({ scope: "mission", missionId })
        .map((row) => poolView(row)),
      periods: this.store.listBudgetPeriods(missionId).map((row) => this.periodView(row)),
      granted_extra_tokens: grantedExtraTokens(this.store, missionId, period.id),
      updated_at: this.now(),
    });
  }

  patchConfig(missionId: string, body: PatchMissionBudgetBody): MissionBudgetView {
    const mission = this.service.requireMissionRow(missionId);
    if (mission.status === "archived") {
      throw new HttpError(
        ERROR_CODES.MISSION_INVALID_STATE,
        loc("使命已归档，不能修改预算配置", "The mission is archived, so its budget configuration can't change"),
        loc("归档使命不再接受预算变更", "An archived mission no longer accepts budget changes"),
      );
    }
    const ts = this.now();
    let pool = this.ensurePool(mission);
    if (body.hard_limit_tokens !== undefined || body.period !== undefined) {
      this.store.updateResourcePool(pool.id, {
        hard_limit: body.hard_limit_tokens !== undefined ? body.hard_limit_tokens : pool.hard_limit,
        period: body.period ?? pool.period,
        updated_at: ts,
      });
      pool = this.store.getResourcePool(pool.id) ?? pool;
    }
    const period = this.ensurePeriod(mission, pool);
    // 用户改的是原始配额；已批准的额外授权单独存，不被这次修改吞掉也不重复加。
    this.store.updateBudgetPeriod(period.id, {
      hard_limit_tokens: pool.hard_limit,
      soft_limit_tokens: pool.hard_limit !== null ? Math.floor(pool.hard_limit * SOFT_RATIO) : null,
      updated_at: ts,
    });
    const view = this.getView(missionId);
    const latest = this.store.getMission(missionId);
    if (
      latest !== undefined &&
      latest.status === "budget_blocked" &&
      (view.available_tokens === null || view.available_tokens > 0)
    ) {
      this.store.updateMission(missionId, { status: "ready", updated_at: ts });
      this.service.appendEvent(missionId, "mission.resumed", {
        mission_id: missionId,
        reason: "budget_updated",
      });
    }
    return this.getView(missionId);
  }

  /**
   * 增额申请（S2-07/S4-11）。剩余量服务端按账本填，不信模型自报；
   * 申请人写真值；到期时间夹在当前周期末——上周的申请这周批，
   * 决策层会直接判过期，不许给这周加钱。Agent 只能申请，批是用户的事
   * （decisions.respondDecision 服务层拒非 owner，路由层也挡会话凭据）。
   */
  requestIncrease(
    missionId: string,
    body: BudgetIncreaseRequestBody,
    requestedByAgentId?: string | null,
  ): Decision {
    const mission = this.service.requireMissionRow(missionId);
    if (mission.status === "archived") {
      throw new HttpError(
        ERROR_CODES.MISSION_INVALID_STATE,
        loc("使命已归档，不能申请预算增额", "The mission is archived, so it can't request a budget top-up"),
        loc("归档使命不再接受新的增额申请", "An archived mission no longer accepts new top-up requests"),
      );
    }
    const create = this.createDecision;
    if (create === undefined) throw new Error("createDecision 未注入");
    const { period } = this.currentPeriod(missionId);
    const view = this.getView(missionId);
    const periodEnd = period.period_end.startsWith("9999") ? null : period.period_end;
    const requestedExpiry = body.expires_at ?? null;
    const periodEndMs = periodEnd !== null ? Date.parse(periodEnd) : Number.NaN;
    const requestedExpiryMs = requestedExpiry !== null ? Date.parse(requestedExpiry) : Number.NaN;
    const expiresAt =
      periodEnd !== null && (requestedExpiry === null || (Number.isFinite(requestedExpiryMs) && Number.isFinite(periodEndMs) && requestedExpiryMs > periodEndMs))
        ? periodEnd
        : (requestedExpiry ?? new Date(Date.parse(this.now()) + 7 * 86400000).toISOString());
    const lines = [
      body.reason,
      `申请时剩余：${view.available_tokens === null ? "无上限" : `${view.available_tokens} token`}（服务端账本）`,
      body.purpose ? `用途：${body.purpose}` : "用途：未提供",
      body.expected_benefit ? `预期收益：${body.expected_benefit}` : "预期收益：未提供",
      body.evidence ? `证据：${body.evidence}` : "证据：未提供",
      body.alternative_if_rejected
        ? `不批准的替代方案：${body.alternative_if_rejected}`
        : "不批准的替代方案：未提供",
    ];
    const decision = create(missionId, {
      kind: "budget_increase",
      title: `预算增额申请：${body.amount_tokens} token`,
      background: lines.join("\n"),
      why_now: "当前周期预算不足或预计超限",
      options: [
        {
          id: "approve",
          label: "批准增额",
          description: "按批准额度增加当前周期预算（可部分批准）",
          estimated_impact: null,
        },
        { id: "reject", label: "拒绝", description: "不增加预算", estimated_impact: null },
      ],
      recommended_option_id: "approve",
      risks: [],
      reversibility: "reversible",
      cost_impact_tokens: body.amount_tokens,
      requested_by_agent_id: requestedByAgentId ?? null,
      expires_at: expiresAt,
    });
    this.store.db
      .prepare(
        `INSERT INTO budget_increase_requests
         (id, decision_id, mission_id, period_id, requested_by_agent_id, amount_tokens,
          remaining_tokens_at_request, purpose, expected_benefit, evidence,
          alternative_if_rejected, expires_at, status, approved_amount_tokens, created_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)`,
      )
      .run(
        this.newId(),
        decision.id,
        missionId,
        period.id,
        requestedByAgentId ?? null,
        body.amount_tokens,
        view.available_tokens,
        body.purpose ?? null,
        body.expected_benefit ?? null,
        body.evidence ?? null,
        body.alternative_if_rejected ?? null,
        expiresAt,
        this.now(),
      );
    this.service.appendEvent(missionId, "budget.increase_requested", {
      decision,
      amount_tokens: body.amount_tokens,
      reason: body.reason,
      remaining_tokens: view.available_tokens,
      expires_at: expiresAt,
    });
    return decision;
  }

  /**
   * 批准落地。部分批准只加批的那部分（夹在申请额内）；申请绑的周期
   * 不是当前周期就拒绝入账——到期检查通常先挡住，这里是第二道，
   * 防的是开放周期改配置之类绕过到期时间的路。
   */
  onDecisionResolved(
    decision: Decision,
    response: DecisionResponse,
    _row: DecisionRow,
    body?: DecisionRespondBody,
  ): void {
    if (decision.kind !== "budget_increase" || decision.status !== "approved") return;
    if (response.response !== "approve") return;
    const ts = this.now();
    const request = this.store.db
      .prepare("SELECT * FROM budget_increase_requests WHERE decision_id = ?")
      .get(decision.id) as
      | { id: string; period_id: string; status: string }
      | undefined;
    // B10-1：批准必须看 option_id。用户点了「批准」按钮却选了拒绝
    // 选项（或界面把两者拼错），不许放款——钱的事认选项，不认按钮。
    if (response.option_id !== null && response.option_id !== "approve") {
      if (request?.status === "pending") {
        this.store.db
          .prepare("UPDATE budget_increase_requests SET status = 'rejected', resolved_at = ? WHERE id = ?")
          .run(ts, request.id);
      }
      return;
    }
    const requested = decision.cost_impact_tokens ?? 0;
    if (requested <= 0) {
      if (request?.status === "pending") {
        this.store.db
          .prepare("UPDATE budget_increase_requests SET status = 'rejected', resolved_at = ? WHERE id = ?")
          .run(ts, request.id);
      }
      return;
    }
    const rawApproved = body?.approved_amount_tokens;
    if (rawApproved !== undefined && (!Number.isFinite(rawApproved) || rawApproved < 0)) {
      throw new HttpError(
        ERROR_CODES.BUDGET_INVALID,
        loc("批准增额金额不能为负数", "Approved budget increase cannot be negative"),
        loc("传非负整数 approved_amount_tokens", "Pass a non-negative integer approved_amount_tokens"),
      );
    }
    const amount = Math.min(requested, rawApproved ?? requested);
    const { period } = this.currentPeriod(decision.mission_id);

    if (request !== undefined) {
      if (request.status !== "pending") return;
      if (request.period_id !== period.id) {
        this.store.db
          .prepare("UPDATE budget_increase_requests SET status = 'expired', resolved_at = ? WHERE id = ?")
          .run(ts, request.id);
        this.service.appendEvent(decision.mission_id, "budget.increase_expired", {
          decision_id: decision.id,
          message: "申请绑的是上个周期，批准不给当前周期加钱，请重新申请",
        });
        return;
      }
      this.store.db
        .prepare(
          "UPDATE budget_increase_requests SET status = 'approved', approved_amount_tokens = ?, resolved_at = ? WHERE id = ?",
        )
        .run(amount, ts, request.id);
    }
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
    if (request === undefined && period.hard_limit_tokens !== null) {
      // 没走 requestIncrease 的旧式决策：没有申请行可绑，退回旧的就地抬上限，
      // 免得批准了却一点额度没多。新路径永远有申请行，不走这里。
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
      requested_tokens: requested,
      budget: this.getView(decision.mission_id),
    });
    const mission = this.store.getMission(decision.mission_id);
    if (mission?.status === "budget_blocked") {
      this.store.updateMission(mission.id, { status: "ready", updated_at: ts });
      this.service.appendEvent(mission.id, "mission.resumed", {
        mission_id: mission.id,
        reason: "budget_granted",
      });
    }
    // B13：增额获批要补触发。以前只改状态，agent_decides 模式下
    // 没有下一次唤醒，批了钱使命照样躺着。
    if (mission !== undefined && !["archived", "completed", "paused", "draft"].includes(mission.status)) {
      const dedupe = `budget_granted:${decision.id}`;
      if (this.store.findTriggerEventByDedupe(mission.id, dedupe) === undefined) {
        this.store.insertTriggerEvent({
          id: this.newId(), mission_id: mission.id, kind: "budget_refresh", source: "budget_grant",
          dedupe_key: dedupe,
          payload_json: JSON.stringify({ decision_id: decision.id, amount_tokens: amount }),
          status: "pending", cycle_id: null, received_at: ts, processed_at: null,
        });
      }
    }
  }

  /* ── 预留 / 结算 / 释放：全部转闸，旧形状保留 ── */

  reserve(missionId: string, input: ReserveInput): ReserveResult {
    this.service.requireMissionRow(missionId);
    if (!Number.isFinite(input.tokens) || input.tokens < 0) {
      throw new HttpError(ERROR_CODES.BUDGET_INVALID, loc("tokens 非法", "Invalid tokens"), loc("tokens 必须是非负有限数", "tokens must be a non-negative finite number"));
    }
    const result = this.gate.admit(input.sessionId ?? null, {
      entry: input.entry ?? "mission_planning",
      estimatedTokens: Math.max(1, Math.trunc(input.tokens)),
      missionId,
      agentId: input.agentId ?? null,
      cycleId: input.cycleId ?? null,
      taskId: input.taskId ?? null,
      memoryJobId: input.memoryJobId ?? null,
      memoryScopeId: input.memoryScopeId ?? null,
      harness: input.harness ?? null,
      model: input.model ?? null,
    });
    if (!result.ok) {
      return { ok: false, code: "budget_exceeded", message: result.denial.message, view: this.getView(missionId) };
    }
    const entry = this.requireLedgerEntry(result.receipt.id);
    const view = this.getView(missionId);
    this.service.appendEvent(missionId, "budget.reserved", { entry: ledgerView(entry), budget: view });
    return { ok: true, entry: ledgerView(entry), view };
  }

  settle(
    missionId: string,
    entryId: string,
    input?: SettleInput,
  ): { entry: MissionUsageLedgerEntry; view: MissionBudgetView } {
    const row = this.requireReservable(missionId, entryId, true);
    if (row.status === "settled" && input?.tokens != null && Math.trunc(input.tokens) !== row.settled_amount) {
      // 同值重放是幂等（runtime 和执行器都会来结算），冲突值是账对不上，拒绝。
      throw new HttpError(ERROR_CODES.BUDGET_INVALID, loc("预留记录已按别的金额结算", "That reservation was already settled for a different amount"), loc("查账本收据，别用第二次结算改账", "Check the ledger receipt; a second settlement doesn't rewrite the books"));
    }
    if (row.status === "reserved") {
      if (getReceipt(this.store, entryId) !== undefined) {
        this.gate.settle(entryId, {
          tokens: input?.tokens ?? null,
          source: input?.source ?? (input?.tokens != null ? "provider" : "unknown"),
        });
      } else {
        const settled =
          input?.tokens !== undefined && input?.tokens !== null && Number.isFinite(input.tokens) && input.tokens >= 0
            ? Math.trunc(input.tokens)
            : row.reserved_amount;
        this.store.updateMissionUsageLedgerEntry(row.id, {
          status: "settled",
          settled_amount: settled,
          source: input?.source ?? row.source,
          updated_at: this.now(),
        });
      }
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
    const row = this.requireReservable(missionId, entryId, true);
    const didRelease = row.status === "reserved";
    if (didRelease) {
      if (getReceipt(this.store, entryId) !== undefined) {
        this.gate.release(entryId);
      } else {
        this.store.updateMissionUsageLedgerEntry(row.id, {
          status: "released",
          settled_amount: 0,
          updated_at: this.now(),
        });
      }
    }
    const entry = this.requireLedgerEntry(row.id);
    const view = this.getView(missionId);
    if (didRelease) {
      this.service.appendEvent(missionId, "budget.settled", {
        entry: ledgerView(entry),
        budget: view,
        released: true,
      });
    }
    return { entry: ledgerView(entry), view };
  }

  markUpstreamExhausted(
    missionId: string,
    input: { message: string; agentId?: string | null; taskId?: string | null; cycleId?: string | null },
  ): MissionBudgetView {
    const mission = this.service.requireMissionRow(missionId);
    this.ensurePeriod(mission, this.ensurePool(mission));
    if (mission.status !== "archived" && mission.status !== "completed") {
      this.store.updateMission(missionId, { status: "budget_blocked", updated_at: this.now() });
    }
    const view = this.getView(missionId);
    this.service.appendEvent(missionId, "budget.exhausted", {
      reason: "upstream_quota",
      message: input.message,
      budget: view,
    });
    return view;
  }

  private requireLedgerEntry(entryId: string): MissionUsageLedgerRow {
    const row = this.store.getMissionUsageLedgerEntry(entryId);
    if (row === undefined) throw new Error(`台账记录不存在：${entryId}`);
    return row;
  }

  /**
   * 旧版对已结算记录再结算直接 400。runtime 现在会先核销、执行器再来
   * 结算同一张收据，所以收据路径必须幂等；纯旧行保持旧的严格语义。
   */
  private requireReservable(
    missionId: string,
    entryId: string,
    allowSettledReceipt = false,
  ): MissionUsageLedgerRow {
    const row = this.store.getMissionUsageLedgerEntry(entryId);
    const settledReceipt =
      allowSettledReceipt && row !== undefined && getReceipt(this.store, entryId) !== undefined;
    if (
      row === undefined ||
      row.mission_id !== missionId ||
      row.kind !== "reserve" ||
      (row.status !== "reserved" && !settledReceipt)
    ) {
      throw new HttpError(
        ERROR_CODES.BUDGET_INVALID,
        loc("预留记录无效或已处理", "That reservation is invalid or already handled"),
        loc("只有本使命处于 reserved 状态的预留记录可以结算或释放", "Only this mission's reservations in reserved status can settle or release"),
      );
    }
    return row;
  }
}
