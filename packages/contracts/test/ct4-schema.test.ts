import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ERROR_CODES,
  ERROR_HTTP_STATUS,
  FINDING_DISPOSITIONS,
  LEAD_ASSESSMENT_STATUSES,
  LEAD_TASK_PRIORITIES,
  MEMORY_AUTOMATION_DEFAULTS,
  MEMORY_DREAM_RUN_STATUSES,
  MEMORY_JOB_KINDS,
  MEMORY_JOB_STATUSES,
  NXM_VALIDATION_STATUSES,
  agentBindingChangeResponseSchema,
  agentDetailResponseSchema,
  changeAgentBindingBodySchema,
  createDreamBodySchema,
  disposeReviewFindingBodySchema,
  disposeReviewFindingResponseSchema,
  leadAssessmentSchema,
  leadBudgetRequestSchema,
  leadCyclePlanSchema,
  leadMemoryUpdateSchema,
  leadTaskPlanSchema,
  memoryAutomationSettingsPatchSchema,
  memoryAutomationSettingsSchema,
  memoryDreamPlanSchema,
  memoryDreamReportSchema,
  memoryDreamRunListResponseSchema,
  memoryDreamRunResponseSchema,
  memoryDreamRunSchema,
  memoryExtractResultSchema,
  memoryJobsListResponseSchema,
  memoryJobsQuerySchema,
  memoryJobSchema,
  memorySettingsResponseSchema,
  nxmCreateMemoryEntryBodySchema,
  nxmEntrySchema,
  nxmExperienceSchema,
  updateMemoryEntryBodySchema,
} from "../src/index.js";

const NOW = "2026-12-19T00:00:00.000Z";

const decisionBody = {
  kind: "approval",
  title: "是否发布",
  background: "背景",
  why_now: "原因",
  options: [{ id: "o1", label: "发布", description: "", estimated_impact: null }],
  recommended_option_id: "o1",
  risks: [],
  reversibility: "reversible",
};

const agent = {
  id: "a1",
  mission_id: "m1",
  role: "lead",
  name: "主 Agent",
  status: "active",
  behavior_tendency: "independent_partner",
  memory_scope: "mission",
  current_binding_id: "b1",
  created_at: NOW,
  updated_at: NOW,
} as const;

const binding = {
  id: "b1",
  agent_id: "a1",
  mission_id: "m1",
  harness_id: "mock",
  model: null,
  effort: null,
  permission_mode: null,
  harness_slot: null,
  harness_profile: null,
  session_id: "se1",
  status: "active",
  created_at: NOW,
  retired_at: null,
} as const;

const session = {
  id: "se1",
  title: "使命主控 · 测试",
  harness: "mock",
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
  mission_id: "m1",
} as const;

const finding = {
  id: "f1",
  review_run_id: "rr1",
  mission_id: "m1",
  finding_no: 1,
  title: "问题",
  category: "logic",
  severity: "high",
  observation: "观察",
  evidence: "证据",
  impact: null,
  suggestion: "建议",
  estimated_cost: null,
  confidence: 0.7,
  disposition: "adopt",
  disposition_reason: null,
  created_at: NOW,
  updated_at: NOW,
} as const;

const entry = {
  id: "e1",
  scope_id: "scope_mission_m1",
  type: "feedback",
  title: "问题",
  summary: "摘要",
  body_md: "正文",
  status: "active",
  revision: 1,
  tags: ["fresh-eyes"],
  source_refs: ["rr1", "f1"],
  confidence: null,
  verified_at: null,
  expires_at: null,
  created_at: NOW,
  updated_at: NOW,
} as const;

const experience = {
  event: "评审失败",
  reason: "未跑测试",
  outcome: "回归",
  rule: "合并前必须跑测试",
  conditions: "改动 contracts 时",
  counterexample: null,
  validation_status: "observed",
  confidence: 0.8,
  expires_at: null,
  superseded_by: null,
} as const;

