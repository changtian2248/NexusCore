import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MISSION_EVENT_TYPES,
  missionActionBodySchema,
  missionDetailSchema,
  missionEventsPageSchema,
  missionEventsQuerySchema,
  missionListQuerySchema,
  wakeMissionBodySchema,
  wakeMissionResponseSchema,
  wakePolicySchema,
} from "../src/index.js";

const NOW = "2026-01-01T00:00:00.000Z";

const contract = {
  title: "使命标题",
  purpose: "目的",
  objective: "目标",
  deadline: null,
  review_interval: null,
  completion_policy: {
    on_target: "maintain",
    on_behind: "replan",
    on_deadline: "report",
  },
  decision_authority: "collaborative_delegation",
  behavior_tendency: "independent_partner",
  resource_strategy: "frontier",
} as const;

const mission = {
  id: "m1",
  owner_id: "u1",
  title: "使命标题",
  status: "sleeping",
  current_version: 1,
  contract,
  lead_agent_id: "a1",
  team_id: null,
  next_wake_at: null,
  created_at: NOW,
  updated_at: NOW,
  archived_at: null,
} as const;

const agent = {
  id: "a1",
  mission_id: "m1",
  role: "lead",
  name: "主 Agent",
  status: "active",
  behavior_tendency: "independent_partner",
  memory_scope: "mission",
  current_binding_id: null,
  created_at: NOW,
  updated_at: NOW,
} as const;

const schedule = {
  id: "s1",
  mission_id: "m1",
  kind: "wake",
  status: "active",
  next_wake_at: null,
  timezone: "UTC",
  interval_seconds: 60,
  reason: null,
  created_by_agent_id: null,
  dedupe_key: null,
  created_at: NOW,
  updated_at: NOW,
} as const;

const cycle = {
  id: "c1",
  mission_id: "m1",
  cycle_no: 1,
  trigger_kind: "manual",
  trigger_event_id: null,
  status: "running",
  summary: null,
  lease_owner: null,
  lease_expires_at: null,
  started_at: NOW,
  ended_at: null,
  created_at: NOW,
} as const;

const trigger = {
  id: "t1",
  mission_id: "m1",
  kind: "manual",
  source: "user",
  dedupe_key: "manual:m1:1",
  payload: {},
  status: "pending",
  cycle_id: null,
  received_at: NOW,
  processed_at: null,
} as const;

const missionEvent = {
  id: "e1",
  mission_id: "m1",
  seq: 1,
  cycle_id: null,
  task_id: null,
  agent_id: null,
  type: "cycle.cancelled",
  data: {},
  dedupe_key: null,
  schema_version: 1,
  visibility: "mission",
  created_at: NOW,
} as const;

describe("CT1 wake policy interval_seconds", () => {
  it("defaults interval_seconds to null and accepts a positive integer", () => {
    const parsed = wakePolicySchema.safeParse({});
    assert.ok(parsed.success);
    assert.equal(parsed.data.interval_seconds, null);

    const withInterval = wakePolicySchema.safeParse({ interval_seconds: 60 });
    assert.ok(withInterval.success);
    assert.equal(withInterval.data.interval_seconds, 60);

    const explicitNull = wakePolicySchema.safeParse({ interval_seconds: null });
    assert.ok(explicitNull.success);
    assert.equal(explicitNull.data.interval_seconds, null);
  });

  it("rejects zero, negative and fractional interval_seconds", () => {
    assert.equal(wakePolicySchema.safeParse({ interval_seconds: 0 }).success, false);
    assert.equal(wakePolicySchema.safeParse({ interval_seconds: -1 }).success, false);
    assert.equal(wakePolicySchema.safeParse({ interval_seconds: 1.5 }).success, false);
  });
});

describe("CT1 mission event types", () => {
  it("includes cycle.cancelled and policy.denied, freezes 36 unique types (B11/B12 +feedback.received +agent.created)", () => {
    assert.ok((MISSION_EVENT_TYPES as readonly string[]).includes("cycle.cancelled"));
    assert.ok((MISSION_EVENT_TYPES as readonly string[]).includes("policy.denied"));
    assert.equal(MISSION_EVENT_TYPES.length, 36);
    assert.equal(new Set(MISSION_EVENT_TYPES).size, 36);
  });
});

