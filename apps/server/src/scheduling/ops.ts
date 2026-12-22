/**
 * B15 停得下来：在跑清单、紧急停止、通知节奏与放学摘要。
 *
 * 和 C6 的接缝（合并时收口）：这里定产品面接口——`running()` 出
 * 统一条目形状，`stopOne()` 按 kind 分发。紧急停止只有一扇闸，
 * 就是 C6 的 EmergencyStop（security.emergency_stop，带审计、
 * 重启还在、postMessage 入口也查它）。B15 原来自己有一面旗子
 * （b15.emergency_stop），两线碰到一起就是两个开关各停一半：
 * ops 按下停不了交互轮次，security 按下摘要还说没停。现在
 * ops 的 emergency-stop/resume 只是同一扇闸的另一个入口。
 */
import { loc } from "@nexuscore/contracts";
import type { Store } from "../db.js";
import { localized } from "../locale.js";
import { EmergencyStop } from "../security/emergency-stop.js";
import { SecurityAudit } from "../security/audit.js";

export const NOTIFY_PREFS_KEY = "b15.notification_prefs";

/** 唯一的那扇闸（C6）。读不出来时往停的方向倒，见 EmergencyStop.state。 */
export function emergencyStopActive(store: Store): boolean {
  return new EmergencyStop(store).engaged();
}

export interface RunningItem {
  kind: "turn" | "team_task" | "mission_cycle" | "install_job";
  id: string; label: string; session_id: string | null;
  harness: string | null; instance_id: string | null;
  tokens_reserved: number | null; tokens_settled: number | null;
  started_at: string | null; elapsed_ms: number | null;
  team_id?: string; mission_id?: string; status: string;
}

export interface NotifyPrefs {
  /** immediate 立即 / batched 攒批 / digest_only 仅摘要。按类别覆盖。 */
  default_level: "immediate" | "batched" | "digest_only";
  levels: Record<string, string>;
  quiet_hours: { start: string; end: string; timezone: string } | null;
  system_notifications: boolean;
}

export const DEFAULT_PREFS: NotifyPrefs = {
  default_level: "batched",
  levels: { "approval.requested": "immediate", "budget.increase_requested": "immediate", "mission.completed": "immediate", "cycle.empty": "digest_only" },
  quiet_hours: null,
  system_notifications: false,
};

