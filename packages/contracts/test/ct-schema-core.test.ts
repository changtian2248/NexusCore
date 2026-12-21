import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ADAPTER_PROTOCOL_VERSION,
  ALWAYS_APPROVAL_ACTIONS,
  API_VERSION,
  BEHAVIOR_TENDENCIES,
  DECISION_AUTHORITY_PRESETS,
  DEFAULT_POLICY_MATRIX,
  ERROR_AREAS,
  ERROR_CODES,
  ERROR_HTTP_STATUS,
  HARD_DENY_RULES,
  MISSION_EVENT_TYPES,
  POLICY_ACTION_CATEGORIES,
  POLICY_ACTION_RISK,
  POLICY_DECISIONS,
  POLICY_RISK_LEVELS,
  RESOURCE_STRATEGIES,
  agentBindingSchema,
  agentSchema,
  createAgentBodySchema,
  createMissionBodySchema,
  decisionRespondBodySchema,
  decisionResponseSchema,
  decisionSchema,
  missionContractSchema,
  missionCycleSchema,
  missionEventSchema,
  missionRevisionSchema,
  missionSchema,
  patchMissionContractBodySchema,
  policyConfigSchema,
  policyEvaluationRequestSchema,
  policyRevisionSchema,
  policyVerdictSchema,
  runtimeInfoSchema,
  runtimeServerFileSchema,
  scheduleSchema,
  sessionViewSchema,
  triggerEventSchema,
  wakePolicySchema,
} from "../src/index.js";

const NOW = "2026-01-01T00:00:00.000Z";

const completionPolicy = {
  on_target: "maintain",
  on_behind: "replan",
  on_deadline: "report",
} as const;

const baseContract = {
  title: "使命标题",
  purpose: "目的",
  objective: "目标",
  deadline: null,
  review_interval: null,
  completion_policy: completionPolicy,
  decision_authority: "collaborative_delegation",
  behavior_tendency: "independent_partner",
  resource_strategy: "frontier",
} as const;

const baseMission = {
  id: "m1",
  owner_id: "u1",
  title: "使命标题",
  status: "draft",
  current_version: 1,
  contract: baseContract,
  lead_agent_id: null,
  team_id: null,
  next_wake_at: null,
  created_at: NOW,
  updated_at: NOW,
  archived_at: null,
} as const;

describe("CT presets", () => {
  it("freezes preset enumerations", () => {
    assert.equal(DECISION_AUTHORITY_PRESETS.length, 4);
    assert.equal(BEHAVIOR_TENDENCIES.length, 4);
    assert.equal(RESOURCE_STRATEGIES.length, 2);
    assert.equal(POLICY_ACTION_CATEGORIES.length, 20);
    assert.equal(new Set(POLICY_ACTION_CATEGORIES).size, 20);
    assert.equal(POLICY_RISK_LEVELS.length, 4);
    assert.equal(POLICY_DECISIONS.length, 3);
  });

  it("freezes the nine hard deny rules", () => {
    assert.equal(HARD_DENY_RULES.length, 9);
    assert.equal(new Set(HARD_DENY_RULES).size, 9);
  });

  it("covers every category in the risk map and the matrix", () => {
    for (const category of POLICY_ACTION_CATEGORIES) {
      assert.ok(POLICY_RISK_LEVELS.includes(POLICY_ACTION_RISK[category]));
    }
    assert.equal(Object.keys(POLICY_ACTION_RISK).length, POLICY_ACTION_CATEGORIES.length);

    for (const preset of DECISION_AUTHORITY_PRESETS) {
      const row = DEFAULT_POLICY_MATRIX[preset];
      assert.equal(Object.keys(row).length, POLICY_ACTION_CATEGORIES.length);
      for (const category of POLICY_ACTION_CATEGORIES) {
        assert.ok(POLICY_DECISIONS.includes(row[category]));
      }
    }
  });

  it("keeps the always-approval actions un-overridable in the matrix", () => {
    assert.equal(ALWAYS_APPROVAL_ACTIONS.length, 4);
    for (const preset of DECISION_AUTHORITY_PRESETS) {
      for (const action of ALWAYS_APPROVAL_ACTIONS) {
        assert.equal(DEFAULT_POLICY_MATRIX[preset][action], "requires_approval");
      }
    }
  });
});

