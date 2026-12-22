import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_DISPATCH_WEIGHTS,
  DEFAULT_SOFT_RATIO,
  DEFAULT_TEAM_HARD_CAP_TOKENS,
  DEFAULT_UNKNOWN_RESERVE_TOKENS,
  DISPATCH_STRATEGIES,
  ERROR_AREAS,
  ERROR_CODES,
  ERROR_HTTP_STATUS,
  TEAM_EVENT_TYPES,
  capabilityProfileSchema,
  createTeamTaskBodySchema,
  dispatchDecisionSchema,
  dispatchWeightsSchema,
  mergeIsolationBodySchema,
  patchProfileBodySchema,
  patchTeamBudgetBodySchema,
  patchTeamPolicyBodySchema,
  profileComboKey,
  reassignTeamTaskBodySchema,
  taskIsolationSchema,
  teamBudgetStatusSchema,
  teamEventSchema,
  teamTaskSchema,
} from "../src/index.js";

const subjective = {
  ratings: { quality: 4, speed: 3, cost: 3 },
  strengths: ["质量稳定"],
  weaknesses: ["速度一般"],
  best_for: ["通用任务"],
  notes: "",
  flagship: false,
};

const observed = {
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
  updated_at: "2026-01-01T00:00:00.000Z",
};

const baseTask = {
  id: "t1",
  team_id: "team1",
  title: "任务",
  description: "描述",
  acceptance: null,
  assignee_member_id: null,
  status: "ready",
  priority: 0,
  depends_on: [],
  writable_scope: null,
  artifacts: [],
  max_attempts: 3,
  attempt_count: 0,
  result_summary: null,
  created_by_member_id: null,
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
  started_at: null,
  ended_at: null,
};

describe("M4 errors", () => {
  it("exposes the new areas and codes", () => {
    for (const area of ["PROFILE", "DISPATCH", "BUDGET", "ISOLATION"]) {
      assert.ok(ERROR_AREAS.includes(area as never));
    }
    const expected: Array<[keyof typeof ERROR_CODES, number]> = [
      ["PROFILE_NOT_FOUND", 404],
      ["PROFILE_INVALID", 400],
      ["DISPATCH_NO_CANDIDATE", 409],
      ["DISPATCH_INVALID_STATE", 409],
      ["BUDGET_EXCEEDED", 409],
      ["BUDGET_INVALID", 400],
      ["ISOLATION_UNAVAILABLE", 409],
      ["ISOLATION_CONFLICT", 409],
      ["ISOLATION_INVALID_STATE", 409],
      ["ISOLATION_FAILED", 502],
    ];
    for (const [key, status] of expected) {
      const code = ERROR_CODES[key];
      assert.equal(typeof code, "string");
      assert.equal(ERROR_HTTP_STATUS[code], status);
    }
  });
});

