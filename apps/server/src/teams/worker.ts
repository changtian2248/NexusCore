// 团队 worker（05）：收件箱投递 → 成员轮次 → attempt → 有限次退避重试 / 超时取消 →
// 重启恢复 → 成员答复的自动回复（带防环与配额规则）。
// 规格：docs/TEAM_RUNTIME_SPEC.md §3.3–§3.5。本单不含路由 / WS / 前端接线。
import { randomUUID } from "node:crypto";
import {
  backoffMsOf,
  isRetryableCode,
  retryActionOf,
  runRetriesOf,
  type RetryAction,
} from "../adapters/common/errors.js";
import {
  ERROR_CODES,
  NxcError,
  type AcceptanceCheck,
  type SessionView,
  type TeamArtifact,
  type TeamTaskStatus,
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
import { runAcceptanceGate } from "./acceptance.js";
import { buildAndStoreHandoff, latestHandoff, renderHandoff } from "./handoff.js";
import { describeScope } from "../isolation/scope.js";
import { EmergencyStop } from "../security/emergency-stop.js";
import { GlobalPause } from "../desktop/global-pause.js";
import {
  deliveryView,
  memberView,
  taskView,
  type TeamService,
  type TeamSessionPort,
} from "./service.js";

export interface ConcurrencyLimits {
  global: number;
  per_harness: number;
  per_pool_default: number | null;
  per_pool: Record<string, number>;
}

/** B8 全局 / 每 Harness / 每额度池并发上限：十个团队不许在一个 tick 里拉起几十个进程打爆同一个池。 */
export function concurrencyLimits(store: Store): ConcurrencyLimits {
  try {
    const v = JSON.parse(store.getKv("b8.concurrency") ?? "{}") as {
      global?: number;
      per_harness?: number;
      per_pool_default?: number | null;
      per_pool?: Record<string, number>;
    };
    const perPool: Record<string, number> = {};
    if (v.per_pool && typeof v.per_pool === "object" && !Array.isArray(v.per_pool)) {
      for (const [poolId, limit] of Object.entries(v.per_pool)) {
        if (typeof limit === "number" && Number.isFinite(limit) && limit >= 1) {
          perPool[poolId] = Math.trunc(limit);
        }
      }
    }
    const perPoolDefault =
      typeof v.per_pool_default === "number" && Number.isFinite(v.per_pool_default) && v.per_pool_default >= 1
        ? Math.trunc(v.per_pool_default)
        : null;
    return {
      global: Math.max(1, Math.trunc(typeof v.global === "number" && Number.isFinite(v.global) ? v.global : 4)),
      per_harness: Math.max(1, Math.trunc(typeof v.per_harness === "number" && Number.isFinite(v.per_harness) ? v.per_harness : 3)),
      per_pool_default: perPoolDefault,
      per_pool: perPool,
    };
  } catch {
    return { global: 4, per_harness: 3, per_pool_default: null, per_pool: {} };
  }
}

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
  /**
   * 会话绑的实例/供应商设的重试次数（null = 默认两次）。唤醒失败后
   * 现查，设置改了下一轮生效；app 接供应商服务，单测可以直接给。
   */
  runRetries?: (sessionId: string) => number | null;
  /** 可选：解析会话绑定实例所属的额度池 ID，用于每池并发上限。 */
  poolForSession?: (sessionId: string) => string | null;
}

/**
 * A9：重试判据只有一份，在 adapters/common/errors。worker 内部用
 * retryActionOf（retry / wait_reset / stop 三分，限流等窗口和要人
 * 动手不是一回事）；这个布尔版留给只有码、只想知道「瞬时失败吗」
 * 的调用方。
 */
export function isRetryableError(code: string): boolean {
  return isRetryableCode(code);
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
    const d = error.details;
    return {
      code: error.code,
      message: error.message,
      hint: error.hint,
      error_class: typeof d["error_class"] === "string" ? d["error_class"] : null,
      disposition: (typeof d["disposition"] === "string" ? d["disposition"] : null) as TurnError["disposition"],
      retryable: typeof d["retryable"] === "boolean" ? d["retryable"] : null,
      retry_after_ms: typeof d["retry_after_ms"] === "number" ? d["retry_after_ms"] : null,
    };
  }
  return defaultTurnError();
}

/**
 * 从 turn.error_json 解析 TurnError；没有或坏 JSON 用默认执行失败。
 * 分类字段必须原样带出来——以前这里只留 code/message/hint，A9 分好
 * 的类到 worker 手里就没了，重试只能靠码表猜，Retry-After 也白拿。
 */
