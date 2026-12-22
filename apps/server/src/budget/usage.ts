/**
 * B2 用量累加器：一轮的 usage 事件流怎么合并成一个可信的数。
 *
 * 以前 runtime 对 usage 事件无条件覆盖、不看 final，正确性全靠各适配器
 * 自觉，而它们四家四样：DSH 发每步增量加结尾累计（中途失败就只剩最后
 * 一步），Antigravity 发累计快照，Codex 每步只取 last 还标 final，
 * Claude Code 结尾给分量但 total 写死 null。现在语义在契约里声明
 * （USAGE_SEMANTICS），这里只按声明合并，声明错了改声明。
 */
import {
  totalFromUsage,
  usageSemanticsOf,
  type Usage,
  type UsageComponents,
  type UsageTotalSource,
} from "@nexuscore/contracts";

const COMPONENT_KEYS = [
  "input_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "output_tokens",
  "reasoning_tokens",
  "total_tokens",
] as const;

export interface MergedUsage {
  components: UsageComponents;
  total_tokens: number | null;
  total_source: UsageTotalSource;
  usage_source: Usage["source"];
  /** 只拿到部分计量（没等到 final、或来源被适配器降级）：数字是下限。 */
  partial: boolean;
  /** 至少收到过一条带数字的 usage 事件。 */
  seen: boolean;
  final: boolean;
}

function emptyComponents(): UsageComponents {
  return {
    input_tokens: null,
    cache_read_tokens: null,
    cache_write_tokens: null,
    output_tokens: null,
    reasoning_tokens: null,
    total_tokens: null,
  };
}

function hasNumbers(usage: UsageComponents): boolean {
  return COMPONENT_KEYS.some((key) => usage[key] !== null);
}

/** 分量求和：从未出现的字段保持 null，出现过才累加。null 不许当 0。 */
function addInto(acc: UsageComponents, step: UsageComponents): void {
  for (const key of COMPONENT_KEYS) {
    const value = step[key];
    if (value === null) continue;
    acc[key] = (acc[key] ?? 0) + value;
  }
}

function fingerprint(usage: Usage): string {
  return COMPONENT_KEYS.map((key) => usage[key] ?? "").join("/");
}

export class UsageAccumulator {
  private readonly semantics;
  private readonly steps = emptyComponents();
  private sawStep = false;
  private snapshot: Usage | null = null;
  private finalUsage: Usage | null = null;
  private lastFingerprint: string | null = null;
  private source: Usage["source"] = "unknown";
  private duplicates = 0;
  private readonly seenEventIds = new Set<string>();

  constructor(private readonly harness: string | null) {
    this.semantics = usageSemanticsOf(harness);
  }

  /**
   * 收一条 usage 事件。返回它算不算新信息——完全相同的连续重复行
   * （适配器重发、日志重放）直接吞掉，不许变成账上的第二遍。
   */
  push(raw: Usage): boolean {
    if (!hasNumbers(raw)) return false;
    if (raw.event_id) {
      if (this.seenEventIds.has(raw.event_id)) {
        this.duplicates += 1;
        return false;
      }
      this.seenEventIds.add(raw.event_id);
    }
    const print = fingerprint(raw);
    const mode = this.semantics.event_mode;

    if (mode === "cumulative_snapshots") {
      // 累计快照取最新；回退的快照（重放旧行）不许把账改小，final 同样受 maxComponents 保护。
      if (this.snapshot !== null && print === this.lastFingerprint) {
        this.duplicates += 1;
        if (raw.final) this.finalUsage = { ...this.snapshot, final: true };
        return false;
      }
      this.snapshot = this.snapshot === null ? raw : maxComponents(this.snapshot, raw);
      this.lastFingerprint = print;
      this.source = raw.source;
      if (raw.final) this.finalUsage = { ...this.snapshot, final: true };
      return true;
    }

    if (mode === "steps_then_final" && raw.final) {
      // final 是适配器自己的累计，到了就以它为准，增量不再叠加。
      this.finalUsage = raw;
      this.source = raw.source;
      return true;
    }

    if (mode === "final_only") {
      // 只信结尾那条；中途冒出来的非 final 先存快照，失败时至少有个下限。
      if (raw.final) {
        if (this.finalUsage !== null && print === fingerprint(this.finalUsage)) {
          this.duplicates += 1;
          return false;
        }
        this.finalUsage = raw;
      } else {
        this.snapshot = raw;
      }
      this.source = raw.source;
      return true;
    }

    // 增量求和。去重只认 event_id（上面）；step_totals 没有步 id 时
    // 额外挡连续完全相同的重发（Codex 的 tokenUsage/updated 会重推），
    // steps_then_final 不挡——十步各一百万是真账，不是重发。
    if (mode === "step_totals" && !raw.event_id && print === this.lastFingerprint) {
      this.duplicates += 1;
      return false;
    }
    this.lastFingerprint = print;
    addInto(this.steps, raw);
    this.sawStep = true;
    this.source = raw.source;
    if (raw.final) this.finalUsage = raw;
    return true;
  }

