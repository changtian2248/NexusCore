// 团队预算服务（B2/B3 重写）：状态是全局账本的团队切法，预留一律走预算闸。
// 旧接口（getStatus/patch/reserveForAttempt/settle/release）形状不变，
// 但底下不再有第二本账——团队消耗同时进使命池，就是因为它本来就是同一行。
import { randomUUID } from "node:crypto";
import {
  DEFAULT_SOFT_RATIO,
  DEFAULT_TEAM_HARD_CAP_TOKENS,
  DEFAULT_UNKNOWN_RESERVE_TOKENS,
  ERROR_CODES,
  type BudgetDenial,
  type BudgetReservation,
  type BudgetReservationStatus,
  type PatchTeamBudgetBody,
  type TeamBudgetPeriod,
  type TeamBudgetStatus,
  type TeamMemberBudget,
} from "@nexuscore/contracts";
import type { BudgetReservationRow, Store, TeamMemberRow } from "../db.js";
import { estimateReserve } from "../dispatch/engine.js";
import { HttpError } from "../errors.js";
import type { ProfileService } from "../profiles/service.js";
import type { TeamService } from "../teams/service.js";
import { BudgetGate } from "./gate.js";
import {
  getReceipt,
  missionIdOfTeam,
  periodWindow,
  receiptByTurn,
  usageInScope,
} from "./ledger.js";
import { usageTotalFromJson } from "./usage.js";
import { loc } from "@nexuscore/contracts";

export interface BudgetServiceOptions {
  store: Store;
  profiles: ProfileService;
  service?: TeamService;
  gate?: BudgetGate;
  now?: () => string;
  newId?: () => string;
}

/** 接线用：只暴露可注入的时钟与 id 生成器。 */
export type BudgetWiringOptions = Omit<BudgetServiceOptions, "store" | "profiles" | "service" | "gate">;

/** 预留结果：成功带记录，失败带原因（由调用方决定是否暂停团队）。 */
export type ReserveResult =
  | {
      ok: true;
      reservation: BudgetReservation;
      budget: TeamBudgetStatus;
      softLimitCrossed: boolean;
    }
  | {
      ok: false;
      message: string;
      budget: TeamBudgetStatus;
      softLimitCrossed: boolean;
      denial?: BudgetDenial;
    };

/** 统一口径（B2-4）：全产品只许有这一个实现，旧的三份都转调这里。 */
export function usageTotalTokens(raw: string | null, harness?: string | null): number | null {
  return usageTotalFromJson(raw, harness);
}

