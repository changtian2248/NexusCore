/**
 * 9.1：额度中心后端。
 *
 * 解决青柠实际撞上的痛点：
 * - 统一展示各供应商/账号/实例的额度窗口用量，并如实标注来源
 *   （official / manual / estimated / unknown，绝不把推算或未知装成官方）。
 * - 记录冷却状态与倒计时，把受影响且未动手的排队项挂起（session_queue /
 *   team_deliveries / wake_schedules），与备份恢复产生的 held 隔离。
 * - 冷却到期且非紧急停止时，自动解除挂起并触发队列续跑，无需人工点“继续”。
 */
import { randomUUID } from "node:crypto";
import {
  ERROR_CODES,
  loc,
  quotaCenterSnapshotSchema,
  type EnterCooldownBody,
  type QuotaCenterSnapshot,
  type QuotaCenterSource,
  type QuotaCooldown,
  type QuotaWindowStatus,
  type UpsertQuotaWindowBody,
} from "@nexuscore/contracts";
import { breakerKeyOf, type BreakerState, type CircuitBreakers } from "../adapters/common/breaker.js";
import type { Store } from "../db.js";
import { HttpError } from "../errors.js";
import { localized } from "../locale.js";
import type { ProviderService } from "../providers/service.js";
import { EmergencyStop } from "../security/emergency-stop.js";
import { GlobalPause } from "../desktop/global-pause.js";
import { periodWindow } from "./ledger.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

interface WindowRow {
  id: string;
  provider_id: string;
  account_id: string | null;
  instance_id: string | null;
  harness: string | null;
  label: string;
  window_kind: QuotaWindowStatus["window_kind"];
  custom_minutes: number | null;
  unit: QuotaWindowStatus["unit"];
  limit_value: number | null;
  used_value: number | null;
  source: QuotaCenterSource;
  source_detail: string | null;
  resets_at: string | null;
  observed_at: string | null;
  created_at: string;
  updated_at: string;
}

interface CooldownRow {
  id: string;
  breaker_key: string;
  harness: string;
  instance_id: string | null;
  provider_id: string | null;
  state: QuotaCooldown["state"];
  source: QuotaCenterSource;
  reason: string;
  started_at: string;
  until_at: string;
  auto_resume: number;
  resumed_at: string | null;
  resumed_summary_json: string | null;
  updated_at: string;
}

interface HoldRow {
  id: string;
  cooldown_id: string;
  target_kind: "session_queue" | "team_delivery" | "wake";
  target_id: string;
  session_id: string | null;
  created_at: string;
  released_at: string | null;
}

export interface QuotaCenterOptions {
  store: Store;
  providers?: ProviderService | null;
  breakers: CircuitBreakers;
  emergencyStop?: EmergencyStop;
  resumeSessionQueue?: (sessionId: string) => Promise<unknown>;
  onCooldownEvent?: (event: { kind: "entered" | "resumed" | "cleared"; cooldown: QuotaCooldown }) => void;
  now?: () => number;
  newId?: () => string;
}

export interface QuotaTickResult {
  checked_at: string;
  emergency_stop: boolean;
  global_paused?: boolean;
  resumed_cooldowns: number;
  session_queue_resumed: number;
  team_deliveries_released: number;
  wakes_resumed: number;
  sessions_triggered: string[];
  details: Array<{
    cooldown_id: string;
    breaker_key: string;
    session_queue_resumed: number;
    team_deliveries_released: number;
    wakes_resumed: number;
  }>;
}

function durationMsOf(kind: QuotaWindowStatus["window_kind"], customMinutes: number | null): number | null {
  switch (kind) {
    case "five_hours":
      return 5 * HOUR_MS;
    case "day":
      return DAY_MS;
    case "week":
      return 7 * DAY_MS;
    case "custom":
      return customMinutes !== null ? customMinutes * 60_000 : null;
    default:
      return null;
  }
}

function windowBounds(
  kind: QuotaWindowStatus["window_kind"],
  customMinutes: number | null,
  resetsAt: string | null,
  nowMs: number,
): { start: string; end: string } {
  const nowIso = new Date(nowMs).toISOString();
  const dur = durationMsOf(kind, customMinutes);
  if (resetsAt !== null && Number.isFinite(Date.parse(resetsAt))) {
    const end = Date.parse(resetsAt);
    if (dur !== null) return { start: new Date(end - dur).toISOString(), end: new Date(end).toISOString() };
    const d = new Date(end);
    const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes());
    return { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
  }
  if (kind === "day") return periodWindow("daily", nowIso);
  if (kind === "week") return periodWindow("weekly", nowIso);
  if (kind === "month") return periodWindow("monthly", nowIso);
  const span = dur ?? 5 * HOUR_MS;
  const start = Math.floor(nowMs / span) * span;
  return { start: new Date(start).toISOString(), end: new Date(start + span).toISOString() };
}