describe("CT4 ct/lead-plan", () => {
  it("1. leadCyclePlanSchema 接受完整合法计划且默认填充正确", () => {
    const parsed = leadCyclePlanSchema.parse({
      schema_version: 1,
      summary: "本轮推进核心任务",
      assessment: {
        status: "at_risk",
        progress_note: "略有延迟",
        metric_updates: [{ name: "完成度", current: "60%" }],
      },
      tasks: [
        {
          key: "t1",
          title: "实现契约",
          description: "补齐 CT4 契约",
          acceptance: "测试通过",
          priority: "high",
          depends_on: [],
          assignee_member_id: "mem-1",
          writable_scope: ["packages/contracts"],
          max_attempts: 3,
        },
      ],
      decisions: [decisionBody],
      budget_increase_request: { amount_tokens: 10000, reason: "任务增多" },
      memory_updates: [
        {
          type: "project",
          title: "决策记录",
          summary: "采用方案 A",
          body_md: "详细说明",
          tags: ["decision"],
          experience,
        },
      ],
      next_wake_seconds: 300,
      complete: true,
    });
    assert.equal(parsed.schema_version, 1);
    assert.equal(parsed.tasks[0]?.priority, "high");
    assert.equal(parsed.decisions[0]?.reversibility, "reversible");
    assert.equal(parsed.budget_increase_request?.amount_tokens, 10000);
    assert.equal(parsed.memory_updates[0]?.experience?.validation_status, "observed");
    assert.equal(parsed.next_wake_seconds, 300);
    assert.equal(parsed.complete, true);
    // 带默认字段的嵌套对象仍应用默认值。
    const withDefaults = leadCyclePlanSchema.parse({
      schema_version: 1,
      summary: "最小嵌套",
      assessment: { status: "on_track" },
      tasks: [{ key: "t1", title: "标题", description: "描述" }],
      decisions: [decisionBody],
      memory_updates: [{ type: "project", title: "t", summary: "s", body_md: "b" }],
    });
    assert.equal(withDefaults.tasks[0]?.priority, "medium");
    assert.deepEqual(withDefaults.tasks[0]?.depends_on, []);
    assert.equal(withDefaults.decisions[0]?.background, "背景");
    assert.deepEqual(withDefaults.memory_updates[0]?.tags, []);
    assert.deepEqual(withDefaults.assessment.metric_updates, []);
    assert.equal(withDefaults.assessment.progress_note, "");
  });

  it("2. 最小计划默认值：数组为空、可空默认 null、complete=false、progress_note 为空串", () => {
    const parsed = leadCyclePlanSchema.parse({
      schema_version: 1,
      summary: "最小计划",
      assessment: { status: "on_track" },
    });
    assert.deepEqual(parsed.tasks, []);
    assert.deepEqual(parsed.decisions, []);
    assert.deepEqual(parsed.memory_updates, []);
    assert.equal(parsed.budget_increase_request, null);
    assert.equal(parsed.next_wake_seconds, null);
    assert.equal(parsed.complete, false);
    assert.equal(parsed.assessment.progress_note, "");
    assert.deepEqual(parsed.assessment.metric_updates, []);
    assert.deepEqual(LEAD_ASSESSMENT_STATUSES, ["on_track", "at_risk", "achieved", "blocked"]);
    assert.deepEqual(LEAD_TASK_PRIORITIES, ["low", "medium", "high", "critical"]);
  });

  it("3. 拒绝 schema_version 非 1、未知顶层字段、summary 空、无效 assessment.status", () => {
    const base = {
      schema_version: 1,
      summary: "计划",
      assessment: { status: "on_track" },
    };
    assert.equal(leadCyclePlanSchema.safeParse({ ...base, schema_version: 2 }).success, false);
    assert.equal(leadCyclePlanSchema.safeParse({ ...base, schema_version: "1" }).success, false);
    assert.equal(leadCyclePlanSchema.safeParse({ ...base, extra: true }).success, false);
    assert.equal(leadCyclePlanSchema.safeParse({ ...base, summary: "" }).success, false);
    assert.equal(leadCyclePlanSchema.safeParse({ ...base, summary: "x".repeat(2001) }).success, false);
    assert.equal(
      leadCyclePlanSchema.safeParse({ ...base, assessment: { status: "unknown" } }).success,
      false,
    );
    assert.equal(
      leadAssessmentSchema.safeParse({ status: "on_track", extra: 1 }).success,
      false,
    );
    assert.equal(
      leadAssessmentSchema.safeParse({
        status: "on_track",
        metric_updates: [{ name: "", current: "1" }],
      }).success,
      false,
    );
    // 缺失 schema_version 不给默认值 → 拒绝。
    const { schema_version: _omit, ...withoutVersion } = base;
    assert.equal(leadCyclePlanSchema.safeParse(withoutVersion).success, false);
  });

  it("4. 拒绝 tasks 中无效 priority、未知字段、max_attempts 越界", () => {
    const task = { key: "t1", title: "标题", description: "描述" };
    const plan = (tasks: unknown[]) => ({
      schema_version: 1,
      summary: "计划",
      assessment: { status: "on_track" },
      tasks,
    });
    assert.equal(leadCyclePlanSchema.safeParse(plan([{ ...task, priority: "urgent" }])).success, false);
    assert.equal(leadCyclePlanSchema.safeParse(plan([{ ...task, unknown: 1 }])).success, false);
    assert.equal(leadCyclePlanSchema.safeParse(plan([{ ...task, max_attempts: 0 }])).success, false);
    assert.equal(leadCyclePlanSchema.safeParse(plan([{ ...task, max_attempts: 11 }])).success, false);
    assert.equal(leadCyclePlanSchema.safeParse(plan([{ ...task, max_attempts: 1.5 }])).success, false);
    assert.equal(leadCyclePlanSchema.safeParse(plan([{ ...task, depends_on: ["x".repeat(41)] }])).success, false);
    assert.equal(leadCyclePlanSchema.safeParse(plan([{ ...task, unknown: 1 }])).success, false);
    const tooMany = Array.from({ length: 21 }, (_, i) => ({ ...task, key: `t${i}` }));
    assert.equal(leadCyclePlanSchema.safeParse(plan(tooMany)).success, false);
  });

  it("5. leadTaskPlanSchema 可空字段与默认 priority=medium", () => {
    const parsed = leadTaskPlanSchema.parse({
      key: "t1",
      title: "标题",
      description: "描述",
      acceptance: null,
      assignee_member_id: null,
      writable_scope: null,
    });
    assert.equal(parsed.priority, "medium");
    assert.equal(parsed.acceptance, null);
    assert.equal(parsed.assignee_member_id, null);
    assert.equal(parsed.writable_scope, null);
    assert.deepEqual(parsed.depends_on, []);
    assert.equal("max_attempts" in parsed, false);
    const full = leadTaskPlanSchema.parse({
      key: "t2",
      title: "标题",
      description: "描述",
      acceptance: "验收标准",
      priority: "critical",
      depends_on: ["t1"],
      assignee_member_id: "mem-1",
      writable_scope: ["apps/server"],
      max_attempts: 10,
    });
    assert.equal(full.priority, "critical");
    assert.deepEqual(full.writable_scope, ["apps/server"]);
    assert.equal(leadTaskPlanSchema.safeParse({ key: "", title: "t", description: "d" }).success, false);
    assert.equal(leadTaskPlanSchema.safeParse({ key: "k", title: "", description: "d" }).success, false);
    assert.equal(leadTaskPlanSchema.safeParse({ key: "k", title: "t", description: "" }).success, false);
    assert.equal(
      leadTaskPlanSchema.safeParse({ key: "k", title: "t", description: "d", writable_scope: [""] }).success,
      false,
    );
  });

  it("6. leadMemoryUpdateSchema 带/不带 experience 与未知 experience 字段拒绝", () => {
    const base = { type: "reference", title: "标题", summary: "摘要", body_md: "正文" };
    const without = leadMemoryUpdateSchema.parse(base);
    assert.deepEqual(without.tags, []);
    assert.equal("experience" in without, false);
    const withExp = leadMemoryUpdateSchema.parse({
      ...base,
      tags: ["exp"],
      experience: { validation_status: "verified", confidence: 0.9, rule: "规则" },
    });
    assert.equal(withExp.experience?.validation_status, "verified");
    assert.equal(withExp.experience?.confidence, 0.9);
    assert.ok(leadMemoryUpdateSchema.safeParse({ ...base, experience: null }).success);
    assert.equal(
      leadMemoryUpdateSchema.safeParse({ ...base, experience: { bogus: 1 } }).success,
      false,
    );
    assert.equal(
      leadMemoryUpdateSchema.safeParse({ ...base, experience: { validation_status: "trusted" } }).success,
      false,
    );
    assert.equal(
      leadMemoryUpdateSchema.safeParse({ ...base, experience: { confidence: 1.5 } }).success,
      false,
    );
    assert.deepEqual(NXM_VALIDATION_STATUSES, ["unverified", "observed", "verified", "disputed"]);
    assert.ok(nxmExperienceSchema.safeParse({}).success);
    assert.ok(leadBudgetRequestSchema.safeParse({ amount_tokens: 1, reason: "r" }).success);
    assert.equal(leadBudgetRequestSchema.safeParse({ amount_tokens: 0, reason: "r" }).success, false);
    assert.equal(leadBudgetRequestSchema.safeParse({ amount_tokens: 1.5, reason: "r" }).success, false);
    assert.equal(leadBudgetRequestSchema.safeParse({ amount_tokens: 1, reason: "" }).success, false);
  });

  it("7. changeAgentBindingBodySchema 接收仅 harness_id 与完整字段，拒绝空/未知字段", () => {
    const minimal = changeAgentBindingBodySchema.parse({ harness_id: "mock" });
    assert.equal(minimal.harness_id, "mock");
    const full = changeAgentBindingBodySchema.parse({
      harness_id: "codex",
      model: "gpt-5",
      effort: "high",
      permission_mode: "full_auto",
      harness_slot: "slot-1",
      harness_profile: "default",
      workspace_path: "C:/work",
      reason: "换绑",
    });
    assert.equal(full.workspace_path, "C:/work");
    assert.equal(full.reason, "换绑");
    const nullable = changeAgentBindingBodySchema.parse({
      harness_id: "mock",
      model: null,
      effort: null,
      permission_mode: null,
      harness_slot: null,
      harness_profile: null,
      workspace_path: null,
    });
    assert.equal(nullable.model, null);
    assert.equal(changeAgentBindingBodySchema.safeParse({ harness_id: "" }).success, false);
    assert.equal(changeAgentBindingBodySchema.safeParse({ harness_id: "mock", extra: 1 }).success, false);
    assert.equal(changeAgentBindingBodySchema.safeParse({ harness_id: "mock", reason: "" }).success, false);
    assert.equal(changeAgentBindingBodySchema.safeParse({}).success, false);
  });

  it("8. agentDetailResponseSchema / agentBindingChangeResponseSchema 正反例", () => {
    assert.ok(agentDetailResponseSchema.safeParse({ agent, binding }).success);
    assert.ok(agentDetailResponseSchema.safeParse({ agent, binding: null }).success);
    assert.equal(agentDetailResponseSchema.safeParse({ agent }).success, false);
    assert.equal(agentDetailResponseSchema.safeParse({ agent, binding, extra: 1 }).success, false);
    assert.ok(agentBindingChangeResponseSchema.safeParse({ agent, binding, session }).success);
    assert.equal(agentBindingChangeResponseSchema.safeParse({ agent, binding }).success, false);
    assert.equal(
      agentBindingChangeResponseSchema.safeParse({ agent, binding, session: { ...session, id: undefined } })
        .success,
      false,
    );
    assert.equal(
      agentBindingChangeResponseSchema.safeParse({ agent, binding, session, extra: 1 }).success,
      false,
    );
  });

  it("9. disposeReviewFindingBodySchema / ResponseSchema 正反例", () => {
    const defaults = disposeReviewFindingBodySchema.parse({ disposition: "adopt" });
    assert.equal(defaults.sediment_to_memory, false);
    assert.equal("disposition_reason" in defaults, false);
    for (const disposition of FINDING_DISPOSITIONS) {
      assert.ok(
        disposeReviewFindingBodySchema.safeParse({ disposition, disposition_reason: "理由" }).success,
        disposition,
      );
    }
    assert.equal(disposeReviewFindingBodySchema.safeParse({ disposition: "ignore" }).success, false);
    assert.equal(
      disposeReviewFindingBodySchema.safeParse({ disposition: "adopt", extra: 1 }).success,
      false,
    );
    assert.equal(
      disposeReviewFindingBodySchema.safeParse({ disposition: "adopt", disposition_reason: "x".repeat(1001) })
        .success,
      false,
    );
    assert.ok(disposeReviewFindingResponseSchema.safeParse({ finding, memory_entry: null }).success);
    assert.ok(disposeReviewFindingResponseSchema.safeParse({ finding, memory_entry: entry }).success);
    assert.equal(disposeReviewFindingResponseSchema.safeParse({ finding }).success, false);
    assert.equal(
      disposeReviewFindingResponseSchema.safeParse({ finding, memory_entry: { ...entry, extra: 1 } }).success,
      false,
    );
  });

  it("10. nxm 条目 experience 兼容：创建/视图/更新", () => {
    const createBase = { scope_id: "s1", type: "feedback", title: "t", body_md: "b" };
    const createdWithout = nxmCreateMemoryEntryBodySchema.parse(createBase);
    assert.equal("experience" in createdWithout, false);
    assert.ok(nxmCreateMemoryEntryBodySchema.safeParse({ ...createBase, experience: null }).success);
    const createdWith = nxmCreateMemoryEntryBodySchema.parse({ ...createBase, experience });
    assert.equal(createdWith.experience?.validation_status, "observed");
    assert.equal(
      nxmCreateMemoryEntryBodySchema.safeParse({ ...createBase, experience: { nope: 1 } }).success,
      false,
    );
    // 旧服务端输出（缺 experience 键）仍可解析；带 experience 通过；未知字段拒绝。
    const legacy = nxmEntrySchema.parse(entry);
    assert.equal("experience" in legacy, false);
    assert.ok(nxmEntrySchema.safeParse({ ...entry, experience: null }).success);
    const withExp = nxmEntrySchema.parse({ ...entry, experience });
    assert.equal(withExp.experience?.confidence, 0.8);
    assert.equal(nxmEntrySchema.safeParse({ ...entry, experience: { unknown: "x" } }).success, false);
    // 更新体：仅 expected_revision + experience 合法。
    const update = updateMemoryEntryBodySchema.parse({ expected_revision: 1, experience });
    assert.equal(update.experience?.rule, "合并前必须跑测试");
    assert.ok(updateMemoryEntryBodySchema.safeParse({ expected_revision: 1, experience: null }).success);
    assert.equal(updateMemoryEntryBodySchema.safeParse({ expected_revision: 1 }).success, false);
  });
});