function parseTurnError(raw: string | null): TurnError {
  if (raw === null) return defaultTurnError();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null) {
      const obj = parsed as Record<string, unknown>;
      if (typeof obj["code"] === "string" && typeof obj["message"] === "string") {
        return {
          code: obj["code"],
          message: obj["message"],
          hint: typeof obj["hint"] === "string" ? obj["hint"] : null,
          error_class: typeof obj["error_class"] === "string" ? obj["error_class"] : null,
          disposition: (typeof obj["disposition"] === "string"
            ? obj["disposition"]
            : null) as TurnError["disposition"],
          retryable: typeof obj["retryable"] === "boolean" ? obj["retryable"] : null,
          retry_after_ms: typeof obj["retry_after_ms"] === "number" ? obj["retry_after_ms"] : null,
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
  private readonly runRetries: (sessionId: string) => number | null;
  private readonly poolForSession: (sessionId: string) => string | null;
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
    // 5s 起步翻倍到 5 分钟封顶。cc-haha 真测里唤醒压根没退避，45 秒
    // 16 轮；任务那条路 1s 起步也偏急——执行器进程起来都要两三秒，
    // 一秒后重试和立刻重试没区别。
    this.backoffBaseMs = options.backoffBaseMs ?? 5000;
    this.backoffMaxMs = options.backoffMaxMs ?? 300_000;
    // 默认可覆盖：真实 codex max effort 长推理 / 传输回退静默可达数分钟
    this.noOutputTimeoutMs = options.noOutputTimeoutMs ?? 600_000;
    // 默认可覆盖：真实 codex max effort 长推理 / 传输回退静默可达数分钟
    this.maxAttemptMs = options.maxAttemptMs ?? 3_600_000;
    this.deliveryBatchLimit = options.deliveryBatchLimit ?? 20;
    this.intervalMs = options.intervalMs ?? 250;
    this.runRetries = options.runRetries ?? (() => null);
    this.poolForSession = options.poolForSession ?? (() => null);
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

  /**
   * 失败后任务去向，按 A9 分类判：
   * - retry / wait_reset 且真 attempt 没用尽 → ready。限流和额度
   *   以前被 retryable=false 直接判任务 failed——额度重置了任务也
   *   回不来，那是断路器的活，不是任务的死刑。
   * - stop（要人动手、我们的 bug、预算硬上限）→ failed 等裁决。
   * attempt 上限照样封顶任务这条路，实例「重试次数」管的是唤醒和
   * 续接降级，两把尺子不互相冒充。
   */
  private requeueTask(
    teamId: string,
    task: TeamTaskRow | undefined,
    action: RetryAction | boolean = true,
  ): void {
    if (task === undefined) return;
    const fresh = this.store.getTeamTask(task.id) ?? task;
    if (fresh.status !== "running") return;
    const retryable = action === true || action === "retry" || action === "wait_reset";
    const consumed = consumedAttempts(this.store.listTeamAttempts(fresh.id));
    const next = retryable && consumed < fresh.max_attempts ? "ready" : "failed";
    this.moveTask(teamId, fresh, next, {
      status_reason:
        next === "failed"
          ? retryable
            ? "尝试用尽，等裁决"
            : "这个错误自动重试没用（要人动手，或是 NexusCore 自己的问题），等裁决"
          : action === "wait_reset"
            ? "限流/额度/断路器冷却中，等窗口到点自动再派"
            : null,
    });
    this.store.updateTeamTask(fresh.id, { attempt_count: consumed });
  }

  private backoffElapsed(latest: TeamAttemptRow | undefined): boolean {
    if (latest === undefined || latest.ended_at === null) return true;
    // 没带错误的取消/中断不是退避的理由；断路器冷却拦下的那次记的
    // 是 cancelled 但带 retry_after，照样等到点，别每 tick 白建 attempt。
    if (latest.error_json === null) return true;
    const error = parseTurnError(latest.error_json);
    // 验收返工不退避：代码坏不是瞬时故障，attempt 上限才是刹车。
    if (error.code === ERROR_CODES.TEAM_ACCEPTANCE_FAILED) return true;
    const wait = backoffMsOf(latest.attempt_no, this.backoffBaseMs, this.backoffMaxMs, error.retry_after_ms);
    return Date.parse(this.now()) >= Date.parse(latest.ended_at) + wait;
  }

  /**
   * 这一轮失败后 runtime 是不是刚放手了旧原生 ID、排好了交接。
   * 是的话下一轮是全新的原生会话带交接跑——重试账该从头算，
   * 不然「续接连败到上限」和「唤醒重试到上限」会在同一轮同时
   * 到点，交接排好了却永远没轮次去投它。
   */
  private degradedToFreshSession(sessionId: string, error: TurnError): boolean {
    if (retryActionOf(error).error_class !== "session_not_found") return false;
    const session = this.store.getSession(sessionId);
    return session !== undefined && session.harness_session_id === null && (session.pending_handoff ?? null) !== null;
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
          if (task !== undefined && ["running", "waiting"].includes(task.status)) {
            // B7：重启前轮次跑完了也不等于验收过了。挂待验收，
            // 第一个 tick 真跑门——恢复路径不许是后门。
            this.store.updateTeamTask(task.id, { gate_pending: 1, updated_at: this.now() });
          }
          continue;
        }
        if (turn.status === "failed") {
          const error = parseTurnError(turn.error_json);
          this.store.updateTeamAttempt(attempt.id, {
            status: "failed",
            error_json: JSON.stringify(error),
            usage_json: turn.usage_json,
            ended_at: this.now(),
          });
          this.emitAttemptStatus(teamId, attempt, "failed");
          this.requeueTask(teamId, task, retryActionOf(error).action);
          continue;
        }
        if (turn.status === "cancelled") {
          this.store.updateTeamAttempt(attempt.id, { status: "cancelled", ended_at: this.now() });
          this.emitAttemptStatus(teamId, attempt, "cancelled");
          this.requeueTask(teamId, task);
          continue;
        }
        if (turn.status === "interrupted" || turn.status === "unknown") {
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

      // 崩在唤醒轮次终态和 worker 收尾之间的投递：delivered 但没
      // 确认，成员又已经回 idle，正常 tick 永远不会再看它一眼——
      // 以前这种消息重启后就无声丢了。按轮次结局补走同一套收口：
      // 成功补确认，失败/取消/中断按分类退避重排或停手喊人。
      const byTurn = new Map<string, TeamDeliveryRow[]>();
      for (const d of this.store.listTeamDeliveries(teamId, { status: "delivered" })) {
        if (d.acknowledged_at || !d.delivered_turn_id) continue;
        byTurn.set(d.delivered_turn_id, [...(byTurn.get(d.delivered_turn_id) ?? []), d]);
      }
      for (const [turnId, deliveries] of byTurn) {
        const turn = this.store.getTurn(turnId);
        const member = this.store.getTeamMember(deliveries[0]!.recipient_member_id);
        if (turn === undefined || member === undefined || turn.status === "running" || turn.status === "waiting_approval") continue;
        if (turn.status === "succeeded") {
          for (const d of deliveries) {
            this.store.updateTeamDelivery(d.id, {
              acknowledged_at: turn.ended_at ?? this.now(),
              wake_attempts: 0,
              next_attempt_at: null,
              last_error_json: null,
            });
          }
        } else {
          this.rescheduleWake(team, member, turn, deliveries);
        }
      }

      // 收尾：仍 running 但已无活动尝试的任务。
      const stillActive = new Set(
        this.store
          .listTeamAttemptsByStatus(teamId, ["queued", "starting", "running"])
          .map((a) => a.task_id),
      );
      for (const task of this.store.listTeamTasks(teamId)) {
        if (task.status === "running" && !stillActive.has(task.id) && task.gate_pending !== 1) {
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
    // C6：紧急停止关着就不派单/不唤醒/不领后台任务，状态机原地等。
    if (new EmergencyStop(this.store).engaged()) return;
    // 可恢复全局暂停：不取消在跑轮次，暂停新派单与唤醒。
    if (new GlobalPause(this.store).paused()) return;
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
    // B15-1/B15-2：使命暂停/停止后已派出的团队任务真停。以前使命
    // 暂停只改数据库，worker 对使命状态一无所知，用户按了暂停还在
    // 烧额度。收尾照做（在跑的那轮由暂停动作按用户选择取消或跑完），
    // 但不投递、不派单、不启动新任务。
    const missionId = this.service.missionIdOfTeam(teamId);
    const mission = missionId ? this.store.getMission(missionId) : undefined;
    const missionHeld = mission !== undefined && ["paused", "archived", "completed", "budget_blocked"].includes(mission.status);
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
        // B67 真测撞出来的：等工具审批不是轮次结束。以前这里直接
        // finalize，attempt 变 unknown、任务进 review，lead 还被
        // 唤醒去查一单根本没结束的活。审批暂停计时，也不算超时。
        if (turn.status === "waiting_approval") continue;
        await this.finalizeTurn(team, member, turn);
      } catch (error) {
        this.noteWorkerError(teamId, "finalize", error, { member_id: member.id });
      }
    }

    // 2. 待验收（等回复后提交的、重启挂下的）。在投递和派新活之前，
    //    下游解锁和返工都靠它。
    await this.processPendingGates(team);

    if (missionHeld) return;
    // 4. 收件箱投递。
    for (const member of this.store.listTeamMembers(teamId)) {
      if (skipMembers.has(member.id)) continue;
      try {
        await this.deliverInbox(team, member, pendingSnapshot);
      } catch (error) {
        this.noteWorkerError(teamId, "deliverInbox", error, { member_id: member.id });
      }
    }

    // 4.4 B8 故障改派：断路/成员坏了的自动任务先改派或回池。
    if (this.dispatchService !== null) {
      try { await this.dispatchService.recoverUnavailable(teamId); }
      catch (error) { this.noteWorkerError(teamId, "recoverUnavailable", error); }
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
    // D11：最后一条是工具调用、结果还没回来，那多半是长构建/长测试在
    // 跑，不是卡死。静默时限放宽到总时限兜底——12 分钟的工具不该被
    // 10 分钟无输出误杀。进程真死了适配器会先报终局，轮不到这里猜。
    const toolInFlight = lastRow?.type === "item.tool_call";
    const overSilent = !toolInFlight && silent > this.noOutputTimeoutMs;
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
      const timedOutTask = this.store.getTeamTask(attempt.task_id);
      const isUnknownOutcome = timedOutTask !== undefined && timedOutTask.task_kind !== "exploration";
      const finalAttemptStatus = isUnknownOutcome ? "unknown" : "failed";
      this.store.updateTeamAttempt(attempt.id, {
        status: finalAttemptStatus,
        error_json: JSON.stringify(error),
        usage_json: turn.usage_json,
        ended_at: now,
      });
      this.emitAttemptStatus(team.id, attempt, finalAttemptStatus);
      // 超时也是 attempt 终态：按现有 usage 结算（无 usage 保守按预留额）。
      if (attempt.reservation_id) {
        this.budgetService?.settleReservation(
          attempt.reservation_id,
          usageTotalTokens(turn.usage_json),
        );
      }
      // D10：超时取消和崩溃同理——工具可能已经写了一半。写任务进
      // review 带隔离区等裁决，不自动重跑；探索任务没副作用，照常重排。
      if (isUnknownOutcome) {
        this.moveTask(team.id, timedOutTask, "review", {
          status_reason: `任务${overMax ? "超过最大执行时限" : "长时间无输出"}被取消，结果未知${attempt.isolation_id ? `（隔离区 ${attempt.isolation_id}）` : ""}。确认隔离区 diff 后再裁决重跑，系统没自动重跑。`,
        });
      } else {
        this.requeueTask(team.id, timedOutTask, retryActionOf(error).action);
      }
      await this.finalizeIsolation(attempt.isolation_id, "keep", timedOutTask?.title ?? null);
    } else {
      // 消息唤醒轮次超时无 attempt：将本轮 delivered 投递退回 pending 并排冷却，避免永久卡死。
      const staleDeliveries = this.store
        .listTeamDeliveries(team.id, { recipientMemberId: member.id })
        .filter((d) => d.delivered_turn_id === turn.id && d.status === "delivered" && !d.acknowledged_at);
      const retryAt = new Date(Date.parse(now) + this.backoffBaseMs).toISOString();
      for (const d of staleDeliveries) {
        this.store.transitionTeamDelivery(d.id, ["delivered"], {
          status: "pending",
          claimed_at: null,
          delivered_at: null,
          delivered_turn_id: null,
          next_attempt_at: retryAt,
          last_error_json: JSON.stringify({
            code: ERROR_CODES.TEAM_TIMEOUT,
            message: overMax ? "消息唤醒超过最大执行时限" : "消息唤醒无输出超时",
            hint: "已退回待投递队列重试",
          }),
        });
      }
      if (staleDeliveries.length > 0) {
        const liveTeam = this.store.getTeam(team.id) ?? team;
        this.store.updateTeam(team.id, {
          discussion_turns_used: Math.max(0, (liveTeam.discussion_turns_used ?? 0) - 1),
          updated_at: now,
        });
      }
    }

    this.setMemberStatus(team.id, this.store.getTeamMember(member.id) ?? member, "idle");
    skipMembers.add(member.id);
  }

  /** 隔离收尾：返回是否发生合并冲突；失败不拖垮 worker。 */
  private async finalizeIsolation(
    isolationId: string | null | undefined,
    outcome: "succeeded" | "failed" | "cancelled" | "interrupted" | "unknown" | "keep",
    taskTitle?: string | null,
  ): Promise<boolean> {
    if (this.isolationService === null || isolationId === null || isolationId === undefined) return false;
    try {
      const res = await this.isolationService.finalize({ isolationId, outcome, taskTitle: taskTitle ?? null });
      return res.isolation.status === "conflict";
    } catch (error) {
      console.error(`[team-worker] isolation finalize ${isolationId}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }


  /**
   * B7 验收门编排：交付到完成之间唯一的一条路。
   *
   * 轮次成功、等回复后提交、重启恢复，全汇到这里。顺序是故意的：
   * 先在隔离区真跑验收（成员的文件还没碰主工作区），过了才谈合并，
   * 合并真进了主工作区（或压根没文件要合）任务才 succeeded 并解锁
   * 下游。auto_merge 关着就停 review 等用户批准，下游不解锁；
   * 验收没过带真输出返工，同一个隔离区继续修；越界和空结果进
   * review 喊 lead，不自动返工也不部分合并。
   */
  private async runGateForTask(
    team: TeamRow,
    taskId: string,
    opts: { attemptId?: string | null; isolationId?: string | null; modelText?: string; memberId?: string | null },
  ): Promise<void> {
    const teamId = team.id;
    const task = this.store.getTeamTask(taskId);
    if (task === undefined || !["running", "waiting", "ready", "review"].includes(task.status)) return;
    const attempts = this.store.listTeamAttempts(taskId);
    const attempt = opts.attemptId
      ? this.store.getTeamAttempt(opts.attemptId)
      : attempts[attempts.length - 1];
    const isolationId = opts.isolationId ?? attempt?.isolation_id
      ?? this.isolationService?.activeIsolation(taskId)?.id ?? null;
    const inspected = this.isolationService?.inspect(isolationId)
      ?? { row: null, cwd: null, changedFiles: [], effectiveScope: null };
    const safeJson = <T>(raw: string | null | undefined, fallback: T): T => {
      if (!raw) return fallback;
      try {
        return JSON.parse(raw) as T;
      } catch {
        return fallback;
      }
    };
    const result = safeJson<Record<string, unknown> | null>(task.result_json, null);
    const checks = safeJson<AcceptanceCheck[]>(task.acceptance_checks_json, []);
    const gate = await runAcceptanceGate({
      store: this.store, teamId, taskId,
      attemptId: attempt?.id ?? null, isolationId,
      cwd: inspected.cwd, checks, taskKind: task.task_kind ?? "work",
      effectiveScope: inspected.effectiveScope, changedFiles: inspected.changedFiles,
      submittedSummary: typeof result?.["summary"] === "string" ? (result["summary"] as string) : null,
      modelText: opts.modelText ?? attempt?.result_text ?? "",
      now: this.now,
    });
    const gateJson = JSON.stringify({
      verdict: gate.verdict, tier: gate.tier, reason: gate.reason,
      changed_files: gate.changed_files, out_of_scope_files: gate.out_of_scope_files,
      checked_at: gate.checked_at, duration_ms: gate.duration_ms,
      runs: gate.runs.map((r) => ({ id: r.id, kind: r.check_kind, label: r.label, status: r.status, exit_code: r.exit_code })),
    });
    this.store.updateTeamTask(taskId, { gate_json: gateJson, gate_pending: 0, updated_at: this.now() });
    if (attempt !== undefined) {
      this.store.updateTeamAttempt(attempt.id, { acceptance_json: gateJson });
    }
    this.service.emitEvent(teamId, gate.verdict === "passed" ? "acceptance.passed" : "acceptance.failed", {
      task_id: taskId, attempt_id: attempt?.id ?? null, verdict: gate.verdict,
      tier: gate.tier, reason: gate.reason, changed_files: gate.changed_files,
      duration_ms: gate.duration_ms,
    });
    const memberId = opts.memberId ?? task.assignee_member_id;
    const finishAttempt = (status: "succeeded" | "failed", error?: TurnError): void => {
      if (attempt === undefined || !(["starting", "running"].includes(attempt.status) || (attempt.status === "succeeded" && status === "failed"))) return;
      this.store.updateTeamAttempt(attempt.id, {
        status, ended_at: this.now(),
        ...(error ? { error_json: JSON.stringify(error) } : {}),
      });
      this.emitAttemptStatus(teamId, attempt, status);
    };
    const move = (to: TeamTaskStatus, reason: string | null): TeamTaskRow | null => {
      const freshTask = this.store.getTeamTask(taskId);
      if (freshTask === undefined) return null;
      return this.service.transitionTask(teamId, taskId, to, {
        ended_at: to === "succeeded" ? this.now() : null,
        status_reason: reason,
        attempt_count: consumedAttempts(this.store.listTeamAttempts(taskId)),
      }, { from: [freshTask.status as TeamTaskStatus] });
    };

    if (gate.verdict === "review") {
      finishAttempt("failed", { code: ERROR_CODES.TEAM_ACCEPTANCE_FAILED, message: gate.reason, hint: "等用户或 lead 裁决" });
      if (isolationId) await this.finalizeIsolation(isolationId, "keep", task.title);
      this.store.updateTeamTask(taskId, { rework_count: (task.rework_count ?? 0) + 1 });
      const envelope = buildAndStoreHandoff({
        store: this.store, teamId, task: this.store.getTeamTask(taskId) ?? task,
        reason: "acceptance_rework", attemptId: attempt?.id ?? null,
        fromMemberId: memberId, gate, modelText: opts.modelText ?? "", now: this.now,
      });
      this.service.emitEvent(teamId, "handoff.created", { task_id: taskId, handoff_id: envelope.id, reason: envelope.reason });
      const moved = move("review", gate.reason);
      if (moved !== null) this.service.notifyTaskDone(teamId, moved);
      return;
    }

    if (gate.verdict === "failed") {
      // 返工账先记（B8 画像消费），attempt 判失败但 usage 留着——
      // 画像均值只算成功样本的话，爱谎报的执行器看起来反而最好。
      finishAttempt("failed", {
        code: ERROR_CODES.TEAM_ACCEPTANCE_FAILED,
        message: gate.reason,
        hint: "看返工提示词里的真输出，修好再交；隔离区还是同一个",
      });
      this.store.updateTeamTask(taskId, { rework_count: (task.rework_count ?? 0) + 1 });
      if (isolationId) await this.finalizeIsolation(isolationId, "keep", task.title);
      const envelope = buildAndStoreHandoff({
        store: this.store, teamId, task: this.store.getTeamTask(taskId) ?? task,
        reason: "acceptance_rework", attemptId: attempt?.id ?? null,
        fromMemberId: memberId, toMemberId: memberId, gate, modelText: opts.modelText ?? "", now: this.now,
      });
      this.service.emitEvent(teamId, "handoff.created", { task_id: taskId, handoff_id: envelope.id, reason: envelope.reason });
      const consumed = consumedAttempts(this.store.listTeamAttempts(taskId));
      const freshTask = this.store.getTeamTask(taskId) ?? task;
      if (consumed < freshTask.max_attempts) {
        // 回 ready 返工。下一轮提示词带真输出；退避不适用——代码坏
        // 不是瞬时故障，等五秒它也不会自己好，attempt 上限才是刹车。
        if (attempt !== undefined) this.store.updateTeamAttempt(attempt.id, { ended_at: attempt.ended_at ?? this.now() });
        move("ready", `验收没过，已打回返工（第 ${(freshTask.rework_count ?? 0)} 次）：${gate.reason}`);
      } else {
        const moved = move("review", `验收没过且尝试用尽，等裁决：${gate.reason}`);
        if (moved !== null) this.service.notifyTaskDone(teamId, moved);
      }
      return;
    }

    // 过了。先处理合并，再谈完成。
    finishAttempt("succeeded");
    let merged = true;
    let awaitingMerge = false;
    let conflict = false;
    let isolationView: { branch: string | null; commit_sha: string | null; merge_commit_sha?: string | null | undefined; mode: string; merge_error: string | null } | null = null;
    if (isolationId && this.isolationService !== null) {
      try {
        const done = await this.isolationService.finalize({
          isolationId, outcome: "succeeded", taskTitle: task.title,
        });
        merged = done.merged;
        awaitingMerge = done.awaitingMerge;
        conflict = done.isolation.status === "conflict";
        isolationView = done.isolation;
      } catch (error) {
        this.noteWorkerError(teamId, "isolation-finalize", error, { task_id: taskId });
        merged = false;
        conflict = true;
      }
    }

    // B6-5：产物程序真回填。成员声明的保留并标来源，程序数出来的
    // 变更文件、分支、commit、验收运行才是账。
    const declared = Array.isArray(result?.["artifacts"]) ? (result["artifacts"] as TeamArtifact[]) : [];
    const artifacts: TeamArtifact[] = [
      ...gate.changed_files.map((rel) => ({ kind: "file", ref: rel, label: "程序核实的变更文件" })),
      ...(isolationView?.branch ? [{ kind: "branch", ref: isolationView.branch }] : []),
      ...(isolationView?.commit_sha ? [{ kind: "commit", ref: isolationView.commit_sha }] : []),
      ...(isolationView?.merge_commit_sha ? [{ kind: "merge_commit", ref: isolationView.merge_commit_sha }] : []),
      ...gate.runs.filter((r) => r.check_kind === "command").map((r) => ({
        kind: "acceptance_run", ref: r.id, label: `${r.label}（${r.status}）`,
      })),
      ...declared.filter((a) => !gate.changed_files.includes(a.ref)),
    ];
    this.store.updateTeamTask(taskId, { artifacts_json: JSON.stringify(artifacts), updated_at: this.now() });

    const envelope = buildAndStoreHandoff({
      store: this.store, teamId, task: this.store.getTeamTask(taskId) ?? task,
      reason: "task_completed", attemptId: attempt?.id ?? null,
      fromMemberId: memberId, gate, modelText: opts.modelText ?? "", now: this.now,
    });
    this.service.emitEvent(teamId, "handoff.created", { task_id: taskId, handoff_id: envelope.id, reason: envelope.reason });

    if (conflict) {
      const moved = move("review", isolationView?.merge_error ?? "隔离合并冲突，等裁决");
      if (moved !== null) this.service.notifyTaskDone(teamId, moved);
      return;
    }
    if (awaitingMerge || !merged) {
      // B7-3：验收过了但没合并，下游不解锁。批准走统一收件箱，
      // diff 在任务页看得到，用户批的是真东西。
      const moved = move("review", `验收过了（${gate.reason}），等你批准合并。变更：${gate.changed_files.join("、") || "无"}。没合并之前下游不会开工。`);
      const pending = this.store.db
        .prepare("SELECT id FROM team_approvals WHERE team_id = ? AND kind = 'merge_isolation' AND status = 'pending' AND payload_json LIKE ?")
        .get(teamId, `%"task_id":"${taskId}"%`);
      if (pending === undefined) {
        this.service.requestApproval(teamId, "merge_isolation", memberId,
          { task_id: taskId, isolation_id: isolationId, changed_files: gate.changed_files, branch: isolationView?.branch ?? null },
          `任务「${task.title}」验收过了：${gate.reason}。要合并 ${gate.changed_files.length} 个文件${isolationView?.branch ? `（分支 ${isolationView.branch}）` : ""}进主工作区：${gate.changed_files.join("、")}。批准前下游任务不会开工。`);
      }
      if (moved !== null) this.service.notifyTaskDone(teamId, moved);
      return;
    }
    const moved = move("succeeded", null);
    if (moved !== null) this.service.notifyTaskDone(teamId, moved);
  }

  /** 等回复后提交、重启恢复挂下的待验收任务。成员还忙着就等它空下来。 */
  private async processPendingGates(team: TeamRow): Promise<void> {
    for (const task of this.store.listTeamTasks(team.id)) {
      if ((task.gate_pending ?? 0) !== 1) continue;
      if (!["running", "waiting", "ready", "review"].includes(task.status)) continue;
      const assignee = task.assignee_member_id ? this.store.getTeamMember(task.assignee_member_id) : undefined;
      if (assignee !== undefined && (assignee.status === "running" || this.sessionRunning(assignee.session_id))) continue;
      const active = this.store.listTeamAttemptsByStatus(team.id, ["starting", "running"])
        .some((a) => a.task_id === task.id);
      if (active) continue;
      try {
        await this.runGateForTask(team, task.id, { memberId: task.assignee_member_id });
      } catch (error) {
        this.noteWorkerError(team.id, "acceptance-gate", error, { task_id: task.id });
      }
    }
  }

  /** 轮次终态收尾：任务驱动 → 推进 attempt 与任务；消息驱动 → 自动回复（防环）。 */
  private async finalizeTurn(team: TeamRow, member: TeamMemberRow, turn: TurnRow): Promise<void> {
    const teamId = team.id;
    try {
      const attempt = this.store
        .listTeamAttemptsByStatus(teamId, ["starting", "running"])
        .find((a) => a.turn_id === turn.id);

      if (attempt !== undefined) {
        const task = this.store.getTeamTask(attempt.task_id);
        const now = this.now();
        const reservationId = attempt.reservation_id ?? null;
        if (turn.status === "succeeded") {
          const text = this.resultTextOf(turn.id, member.session_id);
          this.store.updateTeamAttempt(attempt.id, { result_text: text, usage_json: turn.usage_json });
          const freshTask = task === undefined ? undefined : this.store.getTeamTask(task.id);
          if (freshTask !== undefined && freshTask.status === "waiting" && (freshTask.gate_pending ?? 0) !== 1) {
            // 成员把问题发出去等回复了。这一轮结束不等于任务完成，
            // 隔离区也原样活着（B6 以前这里按检查点合并，成员回来
            // 脚下的地换了）——回复到了它在同一个 worktree 继续。
            this.store.updateTeamAttempt(attempt.id, { status: "succeeded", ended_at: now });
            this.emitAttemptStatus(teamId, attempt, "succeeded");
            await this.finalizeIsolation(attempt.isolation_id, "keep", freshTask.title);
          } else if (freshTask !== undefined) {
            // B7：exit 成功只是轮次结束。验收门真跑检查、核对范围、
            // 处理合并，attempt 和任务的终态都由它定。
            await this.runGateForTask(team, freshTask.id, {
              attemptId: attempt.id, isolationId: attempt.isolation_id ?? null,
              modelText: text, memberId: member.id,
            });
          }
        } else if (turn.status === "failed") {
          const error = parseTurnError(turn.error_json);
          this.store.updateTeamAttempt(attempt.id, {
            status: "failed",
            error_json: JSON.stringify(error),
            // B7-2：失败的 usage 也写进 attempt，画像均值不许只算成功样本。
            usage_json: turn.usage_json,
            ended_at: now,
          });
          this.emitAttemptStatus(teamId, attempt, "failed");
          await this.finalizeIsolation(attempt.isolation_id, "keep", task?.title ?? null);
          if (task !== undefined && this.degradedToFreshSession(member.session_id, error)) {
            // 续接连败到上限，runtime 刚清了旧 ID 排好交接。任务的
            // attempt 上限要是正好也在这轮用尽，交接就永远投不出去；
            // 给全新会话补一次 attempt，历史 attempt 一行不少。
            const consumed = consumedAttempts(this.store.listTeamAttempts(task.id));
            const freshTask = this.store.getTeamTask(task.id) ?? task;
            if (consumed >= freshTask.max_attempts) {
              this.store.updateTeamTask(task.id, { max_attempts: consumed + 1, updated_at: now });
              this.service.emitEvent(teamId, "task.updated", {
                task: taskView(this.store.getTeamTask(task.id) ?? freshTask),
                reason: "native_session_lost_handoff",
                note: "原生会话续不上了，已带结构化交接新建；给全新会话补一次尝试",
              });
            }
          }
          this.requeueTask(teamId, task, retryActionOf(error).action);
        } else if (turn.status === "cancelled") {
          this.store.updateTeamAttempt(attempt.id, { status: "cancelled", usage_json: turn.usage_json, ended_at: now });
          this.emitAttemptStatus(teamId, attempt, "cancelled");
          await this.finalizeIsolation(attempt.isolation_id, "keep", task?.title ?? null);
          this.requeueTask(teamId, task);
        } else if (turn.status === "interrupted") {
          // 与 recover() 保持一致：interrupted 副作用未知，不自动重排，进 review 等裁决。
          this.store.updateTeamAttempt(attempt.id, { status: "unknown", usage_json: turn.usage_json, ended_at: now });
          this.emitAttemptStatus(teamId, attempt, "unknown");
          await this.finalizeIsolation(attempt.isolation_id, "keep", task?.title ?? null);
          if (task !== undefined) this.moveTask(teamId, task, "review", { status_reason: "轮次被中断，副作用未知，确认隔离区后再裁决" });
        } else {
          this.store.updateTeamAttempt(attempt.id, { status: "unknown", usage_json: turn.usage_json, ended_at: now });
          this.emitAttemptStatus(teamId, attempt, "unknown");
          await this.finalizeIsolation(attempt.isolation_id, "keep", task?.title ?? null);
          if (task !== undefined) this.moveTask(teamId, task, "review");
        }
        // 预算结算：每个 attempt 只结算一次（状态已转终态，下轮不再匹配）。
        if (reservationId !== null) {
          this.budgetService?.settleReservation(reservationId, usageTotalTokens(turn.usage_json));
        }
        return;
      }

      // B5：消息轮次到此为止，worker 不再代发任何东西。
      const deliveries = this.store
        .listTeamDeliveries(teamId, { recipientMemberId: member.id })
        .filter((d) => d.delivered_turn_id === turn.id && d.status === "delivered");
      if (turn.status === "succeeded") {
        for (const d of deliveries) {
          // 确认：模型真看完这一轮了，游标这才往前走。重试账清掉，
          // 它记的是「这条还没投出去时摔了几次」，投到了就没意义了。
          this.store.updateTeamDelivery(d.id, {
            acknowledged_at: this.now(),
            wake_attempts: 0,
            next_attempt_at: null,
            last_error_json: null,
          });
        }
      } else if (deliveries.length > 0) {
        this.rescheduleWake(team, member, turn, deliveries);
      }
      // 消息轮次的账由闸事前预留、runtime 核销。这里不再补记。
      this.store.updateTeamMember(member.id, { last_seen_at: this.now() });
    } finally {
      // 兜底把仍处 running 的成员落回 idle，防收尾中途抛错导致成员永久卡死。
      // 停手的那类错误已经把成员标 failed 了，别在这里盖回 idle。
      const current = this.store.getTeamMember(member.id) ?? member;
      if (current.status === "running") this.setMemberStatus(teamId, current, "idle");
    }
  }

  /**
   * 唤醒轮次没跑成之后怎么办（cc-haha 真测的第二个 bug）。
   *
   * 以前这里无条件回 pending，注释还说「讨论轮次预算是刹车」——
   * 结果 45 秒重投 16 轮，讨论预算被失败烧完，消息照样卡着，刹车
   * 刹的是正常讨论不是重试。现在按 A9 分类走：
   *
   * - 取消：不算失败，消息回 pending，恢复时照常投。
   * - retry：记一次失败，指数退避排下一次；超过实例重试次数就停手，
   *   投递标 failed 并喊 lead，消息不丢，修好后 repairInbox 放回。
   * - wait_reset：限流/额度不吃次数，等 Retry-After/退避到点；
   *   断路器开了的话下一轮 postMessage 会给出准确的冷却到点。
   * - stop：要人登录/换 Key、协议 bug、预算硬上限。立刻停手，
   *   成员标 failed 把人喊来，重试一百次也是同一个结果。
   * - 刚降级成全新会话：重试账从头算，交接必须有轮次去投。
   *
   * 失败的唤醒还讨论预算一轮：它没讨论过，预算管的是讨论防环，
   * 重试次数和退避才是这条路的刹车。
   */
  private rescheduleWake(
    team: TeamRow,
    member: TeamMemberRow,
    turn: TurnRow,
    deliveries: TeamDeliveryRow[],
  ): void {
    const teamId = team.id;
    const now = this.now();
    const liveTeam = this.store.getTeam(teamId) ?? team;
    this.store.updateTeam(teamId, {
      discussion_turns_used: Math.max(0, (liveTeam.discussion_turns_used ?? 0) - 1),
      updated_at: now,
    });
    const backToPending = (d: TeamDeliveryRow, patch: Partial<TeamDeliveryRow>): void => {
      this.store.transitionTeamDelivery(d.id, ["delivered"], {
        status: "pending",
        claimed_at: null,
        delivered_at: null,
        delivered_turn_id: null,
        ...patch,
      });
      const latest = this.store.getTeamDelivery(d.id) ?? d;
      this.service.emitEvent(teamId, "delivery.updated", { delivery: deliveryView(latest) });
    };
    if (turn.status === "cancelled") {
      // 取消：消息可能根本没被看到（至少一次 + 投递 id 幂等，
      // S1 §18.3）。不记失败次数——暂停团队不该把重试额度吃掉。
      for (const d of deliveries) backToPending(d, { next_attempt_at: null });
      return;
    }
    if (turn.status !== "failed") {
      // interrupted：崩溃时正跑着，工具动没动过、消息发没发出去都
      // 不知道。任务这条路进 review 不自动重跑，唤醒同理——自动重投
      // 可能把已经发过的消息再发一遍。标 failed 喊 lead，看过再决定
      // 要不要修复收件箱重投；以前它停在 delivered 没确认，谁都看不见。
      const error: TurnError = {
        code: ERROR_CODES.HARNESS_EXEC_FAILED,
        message: "服务崩溃/重启时这一轮正跑着，结果未知",
        hint: "确认成员有没有已经发过消息或交过任务，再修复收件箱重新投",
      };
      for (const d of deliveries) {
        this.store.transitionTeamDelivery(d.id, ["delivered"], {
          status: "failed",
          claimed_at: null,
          delivered_at: null,
          delivered_turn_id: null,
          next_attempt_at: null,
          last_error_json: JSON.stringify(error),
        });
        const latest = this.store.getTeamDelivery(d.id) ?? d;
        this.service.emitEvent(teamId, "delivery.updated", { delivery: deliveryView(latest) });
      }
      this.service.emitEvent(teamId, "delivery.failed", {
        member_id: member.id,
        delivery_ids: deliveries.map((d) => d.id),
        error,
        reason: "唤醒轮次被崩溃打断，结果未知，不自动重投",
      });
      if (member.role !== "lead") {
        this.service.notifyLead(
          teamId,
          `成员「${member.name}」的唤醒轮次被服务崩溃/重启打断，${deliveries.length} 条消息结果未知，系统没自动重投（怕把已经发过的再发一遍）。确认它干到哪之后，修复收件箱就能重新投，或者告诉用户。`,
          `system:delivery-interrupted-${deliveries[0]!.id}`,
        );
      }
      return;
    }

    const error = parseTurnError(turn.error_json);
    const verdict = retryActionOf(error);
    const retries = runRetriesOf(this.runRetries(member.session_id));
    const degraded = this.degradedToFreshSession(member.session_id, error);
    const failedIds: string[] = [];
    let stopReason: string | null = null;

    for (const d of deliveries) {
      const attempts = degraded ? 0 : (d.wake_attempts ?? 0);
      if (verdict.action === "wait_reset" || degraded) {
        const wait = degraded
          ? 0
          : backoffMsOf(attempts + 1, this.backoffBaseMs, this.backoffMaxMs, error.retry_after_ms);
        backToPending(d, {
          wake_attempts: attempts,
          next_attempt_at: wait > 0 ? new Date(Date.parse(now) + wait).toISOString() : null,
          last_error_json: JSON.stringify(error),
        });
        continue;
      }
      if (verdict.action === "retry" && attempts + 1 <= retries) {
        const wait = backoffMsOf(attempts + 1, this.backoffBaseMs, this.backoffMaxMs, error.retry_after_ms);
        backToPending(d, {
          wake_attempts: attempts + 1,
          next_attempt_at: wait > 0 ? new Date(Date.parse(now) + wait).toISOString() : null,
          last_error_json: JSON.stringify(error),
        });
        continue;
      }
      // 停手：次数用尽，或者这类错误重试没用。消息留在投递行里，
      // 状态如实标 failed，不装作马上会投。
      this.store.transitionTeamDelivery(d.id, ["delivered"], {
        status: "failed",
        claimed_at: null,
        delivered_at: null,
        delivered_turn_id: null,
        wake_attempts: verdict.action === "retry" ? attempts + 1 : attempts,
        next_attempt_at: null,
        last_error_json: JSON.stringify(error),
      });
      failedIds.push(d.id);
      stopReason =
        verdict.action === "retry"
          ? `自动重试用尽（首发加 ${retries} 次重试都失败）`
          : verdict.disposition === "our_bug"
            ? "这是 NexusCore 适配器的问题，自动重试没用"
            : "这个错误要人动手，自动重试没用";
    }
    if (failedIds.length === 0) return;

    this.service.emitEvent(teamId, "delivery.failed", {
      member_id: member.id,
      delivery_ids: failedIds,
      error,
      error_class: verdict.error_class,
      disposition: verdict.disposition,
      reason: stopReason,
      hint: "消息没丢。修好原因之后修复收件箱（repairInbox）会把它们放回待投递。",
    });
    for (const id of failedIds) {
      const latest = this.store.getTeamDelivery(id);
      if (latest !== undefined) {
        this.service.emitEvent(teamId, "delivery.updated", { delivery: deliveryView(latest) });
      }
    }
    if (verdict.action === "stop") {
      this.failMember(teamId, this.store.getTeamMember(member.id) ?? member, error);
    }
    if (member.role !== "lead") {
      this.service.notifyLead(
        teamId,
        `成员「${member.name}」有 ${failedIds.length} 条消息唤醒失败，系统已经停手：${stopReason}。` +
          `错误：${error.message}${error.hint ? `。${error.hint}` : ""}` +
          "消息没丢；修好原因后修复它的收件箱就能重新投，或者先告诉用户再决定改派。",
        `system:delivery-failed-${failedIds[0]}`,
      );
    }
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

    const queued = this.store
      .listPendingTeamDeliveries(fresh.id)
      .filter((row) => pendingSnapshot.has(row.id));
    if (queued.length === 0) return;
    // 退避/冷却没到点就不投。队首没到点时后面的也不抢跑：同一个
    // 成员的消息顺序不能因为重试就乱，而且执行器这会儿多半还坏着，
    // 后面的投了也是同样的失败。
    const nowMs = Date.parse(this.now());
    const due = (row: TeamDeliveryRow): boolean =>
      !row.next_attempt_at || Date.parse(row.next_attempt_at) <= nowMs;
    if (!due(queued[0]!)) return;
    const pending = queued.filter(due).slice(0, this.deliveryBatchLimit);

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
        // 设置退避冷却，避免每 tick（250ms）重复撞预算闸并刷爆事件流。
        const cooldownAt = new Date(Date.parse(this.now()) + Math.max(this.backoffBaseMs, 30_000)).toISOString();
        for (const row of claimed) {
          this.store.updateTeamDelivery(row.id, {
            next_attempt_at: cooldownAt,
            last_error_json: JSON.stringify(toTurnError(error)),
          });
        }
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
      if (error instanceof HttpError && error.code === ERROR_CODES.HARNESS_CIRCUIT_OPEN) {
        // 实例在冷却：排到冷却到点再试探，不吃重试次数，更不把成员
        // 标 failed——以前这里会，限流一次成员就死了，还得人去重置。
        const recoverAt =
          typeof error.details["recover_at"] === "string" ? error.details["recover_at"] : null;
        for (const row of claimed) {
          this.store.updateTeamDelivery(row.id, {
            next_attempt_at:
              recoverAt ?? new Date(Date.parse(this.now()) + this.backoffBaseMs).toISOString(),
            last_error_json: JSON.stringify(toTurnError(error)),
          });
        }
        return;
      }
      // 轮次压根没建起来（没登录、漂移、库锁着之类）：成员标 failed
      // 把人喊来，消息留 pending，修好重置成员就能继续投。
      this.failMember(teamId, fresh, toTurnError(error));
      return;
    }

    const liveMember = this.store.getTeamMember(fresh.id);
    if (this.store.getTeam(teamId)?.status !== "active" || liveMember?.status !== "idle") {
      // await 期间被暂停/归档：取消轮次，投递回 pending 待重投，并退回预扣的讨论轮次。
      try {
        await this.runtime.cancel(fresh.session_id);
      } catch {
        // 忽略。
      }
      unclaim();
      this.store.updateTeam(teamId, {
        discussion_turns_used: Math.max(0, (this.store.getTeam(teamId)?.discussion_turns_used ?? 1) - 1),
        updated_at: this.now(),
      });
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
    // B8 全局/每 Harness/每额度池并发上限。数的是全部团队在跑的 attempt。
    {
      const limits = concurrencyLimits(this.store);
      const running = this.store.db.prepare(
        "SELECT team_attempts.id, team_members.harness_id, team_members.session_id FROM team_attempts JOIN team_members ON team_members.id=team_attempts.member_id WHERE team_attempts.status IN ('starting','running')",
      ).all() as unknown as Array<{ harness_id: string; session_id: string }>;
      if (running.length >= limits.global) return;
      if (running.filter((r) => r.harness_id === fresh.harness_id).length >= limits.per_harness) return;
      const myPool = this.poolForSession(fresh.session_id);
      if (myPool !== null) {
        const poolCap = limits.per_pool[myPool] ?? limits.per_pool_default;
        if (poolCap !== null && poolCap !== undefined) {
          const poolRunning = running.filter((r) => this.poolForSession(r.session_id) === myPool).length;
          if (poolRunning >= poolCap) return;
        }
      }
    }

    const task = pickNextReadyTask(this.store.listTeamTasks(teamId).map(taskView), fresh.id);
    if (task === null) return;
    const attempts = this.store.listTeamAttempts(task.id);
    // 暂停打断不吃 attempt：上限按真正吃掉的尝试算。
    if (consumedAttempts(attempts) >= task.max_attempts) return;
    const latest = attempts.length > 0 ? attempts[attempts.length - 1] : undefined;
    if (!this.backoffElapsed(latest)) return;

    if ((this.store.getTeamTask(task.id)?.acceptance_commands_approved ?? 1) !== 1) {
      // 验收命令还没批：任务不启动。让成员先干完再发现命令不许跑，
      // 是拿 token 换一句「等批准」。
      const reason = "验收命令等你在审批收件箱里批准，批了自动开工";
      if (this.store.getTeamTask(task.id)?.status_reason !== reason) {
        this.store.updateTeamTask(task.id, { status_reason: reason, updated_at: this.now() });
      }
      return;
    }
    const attemptNo = Math.max(0, ...attempts.map((a) => a.attempt_no)) + 1;
    const attemptId = this.newId();
    const now = this.now();
    const taskRow = this.store.getTeamTask(task.id);

    // M4 隔离：先准备隔离工作区（失败不泄漏预算预留），再预留预算。
    let isolationId: string | null = null;
    let isolationReused = false;
    let isolationNotes: string[] = [];
    let effectiveScope: string[] | null = task.writable_scope;
    let isolationMode = "none";
    let workspacePath = "";
    if (this.isolationService !== null) {
      const prepared = await this.isolationService.prepare({
        teamId,
        taskId: task.id,
        memberId: fresh.id,
        attemptNo,
        sessionId: fresh.session_id,
        attemptId,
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
      isolationReused = prepared.reused;
      isolationNotes = prepared.notes;
      effectiveScope = prepared.effectiveScope;
      isolationMode = prepared.isolation.mode;
      workspacePath = prepared.workspacePath;
    }
    // 启动前失败时：新建的隔离区丢弃，复用的（里面有半截工作）必须留着。
    const abandonIsolation = async (): Promise<void> => {
      await this.finalizeIsolation(isolationId, isolationReused ? "keep" : "cancelled", task.title);
    };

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
        await abandonIsolation();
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
      await abandonIsolation();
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

    const checks = task.acceptance_checks ?? [];
    const checkLines = checks.map((c) =>
      c.kind === "command"
        ? `- 命令 \`${c.command}\`（程序会在你交活后在隔离区真跑，退出码不是 0 就打回返工，你说过没过不算）`
        : c.kind === "artifact"
          ? `- 产物 ${c.path}（要存在、非空、而且是这次任务真改出来的）`
          : `- 文件 ${c.path} 存在`,
    );
    // B6：下游带前置的完整交接信封，不再只有一句截断摘要。
    const depLines = task.depends_on.flatMap((depId) => {
      const dep = this.store.getTeamTask(depId);
      if (dep === undefined) return [];
      const envelope = latestHandoff(this.store, depId);
      if (envelope !== null) return renderHandoff(envelope, { heading: `前置「${dep.title}」的交接包（产物已经在主工作区，你的隔离区从它之后切的）：` });
      return [`- 前置「${dep.title}」已${dep.status}${dep.result_summary ? `，结果：${dep.result_summary.slice(0, 1200)}` : ""}（老任务没有交接包）`];
    });
    const promptLines = [
      `你被指派了团队「${team.name}」的任务（第 ${attemptNo} 次尝试，你是 ${fresh.name}）：`,
      `标题：${task.title}`,
      `描述：${task.description}`,
      `验收标准（文字）：${task.acceptance ?? "（未填写）"}`,
      ...(checkLines.length > 0
        ? ["程序验收（这才是判卷的）：", ...checkLines, "交活之前自己先跑一遍命令，省一轮返工。"]
        : [`程序验收：这个任务没定义命令检查，走${task.task_kind === "exploration" ? "探索性" : ""}轻门——程序核对变更范围和非空结论。所以结论要写实，别空交。`]),
      `可写范围：${describeScope(effectiveScope)}`,
      ...(workspacePath
        ? [`你的工作目录：${workspacePath}（隔离方式 ${isolationMode}${isolationMode === "worktree" ? "，你的分支，写坏了不影响主工作区" : isolationMode === "snapshot" ? "，固定快照" : ""}）。只在这个目录里干活，别去改主工作区。`]
        : []),
      ...isolationNotes,
      `任务 id：${task.id}`,
      "团队名单：",
      ...this.rosterLines(teamId, fresh.id),
      ...(depLines.length > 0 ? ["", ...depLines] : []),
      this.toolGuidance(),
    ];
    // 返工/重试/换人：交接信封 + 上次验收的真输出。
    if (attempts.length > 0 && latest !== undefined) {
      const prevError = latest.error_json ? (JSON.parse(latest.error_json) as { message?: string }).message : null;
      promptLines.push("", `上次尝试（第 ${latest.attempt_no} 次，${latest.status}）${prevError ? `：${prevError}` : ""}${latest.result_text ? `。上次原文要点：${latest.result_text.slice(0, 1200)}` : ""}`);
      const envelope = latestHandoff(this.store, task.id);
      if (envelope !== null) {
        promptLines.push("", ...renderHandoff(envelope));
      }
      const gateRaw = this.store.getTeamTask(task.id)?.gate_json;
      const runs = this.store.db
        .prepare("SELECT check_kind, label, command, status, exit_code, output_tail FROM task_acceptance_runs WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 12")
        .all(task.id) as unknown as Array<Record<string, unknown>>;
      const lastGate = gateRaw ? (JSON.parse(gateRaw) as { verdict?: string; reason?: string; checked_at?: string }) : null;
      if (lastGate !== null && lastGate.verdict !== "passed") {
        const batch = runs.filter((r) => r["status"] !== "passed").slice(0, 6).reverse();
        promptLines.push(
          "",
          `上次验收没过：${lastGate.reason ?? ""}。真输出在下面，修这些，别重做已经过的部分：`,
          ...batch.flatMap((r) => [
            `- [没过] ${String(r["label"])}${r["command"] ? `（\`${String(r["command"])}\`，退出码 ${String(r["exit_code"] ?? "?")}）` : ""}`,
            "```",
            String(r["output_tail"] ?? "").slice(-4000),
            "```",
          ]),
        );
      }
      const prevMemberName = this.store.getTeamMember(latest.member_id)?.name ?? latest.member_id;
      promptLines.push(
        latest.member_id === fresh.id
          ? "说明：上次也是你干的，这是你自己的原生会话续上，隔离区也是同一个。你记得上次干到哪，别重做已经完成的部分。"
          : `说明：上次是 ${prevMemberName}，你没有它的原生上下文——上面的交接包就是全部家当，隔离区里是它干到一半的状态。拿不准就发消息问它，别装记得。`,
      );
    }
    promptLines.push(
      "做完用 nexus_team_submit_result 交结构化结果（结论、未决问题、给下游的下一步和约束都写），再简短总结。提交不等于完成：程序会真跑验收。缺关键信息不要编：发消息问知道的人，然后 nexus_team_wait_for_reply 挂起任务。",
    );
    // 上一轮的提交已经进交接包了，这一轮从干净的结论开始——
    // 不然返工轮空输出也会被上一轮的摘要救活。
    this.store.updateTeamTask(task.id, { result_json: null, result_summary: null, gate_pending: 0 });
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
      const verdict = retryActionOf(turnError);
      if (verdict.action === "wait_reset") {
        // 断路器冷却中，轮次压根没建：这次不吃 attempt（cancelled
        // 不计入消耗），错误带上冷却剩余时间，退避到点才再派。以前
        // 这里判 attempt failed + 任务 failed + 成员 failed，限流
        // 一次整队陪葬。
        const recoverAt =
          error instanceof HttpError && typeof error.details["recover_at"] === "string"
            ? Date.parse(error.details["recover_at"])
            : null;
        this.store.updateTeamAttempt(attemptId, {
          status: "cancelled",
          error_json: JSON.stringify({
            ...turnError,
            retry_after_ms:
              recoverAt === null ? this.backoffBaseMs : Math.max(0, recoverAt - Date.parse(this.now())),
          }),
          ended_at: this.now(),
        });
        this.emitAttemptStatus(teamId, { id: attemptId, task_id: task.id, member_id: fresh.id }, "cancelled");
        this.requeueTask(teamId, this.store.getTeamTask(task.id), "wait_reset");
        if (reservationId !== null) this.budgetService?.releaseReservation(reservationId);
        await abandonIsolation();
        return;
      }
      this.store.updateTeamAttempt(attemptId, {
        status: "failed",
        error_json: JSON.stringify(turnError),
        ended_at: this.now(),
      });
      this.emitAttemptStatus(teamId, { id: attemptId, task_id: task.id, member_id: fresh.id }, "failed");
      this.requeueTask(teamId, this.store.getTeamTask(task.id), verdict.action);
      if (verdict.action === "stop") {
        this.failMember(teamId, this.store.getTeamMember(fresh.id) ?? fresh, turnError);
      }
      // 轮次未启动：预留释放，不计量；隔离丢弃并还原会话。
      if (reservationId !== null) this.budgetService?.releaseReservation(reservationId);
      await abandonIsolation();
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
      await abandonIsolation();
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