describe("CT policy config", () => {
  const base = {
    decision_authority: "strict_supervision",
    behavior_tendency: "faithful_executor",
    resource_strategy: "lean",
  } as const;

  it("accepts a valid config and defaults overrides", () => {
    const parsed = policyConfigSchema.safeParse(base);
    assert.ok(parsed.success);
    assert.deepEqual(parsed.data.overrides, {});
  });

  it("rejects allow on always-approval actions and deny on read-only actions", () => {
    assert.equal(
      policyConfigSchema.safeParse({
        ...base,
        overrides: { system_source_change: "allow" },
      }).success,
      false,
    );
    assert.equal(
      policyConfigSchema.safeParse({ ...base, overrides: { read_only: "deny" } }).success,
      false,
    );
    assert.equal(
      policyConfigSchema.safeParse({
        ...base,
        overrides: { internal_analysis: "deny" },
      }).success,
      false,
    );
  });

  it("allows overriding workspace_write to allow or deny", () => {
    assert.ok(
      policyConfigSchema.safeParse({ ...base, overrides: { workspace_write: "allow" } }).success,
    );
    assert.ok(
      policyConfigSchema.safeParse({ ...base, overrides: { workspace_write: "deny" } }).success,
    );
  });

  it("validates revisions, evaluation requests and verdicts", () => {
    const config = { ...base, overrides: { workspace_write: "allow" } };
    assert.ok(
      policyRevisionSchema.safeParse({
        id: "pr1",
        mission_id: "m1",
        version: 1,
        config,
        created_by: "u1",
        effective_at: null,
        created_at: NOW,
      }).success,
    );
    assert.equal(
      policyRevisionSchema.safeParse({
        id: "pr1",
        mission_id: "m1",
        version: 0,
        config,
        created_by: "u1",
        effective_at: null,
        created_at: NOW,
      }).success,
      false,
    );

    assert.ok(
      policyEvaluationRequestSchema.safeParse({ mission_id: "m1", action: "workspace_write" })
        .success,
    );
    assert.equal(
      policyEvaluationRequestSchema.safeParse({ mission_id: "m1", action: "unknown_action" })
        .success,
      false,
    );
    assert.equal(
      policyEvaluationRequestSchema.safeParse({
        mission_id: "m1",
        action: "read_only",
        summary: "x".repeat(501),
      }).success,
      false,
    );

    const verdict = {
      decision: "requires_approval",
      action: "system_source_change",
      risk_level: "critical",
      preset: "free_evolution",
      reasons: ["系统源码改动必须人工审批"],
      hard_rule: null,
      requires_approval_kind: "approval",
    };
    assert.ok(policyVerdictSchema.safeParse(verdict).success);
    assert.equal(
      policyVerdictSchema.safeParse({ ...verdict, hard_rule: "not_a_rule" }).success,
      false,
    );
    assert.equal(
      policyVerdictSchema.safeParse({ ...verdict, requires_approval_kind: "bogus" }).success,
      false,
    );
  });
});

describe("CT mission contract", () => {
  it("parses a minimal contract with defaults", () => {
    const parsed = missionContractSchema.safeParse(baseContract);
    assert.ok(parsed.success);
    assert.deepEqual(parsed.data.metrics, []);
    assert.deepEqual(parsed.data.scope, []);
    assert.deepEqual(parsed.data.non_goals, []);
    assert.deepEqual(parsed.data.resource_refs, []);
    assert.deepEqual(parsed.data.wake_policy, {
      mode: "agent_decides",
      min_cooldown_seconds: 3600,
      interval_seconds: null,
      max_next_wake_days: 30,
      timezone: "UTC",
    });
  });

  it("requires purpose and objective and rejects unknown keys", () => {
    const { purpose, ...withoutPurpose } = baseContract;
    void purpose;
    assert.equal(missionContractSchema.safeParse(withoutPurpose).success, false);
    const { objective, ...withoutObjective } = baseContract;
    void objective;
    assert.equal(missionContractSchema.safeParse(withoutObjective).success, false);
    assert.equal(
      missionContractSchema.safeParse({ ...baseContract, unknown_key: 1 }).success,
      false,
    );
    // B11：创建体 = 契约平铺 + 可选 lead/预算，不再是同一个 schema 对象。
    assert.ok(createMissionBodySchema.safeParse(baseContract).success);
    assert.ok(createMissionBodySchema.safeParse({ ...baseContract,
      lead: { mode: "lead_chat", instance_id: "i1" }, budget: { hard_limit_tokens: 3000000, period: "weekly" } }).success);
    assert.equal(createMissionBodySchema.safeParse({ ...baseContract, unknown_key: 1 }).success, false);
  });

  it("validates patchMissionContractBodySchema", () => {
    assert.equal(
      patchMissionContractBodySchema.safeParse({ contract: baseContract }).success,
      false,
    );
    assert.equal(
      patchMissionContractBodySchema.safeParse({ base_version: 0, contract: baseContract })
        .success,
      false,
    );
    assert.ok(
      patchMissionContractBodySchema.safeParse({ base_version: 1, contract: baseContract })
        .success,
    );
    assert.equal(
      patchMissionContractBodySchema.safeParse({
        base_version: 1,
        contract: baseContract,
        change_summary: "x".repeat(501),
      }).success,
      false,
    );
  });

  it("parses mission and revision views and rejects bad status/unknown fields", () => {
    assert.ok(missionSchema.safeParse(baseMission).success);
    assert.equal(
      missionSchema.safeParse({ ...baseMission, status: "unknown_state" }).success,
      false,
    );
    assert.equal(missionSchema.safeParse({ ...baseMission, extra: true }).success, false);

    assert.ok(
      missionRevisionSchema.safeParse({
        id: "rev1",
        mission_id: "m1",
        version: 1,
        contract: baseContract,
        change_summary: null,
        approved_by: null,
        effective_at: null,
        created_at: NOW,
      }).success,
    );
  });
});

