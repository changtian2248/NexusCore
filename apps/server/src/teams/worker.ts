// 团队 worker（05）：收件箱投递 → 成员轮次 → attempt → 有限次退避重试 / 超时取消 →
// 重启恢复 → 成员答复的自动回复（带防环与配额规则）。
// 规格：docs/TEAM_RUNTIME_SPEC.md §3.3–§3.5。本单不含路由 / WS / 前端接线。
import { randomUUID } from "node:crypto";
import {
  ERROR_CODES,
  NxcError,
  type SessionView,
  type TurnError,
} from "@nexuscore/contracts";
import type {
  Store,
  TeamAttemptRow,
  TeamDeliveryRow,
  TeamMemberRow,
  TeamMessageRow,
  TeamRow,
  TeamTaskRow,
  TurnRow,
} from "../db.js";
import type { DispatchService } from "../dispatch/service.js";
import type { IsolationService } from "../isolation/service.js";
import type { ModelCallContext } from "../budget/gate.js";
import { usageTotalTokens, type BudgetService } from "../budget/service.js";
import { HttpError } from "../errors.js";
import { consumedAttempts, pickNextReadyTask } from "./board.js";
import { readDelivery } from "./mailbox.js";
import {
  deliveryView,
  memberView,
  taskView,
  type TeamService,
  type TeamSessionPort,
} from "./service.js";

/** worker 需要的 runtime 子集：在 TeamSessionPort 上再加 postMessage。 */
export interface TeamWorkerRuntime extends TeamSessionPort {
  postMessage(
    id: string,
    text: string,
    context?: ModelCallContext,
    opts?: { turnId?: string },
  ): Promise<{ turn_id: string; user_item_id: string; session: SessionView }>;
}

export interface TeamWorkerOptions {
  store: Store;
  dataDir: string;
  runtime: TeamWorkerRuntime;
  service: TeamService;
  /** M4：派单服务；缺省时不做自动派单。 */
  dispatch?: DispatchService;
  /** M4：预算服务；缺省时不预留/结算。 */
  budget?: BudgetService;
  /** M4：隔离服务；缺省时不建隔离。 */
  isolation?: IsolationService;
  now?: () => string;
  newId?: () => string;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  noOutputTimeoutMs?: number;
  maxAttemptMs?: number;
  deliveryBatchLimit?: number;
  intervalMs?: number;
}

/** 不可重试的错误码集合；其它（含 EXEC_FAILED / SESSION_BUSY / TEAM_TIMEOUT）一律可重试。 */
const NON_RETRYABLE_CODES = new Set<string>([
  ERROR_CODES.HARNESS_NOT_INSTALLED,
  ERROR_CODES.HARNESS_NOT_LOGGED_IN,
  ERROR_CODES.HARNESS_BLOCKED,
  ERROR_CODES.HARNESS_NOT_SUPPORTED,
  ERROR_CODES.ADAPTER_INCOMPATIBLE,
]);

export function isRetryableError(code: string): boolean {
  return !NON_RETRYABLE_CODES.has(code);
}

function defaultTurnError(): TurnError {
  return {
    code: ERROR_CODES.HARNESS_EXEC_FAILED,
    message: "执行器运行失败",
    hint: "可重试或更换执行器",
  };
}

/** HttpError / NxcError → TurnError；其它异常归一成执行失败。 */
function toTurnError(error: unknown): TurnError {
  if (error instanceof HttpError) {
    return { code: error.code, message: error.message, hint: error.hint };
  }
  if (error instanceof NxcError) {
    return { code: error.code, message: error.message, hint: error.hint };
  }
  return defaultTurnError();
}

/** 从 turn.error_json 解析 TurnError；没有或坏 JSON 用默认执行失败。 */
function parseTurnError(raw: string | null): TurnError {
  if (raw === null) return defaultTurnError();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null) {
      const obj = parsed as { code?: unknown; message?: unknown; hint?: unknown };
      if (typeof obj.code === "string" && typeof obj.message === "string") {
        return {
          code: obj.code,
          message: obj.message,
          hint: typeof obj.hint === "string" ? obj.hint : null,
        };
      }
    }
  } catch {
    // 坏 JSON 降级为默认错误。
  }
  return defaultTurnError();
}

export class TeamWorker {
  private readonly store: Store;
  private readonly dataDir: string;
  private readonly runtime: TeamWorkerRuntime;
  private readonly service: TeamService;
  private readonly dispatchService: DispatchService | null;
  private readonly budgetService: BudgetService | null;
  private readonly isolationService: IsolationService | null;
  private readonly now: () => string;
  private readonly newId: () => string;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly noOutputTimeoutMs: number;
  private readonly maxAttemptMs: number;
  private readonly deliveryBatchLimit: number;
  private readonly intervalMs: number;
  private ticking = false;
  /** 讨论刹车事件去重：同一个用量只喊一次，别每 tick 刷事件流。 */
  private readonly discussionBlockedNoted = new Map<string, number>();

