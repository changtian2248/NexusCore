/**
 * 接缝 4（第二阶段合并）：A4 的额度池供给翻译成 B 线闸的 QuotaSupply。
 *
 * 两边各定了一份窗口形状，这不是重复，是分工：A4 的
 * SubscriptionQuotaWindow 是账号观测值（单位可以是百分比、请求数、
 * 美元，带观测时间和来源），B 的 QuotaWindow 是账本池窗口（只有
 * token，边界算好，闸按 [start,end) 汇总）。翻译规则：
 *
 * - 只有 token 单位且每个账号都填了总量的窗口才设硬上限（多账号
 *   同类窗口求和）。百分比窗口绝不折算 token——官方没给总量，
 *   折出来就是编数。它仍然生成一个无上限窗口，让收据打上池标签
 *   记账，观测值进 subscription_usage 快照供界面显示。
 * - 观测已用不整笔当「账本外消耗」：观测值包含 NexusCore 自己
 *   跑的量，整笔加上去就是双记。账本外 = max(0, 观测 - 窗口内
 *   账本已结算)。观测越旧这个差越不可信，所以来源如实带上，
 *   unknown 来源的观测不参与护栏。
 * - 窗口边界：有未来的 resets_at 就以它为终点往回推一个窗口长；
 *   没有就用日历分桶（五小时按 UTC 五小时块）。这是近似，注释
 *   里说清——官方接口接通之前，假装知道官方重置时刻更糟。
 * - 没绑实例/没挂池的调用只有全局兜底池。返回空池链是合法的，
 *   意思就是没护栏，界面照实显示。
 *
 * pricingFor 不实现：A4 的供应商还没有可信价格表，费用留空，
 * 闸不拿 token 冒充钱。
 */
import {
  DEFAULT_SOFT_RATIO,
  type QuotaCallIdentity,
  type QuotaPool,
  type QuotaSupply,
  type QuotaWindow,
  type SubscriptionQuotaWindow,
} from "@nexuscore/contracts";
import type { Store } from "../db.js";
import type { ProviderService } from "../providers/service.js";
import { GlobalPoolSupply } from "./gate.js";
import { periodWindow, usageInScope } from "./ledger.js";

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;

function durationMs(window: SubscriptionQuotaWindow): number | null {
  switch (window.kind) {
    case "five_hours":
      return 5 * HOUR_MS;
    case "day":
      return DAY_MS;
    case "week":
      return 7 * DAY_MS;
    case "custom":
      return window.custom_minutes !== null ? window.custom_minutes * 60_000 : null;
    default:
      return null; // month 长度不定，靠日历
  }
}

function boundaries(
  kind: SubscriptionQuotaWindow["kind"],
  sample: SubscriptionQuotaWindow,
  resetsAt: string | null,
  nowIso: string,
): { start: string; end: string } {
  const now = Date.parse(nowIso);
  const duration = durationMs(sample);
  if (resetsAt !== null && Date.parse(resetsAt) > now) {
    const end = Date.parse(resetsAt);
    if (duration !== null) {
      return { start: new Date(end - duration).toISOString(), end: new Date(end).toISOString() };
    }
    // 月窗口只知道重置点：往回推一个日历月，并把日期钳到上月最后一天（避免 3/31 溢出到 3/3）。
    const d = new Date(end);
    const prevMonthLastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 0)).getUTCDate();
    const clampedDay = Math.min(d.getUTCDate(), prevMonthLastDay);
    const start = Date.UTC(
      d.getUTCFullYear(),
      d.getUTCMonth() - 1,
      clampedDay,
      d.getUTCHours(),
      d.getUTCMinutes(),
      d.getUTCSeconds(),
      d.getUTCMilliseconds(),
    );
    return { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
  }
  switch (kind) {
    case "day":
      return periodWindow("daily", nowIso);
    case "week":
      return periodWindow("weekly", nowIso);
    case "month":
      return periodWindow("monthly", nowIso);
    default: {
      // 五小时/custom 没重置点：从纪元起的固定分桶，至少全产品口径一致。
      const span = duration ?? 5 * HOUR_MS;
      const start = Math.floor(now / span) * span;
      return { start: new Date(start).toISOString(), end: new Date(start + span).toISOString() };
    }
  }
}

export class ProviderQuotaSupply implements QuotaSupply {
  private readonly global: GlobalPoolSupply;

  constructor(
    private readonly store: Store,
    private readonly providers: ProviderService,
  ) {
    this.global = new GlobalPoolSupply(store);
  }

  poolsForCall(identity: QuotaCallIdentity, nowIso: string): QuotaPool[] {
    const pools: QuotaPool[] = [];
    const instancePool = this.instancePool(identity, nowIso);
    if (instancePool !== null) pools.push(instancePool);
    pools.push(...this.global.poolsForCall(identity, nowIso));
    return pools;
  }

