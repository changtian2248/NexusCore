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
      subjective_json: JSON.stringify(seed.subjective),
      observed_json: JSON.stringify(emptyObserved(now)),
      source: seed.source,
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
    const views = rows.map((row) =>
      this.rowToView(row, aggregated ? (aggregated.get(row.combo_key) ?? emptyObserved(now)) : undefined),
    );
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

  /** 一次遍历所有团队 attempts，按 combo key 聚合观测。 */
  private aggregateObserved(): Map<string, ProfileObserved> {
    const now = this.now();
    const accs = new Map<string, ObservedAccumulator>();
    for (const team of this.store.listTeams()) {
      const memberKeys = new Map<string, string>();
      for (const member of this.store.listTeamMembers(team.id)) {
        memberKeys.set(
          member.id,
          profileComboKey({
            harness_id: member.harness_id,
            harness_slot: member.harness_slot,
            harness_profile: member.harness_profile,
            provider: null,
            model: member.model,
            effort: member.effort,
          }),
        );
      }
      for (const task of this.store.listTeamTasks(team.id)) {
        for (const attempt of this.store.listTeamAttempts(task.id)) {
          if (attempt.status !== "succeeded" && attempt.status !== "failed") continue;
          const key = memberKeys.get(attempt.member_id);
          if (key === undefined) continue;
          let acc = accs.get(key);
          if (!acc) {
            acc = {
              sample: 0,
              success: 0,
              failure: 0,
              tokens: [],
              durations: [],
              retries: 0,
              acceptanceFailures: 0,
              gated: 0,
              lastUsedAt: null,
            };
            accs.set(key, acc);
          }
          acc.sample += 1;
          if (attempt.status === "succeeded") acc.success += 1;
          else acc.failure += 1;
          if (attempt.attempt_no > 1) acc.retries += 1;
          // B7：返工率。分母是真过过验收门的 attempt，没过门的
          // 老样本不进分母——不然老数据会把返工率稀释成假好看。
          if (attempt.acceptance_json) {
            try {
              const gate = JSON.parse(attempt.acceptance_json) as { verdict?: string };
              acc.gated += 1;
              if (gate.verdict !== "passed") acc.acceptanceFailures += 1;
            } catch { /* 坏 JSON 不算样本 */ }
          }
          const tokens = this.parseTotalTokens(attempt.usage_json);
          if (tokens !== null) acc.tokens.push(tokens);
          if (attempt.started_at && attempt.ended_at) {
            const duration = Date.parse(attempt.ended_at) - Date.parse(attempt.started_at);
            if (Number.isFinite(duration) && duration >= 0) acc.durations.push(duration);
          }
          if (attempt.ended_at && (acc.lastUsedAt === null || attempt.ended_at > acc.lastUsedAt)) {
            acc.lastUsedAt = attempt.ended_at;
          }
        }
      }
    }

    const result = new Map<string, ProfileObserved>();
    for (const [key, acc] of accs) {
      if (acc.sample === 0) continue;
      const sorted = [...acc.tokens].sort((a, b) => a - b);
      const avgTokens =
        sorted.length > 0 ? sorted.reduce((sum, n) => sum + n, 0) / sorted.length : null;
      const p90Tokens =
        sorted.length > 0
          ? (sorted[Math.max(0, Math.ceil(0.9 * sorted.length) - 1)] ?? null)
          : null;
      const avgDuration =
        acc.durations.length > 0
          ? Math.round(acc.durations.reduce((sum, n) => sum + n, 0) / acc.durations.length)
          : null;
      result.set(key, {
        sample_count: acc.sample,
        success_count: acc.success,
        failure_count: acc.failure,
        avg_tokens: avgTokens,
        p90_tokens: p90Tokens,
        avg_duration_ms: avgDuration,
        // 当前无数据源，不伪造。
        avg_tool_calls: null,
        retries: acc.retries,
        acceptance_failures: acc.acceptanceFailures,
        rework_rate: acc.gated > 0 ? acc.acceptanceFailures / acc.gated : null,
        last_used_at: acc.lastUsedAt,
        versions: [],
        updated_at: now,
      });
    }
    return result;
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
