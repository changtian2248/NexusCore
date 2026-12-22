// M4-BE-02：能力画像服务（默认种子 + 主观画像 CRUD + 观测统计聚合）。
import { randomUUID } from "node:crypto";
import {
  PROFILE_SOURCES,
  profileComboKey,
  type CapabilityProfile,
  type CreateProfileBody,
  type PatchProfileBody,
  type ProfileKeyParts,
  type ProfileObserved,
  type ProfileSource,
  type ProfileSubjective,
} from "@nexuscore/contracts";
import { ERROR_CODES } from "@nexuscore/contracts";
import type { CapabilityProfileRow, Store } from "../db.js";
import { HttpError } from "../errors.js";
import { SEED_HARNESSES, emptyObserved, seedForHarness } from "./seed.js";
import { loc } from "@nexuscore/contracts";

export interface ProfileServiceOptions {
  store: Store;
  now?: () => string;
  newId?: () => string;
}

/** 接线用：只暴露可注入的时钟与 id 生成器。 */
export type ProfileWiringOptions = Omit<ProfileServiceOptions, "store">;

const isProfileSource = (value: string): value is ProfileSource =>
  (PROFILE_SOURCES as readonly string[]).includes(value);

const emptySubjective = (): ProfileSubjective => ({
  ratings: { quality: 3, speed: 3, cost: 3 },
  strengths: [],
  weaknesses: [],
  best_for: [],
  notes: "",
  flagship: false,
});

/** 把 null/undefined 归一成 null。 */
const nullable = (value: string | null | undefined): string | null =>
  typeof value === "string" && value.trim() !== "" ? value : null;

interface ObservedAccumulator {
  sample: number;
  success: number;
  failure: number;
  tokens: number[];
  durations: number[];
  retries: number;
  acceptanceFailures: number;
  gated: number;
  lastUsedAt: string | null;
}

export class ProfileService {
  private readonly store: Store;
  private readonly now: () => string;
  private readonly newId: () => string;

  constructor(options: ProfileServiceOptions) {
    this.store = options.store;
    this.now = options.now ?? (() => new Date().toISOString());
    this.newId = options.newId ?? (() => randomUUID());
  }

