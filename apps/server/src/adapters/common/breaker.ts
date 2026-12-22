/**
 * A9 断路器与预批准故障转移链的闸（NEW-013/014）。
 *
 * 按实例和供应商断路：连续限流/认证失败/服务下线就停派，标明原因和
 * 预计恢复；到点先过不花钱的本地检查（runtime 的 requireRunnable，
 * 只 stat 入口和配置），然后放一轮试探，成功闭合、失败重新冷却。
 * 认证类不自动重试——冷却期直接把人引到重新登录，Claude 对 401
 * 自己就重试 10 次退避到 36 秒，我们再叠一层重试只是烧时间。
 *
 * 故障转移只做数据模型和闸：链是青柠预先批准的实例顺序，转移只能
 * 在链内发生；链外再闲也不用，停下来等他。自动改派的完整体验等
 * 断路器真跑过一轮再说（任务书 §22），但「不许悄悄切付费来源」
 * 这条现在就成立——闸的默认值就是不转移。
 *
 * 状态存 app_kv，重启不失忆：冷却到一半重启服务，不许当没事发生。
 */
import type { HarnessErrorClass } from "@nexuscore/contracts";
import { classOfCode } from "./errors.js";

export interface BreakerStore {
  getKv(key: string): string | undefined;
  setKv(key: string, value: string, updatedAt: string): void;
}

export interface BreakerKey {
  harness: string;
  instance_id: string | null;
  provider_id: string | null;
}

export interface BreakerState {
  key: string;
  harness: string;
  instance_id: string | null;
  provider_id: string | null;
  state: "closed" | "open" | "half_open";
  consecutive_failures: number;
  last_class: string | null;
  reason: string | null;
  opened_at: string | null;
  /** 预计恢复（冷却到点）。认证类给的是「最早再探测」，真修复靠用户登录。 */
  recover_at: string | null;
  updated_at: string;
}

const KV_KEY = "a9.circuit_breakers";
const CHAINS_KEY = "a9.failover_chains";

/** 连续几次同类失败才断。认证和额度一次就够（重试结果不会变），限流和网络给三次。 */
const THRESHOLD: Partial<Record<HarnessErrorClass, number>> = {
  not_logged_in: 1,
  auth_rejected: 1,
  auth_expired: 1,
  banned: 1,
  quota_exhausted: 1,
  model_revoked: 1,
  rate_limited: 3,
  network: 3,
};

const COOLDOWN_MS: Partial<Record<HarnessErrorClass, number>> = {
  rate_limited: 5 * 60_000,
  network: 2 * 60_000,
  quota_exhausted: 60 * 60_000,
  not_logged_in: 30 * 60_000,
  auth_rejected: 30 * 60_000,
  auth_expired: 30 * 60_000,
  banned: 24 * 60 * 60_000,
  model_revoked: 60 * 60_000,
};

export function breakerKeyOf(key: BreakerKey): string {
  // 实例优先：同一个供应商两个账号，一个限流不该连坐另一个。
  // 没绑实例的旧会话按 harness+供应商算。
  return key.instance_id ? `instance:${key.instance_id}` : `harness:${key.harness}:${key.provider_id ?? "-"}`;
}

export class CircuitBreakers {
  constructor(
    private readonly store: BreakerStore,
    private readonly now: () => number = Date.now,
  ) {}

  private load(): Map<string, BreakerState> {
    const raw = this.store.getKv(KV_KEY);
    if (!raw) return new Map();
    try {
      const parsed = JSON.parse(raw) as BreakerState[];
      return new Map(parsed.map((s) => [s.key, s]));
    } catch {
      return new Map();
    }
  }

  private save(map: Map<string, BreakerState>): void {
    this.store.setKv(KV_KEY, JSON.stringify([...map.values()]), new Date(this.now()).toISOString());
  }

  list(): BreakerState[] {
    return [...this.load().values()].map((s) => this.effective(s));
  }

  /** 冷却到点的 open 在读的时候就是 half_open，不用后台定时器扫。 */
  private effective(state: BreakerState): BreakerState {
    if (state.state === "open" && state.recover_at && this.now() >= Date.parse(state.recover_at)) {
      return { ...state, state: "half_open" };
    }
    return state;
  }

