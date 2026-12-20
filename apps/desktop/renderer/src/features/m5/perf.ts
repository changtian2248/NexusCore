/**
 * M5 本地性能测量助手（纯本地逻辑，不发起网络请求）。
 * 仅作前端自测参考；正式性能验收由主控在真实浏览器中测量。
 */
import type { MissionBudgetView, TeamBudgetStatus } from "@nexuscore/contracts";
import { describeBudgetLedger, formatBytes, parseDismiss, shortcutWorkspace } from "./logic.js";

/** 本地操作 P95 目标（毫秒，ROADMAP M5：本地操作 P95 < 150ms）。 */
export const MEASURE_TARGET_P95_MS = 150;

/** 当前时间（毫秒）：优先 performance.now()，缺失时回退 Date.now()。 */
export function nowMs(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

/**
 * 最近秩百分位：排序后取第 ceil(p/100 * n) 个样本。
 * 空样本、非法 p（非有限数或不在 (0, 100]）返回 null；非有限样本先过滤。
 */
export function computePercentile(samples: readonly number[], p: number): number | null {
  if (!Number.isFinite(p) || p <= 0 || p > 100) return null;
  const clean = samples
    .filter((value) => typeof value === "number" && Number.isFinite(value))
    .sort((a, b) => a - b);
  if (clean.length === 0) return null;
  const rank = Math.ceil((p / 100) * clean.length);
  const index = Math.min(clean.length - 1, Math.max(0, rank - 1));
  return clean[index] ?? null;
}

export interface PerfSampleSummary {
  readonly name: string;
  readonly count: number;
  readonly p50: number | null;
  readonly p95: number | null;
  readonly max: number | null;
  readonly mean: number | null;
}

/** 按操作名记录耗时的轻量探针；snapshot 按首次记录顺序输出统计。 */
export class PerfProbe {
  private readonly samples = new Map<string, number[]>();

  record(name: string, durationMs: number): void {
    if (typeof name !== "string" || name.trim().length === 0) return;
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    const list = this.samples.get(name) ?? [];
    list.push(durationMs);
    this.samples.set(name, list);
  }

  snapshot(): PerfSampleSummary[] {
    const out: PerfSampleSummary[] = [];
    for (const [name, values] of this.samples) {
      if (values.length === 0) continue;
      let sum = 0;
      let max = values[0] ?? 0;
      for (const value of values) {
        sum += value;
        if (value > max) max = value;
      }
      out.push({
        name,
        count: values.length,
        p50: computePercentile(values, 50),
        p95: computePercentile(values, 95),
        max,
        mean: sum / values.length,
      });
    }
    return out;
  }
}

export interface LocalPerfSelfTestResult {
  readonly iterations: number;
  readonly samplesMs: readonly number[];
  readonly p50: number | null;
  readonly p95: number | null;
  readonly max: number | null;
  readonly mean: number | null;
  readonly targetMs: number;
  readonly passed: boolean;
}

const SAMPLE_TEAM_BUDGET: TeamBudgetStatus = {
  team_id: "team-local-perf",
  hard_cap_tokens: 400_000_000,
  soft_cap_tokens: 320_000_000,
  unknown_reserve_tokens: 10_000_000,
  used_tokens: 123_456,
  reserved_tokens: 20_000,
  available_tokens: 399_856_544,
  soft_limit_reached: false,
  hard_limit_reached: false,
  members: [
    { member_id: "lead", hard_cap_tokens: 200_000_000, used_tokens: 60_000, reserved_tokens: 10_000 },
    { member_id: "worker", hard_cap_tokens: null, used_tokens: 63_456, reserved_tokens: 10_000 },
  ],
  updated_at: "2026-12-20T00:00:00.000Z",
};

const SAMPLE_MISSION_BUDGET: MissionBudgetView = {
  mission_id: "mission-local-perf",
  strategy: "lean",
  pool: {
    id: "pool-local-perf",
    scope: "mission",
    mission_id: "mission-local-perf",
    name: "使命预算",
    metric: "tokens",
    hard_limit: 1_000_000,
    period: "weekly",
    reset_at: null,
    created_at: "2026-12-20T00:00:00.000Z",
    updated_at: "2026-12-20T00:00:00.000Z",
  },
  current_period: null,
  hard_limit_tokens: 1_000_000,
  soft_limit_tokens: 800_000,
  used_tokens: 12_000,
  reserved_tokens: 4_000,
  available_tokens: 984_000,
  soft_limit_reached: false,
  hard_limit_reached: false,
  granted_extra_tokens: 0,
  unknown_usage_tokens: 2_000,
  global_pool: null,
  updated_at: "2026-12-20T00:00:00.000Z",
};

/**
 * 「本地性能自测」：连续 iterations 次执行纯本地逻辑组合（describeBudgetLedger / parseDismiss /
 * formatBytes / shortcutWorkspace），返回 P50/P95/Max/Mean 与是否满足 P95 < 150ms。
 */
export function runLocalPerfSelfTest(iterations = 30): LocalPerfSelfTestResult {
  const count =
    Number.isFinite(iterations) && iterations >= 1 ? Math.min(1000, Math.floor(iterations)) : 30;
  const samplesMs: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const started = nowMs();
    // 每轮做一组轻量纯逻辑计算，让单轮耗时落在可测范围。
    for (let round = 0; round < 10; round += 1) {
      describeBudgetLedger(SAMPLE_TEAM_BUDGET, "team");
      describeBudgetLedger(SAMPLE_MISSION_BUDGET, "mission");
      parseDismiss({ first_run: true, dismissed: false });
      formatBytes(1_572_864 + i + round);
      shortcutWorkspace("4", true, "BUTTON");
    }
    samplesMs.push(Math.max(0, nowMs() - started));
  }
  const probe = new PerfProbe();
  for (const sample of samplesMs) probe.record("local-logic-batch", sample);
  const summary = probe.snapshot()[0];
  const p50 = summary?.p50 ?? null;
  const p95 = summary?.p95 ?? null;
  const max = summary?.max ?? null;
  const mean = summary?.mean ?? null;
  return {
    iterations: count,
    samplesMs,
    p50,
    p95,
    max,
    mean,
    targetMs: MEASURE_TARGET_P95_MS,
    passed: p95 !== null && p95 < MEASURE_TARGET_P95_MS,
  };
}