describe("CT1 mission action bodies", () => {
  it("validates missionActionBodySchema", () => {
    assert.ok(missionActionBodySchema.safeParse({}).success);
    assert.ok(missionActionBodySchema.safeParse({ reason: "x" }).success);
    assert.equal(missionActionBodySchema.safeParse({ reason: "" }).success, false);
    assert.equal(missionActionBodySchema.safeParse({ reason: "x".repeat(501) }).success, false);
    assert.equal(missionActionBodySchema.safeParse({ unknown_key: 1 }).success, false);
  });

  it("validates wakeMissionBodySchema", () => {
    assert.ok(wakeMissionBodySchema.safeParse({}).success);
    assert.ok(
      wakeMissionBodySchema.safeParse({ reason: "手动唤醒", client_request_id: "req-1" }).success,
    );
    assert.equal(wakeMissionBodySchema.safeParse({ client_request_id: "" }).success, false);
    assert.equal(
      wakeMissionBodySchema.safeParse({ client_request_id: "x".repeat(121) }).success,
      false,
    );
    assert.equal(wakeMissionBodySchema.safeParse({ unknown_key: 1 }).success, false);
  });
});

describe("CT1 mission queries", () => {
  it("applies missionListQuerySchema defaults, coercion and bounds", () => {
    const empty = missionListQuerySchema.safeParse({});
    assert.ok(empty.success);
    assert.deepEqual(empty.data, { limit: 50 });

    const coerced = missionListQuerySchema.safeParse({ status: "sleeping", limit: "10" });
    assert.ok(coerced.success);
    assert.deepEqual(coerced.data, { status: "sleeping", limit: 10 });

    assert.equal(missionListQuerySchema.safeParse({ status: "unknown" }).success, false);
    assert.equal(missionListQuerySchema.safeParse({ limit: 0 }).success, false);
    assert.equal(missionListQuerySchema.safeParse({ limit: 201 }).success, false);
    assert.equal(missionListQuerySchema.safeParse({ limit: 10, extra: "x" }).success, false);
  });

  it("applies missionEventsQuerySchema defaults, coercion and bounds", () => {
    const empty = missionEventsQuerySchema.safeParse({});
    assert.ok(empty.success);
    assert.deepEqual(empty.data, { after_seq: 0, limit: 100 });

    const coerced = missionEventsQuerySchema.safeParse({ after_seq: "5", limit: "20" });
    assert.ok(coerced.success);
    assert.deepEqual(coerced.data, { after_seq: 5, limit: 20 });

    assert.equal(missionEventsQuerySchema.safeParse({ after_seq: -1 }).success, false);
    assert.equal(missionEventsQuerySchema.safeParse({ limit: 501 }).success, false);
    assert.equal(missionEventsQuerySchema.safeParse({ limit: 0 }).success, false);
  });
});

describe("CT1 mission views", () => {
  it("parses missionDetailSchema and rejects missing/unknown fields", () => {
    const detail = {
      mission,
      agents: [agent],
      schedules: [schedule],
      active_cycle: cycle,
      latest_cycle: cycle,
    };
    assert.ok(missionDetailSchema.safeParse(detail).success);
    assert.ok(
      missionDetailSchema.safeParse({
        mission,
        agents: [],
        schedules: [],
        active_cycle: null,
        latest_cycle: null,
      }).success,
    );

    const { schedules, ...withoutSchedules } = detail;
    void schedules;
    assert.equal(missionDetailSchema.safeParse(withoutSchedules).success, false);
    assert.equal(missionDetailSchema.safeParse({ ...detail, unknown_key: 1 }).success, false);
  });

  it("parses wakeMissionResponseSchema and rejects unknown fields", () => {
    assert.ok(wakeMissionResponseSchema.safeParse({ mission, trigger }).success);
    assert.equal(wakeMissionResponseSchema.safeParse({ mission }).success, false);
    assert.equal(
      wakeMissionResponseSchema.safeParse({ mission, trigger, unknown_key: 1 }).success,
      false,
    );
  });

  it("parses missionEventsPageSchema and rejects missing has_more / unknown keys", () => {
    const page = {
      events: [missionEvent],
      last_seq: 1,
      head_seq: 1,
      has_more: false,
    };
    const parsed = missionEventsPageSchema.safeParse(page);
    assert.ok(parsed.success);
    assert.equal(parsed.data.events.length, 1);

    const { has_more, ...withoutHasMore } = page;
    void has_more;
    assert.equal(missionEventsPageSchema.safeParse(withoutHasMore).success, false);
    assert.equal(missionEventsPageSchema.safeParse({ ...page, unknown_key: 1 }).success, false);
  });
});
