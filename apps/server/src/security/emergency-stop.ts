/**
 * C6 全局紧急停止：只要团队和使命能花钱，用户就得有一键全停。
 *
 * 闸存在 app_kv 里，重启还在，直到用户手动解除——紧急停止如果一
 * 重启就自己解了，那不叫紧急停止，叫建议。状态每次现读库，各
 * worker 自己建一个实例也对得齐，不用全应用传一根线。
 *
 * 闸罩住的地方：
 * - runtime.postMessage 入口：所有模型调用都从这里过（交互、团队
 *   唤醒、使命 lead、记忆自动化、canary），闸关着一轮都建不出来；
 * - 团队/使命/记忆自动化三个 worker 的 tick：停派单、停唤醒、
 *   停后台任务领取，免得状态机在停止期间自己往前走；
 * - 按下那一刻取消全部在跑轮次（进程树清理走各适配器已有的
 *   cancel，POSIX 进程组 / Windows taskkill 都在公共运行时里）。
 *
 * 没罩住的明说：安装任务和备份不是模型调用，不在这道闸里（它们
 * 各自有取消）；已经发到上游的请求取消不保证上游没计费，账本按
 * 实际回来的用量结，状态保留可对账。
 */
import { ERROR_CODES, loc } from "@nexuscore/contracts";
import type { Store } from "../db.js";
import { HttpError } from "../errors.js";
import type { SecurityAudit } from "./audit.js";

export const EMERGENCY_STOP_KV_KEY = "security.emergency_stop";

export interface EmergencyStopState {
  engaged: boolean;
  engaged_at: string | null;
  engaged_by: string | null;
  reason: string | null;
  /** 按下时取消了哪些轮次，对账用。 */
  cancelled_turns: { session_id: string; turn_id: string }[];
  released_at: string | null;
  released_by: string | null;
}

const IDLE: EmergencyStopState = {
  engaged: false, engaged_at: null, engaged_by: null, reason: null,
  cancelled_turns: [], released_at: null, released_by: null,
};

export class EmergencyStop {
  private readonly engageListeners = new Set<(state: EmergencyStopState) => void | Promise<void>>();