  /** B4-6：worker 的异常要看得见。整层 catch {} 吞掉，用户只看到任务不动。 */
  private noteWorkerError(teamId: string, phase: string, error: unknown, extra: Record<string, unknown> = {}): void {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[team-worker] ${phase} team=${teamId}: ${message}`);
    try {
      this.service.emitEvent(teamId, "worker.error", { phase, message, ...extra });
    } catch {
      // 事件都写不进去时至少日志里有。
    }
  }
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: TeamWorkerOptions) {
    this.store = options.store;
    this.dataDir = options.dataDir;
    this.runtime = options.runtime;
    this.service = options.service;
    this.dispatchService = options.dispatch ?? null;
    this.budgetService = options.budget ?? null;
    this.isolationService = options.isolation ?? null;
    this.now = options.now ?? (() => new Date().toISOString());
    this.newId = options.newId ?? (() => randomUUID());
    this.backoffBaseMs = options.backoffBaseMs ?? 1000;
    this.backoffMaxMs = options.backoffMaxMs ?? 60_000;
    // 默认可覆盖：真实 codex max effort 长推理 / 传输回退静默可达数分钟
    this.noOutputTimeoutMs = options.noOutputTimeoutMs ?? 600_000;
    // 默认可覆盖：真实 codex max effort 长推理 / 传输回退静默可达数分钟
    this.maxAttemptMs = options.maxAttemptMs ?? 3_600_000;
    this.deliveryBatchLimit = options.deliveryBatchLimit ?? 20;
    this.intervalMs = options.intervalMs ?? 250;
  }

  // ───────────────────────── 公共小工具 ─────────────────────────

  /** 轮次最终文本：拼接该轮次的 item.text.delta，最多 20000 字符。 */
  private resultTextOf(turnId: string, sessionId: string): string {
    const parts: string[] = [];
    let after = 0;
    for (;;) {
      const rows = this.store.listEvents(after, 1000, sessionId);
      if (rows.length === 0) break;
      for (const row of rows) {
        after = row.seq;
        if (row.type !== "item.text.delta" || row.turn_id !== turnId) continue;
        try {
          const data = JSON.parse(row.data_json) as { delta?: unknown };
          if (typeof data.delta === "string") parts.push(data.delta);
        } catch {
          // 坏事件不影响取文本。
        }
      }
      if (rows.length < 1000) break;
    }
    return parts.join("").slice(0, 20_000);
  }

  private emitAttemptStatus(
    teamId: string,
    attempt: { id: string; task_id: string; member_id: string },
    status: string,
  ): void {
    this.service.emitEvent(teamId, "attempt.status", {
      attempt_id: attempt.id,
      task_id: attempt.task_id,
      member_id: attempt.member_id,
      status,
    });
  }

  private setMemberStatus(teamId: string, member: TeamMemberRow, next: string): void {
    const now = this.now();
    const from = member.status;
    this.store.updateTeamMember(member.id, { status: next, updated_at: now });
    const latest = this.store.getTeamMember(member.id) ?? member;
    this.service.emitEvent(teamId, "member.status", { member: memberView(latest), from, to: next });
  }

  private failMember(teamId: string, member: TeamMemberRow, error: TurnError): void {
    const now = this.now();
    const from = member.status;
    this.store.updateTeamMember(member.id, {
      status: "failed",
      last_error_json: JSON.stringify(error),
      updated_at: now,
    });
    const latest = this.store.getTeamMember(member.id) ?? member;
    this.service.emitEvent(teamId, "member.status", { member: memberView(latest), from, to: "failed" });
  }

  /**
   * 任务迁移全走 service 的状态机+条件 UPDATE。以前这里查旧快照的
   * status 再无条件写，合并那几秒里取消的任务会被迟到收尾复活。
   */
  private moveTask(
    teamId: string,
    task: TeamTaskRow,
    next: "ready" | "failed" | "review" | "succeeded",
    extra?: { result_summary?: string | null; status_reason?: string | null },
  ): TeamTaskRow | null {
    const now = this.now();
    const moved = this.service.transitionTask(teamId, task.id, next, {
      ended_at: next === "ready" || next === "review" ? null : now,
      ...(extra?.result_summary !== undefined ? { result_summary: extra.result_summary } : {}),
      ...(extra?.status_reason !== undefined ? { status_reason: extra.status_reason } : {}),
    }, { from: ["running"] });
    if (moved !== null && (next === "succeeded" || next === "review")) {
      this.service.notifyTaskDone(teamId, moved);
    }
    return moved;
  }

  /** 失败后任务去向：可重试且真 attempt 没用尽 → ready，否则 failed。 */
  private requeueTask(teamId: string, task: TeamTaskRow | undefined, retryable = true): void {
    if (task === undefined) return;
    const fresh = this.store.getTeamTask(task.id) ?? task;
    if (fresh.status !== "running") return;
    const consumed = consumedAttempts(this.store.listTeamAttempts(fresh.id));
    const next = retryable && consumed < fresh.max_attempts ? "ready" : "failed";
    this.moveTask(teamId, fresh, next, {
      status_reason: next === "failed" ? "尝试用尽或错误不可重试，等裁决" : null,
    });
    this.store.updateTeamTask(fresh.id, { attempt_count: consumed });
  }

  private backoffElapsed(latest: TeamAttemptRow | undefined): boolean {
    if (latest === undefined || latest.ended_at === null) return true;
    const wait = Math.min(
      this.backoffMaxMs,
      this.backoffBaseMs * 2 ** (latest.attempt_no - 1),
    );
    return Date.parse(this.now()) >= Date.parse(latest.ended_at) + wait;
  }

  // ───────────────────────── 启动恢复 ─────────────────────────

  /** 启动恢复（同步；在 runtime.recover() 之后调用）：处理所有团队（含 paused）的残留。 */
  recover(): void {
    for (const team of this.store.listTeams()) {
      const teamId = team.id;
      // B4-1：投递先认领（带计划好的 turn id）再发。崩在「轮次建好、
      // 还没标 delivered」之间时，turn 行就是证据：有 turn = 真投过，
      // 不重复投；没 turn = 没发出去，回 pending。
      for (const d of this.store.listTeamDeliveries(teamId, { status: "claimed" })) {
        const turn = d.delivered_turn_id ? this.store.getTurn(d.delivered_turn_id) : undefined;
        if (turn !== undefined) {
          this.store.transitionTeamDelivery(d.id, ["claimed"], {
            status: "delivered",
            delivered_at: d.claimed_at ?? this.now(),
            acknowledged_at: turn.status === "succeeded" ? (turn.ended_at ?? this.now()) : null,
          });
        } else {
          this.store.transitionTeamDelivery(d.id, ["claimed"], {
            status: "pending",
            claimed_at: null,
            delivered_turn_id: null,
          });
        }
      }
      const active = this.store.listTeamAttemptsByStatus(teamId, ["queued", "starting", "running"]);
      for (const attempt of active) {
        const task = this.store.getTeamTask(attempt.task_id);
        if (attempt.status === "queued" || attempt.turn_id === null) {
          this.store.updateTeamAttempt(attempt.id, { status: "cancelled", ended_at: this.now() });
          this.emitAttemptStatus(teamId, attempt, "cancelled");
          this.requeueTask(teamId, task);
          continue;
        }
        const turn = this.store.getTurn(attempt.turn_id);
        if (turn === undefined) {
          this.store.updateTeamAttempt(attempt.id, { status: "unknown", ended_at: this.now() });
          this.emitAttemptStatus(teamId, attempt, "unknown");
          if (task !== undefined) this.moveTask(teamId, task, "review");
          continue;
        }
        if (turn.status === "succeeded") {
          const text = this.resultTextOf(turn.id, turn.session_id);
          this.store.updateTeamAttempt(attempt.id, {
            status: "succeeded",
            result_text: text,
            usage_json: turn.usage_json,
            ended_at: this.now(),
          });
          this.emitAttemptStatus(teamId, attempt, "succeeded");
          if (task !== undefined) {
            this.moveTask(teamId, task, "succeeded", { result_summary: text.slice(0, 2000) });
          }
          continue;
        }
        if (turn.status === "failed") {
          const error = parseTurnError(turn.error_json);
          this.store.updateTeamAttempt(attempt.id, {
            status: "failed",
            error_json: JSON.stringify(error),
            ended_at: this.now(),
          });
          this.emitAttemptStatus(teamId, attempt, "failed");
          this.requeueTask(teamId, task, isRetryableError(error.code));
          continue;
        }
        if (turn.status === "cancelled") {
          this.store.updateTeamAttempt(attempt.id, { status: "cancelled", ended_at: this.now() });
          this.emitAttemptStatus(teamId, attempt, "cancelled");
          this.requeueTask(teamId, task);
          continue;
        }
        if (turn.status === "interrupted") {
          // B4：崩溃时正在跑的任务不自动重跑。副作用做没做完不知道，
          // 进 review 带上最后事件，用户/lead 看过隔离区再裁决。
          this.store.updateTeamAttempt(attempt.id, {
            status: "unknown",
            error_json: turn.error_json,
            ended_at: this.now(),
          });
          this.emitAttemptStatus(teamId, attempt, "unknown");
          if (task !== undefined) {
            const last = this.store.lastEventForSession(turn.session_id);
            this.moveTask(teamId, task, "review", {
              status_reason:
                `服务崩溃/重启时任务正在跑，结果未知（attempt ${attempt.attempt_no}` +
                `${attempt.isolation_id ? `，隔离区 ${attempt.isolation_id}` : ""}` +
                `${last ? `，最后事件 ${last.type} @ ${last.ts}` : ""}）。确认隔离区 diff 后再裁决重跑。`,
            });
          }
          continue;
        }
        // unknown / 仍 running：结果不可信，任务转人工复核，不自动重试。
        this.store.updateTeamAttempt(attempt.id, { status: "unknown", ended_at: this.now() });
        this.emitAttemptStatus(teamId, attempt, "unknown");
        if (task !== undefined) this.moveTask(teamId, task, "review");
      }

      // 成员：running → active 团队回 idle，paused 团队挂起。
      for (const member of this.store.listTeamMembers(teamId)) {
        if (member.status !== "running") continue;
        if (team.status === "active") this.setMemberStatus(teamId, member, "idle");
        else if (team.status === "paused") this.setMemberStatus(teamId, member, "suspended");
      }

      // 收尾：仍 running 但已无活动尝试的任务。
      const stillActive = new Set(
        this.store
          .listTeamAttemptsByStatus(teamId, ["queued", "starting", "running"])
          .map((a) => a.task_id),
      );
      for (const task of this.store.listTeamTasks(teamId)) {
        if (task.status === "running" && !stillActive.has(task.id)) {
          this.moveTask(teamId, task, "review", {
            status_reason: "重启后任务标着 running 却没有活动 attempt，结果未知，等裁决",
          });
        }
      }
    }
  }

  // ───────────────────────── tick ─────────────────────────

  /** 处理全部 active 团队一轮；正在 tick 时再次调用直接返回。 */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const team of this.store.listTeams()) {
        if (team.status !== "active") continue;
        try {
          await this.processTeam(team);
        } catch (error) {
          this.noteWorkerError(team.id, "processTeam", error);
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  private async processTeam(team: TeamRow): Promise<void> {
    const teamId = team.id;
    // 本 tick 开始前就存在的 pending 投递（避免同 tick 内自动回复立刻被投递造成级联）。
    const pendingSnapshot = new Set(
      this.store.listTeamDeliveries(teamId, { status: "pending" }).map((row) => row.id),
    );
    const skipMembers = new Set<string>();

    // B4 失联检测：会话没了的成员标 unavailable 并喊出来，别让任务
    // 永远等一个不存在的人。lead 是父会话，父会话没了团队也该知道。
    for (const member of this.store.listTeamMembers(teamId)) {
      if (member.removed_at || member.status === "unavailable" || member.status === "stopped") continue;
      if (this.store.getSession(member.session_id) === undefined) {
        this.setMemberStatus(teamId, member, "unavailable");
        this.service.emitEvent(teamId, "member.lost", {
          member_id: member.id,
          reason: "成员会话已不存在",
        });
        if (member.role !== "lead") {
          this.service.notifyLead(
            teamId,
            `成员「${member.name}」的会话不存在了，已标 unavailable。它的任务需要改派或替换成员。`,
            `system:member-lost-${member.id}`,
          );
        }
      }
    }

    // 1. 收尾成员轮次（超时检查 / finalize）。
    for (const member of this.store.listTeamMembers(teamId)) {
      if (member.status !== "running") continue;
      try {
        const turn = this.store.latestTurn(member.session_id);
        if (turn === undefined) {
          this.setMemberStatus(teamId, member, "idle");
          continue;
        }
        if (turn.status === "running") {
          await this.checkTimeout(team, member, turn, skipMembers);
          continue;
        }
        await this.finalizeTurn(team, member, turn);
      } catch (error) {
        this.noteWorkerError(teamId, "finalize", error, { member_id: member.id });
      }
    }

    // 4. 收件箱投递。
    for (const member of this.store.listTeamMembers(teamId)) {
      if (skipMembers.has(member.id)) continue;
      try {
        await this.deliverInbox(team, member, pendingSnapshot);
      } catch (error) {
        this.noteWorkerError(teamId, "deliverInbox", error, { member_id: member.id });
      }
    }

    // 4.5 自动派单：未指派且 auto_dispatch=1 的 ready 任务交给派单服务。
    if (this.dispatchService !== null) {
      for (const task of this.store.listTeamTasks(teamId)) {
        if (task.status !== "ready" || task.assignee_member_id !== null || (task.auto_dispatch ?? 0) !== 1) {
          continue;
        }
        try {
          await this.dispatchService.assignTask(teamId, task.id);
        } catch (error) {
          this.noteWorkerError(teamId, "dispatch", error, { task_id: task.id });
        }
      }
    }

    // 5. 任务启动。
    for (const member of this.store.listTeamMembers(teamId)) {
      if (skipMembers.has(member.id)) continue;
      try {
        await this.startTask(team, member);
      } catch (error) {
        this.noteWorkerError(teamId, "startTask", error, { member_id: member.id });
      }
    }
  }

  private sessionRunning(sessionId: string): boolean {
    try {
      return this.runtime.getSession(sessionId).status === "running";
    } catch {
      return true;
    }
  }

  /** 超时检查：超过最大执行时限或长时间无输出 → 取消轮次、失败 attempt、成员回 idle。 */
  private async checkTimeout(
    team: TeamRow,
    member: TeamMemberRow,
    turn: TurnRow,
    skipMembers: Set<string>,
  ): Promise<void> {
    const now = this.now();
    const nowMs = Date.parse(now);
    const elapsed = nowMs - Date.parse(turn.started_at);
    // B4-2：按本会话查最后事件。以前翻全局最近 50 条，别的会话刷屏
    // 就把本会话的输出挤出去，正常任务被误杀成无输出超时。
    const lastRow = this.store.lastEventForSession(member.session_id);
    const lastTs = lastRow === undefined ? turn.started_at : lastRow.ts;
    const silent = nowMs - Date.parse(lastTs);
    const overMax = elapsed > this.maxAttemptMs;
    const overSilent = silent > this.noOutputTimeoutMs;
    if (!overMax && !overSilent) return;

    try {
      await this.runtime.cancel(member.session_id);
    } catch {
      // 轮次可能已不在运行，忽略。
    }

    const attempt = this.store
      .listTeamAttemptsByStatus(team.id, ["starting", "running"])
      .find((a) => a.turn_id === turn.id);
    if (attempt !== undefined) {
      const error: TurnError = {
        code: ERROR_CODES.TEAM_TIMEOUT,
        message: overMax ? "超过最大执行时限" : "无输出超时",
        hint: "检查成员会话或调大时限",
      };
      this.store.updateTeamAttempt(attempt.id, {
        status: "failed",
        error_json: JSON.stringify(error),
        ended_at: now,
      });
      this.emitAttemptStatus(team.id, attempt, "failed");
      // 超时也是 attempt 终态：按现有 usage 结算（无 usage 保守按预留额）。
      if (attempt.reservation_id) {
        this.budgetService?.settleReservation(
          attempt.reservation_id,
          usageTotalTokens(turn.usage_json),
        );
      }
      this.requeueTask(team.id, this.store.getTeamTask(attempt.task_id), isRetryableError(error.code));
      await this.finalizeIsolation(
        attempt.isolation_id,
        "failed",
        this.store.getTeamTask(attempt.task_id)?.title ?? null,
      );
    }

    this.setMemberStatus(team.id, this.store.getTeamMember(member.id) ?? member, "idle");
    skipMembers.add(member.id);
  }

  /** 隔离收尾：返回是否发生合并冲突；失败不拖垮 worker。 */
  private async finalizeIsolation(
    isolationId: string | null | undefined,
    outcome: "succeeded" | "failed" | "cancelled" | "interrupted" | "unknown",
    taskTitle?: string | null,
  ): Promise<boolean> {
    if (this.isolationService === null || isolationId === null || isolationId === undefined) return false;
    try {
      const res = await this.isolationService.finalize({ isolationId, outcome, taskTitle: taskTitle ?? null });
      return res.isolation.status === "conflict";
    } catch {
      // 隔离收尾失败不阻断任务流转。
      return false;
    }
  }

  /** 轮次终态收尾：任务驱动 → 推进 attempt 与任务；消息驱动 → 自动回复（防环）。 */
  private async finalizeTurn(team: TeamRow, member: TeamMemberRow, turn: TurnRow): Promise<void> {
    const teamId = team.id;
    const attempt = this.store
      .listTeamAttemptsByStatus(teamId, ["starting", "running"])
      .find((a) => a.turn_id === turn.id);

    if (attempt !== undefined) {
      const task = this.store.getTeamTask(attempt.task_id);
      const now = this.now();
      const reservationId = attempt.reservation_id ?? null;
      if (turn.status === "succeeded") {
        const text = this.resultTextOf(turn.id, member.session_id);
        this.store.updateTeamAttempt(attempt.id, {
          status: "succeeded",
          result_text: text,
          usage_json: turn.usage_json,
          ended_at: now,
        });
        this.emitAttemptStatus(teamId, attempt, "succeeded");
        // M4 隔离：合并成功 → succeeded；冲突 → review 等用户处理。
        const conflict = await this.finalizeIsolation(attempt.isolation_id, "succeeded", task?.title ?? null);
        const freshTask = task === undefined ? undefined : this.store.getTeamTask(task.id);
        if (freshTask !== undefined && freshTask.status === "waiting") {
          // B5：成员把问题发出去等回复了。这一轮结束不等于任务完成——
          // 以前这里无条件判成功，讨论根本长不出来。隔离先按检查点
          // 合并（继续干活的隔离语义归 B6，半截记在文档里）。
          if (conflict) {
            this.service.transitionTask(teamId, freshTask.id, "review", {
              status_reason: "等回复期间隔离合并冲突，先处理冲突",
            }, { from: ["waiting"] });
          }
        } else if (freshTask !== undefined) {
          this.moveTask(teamId, freshTask, conflict ? "review" : "succeeded", {
            // 成员结构化提交过的，别拿整轮文本盖掉它。
            ...(freshTask.result_json ? {} : { result_summary: text.slice(0, 2000) }),
            status_reason: conflict ? "隔离合并冲突，等裁决" : null,
          });
        }
      } else if (turn.status === "failed") {
        const error = parseTurnError(turn.error_json);
        this.store.updateTeamAttempt(attempt.id, {
          status: "failed",
          error_json: JSON.stringify(error),
          ended_at: now,
        });
        this.emitAttemptStatus(teamId, attempt, "failed");
        await this.finalizeIsolation(attempt.isolation_id, "failed", task?.title ?? null);
        this.requeueTask(teamId, task, isRetryableError(error.code));
      } else if (turn.status === "cancelled" || turn.status === "interrupted") {
        this.store.updateTeamAttempt(attempt.id, { status: turn.status, ended_at: now });
        this.emitAttemptStatus(teamId, attempt, turn.status);
        await this.finalizeIsolation(
          attempt.isolation_id,
          turn.status === "cancelled" ? "cancelled" : "interrupted",
          task?.title ?? null,
        );
        this.requeueTask(teamId, task);
      } else {
        this.store.updateTeamAttempt(attempt.id, { status: "unknown", ended_at: now });
        this.emitAttemptStatus(teamId, attempt, "unknown");
        await this.finalizeIsolation(attempt.isolation_id, "unknown", task?.title ?? null);
        if (task !== undefined) this.moveTask(teamId, task, "review");
      }
      // 预算结算：每个 attempt 只结算一次（状态已转终态，下轮不再匹配）。
      if (reservationId !== null) {
        this.budgetService?.settleReservation(reservationId, usageTotalTokens(turn.usage_json));
      }
      this.setMemberStatus(teamId, this.store.getTeamMember(member.id) ?? member, "idle");
      return;
    }

    // B5：消息轮次到此为止，worker 不再代发任何东西。
    //
    // 以前这里把成员整轮文本截 20000 字塞回去当「自动回复」，自动回复
    // 永不触发回复、lead 还被排除在外——讨论一跳就熄火（B5-1/2/3）。
    // 现在成员想说什么自己用 nexus_team_send_message 写，选收件人、
    // 决定不回、中途提问、找第三个人都行；lead 和成员完全一样。
    // 没接通工具桥的执行器这轮就只是看完了消息，提示词里明说了降级，
    // 不让模型口头答应。
    const deliveries = this.store
      .listTeamDeliveries(teamId, { recipientMemberId: member.id })
      .filter((d) => d.delivered_turn_id === turn.id && d.status === "delivered");
    for (const d of deliveries) {
      if (turn.status === "succeeded") {
        // 确认：模型真看完这一轮了，游标这才往前走。
        this.store.updateTeamDelivery(d.id, { acknowledged_at: this.now() });
      } else {
        // 轮次失败/被取消：消息可能根本没被看到，回 pending 重投
        // （至少一次 + 投递 id 幂等，S1 §18.3）。讨论轮次预算是刹车，
        // 不会无限重投。
        this.store.transitionTeamDelivery(d.id, ["delivered"], {
          status: "pending",
          claimed_at: null,
          delivered_at: null,
          delivered_turn_id: null,
        });
      }
    }
    // 消息轮次的账由闸事前预留、runtime 核销。这里不再补记。
    this.store.updateTeamMember(member.id, { last_seen_at: this.now() });
    this.setMemberStatus(teamId, this.store.getTeamMember(member.id) ?? member, "idle");
  }

  /** 团队名单（提示词共用）：名字、角色、id，模型发消息不用猜。 */
  private rosterLines(teamId: string, selfId: string): string[] {
    return this.store
      .listTeamMembers(teamId)
      .filter((m) => !m.removed_at)
      .map(
        (m) =>
          `- ${m.name}（${m.role === "lead" ? "lead，就是和用户聊天的那个主会话" : "成员"}，member_id=${m.id}${m.id === selfId ? "，就是你" : ""}，${m.status}）`,
      );
  }

  private toolGuidance(): string {
    return [
      "团队工具（如果你这轮的工具清单里有 nexus_team_*）：消息只有你自己用 nexus_team_send_message 写才算数，",
      "你这一轮的普通回复文本不会被转发给任何人。你可以私信任何成员（包括 lead）、广播、决定不回、",
      "或者中途找第三个人。任务做完了用 nexus_team_submit_result 交结构化结果；缺信息就先发消息问，",
      "再用 nexus_team_wait_for_reply 把任务挂起等回复，别硬编一个答案。",
      "如果清单里没有这些工具，说明你的执行器还没接通 NexusCore 工具桥：明说你这轮调不了团队工具，",
      "不要口头答应已经发了消息或交了任务。",
    ].join("");
  }

  /**
   * 收件箱投递（B4/B5）：数据库为准 → 认领 → 发 → delivered。
   *
   * 文件被改坏甚至被篡改成合 schema 的假消息，模型看到的发送者和
   * 正文都是数据库版本；投影顺手修好。认领带计划好的 turn id，
   * 崩溃窗口靠 turn 行对账，不重复投。讨论轮次预算到点就停在这里
   * 并喊用户，消息留 pending，人工放行后继续——防环和防死两个方向。
   */
  private async deliverInbox(
    team: TeamRow,
    member: TeamMemberRow,
    pendingSnapshot: Set<string>,
  ): Promise<void> {
    const teamId = team.id;
    const fresh = this.store.getTeamMember(member.id) ?? member;
    if (fresh.status !== "idle" || fresh.removed_at) return;
    if (this.sessionRunning(fresh.session_id)) return;

    const pending = this.store
      .listPendingTeamDeliveries(fresh.id)
      .filter((row) => pendingSnapshot.has(row.id))
      .slice(0, this.deliveryBatchLimit);
    if (pending.length === 0) return;

    const liveTeam = this.store.getTeam(teamId) ?? team;
    const used = liveTeam.discussion_turns_used ?? 0;
    const budget = liveTeam.discussion_turn_budget ?? 40;
    if (used >= budget) {
      if (this.discussionBlockedNoted.get(teamId) !== used) {
        this.discussionBlockedNoted.set(teamId, used);
        this.service.emitEvent(teamId, "discussion.blocked", {
          reason: "discussion_turn_budget",
          discussion_turns_used: used,
          discussion_turn_budget: budget,
          pending_deliveries: this.store.listTeamDeliveries(teamId, { status: "pending" }).length,
          hint: "讨论轮次到上限，消息留着没丢。在团队设置里放行或调大 discussion_turn_budget。",
        });
        this.service.emitEvent(teamId, "team.limit", { reason: "discussion_turn_budget" });
      }
      return;
    }

    const collected: Array<{ row: TeamDeliveryRow; message: TeamMessageRow }> = [];
    for (const row of pending) {
      const message = this.store.getTeamMessage(row.message_id);
      if (message === undefined) {
        this.store.transitionTeamDelivery(row.id, ["pending"], {
          status: "quarantined",
          validation_error: "数据库里没有对应的消息行",
        });
        this.service.emitEvent(teamId, "mailbox.quarantined", {
          member_id: fresh.id,
          delivery_id: row.id,
          error: "数据库里没有对应的消息行",
        });
        continue;
      }
      // 核对投影：不一致就据数据库重写，模型永远看数据库版本。
      const onDisk = readDelivery(this.dataDir, teamId, fresh.id, row.file_rel);
      if (
        !onDisk.ok ||
        onDisk.payload.body !== message.body ||
        onDisk.payload.from_member_id !== message.from_member_id ||
        onDisk.payload.message_id !== message.id
      ) {
        this.service.writeMailboxProjection(row, message);
      }
      collected.push({ row, message });
    }
    if (collected.length === 0) return;

    const lines = collected.map(({ row, message }) => {
      const senderKind = message.sender_kind ?? "member";
      const sender = this.store.getTeamMember(message.from_member_id);
      const name =
        senderKind === "system"
          ? "NexusCore 系统"
          : senderKind === "user"
            ? "用户"
            : sender === undefined
              ? message.from_member_id
              : `${sender.name}${sender.role === "lead" ? "（lead）" : ""} member_id=${sender.id}`;
      const kind = message.kind === "broadcast" ? "广播" : "私信";
      return `[#${row.seq} 来自 ${name}（${kind}，message_id=${message.id}）] ${message.body}`;
    });
    const myWaiting = this.store
      .listTeamTasks(teamId)
      .filter((t) => t.assignee_member_id === fresh.id && (t.status === "waiting" || t.status === "ready"));
    const prompt = [
      `你所在团队「${team.name}」有新消息（按时间顺序，共 ${collected.length} 条）。你是 ${fresh.name}${fresh.role === "lead" ? "（lead）" : ""}。`,
      "团队名单：",
      ...this.rosterLines(teamId, fresh.id),
      ...(myWaiting.length > 0
        ? [
            "你手上没做完的任务：",
            ...myWaiting.map(
              (t) => `- 「${t.title}」task_id=${t.id}，${t.status}${t.status_reason ? `，${t.status_reason}` : ""}`,
            ),
          ]
        : []),
      "",
      ...lines,
      "",
      this.toolGuidance(),
      "处理完这些消息：该回的用工具回，该继续任务的继续并提交结果，没事就简短收尾，别为了礼貌再发一轮。",
    ].join("\n");

