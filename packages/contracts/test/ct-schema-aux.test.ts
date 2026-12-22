import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  FINDING_DISPOSITIONS,
  MEMORY_ENTRY_STATUSES,
  MEMORY_LAYERS,
  MEMORY_PRIVACY_LEVELS,
  MEMORY_SOURCE_KINDS,
  MEMORY_VALIDATION_STATUSES,
  MISSION_USAGE_KINDS,
  RESOURCE_METRICS,
  RESOURCE_POOL_PERIODS,
  RESOURCE_POOL_SCOPES,
  REVIEW_RUN_STATUSES,
  REVIEW_SEVERITIES,
  USAGE_RESERVATION_STATUSES,
  USAGE_SOURCES,
  budgetPeriodSchema,
  createMemoryEntryBodySchema,
  createSessionBodySchema,
  memoryEntrySchema,
  memorySourceSchema,
  missionBudgetSummarySchema,
  missionUsageLedgerEntrySchema,
  resourcePoolSchema,
  reviewFindingSchema,
  reviewIsolationSchema,
  reviewRunSchema,
  sessionViewSchema,
} from "../src/index.js";

const NOW = "2026-01-01T00:00:00.000Z";

const pool = {
  id: "p1",
  scope: "mission",
  mission_id: "m1",
  name: "主令牌池",
  metric: "tokens",
  hard_limit: null,
  period: "mission_total",
  reset_at: null,
  created_at: NOW,
  updated_at: NOW,
} as const;

const period = {
  id: "bp1",
  mission_id: "m1",
  pool_id: "p1",
  period_start: NOW,
  period_end: NOW,
  hard_limit_tokens: null,
  soft_limit_tokens: null,
  used_tokens: 0,
  reserved_tokens: 0,
  created_at: NOW,
  updated_at: NOW,
} as const;

const ledgerEntry = {
  id: "u1",
  mission_id: "m1",
  period_id: null,
  agent_id: null,
  cycle_id: null,
  task_id: null,
  metric: "tokens",
  kind: "reserve",
  reserved_amount: 100,
  settled_amount: null,
  source: "estimate",
  status: "reserved",
  created_at: NOW,
  updated_at: NOW,
} as const;

const memoryEntry = {
  id: "mem1",
  mission_id: "m1",
  agent_id: null,
  layer: "working",
  scope: "mission",
  title: "记忆标题",
  content: "内容",
  structured: null,
  source_refs: [],
  confidence: 0.5,
  privacy: "mission",
  validation_status: "unverified",
  status: "active",
  expires_at: null,
  superseded_by: null,
  created_at: NOW,
  updated_at: NOW,
} as const;

const isolation = {
  fresh_session: true,
  memory_injection: "none",
  history_passed: false,
  resume_disabled: true,
  harness_auto_memory: "isolated",
  project_instructions: "isolated",
  degradation_labels: [],
  notes: null,
} as const;

const reviewRun = {
  id: "rr1",
  mission_id: "m1",
  cycle_id: null,
  reviewer_agent_id: null,
  reviewer_session_id: null,
  harness_id: "codex",
  model: null,
  status: "completed",
  isolation,
  report_artifact_id: null,
  report_summary: null,
  started_at: null,
  ended_at: null,
  created_at: NOW,
} as const;

const finding = {
  id: "f1",
  review_run_id: "rr1",
  mission_id: "m1",
  finding_no: 1,
  title: "问题",
  category: "correctness",
  severity: "medium",
  observation: "观察",
  evidence: null,
  impact: null,
  suggestion: null,
  estimated_cost: null,
  confidence: null,
  disposition: "unreviewed",
  disposition_reason: null,
  created_at: NOW,
  updated_at: NOW,
} as const;

const legacySession = {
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
} as const;

describe("CT mission budget", () => {
  it("freezes resource enumerations", () => {
    assert.equal(RESOURCE_METRICS.length, 5);
    assert.equal(new Set(RESOURCE_METRICS).size, 5);
    assert.equal(RESOURCE_POOL_SCOPES.length, 2);
    assert.equal(new Set(RESOURCE_POOL_SCOPES).size, 2);
    assert.equal(RESOURCE_POOL_PERIODS.length, 5);
    assert.equal(new Set(RESOURCE_POOL_PERIODS).size, 5);
    assert.equal(MISSION_USAGE_KINDS.length, 5);
    assert.equal(new Set(MISSION_USAGE_KINDS).size, 5);
    assert.equal(USAGE_SOURCES.length, 5); // A1: simulated
    assert.equal(new Set(USAGE_SOURCES).size, 5);
    assert.equal(USAGE_RESERVATION_STATUSES.length, 3);
    assert.equal(new Set(USAGE_RESERVATION_STATUSES).size, 3);
  });

  it("validates resource pools", () => {
    assert.ok(resourcePoolSchema.safeParse(pool).success);
    assert.ok(resourcePoolSchema.safeParse({ ...pool, hard_limit: -1 }).success === false);
    assert.ok(resourcePoolSchema.safeParse({ ...pool, unknown_key: 1 }).success === false);
  });

  it("validates budget periods", () => {
    assert.ok(budgetPeriodSchema.safeParse(period).success);
    assert.ok(budgetPeriodSchema.safeParse({ ...period, used_tokens: -1 }).success === false);
    assert.ok(budgetPeriodSchema.safeParse({ ...period, reserved_tokens: -1 }).success === false);
    assert.ok(budgetPeriodSchema.safeParse({ ...period, hard_limit_tokens: 1000 }).success);
  });

  it("validates usage ledger entries", () => {
    assert.ok(missionUsageLedgerEntrySchema.safeParse(ledgerEntry).success);
    assert.ok(
      missionUsageLedgerEntrySchema.safeParse({ ...ledgerEntry, reserved_amount: -5 }).success ===
        false,
    );
    assert.ok(missionUsageLedgerEntrySchema.safeParse({ ...ledgerEntry, settled_amount: 0 }).success);
    assert.ok(
      missionUsageLedgerEntrySchema.safeParse({ ...ledgerEntry, settled_amount: -1 }).success ===
        false,
    );
  });

  it("parses a mission budget summary with nested pools and periods", () => {
    const parsed = missionBudgetSummarySchema.safeParse({
      mission_id: "m1",
      pools: [pool],
      periods: [period],
      granted_extra_tokens: 0,
      updated_at: NOW,
    });
    assert.ok(parsed.success);
    assert.equal(parsed.data.pools.length, 1);
    assert.equal(parsed.data.periods.length, 1);
    assert.equal(parsed.data.granted_extra_tokens, 0);
    assert.ok(
      missionBudgetSummarySchema.safeParse({
        mission_id: "m1",
        pools: [],
        periods: [],
        granted_extra_tokens: -1,
        updated_at: NOW,
      }).success === false,
    );
  });
});