function rowToView(row: BudgetReservationRow): BudgetReservation {
  const status = (["reserved", "settled", "released"] as const).includes(
    row.status as BudgetReservationStatus,
  )
    ? (row.status as BudgetReservationStatus)
    : "reserved";
  return {
    id: row.id,
    team_id: row.team_id,
    member_id: row.member_id,
    task_id: row.task_id,
    attempt_id: row.attempt_id,
    turn_id: row.turn_id,
    reserved_tokens: Math.max(0, Math.trunc(row.reserved_tokens)),
    settled_tokens:
      row.settled_tokens === null || row.settled_tokens === undefined
        ? null
        : Math.max(0, Math.trunc(row.settled_tokens)),
    status,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export class BudgetService {
  private readonly store: Store;
  private readonly profiles: ProfileService;
  private readonly service: TeamService | null;
  readonly gate: BudgetGate;
  private readonly now: () => string;
  private readonly newId: () => string;

  constructor(options: BudgetServiceOptions) {
    this.store = options.store;
    this.profiles = options.profiles;
    this.service = options.service ?? null;
    this.now = options.now ?? (() => new Date().toISOString());
    this.newId = options.newId ?? (() => randomUUID());
    this.gate = options.gate ?? new BudgetGate(this.store, { now: this.now, newId: this.newId });
    // 软上限通知：跨越那一刻发团队事件，界面和通知中心都看得见（B3）。
    this.gate.bindHooks({
      onSoftLimit: (notice) => {
        if (notice.poolKind !== "team" || notice.teamId === null) return;
        this.service?.emitEvent(notice.teamId, "team.budget", {
          reason: "soft_limit",
          budget: this.getStatus(notice.teamId),
        });
      },
    });
  }

  private requireTeam(teamId: string): void {
    if (this.store.getTeam(teamId) === undefined) {
      throw new HttpError(ERROR_CODES.TEAM_NOT_FOUND, loc(`团队不存在: ${teamId}`, `Team doesn't exist: ${teamId}`));
    }
  }

  private requireMember(teamId: string, memberId: string): TeamMemberRow {
    const member = this.store.getTeamMember(memberId);
    if (member === undefined || member.team_id !== teamId) {
      throw new HttpError(ERROR_CODES.TEAM_MEMBER_NOT_FOUND, loc(`成员不存在: ${memberId}`, `Member doesn't exist: ${memberId}`));
    }
    return member;
  }

  getStatus(teamId: string): TeamBudgetStatus {
    this.requireTeam(teamId);
    const row = this.store.getTeamBudget(teamId);
    const hardCap: number | null = row ? row.hard_cap_tokens : DEFAULT_TEAM_HARD_CAP_TOKENS;
    const unknownReserve = row?.unknown_reserve_tokens ?? DEFAULT_UNKNOWN_RESERVE_TOKENS;
    const softCap: number | null = row
      ? (row.soft_cap_tokens ?? (hardCap !== null ? Math.floor(hardCap * DEFAULT_SOFT_RATIO) : null))
      : Math.floor(DEFAULT_TEAM_HARD_CAP_TOKENS * DEFAULT_SOFT_RATIO);
    const period = ((row?.period ?? "none") as TeamBudgetPeriod);
    const win = period === "none" ? null : periodWindow(period, this.now());
    const windowScope = win ? { from: win.start, to: win.end } : {};
    const usage = usageInScope(this.store, { teamId, ...windowScope, legacy: "team" });
    const { used, reserved } = usage;
    const available = hardCap === null ? null : Math.max(0, hardCap - used - reserved);

    const capByMember = new Map(
      this.store.listTeamMemberBudgets(teamId).map((r) => [r.member_id, r.hard_cap_tokens]),
    );
    const memberIds = new Set<string>(capByMember.keys());
    for (const member of this.store.listTeamMembers(teamId)) memberIds.add(member.id);
    const members: TeamMemberBudget[] = [...memberIds].sort().map((memberId) => {
      const memberUsage = usageInScope(this.store, {
        teamId,
        memberId,
        ...windowScope,
        legacy: "team",
      });
      return {
        member_id: memberId,
        hard_cap_tokens: capByMember.get(memberId) ?? null,
        used_tokens: memberUsage.used,
        reserved_tokens: memberUsage.reserved,
      };
    });

    return {
      team_id: teamId,
      hard_cap_tokens: hardCap,
      soft_cap_tokens: softCap,
      unknown_reserve_tokens: unknownReserve,
      used_tokens: used,
      reserved_tokens: reserved,
      available_tokens: available,
      soft_limit_reached: softCap !== null && used + reserved >= softCap,
      hard_limit_reached: hardCap !== null && used + reserved >= hardCap,
      members,
      updated_at: row?.updated_at ?? this.now(),
      period,
      period_start: win?.start ?? null,
      period_end: win?.end ?? null,
      hard_cap_source: row === undefined ? "default" : hardCap === null ? "none" : "user",
      mission_id: missionIdOfTeam(this.store, teamId),
    };
  }

  patch(teamId: string, body: PatchTeamBudgetBody): TeamBudgetStatus {
    this.requireTeam(teamId);
    const existing = this.store.getTeamBudget(teamId);
    const now = this.now();
    this.store.upsertTeamBudget({
      team_id: teamId,
      hard_cap_tokens:
        body.hard_cap_tokens !== undefined
          ? body.hard_cap_tokens
          : (existing?.hard_cap_tokens ?? DEFAULT_TEAM_HARD_CAP_TOKENS),
      soft_cap_tokens:
        body.soft_cap_tokens !== undefined ? body.soft_cap_tokens : (existing?.soft_cap_tokens ?? null),
      unknown_reserve_tokens:
        body.unknown_reserve_tokens !== undefined
          ? (body.unknown_reserve_tokens ?? DEFAULT_UNKNOWN_RESERVE_TOKENS)
          : (existing?.unknown_reserve_tokens ?? DEFAULT_UNKNOWN_RESERVE_TOKENS),
      created_at: existing?.created_at ?? now,
      updated_at: now,
      period: body.period ?? existing?.period ?? "none",
    });
    for (const [memberId, cap] of Object.entries(body.member_caps ?? {})) {
      this.requireMember(teamId, memberId);
      this.store.upsertTeamMemberBudget({
        member_id: memberId,
        team_id: teamId,
        hard_cap_tokens: cap,
        updated_at: now,
      });
    }
    // 预算调整后立即解除因 BUDGET_EXCEEDED 进入退避冷却的 pending 投递，让下一次 tick 马上重判。
    for (const d of this.store.listTeamDeliveries(teamId)) {
      if (d.status === "pending" && d.next_attempt_at !== null && d.last_error_json?.includes("NXC-BUDGET-EXCEEDED")) {
        this.store.updateTeamDelivery(d.id, { next_attempt_at: null, last_error_json: null });
      }
    }
    this.service?.emitEvent(teamId, "team.budget", {
      reason: "updated",
      budget: this.getStatus(teamId),
    });
    return this.getStatus(teamId);
  }

  listReservations(
    teamId: string,
    opts?: { status?: string; limit?: number },
  ): BudgetReservation[] {
    this.requireTeam(teamId);
    const storeOpts: { status?: string; limit?: number } = {};
    if (opts?.status !== undefined) storeOpts.status = opts.status;
    if (opts?.limit !== undefined) storeOpts.limit = opts.limit;
    return this.store.listBudgetReservations(teamId, storeOpts).map(rowToView);
  }

  /** 成员预计预留：带先验的历史估算（B3，小样本打不穿）。 */
  estimateForMember(
    teamId: string,
    member: TeamMemberRow,
  ): { unknown_usage: boolean; avg_tokens: number | null; reserved_tokens: number } {
    const unknownReserve =
      this.store.getTeamBudget(teamId)?.unknown_reserve_tokens ?? DEFAULT_UNKNOWN_RESERVE_TOKENS;
    const row = this.profiles.ensureProfile({
      harness_id: member.harness_id,
      harness_slot: member.harness_slot,
      harness_profile: member.harness_profile,
      provider: null,
      model: member.model,
      effort: member.effort,
    });
    return estimateReserve(this.profiles.computeObservedForRow(row), unknownReserve);
  }

  /**
   * 任务启动前向闸预留。池链是全的：团队挂在使命下时，使命池装不下
   * 就在这里被拦，任务压根不会启动（B3-1 的正修，不是事后对账）。
   */
  reserveForAttempt(input: {
    teamId: string;
    memberId: string;
    taskId: string | null;
    attemptId: string | null;
    estimatedTokens?: number;
  }): ReserveResult {
    const member = this.requireMember(input.teamId, input.memberId);
    let estimate =
      input.estimatedTokens ?? this.estimateForMember(input.teamId, member).reserved_tokens;
    // B12：lead 给任务分了配额，预留估算就不许超过配额——不然
    // 一千万的未知预留会把小预算使命第一轮就拦死。
    const taskCap = input.taskId === null ? null : this.store.getTeamTask(input.taskId)?.budget_tokens ?? null;
    if (taskCap !== null) estimate = Math.min(estimate, taskCap);
    const result = this.gate.admit(member.session_id, {
      entry: "team_task",
      estimatedTokens: estimate,
      teamId: input.teamId,
      memberId: input.memberId,
      taskId: input.taskId,
      attemptId: input.attemptId,
    });
    if (!result.ok) {
      return {
        ok: false,
        message: result.denial.message,
        budget: this.getStatus(input.teamId),
        softLimitCrossed: false,
        denial: result.denial,
      };
    }
    const projection = this.store.getBudgetReservation(result.receipt.id);
    const softLimitCrossed = result.softCrossed.some((n) => n.poolKind === "team");
    // 软上限事件由闸的钩子统一发（五个入口同一处），这里不再重复发。
    return {
      ok: true,
      reservation:
        projection !== undefined
          ? rowToView(projection)
          : {
              id: result.receipt.id,
              team_id: input.teamId,
              member_id: input.memberId,
              task_id: input.taskId,
              attempt_id: input.attemptId,
              turn_id: null,
              reserved_tokens: result.receipt.reserved_tokens,
              settled_tokens: null,
              status: "reserved",
              created_at: result.receipt.created_at,
              updated_at: result.receipt.updated_at,
            },
      budget: this.getStatus(input.teamId),
      softLimitCrossed,
    };
  }

  /** 幂等结算。runtime 已经结算过的收据，这里拿到的是已有结果，不双记。 */
  settleReservation(reservationId: string, settledTokens: number | null): void {
    if (getReceipt(this.store, reservationId) !== undefined) {
      this.gate.settle(reservationId, {
        tokens: settledTokens,
        source: settledTokens !== null ? "provider" : "unknown",
      });
      return;
    }
    const row = this.store.getBudgetReservation(reservationId);
    if (row === undefined || row.status !== "reserved") return;
    this.store.updateBudgetReservation(reservationId, {
      status: "settled",
      settled_tokens:
        settledTokens !== null && Number.isFinite(settledTokens) && settledTokens >= 0
          ? Math.trunc(settledTokens)
          : row.reserved_tokens,
      updated_at: this.now(),
    });
  }

  releaseReservation(reservationId: string): void {
    if (getReceipt(this.store, reservationId) !== undefined) {
      this.gate.release(reservationId);
      return;
    }
    const row = this.store.getBudgetReservation(reservationId);
    if (row === undefined || row.status !== "reserved") return;
    this.store.updateBudgetReservation(reservationId, {
      status: "released",
      settled_tokens: 0,
      updated_at: this.now(),
    });
  }

  /**
   * 兼容旧调用方。消息轮次现在由闸事前预留、runtime 核销（没计量也按
   * 预留额 unknown 结算，B2-3），这里只在收据不存在时才补记，
   * 而且 turn_id 唯一约束保证补不进第二遍。
   */
  recordMessageUsage(teamId: string, memberId: string, turnId: string, tokens: number): void {
    if (receiptByTurn(this.store, turnId) !== undefined) return;
    if (!Number.isFinite(tokens) || tokens <= 0) return;
    const exists = this.store.db
      .prepare("SELECT id FROM budget_reservations WHERE turn_id = ?")
      .get(turnId);
    if (exists !== undefined) return;
    const amount = Math.max(1, Math.trunc(tokens));
    const now = this.now();
    this.store.insertBudgetReservation({
      id: this.newId(),
      team_id: teamId,
      member_id: memberId,
      task_id: null,
      attempt_id: null,
      turn_id: turnId,
      reserved_tokens: amount,
      settled_tokens: amount,
      status: "settled",
      created_at: now,
      updated_at: now,
    });
  }

  /** 启动恢复：闸扫全量收据（B3-6），旧表残留再扫一遍全量。 */
  recoverAll(): void {
    this.gate.recoverAll();
    const rows = this.store.db
      .prepare(
        `SELECT * FROM budget_reservations WHERE status = 'reserved'
         AND id NOT IN (SELECT id FROM usage_receipts)`,
      )
      .all() as unknown as BudgetReservationRow[];
    const terminal = new Set(["succeeded", "failed", "cancelled", "interrupted", "unknown"]);
    for (const row of rows) {
      const attempt = row.attempt_id ? this.store.getTeamAttempt(row.attempt_id) : undefined;
      if (attempt !== undefined && terminal.has(attempt.status)) {
        this.settleReservation(row.id, usageTotalTokens(attempt.usage_json));
      } else {
        this.releaseReservation(row.id);
      }
    }
  }
}
