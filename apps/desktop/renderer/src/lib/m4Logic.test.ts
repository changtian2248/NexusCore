import { describe, expect, it } from "vitest";
import type {
  CapabilityProfile,
  DispatchDecision,
  TaskIsolation,
  TeamBudgetStatus,
} from "@nexuscore/contracts";
import {
  budgetRatios,
  budgetTone,
  formatTokenCount,
  pickLatestIsolation,
  sortProfiles,
  summarizeDecisionExclusions,
} from "./m4Logic.js";

function profile(harnessId: string, key: string): CapabilityProfile {
  return {
    id: `${harnessId}:${key}`,
    key,
    harness_id: harnessId,
    harness_slot: null,
    harness_profile: null,
    provider: null,
    model: null,
    effort: null,
    label: key,
    subjective: {
      ratings: { quality: 3, speed: 3, cost: 3 },
      strengths: [],
      weaknesses: [],
      best_for: [],
      notes: "",
      flagship: false,
    },
    observed: {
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
      updated_at: "2026-12-18T00:00:00.000Z",
    },
    source: "seed",
    user_overridden: false,
    created_at: "2026-12-18T00:00:00.000Z",
    updated_at: "2026-12-18T00:00:00.000Z",
  };
}

function budget(overrides: Partial<TeamBudgetStatus> = {}): TeamBudgetStatus {
  return {
    team_id: "t-1",
    hard_cap_tokens: 1000,
    soft_cap_tokens: 800,
    unknown_reserve_tokens: 100,
    used_tokens: 0,
    reserved_tokens: 0,
    available_tokens: 1000,
    soft_limit_reached: false,
    hard_limit_reached: false,
    members: [],
    updated_at: "2026-12-18T00:00:00.000Z",
    ...overrides,
  };
}

function isolation(id: string, createdAt: string): TaskIsolation {
  return {
    id,
    team_id: "t-1",
    task_id: "k-1",
    attempt_id: null,
    member_id: "m-1",
    mode: "worktree",
    main_workspace: "/ws",
    isolated_workspace: "/ws-iso",
    branch: "iso/1",
    base_ref: "main",
    commit_sha: null,
    status: "active",
    conflict_files: [],
    merge_error: null,
    created_at: createdAt,
    updated_at: createdAt,
  };
}

describe("sortProfiles", () => {
  it("按 harness_id 再按 key 排序且不改入参", () => {
    const input = [
      profile("b", "k2"),
      profile("a", "k2"),
      profile("b", "k1"),
      profile("a", "k1"),
    ];
    const snapshot = input.map((item) => item.key);
    const sorted = sortProfiles(input);
    expect(sorted.map((item) => `${item.harness_id}/${item.key}`)).toEqual([
      "a/k1",
      "a/k2",
      "b/k1",
      "b/k2",
    ]);
    expect(input.map((item) => item.key)).toEqual(snapshot);
    expect(sorted).not.toBe(input);
  });
});

describe("formatTokenCount", () => {
  it("各档位格式化", () => {
    expect(formatTokenCount(0)).toBe("0");
    expect(formatTokenCount(NaN)).toBe("0");
    expect(formatTokenCount(-5)).toBe("0");
    expect(formatTokenCount(999)).toBe("999");
    expect(formatTokenCount(1234)).toBe("1,234");
    expect(formatTokenCount(10_000_000)).toBe("1000 万");
    expect(formatTokenCount(1_234_567)).toBe("123.5 万");
    expect(formatTokenCount(400_000_000)).toBe("4.00 亿");
    expect(formatTokenCount(320_000_000)).toBe("3.20 亿");
  });
});

describe("budgetRatios", () => {
  it("正常占用", () => {
    expect(budgetRatios(budget({ used_tokens: 200, reserved_tokens: 300 }))).toEqual({
      limited: true,
      usedRatio: 0.2,
      reservedRatio: 0.3,
      freeRatio: 0.5,
    });
  });

  it("超支时 used=1、预留与空闲为 0", () => {
    const ratios = budgetRatios(budget({ used_tokens: 1500, reserved_tokens: 400 }));
    expect(ratios.usedRatio).toBe(1);
    expect(ratios.reservedRatio).toBe(0);
    expect(ratios.freeRatio).toBe(0);
  });

  it("无硬上限", () => {
    expect(budgetRatios(budget({ hard_cap_tokens: null, used_tokens: 10 }))).toEqual({
      limited: false,
      usedRatio: 0,
      reservedRatio: 0,
      freeRatio: 0,
    });
  });
});

describe("budgetTone", () => {
  it("三态", () => {
    expect(budgetTone(budget())).toBe("normal");
    expect(budgetTone(budget({ soft_limit_reached: true }))).toBe("soft");
    expect(budgetTone(budget({ hard_limit_reached: true, soft_limit_reached: true }))).toBe("hard");
  });
});

describe("pickLatestIsolation", () => {
  it("取 created_at 最新；相同取后出现者；空数组返回 null", () => {
    const a = isolation("i-1", "2026-12-18T00:00:00.000Z");
    const b = isolation("i-2", "2026-12-18T01:00:00.000Z");
    const c = isolation("i-3", "2026-12-18T01:00:00.000Z");
    expect(pickLatestIsolation([])).toBeNull();
    expect(pickLatestIsolation([a, b])).toBe(b);
    expect(pickLatestIsolation([b, a, c])).toBe(c);
  });
});

describe("summarizeDecisionExclusions", () => {
  it("展开 blockers，无 blocker 时给出默认文案", () => {
    const candidateBase = {
      role: "member" as const,
      harness_id: "h",
      harness_slot: null,
      harness_profile: null,
      model: null,
      effort: null,
      permission_mode: null,
      profile_key: "k",
      score: 0,
      feasible: false,
      reasons: [],
      estimated: { unknown_usage: true, avg_tokens: null, reserved_tokens: 100 },
    };
    const decision = {
      team_id: "t-1",
      task_id: null,
      strategy: "balanced",
      task_kind: null,
      decided_at: "2026-12-18T00:00:00.000Z",
      locked_member_id: null,
      recommended_member_id: null,
      candidates: [],
      excluded: [
        {
          ...candidateBase,
          member_id: "m-1",
          name: "甲",
          blockers: [
            { code: "budget_exceeded", message: "预算不足" },
            { code: "member_unavailable", message: "成员不可用" },
          ],
        },
        { ...candidateBase, member_id: "m-2", name: "乙", blockers: [] },
      ],
      budget: {
        hard_cap_tokens: null,
        soft_cap_tokens: null,
        used_tokens: 0,
        reserved_tokens: 0,
        available_tokens: null,
        would_reserve_tokens: 0,
        allowed: true,
        reason: null,
      },
    } as DispatchDecision;
    expect(summarizeDecisionExclusions(decision)).toEqual([
      { member_id: "m-1", name: "甲", message: "预算不足；成员不可用" },
      { member_id: "m-2", name: "乙", message: "不可用" },
    ]);
  });
});