describe("CT memory", () => {
  it("freezes memory enumerations", () => {
    assert.equal(MEMORY_LAYERS.length, 8);
    assert.equal(new Set(MEMORY_LAYERS).size, 8);
    assert.equal(MEMORY_PRIVACY_LEVELS.length, 3);
    assert.equal(MEMORY_VALIDATION_STATUSES.length, 5);
    assert.equal(MEMORY_ENTRY_STATUSES.length, 3);
    assert.equal(MEMORY_SOURCE_KINDS.length, 7);
    assert.equal(new Set(MEMORY_SOURCE_KINDS).size, 7);
  });

  it("validates memory entries", () => {
    assert.ok(memoryEntrySchema.safeParse(memoryEntry).success);
    assert.ok(memoryEntrySchema.safeParse({ ...memoryEntry, confidence: 1.1 }).success === false);
    assert.ok(memoryEntrySchema.safeParse({ ...memoryEntry, layer: "unknown" }).success === false);
    assert.ok(
      memoryEntrySchema.safeParse({ ...memoryEntry, structured: { a: 1 } }).success,
    );
  });

  it("validates memory sources and the create body defaults", () => {
    assert.ok(
      memorySourceSchema.safeParse({
        id: "ms1",
        memory_id: null,
        mission_id: null,
        kind: "event",
        ref: "evt-1",
        excerpt: null,
        observed_at: NOW,
        created_at: NOW,
      }).success,
    );

    const parsed = createMemoryEntryBodySchema.safeParse({
      mission_id: "m1",
      layer: "project",
      title: "标题",
      content: "内容",
    });
    assert.ok(parsed.success);
    assert.equal(parsed.data.scope, "mission");
    assert.equal(parsed.data.confidence, 0.5);
    assert.equal(parsed.data.privacy, "mission");
    assert.equal(parsed.data.validation_status, "unverified");
    assert.deepEqual(parsed.data.source_refs, []);

    assert.ok(
      createMemoryEntryBodySchema.safeParse({
        mission_id: "m1",
        layer: "project",
        title: "标题",
        content: "",
      }).success === false,
    );
    assert.ok(
      createMemoryEntryBodySchema.safeParse({
        mission_id: "m1",
        layer: "project",
        title: "标题",
        content: "内容",
        unknown_key: 1,
      }).success === false,
    );
  });
});

describe("CT review isolation", () => {
  it("freezes review enumerations", () => {
    assert.equal(REVIEW_RUN_STATUSES.length, 5);
    assert.equal(new Set(REVIEW_RUN_STATUSES).size, 5);
    assert.equal(REVIEW_SEVERITIES.length, 5);
    assert.equal(new Set(REVIEW_SEVERITIES).size, 5);
    assert.equal(FINDING_DISPOSITIONS.length, 6);
    assert.equal(new Set(FINDING_DISPOSITIONS).size, 6);
  });

  it("accepts an isolated review and rejects degraded injections", () => {
    assert.ok(reviewIsolationSchema.safeParse(isolation).success);
    assert.ok(
      reviewIsolationSchema.safeParse({ ...isolation, memory_injection: "full" }).success === false,
    );
    assert.ok(
      reviewIsolationSchema.safeParse({ ...isolation, harness_auto_memory: "on" }).success === false,
    );
    assert.ok(
      reviewIsolationSchema.safeParse({ ...isolation, degradation_labels: ["no_memory"] }).success,
    );
  });

  it("validates review runs and findings", () => {
    assert.ok(reviewRunSchema.safeParse(reviewRun).success);
    assert.ok(reviewRunSchema.safeParse({ ...reviewRun, status: "unknown" }).success === false);
    assert.ok(reviewFindingSchema.safeParse(finding).success);
    assert.ok(reviewFindingSchema.safeParse({ ...finding, finding_no: 0 }).success === false);
    assert.ok(reviewFindingSchema.safeParse({ ...finding, severity: "blocker" }).success === false);
  });
});

describe("CT session visibility", () => {
  it("accepts mission_id and keeps legacy session views valid", () => {
    assert.ok(sessionViewSchema.safeParse({ ...legacySession, mission_id: "m-1" }).success);
    assert.ok(sessionViewSchema.safeParse({ ...legacySession, mission_id: null }).success);
    assert.ok(sessionViewSchema.safeParse(legacySession).success);
  });

  it("keeps mission_id out of the public session bodies", () => {
    assert.ok(createSessionBodySchema.safeParse({ harness: "codex", mission_id: "m-1" }).success === false);
  });
});
