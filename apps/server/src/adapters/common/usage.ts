/**
 * A9 用量归一化（适配器侧）。账本那半边 B2 已经做了（UsageAccumulator
 * 按语义合并），这里保证喂进去的事件本身可信：
 *
 * - 拿不到的字段是 null 不是 0。0 是「上游说没花」，null 是「不知道」，
 *   混起来预算硬上限就是摆设。
 * - 轮次用量是整轮的量。Codex 的 tokenUsage.total 是线程累计，
 *   适配器记轮次开始时的基线、发差值（BUG-A9-4：以前只取 last，
 *   工具调用越多的轮次少记得越厉害）；拿不到 total 才退回 last 增量。
 * - 每步带 event_id，runtime 靠它去重，重推同一行不许记两遍。
 */
import type { Usage } from "@nexuscore/contracts";

export function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** 按字段别名表把一家的 usage 对象映射成统一口径。全空返回 null，不发假事件。 */
export function mapUsage(
  raw: Record<string, unknown> | null | undefined,
  fields: {
    input: readonly string[];
    output: readonly string[];
    cacheRead?: readonly string[];
    cacheWrite?: readonly string[];
    reasoning?: readonly string[];
    total?: readonly string[];
  },
  opts: { final: boolean; eventId?: string | null; source?: Usage["source"] },
): Usage | null {
  if (!raw) return null;
  const pick = (keys: readonly string[] | undefined): number | null => {
    for (const key of keys ?? []) {
      const value = numberOrNull(raw[key]);
      if (value !== null) return value;
    }
    return null;
  };
  const usage: Usage = {
    input_tokens: pick(fields.input),
    output_tokens: pick(fields.output),
    cache_read_tokens: pick(fields.cacheRead),
    cache_write_tokens: pick(fields.cacheWrite),
    reasoning_tokens: pick(fields.reasoning),
    total_tokens: pick(fields.total),
    source: opts.source ?? "provider",
    final: opts.final,
    ...(opts.eventId ? { event_id: opts.eventId } : {}),
  };
  const present = [
    usage.input_tokens,
    usage.output_tokens,
    usage.cache_read_tokens,
    usage.cache_write_tokens,
    usage.reasoning_tokens,
    usage.total_tokens,
  ].some((v) => v !== null);
  return present ? usage : null;
}

const KEYS = [
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "reasoning_tokens",
  "total_tokens",
] as const;

/**
 * 线程累计 → 本轮差值（Codex tokenUsage.total）。
 *
 * 第一帧的 total 里含本轮第一步，所以基线不能直接拿第一帧：有 last
 * 时基线 = total - last（轮次开始前的累计），之后每帧的本轮量 =
 * total - 基线。帧只给 total 不给 last 时，第一帧只能当基线并明说
 * 第一步没计量（degraded），不编数。累计回退（重放旧帧）不许把账改小。
 */
export class CumulativeUsage {
  private baseline: Usage | null = null;
  private best: Usage | null = null;
  private stepN = 0;
  degradedNote: string | null = null;

  constructor(private readonly turnId: string) {}

  /** 收一帧累计（可带本步 last），返回本轮到目前为止的累计快照事件。 */
  push(total: Usage, last: Usage | null): Usage | null {
    if (this.baseline === null) {
      if (last) {
        this.baseline = diff(total, last);
      } else {
        this.baseline = total;
        this.degradedNote = "用量只有线程累计、没有本步量，第一步没法计量，本轮数字是下限";
        return null;
      }
    }
    const turn = diff(total, this.baseline);
    if (this.best) {
      for (const key of KEYS) {
        const prev = this.best[key];
        const now = turn[key];
        turn[key] = prev === null ? now : now === null ? prev : Math.max(prev, now);
      }
    }
    this.best = turn;
    return { ...turn, final: false, event_id: `${this.turnId}:usage:${this.stepN++}` };
  }

  /** 终局快照。没见过累计就 null。 */
  final(): Usage | null {
    return this.best ? { ...this.best, final: true, event_id: `${this.turnId}:usage:final` } : null;
  }
}

function diff(a: Usage, b: Usage): Usage {
  const out: Usage = { ...a };
  for (const key of KEYS) {
    const left = a[key];
    const right = b[key];
    out[key] = left === null || right === null ? null : Math.max(0, left - right);
  }
  return out;
}
