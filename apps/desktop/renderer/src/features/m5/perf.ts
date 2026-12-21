/**
 * 百分位和探针，纯工具。
 *
 * 这里以前有个 runLocalPerfSelfTest：跑 30 次格式化函数报 P95，关于页还
 * 拿它当「合格」。它测不出冷启动、长会话和流式渲染里的任何一个，D13 删了。
 * 真测量在 scripts/perf-measure.mjs，数字进 docs/STAGE7_UI.md。
 */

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