describe("CT4 nxm/automation", () => {
  it("11. 设置 schema 解析默认值，patch 拒绝空对象/接受单字段", () => {
    assert.equal(MEMORY_AUTOMATION_DEFAULTS.extract_enabled, true);
    assert.equal(MEMORY_AUTOMATION_DEFAULTS.dream_enabled, true);
    assert.equal(MEMORY_AUTOMATION_DEFAULTS.dream_min_interval_hours, 24);
    assert.equal(MEMORY_AUTOMATION_DEFAULTS.dream_min_sessions, 5);
    assert.deepEqual(MEMORY_AUTOMATION_DEFAULTS.dream_paused_scopes, []);
    assert.equal(MEMORY_AUTOMATION_DEFAULTS.extract_harness, null);
    assert.equal(MEMORY_AUTOMATION_DEFAULTS.dream_model, null);
    assert.equal(MEMORY_AUTOMATION_DEFAULTS.extract_reserve_tokens, 50000);
    assert.equal(MEMORY_AUTOMATION_DEFAULTS.dream_reserve_tokens, 200000);
    const settings = memoryAutomationSettingsSchema.parse(MEMORY_AUTOMATION_DEFAULTS);
    assert.equal(settings.extract_enabled, true);
    assert.equal(settings.dream_enabled, true);
    assert.ok(memorySettingsResponseSchema.safeParse({ settings }).success);
    assert.equal(memorySettingsResponseSchema.safeParse({}).success, false);
    assert.equal(
      memoryAutomationSettingsSchema.safeParse({ ...MEMORY_AUTOMATION_DEFAULTS, extra: 1 }).success,
      false,
    );
    assert.equal(
      memoryAutomationSettingsSchema.safeParse({ ...MEMORY_AUTOMATION_DEFAULTS, dream_min_sessions: 0 })
        .success,
      false,
    );
    assert.equal(
      memoryAutomationSettingsSchema.safeParse({ ...MEMORY_AUTOMATION_DEFAULTS, extract_reserve_tokens: -1 })
        .success,
      false,
    );
    assert.equal(memoryAutomationSettingsPatchSchema.safeParse({}).success, false);
    assert.equal(memoryAutomationSettingsPatchSchema.safeParse({ dream_enabled: false }).success, true);
    assert.equal(
      memoryAutomationSettingsPatchSchema.safeParse({ extract_harness: null, dream_paused_scopes: ["s1"] })
        .success,
      true,
    );
    assert.equal(memoryAutomationSettingsPatchSchema.safeParse({ bogus: 1 }).success, false);
  });

  it("12. memoryExtractResultSchema / memoryDreamPlanSchema 正反例", () => {
    assert.deepEqual(memoryExtractResultSchema.parse({}).candidates, []);
    assert.deepEqual(memoryExtractResultSchema.parse({ candidates: [null] }).candidates, [null]);
    const candidate = {
      type: "feedback",
      title: "标题",
      summary: "摘要",
      body_md: "正文",
      tags: ["a"],
      experience: { validation_status: "unverified", confidence: 0.4 },
    };
    const parsed = memoryExtractResultSchema.parse({ candidates: [candidate] });
    const first = parsed.candidates[0];
    assert.ok(first);
    assert.equal(first.experience?.validation_status, "unverified");
    assert.equal(
      memoryExtractResultSchema.safeParse({ candidates: [candidate], extra: 1 }).success,
      false,
    );
    assert.equal(
      memoryExtractResultSchema.safeParse({ candidates: [{ ...candidate, extra: 1 }] }).success,
      false,
    );
    assert.equal(
      memoryExtractResultSchema.safeParse({ candidates: [{ ...candidate, title: "" }] }).success,
      false,
    );
    const tooMany = Array.from({ length: 21 }, () => candidate);
    assert.equal(memoryExtractResultSchema.safeParse({ candidates: tooMany }).success, false);

    const minimalPlan = memoryDreamPlanSchema.parse({ summary: "整理" });
    assert.deepEqual(minimalPlan.merged, []);
    assert.deepEqual(minimalPlan.archived, []);
    assert.deepEqual(minimalPlan.conflicts, []);
    const fullPlan = memoryDreamPlanSchema.parse({
      summary: "合并重复并标记冲突",
      merged: [
        {
          source_entry_ids: ["e1", "e2"],
          type: "project",
          title: "合并标题",
          summary: "合并摘要",
          body_md: "合并正文",
          tags: ["m"],
        },
      ],
      archived: [{ entry_id: "e3", reason: "过期" }],
      conflicts: [{ entry_ids: ["e4", "e5"], note: "口径不一致" }],
    });
    assert.equal(fullPlan.merged[0]?.source_entry_ids.length, 2);
    assert.equal(fullPlan.archived[0]?.entry_id, "e3");
    assert.equal(fullPlan.conflicts[0]?.note, "口径不一致");
    assert.equal(memoryDreamPlanSchema.safeParse({}).success, false);
    assert.equal(memoryDreamPlanSchema.safeParse({ summary: "" }).success, false);
    assert.equal(memoryDreamPlanSchema.safeParse({ summary: "x", extra: 1 }).success, false);
    assert.equal(
      memoryDreamPlanSchema.safeParse({
        summary: "x",
        merged: [{ source_entry_ids: [], type: "project", title: "t", summary: "s", body_md: "b" }],
      }).success,
      false,
    );
    assert.equal(
      memoryDreamPlanSchema.safeParse({ summary: "x", archived: [{ entry_id: "e1", reason: "" }] }).success,
      false,
    );
  });

  it("13. job / dream run / createDream / jobsQuery 默认值与非法值拒绝", () => {
    assert.deepEqual([...MEMORY_JOB_KINDS], ["extract", "dream"]);
    assert.equal(MEMORY_JOB_STATUSES.length, 6);
    assert.equal(MEMORY_DREAM_RUN_STATUSES.length, 5);
    const job = {
      id: "j1",
      kind: "dream",
      scope_id: "s1",
      mission_id: null,
      agent_id: null,
      cycle_id: null,
      status: "completed",
      idempotency_key: "dream:s1:1",
      attempts: 1,
      max_attempts: 2,
      budget_entry_id: null,
      result: { created: 1 },
      error: null,
      created_at: NOW,
      updated_at: NOW,
      started_at: NOW,
      ended_at: NOW,
    };
    assert.ok(memoryJobSchema.safeParse(job).success);
    assert.ok(memoryJobSchema.safeParse({ ...job, result: null, error: "x" }).success);
    assert.equal(memoryJobSchema.safeParse({ ...job, kind: "other" }).success, false);
    assert.equal(memoryJobSchema.safeParse({ ...job, status: "queued" }).success, false);
    assert.equal(memoryJobSchema.safeParse({ ...job, extra: 1 }).success, false);
    assert.ok(memoryJobsListResponseSchema.safeParse({ jobs: [job] }).success);
    assert.equal(memoryJobsListResponseSchema.safeParse({ jobs: [job], extra: 1 }).success, false);

    const report = {
      summary: "完成",
      created_entry_ids: ["e1"],
      archived_entry_ids: [],
      conflicts: [{ entry_ids: ["e2", "e3"], note: "冲突" }],
      skipped: ["s"],
      tokens: 1200,
      usage_source: "provider",
      rollback: { at: NOW, restored: [], archived: [], skipped: [] },
    };
    assert.ok(memoryDreamReportSchema.safeParse(report).success);
    assert.ok(
      memoryDreamReportSchema.safeParse({
        ...report,
        tokens: null,
        usage_source: null,
        rollback: null,
      }).success,
    );
    assert.equal(memoryDreamReportSchema.safeParse({ ...report, usage_source: "guess" }).success, false);
    assert.equal(memoryDreamReportSchema.safeParse({ ...report, tokens: 1.5 }).success, false);
    assert.equal(memoryDreamReportSchema.safeParse({ ...report, extra: 1 }).success, false);

    const run = {
      id: "dr1",
      scope_id: "s1",
      job_id: "j1",
      status: "completed",
      report,
      created_at: NOW,
      started_at: NOW,
      ended_at: NOW,
      rolled_back_at: null,
    };
    assert.ok(memoryDreamRunSchema.safeParse(run).success);
    assert.ok(
      memoryDreamRunSchema.safeParse({
        ...run,
        status: "pending",
        report: null,
        started_at: null,
        ended_at: null,
      }).success,
    );
    assert.equal(memoryDreamRunSchema.safeParse({ ...run, status: "skipped" }).success, false);
    assert.equal(memoryDreamRunSchema.safeParse({ ...run, extra: 1 }).success, false);
    assert.ok(memoryDreamRunResponseSchema.safeParse({ dream_run: run }).success);
    assert.equal(memoryDreamRunResponseSchema.safeParse({ dream_run: run, x: 1 }).success, false);
    assert.ok(memoryDreamRunListResponseSchema.safeParse({ dream_runs: [run] }).success);
    assert.equal(memoryDreamRunListResponseSchema.safeParse({}).success, false);

    assert.deepEqual(createDreamBodySchema.parse({}), {});
    assert.equal(createDreamBodySchema.parse({ reason: "手动整理" }).reason, "手动整理");
    assert.equal(createDreamBodySchema.safeParse({ reason: "" }).success, false);
    assert.equal(createDreamBodySchema.safeParse({ reason: "r", extra: 1 }).success, false);

    const query = memoryJobsQuerySchema.parse({});
    assert.equal(query.limit, 50);
    assert.equal(memoryJobsQuerySchema.parse({ limit: "25" }).limit, 25);
    assert.equal(memoryJobsQuerySchema.parse({ kind: "extract", status: "pending", scope_id: "s1" }).limit, 50);
    assert.equal(memoryJobsQuerySchema.safeParse({ limit: 0 }).success, false);
    assert.equal(memoryJobsQuerySchema.safeParse({ limit: 201 }).success, false);
    assert.equal(memoryJobsQuerySchema.safeParse({ kind: "nope" }).success, false);
    assert.equal(memoryJobsQuerySchema.safeParse({ status: "nope" }).success, false);
    assert.equal(memoryJobsQuerySchema.safeParse({ extra: 1 }).success, false);
  });
});

describe("CT4 错误码", () => {
  it("14. AGENT_NOT_FOUND 与 HTTP 404", () => {
    assert.equal(ERROR_CODES.AGENT_NOT_FOUND, "NXC-AGENT-NOT-FOUND");
    assert.equal(ERROR_HTTP_STATUS[ERROR_CODES.AGENT_NOT_FOUND], 404);
  });
});
