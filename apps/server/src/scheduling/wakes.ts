/**
 * B13 唤醒调度器：数据模型与进程内机制（不做 B14 托盘核心）。
 *
 * 所有权多态化：使命 / 普通会话 / 系统，不再 `schedules.mission_id
 * NOT NULL` 且每使命最多一条。旧 schedules 表仍管使命自己的定频
 * 心脏（去重、错过补偿写得不错，保留）；这张 wake_schedules 管用户
 * 和使命额外排的唤醒：一次性、定频、每天、每周、监控。
 *
 * 几条硬规矩：
 * - 普通会话的唤醒只能绑定一次明确的用户请求记录。没有请求记录
 *   一律拒绝——模型不许自说自话给自己排个明天（S4-10）。
 * - 监控先做低成本程序检查，条件满足才调模型。
 * - 错过多次只补一次并记数（catchup=skip 时不补，只记数），列表里
 *   看得到为什么。
 * - 进程不在，唤醒就不会发生。这是无条件要告诉用户的事实，
 *   `runtimePresence()` 把它做成产品面的一部分，别靠文档。
 */
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { ERROR_CODES, loc } from "@nexuscore/contracts";
import type { Store } from "../db.js";
import { HttpError } from "../errors.js";
import { localized } from "../locale.js";
import { EmergencyStop } from "../security/emergency-stop.js";
import { GlobalPause } from "../desktop/global-pause.js";
import { redactText } from "../tool-bridge/redact.js";

export type WakeOwnerKind = "mission" | "session" | "system";
export type WakeKind = "once" | "interval" | "daily" | "weekly" | "monitor";

export interface WakeRow {
  id: string; owner_kind: string; owner_id: string; kind: string; status: string;
  timezone: string; next_wake_at: string | null; interval_seconds: number | null;
  time_of_day: string | null; weekday: number | null; monitor_json: string | null;
  prompt: string | null; reason: string | null; user_request_id: string | null;
  catchup: string; missed_count: number; last_fired_at: string | null;
  last_result: string | null; created_at: string; updated_at: string;
}

export interface WakeRuntimePort {
  postMessage(id: string, text: string, context?: Record<string, unknown>): Promise<unknown>;
}

export interface CreateWakeBody {
  owner_kind: WakeOwnerKind; owner_id: string; kind: WakeKind;
  timezone?: string; at?: string; interval_seconds?: number;
  time_of_day?: string; weekday?: number;
  monitor?: { check: "file_exists" | "file_changed" | "task_terminal"; path?: string; task_id?: string; check_interval_seconds?: number };
  prompt?: string; reason?: string; catchup?: "once" | "skip";
  /** 明确的用户请求原文（普通会话必填）；落一条请求记录并绑定。 */
  user_request?: string;
  user_request_id?: string;
}

/** 时区里某个时刻的墙钟零件。用 Intl，不引日期库。 */
function partsIn(tz: string, ms: number): { y: number; mo: number; d: number; h: number; mi: number; wd: number } {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false, weekday: "short",
  });
  const map: Record<string, string> = {};
  for (const p of fmt.formatToParts(new Date(ms))) map[p.type] = p.value;
  const wd = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(map["weekday"] ?? "Sun");
  return {
    y: Number(map["year"]), mo: Number(map["month"]), d: Number(map["day"]),
    h: Number(map["hour"]) % 24, mi: Number(map["minute"]), wd,
  };
}

/** 时区墙钟 → UTC 毫秒。先按 UTC 猜，再用偏移校正一次；夏令时跳变
 *  时校正后仍可能差一小时，再校一次。不存在的墙钟（春跳）落到跳变后。 */
export function zonedToUtc(tz: string, y: number, mo: number, d: number, h: number, mi: number): number {
  let guess = Date.UTC(y, mo - 1, d, h, mi);
  for (let i = 0; i < 3; i++) {
    const p = partsIn(tz, guess);
    const seen = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi);
    const want = Date.UTC(y, mo - 1, d, h, mi);
    if (seen === want) break;
    guess += want - seen;
  }
  return guess;
}

