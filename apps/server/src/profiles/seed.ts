// M4-BE-02：能力画像的默认种子（可编辑数据模型的初始值，不写死到派单逻辑里）。
import type { ProfileObserved, ProfileSubjective } from "@nexuscore/contracts";

/** 启动时确保存在的 harness 列表（顺序即列表展示顺序）。 */
export const SEED_HARNESSES = [
  "dsh",
  "cc-haha",
  "hermes",
  "mcode",
  "mock",
  "claude-code",
  "codex",
  "antigravity",
] as const;

export type SeedSource = "seed" | "default";

export interface SeedProfile {
  label: string;
  subjective: ProfileSubjective;
  source: SeedSource;
}

const subjective = (
  ratings: { quality: number; speed: number; cost: number },
  strengths: string[],
  weaknesses: string[],
  best_for: string[],
): ProfileSubjective => ({
  ratings,
  strengths,
  weaknesses,
  best_for,
  notes: "",
  flagship: false,
});

/** 未内置主观画像的 harness 用中性默认值，提示可编辑。 */
function defaultProfile(harnessId: string): SeedProfile {
  return {
    label: harnessId,
    subjective: {
      ratings: { quality: 3, speed: 3, cost: 3 },
      strengths: [],
      weaknesses: [],
      best_for: [],
      notes: "未内置主观画像，可编辑",
      flagship: false,
    },
    source: "default",
  };
}

const SEEDS: Record<string, SeedProfile> = {
  dsh: {
    label: "DSH",
    subjective: subjective(
      { quality: 4, speed: 2, cost: 3 },
      ["插件能力极强，几乎一切可自定义"],
      ["使用前要折腾；换内核版本需重调；插件与内核版本耦合"],
      ["高度定制/插件化工作流"],
    ),
    source: "seed",
  },
  "cc-haha": {
    label: "cc-haha",
    subjective: subjective(
      { quality: 5, speed: 3, cost: 2 },
      ["质量极高，各模型表现都很好"],
      ["token 消耗很大"],
      ["质量优先、不敏感成本的核心任务"],
    ),
    source: "seed",
  },
  hermes: {
    label: "Hermes",
    subjective: subjective(
      { quality: 4, speed: 3, cost: 3 },
      ["均衡，质量较好，token 中等"],
      ["都不突出；缺完整团队功能接入口"],
      ["通用任务、求稳场景"],
    ),
    source: "seed",
  },
  mcode: {
    label: "MiniMax Code",
    subjective: subjective(
      { quality: 3, speed: 4, cost: 5 },
      ["很少 token 产出较高质量"],
      ["各家模型表现一般"],
      ["量大、预算敏感、容错高的任务"],
    ),
    source: "seed",
  },
};

/** 取某个 harness 的默认种子；未知 harness 回退中性默认值。 */
export function seedForHarness(harnessId: string): SeedProfile {
  return Object.hasOwn(SEEDS, harnessId) ? SEEDS[harnessId]! : defaultProfile(harnessId);
}

/** 空观测统计（全 0 / 空 / null）。 */
export function emptyObserved(now: string): ProfileObserved {
  return {
    sample_count: 0,
    success_count: 0,
    failure_count: 0,
    avg_tokens: null,
    p90_tokens: null,
    avg_duration_ms: null,
    avg_tool_calls: null,
    retries: 0,
    last_used_at: null,
    versions: [],
    updated_at: now,
  };
}
