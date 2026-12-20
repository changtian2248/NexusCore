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
import { canRetry, computeUnblocked, pickNextReadyTask } from "./board.js";
import { quarantineDelivery, readDelivery, type MailboxFile } from "./mailbox.js";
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

type TaskPatch = Partial<Omit<TeamTaskRow, "id" | "team_id" | "created_at">>;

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

  /** running 任务落到终态/回退态，并发 task.status 事件。 */
  private moveTask(
    teamId: string,
    task: TeamTaskRow,
    next: "ready" | "failed" | "review" | "succeeded",
    extra?: { result_summary?: string | null },
  ): void {
    if (task.status !== "running") return;
    const now = this.now();
    const patch: TaskPatch = {
      status: next,
      updated_at: now,
      ended_at: next === "ready" || next === "review" ? null : now,
    };
    if (extra?.result_summary !== undefined) patch.result_summary = extra.result_summary;
    this.store.updateTeamTask(task.id, patch);
    const latest = this.store.getTeamTask(task.id) ?? task;
    this.service.emitEvent(teamId, "task.status", {
      task: taskView(latest),
      from: "running",
      to: next,
    });
    // 任务成功 → 解锁依赖它的 blocked 任务（finalizeTurn 与 recover 共用本路径）。
    if (next === "succeeded") this.unblockDependents(teamId);
  }

  /**
   * 依赖任务变为 succeeded 后，把依赖它的 blocked 任务重算为 ready（其他状态不动），
   * 并逐个发 task.status（from: blocked → to: ready）。规格：docs/TEAM_RUNTIME_SPEC.md。
   */
  private unblockDependents(teamId: string): void {
    const tasks = this.store.listTeamTasks(teamId).map(taskView);
    const ids = computeUnblocked(tasks);
    for (const id of ids) {
      const row = this.store.getTeamTask(id);
      if (row === undefined || row.status !== "blocked") continue;
      const now = this.now();
      this.store.updateTeamTask(id, { status: "ready", updated_at: now });
      const latest = this.store.getTeamTask(id) ?? row;
      this.service.emitEvent(teamId, "task.status", {
        task: taskView(latest),
        from: "blocked",
        to: "ready",
      });
    }
  }

  /** 失败/中断后任务去向：可重试且未用尽 → ready，否则 failed。 */
  private requeueTask(teamId: string, task: TeamTaskRow | undefined, retryable = true): void {
    if (task === undefined || task.status !== "running") return;
    const next = retryable && canRetry(task) ? "ready" : "failed";
    this.moveTask(teamId, task, next);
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
        if (turn.status === "interrupted" || turn.status === "cancelled") {
          const patch: { status: string; ended_at: string; error_json?: string | null } = {
            status: turn.status,
            ended_at: this.now(),
          };
          if (turn.status === "interrupted") patch.error_json = turn.error_json;
          this.store.updateTeamAttempt(attempt.id, patch);
          this.emitAttemptStatus(teamId, attempt, turn.status);
          this.requeueTask(teamId, task);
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
          this.requeueTask(teamId, task);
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
        } catch {
          // 单个团队出错不拖垮整个 tick。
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
      } catch {
        // 单个成员出错继续处理下一个。
      }
    }

    // 4. 收件箱投递。
    for (const member of this.store.listTeamMembers(teamId)) {
      if (skipMembers.has(member.id)) continue;
      try {
        await this.deliverInbox(team, member, pendingSnapshot);
      } catch {
        // 单个成员出错继续。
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
        } catch {
          // 单个任务派单失败不影响团队，下 tick 重试。
        }
      }
    }

    // 5. 任务启动。
    for (const member of this.store.listTeamMembers(teamId)) {
      if (skipMembers.has(member.id)) continue;
      try {
        await this.startTask(team, member);
      } catch {
        // 单个成员出错继续。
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
    const head = this.store.headSeq();
    const rows = this.store.listEvents(Math.max(0, head - 50), 50, member.session_id);
    const lastRow = rows.length > 0 ? rows[rows.length - 1] : undefined;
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
        if (task !== undefined) {
          this.moveTask(teamId, task, conflict ? "review" : "succeeded", {
            result_summary: text.slice(0, 2000),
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

    // 消息驱动：只对非 lead 成员、且触发消息里存在非自动回复的消息时才自动回复。
    const deliveries = this.store
      .listTeamDeliveries(teamId, { recipientMemberId: member.id })
      .filter((d) => d.delivered_turn_id === turn.id);
    if (deliveries.length > 0 && turn.status === "succeeded" && member.role !== "lead") {
      const messages = deliveries
        .map((d) => this.store.getTeamMessage(d.message_id))
        .filter((m): m is TeamMessageRow => m !== undefined);
      const hasHumanTrigger = messages.some((m) => m.auto_reply === 0);
      if (hasHumanTrigger) {
        const senders = [...new Set(messages.map((m) => m.from_member_id))];
        const target = senders.length === 1 ? (senders[0] as string) : team.lead_member_id;
        if (target !== null && target !== member.id) {
          const body = this.resultTextOf(turn.id, member.session_id).trim().slice(0, 20_000);
          if (body !== "") {
            const last = messages[messages.length - 1] as TeamMessageRow;
            try {
              this.service.sendAutoReply(teamId, {
                from_member_id: member.id,
                to_member_id: target,
                body,
                in_reply_to_message_id: last.id,
              });
            } catch (error) {
              if (
                error instanceof HttpError &&
                error.code === ERROR_CODES.TEAM_LIMIT_EXCEEDED
              ) {
                this.service.emitEvent(teamId, "team.limit", {
                  reason: "max_messages",
                  member_id: member.id,
                });
              }
              // 其它错误（团队状态等）忽略。
            }
          }
        }
      }
    }
    // 消息轮次的账由闸事前预留、runtime 核销（没计量也按预留额 unknown，
    // B2-3）。这里不再补记——补记正是旧世界一轮两笔的来源。
    this.setMemberStatus(teamId, this.store.getTeamMember(member.id) ?? member, "idle");
  }

  /** 收件箱投递：校验文件 → 拼提示词 → postMessage → 标记 delivered / running。 */
  private async deliverInbox(
    team: TeamRow,
    member: TeamMemberRow,
    pendingSnapshot: Set<string>,
  ): Promise<void> {
    const teamId = team.id;
    const fresh = this.store.getTeamMember(member.id) ?? member;
    if (fresh.status !== "idle") return;
    if (this.sessionRunning(fresh.session_id)) return;

    const pending = this.store
      .listPendingTeamDeliveries(fresh.id)
      .filter((row) => pendingSnapshot.has(row.id))
      .slice(0, this.deliveryBatchLimit);
    if (pending.length === 0) return;

    const collected: Array<{ row: TeamDeliveryRow; payload: MailboxFile }> = [];
    for (const row of pending) {
      const res = readDelivery(this.dataDir, teamId, fresh.id, row.file_rel);
      if (!res.ok) {
        quarantineDelivery(this.dataDir, teamId, fresh.id, row.file_rel);
        this.store.updateTeamDelivery(row.id, { status: "quarantined", validation_error: res.error });
        const latest = this.store.getTeamDelivery(row.id) ?? row;
        this.service.emitEvent(teamId, "delivery.updated", { delivery: deliveryView(latest) });
        this.service.emitEvent(teamId, "mailbox.quarantined", {
          member_id: fresh.id,
          delivery_id: row.id,
          error: res.error,
        });
        continue;
      }
      collected.push({ row, payload: res.payload });
    }
    if (collected.length === 0) return;

    const lines = collected.map(({ payload }) => {
      const sender = this.store.getTeamMember(payload.from_member_id);
      const name = sender === undefined ? payload.from_member_id : sender.name;
      const kind = payload.kind === "broadcast" ? "广播" : "私信";
      return `[#${payload.seq} 来自 ${name}（${kind}）] ${payload.body}`;
    });
    const prompt = [
      `你所在团队「${team.name}」收到新消息（按时间顺序，共 ${collected.length} 条）：`,
      ...lines,
      "请基于以上消息处理；如需回应，请直接给出回复内容。",
    ].join("\n");

    let posted: { turn_id: string };
    try {
      // B3：团队消息也过闸。剩余额度 1 时广播不再全员开跑。
      posted = await this.runtime.postMessage(fresh.session_id, prompt, {
        entry: "team_message",
        teamId,
        memberId: fresh.id,
      });
    } catch (error) {
      if (error instanceof HttpError && error.code === ERROR_CODES.BUDGET_EXCEEDED) {
        // 投递保持 pending 并把阻塞原因发出来；预算追加或窗口重置后
        // 下一轮 tick 自然继续，不丢消息也不硬跑。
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
        // 保持 pending，下一轮再试。
        return;
      }
      this.failMember(teamId, fresh, toTurnError(error));
      return;
    }

    // postMessage 返回后复核：await 期间可能被暂停/归档，deliveries 保持 pending 待重投。
    const liveTeam = this.store.getTeam(teamId);
    const liveMember = this.store.getTeamMember(fresh.id);
    if (liveTeam?.status !== "active" || liveMember?.status !== "idle") {
      try {
        await this.runtime.cancel(fresh.session_id);
      } catch {
        // 忽略。
      }
      return;
    }

    const now = this.now();
    for (const item of collected) {
      this.store.updateTeamDelivery(item.row.id, {
        status: "delivered",
        delivered_at: now,
        delivered_turn_id: posted.turn_id,
      });
      const latest = this.store.getTeamDelivery(item.row.id) ?? item.row;
      this.service.emitEvent(teamId, "delivery.updated", { delivery: deliveryView(latest) });
    }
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
    if (!canRetry(task)) return;

    const attempts = this.store.listTeamAttempts(task.id);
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
    this.store.updateTeamTask(task.id, {
      status: "running",
      attempt_count: attemptNo,
      started_at: taskRow?.started_at ?? now,
      updated_at: now,
    });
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
    const promptLines = [
      `你被指派了团队「${team.name}」的任务（第 ${attemptNo}/${task.max_attempts} 次尝试）：`,
      `标题：${task.title}`,
      `描述：${task.description}`,
      `验收标准：${task.acceptance ?? "（未填写）"}`,
      `可写范围：${scope && scope.length > 0 ? scope.join(", ") : "（未限定）"}`,
      `任务 id：${task.id}`,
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
        "说明：这是新的独立会话，不共享上次的原生上下文；请结合工作区现有产物与任务说明继续。",
      );
    }
    promptLines.push("完成后请给出清晰的最终总结。");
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