export class OpsService {
  constructor(
    private readonly store: Store,
    private readonly runtime: { cancel(id: string): Promise<unknown>; cancelAll?: () => Promise<{ cancelled: { session_id: string; turn_id: string }[]; failed: { session_id: string; error: string }[] }> },
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  running(): { items: RunningItem[]; emergency_stop: unknown; generated_at: string } {
    const nowMs = Date.parse(this.now());
    const items: RunningItem[] = [];
    const receipts = new Map<string, { r: number; s: number | null; inst: string | null }>();
    for (const r of this.store.db.prepare(
      "SELECT turn_id, attempt_id, cycle_id, reserved_tokens, settled_tokens, instance_id FROM usage_receipts WHERE status IN ('reserved','running','open') OR settled_at IS NULL",
    ).all() as unknown as Array<Record<string, unknown>>) {
      for (const k of [r["turn_id"], r["attempt_id"], r["cycle_id"]]) {
        if (typeof k === "string") receipts.set(k, { r: Number(r["reserved_tokens"] ?? 0), s: r["settled_tokens"] === null ? null : Number(r["settled_tokens"]), inst: (r["instance_id"] as string) ?? null });
      }
    }
    const elapsed = (t: string | null) => (t ? Math.max(0, nowMs - Date.parse(t)) : null);
    for (const t of this.store.db.prepare(
      "SELECT turns.*, sessions.title, sessions.harness FROM turns JOIN sessions ON sessions.id=turns.session_id WHERE turns.status IN ('running','waiting_approval')",
    ).all() as unknown as Array<Record<string, unknown>>) {
      const rec = receipts.get(String(t["id"]));
      items.push({ kind: "turn", id: String(t["id"]), label: String(t["title"] ?? t["session_id"]),
        session_id: String(t["session_id"]), harness: String(t["harness"] ?? ""), instance_id: rec?.inst ?? null,
        tokens_reserved: rec?.r ?? null, tokens_settled: rec?.s ?? null,
        started_at: String(t["started_at"]), elapsed_ms: elapsed(String(t["started_at"])), status: String(t["status"]) });
    }
    for (const a of this.store.db.prepare(
      "SELECT team_attempts.*, team_tasks.title, teams.name AS team_name FROM team_attempts JOIN team_tasks ON team_tasks.id=team_attempts.task_id JOIN teams ON teams.id=team_attempts.team_id WHERE team_attempts.status IN ('starting','running','queued')",
    ).all() as unknown as Array<Record<string, unknown>>) {
      const rec = receipts.get(String(a["id"]));
      items.push({ kind: "team_task", id: String(a["id"]), label: `${a["team_name"]} · ${a["title"]}`,
        session_id: a["session_id"] == null ? null : String(a["session_id"]), harness: null, instance_id: rec?.inst ?? null,
        tokens_reserved: rec?.r ?? null, tokens_settled: rec?.s ?? null,
        started_at: (a["started_at"] as string) ?? null, elapsed_ms: elapsed((a["started_at"] as string) ?? null),
        team_id: String(a["team_id"]), status: String(a["status"]) });
    }
    for (const c of this.store.db.prepare(
      "SELECT mission_cycles.*, missions.title FROM mission_cycles JOIN missions ON missions.id=mission_cycles.mission_id WHERE mission_cycles.status='running'",
    ).all() as unknown as Array<Record<string, unknown>>) {
      const rec = receipts.get(String(c["id"]));
      items.push({ kind: "mission_cycle", id: String(c["id"]), label: `${c["title"]} · 周期 ${c["cycle_no"]}`,
        session_id: null, harness: null, instance_id: rec?.inst ?? null,
        tokens_reserved: rec?.r ?? null, tokens_settled: rec?.s ?? null,
        started_at: (c["started_at"] as string) ?? null, elapsed_ms: elapsed((c["started_at"] as string) ?? null),
        mission_id: String(c["mission_id"]), status: "running" });
    }
    for (const j of this.store.db.prepare("SELECT * FROM install_jobs WHERE status IN ('queued','running')").all() as unknown as Array<Record<string, unknown>>) {
      items.push({ kind: "install_job", id: String(j["id"]), label: `安装 ${j["harness"] ?? j["kind"] ?? ""}`,
        session_id: null, harness: (j["harness"] as string) ?? null, instance_id: null,
        tokens_reserved: 0, tokens_settled: 0, started_at: String(j["created_at"]),
        elapsed_ms: elapsed(String(j["created_at"])), status: String(j["status"]) });
    }
    const estop = new EmergencyStop(this.store).state();
    return { items, emergency_stop: estop, generated_at: this.now() };
  }

  /** 单停：轮次真取消；任务/周期取消其会话轮次（状态由 worker 收尾对账）。 */
  async stopOne(kind: string, id: string): Promise<{ stopped: boolean; detail: string }> {
    const item = this.running().items.find((i) => i.kind === kind && i.id === id);
    if (!item) return { stopped: false, detail: localized(loc("不在跑了", "It's no longer running")) };
    if (item.session_id) {
      try { await this.runtime.cancel(item.session_id); } catch { /* 可能刚结束 */ }
      return { stopped: true, detail: localized(loc("轮次已取消，任务/周期状态由 worker 收尾对账", "Turn cancelled; the worker reconciles task/cycle state")) };
    }
    return { stopped: false, detail: localized(loc("这一项没有可直接取消的会话轮次（安装任务请走安装中心取消）", "This item has no directly cancellable turn (cancel installs in the install center)")) };
  }

  /**
   * 紧急停止：按 C6 那扇闸（先落闸再取消、落审计、重启还在）。
   * 这里只把在跑清单的条目数补进结果，形状对 ops 客户端保持不变。
   */
  async emergencyStop(reason = "user"): Promise<Record<string, unknown>> {
    const before = this.running().items;
    const gate = new EmergencyStop(this.store, new SecurityAudit(this.store), this.now);
    const result = await gate.engage({
      by: "owner",
      reason,
      cancelAll: async () => {
        if (this.runtime.cancelAll) return this.runtime.cancelAll();
        const cancelled: { session_id: string; turn_id: string }[] = [];
        const failed: { session_id: string; error: string }[] = [];
        for (const id of [...new Set(before.map((i) => i.session_id).filter((x): x is string => !!x))]) {
          try { await this.runtime.cancel(id); cancelled.push({ session_id: id, turn_id: "" }); }
          catch (e) { failed.push({ session_id: id, error: e instanceof Error ? e.message : String(e) }); }
        }
        return { cancelled, failed };
      },
    });
    return { active: true, at: result.state.engaged_at, cancelled_turns: result.cancelled.length,
      cancel_failures: result.failed, was_running: before.length, state: result.state,
      note: localized(loc("已停止派单和唤醒并取消在跑轮次。状态保留可对账；恢复要你显式点恢复，不会自动继续花钱。", "Dispatch and wakes are stopped and running turns cancelled. State is kept for reconciliation; resuming takes an explicit action, spending won't restart on its own.")) };
  }

  resume(): Record<string, unknown> {
    const state = new EmergencyStop(this.store, new SecurityAudit(this.store), this.now).release("owner");
    return { active: false, at: state.released_at, state };
  }

  prefs(): NotifyPrefs {
    try {
      const raw = JSON.parse(this.store.getKv(NOTIFY_PREFS_KEY) ?? "{}") as Partial<NotifyPrefs>;
      const levels = raw.levels && typeof raw.levels === "object" && !Array.isArray(raw.levels)
        ? { ...DEFAULT_PREFS.levels, ...raw.levels }
        : { ...DEFAULT_PREFS.levels };
      return {
        default_level: raw.default_level ?? DEFAULT_PREFS.default_level,
        levels,
        quiet_hours: raw.quiet_hours ?? DEFAULT_PREFS.quiet_hours,
        system_notifications: raw.system_notifications ?? DEFAULT_PREFS.system_notifications,
      };
    } catch {
      return { ...DEFAULT_PREFS, levels: { ...DEFAULT_PREFS.levels } };
    }
  }

  setPrefs(patch: Partial<NotifyPrefs>): NotifyPrefs {
    const current = this.prefs();
    const levels = patch.levels && typeof patch.levels === "object" && !Array.isArray(patch.levels)
      ? { ...current.levels, ...patch.levels }
      : current.levels;
    const next = { ...current, ...patch, levels };
    this.store.setKv(NOTIFY_PREFS_KEY, JSON.stringify(next), this.now());
    return next;
  }

  inQuietHours(at = this.now()): boolean {
    const q = this.prefs().quiet_hours;
    if (!q || typeof q.timezone !== "string" || typeof q.start !== "string" || typeof q.end !== "string") return false;
    try {
      const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: q.timezone, hour: "2-digit", minute: "2-digit", hour12: false });
      const cur = fmt.format(new Date(at));
      return q.start <= q.end ? cur >= q.start && cur < q.end : cur >= q.start || cur < q.end;
    } catch {
      return false;
    }
  }

  /** 一条通知现在该怎么投：免打扰时段只攒不弹（紧急审批也不弹，摘要里全有）。 */
  deliveryFor(kind: string): "immediate" | "batched" | "digest_only" {
    const p = this.prefs();
    const level = (p.levels[kind] ?? p.default_level) as "immediate" | "batched" | "digest_only";
    if (level === "immediate" && this.inQuietHours()) return "batched";
    return level;
  }

  /**
   * 放学摘要：确定性程序攒的一页，数字全出账本和状态表，模型不参与。
   * 低价值空周期不扰人，但计数在这里——他有权知道后台空转了几次。
   */
  digest(sinceHours = 24): Record<string, unknown> {
    const since = new Date(Date.parse(this.now()) - sinceHours * 3_600_000).toISOString();
    const one = (sql: string, ...a: unknown[]) => this.store.db.prepare(sql).get(...(a as never[])) as Record<string, unknown>;
    const spend = one(`SELECT COALESCE(SUM(COALESCE(total_tokens, settled_tokens, 0)),0) AS tokens,
      COALESCE(SUM(output_tokens),0) AS output, COUNT(*) AS calls FROM usage_receipts
      WHERE created_at >= ? AND status NOT IN ('denied','released')`, since);
    const byEntry = this.store.db.prepare(
      `SELECT entry, COUNT(*) AS calls, COALESCE(SUM(COALESCE(total_tokens, settled_tokens,0)),0) AS tokens
       FROM usage_receipts WHERE created_at >= ? AND status NOT IN ('denied','released') GROUP BY entry ORDER BY tokens DESC`,
    ).all(since);
    const pending = this.store.db.prepare(
      "SELECT id, kind, summary, risk, mission_id, expires_at FROM approval_items WHERE status='pending' ORDER BY created_at",
    ).all();
    const cycles = this.store.db.prepare(
      "SELECT status, COUNT(*) AS n FROM mission_cycles WHERE created_at >= ? GROUP BY status",
    ).all(since) as unknown as Array<{ status: string; n: number }>;
    const emptyCycles = Number(one(
      `SELECT COUNT(*) AS n FROM mission_cycles WHERE created_at >= ? AND status='completed'
       AND (summary LIKE '%空%' OR summary LIKE '%无实质%' OR summary LIKE '%no substantive%')`, since)["n"] ?? 0);
    const tasks = this.store.db.prepare("SELECT status, COUNT(*) AS n FROM team_tasks WHERE updated_at >= ? GROUP BY status").all(since);
    const blocked = this.store.db.prepare(
      `SELECT id, title, status, status_reason FROM team_tasks WHERE status IN ('failed','review','waiting') ORDER BY updated_at DESC LIMIT 20`,
    ).all();
    const missions = this.store.listMissions({}).filter((m) => !["archived", "draft"].includes(m.status))
      .map((m) => ({ id: m.id, title: m.title, status: m.status, next_wake_at: m.next_wake_at ?? null }));
    const wakes = one("SELECT COALESCE(SUM(missed_count),0) AS missed, COUNT(*) AS active FROM wake_schedules WHERE status='active'");
    return {
      since, generated_at: this.now(), quiet_hours_now: this.inQuietHours(),
      spend: { tokens: Number(spend["tokens"]), output_tokens: Number(spend["output"]), calls: Number(spend["calls"]), by_entry: byEntry },
      pending_approvals: pending, pending_count: (pending as unknown[]).length,
      inbox_path: "/api/v1/approvals?status=pending",
      cycles, empty_cycles: emptyCycles, tasks, stuck_tasks: blocked, missions,
      wakes: { active: Number(wakes["active"]), missed_total: Number(wakes["missed"]) },
      running_now: this.running().items.length,
      emergency_stop: emergencyStopActive(this.store),
    };
  }
}
