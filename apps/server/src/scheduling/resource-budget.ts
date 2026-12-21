/**
 * 9.5：后台任务资源限流（团队运行时 / CT 使命调度 / 记忆 AutoDream）。
 *
 * 把低配机器（如 2 核、核显、4–8GB 内存笔记本）的保护从 UI 主题动效扩展到
 * 常驻后台 worker：按硬件探测或用户选定档位给出并发上限、轮询周期和 CPU 占空比预算。
 */
import { cpus, totalmem } from "node:os";
import { ERROR_CODES, loc } from "@nexuscore/contracts";
import type { Store } from "../db.js";
import { HttpError } from "../errors.js";

export type ResourceProfileName = "low_spec" | "balanced" | "performance";
export type ResourceProfileMode = "auto" | ResourceProfileName;

export interface ResourceLimits {
  team_global_concurrency: number;
  team_per_harness_concurrency: number;
  team_poll_interval_ms: number;
  mission_poll_interval_ms: number;
  autodream_poll_interval_ms: number;
  cpu_duty_budget_pct: number;
  max_parallel_background_tasks: number;
}

export interface ResourceBudgetSnapshot {
  profile_mode: ResourceProfileMode;
  effective_profile: ResourceProfileName;
  detected_profile: ResourceProfileName;
  hardware: {
    cpu_cores: number;
    total_memory_mb: number;
  };
  limits: ResourceLimits;
  presets: Record<ResourceProfileName, ResourceLimits>;
  updated_at: string | null;
}

export const RESOURCE_PROFILE_KV_KEY = "scheduling.resource_profile";

export const RESOURCE_PRESETS: Record<ResourceProfileName, ResourceLimits> = {
  low_spec: {
    team_global_concurrency: 1,
    team_per_harness_concurrency: 1,
    team_poll_interval_ms: 1500,
    mission_poll_interval_ms: 2000,
    autodream_poll_interval_ms: 15000,
    cpu_duty_budget_pct: 25,
    max_parallel_background_tasks: 1,
  },
  balanced: {
    team_global_concurrency: 2,
    team_per_harness_concurrency: 2,
    team_poll_interval_ms: 500,
    mission_poll_interval_ms: 750,
    autodream_poll_interval_ms: 8000,
    cpu_duty_budget_pct: 50,
    max_parallel_background_tasks: 2,
  },
  performance: {
    team_global_concurrency: 4,
    team_per_harness_concurrency: 3,
    team_poll_interval_ms: 250,
    mission_poll_interval_ms: 250,
    autodream_poll_interval_ms: 5000,
    cpu_duty_budget_pct: 100,
    max_parallel_background_tasks: 4,
  },
};

export function detectHardwareProfile(
  override?: { cpuCores?: number; totalMemoryMb?: number },
): { profile: ResourceProfileName; cpu_cores: number; total_memory_mb: number } {
  const cpuCores = override?.cpuCores ?? Math.max(1, cpus().length);
  const totalMemoryMb = override?.totalMemoryMb ?? Math.round(totalmem() / (1024 * 1024));
  let profile: ResourceProfileName = "performance";
  if (cpuCores <= 2 || totalMemoryMb <= 4096) profile = "low_spec";
  else if (cpuCores <= 4 || totalMemoryMb <= 8192) profile = "balanced";
  return { profile, cpu_cores: cpuCores, total_memory_mb: totalMemoryMb };
}

export function getResourceBudget(
  store: Store,
  hardwareOverride?: { cpuCores?: number; totalMemoryMb?: number },
): ResourceBudgetSnapshot {
  const hw = detectHardwareProfile(hardwareOverride);
  let mode: ResourceProfileMode = "auto";
  let updatedAt: string | null = null;
  const raw = store.getKv(RESOURCE_PROFILE_KV_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { mode?: string; updated_at?: string };
      if (parsed.mode === "auto" || parsed.mode === "low_spec" || parsed.mode === "balanced" || parsed.mode === "performance") {
        mode = parsed.mode;
      }
      updatedAt = parsed.updated_at ?? null;
    } catch {
      mode = "auto";
    }
  }
  const effective: ResourceProfileName = mode === "auto" ? hw.profile : mode;
  return {
    profile_mode: mode,
    effective_profile: effective,
    detected_profile: hw.profile,
    hardware: { cpu_cores: hw.cpu_cores, total_memory_mb: hw.total_memory_mb },
    limits: { ...RESOURCE_PRESETS[effective] },
    presets: {
      low_spec: { ...RESOURCE_PRESETS.low_spec },
      balanced: { ...RESOURCE_PRESETS.balanced },
      performance: { ...RESOURCE_PRESETS.performance },
    },
    updated_at: updatedAt,
  };
}

export function setResourceBudgetProfile(
  store: Store,
  modeRaw: string,
): ResourceBudgetSnapshot {
  if (modeRaw !== "auto" && modeRaw !== "low_spec" && modeRaw !== "balanced" && modeRaw !== "performance") {
    throw new HttpError(
      ERROR_CODES.VALIDATION_INVALID_REQUEST,
      loc(`非法资源档位：${modeRaw}`, `Invalid resource profile: ${modeRaw}`),
      loc("可选 auto / low_spec / balanced / performance", "Choose auto, low_spec, balanced, or performance"),
    );
  }
  const ts = new Date().toISOString();
  store.setKv(RESOURCE_PROFILE_KV_KEY, JSON.stringify({ mode: modeRaw, updated_at: ts }), ts);
  const snap = getResourceBudget(store);
  // 立即同步团队运行时并发上限，无需重启即可生效。
  store.setKv(
    "b8.concurrency",
    JSON.stringify({
      global: snap.limits.team_global_concurrency,
      per_harness: snap.limits.team_per_harness_concurrency,
    }),
    ts,
  );
  return snap;
}