/** daily/weekly 的下一次（严格晚于 afterMs）。 */
export function nextCalendarWake(
  tz: string, timeOfDay: string, weekday: number | null, afterMs: number,
): number {
  const [h, mi] = timeOfDay.split(":").map(Number) as [number, number];
  for (let add = 0; add < 10; add++) {
    const p = partsIn(tz, afterMs + add * 86_400_000);
    // 用该日墙钟日期构造；add 步进可能因时区重复同一天，靠严格大于过滤。
    const cand = zonedToUtc(tz, p.y, p.mo, p.d, h, mi);
    if (cand <= afterMs) continue;
    if (weekday !== null && partsIn(tz, cand).wd !== weekday) continue;
    return cand;
  }
  throw new Error("算不出下一次日历唤醒");
}

export class WakeService {
  constructor(
    private readonly store: Store,
    private readonly runtime: WakeRuntimePort,
    private readonly now: () => string = () => new Date().toISOString(),
    private readonly newId: () => string = () => randomUUID(),
    private readonly presenceOverlay?: () => Record<string, unknown>,
  ) {}

  private bad(zh: string, en: string, hintZh = "检查唤醒参数", hintEn = "Check the wake parameters"): HttpError {
    return new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc(zh, en), loc(hintZh, hintEn));
  }

  recordUserRequest(sessionId: string | null, text: string): string {
    const id = this.newId();
    this.store.db.prepare("INSERT INTO user_request_records (id, session_id, text, created_at) VALUES (?,?,?,?)")
      .run(id, sessionId, redactText(text), this.now());
    return id;
  }

  create(body: CreateWakeBody): WakeRow {
    const tz = body.timezone ?? "UTC";
    try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); }
    catch { throw this.bad(`时区 ${tz} 不认识`, `Unknown timezone ${tz}`, "用 IANA 时区名，比如 Asia/Shanghai", "Use an IANA name such as Asia/Shanghai"); }
    if (body.owner_kind === "mission" && !this.store.getMission(body.owner_id)) {
      throw this.bad("使命不存在", "That mission doesn't exist");
    }
    if (body.owner_kind === "session" && !this.store.getSession(body.owner_id)) {
      throw this.bad("会话不存在", "That session doesn't exist");
    }
    // S4-10：普通会话仅在用户明确请求时能建唤醒。
    let requestId = body.user_request_id ?? null;
    if (body.owner_kind === "session") {
      if (requestId !== null) {
        const row = this.store.db.prepare("SELECT id FROM user_request_records WHERE id = ?").get(requestId);
        if (!row) throw this.bad("用户请求记录不存在", "That user request record doesn't exist");
      } else if (body.user_request && body.user_request.trim() !== "") {
        requestId = this.recordUserRequest(body.owner_id, body.user_request);
      } else {
        throw this.bad(
          "普通会话的唤醒必须绑定一次明确的用户请求，模型不能自己给自己排",
          "A wake for a plain session must bind to an explicit user request; the model can't schedule itself",
          "带上 user_request（用户原话）或已有的 user_request_id",
          "Pass user_request (the user's own words) or an existing user_request_id",
        );
      }
    }
    const nowMs = Date.parse(this.now());
    let next: string | null = null;
    if (body.kind === "once") {
      if (!body.at || Number.isNaN(Date.parse(body.at))) throw this.bad("一次性唤醒需要合法的 at", "A one-time wake needs a valid at");
      next = new Date(Date.parse(body.at)).toISOString();
    } else if (body.kind === "interval") {
      if (!body.interval_seconds || body.interval_seconds < 10) throw this.bad("定频唤醒的 interval_seconds 至少 10", "interval_seconds must be at least 10");
      if (body.at !== undefined && Number.isNaN(Date.parse(body.at))) throw this.bad("定频唤醒的 at 不是合法时间", "Invalid at timestamp for interval wake");
      next = new Date(body.at ? Date.parse(body.at) : nowMs + body.interval_seconds * 1000).toISOString();
    } else if (body.kind === "daily" || body.kind === "weekly") {
      const tod = body.time_of_day ? /^(\d{1,2}):(\d{2})$/.exec(body.time_of_day) : null;
      const hour = tod ? Number(tod[1]) : -1;
      const minute = tod ? Number(tod[2]) : -1;
      if (!tod || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
        throw this.bad("每天/每周唤醒需要合法的 time_of_day（HH:MM，00:00–23:59）", "Daily/weekly wakes need a valid time_of_day (HH:MM, 00:00–23:59)");
      }
      if (body.kind === "weekly" && (body.weekday === undefined || body.weekday < 0 || body.weekday > 6)) {
        throw this.bad("每周唤醒需要 weekday（0=周日..6=周六）", "Weekly wakes need weekday (0=Sunday..6=Saturday)");
      }
      next = new Date(nextCalendarWake(tz, body.time_of_day!, body.kind === "weekly" ? body.weekday! : null, nowMs)).toISOString();
    } else {
      if (!body.monitor?.check) throw this.bad("监控唤醒需要 monitor.check", "Monitor wakes need monitor.check");
      const every = body.monitor.check_interval_seconds ?? 300;
      next = new Date(nowMs + Math.max(10, every) * 1000).toISOString();
    }
    const row: WakeRow = {
      id: this.newId(), owner_kind: body.owner_kind, owner_id: body.owner_id, kind: body.kind,
      status: "active", timezone: tz, next_wake_at: next,
      interval_seconds: body.interval_seconds ?? null, time_of_day: body.time_of_day ?? null,
      weekday: body.weekday ?? null,
      monitor_json: body.monitor ? JSON.stringify({ ...body.monitor, baseline_mtime: body.monitor.path && existsSync(body.monitor.path) ? statSync(body.monitor.path).mtimeMs : null }) : null,
      // C5：提示词落库前脱敏。触发时内部提示词本来就会脱敏后继续，
      // 明文留在库里只会让「数据目录搜不到假 Key」变成假话。
      prompt: body.prompt ? redactText(body.prompt) : null, reason: body.reason ? redactText(body.reason) : null, user_request_id: requestId,
      catchup: body.catchup ?? "once", missed_count: 0, last_fired_at: null, last_result: null,
      created_at: this.now(), updated_at: this.now(),
    };
    const cols = Object.keys(row);
    this.store.db.prepare(`INSERT INTO wake_schedules (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`)
      .run(...cols.map((c) => (row as unknown as Record<string, unknown>)[c] as string | number | null));
    return row;
  }

  list(filter: { owner_kind?: string; owner_id?: string; status?: string } = {}): WakeRow[] {
    const clauses: string[] = []; const args: string[] = [];
    // 列名只认白名单：路由把 query 原样递进来，键名不能进 SQL。
    for (const k of ["owner_kind", "owner_id", "status"] as const) { const v = filter[k]; if (v) { clauses.push(`${k} = ?`); args.push(v); } }
    return this.store.db.prepare(
      `SELECT * FROM wake_schedules ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""} ORDER BY next_wake_at IS NULL, next_wake_at, created_at`,
    ).all(...args) as unknown as WakeRow[];
  }

  get(id: string): WakeRow {
    const row = this.store.db.prepare("SELECT * FROM wake_schedules WHERE id = ?").get(id) as WakeRow | undefined;
    if (!row) throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("唤醒不存在", "That wake doesn't exist"), loc("检查 id", "Check the id"));
    return row;
  }

  patch(id: string, body: { status?: string; prompt?: string; reason?: string; catchup?: string; at?: string }): WakeRow {
    const row = this.get(id);
    if (body.status && !["active", "paused", "cancelled"].includes(body.status)) throw this.bad("status 只能是 active/paused/cancelled", "status must be active/paused/cancelled");
    if (body.at !== undefined && Number.isNaN(Date.parse(body.at))) throw this.bad("at 不是合法时间", "Invalid at timestamp");
    this.store.db.prepare("UPDATE wake_schedules SET status=?, prompt=?, reason=?, catchup=?, next_wake_at=?, updated_at=? WHERE id=?")
      .run(body.status ?? row.status, body.prompt ? redactText(body.prompt) : row.prompt, body.reason ? redactText(body.reason) : row.reason,
        body.catchup ?? row.catchup, body.at ? new Date(Date.parse(body.at)).toISOString() : row.next_wake_at, this.now(), id);
    return this.get(id);
  }

  /** 监控的低成本检查。true 才值得调模型。 */
  private monitorHit(row: WakeRow): { hit: boolean; nextMonitorJson?: string; done?: boolean } {
    let m: { check?: string; path?: string; task_id?: string; baseline_mtime?: number | null; check_interval_seconds?: number };
    try {
      m = JSON.parse(row.monitor_json ?? "{}");
    } catch {
      return { hit: false };
    }
    if (m.check === "file_exists") return { hit: !!m.path && existsSync(m.path) };
    if (m.check === "file_changed") {
      if (!m.path) return { hit: false };
      let mtime: number;
      try {
        mtime = statSync(m.path).mtimeMs;
      } catch {
        return { hit: false };
      }
      const changed = m.baseline_mtime == null || mtime !== m.baseline_mtime;
      return changed
        ? { hit: true, nextMonitorJson: JSON.stringify({ ...m, baseline_mtime: mtime }) }
        : { hit: false };
    }
    if (m.check === "task_terminal" && m.task_id) {
      const t = this.store.getTeamTask(m.task_id);
      const hit = !!t && ["succeeded", "failed", "cancelled", "review"].includes(t.status);
      return hit ? { hit: true, done: true } : { hit: false };
    }
    return { hit: false };
  }

  private advance(row: WakeRow, nowMs: number): { next: string | null; status: string; missed: number } {
    if (row.kind === "once") return { next: null, status: "fired", missed: 0 };
    if (row.kind === "monitor") {
      const m = JSON.parse(row.monitor_json ?? "{}") as { check_interval_seconds?: number };
      return { next: new Date(nowMs + Math.max(10, m.check_interval_seconds ?? 300) * 1000).toISOString(), status: "active", missed: 0 };
    }
    if (row.kind === "interval" && row.interval_seconds) {
      const step = row.interval_seconds * 1000;
      let next = Date.parse(row.next_wake_at!) + step; let missed = 0;
      while (next <= nowMs) { next += step; missed += 1; }
      return { next: new Date(next).toISOString(), status: "active", missed };
    }
    // daily/weekly：数错过了几个名义时刻。
    let missed = 0; let cursor = Date.parse(row.next_wake_at!);
    for (;;) {
      const n = nextCalendarWake(row.timezone, row.time_of_day!, row.kind === "weekly" ? row.weekday : null, cursor);
      if (n > nowMs) return { next: new Date(n).toISOString(), status: "active", missed };
      missed += 1; cursor = n;
      if (missed > 1000) return { next: new Date(n).toISOString(), status: "active", missed };
    }
  }

  /**
   * 启动恢复：上个进程崩在触发中途的唤醒（last_result 还停在 firing:）
   * 标 unknown。计划在认领时已经推进了，所以它不会自己再发；这条
   * 记录就是给用户看的事实——那一次可能发了也可能没发。
   */
  recover(): number {
    const result = this.store.db.prepare(
      "UPDATE wake_schedules SET last_result='unknown: 服务在触发中途崩溃或重启，这一次可能发了也可能没发，系统没自动补发', updated_at=? WHERE last_result LIKE 'firing:%'",
    ).run(this.now());
    return Number(result.changes);
  }

  /** 一轮调度。返回真触发的条数。时钟可注入，虚拟时钟测试直接调它。 */
  async tick(): Promise<{ fired: number; checked: number; emergency_stop?: boolean; global_paused?: boolean }> {
    // C6：闸关着整轮冻结，不推进任何计划。以前只有 app 的定时器查
    // 闸，POST /wakes/tick 绕得过去——一次性唤醒撞上 postMessage 的
    // 拒绝还会被标成 fired，解除后永远不会补。冻结才是对的语义：
    // 解除后按错过补一次的规矩走。
    if (new EmergencyStop(this.store).engaged()) return { fired: 0, checked: 0, emergency_stop: true };
    // 可恢复全局暂停：同样冻结而不消费唤醒计划，恢复后再按错过/去重策略补齐。
    if (new GlobalPause(this.store).paused()) return { fired: 0, checked: 0, global_paused: true };
    const ts = this.now(); const nowMs = Date.parse(ts);
    const due = this.store.db.prepare(
      "SELECT * FROM wake_schedules WHERE status='active' AND next_wake_at IS NOT NULL AND next_wake_at <= ? ORDER BY next_wake_at",
    ).all(ts) as unknown as WakeRow[];
    let fired = 0;
    for (const row of due) {
      try {
        if (row.owner_kind === "mission") {
          const mission = this.store.getMission(row.owner_id);
          if (!mission || ["archived", "completed"].includes(mission.status)) {
            this.store.db.prepare("UPDATE wake_schedules SET status='cancelled', last_result='mission_ended', updated_at=? WHERE id=?").run(ts, row.id);
            continue;
          }
          // 暂停的使命唤醒冻结不消费：触发塞进队列等恢复后立刻开跑，
          // 和「暂停真停」的承诺对不上；恢复后下一 tick 自然触发。
          if (mission.status === "paused") continue;
        }
        let nextMonitorJson = row.monitor_json;
        let monitorDone = false;
        if (row.kind === "monitor") {
          const check = this.monitorHit(row);
          if (!check.hit) {
            const a = this.advance(row, nowMs);
            this.store.db.prepare("UPDATE wake_schedules SET next_wake_at=?, last_result='monitor_no_hit', updated_at=? WHERE id=?")
              .run(a.next, ts, row.id);
            continue;
          }
          if (check.nextMonitorJson !== undefined) nextMonitorJson = check.nextMonitorJson;
          if (check.done === true) monitorDone = true;
        }
        const rawAdvance = this.advance(row, nowMs);
        const a = monitorDone ? { next: null, status: "fired", missed: 0 } : rawAdvance;
        // 迟到超过一个周期/名义时刻才算「错过」；skip 策略不补跑。
        const late = a.missed > 0;
        if (late && row.catchup === "skip") {
          const skippedTotal = a.missed + 1;
          this.store.db.prepare(
            "UPDATE wake_schedules SET next_wake_at=?, status=?, missed_count=missed_count+?, last_result=?, updated_at=? WHERE id=? AND status='active' AND next_wake_at=?",
          ).run(a.next, a.status, skippedTotal, `skipped_missed_${skippedTotal}`, ts, row.id, row.next_wake_at);
          continue;
        }
        // D10：先认领再触发。
        const claim = this.store.db.prepare(
          "UPDATE wake_schedules SET next_wake_at=?, status=?, monitor_json=?, missed_count=missed_count+?, last_result=?, updated_at=? WHERE id=? AND status='active' AND next_wake_at=?",
        ).run(a.next, a.status, nextMonitorJson, a.missed, `firing:${row.next_wake_at}`, ts, row.id, row.next_wake_at);
        if (Number(claim.changes) === 0) continue;
        let result = "fired";
        try {
          await this.fire(row, ts, a.missed);
          fired += 1;
          if (a.missed > 0) result = `fired_catchup_missed_${a.missed}`;
        } catch (error) {
          result = `failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300);
        }
        this.store.db.prepare(
          "UPDATE wake_schedules SET last_fired_at=?, last_result=?, updated_at=? WHERE id=?",
        ).run(result.startsWith("fired") ? ts : row.last_fired_at, result, ts, row.id);
      } catch (error) {
        const msg = `failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300);
        try {
          this.store.db.prepare("UPDATE wake_schedules SET last_result=?, updated_at=? WHERE id=?").run(msg, ts, row.id);
        } catch {
          // 单行异常不中断本轮其余到期唤醒。
        }
      }
    }
    return { fired, checked: due.length };
  }

  private async fire(row: WakeRow, ts: string, missed: number): Promise<void> {
    if (row.owner_kind === "mission") {
      const mission = this.store.getMission(row.owner_id);
      if (!mission || ["archived", "completed"].includes(mission.status)) throw new Error("使命已终止");
      const dedupe = `wake:${row.id}:${row.next_wake_at}`;
      if (this.store.findTriggerEventByDedupe(row.owner_id, dedupe) === undefined) {
        this.store.insertTriggerEvent({
          id: this.newId(), mission_id: row.owner_id,
          kind: row.kind === "monitor" ? "monitor" : "timer", source: "wake_schedule",
          dedupe_key: dedupe,
          payload_json: JSON.stringify({ wake_id: row.id, reason: row.reason, prompt: row.prompt, missed, scheduled_for: row.next_wake_at }),
          status: "pending", cycle_id: null, received_at: ts, processed_at: null,
        });
      }
      if (mission.status === "sleeping") this.store.updateMission(row.owner_id, { status: "ready", updated_at: ts });
      return;
    }
    if (row.owner_kind === "session") {
      const prompt = row.prompt ?? row.reason ?? "到你排的唤醒时间了，看一下现在的情况。";
      await this.runtime.postMessage(row.owner_id,
        `[NexusCore 唤醒${missed > 0 ? `，期间错过了 ${missed} 次，只补这一次` : ""}] ${prompt}`,
        { entry: "scheduled_wake" });
      return;
    }
    // system：只记结果（比如摘要生成由 B15 的 digest 按需算），不调模型。
  }

  /**
   * B14 没做之前的诚实口径（无条件 P1）：关掉 NexusCore，使命和
   * 唤醒都会停。界面、CLI 和摘要都读这一份，别各写各的。
   */
  runtimePresence(): Record<string, unknown> {
    const activeMissions = this.store.listMissions({}).filter((m) => !["archived", "completed", "draft"].includes(m.status));
    const wakes = this.list({ status: "active" });
    const next = wakes.find((w) => w.next_wake_at)?.next_wake_at ?? null;
    const base: Record<string, unknown> = {
      background_service: false,
      tray: false,
      autostart: false,
      tray_status: "pending_decision",
      autostart_status: "pending_decision",
      clean_shutdown: true,
      misfire_policy: "catchup_once_or_skip_with_dedupe",
      active_missions: activeMissions.length,
      active_wakes: wakes.length,
      next_wake_at: next,
      warning: localized(loc(
        "NexusCore 现在没有后台服务和托盘（等拍板）：关掉窗口或退出程序，使命、团队和定时唤醒都会停，在跑的子进程会被干净取消不留孤儿。下次打开时错过的唤醒按策略只补一次并去重记数，或直接跳过。想让它夜里干活，就得让程序一直开着。",
        "NexusCore has no background service or tray yet (pending decision): closing the window or quitting stops missions, teams, and scheduled wakes, and active child processes are cancelled cleanly with no orphans. On reopen, missed wakes follow the misfire policy (catch up once with dedupe, or skip). To let it work overnight, keep the program open.",
      )),
    };
    return this.presenceOverlay ? { ...base, ...this.presenceOverlay() } : base;
  }
}
