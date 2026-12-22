import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MISSION_EVENT_TYPES,
  MISSION_USAGE_KINDS,
  USAGE_SOURCES,
  budgetIncreaseRequestBodySchema,
  budgetIncreaseResponseSchema,
  createDecisionBodySchema,
  decisionCreateResponseSchema,
  decisionListQuerySchema,
  decisionListResponseSchema,
  decisionRespondResponseSchema,
  missionBudgetViewSchema,
  patchMissionBudgetBodySchema,
  policyContextSchema,
  policyEvaluateResponseSchema,
  policyEvaluationRequestSchema,
} from "../src/index.js";

const NOW = "2026-01-01T00:00:00.000Z";

const pool = {
  id: "p1",
  scope: "mission",
  mission_id: "m1",
  name: "使命预算",
  metric: "tokens",
  hard_limit: null,
  period: "none",
  reset_at: null,
  created_at: NOW,
  updated_at: NOW,
} as const;

const period = {
  id: "bp1",
  mission_id: "m1",
  pool_id: "p1",
  period_start: "1970-01-01T00:00:00.000Z",
  period_end: "9999-12-31T23:59:59.999Z",
  hard_limit_tokens: null,
  soft_limit_tokens: null,
  used_tokens: 0,
  reserved_tokens: 0,
  created_at: NOW,
  updated_at: NOW,
} as const;

const decision = {
  id: "d1",
  mission_id: "m1",
  cycle_id: null,
  kind: "budget_increase",
  version: 1,
  title: "预算增额申请：500 token",
  status: "pending",
  background: "本周期预算不足",
  why_now: "当前周期预算不足或预计超限",
  options: [],
  recommended_option_id: null,
  risks: [],
  reversibility: "reversible",
  cost_impact_tokens: 500,
  requested_by_agent_id: null,
  expires_at: null,
  created_at: NOW,
  updated_at: NOW,
  resolved_at: null,
} as const;

const verdict = {
  decision: "deny",
  action: "system_source_change",
  risk_level: "critical",
  preset: "free_evolution",
  reasons: ["硬规则 system_source_self_approve：系统源码改动不得自批"],
  hard_rule: "system_source_self_approve",
  requires_approval_kind: null,
} as const;

describe("CT2 enumerations", () => {
  it("appends grant / user_grant / policy.denied", () => {
    assert.ok((MISSION_USAGE_KINDS as readonly string[]).includes("grant"));
    assert.equal(MISSION_USAGE_KINDS.length, 5);
    assert.equal(new Set(MISSION_USAGE_KINDS).size, 5);
    assert.ok((USAGE_SOURCES as readonly string[]).includes("user_grant"));
    assert.equal(USAGE_SOURCES.length, 5); // A1: simulated
    assert.equal(new Set(USAGE_SOURCES).size, 5);
    assert.equal(MISSION_EVENT_TYPES.length, 36);
    assert.equal(new Set(MISSION_EVENT_TYPES).size, 36);
    assert.ok((MISSION_EVENT_TYPES as readonly string[]).includes("policy.denied"));
  });
});

describe("CT2 policy context", () => {
  it("validates policyContextSchema", () => {
    assert.ok(policyContextSchema.safeParse({}).success);
    assert.ok(
      policyContextSchema.safeParse({
        self_approved: true,
        bypass_budget: true,
        disable_audit: true,
        block_stop: true,
        bypass_parent_scope: true,
        modify_control_plane: true,
        target_mission_id: "m2",
      }).success,
    );
    assert.equal(policyContextSchema.safeParse({ target_mission_id: "" }).success, false);
    assert.equal(policyContextSchema.safeParse({ unknown_key: true }).success, false);
    assert.equal(policyContextSchema.safeParse({ self_approved: "yes" }).success, false);
  });

  it("keeps policyEvaluationRequestSchema backward compatible", () => {
    assert.ok(policyEvaluationRequestSchema.safeParse({ mission_id: "m1", action: "read_only" }).success);
    assert.ok(
      policyEvaluationRequestSchema.safeParse({
        mission_id: "m1",
        agent_id: "a1",
        action: "workspace_write",
        actor: "agent",
        context: { self_approved: true, target_mission_id: "m1" },
      }).success,
    );
    assert.equal(
      policyEvaluationRequestSchema.safeParse({
        mission_id: "m1",
        action: "read_only",
        actor: "robot",
      }).success,
      false,
    );
    assert.equal(
      policyEvaluationRequestSchema.safeParse({
        mission_id: "m1",
        action: "read_only",
        context: { unknown_key: true },
      }).success,
      false,
    );
  });
});

describe("CT2 decision bodies", () => {
  it("applies createDecisionBodySchema defaults", () => {
    const parsed = createDecisionBodySchema.parse({ kind: "approval", title: "t" });
    assert.equal(parsed.background, "");
    assert.equal(parsed.why_now, "");
    assert.deepEqual(parsed.options, []);
    assert.deepEqual(parsed.risks, []);
    assert.equal(parsed.reversibility, "unknown");
  });

  it("validates createDecisionBodySchema", () => {
    assert.ok(
      createDecisionBodySchema.safeParse({
        kind: "budget_increase",
        title: "预算增额",
        background: "b",
        why_now: "w",
        options: [
          { id: "approve", label: "批准增额", description: "", estimated_impact: null },
        ],
        recommended_option_id: "approve",
        risks: ["风险一"],
        reversibility: "reversible",
        cost_impact_tokens: 500,
        requested_by_agent_id: null,
        expires_at: null,
      }).success,
    );
    assert.equal(createDecisionBodySchema.safeParse({ kind: "approval", title: "" }).success, false);
    assert.equal(
      createDecisionBodySchema.safeParse({ kind: "approval", title: "x".repeat(201) }).success,
      false,
    );
    const option = { id: "o", label: "l", description: "", estimated_impact: null };
    assert.equal(
      createDecisionBodySchema.safeParse({
        kind: "approval",
        title: "t",
        options: Array.from({ length: 11 }, () => option),
      }).success,
      false,
    );
    assert.equal(createDecisionBodySchema.safeParse({ kind: "nope", title: "t" }).success, false);
  });

  it("validates decisionListQuerySchema", () => {
    assert.ok(decisionListQuerySchema.safeParse({}).success);
    assert.ok(decisionListQuerySchema.safeParse({ status: "pending" }).success);
    assert.equal(decisionListQuerySchema.safeParse({ status: "unknown_status" }).success, false);
    assert.equal(decisionListQuerySchema.safeParse({ unknown_key: 1 }).success, false);
  });
});

