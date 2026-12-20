import type {
  CapabilityProfile,
  DispatchDecision,
  TaskIsolation,
  TeamBudgetStatus,
} from "@nexuscore/contracts";
import { compactTokens } from "../i18n/common.js";
import { getLocale } from "../i18n/locale.js";

/**
 * M4 前端纯逻辑工具：不依赖 React / DOM / fetch，便于单测与复用。
 */

/** 按 harness_id 升序、再按 key 升序做稳定排序（不修改入参）。 */
export function sortProfiles(profiles: readonly CapabilityProfile[]): CapabilityProfile[] {
  return [...profiles].sort((a, b) => {
    if (a.harness_id !== b.harness_id) return a.harness_id < b.harness_id ? -1 : 1;
    if (a.key !== b.key) return a.key < b.key ? -1 : 1;
    return 0;
  });
}

/** token 数量的中文可读格式。 */
export function formatTokenCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (getLocale() === "en") return compactTokens(n);
  if (n >= 100_000_000) return `${(n / 1e8).toFixed(2)} 亿`;
  if (n >= 10_000) {
    const wan = n / 10_000;
    if (Number.isInteger(wan)) return `${wan} 万`;
    // 保留 1 位小数并去掉尾零（123.5 万 / 123 万）。
    const text = wan.toFixed(1);
    return `${text.endsWith(".0") ? text.slice(0, -2) : text} 万`;
  }
  return Math.trunc(n).toLocaleString("en-US");
}

/** 预算占用比例（无硬上限时全部为 0）。 */
export function budgetRatios(budget: TeamBudgetStatus): {
  limited: boolean;
  usedRatio: number;
  reservedRatio: number;
  freeRatio: number;
} {
  const total = budget.hard_cap_tokens;
  if (total === null) {
    return { limited: false, usedRatio: 0, reservedRatio: 0, freeRatio: 0 };
  }
  if (total <= 0) {
    return { limited: true, usedRatio: 0, reservedRatio: 0, freeRatio: 0 };
  }
  const clamp = (value: number): number => Math.min(1, Math.max(0, value));
  const used = clamp(budget.used_tokens / total);
  const reservedCap = Math.min(budget.reserved_tokens, Math.max(0, total - budget.used_tokens));
  const reservedRatio = clamp(reservedCap / total);
  const freeRatio = Math.max(0, 1 - used - reservedRatio);
  return { limited: true, usedRatio: used, reservedRatio, freeRatio };
}

/** 预算告警色调。 */
export function budgetTone(budget: TeamBudgetStatus): "normal" | "soft" | "hard" {
  if (budget.hard_limit_reached) return "hard";
  if (budget.soft_limit_reached) return "soft";
  return "normal";
}

/** 取最新一条隔离记录（created_at 字典序最大，相同则取后出现者）。 */
export function pickLatestIsolation(
  isolations: readonly TaskIsolation[],
): TaskIsolation | null {
  let latest: TaskIsolation | null = null;
  for (const item of isolations) {
    if (latest === null || item.created_at >= latest.created_at) latest = item;
  }
  return latest;
}

/** 把排除候选的阻塞原因展开成可读摘要（保持 excluded 顺序）。 */
export function summarizeDecisionExclusions(
  decision: DispatchDecision,
): { member_id: string; name: string; message: string }[] {
  return decision.excluded.map((candidate) => ({
    member_id: candidate.member_id,
    name: candidate.name,
    message:
      candidate.blockers.length > 0
        ? candidate.blockers.map((blocker) => blocker.message).join("；")
        : getLocale() === "en" ? "Unavailable" : "不可用",
  }));
}