function mapProviderSource(source: string): QuotaCenterSource {
  if (source === "official") return "official";
  if (source === "user_entered") return "manual";
  return "unknown";
}

function remainingSeconds(untilAt: string | null, nowMs: number): number {
  if (!untilAt) return 0;
  const ts = Date.parse(untilAt);
  if (!Number.isFinite(ts) || ts <= nowMs) return 0;
  return Math.ceil((ts - nowMs) / 1000);
}

export class QuotaCenterService {
  private readonly store: Store;
  private readonly providers: ProviderService | null;
  private readonly breakers: CircuitBreakers;
  private readonly emergencyStop: EmergencyStop;
  private readonly resumeSessionQueue: ((sessionId: string) => Promise<unknown>) | null;
  private readonly onCooldownEvent: QuotaCenterOptions["onCooldownEvent"] | null;
  private readonly now: () => number;
  private readonly newId: () => string;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;

  constructor(options: QuotaCenterOptions) {
    this.store = options.store;
    this.providers = options.providers ?? null;
    this.breakers = options.breakers;
    this.emergencyStop = options.emergencyStop ?? new EmergencyStop(options.store);
    this.resumeSessionQueue = options.resumeSessionQueue ?? null;
    this.onCooldownEvent = options.onCooldownEvent ?? null;
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? (() => randomUUID());
  }