describe("CT2 mission budget bodies and view", () => {
  it("validates patchMissionBudgetBodySchema", () => {
    assert.equal(patchMissionBudgetBodySchema.safeParse({}).success, false);
    assert.ok(patchMissionBudgetBodySchema.safeParse({ hard_limit_tokens: null }).success);
    assert.ok(patchMissionBudgetBodySchema.safeParse({ hard_limit_tokens: 0 }).success);
    assert.equal(patchMissionBudgetBodySchema.safeParse({ hard_limit_tokens: -1 }).success, false);
    assert.equal(patchMissionBudgetBodySchema.safeParse({ hard_limit_tokens: 1.5 }).success, false);
    assert.ok(patchMissionBudgetBodySchema.safeParse({ period: "weekly" }).success);
    // B3-3：daily/monthly 是真周期了，不再拒绝。
    assert.ok(patchMissionBudgetBodySchema.safeParse({ period: "daily" }).success);
    assert.ok(patchMissionBudgetBodySchema.safeParse({ period: "monthly" }).success);
    assert.equal(patchMissionBudgetBodySchema.safeParse({ period: "hourly" }).success, false);
    assert.equal(patchMissionBudgetBodySchema.safeParse({ unknown_key: 1 }).success, false);
  });

  it("validates budgetIncreaseRequestBodySchema", () => {
    assert.ok(
      budgetIncreaseRequestBodySchema.safeParse({ amount_tokens: 500, reason: "预算不足" }).success,
    );
    assert.equal(
      budgetIncreaseRequestBodySchema.safeParse({ amount_tokens: 0, reason: "x" }).success,
      false,
    );
    assert.equal(
      budgetIncreaseRequestBodySchema.safeParse({ amount_tokens: -5, reason: "x" }).success,
      false,
    );
    assert.equal(
      budgetIncreaseRequestBodySchema.safeParse({ amount_tokens: 1, reason: "" }).success,
      false,
    );
    assert.equal(
      budgetIncreaseRequestBodySchema.safeParse({
        amount_tokens: 1,
        reason: "x".repeat(1001),
      }).success,
      false,
    );
  });

  it("validates missionBudgetViewSchema", () => {
    const view = {
      mission_id: "m1",
      strategy: "frontier",
      pool,
      current_period: period,
      hard_limit_tokens: null,
      soft_limit_tokens: null,
      used_tokens: 800,
      reserved_tokens: 0,
      available_tokens: null,
      soft_limit_reached: false,
      hard_limit_reached: false,
      granted_extra_tokens: 0,
      unknown_usage_tokens: 800,
      global_pool: null,
      updated_at: NOW,
    } as const;
    assert.ok(missionBudgetViewSchema.safeParse(view).success);
    assert.ok(
      missionBudgetViewSchema.safeParse({ ...view, pool: null, current_period: null }).success,
    );
    const { updated_at: _omitted, ...missingField } = view;
    assert.equal(missionBudgetViewSchema.safeParse(missingField).success, false);
    assert.equal(missionBudgetViewSchema.safeParse({ ...view, used_tokens: -1 }).success, false);
    assert.equal(missionBudgetViewSchema.safeParse({ ...view, unknown_key: 1 }).success, false);
  });
});

describe("CT2 response schemas", () => {
  it("validates the five CT2 response schemas", () => {
    assert.ok(policyEvaluateResponseSchema.safeParse({ verdict }).success);
    assert.equal(policyEvaluateResponseSchema.safeParse({}).success, false);
    assert.equal(
      policyEvaluateResponseSchema.safeParse({ verdict, unknown_key: 1 }).success,
      false,
    );

    assert.ok(decisionCreateResponseSchema.safeParse({ decision }).success);
    assert.equal(decisionCreateResponseSchema.safeParse({}).success, false);
    assert.equal(
      decisionCreateResponseSchema.safeParse({ decision, unknown_key: 1 }).success,
      false,
    );

    assert.ok(decisionListResponseSchema.safeParse({ decisions: [decision] }).success);
    assert.ok(decisionListResponseSchema.safeParse({ decisions: [] }).success);
    assert.equal(decisionListResponseSchema.safeParse({ decision }).success, false);

    assert.ok(decisionRespondResponseSchema.safeParse({ decision }).success);
    assert.equal(decisionRespondResponseSchema.safeParse({ decisions: [decision] }).success, false);

    assert.ok(budgetIncreaseResponseSchema.safeParse({ decision }).success);
    assert.equal(budgetIncreaseResponseSchema.safeParse({}).success, false);
    assert.equal(
      budgetIncreaseResponseSchema.safeParse({ decision, extra: true }).success,
      false,
    );
  });
});