describe("CT cycle", () => {
  it("applies wake policy defaults and rejects invalid values", () => {
    const parsed = wakePolicySchema.safeParse({});
    assert.ok(parsed.success);
    assert.deepEqual(parsed.data, {
      mode: "agent_decides",
      min_cooldown_seconds: 3600,
      interval_seconds: null,
      max_next_wake_days: 30,
      timezone: "UTC",
    });
    assert.equal(wakePolicySchema.safeParse({ min_cooldown_seconds: -1 }).success, false);
    assert.equal(wakePolicySchema.safeParse({ max_next_wake_days: 0 }).success, false);
    assert.equal(wakePolicySchema.safeParse({ mode: "always" }).success, false);
  });

  it("validates cycles, schedules and trigger events", () => {
    const cycle = {
      id: "c1",
      mission_id: "m1",
      cycle_no: 1,
      trigger_kind: "timer",
      trigger_event_id: null,
      status: "running",
      summary: null,
      lease_owner: null,
      lease_expires_at: null,
      started_at: NOW,
      ended_at: null,
      created_at: NOW,
    };
    assert.ok(missionCycleSchema.safeParse(cycle).success);
    assert.equal(missionCycleSchema.safeParse({ ...cycle, cycle_no: 0 }).success, false);
    assert.equal(missionCycleSchema.safeParse({ ...cycle, status: "done" }).success, false);

    const schedule = {
      id: "s1",
      mission_id: "m1",
      kind: "wake",
      status: "active",
      next_wake_at: NOW,
      timezone: "UTC",
      interval_seconds: 3600,
      reason: null,
      created_by_agent_id: null,
      dedupe_key: null,
      created_at: NOW,
      updated_at: NOW,
    };
    assert.ok(scheduleSchema.safeParse(schedule).success);
    assert.equal(scheduleSchema.safeParse({ ...schedule, interval_seconds: 0 }).success, false);
    assert.equal(scheduleSchema.safeParse({ ...schedule, kind: "cron" }).success, false);

    const trigger = {
      id: "te1",
      mission_id: "m1",
      kind: "event",
      source: "webhook",
      dedupe_key: "k1",
      payload: { foo: 1 },
      status: "pending",
      cycle_id: null,
      received_at: NOW,
      processed_at: null,
    };
    assert.ok(triggerEventSchema.safeParse(trigger).success);
    assert.equal(triggerEventSchema.safeParse({ ...trigger, source: "" }).success, false);
    assert.equal(triggerEventSchema.safeParse({ ...trigger, unknown: 1 }).success, false);
  });
});