  start(intervalMs = 15_000): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => {
      void this.tick().catch(() => undefined);
    }, intervalMs);
    if (typeof this.timer.unref === "function") this.timer.unref();
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private ledgerTokensFor(
    match: { providerId?: string | null; instanceId?: string | null; harness?: string | null },
    windowStart: string,
    windowEnd: string,
  ): number {
    const clauses = ["status = 'settled'", "usage_source != 'simulated'", "created_at >= ?", "created_at < ?"];
    const params: Array<string | number> = [windowStart, windowEnd];
    if (match.instanceId) {
      clauses.push("instance_id = ?");
      params.push(match.instanceId);
    } else if (match.providerId) {
      clauses.push("provider_id = ?");
      params.push(match.providerId);
      if (match.harness) {
        clauses.push("harness = ?");
        params.push(match.harness);
      }
    } else if (match.harness) {
      clauses.push("harness = ?");
      params.push(match.harness);
    } else {
      return 0;
    }
    const row = this.store.db
      .prepare(`SELECT COALESCE(SUM(COALESCE(settled_tokens, 0)), 0) AS total FROM usage_receipts WHERE ${clauses.join(" AND ")}`)
      .get(...params) as { total: number };
    return Number(row.total ?? 0);
  }

  private activeHoldCount(cooldownId: string): number {
    const row = this.store.db
      .prepare("SELECT COUNT(*) AS n FROM quota_cooldown_holds WHERE cooldown_id = ? AND released_at IS NULL")
      .get(cooldownId) as { n: number };
    return Number(row.n ?? 0);
  }

  private cooldownView(row: CooldownRow, nowMs: number): QuotaCooldown {
    let summary: Record<string, unknown> | null = null;
    if (row.resumed_summary_json) {
      try {
        summary = JSON.parse(row.resumed_summary_json) as Record<string, unknown>;
      } catch {
        summary = null;
      }
    }
    return {
      id: row.id,
      breaker_key: row.breaker_key,
      harness: row.harness,
      instance_id: row.instance_id,
      provider_id: row.provider_id,
      state: row.state,
      source: row.source,
      reason: row.reason,
      started_at: row.started_at,
      until_at: row.until_at,
      remaining_seconds: row.state === "active" ? remainingSeconds(row.until_at, nowMs) : 0,
      auto_resume: row.auto_resume === 1,
      paused_items_count: this.activeHoldCount(row.id),
      resumed_at: row.resumed_at,
      resumed_summary: summary,
    };
  }

  private matchingCooldownFor(
    active: CooldownRow[],
    target: { instance_id?: string | null; provider_id?: string | null; harness?: string | null },
  ): CooldownRow | null {
    return (
      active.find(
        (c) =>
          (target.instance_id && c.instance_id === target.instance_id) ||
          (target.provider_id && !c.instance_id && c.provider_id === target.provider_id) ||
          (target.harness && !c.instance_id && !c.provider_id && c.harness === target.harness),
      ) ?? null
    );
  }

  /** 列出全部额度窗口（手工/官方记录 + 订阅账号窗口 + 账本推算窗口），每条标清来源。 */
  listWindows(): QuotaWindowStatus[] {
    const nowMs = this.now();
    const activeCooldowns = this.store.db
      .prepare("SELECT * FROM quota_cooldowns WHERE state = 'active' ORDER BY until_at ASC")
      .all() as unknown as CooldownRow[];
    const rows = this.store.db
      .prepare("SELECT * FROM quota_center_windows ORDER BY provider_id ASC, window_kind ASC, updated_at DESC")
      .all() as unknown as WindowRow[];

    const out: QuotaWindowStatus[] = [];
    const coveredKeys = new Set<string>();

    for (const row of rows) {
      const bounds = windowBounds(row.window_kind, row.custom_minutes, row.resets_at, nowMs);
      let used = row.used_value;
      let source: QuotaCenterSource = row.source;
      let sourceDetail = row.source_detail;
      if (used === null && row.unit === "tokens") {
        const estimated = this.ledgerTokensFor(
          { providerId: row.provider_id, instanceId: row.instance_id, harness: row.harness },
          bounds.start,
          bounds.end,
        );
        used = estimated;
        source = row.limit_value !== null ? "estimated" : "unknown";
        sourceDetail = localized(
          loc("未提供官方/手填已用，按账本已结算收据推算", "No official/manual usage provided; estimated from settled ledger receipts"),
        );
      }
      const remaining = row.limit_value !== null && used !== null ? Math.max(0, row.limit_value - used) : null;
      const cd = this.matchingCooldownFor(activeCooldowns, {
        instance_id: row.instance_id,
        provider_id: row.provider_id,
        harness: row.harness,
      });
      coveredKeys.add(`${row.provider_id}:${row.instance_id ?? "-"}:${row.harness ?? "unknown"}`);
      out.push({
        id: row.id,
        provider_id: row.provider_id,
        account_id: row.account_id,
        instance_id: row.instance_id,
        harness: row.harness,
        label: row.label,
        window_kind: row.window_kind,
        custom_minutes: row.custom_minutes,
        unit: row.unit,
        limit: row.limit_value,
        used,
        remaining,
        source,
        source_detail: sourceDetail,
        window_start: bounds.start,
        window_end: bounds.end,
        resets_at: row.resets_at ?? bounds.end,
        observed_at: row.observed_at,
        cooldown_active: cd !== null,
        cooldown_reason: cd?.reason ?? null,
        cooldown_until: cd?.until_at ?? null,
        remaining_seconds: cd ? remainingSeconds(cd.until_at, nowMs) : null,
        paused_items_count: cd ? this.activeHoldCount(cd.id) : 0,
        editable: true,
      });
    }

    // 合并既有 A4 订阅账号窗口，避免两套账号数据脱节。
    if (this.providers !== null) {
      for (const account of this.providers.listSubscriptionAccounts()) {
        for (let i = 0; i < account.windows.length; i += 1) {
          const w = account.windows[i]!;
          const bounds = windowBounds(w.kind, w.custom_minutes, w.resets_at, nowMs);
          let source = mapProviderSource(w.source);
          let used = w.observed_used;
          let detail = w.note;
          if (used === null && w.unit === "tokens") {
            used = this.ledgerTokensFor({ providerId: account.provider_id, harness: account.harness }, bounds.start, bounds.end);
            source = "estimated";
            detail = localized(loc("订阅账号未填已用，按账本已结算收据推算", "Subscription window lacks observed usage; estimated from settled ledger receipts"));
          }
          const remaining = w.limit !== null && used !== null ? Math.max(0, w.limit - used) : null;
          const cd = this.matchingCooldownFor(activeCooldowns, {
            provider_id: account.provider_id,
            harness: account.harness,
          });
          coveredKeys.add(`${account.provider_id}:-:${account.harness}`);
          out.push({
            id: `acct:${account.id}:${i}`,
            provider_id: account.provider_id,
            account_id: account.id,
            instance_id: null,
            harness: account.harness,
            label: `${account.name} (${w.kind})`,
            window_kind: w.kind,
            custom_minutes: w.custom_minutes,
            unit: w.unit,
            limit: w.limit,
            used,
            remaining,
            source,
            source_detail: detail,
            window_start: bounds.start,
            window_end: bounds.end,
            resets_at: w.resets_at ?? bounds.end,
            observed_at: w.observed_at,
            cooldown_active: cd !== null,
            cooldown_reason: cd?.reason ?? null,
            cooldown_until: cd?.until_at ?? null,
            remaining_seconds: cd ? remainingSeconds(cd.until_at, nowMs) : null,
            paused_items_count: cd ? this.activeHoldCount(cd.id) : 0,
            editable: false,
          });
        }
      }
    }

    // 账本里有实耗但没有任何窗口登记的执行器/供应商：诚实标 estimated（无上限未知）。
    const boundsDay = periodWindow("daily", new Date(nowMs).toISOString());
    const recentUsage = this.store.db
      .prepare(
        `SELECT COALESCE(provider_id, '') AS provider_id, COALESCE(instance_id, '') AS instance_id,
                COALESCE(harness, 'unknown') AS harness,
                COALESCE(SUM(COALESCE(settled_tokens, 0)), 0) AS total
         FROM usage_receipts
         WHERE status = 'settled' AND usage_source != 'simulated' AND created_at >= ?
         GROUP BY provider_id, instance_id, harness`,
      )
      .all(boundsDay.start) as unknown as Array<{ provider_id: string; instance_id: string; harness: string; total: number }>;
    for (const u of recentUsage) {
      const pid = u.provider_id || `harness:${u.harness}`;
      const key = `${pid}:${u.instance_id || "-"}:${u.harness}`;
      if (coveredKeys.has(key)) continue;
      const cd = this.matchingCooldownFor(activeCooldowns, {
        instance_id: u.instance_id || null,
        provider_id: u.provider_id || null,
        harness: u.harness,
      });
      out.push({
        id: `est:${u.harness}:${u.instance_id || u.provider_id || "default"}`,
        provider_id: pid,
        account_id: null,
        instance_id: u.instance_id || null,
        harness: u.harness,
        label: `${u.harness} (daily ledger)`,
        window_kind: "day",
        custom_minutes: null,
        unit: "tokens",
        limit: null,
        used: Number(u.total),
        remaining: null,
        source: "estimated",
        source_detail: localized(loc("未配置窗口上限，当日消耗由全局账本收据推算", "No quota window configured; daily usage estimated from settled ledger receipts")),
        window_start: boundsDay.start,
        window_end: boundsDay.end,
        resets_at: boundsDay.end,
        observed_at: new Date(nowMs).toISOString(),
        cooldown_active: cd !== null,
        cooldown_reason: cd?.reason ?? null,
        cooldown_until: cd?.until_at ?? null,
        remaining_seconds: cd ? remainingSeconds(cd.until_at, nowMs) : null,
        paused_items_count: cd ? this.activeHoldCount(cd.id) : 0,
        editable: false,
      });
    }

    // 活跃冷却但没有任何窗口的行：补一行 unknown 来源，确保“谁在冷却、还剩多久”永远看得见。
    for (const cd of activeCooldowns) {
      const pid = cd.provider_id ?? `harness:${cd.harness}`;
      const exists = out.some(
        (w) =>
          (cd.instance_id !== null && w.instance_id === cd.instance_id) ||
          (cd.instance_id === null && w.harness === cd.harness && w.provider_id === pid),
      );
      if (exists) continue;
      out.push({
        id: `cd:${cd.id}`,
        provider_id: pid,
        account_id: null,
        instance_id: cd.instance_id,
        harness: cd.harness,
        label: `${cd.harness} (cooldown)`,
        window_kind: "custom",
        custom_minutes: null,
        unit: "tokens",
        limit: null,
        used: null,
        remaining: null,
        source: "unknown",
        source_detail: localized(loc("正在冷却，但还没有登记窗口额度上限或已用量", "Cooling down, with no quota limit or usage recorded yet")),
        window_start: cd.started_at,
        window_end: cd.until_at,
        resets_at: cd.until_at,
        observed_at: cd.started_at,
        cooldown_active: true,
        cooldown_reason: cd.reason,
        cooldown_until: cd.until_at,
        remaining_seconds: remainingSeconds(cd.until_at, nowMs),
        paused_items_count: this.activeHoldCount(cd.id),
        editable: false,
      });
    }

    return out;
  }

  listCooldowns(limit = 50): QuotaCooldown[] {
    const nowMs = this.now();
    const rows = this.store.db
      .prepare("SELECT * FROM quota_cooldowns ORDER BY CASE state WHEN 'active' THEN 0 ELSE 1 END, until_at ASC LIMIT ?")
      .all(Math.max(1, Math.min(200, limit))) as unknown as CooldownRow[];
    return rows.map((r) => this.cooldownView(r, nowMs));
  }

  snapshot(): QuotaCenterSnapshot {
    const nowMs = this.now();
    const windows = this.listWindows();
    const cooldowns = this.listCooldowns();
    const summary = { official: 0, manual: 0, estimated: 0, unknown: 0 };
    for (const w of windows) summary[w.source] += 1;
    const activeRow = this.store.db
      .prepare("SELECT COUNT(*) AS n FROM quota_cooldowns WHERE state = 'active'")
      .get() as { n: number };
    const activeCooldownCount = Number(activeRow.n ?? 0);
    const pausedRow = this.store.db
      .prepare("SELECT COUNT(*) AS n FROM quota_cooldown_holds WHERE released_at IS NULL")
      .get() as { n: number };
    return quotaCenterSnapshotSchema.parse({
      generated_at: new Date(nowMs).toISOString(),
      windows,
      cooldowns,
      active_cooldown_count: activeCooldownCount,
      paused_queue_count: Number(pausedRow.n ?? 0),
      summary_by_source: summary,
    });
  }

  upsertWindow(body: UpsertQuotaWindowBody): QuotaWindowStatus {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const id = body.id ?? this.newId();
    const existing = this.store.db.prepare("SELECT created_at FROM quota_center_windows WHERE id = ?").get(id) as
      | { created_at: string }
      | undefined;
    const label = body.label ?? `${body.provider_id} (${body.window_kind})`;
    const limitVal = body.limit ?? null;
    const usedVal = body.used ?? null;
    const observedAt = usedVal !== null || limitVal !== null ? nowIso : null;
    const source: QuotaCenterSource =
      usedVal === null && limitVal === null && body.source !== "official" ? "unknown" : body.source;

    if (existing) {
      this.store.db
        .prepare(
          `UPDATE quota_center_windows
           SET provider_id=?, account_id=?, instance_id=?, harness=?, label=?, window_kind=?,
               custom_minutes=?, unit=?, limit_value=?, used_value=?, source=?, source_detail=?,
               resets_at=?, observed_at=?, updated_at=?
           WHERE id=?`,
        )
        .run(
          body.provider_id,
          body.account_id ?? null,
          body.instance_id ?? null,
          body.harness ?? null,
          label,
          body.window_kind,
          body.custom_minutes ?? null,
          body.unit,
          limitVal,
          usedVal,
          source,
          body.source_detail ?? null,
          body.resets_at ?? null,
          observedAt,
          nowIso,
          id,
        );
    } else {
      this.store.db
        .prepare(
          `INSERT INTO quota_center_windows
             (id, provider_id, account_id, instance_id, harness, label, window_kind, custom_minutes,
              unit, limit_value, used_value, source, source_detail, resets_at, observed_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          body.provider_id,
          body.account_id ?? null,
          body.instance_id ?? null,
          body.harness ?? null,
          label,
          body.window_kind,
          body.custom_minutes ?? null,
          body.unit,
          limitVal,
          usedVal,
          source,
          body.source_detail ?? null,
          body.resets_at ?? null,
          observedAt,
          nowIso,
          nowIso,
        );
    }
    const found = this.listWindows().find((w) => w.id === id);
    if (!found) throw new Error(`quota window ${id} missing after upsert`);
    return found;
  }

  deleteWindow(id: string): void {
    const res = this.store.db.prepare("DELETE FROM quota_center_windows WHERE id = ?").run(id);
    if (Number(res.changes) === 0) {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc(`额度窗口不存在：${id}`, `Quota window doesn't exist: ${id}`),
        loc("用 quota windows 查看可编辑窗口 id（acct:/est:/cd: 前缀为只读聚合行）", "Check editable window ids with `quota windows` (acct:/est:/cd: rows are read-only aggregates)"),
      );
    }
  }

  /** 进入冷却并自动挂起受影响的排队项（与备份恢复的 held 区分开，互不干扰）。 */
  enterCooldown(body: EnterCooldownBody): QuotaCooldown {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const untilMs = body.until_at
      ? Date.parse(body.until_at)
      : nowMs + (body.duration_seconds ?? 3600) * 1000;
    if (!Number.isFinite(untilMs) || untilMs <= nowMs) {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("until_at 必须是晚于当前时间的有效时间", "until_at must be a valid timestamp in the future"),
        loc("传未来的 ISO 时间字符串或 duration_seconds 正整数", "Pass a future ISO timestamp or a positive integer duration_seconds"),
      );
    }
    const untilIso = new Date(untilMs).toISOString();
    const instanceId = body.instance_id ?? null;
    const providerId = body.provider_id ?? null;
    const breakerKey = breakerKeyOf({ harness: body.harness, instance_id: instanceId, provider_id: providerId });
    const reason = body.reason ?? localized(loc(`${body.harness} 进入额度冷却`, `${body.harness} entered quota cooldown`));

    // 若同一 breaker_key 已有活跃冷却，更新到新的截止时间，不造重复行。
    const existing = this.store.db
      .prepare("SELECT * FROM quota_cooldowns WHERE breaker_key = ? AND state = 'active' LIMIT 1")
      .get(breakerKey) as unknown as CooldownRow | undefined;

    const id = existing?.id ?? this.newId();
    if (existing) {
      this.store.db
        .prepare("UPDATE quota_cooldowns SET source=?, reason=?, until_at=?, auto_resume=?, updated_at=? WHERE id=?")
        .run(body.source, reason, untilIso, body.auto_resume ? 1 : 0, nowIso, id);
    } else {
      this.store.db
        .prepare(
          `INSERT INTO quota_cooldowns
             (id, breaker_key, harness, instance_id, provider_id, state, source, reason,
              started_at, until_at, auto_resume, resumed_at, resumed_summary_json, updated_at)
           VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, NULL, NULL, ?)`,
        )
        .run(id, breakerKey, body.harness, instanceId, providerId, body.source, reason, nowIso, untilIso, body.auto_resume ? 1 : 0, nowIso);
    }

    this.holdMatchingItems(id, { harness: body.harness, instanceId, providerId }, untilIso, nowIso);
    const row = this.store.db.prepare("SELECT * FROM quota_cooldowns WHERE id = ?").get(id) as unknown as CooldownRow;
    const view = this.cooldownView(row, nowMs);
    this.onCooldownEvent?.({ kind: "entered", cooldown: view });
    return view;
  }

  /** 当断路器因限流或额度耗尽打开时自动登记冷却与挂起记录。 */
  onBreakerOpened(state: BreakerState): QuotaCooldown | null {
    if (state.state !== "open") return null;
    if (state.last_class !== "rate_limited" && state.last_class !== "quota_exhausted") return null;
    if (!state.recover_at) return null;
    return this.enterCooldown({
      harness: state.harness,
      instance_id: state.instance_id,
      provider_id: state.provider_id,
      source: "estimated",
      reason: state.reason ?? state.last_class,
      until_at: state.recover_at,
      auto_resume: true,
    });
  }

  private matchesSession(
    sessionId: string,
    target: { harness: string; instanceId: string | null; providerId: string | null },
  ): boolean {
    const row = this.store.db
      .prepare("SELECT harness FROM sessions WHERE id = ?")
      .get(sessionId) as { harness: string } | undefined;
    if (!row || row.harness !== target.harness) return false;
    if (target.instanceId !== null && this.providers !== null) {
      const bound = this.providers.instanceForSession(sessionId);
      if (bound !== target.instanceId) return false;
    }
    return true;
  }

  private holdMatchingItems(
    cooldownId: string,
    target: { harness: string; instanceId: string | null; providerId: string | null },
    untilIso: string,
    nowIso: string,
  ): void {
    const holdMarker = `cooldown:${cooldownId}:${untilIso}`;
    const already = new Set(
      (
        this.store.db
          .prepare("SELECT target_kind || ':' || target_id AS k FROM quota_cooldown_holds WHERE cooldown_id = ? AND released_at IS NULL")
          .all(cooldownId) as unknown as Array<{ k: string }>
      ).map((r) => r.k),
    );

    const queued = this.store.db
      .prepare("SELECT id, session_id FROM session_queue WHERE status = 'queued'")
      .all() as unknown as Array<{ id: string; session_id: string }>;
    for (const q of queued) {
      if (already.has(`session_queue:${q.id}`)) continue;
      if (!this.matchesSession(q.session_id, target)) continue;
      this.store.db
        .prepare("UPDATE session_queue SET status = 'held', last_error = ?, updated_at = ? WHERE id = ? AND status = 'queued'")
        .run(holdMarker, nowIso, q.id);
      this.store.db
        .prepare(
          "INSERT INTO quota_cooldown_holds (id, cooldown_id, target_kind, target_id, session_id, created_at, released_at) VALUES (?, ?, 'session_queue', ?, ?, ?, NULL)",
        )
        .run(this.newId(), cooldownId, q.id, q.session_id, nowIso);
    }

    const pendingDeliveries = this.store.db
      .prepare(
        `SELECT d.id, m.session_id, m.harness_id, m.instance_id
         FROM team_deliveries d
         JOIN team_members m ON m.id = d.recipient_member_id
         WHERE d.status = 'pending' AND m.removed_at IS NULL`,
      )
      .all() as unknown as Array<{ id: string; session_id: string; harness_id: string; instance_id: string | null }>;
    for (const d of pendingDeliveries) {
      if (already.has(`team_delivery:${d.id}`)) continue;
      if (d.harness_id !== target.harness) continue;
      if (target.instanceId !== null && d.instance_id !== target.instanceId) continue;
      this.store.db
        .prepare("UPDATE team_deliveries SET next_attempt_at = ? WHERE id = ? AND status = 'pending'")
        .run(untilIso, d.id);
      this.store.db
        .prepare(
          "INSERT INTO quota_cooldown_holds (id, cooldown_id, target_kind, target_id, session_id, created_at, released_at) VALUES (?, ?, 'team_delivery', ?, ?, ?, NULL)",
        )
        .run(this.newId(), cooldownId, d.id, d.session_id, nowIso);
    }

    const wakes = this.store.db
      .prepare("SELECT id, owner_id, next_wake_at FROM wake_schedules WHERE status = 'active' AND owner_kind = 'session' AND next_wake_at IS NOT NULL")
      .all() as unknown as Array<{ id: string; owner_id: string; next_wake_at: string }>;
    for (const w of wakes) {
      if (already.has(`wake:${w.id}`)) continue;
      if (Date.parse(w.next_wake_at) > Date.parse(untilIso)) continue;
      if (!this.matchesSession(w.owner_id, target)) continue;
      this.store.db
        .prepare("UPDATE wake_schedules SET status = 'paused', updated_at = ? WHERE id = ? AND status = 'active'")
        .run(nowIso, w.id);
      this.store.db
        .prepare(
          "INSERT INTO quota_cooldown_holds (id, cooldown_id, target_kind, target_id, session_id, created_at, released_at) VALUES (?, ?, 'wake', ?, ?, ?, NULL)",
        )
        .run(this.newId(), cooldownId, w.id, w.owner_id, nowIso);
    }
  }

  private async releaseCooldown(
    row: CooldownRow,
    targetState: "resumed" | "cleared",
    nowIso: string,
  ): Promise<{
    session_queue_resumed: number;
    team_deliveries_released: number;
    wakes_resumed: number;
    sessions_triggered: string[];
  }> {
    this.breakers.reset(row.breaker_key);
    const holds = this.store.db
      .prepare("SELECT * FROM quota_cooldown_holds WHERE cooldown_id = ? AND released_at IS NULL")
      .all(row.id) as unknown as HoldRow[];

    let queueResumed = 0;
    let deliveriesReleased = 0;
    let wakesResumed = 0;
    const sessionsToDrain = new Set<string>();
    const markerPrefix = `cooldown:${row.id}:`;

    this.store.transaction(() => {
      for (const h of holds) {
        if (h.target_kind === "session_queue") {
          const res = this.store.db
            .prepare(
              "UPDATE session_queue SET status = 'queued', last_error = NULL, updated_at = ? WHERE id = ? AND status = 'held' AND last_error LIKE ?",
            )
            .run(nowIso, h.target_id, `${markerPrefix}%`);
          if (Number(res.changes) > 0) {
            queueResumed += 1;
            if (h.session_id) sessionsToDrain.add(h.session_id);
          }
        } else if (h.target_kind === "team_delivery") {
          const res = this.store.db
            .prepare("UPDATE team_deliveries SET next_attempt_at = ? WHERE id = ? AND status = 'pending'")
            .run(nowIso, h.target_id);
          if (Number(res.changes) > 0) deliveriesReleased += 1;
        } else if (h.target_kind === "wake") {
          const res = this.store.db
            .prepare("UPDATE wake_schedules SET status = 'active', next_wake_at = ?, updated_at = ? WHERE id = ? AND status = 'paused'")
            .run(nowIso, nowIso, h.target_id);
          if (Number(res.changes) > 0) wakesResumed += 1;
        }
        this.store.db.prepare("UPDATE quota_cooldown_holds SET released_at = ? WHERE id = ?").run(nowIso, h.id);
      }
      const summary = {
        session_queue_resumed: queueResumed,
        team_deliveries_released: deliveriesReleased,
        wakes_resumed: wakesResumed,
        sessions_triggered: [...sessionsToDrain],
      };
      this.store.db
        .prepare("UPDATE quota_cooldowns SET state = ?, resumed_at = ?, resumed_summary_json = ?, updated_at = ? WHERE id = ?")
        .run(targetState, nowIso, JSON.stringify(summary), nowIso, row.id);
    });

    const triggered: string[] = [];
    if (this.resumeSessionQueue) {
      for (const sid of sessionsToDrain) {
        try {
          await this.resumeSessionQueue(sid);
          triggered.push(sid);
        } catch {
          // 单个会话续跑失败不影响其它会话；队列行保持 queued/failed 由 runtime 负责。
        }
      }
    }

    const updated = this.store.db.prepare("SELECT * FROM quota_cooldowns WHERE id = ?").get(row.id) as unknown as CooldownRow;
    this.onCooldownEvent?.({
      kind: targetState === "cleared" ? "cleared" : "resumed",
      cooldown: this.cooldownView(updated, this.now()),
    });

    return {
      session_queue_resumed: queueResumed,
      team_deliveries_released: deliveriesReleased,
      wakes_resumed: wakesResumed,
      sessions_triggered: triggered,
    };
  }

  /** 手动提前解除冷却并续跑受挂起项。 */
  async clearCooldown(id: string): Promise<{ cooldown: QuotaCooldown; released: Record<string, unknown> }> {
    const row = this.store.db.prepare("SELECT * FROM quota_cooldowns WHERE id = ?").get(id) as unknown as CooldownRow | undefined;
    if (!row) {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc(`冷却记录不存在：${id}`, `Cooldown record doesn't exist: ${id}`),
        loc("用 quota cooldowns 查看当前冷却记录", "Check cooldown records with `quota cooldowns`"),
      );
    }
    if (row.state !== "active") {
      return { cooldown: this.cooldownView(row, this.now()), released: { already_released: true } };
    }
    const nowIso = new Date(this.now()).toISOString();
    const released = await this.releaseCooldown(row, "cleared", nowIso);
    const updated = this.store.db.prepare("SELECT * FROM quota_cooldowns WHERE id = ?").get(id) as unknown as CooldownRow;
    return { cooldown: this.cooldownView(updated, this.now()), released };
  }

  /** 检查到期冷却并自动解除暂停、续跑排队任务。紧急停止或全局暂停按下时保持冻结。 */
  async tick(): Promise<QuotaTickResult> {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    if (this.emergencyStop.engaged()) {
      return {
        checked_at: nowIso,
        emergency_stop: true,
        resumed_cooldowns: 0,
        session_queue_resumed: 0,
        team_deliveries_released: 0,
        wakes_resumed: 0,
        sessions_triggered: [],
        details: [],
      };
    }
    if (new GlobalPause(this.store).paused()) {
      return {
        checked_at: nowIso,
        emergency_stop: false,
        global_paused: true,
        resumed_cooldowns: 0,
        session_queue_resumed: 0,
        team_deliveries_released: 0,
        wakes_resumed: 0,
        sessions_triggered: [],
        details: [],
      };
    }
    if (this.ticking) {
      return {
        checked_at: nowIso,
        emergency_stop: false,
        resumed_cooldowns: 0,
        session_queue_resumed: 0,
        team_deliveries_released: 0,
        wakes_resumed: 0,
        sessions_triggered: [],
        details: [],
      };
    }
    this.ticking = true;
    try {
      const due = this.store.db
        .prepare("SELECT * FROM quota_cooldowns WHERE state = 'active' AND auto_resume = 1 AND until_at <= ? ORDER BY until_at ASC")
        .all(nowIso) as unknown as CooldownRow[];
      const details: QuotaTickResult["details"] = [];
      let totalQueue = 0;
      let totalDeliv = 0;
      let totalWakes = 0;
      const sessionsTriggered: string[] = [];

      for (const row of due) {
        const res = await this.releaseCooldown(row, "resumed", nowIso);
        totalQueue += res.session_queue_resumed;
        totalDeliv += res.team_deliveries_released;
        totalWakes += res.wakes_resumed;
        sessionsTriggered.push(...res.sessions_triggered);
        details.push({
          cooldown_id: row.id,
          breaker_key: row.breaker_key,
          session_queue_resumed: res.session_queue_resumed,
          team_deliveries_released: res.team_deliveries_released,
          wakes_resumed: res.wakes_resumed,
        });
      }

      return {
        checked_at: nowIso,
        emergency_stop: false,
        resumed_cooldowns: due.length,
        session_queue_resumed: totalQueue,
        team_deliveries_released: totalDeliv,
        wakes_resumed: totalWakes,
        sessions_triggered: sessionsTriggered,
        details,
      };
    } finally {
      this.ticking = false;
    }
  }
}
