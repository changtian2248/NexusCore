// CT1 使命 worker（CT1-BE-02b）：持久调度（到期 schedule → trigger）→ 触发处理（租约 / 单主控周期）→
// 占位周期执行（CT1 不调用模型、不创建任务）→ 启动恢复。
// 规格：docs/CT1_SPEC.md §4.1–§4.5；本单不改 service.ts（复用其公开方法与导出的视图函数）。
import { randomUUID } from "node:crypto";
import { missionContractSchema } from "@nexuscore/contracts";
import type {
  MissionCycleRow,
  MissionRow,
  Store,
  TriggerEventRow,
} from "../db.js";
import { cycleView, triggerView, type MissionService } from "./service.js";
import { EmergencyStop } from "../security/emergency-stop.js";
import { GlobalPause } from "../desktop/global-pause.js";
import { approvedIncreaseTokens, ensureMissionPeriod, ensureMissionPool, usageInScope } from "../budget/ledger.js";

/** MissionWorker 构造参数。 */
export interface MissionWorkerOptions {
  store: Store;
  service: MissionService;
  /** 可控时钟（测试注入；worker 自身所有时间判断都用它）。 */
  now?: () => string;
  newId?: () => string;
  /** tick 间隔（毫秒），默认 250。 */
  intervalMs?: number;
  /** 周期租约时长（毫秒），默认 300000。 */
  leaseMs?: number;
  /** 租约持有者，默认 `pid:<pid>:<uuid>`。 */
  leaseOwner?: string;
  /** agent_decides 模式下的占位间隔（秒），默认 3600。 */
  defaultAgentDecidesIntervalSeconds?: number;
  /** CT4-BE-06：真实周期执行器；未注入时走 CT1 占位周期（兼容回退）。 */
  cycleExecutor?: {
    run(mission: MissionRow, cycle: MissionCycleRow, trigger: TriggerEventRow): Promise<void>;
  };
}

