// M4-BE-04：预算服务（状态计算 / 原子预留 / 结算 / 释放 / 软硬上限 / 消息轮次用量 / 恢复清理）。
// 规格：docs/M4_SPEC.md §5、docs/PRODUCT_DECISIONS.md D-038。
import { randomUUID } from "node:crypto";
import {
  DEFAULT_SOFT_RATIO,
  DEFAULT_TEAM_HARD_CAP_TOKENS,
  DEFAULT_UNKNOWN_RESERVE_TOKENS,
  ERROR_CODES,
  type BudgetReservation,
  type BudgetReservationStatus,
  type PatchTeamBudgetBody,
  type TeamBudgetStatus,
  type TeamMemberBudget,
} from "@nexuscore/contracts";
import type { BudgetReservationRow, Store, TeamMemberRow } from "../db.js";
import { estimateReserve } from "../dispatch/engine.js";
import { HttpError } from "../errors.js";
import type { ProfileService } from "../profiles/service.js";
import type { TeamService } from "../teams/service.js";

export interface BudgetServiceOptions {
  store: Store;
  profiles: ProfileService;
  service?: TeamService;
  now?: () => string;
  newId?: () => string;
}

/** 接线用：只暴露可注入的时钟与 id 生成器。 */
export type BudgetWiringOptions = Omit<BudgetServiceOptions, "store" | "profiles" | "service">;

/** 预留结果：成功带记录，失败带原因（由调用方决定是否暂停团队）。 */
export type ReserveResult =
  | {
      ok: true;
      reservation: BudgetReservation;
      budget: TeamBudgetStatus;
      softLimitCrossed: boolean;
    }
  | { ok: false; message: string; budget: TeamBudgetStatus; softLimitCrossed: boolean };

/** attempt 终态集合：这些状态下的预留由 recoverAll 结算或释放。 */
const TERMINAL_ATTEMPT_STATUSES = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "interrupted",
  "unknown",
]);