  constructor(
    private readonly store: Store,
    private readonly audit?: SecurityAudit,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  /** 订阅紧急停止触发事件（例如手机操控服务收到后立即终止全部操控会话）。 */
  onEngage(listener: (state: EmergencyStopState) => void | Promise<void>): () => void {
    this.engageListeners.add(listener);
    return () => this.engageListeners.delete(listener);
  }

  state(): EmergencyStopState {
    const raw = this.store.getKv(EMERGENCY_STOP_KV_KEY);
    if (raw === undefined) return { ...IDLE };
    try {
      const parsed = JSON.parse(raw) as Partial<EmergencyStopState>;
      return { ...IDLE, ...parsed, engaged: parsed.engaged === true };
    } catch {
      // 闸的记录坏了就当闸关着：安全闸读不出来时往停的方向倒。
      return { ...IDLE, engaged: true, reason: "emergency stop record unreadable" };
    }
  }

  engaged(): boolean {
    return this.state().engaged;
  }

  /** 模型调用入口的判定。闸关着就抛，错误里写清谁在什么时候按的、怎么解除。 */
  assertClear(what: string): void {
    const state = this.state();
    if (!state.engaged) return;
    throw new HttpError(
      ERROR_CODES.RUNTIME_EMERGENCY_STOP,
      loc(
        `紧急停止还关着（${state.engaged_at ?? "时间不明"} 按下${state.reason ? `：${state.reason}` : ""}），${what}没有执行`,
        `The emergency stop is still engaged (pressed ${state.engaged_at ?? "at an unknown time"}${state.reason ? `: ${state.reason}` : ""}), so this didn't run`,
      ),
      loc(
        "确认没事了就在安全页或用 nexuscore security stop release 解除；重启服务不会自己解除",
        "Once you've checked things over, release it on the security page or with nexuscore security stop release. Restarting the service won't release it",
      ),
      { engaged_at: state.engaged_at, engaged_by: state.engaged_by },
    );
  }

  /**
   * 按下：先落闸再取消轮次。顺序反了的话，取消的间隙里 worker
   * 可能又派出一轮。cancelAll 由 runtime 提供，逐轮尽力取消，
   * 某一轮取消失败不挡其余的，失败如实进结果。
   */
  async engage(input: {
    by: string;
    reason?: string | null;
    cancelAll: () => Promise<{ cancelled: { session_id: string; turn_id: string }[]; failed: { session_id: string; error: string }[] }>;
  }): Promise<{ state: EmergencyStopState; cancelled: { session_id: string; turn_id: string }[]; failed: { session_id: string; error: string }[] }> {
    const at = this.now();
    const previous = this.state();
    const state: EmergencyStopState = {
      engaged: true,
      engaged_at: previous.engaged ? previous.engaged_at : at,
      engaged_by: previous.engaged ? previous.engaged_by : input.by,
      reason: input.reason ?? previous.reason,
      cancelled_turns: previous.cancelled_turns,
      released_at: null,
      released_by: null,
    };
    this.store.setKv(EMERGENCY_STOP_KV_KEY, JSON.stringify(state), at);
    const result = await input.cancelAll();
    for (const listener of this.engageListeners) {
      try {
        await listener(state);
      } catch {
        // 单项停止回调异常不阻断紧急停止落账。
      }
    }
    state.cancelled_turns = [...state.cancelled_turns, ...result.cancelled];
    this.store.setKv(EMERGENCY_STOP_KV_KEY, JSON.stringify(state), this.now());
    this.audit?.record({
      actor: input.by, action: "emergency_stop.engage", result: "executed",
      authorization: "owner",
      detail: { reason: input.reason ?? null, cancelled: result.cancelled, failed: result.failed, already_engaged: previous.engaged },
    });
    return { state, cancelled: result.cancelled, failed: result.failed };
  }

  release(by: string): EmergencyStopState {
    const previous = this.state();
    const at = this.now();
    const state: EmergencyStopState = {
      ...previous, engaged: false, released_at: at, released_by: by,
    };
    this.store.setKv(EMERGENCY_STOP_KV_KEY, JSON.stringify(state), at);
    this.audit?.record({
      actor: by, action: "emergency_stop.release", result: "executed", authorization: "owner",
      detail: { was_engaged: previous.engaged, engaged_at: previous.engaged_at, cancelled_turns: previous.cancelled_turns.length },
    });
    return state;
  }

  /**
   * 在跑清单最小版：什么在跑、在烧哪家的钱。轮次从库里读
   * （running/waiting_approval），带会话标题、执行器、模型和归属；
   * 团队/使命的活动计数一并给，用户按下之前看得见代价。
   */
  running(): {
    turns: {
      turn_id: string; session_id: string; session_title: string; session_kind: string;
      harness: string; model: string | null; status: string; started_at: string;
      mission_id: string | null; team_id: string | null; member_name: string | null;
    }[];
    active_teams: number;
    active_missions: number;
    pending_approvals: number;
  } {
    const rows = this.store.db
      .prepare(
        `SELECT t.id AS turn_id, t.session_id, t.status, t.started_at,
                s.title AS session_title, s.kind AS session_kind, s.harness, s.model, s.mission_id,
                m.team_id, m.name AS member_name
           FROM turns t
           JOIN sessions s ON s.id = t.session_id
           LEFT JOIN team_members m ON m.session_id = t.session_id AND m.removed_at IS NULL
          WHERE t.status IN ('running', 'waiting_approval')
          ORDER BY t.started_at ASC`,
      )
      .all() as unknown as Record<string, unknown>[];
    const count = (sql: string): number => {
      try {
        return Number((this.store.db.prepare(sql).get() as { n: number }).n);
      } catch { return 0; }
    };
    return {
      turns: rows.map((row) => ({
        turn_id: String(row["turn_id"]),
        session_id: String(row["session_id"]),
        session_title: String(row["session_title"] ?? ""),
        session_kind: String(row["session_kind"] ?? "user_chat"),
        harness: String(row["harness"]),
        model: (row["model"] as string | null) ?? null,
        status: String(row["status"]),
        started_at: String(row["started_at"]),
        mission_id: (row["mission_id"] as string | null) ?? null,
        team_id: (row["team_id"] as string | null) ?? null,
        member_name: (row["member_name"] as string | null) ?? null,
      })),
      active_teams: count("SELECT COUNT(*) AS n FROM teams WHERE status = 'active'"),
      active_missions: count("SELECT COUNT(*) AS n FROM missions WHERE status IN ('active', 'running')"),
      pending_approvals: count("SELECT COUNT(*) AS n FROM approval_items WHERE status = 'pending'"),
    };
  }
}