  get duplicateCount(): number {
    return this.duplicates;
  }

  /** 当前合并结果。运行中检查和终态核销用同一个函数，不许两套口径。 */
  merged(): MergedUsage {
    const mode = this.semantics.event_mode;
    let components: UsageComponents | null = null;
    let final = false;
    let partial = false;

    if (this.finalUsage !== null && mode !== "step_totals") {
      components = pick(this.finalUsage);
      final = true;
      // 适配器自己把来源降成 unknown（mcode usageIncomplete），数字就是下限。
      partial = this.finalUsage.source === "unknown";
    } else if (this.sawStep) {
      components = { ...this.steps };
      // 没等到 final 的增量和：已知的都记了，但说清这是下限。
      partial = mode === "steps_then_final";
      final = mode === "step_totals" && this.finalUsage !== null;
    } else if (this.snapshot !== null) {
      components = pick(this.snapshot);
      partial = true;
    }

    if (components === null) {
      return {
        components: emptyComponents(),
        total_tokens: null,
        total_source: "unknown",
        usage_source: "unknown",
        partial: false,
        seen: false,
        final: false,
      };
    }
    // step_totals 求和出来的 total 分量是各步 total 之和，仍是 provider 口径；
    // 但只要有一步没报 total，这个和就缺一块。分量和与 total 和取大者并标来源，
    // 免得「三步里一步没报 total」把账算小。
    const derived = totalFromUsage({ ...components, total_tokens: null }, this.harness);
    const direct = totalFromUsage(components, this.harness);
    let { total_tokens, total_source } = direct;
    if (
      mode === "step_totals" &&
      derived.total_tokens !== null &&
      (total_tokens === null || derived.total_tokens > total_tokens)
    ) {
      total_tokens = derived.total_tokens;
      total_source = "derived";
    }
    return {
      components,
      total_tokens,
      total_source,
      usage_source: this.source,
      partial,
      seen: true,
      final,
    };
  }

  /** 给事件流/turn.usage_json 的统一视图：total 已按口径填好，来源照实。 */
  toUsage(): Usage | null {
    const merged = this.merged();
    if (!merged.seen) return null;
    return {
      ...merged.components,
      total_tokens: merged.total_tokens,
      source: merged.usage_source,
      final: merged.final,
    };
  }
}

function pick(usage: Usage): UsageComponents {
  return {
    input_tokens: usage.input_tokens,
    cache_read_tokens: usage.cache_read_tokens,
    cache_write_tokens: usage.cache_write_tokens,
    output_tokens: usage.output_tokens,
    reasoning_tokens: usage.reasoning_tokens,
    total_tokens: usage.total_tokens,
  };
}

function maxComponents(a: Usage, b: Usage): Usage {
  const out = { ...b };
  for (const key of COMPONENT_KEYS) {
    const left = a[key];
    const right = b[key];
    out[key] = left === null ? right : right === null ? left : Math.max(left, right);
  }
  return out;
}

/**
 * 解析 turn.usage_json 成统一 total。turn 里存的已经是累加器合并后的视图，
 * 这里只做口径复核；旧轮次（B2 之前存的原始形状）也走同一条路，
 * 推理不再重复加（BUG B2-4 的旧数据半边）。
 */
export function usageFromJson(
  raw: string | null,
  harness?: string | null,
): { total_tokens: number | null; total_source: UsageTotalSource; usage_source: Usage["source"]; components: UsageComponents } | null {
  if (raw === null || raw === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const components = emptyComponents();
  for (const key of COMPONENT_KEYS) {
    const value = record[key];
    components[key] =
      typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
  }
  if (!hasNumbers(components)) return null;
  const { total_tokens, total_source } = totalFromUsage(components, harness);
  const source = record["source"];
  return {
    total_tokens,
    total_source,
    usage_source:
      source === "provider" || source === "estimate" || source === "simulated" ? source : "unknown",
    components,
  };
}

/** 只要 total 时的捷径。全产品只许有这一个实现，旧的三份都转调这里。 */
export function usageTotalFromJson(raw: string | null, harness?: string | null): number | null {
  return usageFromJson(raw, harness)?.total_tokens ?? null;
}