describe("M4 profile", () => {
  it("builds a stable combo key", () => {
    const a = profileComboKey({ harness_id: "codex", model: "gpt-6-luna", effort: "max" });
    const b = profileComboKey({ harness_id: "codex", model: "gpt-6-luna", effort: "max" });
    assert.equal(a, b);
    assert.equal(a, "harness=codex|slot=|profile=|provider=|model=gpt-6-luna|effort=max");
    const nulls = profileComboKey({ harness_id: "codex", harness_slot: null, model: null });
    assert.equal(nulls, profileComboKey({ harness_id: "codex" }));
    assert.notEqual(a, profileComboKey({ harness_id: "codex", model: "gpt-6-luna", effort: "low" }));
    assert.equal(
      profileComboKey({ harness_id: "  codex  " }),
      profileComboKey({ harness_id: "codex" }),
    );
  });

  it("parses a valid profile and rejects bad ratings/lists", () => {
    const profile = {
      id: "p1",
      key: profileComboKey({ harness_id: "codex" }),
      harness_id: "codex",
      harness_slot: null,
      harness_profile: null,
      provider: null,
      model: null,
      effort: null,
      label: "Codex",
      subjective,
      observed,
      source: "seed",
      user_overridden: false,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    };
    assert.ok(capabilityProfileSchema.safeParse(profile).success);

    const badRating = { ...subjective, ratings: { quality: 0, speed: 3, cost: 3 } };
    assert.equal(capabilityProfileSchema.safeParse({ ...profile, subjective: badRating }).success, false);
    const badRating6 = { ...subjective, ratings: { quality: 6, speed: 3, cost: 3 } };
    assert.equal(capabilityProfileSchema.safeParse({ ...profile, subjective: badRating6 }).success, false);

    const tooMany = { ...subjective, strengths: Array.from({ length: 21 }, (_, i) => `s${i}`) };
    assert.equal(capabilityProfileSchema.safeParse({ ...profile, subjective: tooMany }).success, false);
  });

  it("validates patchProfileBodySchema", () => {
    assert.equal(patchProfileBodySchema.safeParse({}).success, false);
    assert.equal(patchProfileBodySchema.safeParse({ notes: "x".repeat(4001) }).success, false);
    assert.equal(patchProfileBodySchema.safeParse({ unknown: true }).success, false);
    assert.ok(patchProfileBodySchema.safeParse({ flagship: true }).success);
    assert.ok(patchProfileBodySchema.safeParse({ ratings: { cost: 5 } }).success);
  });
});

describe("M4 dispatch", () => {
  it("freezes default weights summing to 1", () => {
    for (const strategy of DISPATCH_STRATEGIES) {
      const w = DEFAULT_DISPATCH_WEIGHTS[strategy];
      assert.ok(Math.abs(w.quality + w.cost + w.speed - 1) < 1e-9);
    }
    assert.equal(dispatchWeightsSchema.safeParse({ quality: 0, cost: 0, speed: 0 }).success, false);
    assert.equal(dispatchWeightsSchema.safeParse({ quality: -1, cost: 1, speed: 1 }).success, false);
    assert.ok(dispatchWeightsSchema.safeParse({ quality: 1, cost: 0, speed: 0 }).success);
  });

  it("enforces member_id xor auto on reassign", () => {
    assert.equal(
      reassignTeamTaskBodySchema.safeParse({ member_id: "m1", auto: true }).success,
      false,
    );
    assert.equal(reassignTeamTaskBodySchema.safeParse({}).success, false);
    assert.ok(reassignTeamTaskBodySchema.safeParse({ auto: true }).success);
    assert.ok(reassignTeamTaskBodySchema.safeParse({ member_id: "m1" }).success);
  });

  it("parses a dispatch decision", () => {
    const candidate = {
      member_id: "m1",
      name: "成员",
      role: "member",
      harness_id: "codex",
      harness_slot: null,
      harness_profile: null,
      model: null,
      effort: null,
      permission_mode: null,
      profile_key: profileComboKey({ harness_id: "codex" }),
      score: 0.5,
      feasible: true,
      reasons: ["均衡"],
      blockers: [],
      estimated: { unknown_usage: true, avg_tokens: null, reserved_tokens: DEFAULT_UNKNOWN_RESERVE_TOKENS },
    };
    const decision = {
      team_id: "team1",
      task_id: null,
      strategy: "balanced",
      task_kind: null,
      decided_at: "2026-01-01T00:00:00.000Z",
      locked_member_id: null,
      recommended_member_id: "m1",
      candidates: [candidate],
      excluded: [],
      budget: {
        hard_cap_tokens: DEFAULT_TEAM_HARD_CAP_TOKENS,
        soft_cap_tokens: null,
        used_tokens: 0,
        reserved_tokens: 0,
        available_tokens: DEFAULT_TEAM_HARD_CAP_TOKENS,
        would_reserve_tokens: DEFAULT_UNKNOWN_RESERVE_TOKENS,
        allowed: true,
        reason: null,
      },
    };
    assert.ok(dispatchDecisionSchema.safeParse(decision).success);
  });
});