/** 解析 usage_json 的 total_tokens；非有限数或负数返回 null（未知用量）。 */
export function usageTotalTokens(raw: string | null): number | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const total = (parsed as { total_tokens?: unknown }).total_tokens;
    if (typeof total === "number" && Number.isFinite(total) && total >= 0) return Math.trunc(total);
  } catch {
    // 坏 JSON 按未知用量处理。
  }
  return null;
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
  private readonly now: () => string;
  private readonly newId: () => string;

  constructor(options: BudgetServiceOptions) {
    this.store = options.store;
    this.profiles = options.profiles;
    this.service = options.service ?? null;
    this.now = options.now ?? (() => new Date().toISOString());
    this.newId = options.newId ?? (() => randomUUID());
  }

  // ───────────────────────── 内部工具 ─────────────────────────

  private requireTeam(teamId: string): void {
    if (this.store.getTeam(teamId) === undefined) {
      throw new HttpError(ERROR_CODES.TEAM_NOT_FOUND, `团队不存在: ${teamId}`);
    }
  }

  private requireMember(teamId: string, memberId: string): TeamMemberRow {
    const member = this.store.getTeamMember(memberId);
    if (member === undefined || member.team_id !== teamId) {
      throw new HttpError(ERROR_CODES.TEAM_MEMBER_NOT_FOUND, `成员不存在: ${memberId}`);
    }
    return member;
  }

  private usageTotal(usageJson: string | null): number | null {
    return usageTotalTokens(usageJson);
  }

  // ───────────────────────── 状态 ─────────────────────────

  getStatus(teamId: string): TeamBudgetStatus {
    this.requireTeam(teamId);
    const row = this.store.getTeamBudget(teamId);
    const hardCap: number | null = row ? row.hard_cap_tokens : DEFAULT_TEAM_HARD_CAP_TOKENS;
    const unknownReserve = row?.unknown_reserve_tokens ?? DEFAULT_UNKNOWN_RESERVE_TOKENS;
    const softCap: number | null = row
      ? (row.soft_cap_tokens ?? (hardCap !== null ? Math.floor(hardCap * DEFAULT_SOFT_RATIO) : null))
      : Math.floor(DEFAULT_TEAM_HARD_CAP_TOKENS * DEFAULT_SOFT_RATIO);
    const used = this.store.sumBudgetReservations(teamId, "settled_tokens");
    const reserved = this.store.sumBudgetReservations(teamId, "reserved_tokens", {
      status: "reserved",
    });
    const available = hardCap === null ? null : Math.max(0, hardCap - used - reserved);
    const total = used + reserved;
    const softLimitReached = softCap !== null && total >= softCap;
    const hardLimitReached = hardCap !== null && total >= hardCap;

    // 成员维度：预算行与实际成员取并集（成员被删也保留历史账）。
    const capByMember = new Map(
      this.store.listTeamMemberBudgets(teamId).map((r) => [r.member_id, r.hard_cap_tokens]),
    );
    const memberIds = new Set<string>(capByMember.keys());
    for (const member of this.store.listTeamMembers(teamId)) memberIds.add(member.id);
    const members: TeamMemberBudget[] = [...memberIds].sort().map((memberId) => ({
      member_id: memberId,
      hard_cap_tokens: capByMember.get(memberId) ?? null,
      used_tokens: this.store.sumBudgetReservations(teamId, "settled_tokens", { memberId }),
      reserved_tokens: this.store.sumBudgetReservations(teamId, "reserved_tokens", {
        memberId,
        status: "reserved",
      }),
    }));

    return {
      team_id: teamId,
      hard_cap_tokens: hardCap,
      soft_cap_tokens: softCap,
      unknown_reserve_tokens: unknownReserve,
      used_tokens: used,
      reserved_tokens: reserved,
      available_tokens: available,
      soft_limit_reached: softLimitReached,
      hard_limit_reached: hardLimitReached,
      members,
      updated_at: row?.updated_at ?? this.now(),
    };
  }

  // ───────────────────────── 修改 ─────────────────────────

  patch(teamId: string, body: PatchTeamBudgetBody): TeamBudgetStatus {
    this.requireTeam(teamId);
    const existing = this.store.getTeamBudget(teamId);
    const now = this.now();
    const hardCap =
      body.hard_cap_tokens !== undefined
        ? body.hard_cap_tokens
        : (existing?.hard_cap_tokens ?? DEFAULT_TEAM_HARD_CAP_TOKENS);
    const softCap =
      body.soft_cap_tokens !== undefined
        ? body.soft_cap_tokens
        : (existing?.soft_cap_tokens ?? null);
    const unknownReserve =
      body.unknown_reserve_tokens !== undefined
        ? body.unknown_reserve_tokens
        : (existing?.unknown_reserve_tokens ?? DEFAULT_UNKNOWN_RESERVE_TOKENS);

    this.store.upsertTeamBudget({
      team_id: teamId,
      hard_cap_tokens: hardCap,
      soft_cap_tokens: softCap,
      unknown_reserve_tokens: unknownReserve,
      created_at: existing?.created_at ?? now,
      updated_at: now,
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

    this.service?.emitEvent(teamId, "team.budget", {
      reason: "updated",
      budget: this.getStatus(teamId),
    });
    return this.getStatus(teamId);
  }

  // ───────────────────────── 查询 ─────────────────────────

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

  // ───────────────────────── 估算与预留 ─────────────────────────

  /** 成员预计预留：有观测按 avg*1.5，否则按 unknown_reserve_tokens 保守预留。 */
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
    const observed = this.profiles.computeObservedForRow(row);
    return estimateReserve(observed, unknownReserve);
  }

  reserveForAttempt(input: {
    teamId: string;
    memberId: string;
    taskId: string | null;
    attemptId: string | null;
    estimatedTokens?: number;
  }): ReserveResult {
    const member = this.requireMember(input.teamId, input.memberId);
    const teamId = input.teamId;

    const result = this.store.transaction<ReserveResult>(() => {
      const before = this.getStatus(teamId);
      const row = this.store.getTeamBudget(teamId);
      const memberBudget = this.store.getTeamMemberBudget(input.memberId);
      const rawEstimate =
        input.estimatedTokens ?? this.estimateForMember(teamId, member).reserved_tokens;
      const estimate = Math.max(1, Math.ceil(Number.isFinite(rawEstimate) ? rawEstimate : 1));

      const hardCap: number | null = row ? row.hard_cap_tokens : DEFAULT_TEAM_HARD_CAP_TOKENS;
      if (hardCap !== null && before.used_tokens + before.reserved_tokens + estimate > hardCap) {
        return {
          ok: false,
          message: `预计预留 ${estimate} 后超过团队硬上限（剩余 ${before.available_tokens ?? 0} token）`,
          budget: before,
          softLimitCrossed: false,
        };
      }

      const memberCap = memberBudget?.hard_cap_tokens ?? null;
      if (memberCap !== null) {
        const memberUsed = this.store.sumBudgetReservations(teamId, "settled_tokens", {
          memberId: input.memberId,
        });
        const memberReserved = this.store.sumBudgetReservations(teamId, "reserved_tokens", {
          memberId: input.memberId,
          status: "reserved",
        });
        if (memberUsed + memberReserved + estimate > memberCap) {
          return {
            ok: false,
            message: `预计预留 ${estimate} 后超过成员 ${member.name} 的硬上限`,
            budget: before,
            softLimitCrossed: false,
          };
        }
      }

      const softCap = before.soft_cap_tokens;
      const totalBefore = before.used_tokens + before.reserved_tokens;
      const softLimitCrossed =
        softCap !== null && totalBefore < softCap && totalBefore + estimate >= softCap;

      const id = this.newId();
      const now = this.now();
      const inserted: BudgetReservationRow = {
        id,
        team_id: teamId,
        member_id: input.memberId,
        task_id: input.taskId,
        attempt_id: input.attemptId,
        turn_id: null,
        reserved_tokens: estimate,
        settled_tokens: null,
        status: "reserved",
        created_at: now,
        updated_at: now,
      };
      this.store.insertBudgetReservation(inserted);
      return {
        ok: true,
        reservation: rowToView(inserted),
        budget: this.getStatus(teamId),
        softLimitCrossed,
      };
    });

    // 事务提交后再发事件；失败路径由 worker 负责硬上限事件与暂停团队。
    if (result.ok && result.softLimitCrossed) {
      this.service?.emitEvent(teamId, "team.budget", {
        reason: "soft_limit",
        budget: result.budget,
      });
    }
    return result;
  }

  // ───────────────────────── 结算 / 释放 ─────────────────────────

  /** attempt 终态结算：有 usage 按实际，无 usage 保守按预留额。幂等（只结算 reserved）。 */
  settleReservation(reservationId: string, settledTokens: number | null): void {
    const row = this.store.getBudgetReservation(reservationId);
    if (row === undefined || row.status !== "reserved") return;
    const tokens =
      settledTokens !== null && Number.isFinite(settledTokens) && settledTokens >= 0
        ? Math.trunc(settledTokens)
        : row.reserved_tokens;
    this.store.updateBudgetReservation(reservationId, {
      status: "settled",
      settled_tokens: tokens,
      updated_at: this.now(),
    });
  }

  /** 轮次未启动即取消/失败：释放预留，不计入已用。 */
  releaseReservation(reservationId: string): void {
    const row = this.store.getBudgetReservation(reservationId);
    if (row === undefined || row.status !== "reserved") return;
    this.store.updateBudgetReservation(reservationId, {
      status: "released",
      settled_tokens: 0,
      updated_at: this.now(),
    });
  }

  /** 消息驱动轮次：直接按 usage 记一条 settled（按 turn_id 幂等）。 */
  recordMessageUsage(teamId: string, memberId: string, turnId: string, tokens: number): void {
    if (!Number.isFinite(tokens) || tokens <= 0) return;
    const exists = this.store
      .listBudgetReservations(teamId, { limit: 500 })
      .some((row) => row.turn_id === turnId);
    if (exists) return;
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

  // ───────────────────────── 启动恢复 ─────────────────────────

  /** 残留 reserved 清理：attempt 已终态 → 结算；否则 → 释放（避免重启后预留泄漏）。 */
  recoverAll(): void {
    for (const team of this.store.listTeams()) {
      const rows = this.store.listBudgetReservations(team.id, { status: "reserved", limit: 500 });
      for (const row of rows) {
        const attempt = row.attempt_id ? this.store.getTeamAttempt(row.attempt_id) : undefined;
        if (attempt !== undefined && TERMINAL_ATTEMPT_STATUSES.has(attempt.status)) {
          this.settleReservation(row.id, this.usageTotal(attempt.usage_json));
        } else {
          this.releaseReservation(row.id);
        }
      }
    }
  }
}