    // 先认领再发：turn id 现在就定好写进投递行。
    const plannedTurnId = this.newId();
    const claimed: TeamDeliveryRow[] = [];
    for (const { row } of collected) {
      if (
        this.store.transitionTeamDelivery(row.id, ["pending"], {
          status: "claimed",
          claimed_at: this.now(),
          delivered_turn_id: plannedTurnId,
        })
      ) {
        claimed.push(row);
      }
    }
    if (claimed.length === 0) return;
    const unclaim = (): void => {
      for (const row of claimed) {
        this.store.transitionTeamDelivery(row.id, ["claimed"], {
          status: "pending",
          claimed_at: null,
          delivered_turn_id: null,
        });
      }
    };
    this.store.updateTeam(teamId, { discussion_turns_used: used + 1, updated_at: this.now() });

    let posted: { turn_id: string };
    try {
      posted = await this.runtime.postMessage(
        fresh.session_id,
        prompt,
        { entry: "team_message", teamId, memberId: fresh.id },
        { turnId: plannedTurnId },
      );
    } catch (error) {
      unclaim();
      this.store.updateTeam(teamId, {
        discussion_turns_used: Math.max(0, (this.store.getTeam(teamId)?.discussion_turns_used ?? 1) - 1),
        updated_at: this.now(),
      });
      if (error instanceof HttpError && error.code === ERROR_CODES.BUDGET_EXCEEDED) {
        this.service.emitEvent(teamId, "team.budget", {
          reason: "hard_limit",
          member_id: fresh.id,
          entry: "team_message",
          message: error.message,
          denial: error.details["denial"] ?? null,
          ...(this.budgetService !== null ? { budget: this.budgetService.getStatus(teamId) } : {}),
        });
        return;
      }
      if (
        error instanceof HttpError &&
        (error.code === ERROR_CODES.SESSION_BUSY || error.code === ERROR_CODES.SESSION_NOT_FOUND)
      ) {
        return;
      }
      this.failMember(teamId, fresh, toTurnError(error));
      return;
    }