describe("M4 team policy", () => {
  it("validates patchTeamPolicyBodySchema", () => {
    assert.equal(patchTeamPolicyBodySchema.safeParse({}).success, false);
    assert.ok(patchTeamPolicyBodySchema.safeParse({ isolation_mode: "auto" }).success);
    assert.equal(patchTeamPolicyBodySchema.safeParse({ unknown: 1 }).success, false);
  });
});

describe("M4 budget", () => {
  it("freezes budget defaults", () => {
    assert.equal(DEFAULT_TEAM_HARD_CAP_TOKENS, 400_000_000);
    assert.equal(DEFAULT_UNKNOWN_RESERVE_TOKENS, 1_000_000); // 第七阶段：别让估算比整个使命预算还大
    assert.equal(DEFAULT_SOFT_RATIO, 0.8);
  });

  it("validates budget patch and status", () => {
    assert.equal(patchTeamBudgetBodySchema.safeParse({}).success, false);
    assert.ok(patchTeamBudgetBodySchema.safeParse({ hard_cap_tokens: null }).success);
    assert.equal(patchTeamBudgetBodySchema.safeParse({ hard_cap_tokens: -1 }).success, false);
    assert.ok(patchTeamBudgetBodySchema.safeParse({ member_caps: { m1: null } }).success);
    assert.ok(
      teamBudgetStatusSchema.safeParse({
        team_id: "team1",
        hard_cap_tokens: DEFAULT_TEAM_HARD_CAP_TOKENS,
        soft_cap_tokens: 320_000_000,
        unknown_reserve_tokens: DEFAULT_UNKNOWN_RESERVE_TOKENS,
        used_tokens: 0,
        reserved_tokens: 0,
        available_tokens: DEFAULT_TEAM_HARD_CAP_TOKENS,
        soft_limit_reached: false,
        hard_limit_reached: false,
        members: [{ member_id: "m1", hard_cap_tokens: null, used_tokens: 0, reserved_tokens: 0 }],
        updated_at: "2026-01-01T00:00:00.000Z",
      }).success,
    );
  });
});

describe("M4 isolation", () => {
  it("parses an isolation record and rejects auto mode", () => {
    const record = {
      id: "iso1",
      team_id: "team1",
      task_id: "t1",
      attempt_id: null,
      member_id: "m1",
      mode: "worktree",
      main_workspace: "/main",
      isolated_workspace: "/iso",
      branch: "nexuscore/team1/t1-a1",
      base_ref: "HEAD",
      commit_sha: null,
      status: "merged",
      conflict_files: [],
      merge_error: null,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    };
    assert.ok(taskIsolationSchema.safeParse(record).success);
    assert.equal(taskIsolationSchema.safeParse({ ...record, mode: "auto" }).success, false);
    assert.ok(mergeIsolationBodySchema.safeParse({}).success);
  });
});

describe("M4 team additions", () => {
  it("keeps team task contracts backward compatible", () => {
    assert.ok(createTeamTaskBodySchema.safeParse({ title: "t", description: "d", auto_dispatch: true }).success);
    assert.ok(teamTaskSchema.safeParse(baseTask).success);
    assert.ok(
      teamTaskSchema.safeParse({
        ...baseTask,
        auto_dispatch: true,
        dispatch: {
          strategy: "balanced",
          decided_at: "2026-01-01T00:00:00.000Z",
          member_id: "m1",
          score: 0.5,
          reason_summary: "均衡",
          blockers: [],
        },
      }).success,
    );
  });

  it("exposes the new team event types", () => {
    const added = [
      "dispatch.assigned",
      "dispatch.blocked",
      "dispatch.reassigned",
      "team.budget",
      "isolation.created",
      "isolation.updated",
      "isolation.merged",
      "isolation.conflict",
      "isolation.rolled_back",
    ];
    for (const type of added) {
      assert.ok(TEAM_EVENT_TYPES.includes(type as never));
    }
    assert.ok(
      teamEventSchema.safeParse({
        seq: 1,
        team_id: "team1",
        ts: "2026-01-01T00:00:00.000Z",
        type: "team.budget",
        data: { reason: "soft_limit" },
      }).success,
    );
  });
});