  private instancePool(identity: QuotaCallIdentity, nowIso: string): QuotaPool | null {
    if (identity.instance_id === null) return null;
    let poolId: string | null;
    let supply: ReturnType<ProviderService["quotaPoolSupply"]>;
    let instance: ReturnType<ProviderService["getInstance"]>;
    try {
      poolId = this.providers.quotaPoolForInstance(identity.instance_id);
      if (poolId === null) return null;
      supply = this.providers.quotaPoolSupply(poolId);
      instance = this.providers.getInstance(identity.instance_id);
    } catch {
      return null; // 实例/池删了或引用坏了：没池就是没池，别让闸炸掉轮次
    }

    // 同类窗口跨账号合并：池是一个护栏，不是一个账号一个。
    const byKind = new Map<string, { sample: SubscriptionQuotaWindow; windows: SubscriptionQuotaWindow[] }>();
    for (const entry of supply.windows) {
      const group = byKind.get(entry.window.kind) ?? { sample: entry.window, windows: [] };
      group.windows.push(entry.window);
      byKind.set(entry.window.kind, group);
    }

    const windows: QuotaWindow[] = [];
    for (const [kind, group] of byKind) {
      const resets = group.windows
        .map((w) => w.resets_at)
        .filter((v): v is string => v !== null && Date.parse(v) > Date.parse(nowIso))
        .sort();
      const { start, end } = boundaries(group.sample.kind, group.sample, resets[0] ?? null, nowIso);
      const tokenWindows = group.windows.filter((w) => w.unit === "tokens");
      const hard =
        tokenWindows.length === group.windows.length &&
        tokenWindows.length > 0 &&
        tokenWindows.every((w) => w.limit !== null)
          ? Math.trunc(tokenWindows.reduce((sum, w) => sum + (w.limit ?? 0), 0))
          : null;
      // 账本外消耗：可信观测减窗口内账本已结算，防双记。
      let external = 0;
      let externalSource: QuotaWindow["external_used_source"] = "none";
      const observed = tokenWindows.filter((w) => w.observed_used !== null && w.source !== "unknown");
      if (observed.length > 0) {
        const observedTotal = observed.reduce((sum, w) => sum + (w.observed_used ?? 0), 0);
        const ledger = usageInScope(this.store, { pool: { id: poolId, windowStart: start, windowEnd: end } });
        external = Math.max(0, Math.trunc(observedTotal - ledger.used));
        externalSource = observed.some((w) => w.source === "official") ? "official" : "manual";
      }
      windows.push({
        kind,
        window_start: start,
        window_end: end,
        hard_limit_tokens: hard,
        soft_limit_tokens: hard !== null ? Math.floor(hard * DEFAULT_SOFT_RATIO) : null,
        // 交互保留区 A4 还没给配置面，0 就是没保留区，不替用户发明一个。
        interactive_reserve_tokens: 0,
        external_used_tokens: external,
        external_used_source: external > 0 ? externalSource : "none",
      });
    }
    if (windows.length === 0) {
      // 挂了池但一个窗口都没填：收据照样打池标签记账，护栏没有就是没有。
      windows.push({
        kind: "none",
        window_start: "1970-01-01T00:00:00.000Z",
        window_end: "9999-12-31T00:00:00.000Z",
        hard_limit_tokens: null,
        soft_limit_tokens: null,
        interactive_reserve_tokens: 0,
        external_used_tokens: 0,
        external_used_source: "none",
      });
    }

    // 订阅观测快照：优先本实例账号的最新观测，其次池里最新的。
    const own = supply.windows.filter((w) => w.account_id === instance.subscription_account_id);
    const candidates = (own.length > 0 ? own : supply.windows).filter(
      (w) => w.window.observed_used !== null && w.window.observed_at !== null && w.window.source !== "unknown",
    );
    candidates.sort((a, b) => String(b.window.observed_at).localeCompare(String(a.window.observed_at)));
    const latest = candidates[0];

    return {
      id: poolId,
      kind: supply.accounts.length > 0 ? "subscription" : "api_provider",
      name: supply.pool.name,
      provider_id: identity.provider_id ?? instance.provider_id,
      account_label:
        supply.accounts.find((a) => a.id === instance.subscription_account_id)?.name ?? null,
      windows,
      hard_limit_cost_micros: null,
      cost_currency: null,
      subscription_usage:
        latest === undefined
          ? null
          : {
              unit: latest.window.unit,
              used: latest.window.observed_used ?? 0,
              limit: latest.window.limit,
              resets_at: latest.window.resets_at,
              source: latest.window.source === "official" ? "official" : "manual",
              fetched_at: latest.window.observed_at ?? nowIso,
            },
    };
  }
}