    const liveMember = this.store.getTeamMember(fresh.id);
    if (this.store.getTeam(teamId)?.status !== "active" || liveMember?.status !== "idle") {
      // await 期间被暂停/归档：取消轮次，投递回 pending 待重投。
      try {
        await this.runtime.cancel(fresh.session_id);
      } catch {
        // 忽略。
      }
      unclaim();
      return;
    }

    const now = this.now();
    for (const row of claimed) {
      this.store.transitionTeamDelivery(row.id, ["claimed"], {
        status: "delivered",
        delivered_at: now,
        delivered_turn_id: posted.turn_id,
      });
      const latest = this.store.getTeamDelivery(row.id) ?? row;
      this.service.emitEvent(teamId, "delivery.updated", { delivery: deliveryView(latest) });
    }
    this.store.updateTeamMember(fresh.id, { last_seen_at: now });
    this.setMemberStatus(teamId, this.store.getTeamMember(fresh.id) ?? fresh, "running");
  }

  /** 任务启动：为 idle 且无活动尝试的成员挑一个 ready 任务并发起一轮。 */
  private async startTask(team: TeamRow, member: TeamMemberRow): Promise<void> {
    const teamId = team.id;
    const fresh = this.store.getTeamMember(member.id) ?? member;
    if (fresh.status !== "idle") return;
    if (this.sessionRunning(fresh.session_id)) return;
    const activeAttempts = this.store.listTeamAttemptsByStatus(teamId, ["queued", "starting", "running"]);
    if (activeAttempts.some((a) => a.member_id === fresh.id)) return;

    const task = pickNextReadyTask(this.store.listTeamTasks(teamId).map(taskView), fresh.id);
    if (task === null) return;
    const attempts = this.store.listTeamAttempts(task.id);
    // 暂停打断不吃 attempt：上限按真正吃掉的尝试算。
    if (consumedAttempts(attempts) >= task.max_attempts) return;
    const latest = attempts.length > 0 ? attempts[attempts.length - 1] : undefined;
    if (!this.backoffElapsed(latest)) return;

    const attemptNo = Math.max(0, ...attempts.map((a) => a.attempt_no)) + 1;
    const attemptId = this.newId();
    const now = this.now();
    const taskRow = this.store.getTeamTask(task.id);

    // M4 隔离：先准备隔离工作区（失败不泄漏预算预留），再预留预算。
    let isolationId: string | null = null;
    if (this.isolationService !== null) {
      const prepared = await this.isolationService.prepare({
        teamId,
        taskId: task.id,
        memberId: fresh.id,
        attemptNo,
        sessionId: fresh.session_id,
      });
      if (!prepared.ok) {
        if (prepared.code === "write_locked") {
          // 另一写任务持有写锁：静默等待，下一轮再试。
          return;
        }
        const record = {
          strategy: "balanced",
          decided_at: this.now(),
          member_id: null,
          score: null,
          reason_summary: prepared.message,
          blockers: [{ code: prepared.code, message: prepared.message }],
        };
        const nextJson = JSON.stringify(record);
        if ((taskRow?.dispatch_json ?? null) !== nextJson) {
          this.store.updateTeamTask(task.id, { dispatch_json: nextJson, updated_at: this.now() });
          const blockedTask = this.store.getTeamTask(task.id);
          if (blockedTask !== undefined) {
            this.service.emitEvent(teamId, "dispatch.blocked", {
              task_id: task.id,
              task: taskView(blockedTask),
              strategy: "balanced",
              blockers: record.blockers,
              record,
            });
          }
        }
        // 隔离不可用：任务保持 ready，不启动，也不暂停团队。
        return;
      }
      isolationId = prepared.isolation.id;
    }

    // M4 预算：启动前原子预留；超硬上限则不启动、任务保持 ready、写 blocker 并暂停团队。
    let reservationId: string | null = null;
    if (this.budgetService !== null) {
      const res = this.budgetService.reserveForAttempt({
        teamId,
        memberId: fresh.id,
        taskId: task.id,
        attemptId,
      });
      if (!res.ok) {
        const record = {
          strategy: "balanced",
          decided_at: this.now(),
          member_id: null,
          score: null,
          reason_summary: res.message,
          blockers: [{ code: "budget_exceeded", message: res.message }],
        };
        const nextJson = JSON.stringify(record);
        if ((taskRow?.dispatch_json ?? null) !== nextJson) {
          this.store.updateTeamTask(task.id, { dispatch_json: nextJson, updated_at: this.now() });
          const blockedTask = this.store.getTeamTask(task.id);
          if (blockedTask !== undefined) {
            this.service.emitEvent(teamId, "dispatch.blocked", {
              task_id: task.id,
              task: taskView(blockedTask),
              strategy: "balanced",
              blockers: record.blockers,
              record,
            });
          }
        }
        this.service.emitEvent(teamId, "team.budget", {
          reason: "hard_limit",
          member_id: fresh.id,
          task_id: task.id,
          message: res.message,
          denial: res.denial ?? null,
          budget: res.budget,
        });
        try {
          await this.service.pauseTeam(teamId);
        } catch {
          // 团队可能已非 active。
        }
        // 已建隔离但未启动：还原会话并丢弃隔离。
        await this.finalizeIsolation(isolationId, "cancelled", task.title);
        return;
      }
      reservationId = res.reservation.id;
    }

    this.store.insertTeamAttempt({
      id: attemptId,
      task_id: task.id,
      member_id: fresh.id,
      team_id: teamId,
      attempt_no: attemptNo,
      status: "starting",
      session_id: fresh.session_id,
      turn_id: null,
      error_json: null,
      usage_json: null,
      result_text: null,
      created_at: now,
      started_at: now,
      ended_at: null,
      reservation_id: reservationId,
      isolation_id: isolationId,
    });
    const started = this.store.transitionTeamTask(task.id, ["ready"], {
      status: "running",
      attempt_count: consumedAttempts(attempts) + 1,
      started_at: taskRow?.started_at ?? now,
      status_reason: null,
      updated_at: now,
    });
    if (!started) {
      // 准备隔离/预算期间任务被取消或改走了：收掉 attempt 和预留，别硬跑。
      this.store.updateTeamAttempt(attemptId, { status: "cancelled", ended_at: this.now() });
      if (reservationId !== null) this.budgetService?.releaseReservation(reservationId);
      await this.finalizeIsolation(isolationId, "cancelled", task.title);
      return;
    }
    this.service.emitEvent(teamId, "attempt.created", {
      attempt_id: attemptId,
      task_id: task.id,
      member_id: fresh.id,
      attempt_no: attemptNo,
    });
    const latestTask = this.store.getTeamTask(task.id);
    if (latestTask !== undefined) {
      this.service.emitEvent(teamId, "task.status", {
        task: taskView(latestTask),
        from: "ready",
        to: "running",
      });
    }

    const scope = task.writable_scope;
    const depLines = task.depends_on.flatMap((depId) => {
      const dep = this.store.getTeamTask(depId);
      if (dep === undefined) return [];
      return [
        `- 前置「${dep.title}」已${dep.status}${dep.result_summary ? `，结果：${dep.result_summary.slice(0, 1200)}` : ""}`,
      ];
    });
    const promptLines = [
      `你被指派了团队「${team.name}」的任务（第 ${attemptNo} 次尝试，你是 ${fresh.name}）：`,
      `标题：${task.title}`,
      `描述：${task.description}`,
      `验收标准：${task.acceptance ?? "（未填写）"}`,
      `可写范围：${scope && scope.length > 0 ? scope.join(", ") : "（未限定）"}`,
      `任务 id：${task.id}`,
      "团队名单：",
      ...this.rosterLines(teamId, fresh.id),
      ...(depLines.length > 0 ? ["前置任务的结论（不用蒙着眼接力）：", ...depLines] : []),
      this.toolGuidance(),
    ];
    // 重试/交接：带上一次的成员、状态与结果/错误摘要；首次尝试保持原 prompt。
    if (attempts.length > 0 && latest !== undefined) {
      const prevMemberName = this.store.getTeamMember(latest.member_id)?.name ?? latest.member_id;
      const summary =
        latest.status === "succeeded"
          ? (latest.result_text ?? "").slice(0, 400) || "（无）"
          : parseTurnError(latest.error_json).message.slice(0, 400) || "（无）";
      promptLines.push(
        `上次尝试：成员 ${prevMemberName} / 状态 ${latest.status} / ${latest.status === "succeeded" ? "结果摘要" : "错误"}：${summary}`,
        // B4-4：同成员重试就是同一个原生会话，别谎称独立会话。
        latest.member_id === fresh.id
          ? "说明：上次也是你干的，这是你自己的原生会话续上，你记得上次干到哪。别重做已经完成的部分。"
          : "说明：上次是别的成员，你没有它的原生上下文；请结合上面的摘要、工作区现有产物与任务说明继续，拿不准就发消息问它。",
      );
    }
    promptLines.push(
      "做完用 nexus_team_submit_result 交结果（有工具的话），再简短总结。缺关键信息不要编：发消息问知道的人，然后 nexus_team_wait_for_reply 挂起任务。",
    );
    const prompt = promptLines.join("\n");

    let posted: { turn_id: string };
    try {
      posted = await this.runtime.postMessage(fresh.session_id, prompt, {
        entry: "team_task",
        teamId,
        memberId: fresh.id,
        taskId: task.id,
        attemptId,
        ...(reservationId !== null ? { receiptId: reservationId } : {}),
      });
    } catch (error) {
      const turnError = toTurnError(error);
      this.store.updateTeamAttempt(attemptId, {
        status: "failed",
        error_json: JSON.stringify(turnError),
        ended_at: this.now(),
      });
      this.emitAttemptStatus(teamId, { id: attemptId, task_id: task.id, member_id: fresh.id }, "failed");
      this.requeueTask(teamId, this.store.getTeamTask(task.id), isRetryableError(turnError.code));
      if (!isRetryableError(turnError.code)) {
        this.failMember(teamId, this.store.getTeamMember(fresh.id) ?? fresh, turnError);
      }
      // 轮次未启动：预留释放，不计量；隔离丢弃并还原会话。
      if (reservationId !== null) this.budgetService?.releaseReservation(reservationId);
      await this.finalizeIsolation(isolationId, "cancelled", task.title);
      return;
    }

    // postMessage 返回后复核：await 期间可能被暂停/归档/取消，不能把状态覆盖回 running。
    const liveTeam = this.store.getTeam(teamId);
    const liveAttempt = this.store.getTeamAttempt(attemptId);
    const liveTask = this.store.getTeamTask(task.id);
    const liveMember = this.store.getTeamMember(fresh.id);
    const stillValid =
      liveTeam?.status === "active" &&
      liveAttempt?.status === "starting" &&
      liveTask?.status === "running" &&
      liveMember?.status === "idle";
    if (!stillValid) {
      try {
        await this.runtime.cancel(fresh.session_id);
      } catch {
        // 轮次可能已取消。
      }
      // 状态已失效：预留释放，不计量；隔离丢弃并还原会话。
      if (reservationId !== null) this.budgetService?.releaseReservation(reservationId);
      await this.finalizeIsolation(isolationId, "cancelled", task.title);
      return;
    }

    this.store.updateTeamAttempt(attemptId, { status: "running", turn_id: posted.turn_id });
    this.emitAttemptStatus(teamId, { id: attemptId, task_id: task.id, member_id: fresh.id }, "running");
    this.setMemberStatus(teamId, this.store.getTeamMember(fresh.id) ?? fresh, "running");
  }

  // ───────────────────────── 定时器 ─────────────────────────

  /** 启动定时 tick；返回停止函数。 */
  start(): () => void {
    if (this.timer !== null) return () => this.stop();
    const timer = setInterval(() => {
      void this.tick().catch(() => {
        // 定时 tick 的异常不影响下一轮。
      });
    }, this.intervalMs);
    if (typeof timer.unref === "function") timer.unref();
    this.timer = timer;
    return () => this.stop();
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
