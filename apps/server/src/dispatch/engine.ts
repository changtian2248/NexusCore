// M4-BE-03a：派单纯评分引擎（不碰 DB / IO，便于单测）。
import {
  DEFAULT_DISPATCH_WEIGHTS,
  type DispatchCandidate,
  type DispatchStrategy,
  type ProfileObserved,
  type ProfileSubjective,
} from "@nexuscore/contracts";
import { localized } from "../locale.js";
import { loc } from "@nexuscore/contracts";

export interface DispatchWeightTriple {
  quality: number;
  cost: number;
  speed: number;
}

/** 有效自定义权重（三个数且和 > 0）优先，否则回退策略默认权重。 */
export function weightsFor(
  strategy: DispatchStrategy,
  custom?: { quality: number; cost: number; speed: number } | null,
): DispatchWeightTriple {
  if (
    custom &&
    typeof custom.quality === "number" &&
    typeof custom.cost === "number" &&
    typeof custom.speed === "number" &&
    Number.isFinite(custom.quality) &&
    Number.isFinite(custom.cost) &&
    Number.isFinite(custom.speed) &&
    custom.quality + custom.cost + custom.speed > 0
  ) {
    return { quality: custom.quality, cost: custom.cost, speed: custom.speed };
  }
  return { ...DEFAULT_DISPATCH_WEIGHTS[strategy] };
}

/** 主观画像 + 权重 + 策略 → 分数与理由。 */
export function scoreProfile(input: {
  subjective: ProfileSubjective;
  weights: DispatchWeightTriple;
  strategy: DispatchStrategy;
  taskKind?: string | null;
}): { score: number; reasons: string[] } {
  const { subjective, weights, strategy } = input;
  const taskKind = input.taskKind ?? null;
  const quality = subjective.ratings.quality;
  const cost = subjective.ratings.cost;
  const speed = subjective.ratings.speed;

  let score = (weights.quality * quality) / 5 + (weights.cost * cost) / 5 + (weights.speed * speed) / 5;
  const reasons: string[] = [];
  reasons.push(
    localized(loc(`策略 ${strategy}：加权得分 ${score.toFixed(2)}（质量 ${quality}/5×${weights.quality}，成本 ${cost}/5×${weights.cost}，速度 ${speed}/5×${weights.speed}）`, `Strategy ${strategy}: weighted score ${score.toFixed(2)} (quality ${quality}/5×${weights.quality}, cost ${cost}/5×${weights.cost}, speed ${speed}/5×${weights.speed})`)),
  );

  if (typeof taskKind === "string" && taskKind !== "") {
    const needle = taskKind.toLowerCase();
    for (const entry of subjective.best_for) {
      if (typeof entry !== "string" || entry === "") continue;
      const haystack = entry.toLowerCase();
      if (needle.includes(haystack) || haystack.includes(needle)) {
        score += 0.1;
        reasons.push(localized(loc(`任务类型命中 best_for「${entry}」`, `The task type matched best_for “${entry}”`)));
        break; // 只加一次。
      }
    }
  }

  if (strategy === "reserve_flagship") {
    if (subjective.flagship === true) {
      score -= 0.5;
      reasons.push(localized(loc("旗舰组合：保留旗舰额度策略扣分", "Flagship combination: the preserve-flagship-quota strategy deducts points")));
    } else {
      reasons.push(localized(loc("非旗舰组合，无扣分", "Not a flagship combination, no deduction")));
    }
  }

  return { score: Math.round(score * 10000) / 10000, reasons };
}

/** 排序：可行在前 → score 降序 → 预留 token 升序 → member_id 字典序升序。 */
export function compareDispatchCandidates(a: DispatchCandidate, b: DispatchCandidate): number {
  if (a.feasible !== b.feasible) return a.feasible ? -1 : 1;
  if (a.score !== b.score) return b.score - a.score;
  if (a.estimated.reserved_tokens !== b.estimated.reserved_tokens) {
    return a.estimated.reserved_tokens - b.estimated.reserved_tokens;
  }
  if (a.member_id === b.member_id) return 0;
  return a.member_id < b.member_id ? -1 : 1;
}

/**
 * 预计预留：带先验的保守估算（B3）。
 *
 * 旧版 1 个样本就生效：跑过一次 avg=2000 的小任务，之后每次只预留 3000，
 * 然后「预留 3000 放行 5000 万」。现在样本少就贴近未知预留这个先验，
 * 样本够了才信历史；历史也取 p90 和均值×1.5 的大者，因为预留要挡的是
 * 长尾不是平均。单次超额在第三方那头确实不可能精确控制，但估算被
 * 小样本打穿是我们的事，运行中检查是第二道。
 */
export const RESERVE_PRIOR_WEIGHT = 8;

export function estimateReserve(
  observed: ProfileObserved,
  unknownReserveTokens: number,
): { unknown_usage: boolean; avg_tokens: number | null; reserved_tokens: number } {
  const prior = Math.max(1, Math.trunc(unknownReserveTokens));
  if (observed.sample_count > 0 && observed.avg_tokens != null) {
    const history = Math.max(
      observed.avg_tokens * 1.5,
      (observed.p90_tokens ?? 0) * 1.2,
    );
    const n = observed.sample_count;
    const blended = (history * n + prior * RESERVE_PRIOR_WEIGHT) / (n + RESERVE_PRIOR_WEIGHT);
    // 下限：再小的历史也不许把预留压到先验的 5% 以下，任务规模说变就变。
    const floor = Math.max(1, Math.floor(prior * 0.05));
    return {
      unknown_usage: n < RESERVE_PRIOR_WEIGHT,
      avg_tokens: observed.avg_tokens,
      reserved_tokens: Math.max(floor, Math.ceil(blended)),
    };
  }
  return { unknown_usage: true, avg_tokens: null, reserved_tokens: prior };
}