describe("CT agent", () => {
  const agent = {
    id: "a1",
    mission_id: "m1",
    role: "lead",
    name: "主 Agent",
    status: "active",
    behavior_tendency: null,
    memory_scope: "mission",
    current_binding_id: null,
    created_at: NOW,
    updated_at: NOW,
  };

  it("validates agent, binding and create body", () => {
    assert.ok(agentSchema.safeParse(agent).success);
    assert.equal(agentSchema.safeParse({ ...agent, role: "boss" }).success, false);
    assert.equal(agentSchema.safeParse({ ...agent, name: "" }).success, false);
    assert.equal(agentSchema.safeParse({ ...agent, extra: 1 }).success, false);

    assert.ok(
      agentBindingSchema.safeParse({
        id: "b1",
        agent_id: "a1",
        mission_id: "m1",
        harness_id: "codex",
        model: null,
        effort: null,
        permission_mode: null,
        harness_slot: null,
        harness_profile: null,
        session_id: null,
        status: "active",
        created_at: NOW,
        retired_at: null,
      }).success,
    );

    assert.ok(
      createAgentBodySchema.safeParse({ mission_id: "m1", role: "member", name: "成员" })
        .success,
    );
    assert.equal(
      createAgentBodySchema.safeParse({ mission_id: "m1", role: "member", name: "" }).success,
      false,
    );
    assert.equal(
      createAgentBodySchema.safeParse({
        mission_id: "m1",
        role: "member",
        name: "x".repeat(81),
      }).success,
      false,
    );
  });
});

describe("CT decision", () => {
  const decision = {
    id: "d1",
    mission_id: "m1",
    cycle_id: null,
    kind: "approval",
    version: 1,
    title: "是否合并",
    status: "pending",
    background: "背景",
    why_now: "现在",
    options: [{ id: "o1", label: "批准", description: "", estimated_impact: null }],
    recommended_option_id: "o1",
    risks: ["风险"],
    reversibility: "reversible",
    cost_impact_tokens: null,
    requested_by_agent_id: null,
    expires_at: null,
    created_at: NOW,
    updated_at: NOW,
    resolved_at: null,
  };

  it("validates decisions, responses and respond bodies", () => {
    assert.ok(decisionSchema.safeParse(decision).success);
    assert.equal(decisionSchema.safeParse({ ...decision, reversibility: "maybe" }).success, false);
    assert.equal(decisionSchema.safeParse({ ...decision, version: 0 }).success, false);

    assert.ok(
      decisionResponseSchema.safeParse({
        id: "dr1",
        decision_id: "d1",
        response: "approve",
        option_id: "o1",
        conditions: null,
        responded_by: "u1",
        created_at: NOW,
      }).success,
    );
    assert.equal(
      decisionResponseSchema.safeParse({
        id: "dr1",
        decision_id: "d1",
        response: "maybe",
        option_id: null,
        conditions: null,
        responded_by: "u1",
        created_at: NOW,
      }).success,
      false,
    );

    assert.ok(decisionRespondBodySchema.safeParse({ response: "reject" }).success);
    assert.equal(
      decisionRespondBodySchema.safeParse({ response: "nope" }).success,
      false,
    );
    assert.equal(
      decisionRespondBodySchema.safeParse({ response: "approve", base_version: 0 }).success,
      false,
    );
  });
});

describe("CT mission events", () => {
  it("freezes 32 unique event types", () => {
    assert.equal(MISSION_EVENT_TYPES.length, 36);
    assert.equal(new Set(MISSION_EVENT_TYPES).size, 36);
  });

  it("parses events and rejects bad schema_version/visibility", () => {
    const event = {
      id: "e1",
      mission_id: "m1",
      seq: 1,
      cycle_id: null,
      task_id: null,
      agent_id: null,
      type: "mission.created",
      data: {},
      dedupe_key: null,
      schema_version: 1,
      visibility: "user",
      created_at: NOW,
    };
    assert.ok(missionEventSchema.safeParse(event).success);
    assert.equal(missionEventSchema.safeParse({ ...event, schema_version: 2 }).success, false);
    assert.equal(missionEventSchema.safeParse({ ...event, visibility: "public" }).success, false);
    assert.equal(missionEventSchema.safeParse({ ...event, type: "mission.unknown" }).success, false);
  });
});