  /** 行 → 契约视图；坏 JSON 回退空/默认，不抛。 */
  private rowToView(row: CapabilityProfileRow, observedOverride?: ProfileObserved): CapabilityProfile {
    const subjective = this.parseSubjective(row.subjective_json);
    const observed = observedOverride ?? this.parseObserved(row.observed_json);
    return {
      id: row.id,
      key: row.combo_key,
      harness_id: row.harness_id,
      harness_slot: row.harness_slot,
      harness_profile: row.harness_profile,
      provider: row.provider,
      model: row.model,
      effort: row.effort,
      label: row.label,
      subjective,
      observed,
      source: isProfileSource(row.source) ? row.source : "default",
      user_overridden: row.user_overridden === 1,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  private parseSubjective(raw: string): ProfileSubjective {
    try {
      const parsed = JSON.parse(raw) as ProfileSubjective;
      if (parsed && typeof parsed === "object" && parsed.ratings) return parsed;
      return emptySubjective();
    } catch {
      return emptySubjective();
    }
  }

  private parseObserved(raw: string): ProfileObserved {
    try {
      const parsed = JSON.parse(raw) as ProfileObserved;
      if (parsed && typeof parsed === "object" && typeof parsed.sample_count === "number") {
        return parsed;
      }
      return emptyObserved(this.now());
    } catch {
      return emptyObserved(this.now());
    }
  }

  /** 幂等：确保每个内置 harness 都有一条「组合字段全 null」的默认画像行。 */
  ensureSeeds(): void {
    const now = this.now();
    for (const harnessId of SEED_HARNESSES) {
      const comboKey = profileComboKey({ harness_id: harnessId });
      if (this.store.getCapabilityProfileByKey(comboKey)) continue;
      const seed = seedForHarness(harnessId);
      this.store.insertCapabilityProfile({
        id: this.newId(),
        combo_key: comboKey,
        harness_id: harnessId,
        harness_slot: null,
        harness_profile: null,
        provider: null,
        model: null,
        effort: null,
        label: seed.label,
        subjective_json: JSON.stringify(seed.subjective),
        observed_json: JSON.stringify(emptyObserved(now)),
        source: seed.source,
        user_overridden: 0,
        created_at: now,
        updated_at: now,
      });
    }
  }

  /** 按组合取画像行；不存在则按 harness 种子插入默认行（保留 parts 的组合字段）。 */
  ensureProfile(parts: ProfileKeyParts): CapabilityProfileRow {
    const comboKey = profileComboKey(parts);
    const existing = this.store.getCapabilityProfileByKey(comboKey);
    if (existing) return existing;
    const now = this.now();
    const seed = seedForHarness(parts.harness_id);
    // B8：新 combo 不许一出生就带着种子的「质量 5」。具体组合（带
    // 模型/槽位/实例维度）从中性 3 分起步，种子评价只留在 harness
    // 级默认行上并标清是定性评价；样本攒够了分数才有意义。
    const specific = !!(parts.model || parts.harness_slot || parts.harness_profile || parts.provider || parts.effort);
    const subjective = specific
      ? { ratings: { quality: 3, speed: 3, cost: 3 }, strengths: [], weaknesses: [], best_for: [],
          notes: "新组合，中性起步；harness 级种子评价见默认行，样本不足时分数不确定", flagship: false }
      : seed.subjective;
    const row: CapabilityProfileRow = {
      id: this.newId(),
      combo_key: comboKey,
      harness_id: parts.harness_id,
      harness_slot: nullable(parts.harness_slot),
      harness_profile: nullable(parts.harness_profile),
      provider: nullable(parts.provider),
      model: nullable(parts.model),
      effort: nullable(parts.effort),
      label: seed.label,
      subjective_json: JSON.stringify(subjective),
      observed_json: JSON.stringify(emptyObserved(now)),
      source: specific ? "default" : seed.source,
      user_overridden: 0,
      created_at: now,
      updated_at: now,
    };
    this.store.insertCapabilityProfile(row);
    return row;
  }

  /** 列表；默认带实时观测统计。 */
  listProfiles(opts: { harnessId?: string | undefined; includeObserved?: boolean | undefined } = {}): CapabilityProfile[] {
    this.ensureSeeds();
    const rows = this.store.listCapabilityProfiles(
      opts.harnessId ? { harnessId: opts.harnessId } : undefined,
    );
    const includeObserved = opts.includeObserved !== false;
    const aggregated = includeObserved ? this.aggregateObserved() : undefined;
    const now = this.now();
    const views = rows.map((row) => {
      const agg = aggregated?.get(row.combo_key);
      if (!includeObserved) return this.rowToView(row);
      const fallback = this.parseObserved(row.observed_json);
      return this.rowToView(row, agg ?? (fallback.sample_count > 0 ? fallback : emptyObserved(now)));
    });
    const order = new Map<string, number>(SEED_HARNESSES.map((id, index) => [id, index]));
    return views.sort((a, b) => {
      const ai = order.get(a.harness_id) ?? Number.MAX_SAFE_INTEGER;
      const bi = order.get(b.harness_id) ?? Number.MAX_SAFE_INTEGER;
      if (ai !== bi) return ai - bi;
      if (a.harness_id !== b.harness_id) return a.harness_id < b.harness_id ? -1 : 1;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });
  }

  /** 显式创建/覆盖某个 combo 的主观画像（存在即更新）。 */
  createProfile(body: CreateProfileBody): CapabilityProfile {
    const now = this.now();
    const parts: ProfileKeyParts = {
      harness_id: body.harness_id,
      harness_slot: nullable(body.harness_slot),
      harness_profile: nullable(body.harness_profile),
      provider: nullable(body.provider),
      model: nullable(body.model),
      effort: nullable(body.effort),
    };
    const comboKey = profileComboKey(parts);
    const existing = this.store.getCapabilityProfileByKey(comboKey);
    if (existing) {
      this.store.updateCapabilityProfile(existing.id, {
        label: body.label,
        subjective_json: JSON.stringify(body.subjective),
        source: "user",
        user_overridden: 1,
        updated_at: now,
      });
      return this.viewById(existing.id);
    }
    const id = this.newId();
    this.store.insertCapabilityProfile({
      id,
      combo_key: comboKey,
      harness_id: parts.harness_id,
      harness_slot: parts.harness_slot ?? null,
      harness_profile: parts.harness_profile ?? null,
      provider: parts.provider ?? null,
      model: parts.model ?? null,
      effort: parts.effort ?? null,
      label: body.label,
      subjective_json: JSON.stringify(body.subjective),
      observed_json: JSON.stringify(emptyObserved(now)),
      source: "user",
      user_overridden: 1,
      created_at: now,
      updated_at: now,
    });
    return this.viewById(id);
  }

  getProfile(id: string): CapabilityProfile {
    return this.viewById(id);
  }

  /** 局部修改主观画像；ratings 合并，数组整组替换，未传字段保留。 */
  patchProfile(id: string, body: PatchProfileBody): CapabilityProfile {
    const row = this.requireRow(id);
    const now = this.now();
    const subjective = this.parseSubjective(row.subjective_json);
    if (body.ratings) {
      const next = subjective.ratings;
      subjective.ratings = {
        quality: body.ratings.quality ?? next.quality,
        speed: body.ratings.speed ?? next.speed,
        cost: body.ratings.cost ?? next.cost,
      };
    }
    if (body.strengths !== undefined) subjective.strengths = body.strengths;
    if (body.weaknesses !== undefined) subjective.weaknesses = body.weaknesses;
    if (body.best_for !== undefined) subjective.best_for = body.best_for;
    if (body.notes !== undefined) subjective.notes = body.notes;
    if (body.flagship !== undefined) subjective.flagship = body.flagship;
    this.store.updateCapabilityProfile(id, {
      label: body.label ?? row.label,
      subjective_json: JSON.stringify(subjective),
      source: "user",
      user_overridden: 1,
      updated_at: now,
    });
    return this.viewById(id);
  }

  /** 恢复 harness 种子；保留 combo 字段与已存观测。 */
  resetProfile(id: string): CapabilityProfile {
    const row = this.requireRow(id);
    const now = this.now();
    const seed = seedForHarness(row.harness_id);
    this.store.updateCapabilityProfile(id, {
      label: seed.label,
      subjective_json: JSON.stringify(seed.subjective),
      source: seed.source,
      user_overridden: 0,
      updated_at: now,
    });
    return this.viewById(id);
  }

  /** 单行观测统计（内部走一次全量聚合）。 */
  computeObservedForRow(row: CapabilityProfileRow): ProfileObserved {
    const aggregated = this.aggregateObserved();
    return aggregated.get(row.combo_key) ?? emptyObserved(this.now());
  }

  private requireRow(id: string): CapabilityProfileRow {
    const row = this.store.getCapabilityProfile(id);
    if (!row) {
      throw new HttpError(ERROR_CODES.PROFILE_NOT_FOUND, loc("画像不存在", "That profile doesn't exist"), loc("检查 profile id", "Check the profile id"));
    }
    return row;
  }

  private viewById(id: string): CapabilityProfile {
    const row = this.requireRow(id);
    return this.rowToView(row, this.computeObservedForRow(row));
  }

  /**
   * B8 画像观测不可变：attempt 落终态时按当时 combo（含实例/供应商）
   * 写样本行，INSERT OR IGNORE——删成员不丢样本，换绑不回溯改组，
   * 失败样本进均值。tool_calls 和版本从收据取，不再是写死占位。
   * 每次聚合前先同步一遍新终态；worker 收尾后也会调。
   */
  syncSamples(): number {
    let added = 0;
    const rows = this.store.db.prepare(
      `SELECT a.*, m.harness_id, m.harness_slot, m.harness_profile, m.model, m.effort, m.session_id AS member_session
       FROM team_attempts a LEFT JOIN team_members m ON m.id = a.member_id
       WHERE a.status IN ('succeeded','failed')
       AND NOT EXISTS (SELECT 1 FROM profile_samples s WHERE s.attempt_id = a.id)`,
    ).all() as unknown as Array<Record<string, unknown>>;
    for (const a of rows) {
      if (!a["harness_id"]) continue; // 成员已删且从没同步过的老样本救不回来，如实跳过
      let instance: string | null = null; let provider: string | null = null;
      let toolCalls: number | null = null; let version: string | null = null;
      const rec = this.store.db.prepare(
        "SELECT instance_id, provider_id, tool_calls, config_snapshot_json, total_tokens FROM usage_receipts WHERE attempt_id=? ORDER BY created_at DESC LIMIT 1",
      ).get(String(a["id"])) as Record<string, unknown> | undefined;
      if (rec) {
        instance = (rec["instance_id"] as string) ?? null;
        provider = (rec["provider_id"] as string) ?? null;
        toolCalls = rec["tool_calls"] === null ? null : Number(rec["tool_calls"]);
        try {
          const snap = JSON.parse(String(rec["config_snapshot_json"] ?? "{}")) as { harness_version?: string; version?: string };
          version = snap.harness_version ?? snap.version ?? null;
        } catch { /* 没版本就空 */ }
      }
      if (!instance && a["member_session"]) {
        try { instance = (this.store.db.prepare("SELECT instance_id FROM session_instance_bindings WHERE session_id=?").get(String(a["member_session"])) as {instance_id:string}|undefined)?.instance_id ?? null; } catch { /* 表可能不在 */ }
      }
      const parts = {
        harness_id: String(a["harness_id"]),
        harness_slot: nullable(a["harness_slot"] as string | null | undefined),
        harness_profile: nullable(a["harness_profile"] as string | null | undefined),
        provider: nullable(provider),
        model: nullable(a["model"] as string | null | undefined),
        effort: nullable(a["effort"] as string | null | undefined),
      };
      let verdict: string | null = null;
      try { verdict = a["acceptance_json"] ? (JSON.parse(String(a["acceptance_json"])) as {verdict?:string}).verdict ?? null : null; } catch { /* 坏 JSON */ }
      this.ensureProfile(parts);
      const tokens = this.parseTotalTokens((a["usage_json"] as string) ?? null) ?? (rec?.["total_tokens"] != null ? Number(rec["total_tokens"]) : null);
      const duration = a["started_at"] && a["ended_at"] ? Date.parse(String(a["ended_at"])) - Date.parse(String(a["started_at"])) : null;
      const r = this.store.db.prepare(
        `INSERT OR IGNORE INTO profile_samples (attempt_id, combo_key, harness_id, harness_slot, harness_profile,
         provider, model, effort, instance_id, harness_version, status, attempt_no, tokens, duration_ms,
         tool_calls, acceptance_verdict, ended_at, recorded_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(String(a["id"]), profileComboKey(parts), parts.harness_id, parts.harness_slot, parts.harness_profile,
        provider, parts.model, parts.effort, instance, version, String(a["status"]), Number(a["attempt_no"]),
        tokens, duration !== null && duration >= 0 ? duration : null, toolCalls, verdict,
        (a["ended_at"] as string) ?? null, this.now());
      added += Number(r.changes);
    }
    return added;
  }

  /** 聚合不可变样本；没有样本表的老数据在 syncSamples 里先补。 */
  private aggregateObserved(): Map<string, ProfileObserved> {
    this.syncSamples();
    const samples = this.store.db.prepare("SELECT * FROM profile_samples").all() as unknown as Array<Record<string, unknown>>;
    if (samples.length > 0 || true) {
      const now = this.now();
      const accs = new Map<string, { sample:number; success:number; failure:number; tokens:number[]; durations:number[]; tools:number[]; versions:Set<string>; retries:number; accFail:number; gated:number; last:string|null }>();
      for (const x of samples) {
        const key = String(x["combo_key"]);
        // 供应商进 combo 后，老画像行（provider=null）也要看得到样本：
        // 同时记一份去供应商的键，展示不丢，样本本身不变。
        const legacyKey = profileComboKey({ harness_id: String(x["harness_id"]), harness_slot: (x["harness_slot"] as string)??null, harness_profile: (x["harness_profile"] as string)??null, provider: null, model: (x["model"] as string)??null, effort: (x["effort"] as string)??null });
        for (const k of new Set([key, legacyKey])) {
          let a = accs.get(k);
          if (!a) { a = { sample:0,success:0,failure:0,tokens:[],durations:[],tools:[],versions:new Set(),retries:0,accFail:0,gated:0,last:null }; accs.set(k,a); }
          a.sample++; if (x["status"]==="succeeded") a.success++; else a.failure++;
          if (Number(x["attempt_no"])>1) a.retries++;
          if (x["tokens"]!=null) a.tokens.push(Number(x["tokens"]));
          if (x["duration_ms"]!=null) a.durations.push(Number(x["duration_ms"]));
          if (x["tool_calls"]!=null) a.tools.push(Number(x["tool_calls"]));
          if (x["harness_version"]) a.versions.add(String(x["harness_version"]));
          if (x["acceptance_verdict"]) { a.gated++; if (x["acceptance_verdict"]!=="passed") a.accFail++; }
          if (x["ended_at"] && (!a.last || String(x["ended_at"])>a.last)) a.last = String(x["ended_at"]);
        }
      }
      const out = new Map<string, ProfileObserved>();
      for (const [k,a] of accs) {
        const sorted=[...a.tokens].sort((x,y)=>x-y);
        out.set(k, { sample_count:a.sample, success_count:a.success, failure_count:a.failure,
          avg_tokens: sorted.length? sorted.reduce((x,y)=>x+y,0)/sorted.length : null,
          p90_tokens: sorted.length? (sorted[Math.max(0,Math.ceil(0.9*sorted.length)-1)] ?? null) : null,
          avg_duration_ms: a.durations.length? Math.round(a.durations.reduce((x,y)=>x+y,0)/a.durations.length) : null,
          avg_tool_calls: a.tools.length? a.tools.reduce((x,y)=>x+y,0)/a.tools.length : null,
          retries:a.retries, acceptance_failures:a.accFail, rework_rate: a.gated? a.accFail/a.gated : null,
          last_used_at:a.last, versions:[...a.versions], updated_at: now });
      }
      return out;
    }
  }
  private parseTotalTokens(raw: string | null): number | null {
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as { total_tokens?: unknown };
      if (parsed && typeof parsed === "object" && typeof parsed.total_tokens === "number") {
        return parsed.total_tokens;
      }
      return null;
    } catch {
      return null;
    }
  }
}