/** 使命处于这些状态时不唤醒（保持到期，等恢复后补偿）。 */
const NOT_WAKEABLE_STATES: readonly string[] = [
  "paused",
  "waiting_approval",
  "budget_blocked",
  "recovering",
  "draft",
];
/** 使命处于这些状态时不处理 pending trigger（保持 pending）。 */
const TRIGGER_HOLD_STATES: readonly string[] = [
  "paused",
  "draft",
  "waiting_approval",
  "budget_blocked",
  "recovering",
];
/** 使命终止态：schedule 取消、pending trigger 全部 skipped。 */
const TERMINAL_STATES: readonly string[] = ["archived", "completed"];

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export class MissionWorker {
  private readonly store: Store;
  private readonly service: MissionService;
  private readonly now: () => string;
  private readonly newId: () => string;
  private readonly intervalMs: number;
  private readonly leaseMs: number;
  private readonly leaseOwner: string;
  private readonly defaultAgentDecidesIntervalSeconds: number;
  private readonly cycleExecutor:
    | {
        run(mission: MissionRow, cycle: MissionCycleRow, trigger: TriggerEventRow): Promise<void>;
      }
    | undefined;
  private ticking = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: MissionWorkerOptions) {
    this.store = options.store;
    this.service = options.service;
    this.now = options.now ?? (() => new Date().toISOString());
    this.newId = options.newId ?? (() => randomUUID());
    this.intervalMs = options.intervalMs ?? 250;
    this.leaseMs = options.leaseMs ?? 300_000;
    this.leaseOwner = options.leaseOwner ?? `pid:${process.pid}:${randomUUID()}`;
    this.defaultAgentDecidesIntervalSeconds = options.defaultAgentDecidesIntervalSeconds ?? 3600;
    this.cycleExecutor = options.cycleExecutor;
  }

  // ───────────────────────── 启动恢复 ─────────────────────────

  /**
   * 启动恢复（同步；app.ts 在 runtime/team/isolation/budget 恢复之后调用）。
   * 幂等：第二次调用无 running cycle / recovering 时不写任何事件。
   */
  recover(): void {
    for (const mission of this.store.listMissions({})) {
      const running = this.store
        .listMissionCycles(mission.id)
        .filter((cycle) => cycle.status === "running");

      if (running.length > 0) {
        if (TERMINAL_STATES.includes(mission.status)) {
          // 使命已终止：只清残留周期，不动 mission。
          for (const cycle of running) {
            this.interruptCycleRow(mission.id, cycle, "使命已停止", "mission_terminal");
          }
          continue;
        }
        if (mission.status === "paused" || mission.status === "waiting_approval" || mission.status === "budget_blocked" || mission.status === "draft") {
          // 暂停/等待审批/预算阻塞/草稿中：只中断残留周期，不绕过闸门置回 ready。
          for (const cycle of running) {
            this.interruptCycleRow(
              mission.id,
              cycle,
              `进程重启中断（使命保持 ${mission.status}）`,
              "process_restart",
            );
          }
          continue;
        }
        const ts = this.now();
        this.service.appendEvent(mission.id, "recovery.started", {
          mission_id: mission.id,
          from_cycle_id: running[0]!.id,
        });
        for (const cycle of running) {
          this.interruptCycleRow(mission.id, cycle, "进程重启中断", "process_restart");
        }
        this.store.updateMission(mission.id, { status: "ready", updated_at: ts });
        this.service.appendEvent(mission.id, "recovery.completed", {
          mission_id: mission.id,
          interrupted_cycle_ids: running.map((cycle) => cycle.id),
        });
        continue;
      }

      if (mission.status === "recovering" || mission.status === "running") {
        // 异常残留：没有 running cycle 也把使命拉回 ready，避免后续触发永久被吞。
        const ts = this.now();
        this.service.appendEvent(mission.id, "recovery.started", {
          mission_id: mission.id,
          from_cycle_id: null,
        });
        this.store.updateMission(mission.id, { status: "ready", updated_at: ts });
        this.service.appendEvent(mission.id, "recovery.completed", {
          mission_id: mission.id,
          interrupted_cycle_ids: [],
        });
      }
      // 其它状态不动（paused 保持暂停、draft 保持草稿……）。
    }
  }

  /** 把一条 running 周期置 interrupted 并 emit cycle.failed。 */
  private interruptCycleRow(
    missionId: string,
    cycle: MissionCycleRow,
    summary: string,
    reason: string,
  ): void {
    const ts = this.now();
    this.store.updateMissionCycle(cycle.id, {
      status: "interrupted",
      summary,
      ended_at: ts,
      lease_owner: null,
      lease_expires_at: null,
    });
    const latest = this.store.getMissionCycle(cycle.id);
    if (latest === undefined) return;
    this.service.appendEvent(missionId, "cycle.failed", { cycle: cycleView(latest), reason });
  }

  // ───────────────────────── tick ─────────────────────────

  /** 一轮调度：到期 schedule → trigger，再处理 pending trigger。正在 tick 时再次调用直接返回。 */
  async tick(): Promise<void> {
    if (this.ticking) return;
    // C6：紧急停止关着就不派单/不唤醒/不领后台任务，状态机原地等。
    if (new EmergencyStop(this.store).engaged()) return;
    // 可恢复全局暂停：不取消在跑轮次，暂停新调度与触发。
    if (new GlobalPause(this.store).paused()) return;
    this.ticking = true;
    try {
      this.refreshBudgetBlocked();
      this.promoteDueSchedules();
      await this.processTriggers();
    } finally {
      this.ticking = false;
    }
  }

  // ───────────────────────── §4.1 到期调度 → 触发事件 ─────────────────────────

  /**
   * B13-1：周额度刷新不用等用户开使命页。以前 ensureMissionPeriod
   * 只在有人读预算时才发现新周期，budget_blocked 又列在不可唤醒里，
   * 使命就永久躺着。worker 每 tick 主动查：新周期或增额让额度回来，
   * 就拉回 ready 并发 budget_refresh 触发。
   */
  private refreshBudgetBlocked(): void {
    for (const mission of this.store.listMissions({})) {
      if (mission.status !== "budget_blocked") continue;
      try {
        const pool = ensureMissionPool(this.store, mission, this.now, this.newId);
        const period = ensureMissionPeriod(this.store, mission, pool, this.now, this.newId);
        const usage = usageInScope(this.store, { missionId: mission.id, missionPeriodId: period.id, legacy: "mission" });
        const hard = period.hard_limit_tokens === null ? null : period.hard_limit_tokens + approvedIncreaseTokens(this.store, period.id);
        const available = hard === null ? null : hard - usage.used - usage.reserved;
        const fresh = this.store.getMission(mission.id);
        if (available !== null && available <= 0) continue;
        // 还剩一点零头不算刷新：使命是因一次预留放不下才被堵的，
        // 只有真发生了变化（进了新周期，或增额获批）才拉回来，
        // 不然每 tick 都把刚堵上的使命放出来空转。
        // 只有真发生了变化（进了新周期，或本次阻塞之后有新批准的增额）才拉回来，
        // 避免周期内曾批过一次增额后每次被堵都每 tick 反复翻转。
        const newGrantRow = this.store.db
          .prepare(
            "SELECT 1 AS ok FROM mission_usage_ledger WHERE mission_id = ? AND period_id = ? AND kind = 'grant' AND created_at > ? LIMIT 1",
          )
          .get(mission.id, period.id, mission.updated_at) as { ok: number } | undefined;
        const changed = period.created_at > mission.updated_at || newGrantRow !== undefined;
        // 无硬上限被堵的只有上游额度耗尽：本地账本看不出它恢复没，
        // 不许自己放出来重试（断路器的 half_open 试探管普通轮次）。
        if (!changed) continue;
        if (fresh?.status === "budget_blocked") {
          this.store.updateMission(mission.id, { status: "ready", updated_at: this.now() });
        }
        const dedupe = `budget_refresh:${period.id}:${hard ?? "none"}`;
        if (this.store.findTriggerEventByDedupe(mission.id, dedupe) === undefined) {
          this.store.insertTriggerEvent({
            id: this.newId(), mission_id: mission.id, kind: "budget_refresh", source: "worker",
            dedupe_key: dedupe,
            payload_json: JSON.stringify({ period_id: period.id, available_tokens: available }),
            status: "pending", cycle_id: null, received_at: this.now(), processed_at: null,
          });
          this.service.appendEvent(mission.id, "mission.resumed", { mission_id: mission.id, reason: "budget_refresh" });
        }
      } catch { /* 一个使命的预算坏了不拖垮调度 */ }
    }
  }

  private promoteDueSchedules(): void {
    const ts = this.now();
    const due = this.store.listDueSchedules(ts);

    for (const schedule of due) {
      const mission = this.store.getMission(schedule.mission_id);
      if (mission === undefined || TERMINAL_STATES.includes(mission.status)) {
        this.store.updateSchedule(schedule.id, { status: "cancelled", updated_at: ts });
        continue;
      }
      if (NOT_WAKEABLE_STATES.includes(mission.status)) {
        // 不建 trigger、不推进 next_wake_at：保持到期，等恢复后补偿。
        continue;
      }

      const scheduledFor = schedule.next_wake_at;
      if (scheduledFor === null) continue;
      const dedupeKey = `schedule:${schedule.id}:${scheduledFor}`;
      if (this.store.findTriggerEventByDedupe(mission.id, dedupeKey) === undefined) {
        const trigger: TriggerEventRow = {
          id: this.newId(),
          mission_id: mission.id,
          kind: "timer",
          source: "schedule",
          dedupe_key: dedupeKey,
          payload_json: JSON.stringify({
            schedule_id: schedule.id,
            scheduled_for: scheduledFor,
            interval_seconds: schedule.interval_seconds ?? null,
          }),
          status: "pending",
          cycle_id: null,
          received_at: ts,
          processed_at: null,
        };
        this.store.insertTriggerEvent(trigger);
        this.service.appendEvent(mission.id, "wake.triggered", {
          trigger: triggerView(trigger),
          source: "schedule",
        });
      }

      // 推进 schedule：定频 → 步进到 > now；一次性 → fired。
      if (schedule.interval_seconds !== null && schedule.interval_seconds > 0) {
        const stepMs = schedule.interval_seconds * 1000;
        const baseMs = Date.parse(scheduledFor);
        const nowMs = Date.parse(ts);
        let nextMs = baseMs + stepMs;
        let skipped = 0;
        while (nextMs <= nowMs) {
          nextMs += stepMs;
          skipped += 1;
        }
        const newNext = new Date(nextMs).toISOString();
        if (skipped > 0) {
          this.service.appendEvent(mission.id, "wake.skipped", {
            schedule_id: schedule.id,
            reason: "missed_while_paused_or_offline",
            skipped_count: skipped,
            next_wake_at: newNext,
          });
        }
        this.store.updateSchedule(schedule.id, { next_wake_at: newNext, updated_at: ts });
      } else {
        this.store.updateSchedule(schedule.id, {
          status: "fired",
          next_wake_at: null,
          updated_at: ts,
        });
      }

      // 刷新 mission.next_wake_at = 最早 active schedule 的 next_wake_at。
      const nextList = this.store
        .listSchedules(mission.id, { status: "active" })
        .filter((row) => row.next_wake_at !== null)
        .map((row) => row.next_wake_at as string)
        .sort();
      const nextVal = nextList[0] ?? null;
      if ((mission.next_wake_at ?? null) !== nextVal) {
        this.store.updateMission(mission.id, { next_wake_at: nextVal, updated_at: ts });
      }
    }
  }

  // ───────────────────────── §4.2 处理待处理触发 ─────────────────────────

  private rotate = 0;
  private async processTriggers(): Promise<void> {
    // B13 公平调度：以前串行 await，一个使命的长回合堵住全部。
    // 现在每 tick 轮换起点、最多两个使命并行（并发上限防进程风暴，
    // 团队侧另有全局闸）。
    const missions = this.store.listMissions({});
    if (missions.length === 0) return;
    const start = this.rotate % missions.length;
    this.rotate += 1;
    const ordered = [...missions.slice(start), ...missions.slice(0, start)];
    let i = 0;
    const lane = async (): Promise<void> => {
      while (i < ordered.length) {
        const row = ordered[i++]!;
        try { await this.processMissionTriggers(row.id); } catch { /* 单个出错不拖垮 */ }
      }
    };
    await Promise.all([lane(), lane()]);
  }

  private async processMissionTriggers(missionId: string): Promise<void> {
    let mission = this.store.getMission(missionId);
    if (mission === undefined) return;

    const pending = this.store.listTriggerEvents(missionId, { status: "pending" });
    if (pending.length === 0) return;

    if (TRIGGER_HOLD_STATES.includes(mission.status)) return;

    const ts = this.now();
    const nowMs = Date.parse(ts);

    if (TERMINAL_STATES.includes(mission.status)) {
      for (const trigger of pending) {
        this.store.updateTriggerEvent(trigger.id, { status: "skipped", processed_at: ts });
        this.service.appendEvent(missionId, "wake.skipped", {
          trigger_id: trigger.id,
          reason: "mission_terminal",
        });
      }
      return;
    }

    if (mission.status === "running") {
      const runningCycles = this.store
        .listMissionCycles(missionId)
        .filter((cycle) => cycle.status === "running");
      if (runningCycles.length === 0) {
        // 残留的 running 状态（无活动周期）：拉回 ready 而不是永久吞触发。
        this.store.updateMission(missionId, { status: "ready", updated_at: ts });
        const refreshed = this.store.getMission(missionId);
        if (refreshed === undefined) return;
        mission = refreshed;
      } else {
        const expired = runningCycles.filter(
          (cycle) =>
            cycle.lease_expires_at === null || Date.parse(cycle.lease_expires_at) <= nowMs,
        );
        if (expired.length === 0) {
          // 租约有效：T02 单主控周期，后续 pending 一律 skipped。
          for (const trigger of pending) {
            this.store.updateTriggerEvent(trigger.id, { status: "skipped", processed_at: ts });
            this.service.appendEvent(missionId, "wake.skipped", {
              trigger_id: trigger.id,
              reason: "cycle_in_progress",
            });
          }
          return;
        }
        for (const cycle of expired) {
          this.interruptCycleRow(missionId, cycle, "租约过期中断", "lease_expired");
        }
        this.store.updateMission(missionId, { status: "ready", updated_at: ts });
        const refreshed = this.store.getMission(missionId);
        if (refreshed === undefined) return;
        mission = refreshed;
      }
    }

    if (mission.status !== "ready" && mission.status !== "sleeping") return;

    const first = pending[0]!;
    let cycle: MissionCycleRow | null = null;
    try {
      const begun = this.service.beginCycle(mission.id, first, this.leaseOwner, this.leaseMs);
      cycle = begun.cycle;
      this.store.updateTriggerEvent(first.id, {
        status: "processed",
        cycle_id: cycle.id,
        processed_at: ts,
      });
      // 合并剩余 pending（T02：一次唤醒只跑一个周期）；先合并再执行，避免等待模型期间新触发堆积。
      for (const trigger of pending.slice(1)) {
        this.store.updateTriggerEvent(trigger.id, { status: "skipped", processed_at: this.now() });
        this.service.appendEvent(missionId, "wake.skipped", {
          trigger_id: trigger.id,
          reason: "coalesced",
        });
      }
      if (this.cycleExecutor !== undefined) {
        // B13 租约续租：周期租约 5 分钟、轮次能跑 10 分钟，单进程靠
        // ticking 标志侥幸不自抢。真跑期间定期续，GUI/runtime 分离后
        // 这条就是命。
        const cycleId = cycle.id;
        const renew = setInterval(() => {
          try {
            // D10：条件更新，不先读再无条件写。读和写之间租约被别人
            // 接管的话，无条件写会把人家的租约续成我们的。
            this.store.db
              .prepare("UPDATE mission_cycles SET lease_expires_at=? WHERE id=? AND status='running' AND lease_owner=?")
              .run(new Date(Date.parse(this.now()) + this.leaseMs).toISOString(), cycleId, this.leaseOwner);
          } catch { /* 库关了就别闹 */ }
        }, Math.max(1000, Math.floor(this.leaseMs / 3)));
        if (typeof renew.unref === "function") renew.unref();
        try { await this.cycleExecutor.run(begun.mission, cycle, first); }
        finally { clearInterval(renew); }
      } else {
        this.runStubCycle(begun.mission, cycle, first);
      }
    } catch (error) {
      const message = errorMessage(error).slice(0, 200);
      if (cycle !== null) {
        const ts2 = this.now();
        const failedRes = this.store.db
          .prepare(
            "UPDATE mission_cycles SET status = 'failed', summary = ?, ended_at = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ? AND status = 'running'",
          )
          .run(message, ts2, cycle.id);
        if (Number(failedRes.changes) > 0) {
          const latest = this.store.getMissionCycle(cycle.id);
          if (latest !== undefined) {
            this.service.appendEvent(missionId, "cycle.failed", {
              cycle: cycleView(latest),
              reason: "cycle_error",
            });
          }
        }
      }
      const current = this.store.getMission(missionId);
      if (current?.status === "running") {
        this.store.updateMission(missionId, { status: "ready", updated_at: this.now() });
      }
      this.store.updateTriggerEvent(first.id, { status: "skipped", processed_at: this.now() });
      this.service.appendEvent(missionId, "wake.skipped", {
        trigger_id: first.id,
        reason: "cycle_error",
      });
      // 剩余 pending 保持 pending（不丢），下个 tick 再处理。
    }
  }

  // ───────────────────────── §4.3/§4.4 占位周期执行 ─────────────────────────

  private runStubCycle(mission: MissionRow, cycle: MissionCycleRow, trigger: TriggerEventRow): void {
    const contract = missionContractSchema.parse(JSON.parse(mission.contract_json) as unknown);

    this.service.checkpointCycle(cycle.id, {
      phase: "planned",
      cycle_id: cycle.id,
      cycle_no: cycle.cycle_no,
      trigger_kind: trigger.kind,
      contract_version: mission.current_version,
      planned_tasks: [],
      note: "CT1 生命周期占位执行器；策略/规划/执行将在 CT2/CT4 接入",
    });

    // 计算下次唤醒（基于当前契约 wake_policy；clamp 到 now + max_next_wake_days）。
    const policy = contract.wake_policy;
    const nowMs2 = Date.parse(this.now());
    const maxMs = policy.max_next_wake_days * 86_400_000;
    let next: string | null;
    let intervalSeconds: number | null;
    if (policy.mode === "interval") {
      const interval = Math.max(
        policy.interval_seconds ?? policy.min_cooldown_seconds,
        policy.min_cooldown_seconds,
        1,
      );
      next = new Date(Math.min(nowMs2 + interval * 1000, nowMs2 + maxMs)).toISOString();
      intervalSeconds = interval;
    } else if (policy.mode === "agent_decides") {
      const interval = Math.max(
        policy.min_cooldown_seconds,
        this.defaultAgentDecidesIntervalSeconds,
      );
      next = new Date(Math.min(nowMs2 + interval * 1000, nowMs2 + maxMs)).toISOString();
      intervalSeconds = interval;
    } else {
      next = null;
      intervalSeconds = null;
    }

    this.service.syncWakeSchedule(
      mission,
      policy.mode === "manual_only",
      next,
      intervalSeconds,
      policy.timezone,
    );

    this.service.completeCycle(cycle.id, {
      summary: "CT1 占位周期完成（未调用模型）",
      nextWakeAt: next,
    });
  }

  // ───────────────────────── 定时器 ─────────────────────────

  /** 启动定时 tick；返回停止函数。 */
  start(): () => void {
    this.timer = setInterval(() => {
      void this.tick().catch(() => {
        // 定时 tick 的异常不影响下一轮。
      });
    }, this.intervalMs);
    if (typeof this.timer.unref === "function") this.timer.unref();
    return () => this.stop();
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