describe("CT runtime", () => {
  it("validates runtime info and the discovery file", () => {
    const info = {
      name: "nexuscore-runtime",
      server_version: "0.1.0",
      api_version: "1.0.0",
      adapter_protocol_version: 1,
      pid: 1234,
      host: "127.0.0.1",
      port: 43110,
      started_at: NOW,
      ws_path: "/ws",
    };
    assert.ok(runtimeInfoSchema.safeParse(info).success);
    assert.equal(runtimeInfoSchema.safeParse({ ...info, name: "other" }).success, false);
    assert.equal(runtimeInfoSchema.safeParse({ ...info, ws_path: "/socket" }).success, false);

    const file = {
      host: "127.0.0.1",
      port: 43110,
      token_file: "owner-token", // C5：令牌本体不进 server.json
      pid: 1234,
      started_at: NOW,
      api_version: "1.0.0",
      server_version: "0.1.0",
    };
    assert.ok(runtimeServerFileSchema.safeParse(file).success);
    const { token_file, ...withoutToken } = file;
    void token_file;
    assert.equal(runtimeServerFileSchema.safeParse({ ...file, token: "secret" }).success, false, "C5：带令牌本体的 server.json 不合法");
    assert.equal(runtimeServerFileSchema.safeParse(withoutToken).success, false);
  });
});

describe("CT error codes", () => {
  it("appends the eight new areas", () => {
    for (const area of [
      "MISSION",
      "CYCLE",
      "SCHEDULE",
      "POLICY",
      "DECISION",
      "MEMORY",
      "REVIEW",
      "RUNTIME",
    ]) {
      assert.ok(ERROR_AREAS.includes(area as never));
    }
  });

  it("appends the 21 new codes with prefixes and statuses", () => {
    const expected: Array<[keyof typeof ERROR_CODES, string, number]> = [
      ["MISSION_NOT_FOUND", "NXC-MISSION-NOT_FOUND", 404],
      ["MISSION_INVALID_STATE", "NXC-MISSION-INVALID_STATE", 409],
      ["MISSION_VERSION_CONFLICT", "NXC-MISSION-VERSION_CONFLICT", 409],
      ["MISSION_INVALID_CONTRACT", "NXC-MISSION-INVALID_CONTRACT", 400],
      ["CYCLE_NOT_FOUND", "NXC-CYCLE-NOT_FOUND", 404],
      ["CYCLE_LEASE_CONFLICT", "NXC-CYCLE-LEASE_CONFLICT", 409],
      ["CYCLE_INVALID_STATE", "NXC-CYCLE-INVALID_STATE", 409],
      ["SCHEDULE_NOT_FOUND", "NXC-SCHEDULE-NOT_FOUND", 404],
      ["SCHEDULE_INVALID", "NXC-SCHEDULE-INVALID", 400],
      ["POLICY_DENIED", "NXC-POLICY-DENIED", 403],
      ["POLICY_APPROVAL_REQUIRED", "NXC-POLICY-APPROVAL_REQUIRED", 409],
      ["POLICY_INVALID", "NXC-POLICY-INVALID", 400],
      ["DECISION_NOT_FOUND", "NXC-DECISION-NOT_FOUND", 404],
      ["DECISION_INVALID_STATE", "NXC-DECISION-INVALID_STATE", 409],
      ["DECISION_EXPIRED", "NXC-DECISION-EXPIRED", 409],
      ["MEMORY_NOT_FOUND", "NXC-MEMORY-NOT_FOUND", 404],
      ["MEMORY_INVALID", "NXC-MEMORY-INVALID", 400],
      ["REVIEW_NOT_FOUND", "NXC-REVIEW-NOT_FOUND", 404],
      ["REVIEW_INVALID_STATE", "NXC-REVIEW-INVALID_STATE", 409],
      ["RUNTIME_CONFIG_INVALID", "NXC-RUNTIME-CONFIG_INVALID", 400],
      ["RUNTIME_NOT_ALLOWED", "NXC-RUNTIME-NOT_ALLOWED", 403],
    ];
    assert.equal(expected.length, 21);
    for (const [key, code, status] of expected) {
      assert.equal(ERROR_CODES[key], code);
      assert.equal(ERROR_HTTP_STATUS[ERROR_CODES[key]], status);
    }
  });
});

describe("CT backward compatibility", () => {
  it("keeps contract versions and legacy session views intact", () => {
    assert.equal(API_VERSION, "1.0.0");
    assert.equal(ADAPTER_PROTOCOL_VERSION, 1);
    assert.ok(
      sessionViewSchema.safeParse({
        id: "s1",
        title: "旧会话",
        harness: "codex",
        harness_locked: false,
        harness_session_id: null,
        harness_slot: null,
        harness_profile: null,
        model: null,
        effort: null,
        permission_mode: null,
        workspace_path: null,
        status: "idle",
        adapter_protocol_version: 1,
        created_at: NOW,
        updated_at: NOW,
        last_seq: 0,
      }).success,
    );
  });
});