  /**
   * 派单前的闸。null = 放行（closed，或 half_open 的试探轮）；
   * 有值 = 停派，原因和预计恢复都在里面，UI 直接摆出来。
   */
  check(key: BreakerKey): BreakerState | null {
    const state = this.load().get(breakerKeyOf(key));
    if (!state) return null;
    const effective = this.effective(state);
    return effective.state === "open" ? effective : null;
  }

  /** 一轮的结局喂回来。成功闭合清零；失败按类累计，到阈值断路。 */
  record(
    key: BreakerKey,
    outcome: { ok: boolean; error_code?: string | null; error_class?: string | null; message?: string; retry_after_ms?: number | null },
  ): BreakerState | null {
    const map = this.load();
    const id = breakerKeyOf(key);
    const ts = new Date(this.now()).toISOString();
    if (outcome.ok) {
      if (map.delete(id)) this.save(map);
      return null;
    }
    const cls = (outcome.error_class as HarnessErrorClass | null) ?? (outcome.error_code ? classOfCode(outcome.error_code) : null);
    if (!cls || !(cls in THRESHOLD)) return map.get(id) ? this.effective(map.get(id)!) : null;
    const prev = map.get(id);
    const wasHalfOpen = prev !== undefined && this.effective(prev).state === "half_open";
    const consecutive = prev && prev.last_class === cls ? prev.consecutive_failures + 1 : 1;
    const threshold = THRESHOLD[cls] ?? 3;
    const open = wasHalfOpen || consecutive >= threshold;
    const cooldown = Math.max(outcome.retry_after_ms ?? 0, COOLDOWN_MS[cls] ?? 5 * 60_000);
    const state: BreakerState = {
      key: id,
      harness: key.harness,
      instance_id: key.instance_id,
      provider_id: key.provider_id,
      state: open ? "open" : "closed",
      consecutive_failures: consecutive,
      last_class: cls,
      reason: (outcome.message ?? cls).slice(0, 300),
      opened_at: open ? ts : (prev?.opened_at ?? null),
      recover_at: open ? new Date(this.now() + cooldown).toISOString() : null,
      updated_at: ts,
    };
    map.set(id, state);
    this.save(map);
    return this.effective(state);
  }

  /** 用户修好了（重新登录、换了 Key）手动闭合，不用等冷却。 */
  reset(key: string): boolean {
    const map = this.load();
    const had = map.delete(key);
    if (had) this.save(map);
    return had;
  }

  /* ─────────────────── 预批准故障转移链（闸半边） ─────────────────── */

  /**
   * 链：源实例 → 青柠批准的后备实例顺序。没登记过的源，闸一律
   * 「停下来等他」——这正是默认值，不许悄悄切付费来源。
   */
  chains(): Record<string, string[]> {
    const raw = this.store.getKv(CHAINS_KEY);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const out: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (Array.isArray(v)) out[k] = v.filter((x): x is string => typeof x === "string");
      }
      return out;
    } catch {
      return {};
    }
  }

  setChain(sourceInstanceId: string, approved: readonly string[]): void {
    const chains = this.chains();
    const clean = [...new Set(approved.filter((x) => x !== "" && x !== sourceInstanceId))];
    if (clean.length === 0) delete chains[sourceInstanceId];
    else chains[sourceInstanceId] = clean;
    this.store.setKv(CHAINS_KEY, JSON.stringify(chains), new Date(this.now()).toISOString());
  }

  /**
   * 源断路时能转去哪。只在批准链内、且后备自己没断路时才给目标；
   * 链空或链内全断，返回 wait——调用方必须停下来通知青柠，
   * 不许自己挑一个闲着的付费来源。
   */
  failoverTarget(
    source: BreakerKey,
    candidates: readonly BreakerKey[],
  ): { action: "transfer"; target: BreakerKey } | { action: "wait"; reason: string } {
    if (!source.instance_id) return { action: "wait", reason: "没绑实例的会话没有批准链，停下来等青柠" };
    const chain = this.chains()[source.instance_id] ?? [];
    if (chain.length === 0) {
      return { action: "wait", reason: "这个实例没有预先批准的故障转移链，不悄悄切付费来源，停下来等青柠" };
    }
    for (const instanceId of chain) {
      const candidate = candidates.find((c) => c.instance_id === instanceId);
      if (!candidate) continue;
      if (this.check(candidate) === null) return { action: "transfer", target: candidate };
    }
    return { action: "wait", reason: "批准链里的后备现在全在冷却或不在候选里，停下来等青柠" };
  }
}
